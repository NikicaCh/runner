/**
 * Phase 2 / Step A spike. Throwaway. Read-only against Garmin.
 * Prints COUNTS and SCHEMA ONLY (field names, types, magnitudes). No values, ids or coordinates.
 * Full schema summaries are written to backend/.data/spike/ (gitignored).
 *
 * Usage (from backend/): npx tsx scripts/spike/run.ts
 */
import { Decoder, Stream } from "@garmin/fitsdk";
import { unzipSync } from "fflate";
import { GarminHttpError } from "../../src/garmin/client.js";
import { isoDay, makeClient, save, shapeOf } from "./lib.js";

const client = makeClient();
const log = (...a: unknown[]) => console.log(...a);

async function attempt<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
  const t0 = Date.now();
  try {
    const r = await fn();
    log(`  [ok]   ${label} (${Date.now() - t0} ms)`);
    return r;
  } catch (e) {
    const status = e instanceof GarminHttpError ? ` http ${e.status}` : "";
    log(`  [fail] ${label}: ${(e as Error).name}${status}`);
    return undefined;
  }
}

type Summary = Record<string, unknown>;

async function main() {
  const A = "/activitylist-service/activities/search/activities";

  log("\n== 1. Activity list ==");
  const all = await attempt("list, no filter, limit=30", () =>
    client.getJson<Summary[]>(A, { start: 0, limit: 30 }),
  );
  const runs = await attempt("list, activityType=running, limit=30", () =>
    client.getJson<Summary[]>(A, { start: 0, limit: 30, activityType: "running" }),
  );
  if (all) {
    log(`  unfiltered count=${all.length}`);
    const typeKeys = new Set(
      all.map((a) => String((a["activityType"] as Summary | undefined)?.["typeKey"] ?? "?")),
    );
    log(`  activity typeKeys seen (category labels, not personal): ${[...typeKeys].join(", ")}`);
    save("activity-list.shape.json", shapeOf(all));
  }
  if (runs) {
    log(`  running-only count=${runs.length}`);
    save("activity-list-running.shape.json", shapeOf(runs));
  }
  // Pagination: do consecutive pages return disjoint ids?
  const p1 = await attempt("page start=0 limit=3", () =>
    client.getJson<Summary[]>(A, { start: 0, limit: 3, activityType: "running" }),
  );
  const p2 = await attempt("page start=3 limit=3", () =>
    client.getJson<Summary[]>(A, { start: 3, limit: 3, activityType: "running" }),
  );
  if (p1 && p2) {
    const ids1 = new Set(p1.map((a) => a["activityId"]));
    log(`  pages disjoint=${p2.every((a) => !ids1.has(a["activityId"]))} sizes=${p1.length},${p2.length}`);
  }
  const dated = await attempt("date filter startDate/endDate (last 14 days)", () =>
    client.getJson<Summary[]>(A, { start: 0, limit: 99, startDate: isoDay(-14), endDate: isoDay(0) }),
  );
  if (dated) log(`  date-filtered count=${dated.length}`);
  const sorted = await attempt("sortOrder=asc limit=1", () =>
    client.getJson<Summary[]>(A, { start: 0, limit: 1, sortOrder: "asc" }),
  );
  if (sorted) log(`  asc sort returned=${sorted.length}`);

  const newestRun = runs?.[0];
  const runId = newestRun ? Number(newestRun["activityId"]) : undefined;

  log("\n== 2. Activity detail ==");
  if (runId !== undefined) {
    const detail = await attempt("activity detail (newest run)", () =>
      client.getJson<Summary>(`/activity-service/activity/${runId}`),
    );
    if (detail) {
      const shape = shapeOf([detail]);
      save("activity-detail.shape.json", shape);
      const keys = Object.keys(shape);
      log(`  field paths=${keys.length}`);
      for (const needle of ["split", "lap", "zone", "Zone", "trainingEffect", "vO2", "vo2", "recovery", "performance"]) {
        const hits = keys.filter((k) => k.includes(needle));
        log(`  paths containing "${needle}": ${hits.length}${hits.length ? " e.g. " + hits.slice(0, 6).join(", ") : ""}`);
      }
    }
    await attempt("activity workouts", () =>
      client.getJson<unknown[]>(`/activity-service/activity/${runId}/workouts`),
    );
  } else log("  no running activity found; skipping");

  log("\n== 3. FIT download ==");
  if (runId !== undefined) {
    const zip = await attempt("download ZIP (newest run)", () =>
      client.getBuffer(`/download-service/files/activity/${runId}`),
    );
    if (zip) {
      log(`  zip bytes=${zip.length}`);
      const files = unzipSync(zip);
      const names = Object.keys(files).map((n) => n.replace(/^.*\./, "."));
      log(`  zip entries (extensions only)=${names.join(", ")}`);
      const fitName = Object.keys(files).find((n) => n.toLowerCase().endsWith(".fit"));
      const fit = fitName ? files[fitName] : undefined;
      if (fit) {
        const stream = Stream.fromByteArray(Array.from(fit));
        const decoder = new Decoder(stream);
        log(`  isFIT=${decoder.isFIT()} integrity=${decoder.checkIntegrity()}`);
        const { messages, errors } = decoder.read();
        log(`  decode errors=${errors.length}`);
        const summary: Record<string, { count: number; fields: Record<string, number> }> = {};
        for (const [msgName, list] of Object.entries(messages as Record<string, Record<string, unknown>[]>)) {
          const entry: { count: number; fields: Record<string, number> } = (summary[msgName] = {
            count: list.length,
            fields: {},
          });
          for (const m of list) for (const f of Object.keys(m)) entry.fields[f] = (entry.fields[f] ?? 0) + 1;
        }
        save("fit-messages.fields.json", summary);
        log(`  message types: ${Object.entries(summary).map(([k, v]) => `${k}(${v.count})`).join(", ")}`);
        for (const name of ["sessionMesgs", "lapMesgs", "recordMesgs"]) {
          const s = summary[name];
          if (s) log(`  ${name} fields: ${Object.keys(s.fields).join(", ")}`);
        }
        const allFields = new Set(Object.values(summary).flatMap((s) => Object.keys(s.fields)));
        for (const needle of ["TrainingEffect", "trainingEffect", "vo2", "Vo2", "recovery", "Recovery", "performance", "Performance", "timeInHrZone", "hrZone", "HrZone"]) {
          const hits = [...allFields].filter((f) => f.includes(needle));
          log(`  FIT fields containing "${needle}": ${hits.length ? hits.join(", ") : "NONE"}`);
        }
        const unknowns = Object.keys(summary).filter((k) => /^\d+$/.test(k) || k.startsWith("unknown"));
        log(`  message types with unknown/numeric names: ${unknowns.length}`);
      }
    }
  }

  log("\n== 4. Health endpoints (yesterday / last 7 days) ==");
  const y = isoDay(-1);
  const w0 = isoDay(-7);
  const probes: Array<[string, () => Promise<unknown>, string]> = [
    ["hrv range (7d)", () => client.getJson(`/hrv-service/hrv/daily/${w0}/${y}`), "hrv.shape.json"],
    ["sleep summaries (7d)", () => client.getJson("/sleep-service/sleep/dailySleepSummariesByDate", { startDate: w0, endDate: y }), "sleep.shape.json"],
    ["daily heart rate (yesterday)", () => client.getJson("/wellness-service/wellness/dailyHeartRate", { date: y }), "daily-hr.shape.json"],
    ["VO2max daily (30d, running)", () => client.getJson(`/metrics-service/metrics/maxmet/daily/${isoDay(-30)}/${y}`, { sport: ["RUNNING"] }), "vo2max.shape.json"],
    ["HR zones config", () => client.getJson("/biometric-service/heartRateZones/v2"), "hr-zones.shape.json"],
    ["user daily summary (yesterday)", () => client.getJson("/usersummary-service/usersummary/daily", { calendarDate: y }), "user-summary.shape.json"],
    ["fitness age (yesterday)", () => client.getJson(`/fitnessage-service/fitnessage/v2/${y}`), "fitness-age.shape.json"],
  ];
  for (const [label, fn, file] of probes) {
    const data = await attempt(label, fn);
    if (data !== undefined) {
      const shape = shapeOf([data]);
      save(file, shape);
      log(`    -> ${Array.isArray(data) ? `array len=${data.length}` : "object"}, field paths=${Object.keys(shape).length}`);
    }
  }
  // Date-window limits: try progressively wider ranges on the documented-31-day sleep endpoint.
  for (const days of [31, 32]) {
    await attempt(`sleep window ${days}d`, () =>
      client.getJson("/sleep-service/sleep/dailySleepSummariesByDate", { startDate: isoDay(-days), endDate: y }),
    );
  }
  for (const days of [90, 400]) {
    await attempt(`hrv window ${days}d`, () => client.getJson(`/hrv-service/hrv/daily/${isoDay(-days)}/${y}`));
  }

  log("\nDone. Schema summaries are in backend/.data/spike/ (gitignored).");
}

main().catch((e: unknown) => {
  console.error("spike aborted:", (e as Error).name);
  process.exit(1);
});
