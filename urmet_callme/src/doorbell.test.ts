import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlaceData } from "./cloud.js";
import { DoorbellListeners, type DoorbellRing, type DoorbellRingEnd, type DoorbellSip } from "./doorbell.js";
import { Place } from "./place.js";

// The doorbell listeners on stand-in SIP clients: which accounts are registered, what a ring
// becomes, and what a maintenance pass does to a listener that is down, due, refused or out of date.

const REALM = "sip.urmet.com";

/** A stand-in for a listener's SIP client. */
class FakeSip implements DoorbellSip {
  onInvite?: DoorbellSip["onInvite"];
  onCallEnd?: DoorbellSip["onCallEnd"];
  connects = 0;
  registers = 0;
  keepalives = 0;
  closed = false;
  dropped = false; // the connection went away by itself
  due = false; // dueForReregister()
  answers: number[] = []; // what register() answers, in order; 200 once they run out
  connectError?: Error;
  constructor(
    readonly username: string,
    readonly password: string,
  ) {}
  async connect() {
    this.connects++;
    if (this.connectError) throw this.connectError;
  }
  async register() {
    this.registers++;
    return this.answers.shift() ?? 200;
  }
  alive() {
    return this.connects > 0 && !this.connectError && !this.closed && !this.dropped;
  }
  keepalive() {
    this.keepalives++;
  }
  dueForReregister() {
    return this.due;
  }
  close() {
    this.closed = true;
  }
  /** A panel rings this account. */
  ring(from: string, subject?: object, callId = "call-1") {
    this.onInvite?.({ headers: { from, ...(subject ? { subject: JSON.stringify(subject) } : {}) }, callId });
  }
  /** A call to this account is over. */
  end(callId = "call-1", how: DoorbellRingEnd["how"] = "canceled") {
    this.onCallEnd?.({ callId, how });
  }
}

const place = (n: number, over: Partial<PlaceData> = {}) =>
  new Place(
    {
      channel_number: "1",
      channel_id: `chan${n}`,
      credentials: `pw${n}`,
      out_credentials_username: `station${n}`,
      device_uid: `dev${n}`,
      device_name: `Place ${n}`,
      uid_type: "1060",
      ...over,
    },
    REALM,
  );

/** Listeners on stand-in clients. `prepare` sees each client before it is used. */
function listeners(prepare: (sip: FakeSip, nth: number) => void = () => {}) {
  const made: FakeSip[] = [];
  const rings: DoorbellRing[] = [];
  const bells = new DoorbellListeners(REALM, (realm, username, password) => {
    assert.equal(realm, REALM);
    const sip = new FakeSip(username, password);
    made.push(sip);
    prepare(sip, made.length);
    return sip;
  });
  return { bells, made, rings, onRing: (r: DoorbellRing) => void rings.push(r) };
}

test("start(): each place's channel account gets a listener of its own, connected and registered", async () => {
  const { bells, made, onRing } = listeners();
  await bells.start([place(1), place(2)], onRing);
  assert.deepEqual(
    made.map((s) => [s.username, s.password, s.connects, s.registers, s.closed]),
    [
      ["chan1", "pw1", 1, 1, false],
      ["chan2", "pw2", 1, 1, false],
    ],
  );
});

test("start(): a place without a channel account has no doorbell, and the others still do", async () => {
  const { bells, made, onRing } = listeners();
  await bells.start([place(1, { channel_id: "" }), place(2, { credentials: "" }), place(3)], onRing);
  assert.deepEqual(made.map((s) => s.username), ["chan3"]);
});

test("a ring: the place it rang, who rang, and the calling device the Subject names", async () => {
  const { bells, made, rings, onRing } = listeners();
  await bells.start([place(1), place(2)], onRing);
  made[1].ring('"Main gate" <sip:station2@sip.urmet.com>;tag=abc', {
    type: "standard_call",
    from: { type: "callingstation_caller", id: "mcs" },
  });
  made[0].ring("<sip:panel@sip.urmet.com>");
  assert.deepEqual(rings, [
    {
      placeId: place(2).id,
      from: '"Main gate" <sip:station2@sip.urmet.com>;tag=abc',
      caller: "Main gate (sip:station2@sip.urmet.com)",
      callerId: "mcs",
      callerType: "callingstation_caller",
      callId: "call-1",
    },
    // No Subject: the ring is still a ring, without the calling device.
    {
      placeId: place(1).id,
      from: "<sip:panel@sip.urmet.com>",
      caller: "sip:panel@sip.urmet.com",
      callerId: undefined,
      callerType: undefined,
      callId: "call-1",
    },
  ]);
});

test("a ring's end: the place and the call it ends, however it ended", async () => {
  const { bells, made, onRing } = listeners();
  const ends: DoorbellRingEnd[] = [];
  await bells.start([place(1), place(2)], onRing, (e) => void ends.push(e));
  made[1].ring("<sip:panel@sip.urmet.com>", undefined, "c-7");
  made[1].end("c-7");
  made[0].end("c-8", "connection closed");
  assert.deepEqual(ends, [
    { placeId: place(2).id, callId: "c-7", how: "canceled" },
    { placeId: place(1).id, callId: "c-8", how: "connection closed" },
  ]);
});

test("a ring's end whose handler throws does not take the listener down", async () => {
  const { bells, made, rings, onRing } = listeners();
  let ends = 0;
  await bells.start([place(1)], onRing, () => {
    ends++;
    throw new Error("the broker is away");
  });
  made[0].end();
  made[0].ring("<sip:panel@sip.urmet.com>");
  made[0].end();
  assert.deepEqual([ends, rings.length], [2, 1]);
});

test("a listener rebuilt by a maintenance pass tells its ends too", async () => {
  const { bells, made, onRing } = listeners((sip, nth) => {
    if (nth === 1) sip.answers = [403];
  });
  const ends: DoorbellRingEnd[] = [];
  await bells.start([place(1)], onRing, (e) => void ends.push(e));
  await bells.maintain();
  made[1].end("c-9");
  assert.deepEqual(ends, [{ placeId: place(1).id, callId: "c-9", how: "canceled" }]);
});

test("a ring whose handler throws does not take the listener down", async () => {
  const { bells, made } = listeners();
  let rings = 0;
  await bells.start([place(1)], () => {
    rings++;
    throw new Error("the broker is away");
  });
  made[0].ring("<sip:panel@sip.urmet.com>");
  made[0].ring("<sip:panel@sip.urmet.com>");
  assert.equal(rings, 2);
});

test("a listener that cannot register at the start is kept, and rebuilt at the next maintenance pass", async () => {
  // The first place's registration is refused, the second's connection fails; the third is fine.
  const { bells, made, rings, onRing } = listeners((sip, nth) => {
    if (nth === 1) sip.answers = [403];
    if (nth === 2) sip.connectError = new Error("connect ETIMEDOUT");
  });
  await bells.start([place(1), place(2), place(3)], onRing);
  assert.deepEqual(made.map((s) => [s.username, s.closed]), [["chan1", true], ["chan2", false], ["chan3", false]]);
  assert.equal(made[2].registers, 1, "a place that fails does not hold up the next");

  await bells.maintain();
  // Two new clients, for the two that were down, each connected and registered; the third is only kept alive.
  assert.deepEqual(made.slice(3).map((s) => [s.username, s.connects, s.registers]), [["chan1", 1, 1], ["chan2", 1, 1]]);
  assert.deepEqual([made[2].keepalives, made[2].registers], [1, 1]);
  // The rebuilt listener is the one that rings now.
  made[3].ring("<sip:panel@sip.urmet.com>");
  assert.deepEqual(rings.map((r) => r.placeId), [place(1).id]);
});

test("maintain(): a live listener is kept alive, and registered again only when its registration is due", async () => {
  const { bells, made, onRing } = listeners();
  await bells.start([place(1)], onRing);
  await bells.maintain();
  await bells.maintain();
  assert.deepEqual([made[0].keepalives, made[0].registers], [2, 1]);
  made[0].due = true;
  await bells.maintain();
  assert.deepEqual([made[0].keepalives, made[0].registers], [3, 2]);
  assert.equal(made.length, 1, "nothing was rebuilt");
});

test("maintain(): a refresh that is refused drops the connection, and the next pass builds the listener anew", async () => {
  const { bells, made, onRing } = listeners();
  await bells.start([place(1)], onRing);
  made[0].due = true;
  made[0].answers = [401];
  await bells.maintain();
  assert.equal(made[0].closed, true, "not retried on the same connection for as long as the add-on runs");
  assert.equal(made.length, 1);
  await bells.maintain();
  assert.deepEqual(made.slice(1).map((s) => [s.username, s.registers, s.closed]), [["chan1", 1, false]]);
});

test("maintain(): a connection that went away is rebuilt; a rebuild that is refused is tried again at the next pass", async () => {
  const { bells, made, onRing } = listeners((sip, nth) => {
    if (nth === 2) sip.answers = [503];
  });
  await bells.start([place(1)], onRing);
  made[0].dropped = true;
  await bells.maintain();
  assert.deepEqual([made[1].registers, made[1].closed], [1, true]);
  await bells.maintain();
  assert.deepEqual([made.length, made[2].registers, made[2].closed], [3, 1, false]);
});

test("maintain(): a place whose channel credentials changed gets a new listener with them, though its connection is up", async () => {
  const p = place(1);
  const { bells, made, onRing } = listeners();
  await bells.start([p], onRing);
  // A reconnect re-read the account's devices (Place.update): the password is another now.
  p.update({ channel_number: "1", channel_id: "chan1", credentials: "pw-new", device_uid: "dev1" } as PlaceData);
  await bells.maintain();
  assert.equal(made[0].closed, true);
  assert.deepEqual(made.slice(1).map((s) => [s.username, s.password, s.registers]), [["chan1", "pw-new", 1]]);
  await bells.maintain();
  assert.equal(made.length, 2, "once");
});

test("maintain(): one listener that fails does not keep the pass from the others", async () => {
  const { bells, made, onRing } = listeners((sip, nth) => {
    if (nth === 3) sip.connectError = new Error("connect ECONNREFUSED");
  });
  await bells.start([place(1), place(2)], onRing);
  made[0].dropped = true; // its rebuild (the third client) cannot connect
  await bells.maintain();
  assert.equal(made[1].keepalives, 1);
  await bells.maintain();
  assert.equal(made.length, 4, "the one that failed is rebuilt again");
  assert.equal(made[3].registers, 1);
});

test("close(): every listener's connection is closed", async () => {
  const { bells, made, onRing } = listeners();
  await bells.start([place(1), place(2)], onRing);
  bells.close();
  assert.deepEqual(made.map((s) => s.closed), [true, true]);
});
