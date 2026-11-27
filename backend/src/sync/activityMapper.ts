/**
 * ALL knowledge of Garmin's activity list-summary field names lives here
 * (verified in docs/garmin-data-findings.md). Everything is stored in SI units.
 */
export interface ActivityRow {
  activityId: number;
  startTimeUtc: string;
  startTimeLocal: string | null;
  activityType: string;
  eventType: string | null;
  distanceM: number | null;
  durationS: number | null;
  movingDurationS: number | null;
  elapsedDurationS: number | null;
  avgSpeedMps: number | null;
  maxSpeedMps: number | null;
  elevationGainM: number | null;
  elevationLossM: number | null;
  avgHr: number | null;
  maxHr: number | null;
  avgCadenceSpm: number | null;
  calories: number | null;
  aerobicTe: number | null;
  anaerobicTe: number | null;
  trainingLoad: number | null;
  zoneSeconds: Array<{ zone: number; seconds: number }>;
  /** Original summary with owner/profile/location fields removed. */
  summaryJson: string;
}

type Summary = Record<string, unknown>;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const typeKey = (v: unknown): string | null =>
  typeof v === "object" && v !== null ? str((v as Summary)["typeKey"]) : null;

/** Garmin gives "YYYY-MM-DD HH:mm:ss" (GMT, no zone suffix). */
export function gmtToIso(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(v);
  return m ? `${m[1]}T${m[2]}Z` : null;
}

const STRIP = /^(owner|startLatitude|startLongitude|endLatitude|endLongitude|locationName)/;

/** Returns null if the summary lacks the minimum fields (id, UTC start, type). */
export function mapSummary(s: Summary): ActivityRow | null {
  const id = num(s["activityId"]);
  const start = gmtToIso(s["startTimeGMT"]);
  const type = typeKey(s["activityType"]);
  if (id === null || start === null || type === null) return null;

  const zoneSeconds: ActivityRow["zoneSeconds"] = [];
  for (let z = 1; z <= 5; z++) {
    const secs = num(s[`hrTimeInZone_${z}`]);
    if (secs !== null) zoneSeconds.push({ zone: z, seconds: secs });
  }
  const kept = Object.fromEntries(Object.entries(s).filter(([k]) => !STRIP.test(k)));
  return {
    activityId: id,
    startTimeUtc: start,
    startTimeLocal: str(s["startTimeLocal"]),
    activityType: type,
    eventType: typeKey(s["eventType"]),
    distanceM: num(s["distance"]),
    durationS: num(s["duration"]),
    movingDurationS: num(s["movingDuration"]),
    elapsedDurationS: num(s["elapsedDuration"]),
    avgSpeedMps: num(s["averageSpeed"]),
    maxSpeedMps: num(s["maxSpeed"]),
    elevationGainM: num(s["elevationGain"]),
    elevationLossM: num(s["elevationLoss"]),
    avgHr: num(s["averageHR"]),
    maxHr: num(s["maxHR"]),
    avgCadenceSpm: num(s["averageRunningCadenceInStepsPerMinute"]),
    calories: num(s["calories"]),
    aerobicTe: num(s["aerobicTrainingEffect"]),
    anaerobicTe: num(s["anaerobicTrainingEffect"]),
    trainingLoad: num(s["activityTrainingLoad"]),
    zoneSeconds,
    summaryJson: JSON.stringify(kept),
  };
}

/** Running-type activities get a FIT download: running, trail_running, treadmill_running, ... */
export function isRunningType(activityType: string): boolean {
  return /run/.test(activityType);
}
