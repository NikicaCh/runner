import { Decoder, Stream } from "@garmin/fitsdk";
import { unzipSync } from "fflate";

export interface LapRow {
  lapIndex: number;
  startTimeUtc: string | null;
  distanceM: number | null;
  durationS: number | null;
  avgSpeedMps: number | null;
  avgHr: number | null;
  maxHr: number | null;
  avgCadenceSpm: number | null;
  ascentM: number | null;
  descentM: number | null;
}

export interface DecodedFit {
  laps: LapRow[];
}

export type FitDecoder = (zip: Uint8Array) => DecodedFit;

export class FitDecodeError extends Error {
  constructor() {
    super("fit_decode_failed");
    this.name = "FitDecodeError";
  }
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Unzips the Garmin download and decodes the .fit inside with Garmin's official SDK.
 * Cadence: FIT stores cycles per leg; steps/min = 2x (verified against the list summary).
 */
export const decodeFitZip: FitDecoder = (zip) => {
  try {
    const files = unzipSync(zip);
    const name = Object.keys(files).find((n) => n.toLowerCase().endsWith(".fit"));
    const fit = name ? files[name] : undefined;
    if (!fit) throw new FitDecodeError();
    const decoder = new Decoder(Stream.fromByteArray(Array.from(fit)));
    if (!decoder.isFIT() || !decoder.checkIntegrity()) throw new FitDecodeError();
    const { messages, errors } = decoder.read();
    if (errors.length > 0) throw new FitDecodeError();
    const laps = ((messages as { lapMesgs?: Record<string, unknown>[] }).lapMesgs ?? []).map(
      (l, i): LapRow => {
        const start = l["startTime"];
        const cad = num(l["avgRunningCadence"]) ?? num(l["avgCadence"]);
        return {
          lapIndex: i,
          startTimeUtc: start instanceof Date ? start.toISOString() : null,
          distanceM: num(l["totalDistance"]),
          durationS: num(l["totalTimerTime"]),
          avgSpeedMps: num(l["enhancedAvgSpeed"]),
          avgHr: num(l["avgHeartRate"]),
          maxHr: num(l["maxHeartRate"]),
          avgCadenceSpm: cad === null ? null : cad * 2,
          ascentM: num(l["totalAscent"]),
          descentM: num(l["totalDescent"]),
        };
      },
    );
    return { laps };
  } catch {
    throw new FitDecodeError();
  }
};
