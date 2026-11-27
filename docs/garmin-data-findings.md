# Garmin Personal API: data findings (Phase 2, Step A spike)

Measured on 2026-11-27 with one real account, using `backend/scripts/spike/run.ts`. This file holds field names, types, units and limits only. Examples are synthetic.

Endpoint paths come from the official Swagger spec embedded in https://developer.garmin.com/gc-developer-program/personal/swagger-docs/ and were all confirmed with live calls. Base host: `https://personal.connectapi.garmin.com`. Auth: `Authorization: Bearer <token>`.

Note: the activity search path in CLAUDE.md's hints is wrong. The documented path is `/activitylist-service/activities/search/activities` (one more `/activities`).

## TL;DR: what is and is not available

| Metric | Available? | Where |
|---|---|---|
| Distance, duration, avg/max HR, avg/max speed, elevation, cadence, calories | Yes | list summary, detail `summaryDTO`, FIT session |
| Per-km splits / laps | Yes | FIT `lapMesgs`, `splitMesgs` (5 laps in the sample run); detail only has `splitSummaries` aggregates |
| Per-second-ish records (HR, speed, cadence, altitude, GPS, temperature) | Yes | FIT `recordMesgs` (404 records in the sample run; sampling interval not analysed) |
| HR time in zones 1-5 | Yes | list summary `hrTimeInZone_1..5`; FIT `timeInZoneMesgs` |
| HR zone boundaries | Yes | FIT `timeInZoneMesgs.hrZoneHighBoundary`; `GET /biometric-service/heartRateZones/v2` (zone floors) |
| Aerobic / anaerobic training effect | Yes | list `aerobicTrainingEffect`, `anaerobicTrainingEffect`; detail `summaryDTO.trainingEffect`; FIT session `totalTrainingEffect`, `totalAnaerobicTrainingEffect` |
| Training load per activity | Yes | list/detail `activityTrainingLoad`; FIT session `trainingLoadPeak` |
| VO2max | Yes, but not per activity | `GET /metrics-service/metrics/maxmet/daily/{start}/{end}`; NOT in the activity FIT or detail |
| Recovery time | NOT found | not in detail, FIT, or tested endpoints |
| Performance condition | NOT found | not in detail or FIT |
| Resting HR | Yes | `GET /wellness-service/wellness/dailyHeartRate?date=` (`restingHeartRate`) |
| HRV | Yes | `GET /hrv-service/hrv/daily/{from}/{to}` |
| Sleep | Yes | `GET /sleep-service/sleep/dailySleepSummariesByDate` |
| Running power | Not in the sample (no power field in record or session) | |

## Operational facts

- Token exchange response is the raw JWT as plain text (Phase 1 handles this).
- Calls were fast (about 150-450 ms). No 429 seen, no rate-limit headers checked. Garmin states no numeric limit.
- Time zones: summaries carry both `startTimeGMT` and `startTimeLocal` as strings like `"2000-01-01 07:00:00"` (no zone suffix; GMT is UTC). Detail adds `timeZoneUnitDTO.timeZone`. `beginTimestamp` is epoch milliseconds (UTC). Store UTC plus the local string and the zone name.
- Units: distance in metres, durations in seconds, speeds in m/s, elevation in metres (all consistent with the spec). Heart rate in bpm. Run cadence in steps per minute (`averageRunningCadenceInStepsPerMinute`); the FIT session cadence is per leg (compare `avgRunningCadence`).
- Gaps: not tested (no treadmill run in the sampled 30 most recent). Treadmill and trail runs need a re-check with `activityType=running` plus `activitySubType`; the sampled activities all had `typeKey` `running`.

## 1. Activity list

`GET /activitylist-service/activities/search/activities`

Working query parameters (spec + confirmed): `start` (zero-based offset), `limit` (default 99), `activityType=running` (parent type), `activitySubType`, `startDate` / `endDate` (YYYY-MM-DD, by local start time, inclusive), `sortOrder=asc|desc`, `sortBy`, `minDistance` etc.

Observed behaviour:
- Response is a plain JSON array, no envelope or total count. Pagination = increase `start` until a page is shorter than `limit`.
- `start=0,limit=3` and `start=3,limit=3` returned disjoint pages.
- `startDate`/`endDate` filter works (14-day window returned the expected subset).
- Newest first by default.

Per-activity summary fields (running): `activityId` (int, ~1e10), `activityName`, `startTimeLocal`, `startTimeGMT`, `activityType{typeId,typeKey,parentTypeId}`, `eventType{typeId,typeKey}`, `distance` (m), `duration` (s), `elapsedDuration`, `movingDuration`, `elevationGain`, `elevationLoss`, `minElevation`, `maxElevation`, `avgElevation`, `averageSpeed` (m/s), `maxSpeed`, `averageHR`, `maxHR`, `averageRunningCadenceInStepsPerMinute`, `maxRunningCadenceInStepsPerMinute`, `maxDoubleCadence`, `steps`, `avgStrideLength`, `calories`, `bmrCalories`, `aerobicTrainingEffect`, `anaerobicTrainingEffect`, `trainingEffectLabel`, `aerobicTrainingEffectMessage`, `anaerobicTrainingEffectMessage`, `activityTrainingLoad`, `hrTimeInZone_1..5` (s), `fastestSplit_1000`, `fastestSplit_1609`, `fastestSplit_5000`, `fastestSplit_10000`, `fastestSplit_21098` (s), `lapCount`, `minTemperature`, `maxTemperature`, `moderateIntensityMinutes`, `vigorousIntensityMinutes`, `startLatitude/Longitude`, `endLatitude/Longitude`, `locationName`, `beginTimestamp` (epoch ms), `endTimeGMT`, `activityUUID`, `manufacturer`, `splitSummaries[]`, many boolean flags (`isPR`, `isFavorite`, `isParent`, ...), and owner profile fields.

Presence in the 30 sampled runs: `averageHR`, `hrTimeInZone_1..5`, `aerobicTrainingEffect`, `activityTrainingLoad` were in 30/30. `fastestSplit_1000` 29/30, `fastestSplit_5000` 24/30, `fastestSplit_21098` 1/30 (a fastest split only exists if the run was long enough). Treat every field except `activityId`, `startTimeGMT`, `activityType` as optional.

Privacy note: the list includes owner name/profile image URLs and GPS start/end. Do not store or return those; keep them only inside the stored raw summary if at all.

## 2. Activity detail

`GET /activity-service/activity/{activityId}`

Top level: `activityId`, `activityUUID{uuid}`, `activityName`, `activityTypeDTO`, `eventTypeDTO`, `timeZoneUnitDTO{timeZone}`, `metadataDTO{lapCount, isOriginal, fileFormat, manufacturer, ...}`, `summaryDTO{...}`, `locationName`, `splitSummaries[]`.

`summaryDTO` (units as above): `startTimeLocal`, `startTimeGMT`, `distance`, `duration`, `movingDuration`, `elapsedDuration`, `elevationGain/Loss`, `max/min/avgElevation`, `averageSpeed`, `averageMovingSpeed`, `maxSpeed`, `calories`, `bmrCalories`, `averageHR`, `maxHR`, `minHR`, `averageRunCadence`, `maxRunCadence`, `strideLength`, `averageTemperature`, `max/minTemperature`, `trainingEffect` (aerobic), `anaerobicTrainingEffect`, `trainingEffectLabel`, `activityTrainingLoad`, `directWorkoutFeel`, `directWorkoutRpe`, `moderateIntensityMinutes`, `vigorousIntensityMinutes`, `steps`, `waterEstimated`, `minActivityLapDuration`.

- No per-lap list in detail. Only `splitSummaries[]` (aggregates by split type, with `noOfSplits`, `distance`, `duration`, `averageSpeed`, `maxSpeed`, `totalAscent`, `avgStepFrequency`, `splitType`). Per-lap data comes from the FIT file.
- No HR zones in detail (they are in the list summary and FIT).
- `GET /activity-service/activity/{id}/workouts` works (returned a response; contents not analysed).

## 3. FIT download

`GET /download-service/files/activity/{activityId}`: ZIP (`application/x-zip-compressed`) containing exactly one `.fit` file (sample about 22 KB).

Decoded with the official `@garmin/fitsdk` (v21.222.0, `Decoder` + `Stream.fromByteArray(...)`; `decoder.read()` returns `{ messages, errors }`):
- `isFIT` true, `checkIntegrity` true, 0 decode errors, no unknown/numeric message names.
- Message types present: `fileId, fileCreator, event, deviceInfo, deviceSettings, userProfile, sport, trainingSettings, zonesTarget, trainingFile, workout, workoutStep, record, gpsMetadata, battery, lap, timeInZone, split, splitSummary, session, activity` (each with the `Mesgs` suffix in the SDK).
- `sessionMesgs` (1): `startTime`, `totalElapsedTime`, `totalTimerTime`, `totalDistance`, `enhancedAvgSpeed`, `enhancedMaxSpeed`, `avgHeartRate`, `maxHeartRate`, `avgCadence`, `maxCadence`, `avgRunningCadence`, `maxRunningCadence`, `totalCalories`, `totalAscent`, `totalDescent`, `numLaps`, `totalTrainingEffect`, `totalAnaerobicTrainingEffect`, `trainingLoadPeak`, `avgTemperature`, `minTemperature`, `maxTemperature`, `totalStrides`, `workoutFeel`, `workoutRpe`, `sport`, `subSport`, `sportProfileName`, start/end position, bounding box.
- `lapMesgs` (one per lap): `startTime`, `totalElapsedTime`, `totalTimerTime`, `totalDistance`, `enhancedAvgSpeed`, `enhancedMaxSpeed`, `enhancedMin/MaxAltitude`, `avgHeartRate`, `maxHeartRate`, `avgCadence`, `maxCadence`, `avgRunningCadence`, `totalAscent`, `totalDescent`, `totalCalories`, `lapTrigger`, temperature fields, positions.
- `recordMesgs` (404 in the sample): `timestamp`, `distance`, `enhancedSpeed`, `enhancedAltitude`, `heartRate`, `cadence`, `fractionalCadence`, `temperature`, `positionLat`, `positionLong`, `cycleLength16`. No power field.
- `timeInZoneMesgs` (11: one per lap/session reference, 6 with details): `timeInHrZone` (field present; its exact structure and units were not inspected, so confirm before relying on it), `hrZoneHighBoundary`, `referenceMesg`, `referenceIndex`, `hrCalcType`, `maxHeartRate`, `restingHeartRate`, `thresholdHeartRate`.
- `splitMesgs` / `splitSummaryMesgs`: per-split distance, time, speed, HR, cadence, ascent/descent.
- Searched all FIT fields for VO2max, recovery, performance condition: NONE found. Training effect fields ARE present (`totalTrainingEffect`, `totalAnaerobicTrainingEffect`).

Conclusion: the FIT file gives everything needed for per-lap pace/HR, HR drift, cadence and zone time. The summary values (training effect, training load, zone time) are also available without the FIT file via the list endpoint.

## 4. Health endpoints

All succeeded. Shapes (synthetic example values):

- **Resting HR / daily HR** `GET /wellness-service/wellness/dailyHeartRate?date=YYYY-MM-DD`: `calendarDate`, `startTimestampGMT/Local`, `endTimestampGMT/Local`, `maxHeartRate`, `minHeartRate`, `restingHeartRate`, `lastSevenDaysAvgRestingHeartRate`, `heartRateValues` (array of `[epochMs, bpm]` pairs), `heartRateValueDescriptors`. Example: `{"calendarDate":"2000-01-01","restingHeartRate":50}`.
- **HRV** `GET /hrv-service/hrv/daily/{from}/{to}`: `hrvSummaries[]` with `calendarDate`, `weeklyAvg`, `lastNightAvg`, `lastNight5MinHigh`, `baseline{lowUpper, balancedLow, balancedUpper, markerValue}`, `status`, `feedbackPhrase`, `createTimeStamp`.
- **Sleep** `GET /sleep-service/sleep/dailySleepSummariesByDate?startDate=&endDate=`: array of days with `calendarDate`, `sleepTimeSeconds`, `deepSleepSeconds`, `lightSleepSeconds`, `remSleepSeconds`, `awakeSleepSeconds`, sleep start/end timestamps (GMT and local), `averageRespirationValue`, `avgSleepStress`, `sleepScores` (nested), `sleepScoreFeedback`.
- **VO2max** `GET /metrics-service/metrics/maxmet/daily/{start}/{end}?sport=RUNNING`: array with `generic{calendarDate, vo2MaxValue, vo2MaxPreciseValue, sport, subSport}` and `cycling` (null). 16 entries over a 30-day window (days with a new value only).
- **HR zones config** `GET /biometric-service/heartRateZones/v2`: array with `sport`, `trainingMethod`, `zone1Floor..zone5Floor`, `maxHeartRateUsed`, `restingHrAutoUpdateUsed`, `restingHeartRateUsed` (null), `lactateThresholdHeartRateUsed` (null).
- **Also available (not needed yet):** `usersummary/daily`, `fitnessage`, steps/stress/hydration/weight/body battery endpoints.

Date-window limits (tested):
- Sleep: spec says max 31 days per request; 31 and 32 days both succeeded, so the real limit is not enforced at exactly 31. Keep to the documented 31.
- HRV: 90 days worked; 400 days returned HTTP 400. The exact limit is between those. Use windows of 28 days or less.
- VO2max: 30 days worked.
- Activity list: no date-window limit needed (paginated).

## Recommendations for Step B (for the user to confirm)

1. Rely on the activity list summary for the table and for summary metrics (training effect, training load, zone time, fastest splits). It already includes them.
2. Download the FIT file only for running activities for per-lap and per-record data. It is small (about 22 KB per run).
3. Fetch VO2max, resting HR and HRV per day through their own endpoints and store them in a separate daily table; VO2max is not available per activity.
4. Recovery time and performance condition are not available via this API; do not plan around them.
5. Re-check treadmill and trail runs before relying on `typeKey` values (only plain `running` was in the sample).
