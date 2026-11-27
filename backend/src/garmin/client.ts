import {
  GarminUnreachableError,
  KeyRejectedError,
  RateLimitedError,
  type FetchLike,
  type TokenService,
} from "./tokenService.js";

const BASE_URL = "https://personal.connectapi.garmin.com";

/** A non-retryable 4xx from Garmin (e.g. 404 for an unknown activity). */
export class GarminHttpError extends Error {
  constructor(public readonly status: number) {
    super(`garmin_http_${status}`);
    this.name = "GarminHttpError";
  }
}

export interface GarminClient {
  get(path: string, query?: Record<string, string | number | boolean | string[]>): Promise<Response>;
  getJson<T = unknown>(path: string, query?: Record<string, string | number | boolean | string[]>): Promise<T>;
  getBuffer(path: string): Promise<Uint8Array>;
}

/**
 * The ONLY place that adds auth headers for Garmin data calls.
 * - Bearer token from getAccessToken() (Phase 1).
 * - 401: discard the token and retry ONCE, then KeyRejectedError.
 * - 429: back off (Retry-After if numeric, capped) up to maxRetries429, then RateLimitedError.
 * Never logs URLs with payloads, tokens or bodies.
 */
export function createGarminClient(deps: {
  tokens: TokenService;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxRetries429?: number;
  maxBackoffMs?: number;
  timeoutMs?: number;
}): GarminClient {
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((i, init) => fetch(i, init));
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const maxRetries429 = deps.maxRetries429 ?? 3;
  const maxBackoffMs = deps.maxBackoffMs ?? 60_000;
  const timeoutMs = deps.timeoutMs ?? 30_000;

  function buildUrl(path: string, query?: Record<string, string | number | boolean | string[]>): string {
    const url = new URL(path, BASE_URL);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, item);
      else url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  async function once(url: string, token: string): Promise<Response> {
    try {
      return await fetchImpl(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "*/*" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new GarminUnreachableError();
    }
  }

  async function get(
    path: string,
    query?: Record<string, string | number | boolean | string[]>,
  ): Promise<Response> {
    const url = buildUrl(path, query);
    let token = await deps.tokens.getAccessToken();
    let refreshed = false;
    let attempts429 = 0;

    for (;;) {
      const res = await once(url, token);
      if (res.status === 401) {
        if (refreshed) throw new KeyRejectedError();
        refreshed = true;
        token = await deps.tokens.refreshAfter401();
        continue;
      }
      if (res.status === 429) {
        const header = res.headers.get("retry-after");
        if (attempts429 >= maxRetries429) throw new RateLimitedError(header ?? undefined);
        const secs = header !== null && /^\d+$/.test(header) ? Number(header) : 2 ** attempts429;
        attempts429++;
        await sleep(Math.min(secs * 1000, maxBackoffMs));
        continue;
      }
      if (res.status >= 500) throw new GarminUnreachableError();
      if (!res.ok) throw new GarminHttpError(res.status);
      return res;
    }
  }

  return {
    get,
    async getJson<T>(path: string, query?: Record<string, string | number | boolean | string[]>) {
      const res = await get(path, query);
      try {
        return (await res.json()) as T;
      } catch {
        throw new GarminUnreachableError();
      }
    },
    async getBuffer(path: string) {
      const res = await get(path);
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}
