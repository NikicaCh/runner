import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { EnvOverrideError, type ApiKeyStore } from "../garmin/apiKeyStore.js";
import { mapError } from "../garmin/errors.js";
import {
  GarminUnreachableError,
  KeyRejectedError,
  NotConnectedError,
  RateLimitedError,
  type TokenService,
} from "../garmin/tokenService.js";

const bodySchema = z.object({
  apiKey: z.string().trim().min(1).max(512),
});

export function createGarminAuthRouter(deps: {
  store: ApiKeyStore;
  tokens: TokenService;
  putKeyLimit?: { windowMs: number; limit: number };
}): Router {
  const { store, tokens } = deps;
  const router = Router();

  const putLimiter = rateLimit({
    windowMs: deps.putKeyLimit?.windowMs ?? 60_000,
    limit: deps.putKeyLimit?.limit ?? 5,
    standardHeaders: false,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: "rate_limited" });
    },
  });

  function fail(res: Response, err: unknown): void {
    const { status, body } = mapError(err);
    res.status(status).json(body);
  }

  router.put("/key", putLimiter, async (req: Request, res: Response) => {
    try {
      if (!req.is("application/json")) {
        res.status(400).json({ error: "bad_request" });
        return;
      }
      if (store.isEnvOverride()) {
        res.status(409).json({ error: "key_from_env" });
        return;
      }
      const parsed = bodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "bad_request" });
        return;
      }
      // Exchange FIRST; persist only on success.
      const token = await tokens.exchange(parsed.data.apiKey);
      await store.write(parsed.data.apiKey);
      tokens.setCached(token);
      res.json({ connected: true });
    } catch (err) {
      if (err instanceof EnvOverrideError) {
        res.status(409).json({ error: "key_from_env" });
        return;
      }
      fail(res, err);
    }
  });

  router.get("/status", async (_req: Request, res: Response) => {
    try {
      const stored = await store.read();
      const source = stored?.source;
      if (!stored) {
        res.json({ connected: false, reason: "no_key" });
        return;
      }
      try {
        await tokens.getAccessToken();
        res.json({ connected: true, ...(source === "env" ? { keyFromEnv: true } : {}) });
      } catch (err) {
        if (err instanceof KeyRejectedError) {
          res.json({ connected: false, reason: "key_rejected" });
        } else if (err instanceof NotConnectedError) {
          res.json({ connected: false, reason: "no_key" });
        } else if (err instanceof GarminUnreachableError || err instanceof RateLimitedError) {
          res.json({ connected: false, reason: "garmin_unreachable" });
        } else {
          throw err;
        }
      }
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete("/key", async (_req: Request, res: Response) => {
    try {
      await store.remove();
      tokens.clear();
      res.json({ ok: true });
    } catch (err) {
      if (err instanceof EnvOverrideError) {
        res.status(409).json({ error: "key_from_env" });
        return;
      }
      fail(res, err);
    }
  });

  return router;
}
