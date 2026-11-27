import path from "node:path";
import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  FRONTEND_ORIGIN: z
    .string()
    .url()
    .default("http://localhost:3000")
    .transform((v) => new URL(v).origin),
  GARMIN_KEY_FILE: z.string().min(1).optional(),
  GARMIN_PERSONAL_API_KEY: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : undefined)),
});

export interface Config {
  port: number;
  frontendOrigin: string;
  keyFile: string;
  envApiKey: string | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    // Report variable names and reasons only, never values (they may be secrets).
    const problems = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const v = parsed.data;
  return {
    port: v.PORT,
    frontendOrigin: v.FRONTEND_ORIGIN,
    keyFile: path.resolve(
      v.GARMIN_KEY_FILE ?? path.join(process.cwd(), ".garmin", "personal-api-key"),
    ),
    envApiKey: v.GARMIN_PERSONAL_API_KEY,
  };
}
