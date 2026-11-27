import {
  GarminUnreachableError,
  KeyRejectedError,
  NotConnectedError,
  RateLimitedError,
} from "./tokenService.js";

export interface HttpError {
  status: number;
  body: { error: string; retryAfter?: string };
}

/** Maps any failure to a fixed, safe response. Never forwards raw messages. */
export function mapError(err: unknown): HttpError {
  if (err instanceof KeyRejectedError) return { status: 401, body: { error: "key_rejected" } };
  if (err instanceof NotConnectedError) return { status: 401, body: { error: "not_connected" } };
  if (err instanceof RateLimitedError) {
    return {
      status: 429,
      body: err.retryAfter
        ? { error: "rate_limited", retryAfter: err.retryAfter }
        : { error: "rate_limited" },
    };
  }
  if (err instanceof GarminUnreachableError) {
    return { status: 502, body: { error: "garmin_unreachable" } };
  }
  return { status: 500, body: { error: "internal" } };
}
