import { test } from "node:test";
import assert from "node:assert/strict";
import { LoginRefusedError } from "./cloud.js";
import type { Activation, Door } from "./ipercom.js";
import { Place } from "./place.js";
import {
  RETRY_AFTER_S,
  firstConnect,
  ipercomEntrances,
  placeActivations,
  refusedNotice,
  sessionAndEntrances,
  twoVoiceEntrances,
} from "./startup.js";

/** firstConnect with nothing really waited for: what it waited, and what it was told failed. */
function connecting<T>(attempt: () => Promise<T>) {
  const events: string[] = [];
  const result = firstConnect(
    attempt,
    (f) => events.push(`failed ${f.attempt}: ${f.error.message}, again in ${f.retryInS} s`),
    async (ms) => void events.push(`waited ${ms}`),
  );
  return { result, events };
}

/** An attempt that fails `times` times (with `error(n)`), then answers "up". */
function failing(times: number, error: (n: number) => Error = (n) => new Error(`down ${n}`)) {
  let n = 0;
  return async () => {
    if (++n <= times) throw error(n);
    return "up";
  };
}

test("the first connect that works is the end of it: nothing waited, nothing reported", async () => {
  const { result, events } = connecting(failing(0));
  assert.equal(await result, "up");
  assert.deepEqual(events, []);
});

test("a first connect that fails is tried again, each failure reported before its pause", async () => {
  const { result, events } = connecting(failing(2));
  assert.equal(await result, "up");
  assert.deepEqual(events, [
    "failed 1: down 1, again in 5 s",
    "waited 5000",
    "failed 2: down 2, again in 10 s",
    "waited 10000",
  ]);
});

test("the pauses grow to a minute and stay there, for as long as it takes", async () => {
  const { result, events } = connecting(failing(8));
  assert.equal(await result, "up");
  assert.deepEqual(
    events.filter((e) => e.startsWith("waited")),
    [5, 10, 20, 40, 60, 60, 60, 60].map((s) => `waited ${s * 1000}`),
  );
  assert.deepEqual(RETRY_AFTER_S, [5, 10, 20, 40, 60]);
});

test("a login the cloud refuses is not tried again: no pause, no report, the refusal comes out", async () => {
  const refused = new LoginRefusedError("invalid_credentials");
  let attempts = 0;
  const { result, events } = connecting(async () => {
    attempts++;
    throw refused;
  });
  await assert.rejects(result, (e) => e === refused);
  assert.equal(attempts, 1);
  assert.deepEqual(events, []);
});

test("...also when it comes after failures that were tried again", async () => {
  const refused = new LoginRefusedError("account_pending_deletion");
  const { result, events } = connecting(failing(3, (n) => (n < 3 ? new Error("login HTTP 500") : refused)));
  await assert.rejects(result, (e) => e === refused);
  assert.deepEqual(events, [
    "failed 1: login HTTP 500, again in 5 s",
    "waited 5000",
    "failed 2: login HTTP 500, again in 10 s",
    "waited 10000",
  ]);
});

/** A place whose id is `uid`. */
const place = (uid: string, uidType: string) =>
  new Place(
    {
      channel_number: "1",
      channel_id: `in-${uid}`,
      credentials: "pw",
      out_credentials_username: `out-${uid}`,
      device_uid: uid.replace(/-1$/, ""),
      uid_type: uidType,
    },
    "sip.urmet.com",
  );

const door = (placeId: string, doorId: number): Door => ({
  placeId,
  doorId,
  name: `door ${doorId}`,
  hasDoor: true,
  hasGate: false,
  topology: "1.2#",
});

/** A session for the start: its places, and what listing each one's entrances does. */
function sessionOf(places: Place[], list: (placeId: string) => Door[]) {
  const calls: string[] = [];
  const callme = {
    places,
    async maintain() {
      calls.push("maintain");
    },
    async listDoors(placeId?: string) {
      calls.push(`listDoors ${placeId}`);
      return list(placeId!);
    },
  };
  return { callme, calls };
}

test("an attempt is the session first, then the entrances of the Ipercom places and of no other", async () => {
  const { callme, calls } = sessionOf(
    [place("ip1-1", "1060"), place("tv-1", "1760/16"), place("ip2-1", "1060")],
    (id) => [door(id, id === "ip1-1" ? 324 : 328)],
  );
  const doors = await sessionAndEntrances(callme);
  assert.deepEqual(calls, ["maintain", "listDoors ip1-1", "listDoors ip2-1"]);
  assert.deepEqual(
    doors.map((d) => `${d.placeId}:${d.doorId}`),
    ["ip1-1:324", "ip2-1:328"],
  );
});

test("an attempt whose session does not come up asks no place for anything", async () => {
  const { callme, calls } = sessionOf([place("ip1-1", "1060")], () => []);
  callme.maintain = async () => {
    throw new Error("cannot reach the Urmet cloud (ETIMEDOUT)");
  };
  await assert.rejects(sessionAndEntrances(callme), /cannot reach the Urmet cloud/);
  assert.deepEqual(calls, []);
});

test("one Ipercom place that does not answer is skipped; the others' entrances are enough to start", async () => {
  const { callme } = sessionOf([place("ip1-1", "1060"), place("ip2-1", "1060")], (id) => {
    if (id === "ip1-1") throw new Error("get_gateway_sip_address_req: SIP send status 480");
    return [door(id, 328)];
  });
  assert.deepEqual(
    (await ipercomEntrances(callme)).map((d) => `${d.placeId}:${d.doorId}`),
    ["ip2-1:328"],
  );
});

test("no Ipercom place answering is a failed attempt (so it is tried again, not started without doors)", async () => {
  const { callme } = sessionOf([place("ip1-1", "1060"), place("ip2-1", "1060")], (id) => {
    throw new Error(`${id} unreachable`);
  });
  await assert.rejects(ipercomEntrances(callme), /ip2-1 unreachable/);
});

test("a place that only receives calls does not fail the start; one that can be called still does", async () => {
  const powerless = place("ip1-1", "1060");
  powerless.receivesOnly = true;
  const { callme } = sessionOf([powerless], () => {
    throw new Error("list_doors failed: no reply within 15 s");
  });
  assert.deepEqual(await ipercomEntrances(callme), [], "the start goes on: its doorbell needs no list");
  const { callme: both } = sessionOf([powerless, place("ip2-1", "1060")], (id) => {
    throw new Error(`${id} unreachable`);
  });
  await assert.rejects(ipercomEntrances(both), /ip2-1 unreachable/);
});

test("an account without Ipercom places has no entrances to wait for", async () => {
  const { callme, calls } = sessionOf([place("tv-1", "1760/16")], () => {
    throw new Error("never asked");
  });
  assert.deepEqual(await ipercomEntrances(callme), []);
  assert.deepEqual(calls, []);
});

// ---- 2Voice entrances that are opened by message ---------------------------------------------------

/** A session for the 2Voice entrances: each station's firmware (or an error), and its doors. */
function stations(places: Place[], firmware: Record<string, string | Error>) {
  const calls: string[] = [];
  const callme = {
    places,
    async twoVoiceFirmware(placeId: string) {
      calls.push(`firmware ${placeId}`);
      const fw = firmware[placeId];
      if (fw instanceof Error) throw fw;
      return fw;
    },
    async listDoors(placeId?: string) {
      calls.push(`listDoors ${placeId}`);
      return [door(placeId!, 1), door(placeId!, 2)];
    },
  };
  return { callme, calls };
}

test("2Voice entrances: listed for a 1760 station whose firmware has door requests, as in the app, and for no other place", async () => {
  const { callme, calls } = stations(
    [
      place("ip-1", "1060"), // Ipercom: its entrances are the first connect's
      place("new16-1", "1760/16"), // 1.5.0-13 and up
      place("old16-1", "1760/16"),
      place("new31-1", "1760/31"), // 5.0.0-4 and up
      place("old31-1", "1760/31"),
      place("cfw-1", "1083/58A"), // no 1760: the app has no door requests for it, and it is not asked
      place("silent-1", "1760/16"), // reports no version
    ],
    { "new16-1": "1.5.0-13", "old16-1": "1.5.0-12", "new31-1": "5.0.1-0", "old31-1": "4.9.9-9", "silent-1": "" },
  );
  const doors = await twoVoiceEntrances(callme);
  assert.deepEqual(calls, [
    "firmware new16-1",
    "listDoors new16-1",
    "firmware old16-1",
    "firmware new31-1",
    "listDoors new31-1",
    "firmware old31-1",
    "firmware silent-1",
  ]);
  assert.deepEqual(
    doors.map((d) => `${d.placeId}:${d.doorId}`),
    ["new16-1:1", "new16-1:2", "new31-1:1", "new31-1:2"],
  );
});

test("2Voice entrances: a station that does not answer is passed over, and never fails the start; one without a station account is not asked", async () => {
  const noStation = place("later-1", "1760/16");
  noStation.outgoingUser = "";
  const { callme, calls } = stations([place("down-1", "1760/16"), noStation, place("up-1", "1760/16")], {
    "down-1": new Error("get_fw_upgrade_status_req: no reply"),
    "up-1": "1.6.0-1",
  });
  const doors = await twoVoiceEntrances(callme);
  assert.deepEqual(calls, ["firmware down-1", "firmware up-1", "listDoors up-1"]);
  assert.deepEqual(doors.map((d) => d.placeId), ["up-1", "up-1"]);
});

// ---- the places' activations ----------------------------------------------------------------------

/** A place whose software version is known, as after the entrances' discovery. */
const versioned = (uid: string, uidType: string, softwareVersion: string) => {
  const p = place(uid, uidType);
  p.softwareVersion = softwareVersion;
  return p;
};

/** A session that lists each place's activations (or fails to, with the error given). */
function activationsOf(places: Place[], fails: Record<string, Error> = {}) {
  const asked: string[] = [];
  const callme = {
    places,
    async listActivations(placeId?: string): Promise<Activation[]> {
      asked.push(placeId!);
      if (fails[placeId!]) throw fails[placeId!];
      return [{ placeId: placeId!, id: 1, name: "Light", trigger: "" }];
    },
  };
  return { callme, asked };
}

test("activations: asked of each place whose software version the app grants them, and of no other", async () => {
  // A place on such software that the cloud lists as one that only receives calls: the app does not
  // look it up, and offers none there.
  const powerless = versioned("low-1", "1060", "9.0");
  powerless.receivesOnly = true;
  const { callme, asked } = activationsOf([
    powerless,
    versioned("ip8-1", "1060", "8.0"),
    versioned("ip7-1", "1060", "7.9"),
    place("ipx-1", "1060"), // the gateway did not say its version
    versioned("old16-1", "1760/16", "1.2.0-9"),
    versioned("new16-1", "1760/16", "1.2.0-10"),
    versioned("new31-1", "1760/31", "4.3.0_98"),
    versioned("tv83-1", "1083/83", "9.9"),
    versioned("cfw-1", "1083/58A", "9.9"),
    versioned("odd-1", "4242", "9.9"),
  ]);
  const found = await placeActivations(callme);
  assert.deepEqual(asked, ["ip8-1", "new16-1", "new31-1"]);
  assert.deepEqual(found.map((a) => a.placeId), ["ip8-1", "new16-1", "new31-1"]);
});

test("activations: a place that does not answer is passed over, and never fails the start", async () => {
  const { callme, asked } = activationsOf(
    [versioned("down-1", "1060", "9.1"), versioned("up-1", "1060", "9.1")],
    { "down-1": new Error("list_activations failed: no reply within 15 s") },
  );
  const found = await placeActivations(callme);
  assert.deepEqual(asked, ["down-1", "up-1"]);
  assert.deepEqual(found.map((a) => a.placeId), ["up-1"]);
});

test("a refused login is put to the user with what to do about it", () => {
  assert.equal(
    refusedNotice(new LoginRefusedError("invalid_credentials")),
    "The Urmet cloud refuses the login: wrong email or password. " +
      "Correct them in the add-on's Configuration tab, then restart the add-on.",
  );
  assert.match(refusedNotice(new LoginRefusedError("account_not_enabled")), /not active\. Activate it with the link/);
  assert.match(refusedNotice(new LoginRefusedError("account_pending_deletion")), /being deleted\. Enter another account/);
});
