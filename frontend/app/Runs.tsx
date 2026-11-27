"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

interface SyncStatus {
  running: boolean;
  lastSyncAt: string | null;
  lastError?: string;
  counts: { activities: number; withFit: number };
}

interface Activity {
  id: number;
  startTimeUtc: string;
  startTimeLocal: string | null;
  type: string;
  distanceM: number | null;
  durationS: number | null;
  avgHr: number | null;
  avgPaceSecPerKm: number | null;
}

const pad = (n: number) => String(n).padStart(2, "0");

function fmtDuration(s: number | null): string {
  if (s === null) return "–";
  const t = Math.round(s);
  const h = Math.floor(t / 3600);
  return `${h > 0 ? `${h}:${pad(Math.floor((t % 3600) / 60))}` : Math.floor(t / 60)}:${pad(t % 60)}`;
}

function fmtPace(secPerKm: number | null): string {
  if (secPerKm === null) return "–";
  const t = Math.round(secPerKm);
  return `${Math.floor(t / 60)}:${pad(t % 60)} /km`;
}

function errorText(code: string | undefined): string {
  switch (code) {
    case "partial_failure":
      return "Sync finished, but some activities could not be fully downloaded. Press Sync to retry.";
    case "garmin_unreachable":
      return "Garmin could not be reached. Please try again later.";
    case "rate_limited":
      return "Garmin is rate limiting requests. Please try again later.";
    default:
      return "Sync failed. Please try again.";
  }
}

export default function Runs({ onKeyRejected }: { onKeyRejected: () => void }) {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [runs, setRuns] = useState<Activity[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const wasRunning = useRef(false);

  const loadRuns = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/activities?limit=100`);
      if (!res.ok) return;
      const body = (await res.json()) as { items: Activity[] };
      setRuns(body.items.filter((a) => /run/.test(a.type)));
    } catch {
      /* keep the previous table */
    }
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/sync/status`);
      if (!res.ok) return;
      const s = (await res.json()) as SyncStatus;
      setStatus(s);
      if (wasRunning.current && !s.running) {
        await loadRuns();
        if (s.lastError === "key_rejected") onKeyRejected();
        else setMessage(s.lastError ? errorText(s.lastError) : null);
      }
      wasRunning.current = s.running;
    } catch {
      setMessage("The backend could not be reached.");
    }
  }, [loadRuns, onKeyRejected]);

  useEffect(() => {
    void loadStatus();
    void loadRuns();
  }, [loadStatus, loadRuns]);

  useEffect(() => {
    if (!status?.running) return;
    const t = setInterval(() => void loadStatus(), 2000);
    return () => clearInterval(t);
  }, [status?.running, loadStatus]);

  async function onSync() {
    setMessage(null);
    try {
      const res = await fetch(`${API}/api/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (res.ok || res.status === 409) {
        wasRunning.current = true;
        await loadStatus();
      } else setMessage("Could not start the sync.");
    } catch {
      setMessage("The backend could not be reached.");
    }
  }

  return (
    <section style={{ marginTop: 32 }}>
      <h2>Runs</h2>
      <button onClick={onSync} disabled={status?.running}>
        {status?.running ? "Syncing…" : "Sync"}
      </button>
      {status && !status.running && (
        <span style={{ marginLeft: 12, color: "#555" }}>
          {status.lastSyncAt ? `Last sync: ${new Date(status.lastSyncAt).toLocaleString()}` : "Never synced"}
        </span>
      )}
      {message && <p role="alert">{message}</p>}
      {runs.length > 0 ? (
        <table style={{ marginTop: 16, borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr style={{ textAlign: "left" }}>
              <th>Date</th>
              <th>Distance</th>
              <th>Duration</th>
              <th>Avg pace</th>
              <th>Avg HR</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id}>
                <td>{(r.startTimeLocal ?? r.startTimeUtc).slice(0, 10)}</td>
                <td>{r.distanceM === null ? "–" : `${(r.distanceM / 1000).toFixed(2)} km`}</td>
                <td>{fmtDuration(r.durationS)}</td>
                <td>{fmtPace(r.avgPaceSecPerKm)}</td>
                <td>{r.avgHr === null ? "–" : Math.round(r.avgHr)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p style={{ color: "#555" }}>No runs yet. Press Sync.</p>
      )}
    </section>
  );
}
