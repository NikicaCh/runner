import fs from "node:fs/promises";
import path from "node:path";

export interface ApiKeyStore {
  /** Returns the stored key and where it came from, or null if none. */
  read(): Promise<{ key: string; source: "env" | "file" } | null>;
  /** Persist the key (file only). Throws if the env override is active. */
  write(key: string): Promise<void>;
  /** Delete the stored key file. Throws if the env override is active. */
  remove(): Promise<void>;
  isEnvOverride(): boolean;
}

export class EnvOverrideError extends Error {
  constructor() {
    super("key_from_env");
    this.name = "EnvOverrideError";
  }
}

export function createApiKeyStore(opts: {
  keyFile: string;
  envApiKey?: string | undefined;
}): ApiKeyStore {
  const { keyFile, envApiKey } = opts;

  return {
    isEnvOverride: () => envApiKey !== undefined,

    async read() {
      if (envApiKey !== undefined) return { key: envApiKey, source: "env" };
      try {
        const raw = (await fs.readFile(keyFile, "utf8")).trim();
        return raw ? { key: raw, source: "file" } : null;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },

    async write(key) {
      if (envApiKey !== undefined) throw new EnvOverrideError();
      const dir = path.dirname(keyFile);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.chmod(dir, 0o700);
      // Write to a temp file with 0600, then atomically rename into place.
      const tmp = `${keyFile}.${process.pid}.tmp`;
      await fs.writeFile(tmp, key, { mode: 0o600 });
      await fs.chmod(tmp, 0o600);
      await fs.rename(tmp, keyFile);
    },

    async remove() {
      if (envApiKey !== undefined) throw new EnvOverrideError();
      await fs.rm(keyFile, { force: true });
    },
  };
}
