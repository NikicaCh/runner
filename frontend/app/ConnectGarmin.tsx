"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Runs from "./Runs";

const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

type Status =
  | { state: "loading" }
  | { state: "connected"; keyFromEnv: boolean }
  | { state: "disconnected"; reason?: "no_key" | "key_rejected" | "garmin_unreachable" };

interface ApiError {
  error?: string;
  retryAfter?: string;
}

function messageFor(code: string | undefined, retryAfter?: string): string {
  switch (code) {
    case "key_rejected":
      return "That key is invalid, expired or was deleted. Create a new one on Garmin Connect.";
    case "rate_limited":
      return retryAfter
        ? `Too many attempts. Try again in ${retryAfter} seconds.`
        : "Too many attempts. Please try again shortly.";
    case "garmin_unreachable":
      return "Garmin could not be reached. Please try again later.";
    case "key_from_env":
      return "The key is set by the server environment and cannot be changed here.";
    case "bad_request":
      return "Please enter a valid key.";
    default:
      return "Something went wrong. Please try again.";
  }
}

export default function ConnectGarmin() {
  const [status, setStatus] = useState<Status>({ state: "loading" });
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/garmin/status`);
      const body = (await res.json()) as {
        connected?: boolean;
        reason?: "no_key" | "key_rejected" | "garmin_unreachable";
        keyFromEnv?: boolean;
      };
      if (body.connected) setStatus({ state: "connected", keyFromEnv: body.keyFromEnv === true });
      else setStatus(body.reason ? { state: "disconnected", reason: body.reason } : { state: "disconnected" });
    } catch {
      setStatus({ state: "disconnected", reason: "garmin_unreachable" });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const key = apiKey;
    setApiKey(""); // clear immediately; the key only lives in this closure for the request
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`${API}/api/garmin/key`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: key }),
      });
      if (res.ok) {
        setStatus({ state: "connected", keyFromEnv: false });
      } else {
        const body = (await res.json().catch(() => ({}))) as ApiError;
        setMessage(messageFor(body.error, body.retryAfter));
      }
    } catch {
      setMessage(messageFor("garmin_unreachable"));
    } finally {
      setBusy(false);
    }
  }

  async function onDisconnect() {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`${API}/api/garmin/key`, { method: "DELETE" });
      if (res.ok) await refresh();
      else {
        const body = (await res.json().catch(() => ({}))) as ApiError;
        setMessage(messageFor(body.error));
      }
    } catch {
      setMessage(messageFor("garmin_unreachable"));
    } finally {
      setBusy(false);
    }
  }

  if (status.state === "loading") return <p>Loading…</p>;

  if (status.state === "connected") {
    return (
      <section>
        <h1>Garmin connected</h1>
        <p>Your Garmin Connect Personal API key is active.</p>
        {status.keyFromEnv ? (
          <p>The key is provided by the server environment, so it cannot be disconnected here.</p>
        ) : (
          <button onClick={onDisconnect} disabled={busy}>
            Disconnect
          </button>
        )}
        {message && <p role="alert">{message}</p>}
        <Runs onKeyRejected={refresh} />
      </section>
    );
  }

  return (
    <section>
      <h1>Connect Garmin</h1>
      {status.reason === "key_rejected" && (
        <p role="alert">Your saved key has expired or been removed. Create a new one below.</p>
      )}
      {status.reason === "garmin_unreachable" && (
        <p role="alert">{messageFor("garmin_unreachable")}</p>
      )}
      <ol>
        <li>
          On the Garmin Connect website, open the <strong>Personal API Key</strong> page and
          choose <em>Create Key</em>.
        </li>
        <li>Accept the terms and pick an expiration period.</li>
        <li>Copy the key. Garmin shows it only once.</li>
      </ol>
      <form onSubmit={onSubmit}>
        <label>
          Personal API key
          <br />
          <input
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            style={{ width: "100%", padding: 8, boxSizing: "border-box" }}
          />
        </label>
        <button type="submit" disabled={busy || apiKey.trim() === ""} style={{ marginTop: 12 }}>
          Connect
        </button>
      </form>
      {message && <p role="alert">{message}</p>}
    </section>
  );
}
