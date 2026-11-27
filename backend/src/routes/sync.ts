import { Router } from "express";
import { z } from "zod";
import { SyncBusyError, type SyncService } from "../sync/syncService.js";
import type { Repo } from "../sync/repo.js";

const syncBody = z
  .object({
    since: z
      .string()
      .max(40)
      .refine((s) => !Number.isNaN(Date.parse(s)), "invalid date")
      .optional(),
  })
  .strict();

const listQuery = z.object({
  from: z.string().max(40).refine((s) => !Number.isNaN(Date.parse(s))).optional(),
  to: z.string().max(40).refine((s) => !Number.isNaN(Date.parse(s))).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(80).regex(/^[0-9TZ:\-]+\|\d+$/).optional(),
});

export function createSyncRouter(deps: { sync: SyncService; repo: Repo }): Router {
  const router = Router();

  router.post("/sync", (req, res) => {
    const parsed = syncBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    try {
      deps.sync.start(parsed.data.since ? { since: parsed.data.since } : {});
      res.status(202).json({ started: true });
    } catch (err) {
      if (err instanceof SyncBusyError) res.status(409).json({ error: "sync_running" });
      else res.status(500).json({ error: "internal" });
    }
  });

  router.get("/sync/status", (_req, res) => {
    res.json(deps.sync.status());
  });

  router.get("/activities", (req, res) => {
    const parsed = listQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    const { from, to, limit, cursor } = parsed.data;
    res.json(
      deps.repo.listActivities({
        limit,
        ...(from ? { from: new Date(from).toISOString().replace(/\.\d+Z$/, "Z") } : {}),
        ...(to ? { to: new Date(to).toISOString().replace(/\.\d+Z$/, "Z") } : {}),
        ...(cursor ? { cursor } : {}),
      }),
    );
  });

  return router;
}
