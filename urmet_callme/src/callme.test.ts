import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { CallMe } from "./callme.js";
import type { PlaceData } from "./cloud.js";
import type { SipClient } from "./sipClient.js";

const REALM = "sip.urmet.com";

/** A cloud that answers each get_my_devices with the next list (the last one from then on) and hands
 *  out a new SIP password at every login, so a rebuilt session shows. `failLogin` makes logins fail. */
function fakeCloud(lists: PlaceData[][]) {
  const cloud = {
    logins: 0,
    asked: 0,
    failLogin: false,
    async loginAndSipAccount() {
      if (cloud.failLogin) throw new Error("login HTTP 503");
      cloud.logins++;
      return { username: "inst", password: `pw${cloud.logins}`, realm: REALM };
    },
    async getMyDevices() {
      return lists[Math.min(cloud.asked++, lists.length - 1)];
    },
    async createUniqueSipAccount(): Promise<never> {
      throw new Error("not used here");
    },
  };
  return cloud;
}

/** A stand-in for the instance account's SipClient: what CallMe and StationDiscovery call on it. */
class FakeSip {
  closed = false;
  registers = 0;
  keepalives = 0;
  due = false; // dueForReregister()
  first = 200; // what register() answers the first time
  refresh = 200; // ...and after that
  connectError?: Error; // connect() fails with it
  onIntroduction?: (info: { mac: string; name: string }) => void;
  onInvite?: unknown;
  constructor(
    readonly username: string,
    readonly password: string,
  ) {}
  async connect() {
    if (this.connectError) throw this.connectError;
  }
  async register() {
    return ++this.registers === 1 ? this.first : this.refresh;
  }
  alive() {
    return !this.closed;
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
  bindings() {
    return [];
  }
  async sendCallme(_to: string, body: { type?: string }) {
    // A device answers the introduction at once, with its MAC (an answer without one is nobody's),
    // so nothing waits for one.
    if (body.type === "introduction_req") this.onIntroduction?.({ mac: "00:1E:E0:03:38:F8", name: "" });
    return { status: 202, reply: null };
  }
  replies: string[] = [];
  acceptReply(text: string) {
    this.replies.push(text);
  }
}

/** A session on stand-ins. `prepare` gets each SIP client as it is made, before it is used. */
function session(lists: PlaceData[][], prepare?: (sip: FakeSip, nth: number) => void) {
  const cloud = fakeCloud(lists);
  const sips: FakeSip[] = [];
  const callme = new CallMe("user@example.com", "secret", {
    cloud,
    sipClient: (_realm, username, password) => {
      const s = new FakeSip(username, password);
      sips.push(s);
      prepare?.(s, sips.length);
      return s as unknown as SipClient;
    },
  });
  return { callme, cloud, sips, sip: () => sips[sips.length - 1] };
}

const device = (uid: string, credentials: string): PlaceData => ({
  channel_number: "1",
  channel_id: `in-${uid}`,
  credentials,
  out_credentials_username: `out-${uid}`,
  device_uid: uid,
  device_name: uid,
  uid_type: "1060",
});

test("a reconnect updates the places in place, and keeps them when the cloud lists none", async () => {
  const { callme } = session([
    [device("a", "pw1"), device("b", "pw1")],
    [device("a", "pw2"), device("b", "pw1")],
    [], // a failed answer: no devices at all
    [device("a", "pw3")], // b really left the account
  ]);
  await callme.connect();
  const [a, b] = callme.places;
  assert.deepEqual(callme.places.map((p) => p.id), ["a-1", "b-1"]);

  // What a place's own device said of its software (its gateway's lookup, a station's firmware) is
  // not the cloud's to say: a reconnect leaves it, and what depends on it (offersActivations).
  a.softwareVersion = "8.1";

  // The services hold these objects: a reconnect refreshes them, it does not replace them.
  await callme.connect();
  assert.ok(callme.places[0] === a && callme.places[1] === b);
  assert.equal(a.incomingPw, "pw2");
  assert.equal(a.softwareVersion, "8.1");

  // No devices listed on a reconnect: every place stays, as it is, and none is made up.
  await callme.connect();
  assert.equal(callme.places.length, 2);
  assert.ok(callme.places[0] === a && callme.places[1] === b);
  assert.equal(a.incomingPw, "pw2");
  assert.ok(callme.places.every((p) => !p.synthesized));
  assert.equal(callme.sip.alive(), true, "and the session is registered all the same");

  // The next answer is believed again, the same objects still in use.
  await callme.connect();
  assert.equal(callme.places.length, 1);
  assert.ok(callme.places[0] === a);
  assert.equal(a.incomingPw, "pw3");
});

test("a place one answer leaves out and a later one lists again is the object handed out before, with what it said of itself", async () => {
  const { callme } = session([
    [device("a", "pw1"), device("b", "pw1")],
    [device("a", "pw1")], // b left out: a partial answer, or b removed in the app and added again
    [device("a", "pw1"), device("b", "pw2")],
  ]);
  await callme.connect();
  const b = callme.places[1];
  b.softwareVersion = "8.1"; // its gateway's lookup, made once per place
  await callme.connect();
  assert.deepEqual(callme.places.map((p) => p.id), ["a-1"]);
  await callme.connect();
  assert.ok(callme.places[1] === b, "the services still hold this object");
  assert.equal(b.incomingPw, "pw2");
  assert.equal(b.softwareVersion, "8.1", "so its activations are still offered");
});

test("an account whose devices the cloud never lists gets the place built from the instance account, reused on a reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); // StationDiscovery.introduce arms a 4 s wait
  const { callme } = session([[]]);
  await callme.connect();
  assert.equal(callme.places.length, 1);
  const p = callme.places[0];
  assert.equal(p.synthesized, true);
  assert.equal(p.family, "twovoice");
  assert.equal(p.incomingUser, "inst");
  assert.equal(p.incomingPw, "pw1");

  assert.equal(p.outgoingUser, "00_1E_E0_03_38_F8", "the station the device named");

  await callme.connect();
  assert.ok(callme.places.length === 1 && callme.places[0] === p);
  assert.equal(p.incomingPw, "pw2", "with the instance account's current password");
  assert.equal(p.outgoingUser, "00_1E_E0_03_38_F8");
});

test("maintain: a keepalive while the registration is fresh, a refresh when it is due", async () => {
  const { callme, cloud, sips, sip } = session([[device("a", "pw1")]]);
  await callme.connect();
  let reconnects = 0;
  await callme.maintain(() => reconnects++);
  assert.equal(sip().keepalives, 1);
  assert.equal(sip().registers, 1, "only the one from connecting");

  sip().due = true;
  await callme.maintain(() => reconnects++);
  assert.equal(sip().registers, 2);
  assert.equal(sip().keepalives, 2);
  assert.equal(sips.length, 1, "the same connection");
  assert.equal(cloud.logins, 1);
  assert.equal(reconnects, 0);
});

for (const [status, what] of [
  [403, "is refused"],
  [0, "gets no answer"],
] as const)
  test(`maintain: a refresh that ${what} drops the connection and rebuilds the session`, async () => {
    const { callme, cloud, sips } = session([[device("a", "pw1")]]);
    await callme.connect();
    const old = sips[0];
    const [a] = callme.places;
    old.due = true;
    old.refresh = status;
    let reconnects = 0;
    await callme.maintain(() => reconnects++);
    assert.equal(old.closed, true);
    assert.equal(old.registers, 2, "one refresh, not one per tick");
    assert.equal(cloud.logins, 2, "the cloud is asked again");
    assert.equal(sips.length, 2);
    assert.ok(callme.sip === (sips[1] as unknown as SipClient));
    assert.equal(sips[1].password, "pw2", "registered with what the cloud says now");
    assert.equal(sips[1].registers, 1);
    assert.ok(callme.places[0] === a, "the places are refreshed in place");
    assert.equal(reconnects, 1);
  });

test("maintain: with no connection yet (the start) a pass connects, and one that fails leaves the next to try", async () => {
  const { callme, cloud, sips } = session([[device("a", "pw1")]]);
  cloud.failLogin = true;
  await assert.rejects(callme.maintain(), /login HTTP 503/);
  assert.equal(sips.length, 0, "no SIP client before there is an account to register");
  assert.equal(callme.places.length, 0);

  cloud.failLogin = false;
  await callme.maintain();
  assert.equal(cloud.logins, 1);
  assert.equal(sips.length, 1);
  assert.equal(callme.sip.alive(), true);
  assert.deepEqual(callme.places.map((p) => p.id), ["a-1"]);

  await callme.maintain(); // and from then on it is an ordinary pass
  assert.equal(cloud.logins, 1);
  assert.equal(sips[0].keepalives, 1);
});

test("a connection whose registration failed is not kept: the next pass builds the session anew", async () => {
  // Kept alive, it would pass for a built session: the next pass would only refresh its
  // registration, and the rest of connect() (the phase-B hooks, the introduction) would never run.
  const failures: [string, (s: FakeSip) => void, RegExp][] = [
    ["refused", (s) => (s.first = 403), /SIP registration failed \(403\)/],
    ["not answered", (s) => (s.first = 0), /SIP registration failed \(no answer\)/],
    ["no connection", (s) => (s.connectError = new Error("connect ECONNREFUSED")), /ECONNREFUSED/],
  ];
  for (const [what, fail, error] of failures) {
    const { callme, cloud, sips } = session([[device("a", "pw1")]], (s, nth) => {
      if (nth === 1) fail(s);
    });
    await assert.rejects(callme.maintain(), error, what);
    assert.equal(sips[0].closed, true, what);

    await callme.maintain();
    assert.equal(cloud.logins, 2, `${what}: from the cloud login on`);
    assert.equal(sips.length, 2, what);
    assert.equal(sips[1].password, "pw2", what);
    assert.equal(callme.sip.alive(), true, what);
  }
});

test("maintain: a dead connection is rebuilt, and a rebuild that fails is tried again at the next pass", async () => {
  const { callme, cloud, sips } = session([[device("a", "pw1")]]);
  await callme.connect();
  sips[0].closed = true; // the far end closed it
  cloud.failLogin = true;
  let reconnects = 0;
  await assert.rejects(callme.maintain(() => reconnects++), /login HTTP 503/);
  assert.equal(reconnects, 1, "the places may have been re-read: the holder is told either way");
  assert.equal(sips.length, 1);

  cloud.failLogin = false;
  await callme.maintain(() => reconnects++);
  assert.equal(reconnects, 2);
  assert.equal(sips.length, 2);
  assert.equal(callme.sip.alive(), true);
  assert.equal(sips[1].keepalives, 0, "connecting is this pass's work");
});

/** What the add-on writes to its log during the test, a line per entry. */
function logLines(t: TestContext): string[] {
  const lines: string[] = [];
  for (const out of ["log", "warn", "error"] as const)
    t.mock.method(console, out, (line: string) => void lines.push(line));
  return lines;
}

test("the doorbell: each listed place's channel account gets a listener, made the way the session's own client is, and kept by its own passes", async () => {
  const { callme, sips } = session([[device("a", "pw1"), device("b", "pw1")]]);
  await callme.connect();
  assert.deepEqual(sips.map((s) => s.username), ["inst"]);
  const rings: string[] = [];
  await callme.startDoorbell((r) => void rings.push(`${r.placeId} ${r.caller}`));
  assert.deepEqual(sips.slice(1).map((s) => [s.username, s.password, s.registers]), [["in-a", "pw1", 1], ["in-b", "pw1", 1]]);
  // A ring on a place's account is that place's.
  (sips[2].onInvite as (i: { headers: Record<string, string>; callId: string }) => void)({
    headers: { from: "<sip:panel@sip.urmet.com>" },
    callId: "c1",
  });
  assert.deepEqual(rings, ["b-1 sip:panel@sip.urmet.com"]);
  // Their maintenance is their own: the session's pass does not touch them, the doorbell's does.
  await callme.maintainDoorbell();
  assert.deepEqual(sips.slice(1).map((s) => s.keepalives), [1, 1]);
  callme.close();
  assert.deepEqual(sips.map((s) => s.closed), [true, true, true]);
});

test("connecting names the SIP account in the log, and neither the login address nor any of a password", async (t) => {
  const lines = logLines(t);
  const { callme } = session([[device("a", "channel-password")]]);
  await callme.connect();
  // Nothing keeps the address out here (index.ts tells the logger to, at the start): these lines
  // are written without it in the first place.
  const all = lines.join("\n");
  assert.ok(lines.some((l) => l.endsWith("connecting: cloud login")));
  assert.ok(lines.some((l) => l.endsWith("SIP account = inst realm sip.urmet.com")));
  assert.doesNotMatch(all, /user@example\.com/, "the login address");
  assert.doesNotMatch(all, /secret|pw1|channel-password|\bpw\b/, "the login's, the SIP account's or a place's password, or a part of one");
});

test("what the cloud says of a place's power supply is read at every connect: a place that only receives calls, and when that is over", async (t) => {
  const lines = logLines(t);
  const flagged = (flags: number | string | undefined): PlaceData => ({ ...device("a", "pw1"), flags });
  const { callme } = session([
    [flagged(1), device("b", "pw1")],
    [flagged(1), device("b", "pw1")],
    [flagged(0), device("b", "pw1")],
    [flagged("3"), device("b", "pw1")], // as text, and with the cloud's other flags beside it
    [flagged(6), device("b", "pw1")], // only the other flags (how the place may be joined)
    [flagged(undefined), device("b", "pw1")],
  ]);
  const said = (what: RegExp) => lines.filter((l) => what.test(l)).length;
  await callme.connect();
  const [a, b] = callme.places;
  assert.deepEqual([a.receivesOnly, b.receivesOnly], [true, false]);
  assert.equal(said(/place a-1 \(a\): the cloud lists it as one that only receives calls/), 1);
  assert.equal(said(/place b-1/), 0, "nothing is said of a place that can be called");

  await callme.connect(); // unchanged: said again, it explains what the entities show
  assert.equal(a.receivesOnly, true);
  assert.equal(said(/place a-1 \(a\): the cloud lists it as one that only receives calls/), 2);

  await callme.connect(); // over: the same place object is told, and the log says so once
  assert.ok(callme.places[0] === a);
  assert.equal(a.receivesOnly, false);
  assert.equal(said(/place a-1 \(a\): the cloud no longer lists it as one that only receives calls/), 1);

  await callme.connect();
  assert.equal(a.receivesOnly, true);
  await callme.connect();
  assert.equal(a.receivesOnly, false);
  await callme.connect();
  assert.equal(a.receivesOnly, false);
  assert.equal(said(/the cloud no longer lists it/), 2);
});

test("an activation, or its list, is asked of the place named, never of the first one by default", async () => {
  const { callme } = session([[device("a", "pw1")]]);
  await callme.connect();
  await assert.rejects(async () => callme.activate(1, "gone-1"), /^Error: unknown place gone-1$/);
  await assert.rejects(async () => callme.listActivations("gone-1"), /^Error: unknown place gone-1$/);
});

test("a reply that came to the camera account is handed to the instance account's client, which has its request", async () => {
  const { callme, sip } = session([[device("a", "pw1")]]);
  callme.replyArrived('{"id":1}'); // before the session is up: nobody to take it, and no error
  await callme.connect();
  callme.replyArrived('{"id":7,"type":"call_device_resp","result":0}');
  assert.deepEqual(sip().replies, ['{"id":7,"type":"call_device_resp","result":0}']);
});
