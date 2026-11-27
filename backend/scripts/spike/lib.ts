import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../../src/config.js";
import { createApiKeyStore } from "../../src/garmin/apiKeyStore.js";
import { createGarminClient } from "../../src/garmin/client.js";
import { createTokenService } from "../../src/garmin/tokenService.js";

export const OUT_DIR = path.resolve(process.cwd(), ".data", "spike");

export function makeClient() {
  const config = loadConfig();
  const store = createApiKeyStore({ keyFile: config.keyFile, envApiKey: config.envApiKey });
  const tokens = createTokenService({ store });
  return createGarminClient({ tokens });
}

export function save(name: string, data: unknown): void {
  fs.mkdirSync(OUT_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(OUT_DIR, name), JSON.stringify(data, null, 2), { mode: 0o600 });
}

type Shape = Record<string, { types: string[]; present: number; nullCount: number; magnitude?: string }>;

function magnitude(n: number): string {
  if (n === 0) return "0";
  return `~1e${Math.floor(Math.log10(Math.abs(n)))}`;
}

/**
 * Schema-only summary of a JSON value: for every key path, the JS types seen,
 * how many samples had it, how many were null, and (numbers) an order of magnitude.
 * NO values are recorded. Arrays are collapsed with `[]`.
 */
export function shapeOf(samples: unknown[]): Shape {
  const out: Shape = {};
  function visit(v: unknown, p: string): void {
    const e = (out[p] ??= { types: [], present: 0, nullCount: 0 });
    e.present++;
    const t = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
    if (v === null) e.nullCount++;
    if (!e.types.includes(t)) e.types.push(t);
    if (typeof v === "number") {
      const m = magnitude(v);
      e.magnitude = e.magnitude && e.magnitude !== m ? "mixed" : m;
    }
    if (Array.isArray(v)) for (const item of v) visit(item, `${p}[]`);
    else if (v && typeof v === "object") {
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) visit(val, p ? `${p}.${k}` : k);
    }
  }
  for (const s of samples) visit(s, "");
  delete out[""];
  return out;
}

export function isoDay(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return d.toISOString().slice(0, 10);
}
