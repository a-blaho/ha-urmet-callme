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
//
// A place that does not answer is no reason to stay down when the add-on has something to start
// without it (ipercomEntrances); it is asked again once the add-on runs (lateEntrances).
import { setTimeout as sleep } from "node:timers/promises";
import type { CallMe } from "./callme.js";
import { LoginRefusedError, type LoginRefusal } from "./cloud.js";
import type { Activation, Door } from "./ipercom.js";
import { logger } from "./logger.js";
import { offersActivations, type Place, twoVoiceDoorRequests, twoVoiceGroupOf } from "./place.js";
import { reasonOf } from "./util.js";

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
): Promise<IpercomEntrances> {
  await callme.maintain();
  return ipercomEntrances(callme);
}

/** What the start read of the Ipercom places: their entrances, and the places it went on without
 *  (they did not answer; lateEntrances asks them again). */
export interface IpercomEntrances {
  doors: Door[];
  missed: Place[];
}

/** The line that says what a place's entrances are. */
const discovered = (place: Place, found: Door[], when = ""): string =>
  `discovered ${found.length} IPERCOM entrance(s) on place ${place.id} (${place.name})${when}: ` +
  found.map((d) => `${d.doorId}:${d.name}(door=${d.hasDoor},gate=${d.hasGate})`).join(", ");

/** The entrances of EVERY Ipercom place (an account can hold several: two apartments, a second
 *  building). Each place resolves its own gateway; one that cannot be reached is logged and skipped,
 *  so the others still get their doors, and is named in `missed` (its own are asked for again once
 *  the add-on runs: lateEntrances). The attempt has
 *  failed (thrown) only when the add-on would have nothing to start without these lists: no Ipercom
 *  place answered, and the account has no 2Voice place, which needs none. An add-on that went on
 *  then would look started and do nothing. A list with no entrance in it is an answer all the same.
 *  A place that only receives calls is asked like the others, but its silence does not fail the
 *  attempt, and it is not asked again (it is not in `missed`): the app never asks it anything, and
 *  its gateway may not answer. Its ring needs no list; its doorbell entity does (the doorbells are
 *  the entrances'), so without an answer it has none until a start it answers at. */
export async function ipercomEntrances(callme: Pick<CallMe, "places" | "listDoors">): Promise<IpercomEntrances> {
  const places = callme.places.filter((p) => p.family === "ipercom");
  const doors: Door[] = [];
  const missed: Place[] = [];
  let lastError: Error | undefined;
  let answered = false;
  for (const place of places) {
    try {
      const found = await callme.listDoors(place.id);
      answered = true;
      doors.push(...found);
      log.info(discovered(place, found));
    } catch (e) {
      log.error(
        `place ${place.id} (${place.name}): entrance discovery failed: ${(e as Error).message}` +
          (place.receivesOnly ? "; it only receives calls, so the start goes on without it" : ""),
      );
      if (!place.receivesOnly) {
        lastError = e as Error;
        missed.push(place);
      }
    }
  }
  if (lastError && !answered && !callme.places.some((p) => p.family === "twovoice")) throw lastError;
  for (const place of missed)
    log.warn(
      `place ${place.id} (${place.name}): the add-on starts without its entrances, and asks for them ` +
        "again until the place answers",
    );
  return { doors, missed };
}

/** Seconds to wait before a place that missed the start is asked again (lateEntrances), after the
 *  first, second, ... round; the last one goes on repeating. Soon at first, for a gateway that was
 *  only slower than the add-on to come back (a power cut), then every ten minutes: a gateway that is
 *  gone for good is not asked every minute for as long as the add-on runs. */
export const ASK_AGAIN_AFTER_S = [30, 60, 120, 300, 600];

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  sleep(ms, undefined, { signal }).catch(() => {}); // ended by the signal: what follows sees it

/** The Ipercom places the start went on without (IpercomEntrances.missed), asked for their
 *  entrances again until each one answers: one place after the other, in rounds with a growing
 *  pause before each (ASK_AGAIN_AFTER_S). The app asks a place for its entrances whenever the place
 *  is opened, so a gateway that was silent once is asked again by the next person who looks; the
 *  add-on has nobody to look, and asks by itself, as it connects by itself (firstConnect). A list is
 *  only read, so asking again cannot open anything.
 *
 *  `found` is handed what a place gave: its entrances, and its activations where the app offers them
 *  and the start could not tell yet (the software version comes with the gateway's lookup, which
 *  had failed; placeActivations, which ran before this, asked every place whose version was known).
 *  A place the cloud no longer lists is given up. The asking ends when every place has answered,
 *  or at `signal` (a stop, a refused login): from then on nothing is asked and nothing handed over.
 *  Its cameras are not asked for: a stream's number is its place in the list the start made. */
export async function lateEntrances(
  callme: Pick<CallMe, "places" | "listDoors" | "listActivations">,
  missed: Place[],
  found: (doors: Door[], activations: Activation[]) => void,
  signal: AbortSignal,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = pause,
): Promise<void> {
  let waiting = missed.map((place) => ({ id: place.id, name: place.name, activationsAsked: offersActivations(place) }));
  for (let round = 1; waiting.length; round++) {
    await wait(ASK_AGAIN_AFTER_S[Math.min(round, ASK_AGAIN_AFTER_S.length) - 1] * 1000, signal);
    const next = ASK_AGAIN_AFTER_S[Math.min(round + 1, ASK_AGAIN_AFTER_S.length) - 1];
    const still: typeof waiting = [];
    for (const w of waiting) {
      if (signal.aborted) return;
      const place = callme.places.find((p) => p.id === w.id); // (a reconnect can replace the places)
      if (!place) {
        log.info(`place ${w.id} (${w.name}) is no longer on the account: its entrances are not asked for any more`);
        continue;
      }
      let doors: Door[];
      try {
        doors = await callme.listDoors(place.id);
      } catch (e) {
        log.debug(
          `place ${place.id} (${place.name}): its entrances still cannot be read (${reasonOf(e)}); ` +
            `asking again in ${next} s`,
        );
        still.push(w);
        continue;
      }
      if (signal.aborted) return;
      log.info(discovered(place, doors, ", which did not answer at the start"));
      const activations = w.activationsAsked
        ? []
        : await placeActivations({ places: [place], listActivations: (id) => callme.listActivations(id) });
      if (signal.aborted) return;
      found(doors, activations);
    }
    waiting = still;
  }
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
