import type { ApiKeyStore } from "./apiKeyStore.js";

const TOKEN_URL =
  "https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token";

const MAX_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export class NotConnectedError extends Error {
  constructor() {
    super("not_connected");
    this.name = "NotConnectedError";
  }
}
export class KeyRejectedError extends Error {
  constructor() {
    super("key_rejected");
    this.name = "KeyRejectedError";
  }
}
export class RateLimitedError extends Error {
  constructor(public readonly retryAfter?: string) {
    super("rate_limited");
    this.name = "RateLimitedError";
  }
}
export class GarminUnreachableError extends Error {
  constructor() {
    super("garmin_unreachable");
    this.name = "GarminUnreachableError";
  }
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

/**
 * ALL knowledge of Garmin's token response shape lives here.
 * The docs do not specify it. We accept the standard OAuth2 names
 * (`access_token`, `expires_in` seconds) and fail closed otherwise.
 * TODO: verify against a real response (locally, never logging the token).
 */
function parseTokenResponse(text: string, now: number): CachedToken {
  const raw = text.trim();
  if (raw === "") throw new GarminUnreachableError();

  // Verified with a real key (2026-11-27): the exchange succeeds with this
  // parsing. Garmin's own Python client (garmin/connect-personal-api-python)
  // reads the body as the raw JWT in plain text, with expiry in the JWT `exp`
  // claim. We also accept a JSON body with OAuth2-style names as a fallback.
  let token: string;
  let lifetime = MAX_TOKEN_LIFETIME_MS;
  if (raw.startsWith("{")) {
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new GarminUnreachableError();
    }
    const t = o["access_token"];
    if (typeof t !== "string" || t === "") throw new GarminUnreachableError();
    token = t;
    const expiresIn = o["expires_in"];
    if (typeof expiresIn === "number" && expiresIn > 0) lifetime = expiresIn * 1000;
  } else {
    token = raw;
    const expMs = jwtExpiryMs(raw);
    if (expMs !== null) lifetime = expMs - now;
  }
  if (lifetime <= 0) throw new GarminUnreachableError();
  return { token, expiresAt: now + Math.min(lifetime, MAX_TOKEN_LIFETIME_MS) };
}

/** Reads the unverified `exp` claim (seconds since epoch) of a JWT, as ms. */
function jwtExpiryMs(jwt: string): number | null {
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

export interface TokenService {
  getAccessToken(): Promise<string>;
  /** Exchange a candidate key WITHOUT storing anything. Throws typed errors. */
  exchange(key: string): Promise<CachedToken>;
  /** Seed the cache after a successful exchange. */
  setCached(t: CachedToken): void;
  clear(): void;
  /** For callers whose Garmin data call got a 401: discard and re-exchange once. */
  refreshAfter401(): Promise<string>;
}

export function createTokenService(deps: {
  store: ApiKeyStore;
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}): TokenService {
  const { store } = deps;
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((i, init) => fetch(i, init));
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;

  let cached: CachedToken | null = null;
  let inflight: Promise<string> | null = null;

  async function exchange(key: string): Promise<CachedToken> {
    let res: Response;
    try {
      res = await fetchImpl(TOKEN_URL, {
        method: "POST",
        headers: { Authorization: `ApiKey ${key}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new GarminUnreachableError();
    }
    if (res.status === 401 || res.status === 403) throw new KeyRejectedError();
    if (res.status === 429) {
      throw new RateLimitedError(res.headers.get("retry-after") ?? undefined);
    }
    if (!res.ok) throw new GarminUnreachableError();
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw new GarminUnreachableError();
    }
    return parseTokenResponse(text, now());
  }

  function isFresh(t: CachedToken | null): t is CachedToken {
    return t !== null && t.expiresAt - REFRESH_MARGIN_MS > now();
  }

  function exchangeStored(): Promise<string> {
    if (inflight) return inflight;
    inflight = (async () => {
      const stored = await store.read();
      if (!stored) throw new NotConnectedError();
      const t = await exchange(stored.key);
      cached = t;
      return t.token;
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  return {
    exchange,
    setCached(t) {
      cached = t;
    },
    clear() {
      cached = null;
    },
    async getAccessToken() {
      if (isFresh(cached)) return cached.token;
      return exchangeStored();
    },
    refreshAfter401() {
      cached = null;
      return exchangeStored();
    },
  };
}
