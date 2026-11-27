import cors from "cors";
import express, {
  type ErrorRequestHandler,
  type Express,
} from "express";
import { fileURLToPath } from "node:url";
import { loadConfig, type Config } from "./config.js";
import { createApiKeyStore, type ApiKeyStore } from "./garmin/apiKeyStore.js";
import { createTokenService, type TokenService } from "./garmin/tokenService.js";
import { createGarminAuthRouter } from "./routes/garminAuth.js";

export function createApp(deps: {
  config: Pick<Config, "frontendOrigin">;
  store: ApiKeyStore;
  tokens: TokenService;
  putKeyLimit?: { windowMs: number; limit: number };
}): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(cors({ origin: deps.config.frontendOrigin, methods: ["GET", "PUT", "DELETE"] }));
  app.use(express.json({ type: "application/json", limit: "4kb" }));
  app.use(
    "/api/garmin",
    createGarminAuthRouter({
      store: deps.store,
      tokens: deps.tokens,
      ...(deps.putKeyLimit ? { putKeyLimit: deps.putKeyLimit } : {}),
    }),
  );

  // Malformed JSON, oversized bodies, etc. Never echo error details.
  const onError: ErrorRequestHandler = (err: { status?: number }, _req, res, _next) => {
    const status = typeof err.status === "number" && err.status >= 400 && err.status < 500;
    if (status) res.status(400).json({ error: "bad_request" });
    else res.status(500).json({ error: "internal" });
  };
  app.use(onError);
  return app;
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  let config: Config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  const store = createApiKeyStore({ keyFile: config.keyFile, envApiKey: config.envApiKey });
  const tokens = createTokenService({ store });
  const app = createApp({ config, store, tokens });
  app.listen(config.port, "127.0.0.1", () => {
    console.log(`Backend listening on 127.0.0.1:${config.port}`);
  });
}
