// The add-on's start, up to a working session: what main() cannot go on without.
//
// It used to be one try. A cloud that could not be reached for a moment, or answered a login with a
// server error, ended the process, and the add-on stayed stopped until someone started it: after a
// power cut, say, with Home Assistant up before the router. The app has a person to press "log in"
// again and no retry of its own (CompositeAuthenticatorService.java:32); an add-on has to do that
// for itself. So the first connect is tried until it works, with a growing pause in between.
//
// One thing ends it: the cloud refusing the login (LoginRefusedError). Only the user can change
// that, and a password that is wrong must not be sent again and again.
import type { CallMe } from "./callme.js";
import { LoginRefusedError, type LoginRefusal } from "./cloud.js";
import type { Activation, Door } from "./ipercom.js";
import { logger } from "./logger.js";
import { offersActivations, twoVoiceDoorRequests, twoVoiceGroupOf } from "./place.js";

const log = logger("main"); // the start is main()'s: its lines read the same from here

/** Seconds to wait after the first, second, ... failed attempt; the last one goes on repeating. A
 *  lapse of a moment costs seconds, a long one an attempt a minute (a running add-on that lost its
 *  connection tries every 25 s). */
export const RETRY_AFTER_S = [5, 10, 20, 40, 60];

export interface FailedAttempt {
  attempt: number; // 1 for the first
  error: Error;
  retryInS: number;
}

/** Run `attempt` until it succeeds, pausing after each failure (RETRY_AFTER_S) and telling
 *  `failed` about it first. A refused login is not tried again: it is thrown. */
export async function firstConnect<T>(
  attempt: () => Promise<T>,
  failed: (f: FailedAttempt) => void,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (e) {
      if (e instanceof LoginRefusedError) throw e;
      const retryInS = RETRY_AFTER_S[Math.min(n, RETRY_AFTER_S.length) - 1];
      failed({ attempt: n, error: e as Error, retryInS });
      await wait(retryInS * 1000);
    }
  }
}

/** One attempt: the session up (CallMe.maintain connects when there is no connection and keeps a
 *  live one alive, so an attempt that failed past the login does not log in again for nothing),
 *  then the entrances of its Ipercom places. */
export async function sessionAndEntrances(
  callme: Pick<CallMe, "maintain" | "places" | "listDoors">,
): Promise<Door[]> {
  await callme.maintain();
  return ipercomEntrances(callme);
}

/** The entrances of EVERY Ipercom place (an account can hold several: two apartments, a second
 *  building). Each place resolves its own gateway; one that cannot be reached is logged and skipped,
 *  so the others still get their doors. If none of them answers, the attempt has failed (thrown):
 *  an add-on that went on without a single door would look started and do nothing. A place that
 *  only receives calls is asked like the others, but its silence does not fail the attempt: the
 *  app never asks it anything, its gateway may not answer, and the one thing it does, ring, needs
 *  no list. */
export async function ipercomEntrances(callme: Pick<CallMe, "places" | "listDoors">): Promise<Door[]> {
  const places = callme.places.filter((p) => p.family === "ipercom");
  const doors: Door[] = [];
  let lastError: Error | undefined;
  for (const place of places) {
    try {
      const found = await callme.listDoors(place.id);
      doors.push(...found);
      log.info(
        `discovered ${found.length} IPERCOM entrance(s) on place ${place.id} (${place.name}): ` +
          found.map((d) => `${d.doorId}:${d.name}(door=${d.hasDoor},gate=${d.hasGate})`).join(", "),
      );
    } catch (e) {
      log.error(
        `place ${place.id} (${place.name}): entrance discovery failed: ${(e as Error).message}` +
          (place.receivesOnly ? "; it only receives calls, so the start goes on without it" : ""),
      );
      if (!place.receivesOnly) lastError = e as Error;
    }
  }
  if (!doors.length && lastError) throw lastError;
  return doors;
}

/** The entrances of the 2Voice places that are opened by message, the app's way: a 1760 station on
 *  new enough firmware lists its entrances (`residentDoors`) and opens each with `open_door_req`,
 *  with no call and no camera switching, so a second gate gets a button of its own. Only where the
 *  app does it (place.ts twoVoiceDoorRequests); every other 2Voice place keeps the in-call door and
 *  gate tones alone, which stay published for these places too (the app offers both: the list of
 *  doors, and the slider on a call). A station that does not answer is logged and passed over:
 *  nothing here fails the start, the tones still open the door. */
export async function twoVoiceEntrances(
  callme: Pick<CallMe, "places" | "listDoors" | "twoVoiceFirmware">,
): Promise<Door[]> {
  const doors: Door[] = [];
  for (const place of callme.places) {
    if (place.family !== "twovoice" || !twoVoiceGroupOf(place.uidType) || !place.outgoingUser) continue;
    try {
      const fw = await callme.twoVoiceFirmware(place.id);
      if (!twoVoiceDoorRequests(place.uidType, fw)) {
        log.info(
          `2Voice place ${place.id} (${place.name}): firmware ${fw || "(not reported)"} has no door ` +
            "requests (the app opens it in-call too); door/gate stay the in-call tones",
        );
        continue;
      }
      const found = await callme.listDoors(place.id);
      doors.push(...found);
      log.info(
        `2Voice place ${place.id} (${place.name}), firmware ${fw}: ${found.length} entrance(s) ` +
          "opened by message: " +
          found.map((d) => `${d.doorId}:${d.name}(door=${d.hasDoor},gate=${d.hasGate})`).join(", "),
      );
    } catch (e) {
      log.warn(
        `2Voice place ${place.id} (${place.name}): entrance discovery failed (${(e as Error).message}); ` +
          "door/gate stay the in-call tones",
      );
    }
  }
  return doors;
}

/** The activations of every place the app offers them at (place.ts offersActivations: its software
 *  version, which the entrances' discovery has asked for by then, says whether it has them, and a
 *  place that only receives calls has none). Read once, last in the start (index.ts), one place
 *  after the other. A place that does not answer, or answers with something unreadable, is logged
 *  and passed over: activations are something extra, and nothing here fails the start. */
export async function placeActivations(
  callme: Pick<CallMe, "places" | "listActivations">,
): Promise<Activation[]> {
  const found: Activation[] = [];
  for (const place of callme.places) {
    if (!offersActivations(place)) {
      if (place.family !== "unknown")
        log.debug(
          `place ${place.id} (${place.name}): no activations to ask for (` +
            (place.receivesOnly ? "it only receives calls" : `software ${place.softwareVersion || "not reported"}`) +
            "; the app offers none there)",
        );
      continue;
    }
    try {
      const list = await callme.listActivations(place.id);
      found.push(...list);
      log.info(
        `place ${place.id} (${place.name}), software ${place.softwareVersion}: ${list.length} activation(s)` +
          (list.length ? ": " + list.map((a) => `${a.id}:${a.name || "(no name)"}`).join(", ") : ""),
      );
    } catch (e) {
      log.warn(
        `place ${place.id} (${place.name}): its activations could not be read (${(e as Error).message}); ` +
          "none are offered until the add-on is restarted",
      );
    }
  }
  return found;
}

// What the user can do about each refusal (the add-on reads its options only when it starts).
const WHAT_NOW: Record<LoginRefusal, string> = {
  invalid_credentials: "Correct them in the add-on's Configuration tab, then restart the add-on.",
  account_not_enabled: "Activate it with the link Urmet sent by e-mail, then restart the add-on.",
  account_pending_deletion: "Enter another account in the add-on's Configuration tab, then restart the add-on.",
};

/** A refused login in the user's words: what the cloud said, and what to do about it. */
export function refusedNotice(e: LoginRefusedError): string {
  return `${e.message[0].toUpperCase()}${e.message.slice(1)}. ${WHAT_NOW[e.reason]}`;
}
