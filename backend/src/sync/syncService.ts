import fs from "node:fs";
import path from "node:path";
import { GarminHttpError, type GarminClient } from "../garmin/client.js";
import { mapError } from "../garmin/errors.js";
import { KeyRejectedError, NotConnectedError } from "../garmin/tokenService.js";
import { isRunningType, mapSummary } from "./activityMapper.js";
import type { FitDecoder } from "./fitDecoder.js";
import type { Repo } from "./repo.js";

const LIST_PATH = "/activitylist-service/activities/search/activities";
const OVERLAP_MS = 2 * 86_400_000;
const MAX_PAGES = 200;

export class SyncBusyError extends Error {
  constructor() {
    super("sync_running");
    this.name = "SyncBusyError";
  }
}

export interface SyncStatus {
  running: boolean;
  lastSyncAt: string | null;
  lastError?: string;
  counts: { activities: number; withFit: number };
}

export interface SyncService {
  /** Starts a sync in the background. Throws SyncBusyError if one is running. */
  start(opts?: { since?: string }): { done: Promise<void> };
  status(): SyncStatus;
}

function errorCode(err: unknown): string {
  if (err instanceof GarminHttpError) return `http_${err.status}`;
  if (err instanceof Error && err.name === "FitDecodeError") return "fit_decode_failed";
  return mapError(err).body.error;
}

const isFatal = (err: unknown) => err instanceof KeyRejectedError || err instanceof NotConnectedError;

export function createSyncService(deps: {
  repo: Repo;
  client: GarminClient;
  decode: FitDecoder;
  rawDir: string;
  defaultWeeks: number;
  now?: () => number;
  pageSize?: number;
  concurrency?: number;
}): SyncService {
  const { repo, client, decode, rawDir } = deps;
  const now = deps.now ?? Date.now;
  const pageSize = deps.pageSize ?? 50;
  const concurrency = deps.concurrency ?? 2;
  let running = false;

  function windowStart(since?: string): string {
    let ms: number;
    if (since) ms = Date.parse(since);
    else {
      const newest = repo.newestStartUtc();
      ms = newest ? Date.parse(newest) - OVERLAP_MS : now() - deps.defaultWeeks * 7 * 86_400_000;
    }
    return new Date(ms).toISOString().slice(0, 10);
  }

  async function fetchFit(id: number): Promise<void> {
    const file = path.join(rawDir, `${id}.zip`);
    let zip: Uint8Array;
    if (fs.existsSync(file)) zip = new Uint8Array(fs.readFileSync(file));
    else {
      zip = await client.getBuffer(`/download-service/files/activity/${id}`);
      fs.mkdirSync(rawDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, zip, { mode: 0o600 });
    }
    try {
      const { laps } = decode(zip);
      repo.saveLaps(id, laps, new Date(now()).toISOString());
    } catch (err) {
      fs.rmSync(file, { force: true }); // maybe a bad download: re-fetch next time
      throw err;
    }
  }

  async function run(since?: string): Promise<void> {
    let failures = 0;
    try {
      const startDate = windowStart(since);
      const syncedAt = new Date(now()).toISOString();
      for (let page = 0; page < MAX_PAGES; page++) {
        const items = await client.getJson<Record<string, unknown>[]>(LIST_PATH, {
          start: page * pageSize,
          limit: pageSize,
          startDate,
        });
        for (const raw of items) {
          const row = mapSummary(raw);
          if (!row) { failures++; continue; }
          repo.saveActivity(row, syncedAt);
        }
        if (items.length < pageSize) break;
      }

      const queue = repo.pendingFitIds();
      let fatal: unknown;
      const worker = async () => {
        for (let id = queue.shift(); id !== undefined && !fatal; id = queue.shift()) {
          try {
            await fetchFit(id);
          } catch (err) {
            if (isFatal(err)) { fatal = err; return; }
            failures++;
            repo.setFitError(id, errorCode(err));
          }
        }
      };
      await Promise.all(Array.from({ length: concurrency }, worker));
      if (fatal) throw fatal;

      repo.setState("lastSyncAt", new Date(now()).toISOString());
      repo.setState("lastError", failures > 0 ? "partial_failure" : null);
    } catch (err) {
      repo.setState("lastError", errorCode(err));
    } finally {
      running = false;
    }
  }

  return {
    start(opts) {
      if (running) throw new SyncBusyError();
      running = true;
      return { done: run(opts?.since) };
    },
    status() {
      const lastError = repo.getState("lastError");
      return {
        running,
        lastSyncAt: repo.getState("lastSyncAt"),
        ...(lastError ? { lastError } : {}),
        counts: repo.counts(),
      };
    },
  };
}
