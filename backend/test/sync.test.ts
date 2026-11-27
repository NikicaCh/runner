import { Encoder, Profile } from "@garmin/fitsdk";
import { zipSync } from "fflate";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, migrate, type Db } from "../src/db.js";
import { createApiKeyStore } from "../src/garmin/apiKeyStore.js";
import { createGarminClient, GarminHttpError, type GarminClient } from "../src/garmin/client.js";
import {
  createTokenService,
  GarminUnreachableError,
  KeyRejectedError,
  RateLimitedError,
  type FetchLike,
} from "../src/garmin/tokenService.js";
import { createApp } from "../src/index.js";
import { decodeFitZip, FitDecodeError, type FitDecoder } from "../src/sync/fitDecoder.js";
import { createRepo } from "../src/sync/repo.js";
import { createSyncService } from "../src/sync/syncService.js";

// ---------- synthetic fixtures (no real data) ----------
type Raw = Record<string, unknown>;
function activity(id: number, day: string, type = "running", extra: Raw = {}): Raw {
  return {
    activityId: id,
    activityName: "SYNTHETIC-NAME",
    startTimeGMT: `${day} 07:00:00`,
    startTimeLocal: `${day} 09:00:00`,
    activityType: { typeId: 1, typeKey: type, parentTypeId: 17 },
    eventType: { typeId: 9, typeKey: "uncategorized" },
    distance: 10000,
    duration: 3000,
    averageSpeed: 3.333,
    averageHR: 150,
    averageRunningCadenceInStepsPerMinute: 170,
    hrTimeInZone_1: 60,
    hrTimeInZone_2: 600,
    ownerFullName: "SYNTHETIC-OWNER",
    startLatitude: 12.345,
    startLongitude: 54.321,
    ...extra,
  };
}
const FAKE_ZIP = new Uint8Array([1, 2, 3]);
const okDecoder: FitDecoder = () => ({
  laps: [
    { lapIndex: 0, startTimeUtc: null, distanceM: 1000, durationS: 300, avgSpeedMps: 3.3, avgHr: 150, maxHr: 160, avgCadenceSpm: 170, ascentM: 1, descentM: 2 },
  ],
});

/** A fake Garmin: serves a list by `start`/`limit`/`startDate`, records calls. */
function fakeClient(items: Raw[], opts: { failDownload?: (id: number) => unknown; delayMs?: number } = {}) {
  const listCalls: Record<string, unknown>[] = [];
  const downloads: number[] = [];
  const client: GarminClient = {
    get: vi.fn(),
    async getJson<T>(_p: string, q?: Record<string, unknown>) {
      listCalls.push({ ...q });
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      const start = Number(q?.["start"] ?? 0);
      const limit = Number(q?.["limit"] ?? 99);
      return items.slice(start, start + limit) as T;
    },
    async getBuffer(p: string) {
      const id = Number(p.split("/").pop());
      downloads.push(id);
      const f = opts.failDownload?.(id);
      if (f) throw f;
      return FAKE_ZIP;
    },
  };
  return { client, listCalls, downloads };
}

let tmp: string;
let db: Db;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sync-test-"));
  db = openDb(":memory:");
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function service(client: GarminClient, decode: FitDecoder = okDecoder, pageSize = 2, now?: () => number) {
  const repo = createRepo(db);
  const sync = createSyncService({
    repo, client, decode, rawDir: path.join(tmp, "raw"), defaultWeeks: 12, pageSize,
    ...(now ? { now } : {}),
  });
  return { repo, sync };
}

const NOW = Date.parse("2026-11-27T12:00:00Z");

// ---------- tests ----------
describe("migrations", () => {
  it("are idempotent", () => {
    const dir = path.resolve(import.meta.dirname, "..", "migrations");
    migrate(db, dir);
    migrate(db, dir);
    const n = (db.prepare("SELECT COUNT(*) c FROM schema_migrations").get() as { c: number }).c;
    expect(n).toBe(1);
  });

  it("creates the DB file with 0600 in a 0700 dir", () => {
    const file = path.join(tmp, "data", "app.db");
    openDb(file).close();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });
});

describe("sync", () => {
  const items = [
    activity(5, "2026-11-25"),
    activity(4, "2026-11-24", "cycling"),
    activity(3, "2026-11-23", "treadmill_running"),
    activity(2, "2026-11-22"),
    activity(1, "2026-11-21", "trail_running"),
  ];

  it("paginates through all pages", async () => {
    const { client, listCalls } = fakeClient(items);
    const { sync, repo } = service(client, okDecoder, 2, () => NOW);
    await sync.start().done;
    expect(listCalls.map((c) => c["start"])).toEqual([0, 2, 4]);
    expect(repo.counts().activities).toBe(5);
  });

  it("is idempotent: syncing twice duplicates nothing", async () => {
    const { client } = fakeClient(items);
    const { sync, repo } = service(client, okDecoder, 2, () => NOW);
    await sync.start().done;
    const snapshot = JSON.stringify(db.prepare("SELECT * FROM activity_laps ORDER BY activity_id, lap_index").all());
    await sync.start().done;
    expect(repo.counts().activities).toBe(5);
    expect(JSON.stringify(db.prepare("SELECT * FROM activity_laps ORDER BY activity_id, lap_index").all())).toBe(snapshot);
    expect((db.prepare("SELECT COUNT(*) c FROM activity_hr_zone_time").get() as { c: number }).c).toBe(10);
  });

  it("first sync uses the default window, later syncs go incremental from newest minus overlap", async () => {
    const f = fakeClient(items);
    const { sync } = service(f.client, okDecoder, 99, () => NOW);
    await sync.start().done;
    expect(f.listCalls[0]!["startDate"]).toBe("2026-09-04"); // 12 weeks before NOW
    await sync.start().done;
    expect(f.listCalls[1]!["startDate"]).toBe("2026-11-23"); // newest 11-25 minus 2 days
    await sync.start({ since: "2026-10-01" }).done;
    expect(f.listCalls[2]!["startDate"]).toBe("2026-10-01");
  });

  it("downloads and decodes FIT only for running-type activities, once", async () => {
    const f = fakeClient(items);
    const { sync, repo } = service(f.client, okDecoder, 99, () => NOW);
    await sync.start().done;
    expect(f.downloads.sort()).toEqual([1, 2, 3, 5]); // not 4 (cycling)
    expect(repo.counts().withFit).toBe(4);
    await sync.start().done;
    expect(f.downloads.length).toBe(4); // nothing re-downloaded
  });

  it("one bad activity does not abort the sync; failed decodes are retried later", async () => {
    let fail = true;
    const f = fakeClient(items, { failDownload: (id) => (id === 2 && fail ? new GarminHttpError(404) : undefined) });
    const { sync, repo } = service(f.client, okDecoder, 99, () => NOW);
    await sync.start().done;
    expect(repo.counts()).toEqual({ activities: 5, withFit: 3 });
    expect(sync.status().lastError).toBe("partial_failure");
    expect((db.prepare("SELECT fit_error e FROM activities WHERE activity_id = 2").get() as { e: string }).e).toBe("http_404");
    fail = false;
    await sync.start().done;
    expect(repo.counts().withFit).toBe(4);
    expect(sync.status().lastError).toBeUndefined();
    expect(f.downloads.filter((i) => i === 5).length).toBe(1);
  });

  it("a decode failure is recorded without aborting, and the bad zip is not kept", async () => {
    const f = fakeClient([activity(1, "2026-11-25")]);
    const bad: FitDecoder = () => { throw new FitDecodeError(); };
    const { sync, repo } = service(f.client, bad, 99, () => NOW);
    await sync.start().done;
    expect(repo.counts()).toEqual({ activities: 1, withFit: 0 });
    expect(fs.existsSync(path.join(tmp, "raw", "1.zip"))).toBe(false);
  });

  it("a rejected key aborts the sync and reports key_rejected", async () => {
    const f = fakeClient(items, { failDownload: () => new KeyRejectedError() });
    const { sync } = service(f.client, okDecoder, 99, () => NOW);
    await sync.start().done;
    expect(sync.status().lastError).toBe("key_rejected");
  });

  it("only one sync at a time (409 on the second POST)", async () => {
    const f = fakeClient(items, { delayMs: 30 });
    const { sync, repo } = service(f.client, okDecoder, 99, () => NOW);
    const store = createApiKeyStore({ keyFile: path.join(tmp, "k") });
    const tokens = createTokenService({ store, fetchImpl: vi.fn<FetchLike>() });
    const app = createApp({ config: { frontendOrigin: "http://localhost:3000" }, store, tokens, data: { sync, repo } });
    const a = await request(app).post("/api/sync").send({});
    expect(a.status).toBe(202);
    const b = await request(app).post("/api/sync").send({});
    expect(b.status).toBe(409);
    expect((await request(app).get("/api/sync/status")).body.running).toBe(true);
    await vi.waitFor(() => expect(sync.status().running).toBe(false));
    expect((await request(app).post("/api/sync").send({ since: "not a date" })).status).toBe(400);
  });

  it("stores SI units and converts only at the display edge", async () => {
    const f = fakeClient([activity(1, "2026-11-25")]);
    const { sync, repo } = service(f.client, okDecoder, 99, () => NOW);
    await sync.start().done;
    const row = db.prepare("SELECT distance_m, duration_s, avg_speed_mps, start_time_utc FROM activities").get() as Record<string, unknown>;
    expect(row).toEqual({ distance_m: 10000, duration_s: 3000, avg_speed_mps: 3.333, start_time_utc: "2026-11-25T07:00:00Z" });
    const page = repo.listActivities({ limit: 10 });
    expect(page.items[0]!.avgPaceSecPerKm).toBe(300); // 3000 s / 10 km
  });

  it("strips owner and location fields from stored summary JSON", async () => {
    const f = fakeClient([activity(1, "2026-11-25")]);
    const { sync } = service(f.client, okDecoder, 99, () => NOW);
    await sync.start().done;
    const json = (db.prepare("SELECT summary_json j FROM activities").get() as { j: string }).j;
    expect(json).not.toContain("SYNTHETIC-OWNER");
    expect(json).not.toContain("12.345");
    expect(json).toContain("SYNTHETIC-NAME");
  });
});

describe("GET /api/activities", () => {
  it("returns summaries only: no raw JSON, owner data or file paths; paginates by cursor", async () => {
    const f = fakeClient([activity(3, "2026-11-25"), activity(2, "2026-11-24"), activity(1, "2026-11-23")]);
    const { sync, repo } = service(f.client, okDecoder, 99, () => NOW);
    await sync.start().done;
    const store = createApiKeyStore({ keyFile: path.join(tmp, "k") });
    const tokens = createTokenService({ store, fetchImpl: vi.fn<FetchLike>() });
    const app = createApp({ config: { frontendOrigin: "http://localhost:3000" }, store, tokens, data: { sync, repo } });

    const r1 = await request(app).get("/api/activities?limit=2");
    expect(r1.body.items.map((i: { id: number }) => i.id)).toEqual([3, 2]);
    expect(Object.keys(r1.body.items[0]).sort()).toEqual(
      ["avgHr", "avgPaceSecPerKm", "distanceM", "durationS", "id", "startTimeLocal", "startTimeUtc", "type"],
    );
    const r2 = await request(app).get(`/api/activities?limit=2&cursor=${encodeURIComponent(r1.body.nextCursor)}`);
    expect(r2.body.items.map((i: { id: number }) => i.id)).toEqual([1]);
    expect(r2.body.nextCursor).toBeNull();
    const text = JSON.stringify([r1.body, r2.body]);
    for (const leak of ["SYNTHETIC-OWNER", "SYNTHETIC-NAME", "12.345", tmp, ".zip", "summary_json", "raw"]) {
      expect(text).not.toContain(leak);
    }
    expect((await request(app).get("/api/activities?limit=abc")).status).toBe(400);
  });
});

describe("garmin client", () => {
  const ok = () => new Response("[]", { status: 200 });
  function setup(fetchData: FetchLike, sleep = vi.fn().mockResolvedValue(undefined)) {
    const exchange = vi.fn<FetchLike>().mockImplementation(async () => new Response("fake-token-1"));
    fs.mkdirSync(tmp, { recursive: true });
    const keyFile = path.join(tmp, "key");
    fs.writeFileSync(keyFile, "fake-key");
    const tokens = createTokenService({ store: createApiKeyStore({ keyFile }), fetchImpl: exchange });
    const client = createGarminClient({ tokens, fetchImpl: fetchData, sleep, maxRetries429: 3 });
    return { client, exchange, sleep };
  }

  it("401 triggers exactly one token re-exchange, then succeeds", async () => {
    const data = vi.fn<FetchLike>().mockResolvedValueOnce(new Response("x", { status: 401 })).mockResolvedValueOnce(ok());
    const { client, exchange } = setup(data);
    await client.getJson("/x");
    expect(exchange).toHaveBeenCalledTimes(2); // initial + one re-exchange
    expect(data).toHaveBeenCalledTimes(2);
  });

  it("a second 401 fails with key_rejected (no more re-exchanges)", async () => {
    const data = vi.fn<FetchLike>().mockImplementation(async () => new Response("x", { status: 401 }));
    const { client, exchange } = setup(data);
    await expect(client.getJson("/x")).rejects.toBeInstanceOf(KeyRejectedError);
    expect(exchange).toHaveBeenCalledTimes(2);
  });

  it("429 backs off with a retry cap, honouring Retry-After", async () => {
    const data = vi.fn<FetchLike>().mockImplementation(async () => new Response("x", { status: 429, headers: { "retry-after": "7" } }));
    const { client, sleep } = setup(data);
    await expect(client.getJson("/x")).rejects.toBeInstanceOf(RateLimitedError);
    expect(data).toHaveBeenCalledTimes(4); // 1 + 3 retries
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledWith(7000);
  });

  it("429 then success recovers", async () => {
    const data = vi.fn<FetchLike>().mockResolvedValueOnce(new Response("x", { status: 429 })).mockResolvedValueOnce(ok());
    const { client } = setup(data);
    await expect(client.getJson("/x")).resolves.toEqual([]);
  });

  it("maps 5xx/network to unreachable and other 4xx to GarminHttpError; sends Bearer", async () => {
    const d5 = vi.fn<FetchLike>().mockResolvedValue(new Response("x", { status: 503 }));
    await expect(setup(d5).client.getJson("/x")).rejects.toBeInstanceOf(GarminUnreachableError);
    const dn = vi.fn<FetchLike>().mockRejectedValue(new Error("boom"));
    await expect(setup(dn).client.getJson("/x")).rejects.toBeInstanceOf(GarminUnreachableError);
    const d4 = vi.fn<FetchLike>().mockResolvedValue(new Response("x", { status: 404 }));
    await expect(setup(d4).client.getJson("/x")).rejects.toBeInstanceOf(GarminHttpError);
    const okd = vi.fn<FetchLike>().mockResolvedValue(ok());
    await setup(okd).client.getJson("/x", { a: 1 });
    expect((okd.mock.calls[0]![1]!.headers as Record<string, string>)["Authorization"]).toBe("Bearer fake-token-1");
  });
});

// The SDK's Mesg type is stricter than what its encoder accepts at runtime.
const put = (enc: Encoder, n: number, m: Record<string, unknown>) => enc.onMesg(n, m as never);

describe("FIT decoding (synthetic file built with the SDK encoder)", () => {
  function syntheticZip(): Uint8Array {
    const enc = new Encoder();
    put(enc, Profile.MesgNum.FILE_ID!, { manufacturer: "development", product: 1, timeCreated: new Date(Date.UTC(2000, 0, 1)), type: "activity" });
    for (let i = 0; i < 2; i++) {
      put(enc, Profile.MesgNum.LAP!, {
        timestamp: new Date(Date.UTC(2000, 0, 1, 7, 10 * (i + 1))),
        startTime: new Date(Date.UTC(2000, 0, 1, 7, 10 * i)),
        totalDistance: 1000,
        totalTimerTime: 300,
        enhancedAvgSpeed: 3.333,
        avgHeartRate: 150 + i,
        maxHeartRate: 160,
        avgCadence: 85,
        totalAscent: 5,
        totalDescent: 4,
      });
    }
    return zipSync({ "synthetic.fit": enc.close() });
  }

  it("decodes laps in SI units, cadence in steps/min", () => {
    const { laps } = decodeFitZip(syntheticZip());
    expect(laps).toHaveLength(2);
    expect(laps[0]).toMatchObject({ lapIndex: 0, startTimeUtc: "2000-01-01T07:00:00.000Z", distanceM: 1000, durationS: 300, avgHr: 150, avgCadenceSpm: 170 });
    expect(laps[1]!.avgHr).toBe(151);
  });

  it("rejects garbage with FitDecodeError", () => {
    expect(() => decodeFitZip(new Uint8Array([1, 2, 3]))).toThrow(FitDecodeError);
    expect(() => decodeFitZip(zipSync({ "a.fit": new Uint8Array([1, 2, 3]) }))).toThrow(FitDecodeError);
  });
});

describe("no payloads in logs", () => {
  it("a full sync logs nothing sensitive", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const f = fakeClient([activity(1, "2026-11-25", "running", { activityName: "SYNTHETIC-NAME" })]);
    const { sync } = service(f.client, okDecoder, 99, () => NOW);
    await sync.start().done;
    for (const s of spies) {
      const text = JSON.stringify(s.mock.calls);
      expect(text).not.toContain("SYNTHETIC");
      expect(text).not.toContain("12.345");
    }
  });
});
