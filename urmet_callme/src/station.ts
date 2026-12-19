// Learned 2Voice station (OUTGOING) accounts, keyed by place id.
//
// Phase-B devices are absent from get_my_devices. The station SIP name is the device's MAC, read
// from the registrar's Contact census and stored here so a restart does not need the device online.
// `/data` is the add-on's persistent volume; outside it the store is memory-only.
import { readFileSync, writeFileSync } from "node:fs";
import { logger } from "./logger.js";

const log = logger("station");
const FILE = "/data/urmet-stations.json";

/** Where the learned stations are kept. */
export interface StationStore {
  load(placeId: string): string | undefined;
  save(placeId: string, station: string): void;
}

/** What the file holds, as far as it can be used: place id -> station, text both. A file that is
 *  not there, is not JSON or holds something else is an empty store, not an error: the stations are
 *  learned again. */
function read(path: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const all: Record<string, string> = {};
  for (const [placeId, station] of Object.entries(parsed)) if (typeof station === "string" && station) all[placeId] = station;
  return all;
}

/** The stations in a file: read once, when first asked, and written at every change. One that
 *  cannot be written stays known for this run, and the log says that the next start has to learn it
 *  again. */
export function stationStore(path = FILE): StationStore {
  let cache: Record<string, string> | undefined;
  const all = () => (cache ??= read(path));
  return {
    load: (placeId) => all()[placeId],
    save(placeId, station) {
      all()[placeId] = station;
      try {
        writeFileSync(path, JSON.stringify(all()));
      } catch (e) {
        log.warn(
          `could not persist the learned station (${(e as NodeJS.ErrnoException).code ?? "error"}); ` +
            "it will be rediscovered on the next start",
        );
      }
    },
  };
}
