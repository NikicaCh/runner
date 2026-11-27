import type { Db } from "../db.js";
import type { ActivityRow } from "./activityMapper.js";
import type { LapRow } from "./fitDecoder.js";

export interface ActivitySummary {
  id: number;
  startTimeUtc: string;
  startTimeLocal: string | null;
  type: string;
  distanceM: number | null;
  durationS: number | null;
  avgHr: number | null;
  avgPaceSecPerKm: number | null;
}

/** Avg pace computed from distance and duration (display edge only). */
export function paceSecPerKm(distanceM: number | null, durationS: number | null): number | null {
  if (!distanceM || !durationS || distanceM <= 0 || durationS <= 0) return null;
  return durationS / (distanceM / 1000);
}

export function createRepo(db: Db) {
  const upsertActivity = db.prepare(`
    INSERT INTO activities (activity_id, start_time_utc, start_time_local, activity_type, event_type,
      distance_m, duration_s, moving_duration_s, elapsed_duration_s, avg_speed_mps, max_speed_mps,
      elevation_gain_m, elevation_loss_m, avg_hr, max_hr, avg_cadence_spm, calories,
      aerobic_te, anaerobic_te, training_load, summary_json, synced_at)
    VALUES (@activityId, @startTimeUtc, @startTimeLocal, @activityType, @eventType,
      @distanceM, @durationS, @movingDurationS, @elapsedDurationS, @avgSpeedMps, @maxSpeedMps,
      @elevationGainM, @elevationLossM, @avgHr, @maxHr, @avgCadenceSpm, @calories,
      @aerobicTe, @anaerobicTe, @trainingLoad, @summaryJson, @syncedAt)
    ON CONFLICT (activity_id) DO UPDATE SET
      start_time_utc=excluded.start_time_utc, start_time_local=excluded.start_time_local,
      activity_type=excluded.activity_type, event_type=excluded.event_type,
      distance_m=excluded.distance_m, duration_s=excluded.duration_s,
      moving_duration_s=excluded.moving_duration_s, elapsed_duration_s=excluded.elapsed_duration_s,
      avg_speed_mps=excluded.avg_speed_mps, max_speed_mps=excluded.max_speed_mps,
      elevation_gain_m=excluded.elevation_gain_m, elevation_loss_m=excluded.elevation_loss_m,
      avg_hr=excluded.avg_hr, max_hr=excluded.max_hr, avg_cadence_spm=excluded.avg_cadence_spm,
      calories=excluded.calories, aerobic_te=excluded.aerobic_te, anaerobic_te=excluded.anaerobic_te,
      training_load=excluded.training_load, summary_json=excluded.summary_json,
      synced_at=excluded.synced_at`);
  const delZones = db.prepare("DELETE FROM activity_hr_zone_time WHERE activity_id = ?");
  const insZone = db.prepare("INSERT INTO activity_hr_zone_time (activity_id, zone, seconds) VALUES (?, ?, ?)");
  const delLaps = db.prepare("DELETE FROM activity_laps WHERE activity_id = ?");
  const insLap = db.prepare(`INSERT INTO activity_laps (activity_id, lap_index, start_time_utc, distance_m,
    duration_s, avg_speed_mps, avg_hr, max_hr, avg_cadence_spm, ascent_m, descent_m)
    VALUES (@activityId, @lapIndex, @startTimeUtc, @distanceM, @durationS, @avgSpeedMps, @avgHr, @maxHr,
    @avgCadenceSpm, @ascentM, @descentM)`);

  const saveActivity = db.transaction((a: ActivityRow, syncedAt: string) => {
    upsertActivity.run({ ...a, syncedAt });
    delZones.run(a.activityId);
    for (const z of a.zoneSeconds) insZone.run(a.activityId, z.zone, z.seconds);
  });

  const saveLaps = db.transaction((id: number, laps: LapRow[], at: string) => {
    delLaps.run(id);
    for (const l of laps) insLap.run({ activityId: id, ...l });
    db.prepare("UPDATE activities SET fit_decoded_at = ?, fit_error = NULL WHERE activity_id = ?").run(at, id);
  });

  return {
    saveActivity: (a: ActivityRow, syncedAt: string) => saveActivity(a, syncedAt),
    saveLaps: (id: number, laps: LapRow[], at: string) => saveLaps(id, laps, at),
    setFitError: (id: number, code: string) =>
      void db.prepare("UPDATE activities SET fit_error = ? WHERE activity_id = ?").run(code, id),
    newestStartUtc: (): string | null =>
      (db.prepare("SELECT MAX(start_time_utc) AS m FROM activities").get() as { m: string | null }).m,
    pendingFitIds: (): number[] =>
      (
        db
          .prepare(
            "SELECT activity_id AS id FROM activities WHERE fit_decoded_at IS NULL AND activity_type LIKE '%run%' ORDER BY start_time_utc DESC",
          )
          .all() as { id: number }[]
      ).map((r) => r.id),
    counts: () => ({
      activities: (db.prepare("SELECT COUNT(*) AS c FROM activities").get() as { c: number }).c,
      withFit: (db.prepare("SELECT COUNT(*) AS c FROM activities WHERE fit_decoded_at IS NOT NULL").get() as { c: number }).c,
    }),
    getState: (key: string): string | null =>
      (db.prepare("SELECT value FROM sync_state WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null,
    setState: (key: string, value: string | null): void => {
      if (value === null) db.prepare("DELETE FROM sync_state WHERE key = ?").run(key);
      else
        db.prepare(
          "INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        ).run(key, value);
    },
    /** Summaries only; cursor is the last "startTimeUtc|id" of the previous page. */
    listActivities(opts: { from?: string; to?: string; limit: number; cursor?: string }): {
      items: ActivitySummary[];
      nextCursor: string | null;
    } {
      const where: string[] = [];
      const args: unknown[] = [];
      if (opts.from) { where.push("start_time_utc >= ?"); args.push(opts.from); }
      if (opts.to) { where.push("start_time_utc <= ?"); args.push(opts.to); }
      if (opts.cursor) {
        const [t, id] = opts.cursor.split("|");
        where.push("(start_time_utc < ? OR (start_time_utc = ? AND activity_id < ?))");
        args.push(t, t, Number(id));
      }
      const rows = db
        .prepare(
          `SELECT activity_id, start_time_utc, start_time_local, activity_type, distance_m, duration_s, avg_hr
           FROM activities ${where.length ? "WHERE " + where.join(" AND ") : ""}
           ORDER BY start_time_utc DESC, activity_id DESC LIMIT ?`,
        )
        .all(...args, opts.limit + 1) as Array<{
        activity_id: number; start_time_utc: string; start_time_local: string | null;
        activity_type: string; distance_m: number | null; duration_s: number | null; avg_hr: number | null;
      }>;
      const page = rows.slice(0, opts.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          id: r.activity_id,
          startTimeUtc: r.start_time_utc,
          startTimeLocal: r.start_time_local,
          type: r.activity_type,
          distanceM: r.distance_m,
          durationS: r.duration_s,
          avgHr: r.avg_hr,
          avgPaceSecPerKm: paceSecPerKm(r.distance_m, r.duration_s),
        })),
        nextCursor: rows.length > opts.limit && last ? `${last.start_time_utc}|${last.activity_id}` : null,
      };
    },
  };
}
export type Repo = ReturnType<typeof createRepo>;
