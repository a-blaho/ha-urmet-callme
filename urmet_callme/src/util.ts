// Small pure helpers shared across modules. Keep this file dependency-free (node:crypto only) so it
// is trivially unit-testable and can never pull the media/MQTT stacks into a test.
import { createHash } from "node:crypto";

/** MQTT/HA-safe identifier: anything but [A-Za-z0-9_] becomes `_`. Used for entity unique_ids,
 *  device identifiers and per-place data directories. */
export const sanitize = (s: string): string => s.replace(/[^a-zA-Z0-9_]/g, "_");

/** What went wrong, in words for the log: an error's message; else, for one that gathers others
 *  (AggregateError), theirs; else its code. Node gathers the failed connections to each address of a
 *  name (one with an IPv6 and an IPv4 address, both refusing) in an AggregateError whose message is
 *  empty, and the log read "cannot start yet (attempt 1): ; trying again in 5 s". */
export function reasonOf(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  if (e.message) return e.message;
  const inner = e instanceof AggregateError ? [...new Set(e.errors.map(reasonOf).filter(Boolean))].join("; ") : "";
  return inner || (e as NodeJS.ErrnoException).code || e.name;
}

/** A deterministic RFC 4122-shaped UUID from a seed string (md5, formatted 8-4-4-4-12). The SIP
 *  clients use it as their RFC 5626 `+sip.instance` id so a restart REPLACES the registrar binding
 *  instead of adding one. The seed is part of the wire identity: changing a caller's seed changes
 *  the binding it replaces, so seeds are pinned by the tests in util.test.ts. */
export function stableUuid(seed: string): string {
  const h = createHash("md5").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** The stable RFC 5626 instance id of a place's station helper (twoVoiceStation.ts). liblinphone
 *  otherwise invents a random one per run (its config lives in a /tmp dir the container wipes), so
 *  each restart ADDED a binding to the shared account rather than replacing ours, and the registrar
 *  kept forking calls to the dead ones until they expired. Same trick as SipClient's instance(). The
 *  seed is the former opendoor helper's (pinned in util.test.ts) so an upgrade replaces its binding
 *  instead of adding one. The station discovery knows it too: on the instance account, the helper's
 *  binding is the add-on's own, not a device's (stationDiscovery.ts). */
export const stationHelperUuid = (user: string, placeId: string): string =>
  stableUuid(`urmet-opendoor:${user}:${placeId}`);

/** A SIP URI from an address the gateway/cloud supplied. Installations differ: some send the bare
 *  `user@host`, others the full `sip:user@host`. Prepending the scheme blindly turns the latter into
 *  `sip:sip:user@host`, which Flexisip answers with 404. */
export function sipUri(address: string): string {
  const a = address.trim();
  return /^sips?:/i.test(a) ? a : `sip:${a}`;
}

/** The SIP User-Agent every component presents: the official app's, which the 2Voice station may gate
 *  outgoing calls on. The C helpers carry the same literal (they cannot import this). */
export const SIP_USER_AGENT = "UrmetCallForwarding-Android";

/** Topological codes use `#` wildcards in the device list but arrive as `_` in the same positions in
 *  the panel's SIP From. Canonicalize (# and _ -> #) so they compare equal. */
export const canonTopo = (s: string) => (s || "").replace(/[_#]/g, "#");
