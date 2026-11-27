# CLAUDE.md

## Project

A monorepo for a personal running-training app that connects to Garmin Connect.

- `backend/`: Node.js + Express + TypeScript
- `frontend/`: Next.js (React) + TypeScript

## Current scope: Garmin authentication and credential storage ONLY

Build only the Garmin authentication flow and the secure storage that goes with it. Do NOT build activity reading, analysis, planning, AI features, workout features, or any dashboard. Do NOT write run/start scripts, Docker files, or deployment config. If a task seems to need something outside this scope, stop and ask.

## Which Garmin API: the official Garmin Connect Personal API

Use ONLY Garmin's official **Personal API** (Garmin Connect Developer Program, "Personal" tier). It is for an individual's own data.

Do NOT use unofficial libraries or flows: no `garminconnect-js`, `garth`, `python-garminconnect`, no sso.garmin.com login, no handling of the user's Garmin email or password, no MFA. None of that exists in this project.

No Garmin SDK is needed. Use Node's built-in `fetch` (Node 18+) in the backend only.

Official docs (check these before assuming anything about the API):
- https://developer.garmin.com/gc-developer-program/personal/personal-api
- https://developer.garmin.com/gc-developer-program/personal/personal-faq/

## How the Personal API auth works

This is NOT a redirect/login flow. It is an API-key exchange:

1. The user creates a Personal API key themselves on the Garmin Connect website (Personal API Key page: Create Key, accept terms, choose an expiration period). Garmin shows the key **only once**. Treat it like a password.
2. The backend exchanges the key for an OAuth2 access token:
   `POST https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token`
   with header `Authorization: ApiKey <key>`.
3. Garmin APIs use OAuth2 access tokens, so the key cannot be used directly for data calls. Data calls (a later phase) use `Authorization: Bearer <access token>`.
4. Access tokens are valid for 24 hours or until the key expires, whichever comes first. There are no refresh tokens: to get a new token, exchange the key again.
5. The user can delete the key at any time on Garmin Connect; then the key and all its tokens stop working. A key also stops working when its chosen expiration passes.

Unknowns: the exact JSON shape of the token response is not specified in the docs we have. On first implementation, inspect a real response (locally, without logging the token itself) and keep all field-name knowledge in ONE place (`tokenService.ts`). Do not guess field names elsewhere. Garmin does not state a numeric rate limit, so do not assume one.

## Layout (backend)

```
backend/src/
  garmin/
    apiKeyStore.ts   # read/write/delete the stored Personal API key (file, 0600)
    tokenService.ts  # key -> access token exchange, in-memory cache, getAccessToken()
    errors.ts        # maps failures to HTTP responses
  routes/
    garminAuth.ts    # the 3 auth endpoints below
  config.ts          # reads and validates env vars
  index.ts           # express app wiring (CORS, JSON body, routes)
```

Keep it this small. No extra abstraction layers.

## Credential storage

- The **API key** is the long-lived secret and is the only thing persisted. Store it in a file at `GARMIN_KEY_FILE` (default `backend/.garmin/personal-api-key`).
  - Create the directory with mode `0700` and the file with mode `0600`.
  - Add the directory to `.gitignore`.
  - If `GARMIN_PERSONAL_API_KEY` is set in the environment, it overrides the file (read-only; the UI cannot replace or delete it in that case and should say so).
- The **access token** is NEVER written to disk. Keep it in memory only, with its expiry. Refresh proactively a few minutes before expiry (use the expiry information from Garmin's response if present; otherwise do not assume more than 24h), and reactively: if a later Garmin call returns 401, discard the cached token and exchange again ONCE before failing.
- `tokenService.ts` exports `getAccessToken()`: returns the cached token if still valid, otherwise exchanges the stored key, caches and returns the new one. If no key is stored it throws a typed "not connected" error. This is the single entry point future code must use to obtain a token. Concurrent callers must share one in-flight exchange (no duplicate exchanges).
- Make the `fetch` implementation injectable into `tokenService` so tests can mock it.

## Backend endpoints

All under `/api/garmin`, JSON in and out.

| Method | Path | Behavior |
|---|---|---|
| PUT | `/key` | Body `{ apiKey }`. Exchange the key with Garmin FIRST. Only if the exchange succeeds, save the key and cache the token; respond `{ connected: true }`. If Garmin rejects it, do NOT save anything and respond 401 `key_rejected`. |
| GET | `/status` | Responds `{ connected: boolean, reason?: "no_key" \| "key_rejected" \| "garmin_unreachable" }`. `no_key` if nothing is stored; otherwise try `getAccessToken()`. `key_rejected` means the key is expired, deleted, or invalid. Never return the key or any token. |
| DELETE | `/key` | Delete the stored key file, clear the in-memory token. Responds `{ ok: true }`. 409 if the key comes from the env var. |

Validate input (e.g. with `zod`): `apiKey` must be a non-empty string with a sane maximum length. Trim whitespace. Reject anything else with 400.

### Error mapping (`errors.ts`)

| Situation | HTTP | Response body |
|---|---|---|
| Garmin rejects the key (401/403 on exchange) | 401 | `{ error: "key_rejected" }` |
| Garmin 429 | 429 | `{ error: "rate_limited", retryAfter }` (include only if Garmin sent it) |
| Network failure, timeout, or Garmin 5xx | 502 | `{ error: "garmin_unreachable" }` |
| Validation failure | 400 | `{ error: "bad_request" }` |
| Anything else | 500 | `{ error: "internal" }` |

Use a request timeout on calls to Garmin. Never forward raw Garmin response bodies or error messages to the client.

## Security rules (strict)

- Never log or print: the API key, access tokens, `Authorization` headers, or request bodies for the auth routes. Disable body logging on these routes if a logger is added.
- Never put the key in a URL, query string, or response. Never return the token to the frontend; the frontend never needs it.
- Never commit secrets or key files. Never put real keys in code, tests, fixtures, or docs. Use obviously fake values in tests.
- Never expose the key through any `NEXT_PUBLIC_*` variable or any frontend code.
- Bind the Express server to `127.0.0.1` only.
- CORS: allow only the exact frontend origin from `FRONTEND_ORIGIN`. No wildcard.
- Auth routes accept `application/json` only.
- Add a basic rate limit on `PUT /key` (a few attempts per minute).

## Configuration (env vars, validated at startup)

| Var | Purpose | Default |
|---|---|---|
| `PORT` | Backend port | `4000` |
| `FRONTEND_ORIGIN` | Allowed CORS origin | `http://localhost:3000` |
| `GARMIN_KEY_FILE` | Where the Personal API key is stored | `backend/.garmin/personal-api-key` |
| `GARMIN_PERSONAL_API_KEY` | Optional override of the stored key | (unset) |
| `NEXT_PUBLIC_API_URL` (frontend) | Backend base URL | `http://localhost:4000` |

Fail fast with a clear message if a value is invalid.

## Frontend (minimal, auth only)

- One page/component: a "Connect Garmin" screen. Do not build anything else.
- On load, call `GET /api/garmin/status`.
  - `connected: true`: show a connected state with a "Disconnect" button (calls `DELETE /key`).
  - Otherwise show short instructions (create a key on the Garmin Connect website's Personal API Key page, copy it, it is shown only once) and a single input for the key.
- The key input is `type="password"`, `autoComplete="off"`. On submit, `PUT /key`. Clear the key from component state immediately after the request is sent.
- Never store the key or anything Garmin-related in `localStorage`, `sessionStorage`, cookies, or URLs.
- Friendly messages: `key_rejected` (key is invalid, expired or deleted; create a new one on Garmin Connect), `rate_limited` (mention retry time if given), `garmin_unreachable`.
- If `status` reports `key_rejected` for a previously saved key, show the same screen with a note that the key has expired or been removed.
- All requests go to the Express backend via `NEXT_PUBLIC_API_URL`. No Next.js API routes for Garmin.

## Testing (auth only)

- Use Vitest. No network and no real keys in tests; inject a mock `fetch` into `tokenService`.
- Cover: valid key exchange; rejected key is NOT saved; `/status` with no key, valid key, rejected key, and Garmin unreachable; token is cached (two `getAccessToken()` calls cause one exchange); concurrent calls share one exchange; a 401 triggers exactly one re-exchange; key file is created with mode `0600` in a `0700` directory; env var override blocks `DELETE /key` with 409; `DELETE /key` clears the file and the in-memory token; no key or token ever appears in responses or logs; error mapping never leaks raw messages.

## Conventions

- TypeScript strict mode, ES modules, no `any` unless unavoidable.
- Small, focused commits. Conventional Commit messages.
- When unsure about Garmin API behavior, check the official docs linked above rather than guessing. Do not invent endpoints or response fields.

## Definition of done for this phase

- The user can open the frontend, paste a Personal API key, and see "connected".
- The key is persisted (0600) and survives a backend restart with no further input; the access token is re-obtained automatically.
- An expired or deleted key is detected and reported clearly.
- Disconnect removes the stored key.
- `getAccessToken()` exists and is the single entry point for future Garmin calls.
- Tests above pass, and no secret appears in logs, responses, or git.
