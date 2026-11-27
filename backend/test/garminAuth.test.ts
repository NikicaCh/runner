import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/index.js";
import { createApiKeyStore } from "../src/garmin/apiKeyStore.js";
import { mapError } from "../src/garmin/errors.js";
import {
  createTokenService,
  GarminUnreachableError,
  NotConnectedError,
  type FetchLike,
} from "../src/garmin/tokenService.js";

const FAKE_KEY = "fake-key-AAAA-0000";
const FAKE_TOKEN = "fake-token-ZZZZ-9999";
const ORIGIN = "http://localhost:3000";

const ok = (extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ access_token: FAKE_TOKEN, expires_in: 86400, ...extra }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const status = (code: number, headers: Record<string, string> = {}) =>
  new Response("raw garmin body SECRET-DETAIL", { status: code, headers });

let tmp: string;
let keyFile: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "garmin-test-"));
  keyFile = path.join(tmp, "sub", "personal-api-key");
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function setup(fetchImpl: FetchLike, envApiKey?: string) {
  const store = createApiKeyStore({ keyFile, envApiKey });
  const tokens = createTokenService({ store, fetchImpl });
  const app = createApp({
    config: { frontendOrigin: ORIGIN },
    store,
    tokens,
    putKeyLimit: { windowMs: 60_000, limit: 100 },
  });
  return { store, tokens, app };
}

describe("PUT /api/garmin/key", () => {
  it("exchanges a valid key, saves it (0600 in 0700 dir), responds connected", async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(ok());
    const { app } = setup(fetchMock);
    const res = await request(app).put("/api/garmin/key").send({ apiKey: `  ${FAKE_KEY}  ` });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ connected: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]![1]!;
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(`ApiKey ${FAKE_KEY}`);
    expect(fs.readFileSync(keyFile, "utf8")).toBe(FAKE_KEY);
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(keyFile)).mode & 0o777).toBe(0o700);
    expect(JSON.stringify(res.body)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(res.body)).not.toContain(FAKE_TOKEN);
  });

  it("does NOT save a rejected key and returns 401 key_rejected", async () => {
    const { app } = setup(vi.fn<FetchLike>().mockResolvedValue(status(401)));
    const res = await request(app).put("/api/garmin/key").send({ apiKey: FAKE_KEY });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "key_rejected" });
    expect(fs.existsSync(keyFile)).toBe(false);
  });

  it("maps 429 (with retryAfter) and 5xx / network errors", async () => {
    const r429 = setup(vi.fn<FetchLike>().mockResolvedValue(status(429, { "retry-after": "30" })));
    const a = await request(r429.app).put("/api/garmin/key").send({ apiKey: FAKE_KEY });
    expect(a.status).toBe(429);
    expect(a.body).toEqual({ error: "rate_limited", retryAfter: "30" });

    const r5 = setup(vi.fn<FetchLike>().mockResolvedValue(status(503)));
    const b = await request(r5.app).put("/api/garmin/key").send({ apiKey: FAKE_KEY });
    expect(b.status).toBe(502);
    expect(b.body).toEqual({ error: "garmin_unreachable" });

    const rn = setup(vi.fn<FetchLike>().mockRejectedValue(new Error("ECONNRESET secret")));
    const c = await request(rn.app).put("/api/garmin/key").send({ apiKey: FAKE_KEY });
    expect(c.status).toBe(502);
    expect(JSON.stringify(c.body)).not.toContain("ECONNRESET");
  });

  it("validates input with 400", async () => {
    const fetchMock = vi.fn<FetchLike>();
    const { app } = setup(fetchMock);
    for (const body of [{}, { apiKey: "" }, { apiKey: "   " }, { apiKey: 5 }, { apiKey: "x".repeat(600) }]) {
      const res = await request(app).put("/api/garmin/key").send(body);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "bad_request" });
    }
    const wrongType = await request(app)
      .put("/api/garmin/key")
      .set("Content-Type", "text/plain")
      .send(FAKE_KEY);
    expect(wrongType.status).toBe(400);
    const malformed = await request(app)
      .put("/api/garmin/key")
      .set("Content-Type", "application/json")
      .send("{not json");
    expect(malformed.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rate limits repeated attempts", async () => {
    const store = createApiKeyStore({ keyFile });
    const tokens = createTokenService({ store, fetchImpl: vi.fn<FetchLike>().mockResolvedValue(status(401)) });
    const app = createApp({
      config: { frontendOrigin: ORIGIN },
      store,
      tokens,
      putKeyLimit: { windowMs: 60_000, limit: 2 },
    });
    await request(app).put("/api/garmin/key").send({ apiKey: FAKE_KEY });
    await request(app).put("/api/garmin/key").send({ apiKey: FAKE_KEY });
    const res = await request(app).put("/api/garmin/key").send({ apiKey: FAKE_KEY });
    expect(res.status).toBe(429);
  });

  it("is blocked with 409 when the key comes from the env", async () => {
    const fetchMock = vi.fn<FetchLike>();
    const { app } = setup(fetchMock, FAKE_KEY);
    const res = await request(app).put("/api/garmin/key").send({ apiKey: "other" });
    expect(res.status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("GET /api/garmin/status", () => {
  it("no key -> no_key (no Garmin call)", async () => {
    const fetchMock = vi.fn<FetchLike>();
    const { app } = setup(fetchMock);
    const res = await request(app).get("/api/garmin/status");
    expect(res.body).toEqual({ connected: false, reason: "no_key" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("valid stored key -> connected", async () => {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, FAKE_KEY);
    const { app } = setup(vi.fn<FetchLike>().mockResolvedValue(ok()));
    const res = await request(app).get("/api/garmin/status");
    expect(res.body).toEqual({ connected: true });
    expect(JSON.stringify(res.body)).not.toContain(FAKE_KEY);
  });

  it("rejected key -> key_rejected", async () => {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, FAKE_KEY);
    const { app } = setup(vi.fn<FetchLike>().mockResolvedValue(status(403)));
    const res = await request(app).get("/api/garmin/status");
    expect(res.body).toEqual({ connected: false, reason: "key_rejected" });
  });

  it("Garmin unreachable -> garmin_unreachable", async () => {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, FAKE_KEY);
    const { app } = setup(vi.fn<FetchLike>().mockRejectedValue(new Error("boom")));
    const res = await request(app).get("/api/garmin/status");
    expect(res.body).toEqual({ connected: false, reason: "garmin_unreachable" });
  });
});

describe("DELETE /api/garmin/key", () => {
  it("removes the file and clears the in-memory token", async () => {
    const fetchMock = vi.fn<FetchLike>().mockImplementation(async () => ok());
    const { app, tokens } = setup(fetchMock);
    await request(app).put("/api/garmin/key").send({ apiKey: FAKE_KEY });
    expect(fs.existsSync(keyFile)).toBe(true);
    const res = await request(app).delete("/api/garmin/key");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(fs.existsSync(keyFile)).toBe(false);
    await expect(tokens.getAccessToken()).rejects.toBeInstanceOf(NotConnectedError);
    expect(fetchMock).toHaveBeenCalledTimes(1); // no re-exchange from a stale cache
  });

  it("409 when key comes from env", async () => {
    const { app } = setup(vi.fn<FetchLike>().mockResolvedValue(ok()), FAKE_KEY);
    const res = await request(app).delete("/api/garmin/key");
    expect(res.status).toBe(409);
  });
});

describe("tokenService", () => {
  function seeded(fetchImpl: FetchLike) {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, FAKE_KEY);
    const store = createApiKeyStore({ keyFile });
    return createTokenService({ store, fetchImpl });
  }

  it("throws NotConnectedError when no key", async () => {
    const svc = createTokenService({
      store: createApiKeyStore({ keyFile }),
      fetchImpl: vi.fn<FetchLike>(),
    });
    await expect(svc.getAccessToken()).rejects.toBeInstanceOf(NotConnectedError);
  });

  it("caches the token: two calls, one exchange", async () => {
    const fetchMock = vi.fn<FetchLike>().mockImplementation(async () => ok());
    const svc = seeded(fetchMock);
    expect(await svc.getAccessToken()).toBe(FAKE_TOKEN);
    expect(await svc.getAccessToken()).toBe(FAKE_TOKEN);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("concurrent callers share one in-flight exchange", async () => {
    const fetchMock = vi.fn<FetchLike>().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return ok();
    });
    const svc = seeded(fetchMock);
    const results = await Promise.all([svc.getAccessToken(), svc.getAccessToken(), svc.getAccessToken()]);
    expect(results).toEqual([FAKE_TOKEN, FAKE_TOKEN, FAKE_TOKEN]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refreshes proactively shortly before expiry", async () => {
    let t = 1_000_000;
    const fetchMock = vi.fn<FetchLike>().mockImplementation(async () => ok({ expires_in: 600 }));
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, FAKE_KEY);
    const svc = createTokenService({
      store: createApiKeyStore({ keyFile }),
      fetchImpl: fetchMock,
      now: () => t,
    });
    await svc.getAccessToken();
    t += 4 * 60 * 1000; // 6 min left, outside the 5 min margin
    await svc.getAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    t += 2 * 60 * 1000; // 4 min left, inside margin
    await svc.getAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a 401 on a data call triggers exactly one re-exchange", async () => {
    const fetchMock = vi.fn<FetchLike>().mockImplementation(async () => ok());
    const svc = seeded(fetchMock);
    await svc.getAccessToken();
    await svc.refreshAfter401();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await svc.getAccessToken(); // uses the fresh cache
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("accepts a raw-JWT text body and uses its exp claim", async () => {
    const now = 2_000_000_000_000;
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const jwt = `${b64({ alg: "none" })}.${b64({ exp: now / 1000 + 600 })}.fake-sig`;
    const fetchMock = vi.fn<FetchLike>().mockImplementation(async () => new Response(`${jwt}\n`));
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, FAKE_KEY);
    let t = now;
    const svc = createTokenService({
      store: createApiKeyStore({ keyFile }),
      fetchImpl: fetchMock,
      now: () => t,
    });
    expect(await svc.getAccessToken()).toBe(jwt);
    t += 6 * 60 * 1000; // past exp - 5min margin => re-exchange
    await svc.getAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("malformed token response is treated as unreachable", async () => {
    const svc = seeded(vi.fn<FetchLike>().mockResolvedValue(new Response("{}", { status: 200 })));
    await expect(svc.getAccessToken()).rejects.toBeInstanceOf(GarminUnreachableError);
  });
});

describe("no leaks", () => {
  it("error mapping never leaks raw messages; logs never contain secrets", async () => {
    expect(mapError(new Error(`leak ${FAKE_KEY}`))).toEqual({ status: 500, body: { error: "internal" } });

    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const { app } = setup(vi.fn<FetchLike>().mockResolvedValue(status(401)));
    const res = await request(app).put("/api/garmin/key").send({ apiKey: FAKE_KEY });
    expect(JSON.stringify(res.body)).not.toContain("SECRET-DETAIL");
    expect(JSON.stringify(res.headers)).not.toContain(FAKE_KEY);
    for (const s of spies) {
      expect(JSON.stringify(s.mock.calls)).not.toContain(FAKE_KEY);
      expect(JSON.stringify(s.mock.calls)).not.toContain(FAKE_TOKEN);
    }
  });
});
