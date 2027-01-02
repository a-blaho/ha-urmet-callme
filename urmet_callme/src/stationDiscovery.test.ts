import assert from "node:assert/strict";
import { test } from "node:test";
import type { DoorbellRing, DoorbellRingEnd } from "./doorbell.js";
import { fitForLog, setLevel } from "./logger.js";
import type { SipBinding } from "./sipClient.js";
import type { StationStore } from "./station.js";
import { macUserOfInstance, StationDiscovery, type StationSip } from "./stationDiscovery.js";
import { stationHelperUuid } from "./util.js";

// The place the cloud does not list (the 1083/58A family), on a stand-in for the instance account's
// SIP client: how its station is learned (a device introduces itself, the registrar's census, a
// ring), kept, and told to whoever needs it.

const REALM = "sip.urmet.com";
const US = "inst";
const RESPONSE_URI = `sip:${US}@${REALM}`;
const STATION = "00_1E_E0_03_38_F8";
const device = (mac = "001ee00338f8", push = false): SipBinding => ({
  contact: "<sip:x@192.0.2.1>",
  instanceId: `urn:uuid:6f0b2b1c-0000-1000-8000-${mac}`,
  push,
});

/** A stand-in for the instance account's client. `answer`: what a device answers an introduction
 *  with, at once; none answers when it is not set. */
class FakeSip implements StationSip {
  onIntroduction?: StationSip["onIntroduction"];
  onInvite?: StationSip["onInvite"];
  onCallEnd?: StationSip["onCallEnd"];
  onBindings?: StationSip["onBindings"];
  sent: { to: string; body: Record<string, unknown>; waitReply: boolean }[] = [];
  census: SipBinding[] = [];
  answer?: { mac: string; name: string };
  sendError?: Error;
  async sendCallme(to: string, body: Record<string, unknown>, waitReply = true) {
    this.sent.push({ to, body, waitReply });
    if (this.sendError) throw this.sendError;
    if (this.answer) this.onIntroduction?.(this.answer);
    return { status: 202, reply: null };
  }
  bindings() {
    return this.census;
  }
  ring(from: string, subject?: object) {
    this.onInvite?.({ headers: { from, ...(subject ? { subject: JSON.stringify(subject) } : {}) }, callId: "call-1" });
  }
}

/** A discovery with a store in memory (`kept`), a short wait for introductions, and a record of
 *  what it told its owner. */
function discovery(kept: Record<string, string> = {}, password = "pw1") {
  const account = { username: US, password, realm: REALM };
  const store: StationStore = { load: (id) => kept[id], save: (id, station) => void (kept[id] = station) };
  const d = new StationDiscovery(() => account, store, 20);
  const learned: string[] = [];
  d.onStationLearned = (p) => void learned.push(p.outgoingUser);
  return { d, account, kept, learned };
}

test("the device's account name is the MAC at the end of its instance id", () => {
  assert.equal(macUserOfInstance("urn:uuid:6f0b2b1c-0000-1000-8000-001ee00338f8"), STATION);
  assert.equal(macUserOfInstance("<urn:uuid:6F0B2B1C-0000-1000-8000-001EE00338F8>".replace(/[<>]/g, "")), STATION);
  assert.equal(macUserOfInstance(""), "");
  assert.equal(macUserOfInstance("urn:uuid:not-an-instance"), "");
});

test("the place is built from the instance account: a 2Voice place, its station unknown until something teaches it", () => {
  const { d } = discovery();
  const p = d.synthesize(REALM);
  assert.equal(p.synthesized, true);
  assert.equal(p.family, "twovoice");
  assert.deepEqual([p.incomingUser, p.incomingPw, p.outgoingUser], [US, "pw1", ""]);
  assert.equal(d.place, p);
});

test("a station learned by an earlier run is there from the start; a reconnect keeps the place and takes the new password", () => {
  const { d, account, kept } = discovery({});
  const id = d.synthesize(REALM).id;
  const again = discovery({ [id]: STATION });
  const p = again.d.synthesize(REALM);
  assert.equal(p.outgoingUser, STATION);
  assert.deepEqual(again.learned, [], "restored is not learned: the helper is started with it");
  again.account.password = "pw2";
  assert.equal(again.d.synthesize(REALM), p);
  assert.equal(p.incomingPw, "pw2");
  assert.equal(p.outgoingUser, STATION);
  assert.deepEqual([account.password, kept], ["pw1", {}]);
});

test("introduce(): the request goes to the account's own address, and the device that answers names the station and the place", async () => {
  const { d, kept, learned } = discovery();
  const p = d.synthesize(REALM);
  const sip = new FakeSip();
  d.attach(sip);
  sip.answer = { mac: "00:1E:E0:03:38:F8", name: "Villa" };
  await d.introduce(sip, RESPONSE_URI);
  assert.equal(sip.sent.length, 1);
  assert.equal(sip.sent[0].to, RESPONSE_URI, "the registrar forks it to the account's devices");
  assert.equal(sip.sent[0].body.type, "introduction_req");
  assert.equal(sip.sent[0].body.response_uri, RESPONSE_URI);
  assert.equal(sip.sent[0].waitReply, false, "the answer comes as a message of its own");
  assert.equal(p.outgoingUser, STATION, "the MAC, written the way the account is");
  assert.equal(p.name, "Villa");
  assert.deepEqual(kept, { [p.id]: STATION });
  assert.deepEqual(learned, [STATION]);
});

test("introduce(): no device answers in time, so the registrar's census is read: a binding that is no phone names the station", async () => {
  const { d, kept, learned } = discovery();
  const p = d.synthesize(REALM);
  const sip = new FakeSip();
  d.attach(sip);
  // The household's phones (push), a binding without an instance id, and the device.
  sip.census = [device("aabbccddeeff", true), { contact: "<sip:y@192.0.2.2>", instanceId: "", push: false }, device()];
  await d.introduce(sip, RESPONSE_URI);
  assert.equal(p.outgoingUser, STATION);
  assert.deepEqual(kept, { [p.id]: STATION });
  assert.deepEqual(learned, [STATION]);
});

test("a first run names no station the census finds in the log: kept out as a REGISTER's reply is read, before any line", async (t) => {
  const logged = [t.mock.method(console, "log", () => {}), t.mock.method(console, "warn", () => {})];
  setLevel("debug");
  t.after(() => setLevel("info"));
  const { d } = discovery();
  const p = d.synthesize(REALM);
  const sip = new FakeSip();
  d.attach(sip);
  assert.ok(sip.onBindings, "attach() takes the bindings of every REGISTER's reply");
  // A phone, and two devices. The client hands the bindings over once it has read the reply, and
  // writes the reply to the log after that.
  sip.census = [device("aabbccddee01", true), device("001ee0778899"), device("001ee077889a")];
  sip.onBindings!(sip.census);
  assert.doesNotMatch(
    fitForLog('Contact: <sip:x@192.0.2.1>;+sip.instance="<urn:uuid:6f0b2b1c-0000-1000-8000-001ee0778899>"\r\nmac: 00:1e:e0:77:88:9a'),
    /001ee077889[89a]|77:88:9a/i,
  );
  await d.introduce(sip, RESPONSE_URI); // no device answers: the census, its lines and a warning for two
  assert.equal(p.outgoingUser, "00_1E_E0_77_88_99");
  const written = logged.flatMap((m) => m.mock.calls.map((c) => String(c.arguments[0]))).join("\n");
  assert.match(written, /REGISTER census: 3 other binding/);
  assert.match(written, /multiple device bindings/);
  assert.doesNotMatch(written, /77[_:]?88[_:]?9[9a]/i);
});

test("a station that rings while none is known is kept out of the log before the ring's line names it", (t) => {
  const logged = t.mock.method(console, "log", () => {});
  const { d } = discovery();
  const p = d.synthesize(REALM);
  const sip = new FakeSip();
  d.listenRing(sip, () => undefined);
  sip.ring(`<sip:00_1E_E0_55_66_77@${REALM}>;tag=1`);
  assert.equal(p.outgoingUser, "00_1E_E0_55_66_77");
  const written = logged.mock.calls.map((c) => String(c.arguments[0])).join("\n");
  assert.match(written, /DOORBELL RING on the instance account/);
  assert.doesNotMatch(written, /55[_:]?66[_:]?77/i);
});

test("a station's name of any length is taken and kept out of the log, from an introduction and from an earlier run", (t) => {
  // Anyone can send the account a MESSAGE, as long as MAX_BODY. A name of some 60000 characters made
  // the log's pattern of names one that V8 refuses: the throw came out of the SIP handler and ended
  // the add-on, and, the station being kept, it came again at every start.
  const logged = t.mock.method(console, "log", () => {});
  const mac = Array.from({ length: 20000 }, (_, i) => (i % 256).toString(16).padStart(2, "0")).join(":");
  const { d } = discovery();
  const p = d.synthesize(REALM);
  const sip = new FakeSip();
  d.attach(sip);
  sip.onIntroduction?.({ mac, name: "" });
  assert.equal(p.outgoingUser, mac.replace(/:/g, "_"));
  const earlier = `ff${p.outgoingUser.slice(2)}`; // another such name, kept by an earlier run
  assert.equal(discovery({ [p.id]: earlier }).d.synthesize(REALM).outgoingUser, earlier);
  const written = logged.mock.calls.map((c) => String(c.arguments[0]));
  const introduced = written.find((l) => l.includes("introduction_resp")) ?? "";
  assert.match(introduced, /introduction_resp: mac=<OUT account[ \d]*> name=\(none\)/);
  const restored = written.find((l) => l.includes("restored learned station")) ?? "";
  assert.match(restored, /restored learned station <OUT account[ \d]*> for place/);
  assert.ok(written.every((l) => l.length < 1000), "a line holds the station's name");
});

test("introduce(): a request that cannot be sent, and a census without a device: no station yet, and nothing thrown", async () => {
  const { d, kept, learned } = discovery();
  const p = d.synthesize(REALM);
  const sip = new FakeSip();
  d.attach(sip);
  sip.sendError = new Error("not connected");
  sip.census = [device("aabbccddeeff", true)];
  await d.introduce(sip, RESPONSE_URI);
  assert.equal(p.outgoingUser, "");
  assert.deepEqual([kept, learned], [{}, []]);
});

test("introduce(): of several devices in the census the first is used; one already known is not asked of the census", async () => {
  const several = discovery();
  const p = several.d.synthesize(REALM);
  const sip = new FakeSip();
  several.d.attach(sip);
  sip.census = [device("001ee0aabbcc"), device()];
  await several.d.introduce(sip, RESPONSE_URI);
  assert.equal(p.outgoingUser, "00_1E_E0_AA_BB_CC");

  const known = discovery();
  const q = known.d.synthesize(REALM);
  q.outgoingUser = STATION;
  const sip2 = new FakeSip();
  known.d.attach(sip2);
  sip2.census = [device("001ee0aabbcc")];
  await known.d.introduce(sip2, RESPONSE_URI);
  assert.equal(q.outgoingUser, STATION, "what is known is not overwritten by a guess");
  assert.deepEqual(known.learned, []);
});

test("a device that answers late still teaches the station, and a name alone renames the place", async () => {
  const { d, learned } = discovery();
  const p = d.synthesize(REALM);
  const sip = new FakeSip();
  d.attach(sip);
  await d.introduce(sip, RESPONSE_URI); // nobody answered, nothing in the census
  assert.equal(p.outgoingUser, "");
  sip.onIntroduction?.({ mac: "", name: "Villa" });
  assert.deepEqual([p.name, p.outgoingUser], ["Villa", ""]);
  sip.onIntroduction?.({ mac: "00:1E:E0:03:38:F8", name: "Villa" });
  assert.equal(p.outgoingUser, STATION);
  assert.deepEqual(learned, [STATION]);
});

test("the census knows the add-on's own station helper: its binding is no device", async () => {
  const { d, learned } = discovery();
  const p = d.synthesize(REALM);
  const sip = new FakeSip();
  d.attach(sip);
  // The helper of a run before, still registered: no push, and an instance id whose end reads like a MAC.
  sip.census = [{ contact: "<sip:z@192.0.2.3>", instanceId: stationHelperUuid(US, p.id), push: false }];
  await d.introduce(sip, RESPONSE_URI);
  assert.equal(p.outgoingUser, "");
  sip.census.push(device());
  await d.introduce(sip, RESPONSE_URI);
  assert.equal(p.outgoingUser, STATION);
  assert.deepEqual(learned, [STATION]);
});

test("a ring on the instance account: the doorbell fires for the place, and the caller is its station", () => {
  const { d, kept, learned } = discovery();
  const p = d.synthesize(REALM);
  const sip = new FakeSip();
  const rings: DoorbellRing[] = [];
  d.listenRing(sip, (r) => void rings.push(r));
  sip.ring(`"Gate" <sip:${STATION}@${REALM}>;tag=1`, { from: { type: "callingstation_caller", id: "mcp" } });
  assert.deepEqual(rings, [
    {
      placeId: p.id,
      from: `"Gate" <sip:${STATION}@${REALM}>;tag=1`,
      caller: `Gate (sip:${STATION}@${REALM})`,
      callerId: "mcp",
      callerType: "callingstation_caller",
      callId: "call-1",
    },
  ]);
  assert.equal(p.outgoingUser, STATION);
  assert.deepEqual(kept, { [p.id]: STATION });
  assert.deepEqual(learned, [STATION]);
  // The same station again is nothing new; a call from the account itself (another phone of the
  // household) is no station.
  sip.ring(`<sip:${STATION}@${REALM}>`);
  sip.ring(`<sip:${US}@${REALM}>`);
  assert.equal(rings.length, 3);
  assert.equal(p.outgoingUser, STATION);
  assert.deepEqual(learned, [STATION]);
});

test("a ring never replaces the station known, and only a caller whose account is a MAC names one; without listenRing() a ring is nobody's", () => {
  const { d, kept, learned } = discovery();
  const p = d.synthesize(REALM);
  const quiet = new FakeSip();
  d.attach(quiet);
  assert.equal(quiet.onInvite, undefined, "the doorbell option is off: rings are left to the client");
  const sip = new FakeSip();
  const rings: string[] = [];
  d.listenRing(sip, (r) => void rings.push(r.caller));
  sip.ring(`<sip:cfwunique_someone_123@${REALM}>`);
  assert.equal(p.outgoingUser, "", "anyone can call the account");
  sip.ring(`<sip:${STATION}@${REALM}>`);
  sip.ring(`<sip:00_1E_E0_AA_BB_CC@${REALM}>`);
  assert.equal(p.outgoingUser, STATION);
  assert.deepEqual(kept, { [p.id]: STATION });
  assert.deepEqual(learned, [STATION]);
  assert.equal(rings.length, 3, "each of them still rang the doorbell");
});

test("after a reconnect the new client is tapped like the old one: introductions and rings both", () => {
  const { d, learned } = discovery();
  const p = d.synthesize(REALM);
  const rings: string[] = [];
  d.listenRing(new FakeSip(), (r) => void rings.push(r.placeId));
  const fresh = new FakeSip(); // the session rebuilt its client
  d.attach(fresh);
  fresh.ring(`<sip:${STATION}@${REALM}>`);
  assert.deepEqual(rings, [p.id]);
  assert.deepEqual(learned, [STATION]);
});

test("a ring's end on the instance account is told for the place, on a client tapped after a reconnect too", () => {
  const { d } = discovery();
  const p = d.synthesize(REALM);
  const ends: DoorbellRingEnd[] = [];
  const sip = new FakeSip();
  d.listenRing(sip, () => {}, (e) => void ends.push(e));
  sip.onCallEnd!({ callId: "call-1", how: "canceled" });
  const fresh = new FakeSip(); // the session rebuilt its client
  d.attach(fresh);
  fresh.onCallEnd!({ callId: "call-2", how: "connection closed" });
  assert.deepEqual(ends, [
    { placeId: p.id, callId: "call-1", how: "canceled" },
    { placeId: p.id, callId: "call-2", how: "connection closed" },
  ]);
  // Without a handler for the ends (the doorbell option is off, or an owner that wants rings only)
  // the client's own is left alone.
  const quiet = new FakeSip();
  const { d: d2 } = discovery();
  d2.synthesize(REALM);
  d2.listenRing(quiet, () => {});
  assert.equal(quiet.onCallEnd, undefined);
  // A handler that throws does not break the tap.
  const { d: d3 } = discovery();
  d3.synthesize(REALM);
  const loud = new FakeSip();
  d3.listenRing(loud, () => {}, () => {
    throw new Error("the broker is away");
  });
  assert.doesNotThrow(() => loud.onCallEnd!({ callId: "call-3", how: "ended" }));
});

test("a ring handler or a station handler that throws does not break the tap", () => {
  const { d } = discovery();
  const p = d.synthesize(REALM);
  d.onStationLearned = () => {
    throw new Error("the helper could not be started");
  };
  const sip = new FakeSip();
  let rings = 0;
  d.listenRing(sip, () => {
    rings++;
    throw new Error("the broker is away");
  });
  sip.ring(`<sip:${STATION}@${REALM}>`);
  sip.ring(`<sip:${STATION}@${REALM}>`);
  assert.equal(rings, 2);
  assert.equal(p.outgoingUser, STATION);
});

test("before the place exists there is nothing to attach to or to introduce", async () => {
  const { d } = discovery();
  const sip = new FakeSip();
  d.attach(sip);
  d.listenRing(sip, () => {});
  await d.introduce(sip, RESPONSE_URI);
  assert.deepEqual([sip.onIntroduction, sip.onInvite, sip.sent.length], [undefined, undefined, 0]);
});
