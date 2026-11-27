# CLAUDE.md

## Project

A monorepo for a personal running-training app that connects to Garmin Connect.

- `backend/`: Node.js + Express + TypeScript
- `frontend/`: Next.js (React) + TypeScript

## Phase status and scope

- **Phase 1: Garmin authentication and credential storage. DONE.** Do not rework it unless asked.
- **Phase 2: Data spike, then ingestion. CURRENT.** See "Phase 2" below.
- **Everything else is OUT OF SCOPE for now:** analysis, training-load calculations, AI/Claude features, planning, workout export, dashboards, charts. Also do NOT write run/start scripts, Docker files, or deployment config.

If a task seems to need something outside the current phase, stop and ask.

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

## Phase 2: Data spike, then ingestion

Goal: find out exactly what the official Personal API returns for running data, then pull the user's runs into a local database. The data actually available decides the schema, so the spike comes first and ends with a hard stop.

### Rules for all Phase 2 work

- All Garmin calls go through ONE authenticated fetch helper, `garmin/client.ts`. It gets the token from `getAccessToken()` (Phase 1), adds `Authorization: Bearer <token>`, discards the token and retries ONCE on 401, and backs off (with a retry cap) on 429. Nothing else adds auth headers. Base host: `https://personal.connectapi.garmin.com`.
- Read-only. This API is pull only; never attempt to write to Garmin.
- Do not invent endpoints or response fields. Verify every endpoint and parameter against Garmin's official Personal API reference (the Swagger/OpenAPI spec linked from https://developer.garmin.com/gc-developer-program/personal/personal-api). The paths below are HINTS taken from third-party clients and are unverified:
  - activity search: `activitylist-service/activities/search`
  - activity summary and splits: `activity-service/activity/{id}`
  - original activity file: `download-service/files/activity/{id}` (returns a ZIP containing the .fit)
- Garmin's health endpoints (resting HR, HRV, sleep, etc.) have date-range windows per request; check the documented limits and split ranges accordingly.
- Everything pulled is private health data: never log payloads (log only counts, ids, and durations), never commit data, fixtures, or files from a real account, never return raw Garmin JSON or file paths to the frontend.

### Step A: the spike (throwaway scripts, then STOP)

Put scripts in `backend/scripts/spike/`. They are not part of the app, not wired into routes, and write their outputs to a gitignored folder (`backend/.data/spike/`). Using the stored key and `getAccessToken()`, find out and record:

1. **Activity list:** which filters work (date range, type), page size, pagination behavior, and the fields in each summary (id, start time UTC and local, type, distance, duration, avg/max HR, etc.). Units (metres, seconds, m/s?).
2. **Activity detail:** fields available, whether splits/laps are included, whether HR-zone time is included.
3. **FIT download:** download ONE recent run, unzip it, and decode it with Garmin's official FIT SDK (there is a JavaScript version; verify the exact npm package name and API on npm/Garmin's docs before installing). Record what the decoded file contains: per-record HR/pace/cadence/altitude, laps, session summary, HR zones, and whether fields such as VO2max, training effect, recovery time, or performance condition are present. Garmin may strip undocumented fields from API-delivered files, so do not assume; check.
4. **Health endpoints:** which are available (e.g. resting HR, HRV, sleep), the date window limits, and the shape of one sample day.
5. **Operational facts:** rate limiting or error behavior seen, time zone handling (UTC vs local), and any gaps (e.g. missing HR for treadmill runs).

Write the findings to `docs/garmin-data-findings.md`: field names, units, limits, and short synthetic examples only. NO real values, ids, GPS coordinates, or tokens in that file.

**Then STOP and report.** Do not start Step B until the user has read the findings and confirmed. State clearly which of the metrics (VO2max, training effect, HR zones, per-lap data) are and are not available.

### Step B: ingestion (only after the user confirms the spike)

**Storage**
- SQLite via `better-sqlite3` (or another synchronous SQLite driver if that fails to install), with plain, versioned SQL migrations run at startup. Migrations must be idempotent.
- DB file at `DB_FILE` (default `backend/.data/app.db`). Raw downloaded activity ZIPs under `RAW_FILES_DIR` (default `backend/.data/raw/`, directory mode `0700`). Both gitignored.
- Propose the exact schema based on the spike findings and show it to the user before building. Principles: one row per activity keyed by Garmin's activity id; store the full original summary JSON in a column and keep the raw FIT ZIP on disk, so derived values can be recomputed later without calling Garmin again; separate tables for laps and (if available) per-zone time; store UTC start time plus the local time/time zone; store distances in metres, durations in seconds, speeds in m/s, and convert only at the display edge.

**Sync**
- `POST /api/sync` with optional body `{ since?: string }` (ISO date). Default window is the last `SYNC_DEFAULT_WEEKS` weeks (default 12) on first sync; afterwards incremental from the newest stored activity minus a small overlap.
- Paginate through the activity list; upsert idempotently (running sync twice must not duplicate or corrupt anything).
- Store a summary row for every activity type. Download and decode the FIT file ONLY for running-type activities (running, treadmill, trail), and mark `fit_decoded_at` so failed decodes can be retried without re-downloading successful ones.
- Be gentle with Garmin: at most 2 concurrent requests, retry cap, backoff on 429.
- Only one sync at a time; a second `POST /api/sync` while one runs returns 409.
- A failure on one activity is recorded and skipped; it must not abort the whole sync.
- `GET /api/sync/status`: `{ running, lastSyncAt, lastError?, counts: { activities, withFit } }`. No payloads.

**Read endpoint**
- `GET /api/activities?from=&to=&limit=&cursor=`: returns summaries only (id, start time, type, distance, duration, avg HR, avg pace computed from distance and duration). No raw JSON, no file paths.

**Frontend (minimal)**
- On the existing connected screen (or one new page): a "Sync" button with running/finished/error status from `/api/sync/status`, and a plain table of runs: date, distance (km), duration, avg pace (min/km), avg HR. Metric units. Nothing else: no charts, no analysis.
- Handle `key_rejected` by sending the user back to the Connect screen.

**Config additions**

| Var | Purpose | Default |
|---|---|---|
| `DB_FILE` | SQLite database file | `backend/.data/app.db` |
| `RAW_FILES_DIR` | Raw activity ZIPs | `backend/.data/raw` |
| `SYNC_DEFAULT_WEEKS` | First-sync window | `12` |

**Tests (Vitest, no network, no real data)**
- Use obviously synthetic fixtures. For FIT, build a tiny synthetic file with the SDK's encoder if it has one; otherwise mock the decoder at its module boundary and say so.
- Cover: pagination; idempotent re-sync; incremental window; 401 triggers exactly one token re-exchange; 429 backoff with retry cap; one bad activity does not abort the sync; concurrent sync returns 409; FIT is downloaded and decoded only for running types; migrations are idempotent; units stored in SI and converted only at display; `/api/activities` never returns raw JSON or file paths; no payloads in logs.

### Phase 2 definition of done
- `docs/garmin-data-findings.md` exists and the user has confirmed it.
- A sync pulls the last N weeks of runs into SQLite with raw FIT archives on disk, and can be re-run safely.
- The frontend shows the synced runs after pressing Sync.
- Tests above pass; no real data or secrets in git, logs, or fixtures.

## Conventions

- TypeScript strict mode, ES modules, no `any` unless unavoidable.
- Small, focused commits. Conventional Commit messages.
- When unsure about Garmin API behavior, check the official docs linked above rather than guessing. Do not invent endpoints or response fields.

## Phase 1 definition of done (completed)

- The user can open the frontend, paste a Personal API key, and see "connected".
- The key is persisted (0600) and survives a backend restart with no further input; the access token is re-obtained automatically.
- An expired or deleted key is detected and reported clearly.
- Disconnect removes the stored key.
- `getAccessToken()` exists and is the single entry point for future Garmin calls.
- Tests above pass, and no secret appears in logs, responses, or git.
