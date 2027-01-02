import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Socket } from "node:net";
import mqtt, { type MqttClient } from "mqtt";
import type { Announcer, TalkTarget } from "./announce.js";
import type { CallMe } from "./callme.js";
import type { Activation, Door } from "./ipercom.js";
import { optionsBroker } from "./config.js";
import { activationName, EntityOptions, FailureLog, MqttBridge, MqttLike, RING_MAX_MS } from "./mqtt.js";
import type { Broker } from "./supervisor.js";
import type { TwoVoiceStation } from "./twoVoiceStation.js";

/** The broker a fake client stands for. */
const FAKE: Broker = { protocol: "mqtt", hostname: "fake" };

/** An in-memory broker-less client: records publishes/subscriptions, lets the test inject messages. */
class FakeMqtt implements MqttLike {
  published: { topic: string; payload: string; retain?: boolean }[] = [];
  subscribed: string[] = [];
  private listeners = new Map<string, ((...a: any[]) => void)[]>();
  publish(topic: string, payload: string, opts?: { retain?: boolean }) {
    this.published.push({ topic, payload, retain: opts?.retain });
  }
  async publishAsync(topic: string, payload: string, opts?: { retain?: boolean }) {
    this.publish(topic, payload, opts);
  }
  subscribe(topic: string) {
    this.subscribed.push(topic);
  }
  on(event: string, cb: (...a: any[]) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), cb]);
  }
  once(event: string, cb: () => void) {
    // The bridge awaits the first 'connect': deliver it on the next tick like a real client would.
    setImmediate(cb);
  }
  async endAsync() {}
  /** The connection to the broker is there again, as after a network blip or a broker restart. */
  connect() {
    for (const cb of this.listeners.get("connect") ?? []) cb();
  }
  /** What the broker holds for a topic: the last retained message there. */
  held(topic: string): string | undefined {
    return this.published.filter((x) => x.topic === topic && x.retain).at(-1)?.payload;
  }
  /** Inject an inbound message as the broker would; `retain` marks one it had kept, which is how it
   *  answers a new subscription. */
  message(topic: string, payload: string, retain = false) {
    for (const cb of this.listeners.get("message") ?? []) cb(topic, Buffer.from(payload), { retain });
  }
  config(component: string, uid: string): Record<string, unknown> | undefined {
    const p = this.published.find((x) => x.topic === `homeassistant/${component}/${uid}/config`);
    return p && p.payload ? (JSON.parse(p.payload) as Record<string, unknown>) : undefined;
  }
}

const doors: Door[] = [
  { placeId: "dev-1", doorId: 7, name: "Main entrance", hasDoor: true, hasGate: true, topology: "1.2#" },
  { placeId: "dev-1", doorId: 8, name: "Side", hasDoor: true, hasGate: false, topology: "1.3#" },
];

function bridge(fake: FakeMqtt, tv?: object, entities?: EntityOptions, places: object[] = [{ id: "dev-1", name: "Home" }]) {
  const opened: unknown[][] = [];
  const callme = {
    places,
    open: async (...args: unknown[]) => void opened.push(args),
  } as unknown as CallMe;
  const b = new MqttBridge(FAKE, { connect: () => fake, entities }, callme, tv as TwoVoiceStation);
  return { b, opened };
}

const ALL_ON: EntityOptions = { doorbell: true, video: true, twoWayAudio: true };

test("a broker that refuses the connection is asked again, and the start goes on once it accepts", { timeout: 10000 }, async (t) => {
  // MQTT.js itself, against a stand-in broker: it gives up for good after a refused CONNACK unless
  // told otherwise, and every entity would stay unavailable until the add-on restarts. Every handle of
  // the test is unref'd, so that a start that never goes on fails at the timeout instead of hanging.
  let connections = 0;
  const held: Socket[] = [];
  const server = createServer((sock) => {
    connections++;
    held.push(sock.unref());
    // CONNACK, MQTT 3.1.1: return code 5 (not authorized) the first time, 0 (accepted) after
    sock.once("data", () => sock.write(Buffer.from([0x20, 0x02, 0x00, connections === 1 ? 0x05 : 0x00])));
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  let client: MqttClient | undefined;
  t.after(() => {
    client?.end(true);
    for (const s of held) s.destroy();
    server.close();
  });
  const callme = { places: [] } as unknown as CallMe;
  const b = new MqttBridge(
    { protocol: "mqtt", hostname: "127.0.0.1", port: (server.address() as AddressInfo).port },
    { connect: (opts) => (client = mqtt.connect(opts)) as unknown as MqttLike },
    callme,
  );
  await b.start([], [], []);
  assert.equal(connections, 2, "refused once, asked again");
});

test("a broker that closes the connection before it accepts it is named in the log, once for a run of it", { timeout: 10000 }, async (t) => {
  // MQTT.js reports nothing but the close then (no error), and tried again every second without a
  // line: a TLS port spoken to without TLS, or a broker that drops a client it will not take.
  const lines: string[] = [];
  for (const out of ["log", "error"] as const) t.mock.method(console, out, (line: string) => void lines.push(line.replace(/^\S+ /, "")));
  let connections = 0;
  const held: Socket[] = [];
  const server = createServer((sock) => {
    connections++;
    held.push(sock.unref());
    // the first three: their CONNECT read, and the connection closed; then a CONNACK that accepts
    sock.once("data", () => (connections <= 3 ? sock.end() : sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00]))));
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  let client: MqttClient | undefined;
  t.after(() => {
    client?.end(true);
    for (const s of held) s.destroy();
    server.close();
  });
  const b = new MqttBridge(
    { protocol: "mqtt", hostname: "127.0.0.1", port: (server.address() as AddressInfo).port },
    { connect: (opts) => (client = mqtt.connect({ ...opts, reconnectPeriod: 50 })) as unknown as MqttLike },
    { places: [] } as unknown as CallMe,
  );
  await b.start([], [], []);
  assert.equal(connections, 4);
  const why = "the broker closed the connection before accepting it";
  assert.deepEqual(lines.filter((l) => l.includes("MQTT")), [
    `ERROR [mqtt] MQTT error: ${why}`,
    `ERROR [mqtt] MQTT error: ${why} (2 more times)`,
    "INFO  [mqtt] MQTT: connected to the broker",
  ]);
  // a connection that was accepted and then closes is no such failure
  lines.length = 0;
  for (const s of held) s.destroy();
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(!lines.some((l) => l.includes(why)), lines.join("\n"));
});

test("a WebSocket broker's address that passed the check starts the client: MQTT.js parses none of ours", async (t) => {
  // Handed the address, MQTT.js read it with Node's old parser and threw at the start, which ended
  // the add-on at every start: `ws://loc%61lhost:9001/mqtt` (which is localhost) came out
  // `ws://loc:80%61lhost:9001/mqtt`.
  for (const out of ["log", "error"] as const) t.mock.method(console, out, () => {});
  const broker = optionsBroker({ mqttUrl: "ws://loc%61lhost:1/mqtt" })!;
  let client: MqttClient | undefined;
  t.after(() => client?.end(true));
  const b = new MqttBridge(
    broker,
    { connect: (opts) => (client = mqtt.connect({ ...opts, reconnectPeriod: 0 })) as unknown as MqttLike },
    { places: [] } as unknown as CallMe,
  );
  const outcome = await Promise.race([
    b.start([], [], []).then(
      () => "connected",
      (e: Error) => `threw: ${e.message}`,
    ),
    new Promise((r) => setTimeout(() => r("trying"), 300)),
  ]);
  assert.equal(outcome, "trying", "nothing listens there: it tries, and the start waits for it");
  assert.equal(client!.options.hostname, "localhost");
  assert.equal(client!.options.path, "/mqtt");
});
test("a run of the same broker failure is one line, with how often it came when it ends and every ten minutes", (t) => {
  const lines: string[] = [];
  for (const out of ["log", "error"] as const) t.mock.method(console, out, (line: string) => void lines.push(line.replace(/^\S+ /, "")));
  let now = 0;
  const f = new FailureLog(() => now);
  const refused = "Connection refused: Not authorized";
  for (let i = 0; i < 5; i++, now += 1000) f.seen(refused); // MQTT.js asks again every second
  assert.deepEqual(lines, [`ERROR [mqtt] MQTT error: ${refused}`]);
  now += FailureLog.REMIND_MS;
  f.seen(refused);
  assert.deepEqual(lines.slice(1), [`ERROR [mqtt] MQTT error: ${refused} (5 more times; still trying)`]);
  f.seen(refused);
  f.seen("connect ECONNREFUSED 172.30.32.1:1883"); // another failure ends the run, and says how long it was
  f.over(); // connected
  assert.deepEqual(lines.slice(2), [
    `ERROR [mqtt] MQTT error: ${refused} (1 more time)`,
    "ERROR [mqtt] MQTT error: connect ECONNREFUSED 172.30.32.1:1883",
    "INFO  [mqtt] MQTT: connected to the broker",
  ]);
  // After a connection the same failure is a new one, and a connection with none before says nothing.
  f.seen(refused);
  f.over();
  f.over();
  assert.deepEqual(lines.slice(5), [`ERROR [mqtt] MQTT error: ${refused}`, "INFO  [mqtt] MQTT: connected to the broker"]);
});

/** Where the place dev-1 is said to be reachable or not. */
const PLACE_1 = "urmet/callme/place/dev_1/availability";
/** The discovery topic of an entity. */
const cfgOf = (component: string, uid: string) => `homeassistant/${component}/${uid}/config`;
/** The broker subscriptions that ask what it holds (the command topics have no wildcard). */
const asked = (fake: FakeMqtt) => fake.subscribed.filter((t) => t.includes("+")).sort();

test("publishes one button per relay and one doorbell per entrance, with stable ids", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start(doors);
  const door = fake.config("button", "urmet_dev_1_7_door")!;
  assert.equal(door.name, "Main entrance door");
  assert.equal(door.command_topic, "urmet/callme/urmet_dev_1_7_door/set");
  assert.equal(door.payload_press, "OPEN");
  // A button starts something at its place: available while the add-on runs AND the place can be reached.
  assert.deepEqual(door.availability, [{ topic: "urmet/callme/availability" }, { topic: PLACE_1 }]);
  assert.equal(door.availability_mode, "all");
  assert.equal(door.availability_topic, undefined, "Home Assistant takes one form or the other, not both");
  assert.equal(fake.held(PLACE_1), "online");
  assert.deepEqual(door.device, {
    identifiers: ["urmet_dev_1"],
    name: "Urmet Home", // the place's, not the door's: one device, one name
    manufacturer: "Urmet",
    model: "CallMe / Ipercom",
  });
  assert.ok(fake.config("button", "urmet_dev_1_7_gate"));
  assert.equal(fake.config("button", "urmet_dev_1_8_gate"), undefined); // no gate_name -> no gate
  const bell = fake.config("event", "urmet_dev_1_7_doorbell")!;
  assert.equal(bell.device_class, "doorbell");
  assert.deepEqual(bell.event_types, ["ring"]);
  assert.equal(bell.command_topic, undefined); // events are not commandable
  // ...and a doorbell only reports: the add-on's availability is all it has.
  assert.equal(bell.availability_topic, "urmet/callme/availability");
  assert.equal(bell.availability, undefined);
  assert.deepEqual(
    fake.subscribed.sort(),
    [
      "urmet/callme/urmet_dev_1_7_door/set",
      "urmet/callme/urmet_dev_1_7_gate/set",
      "urmet/callme/urmet_dev_1_8_door/set",
    ].sort(),
  );
  // retained discovery + stale 1.0.0-era lock/binary_sensor configs cleared
  assert.ok(fake.published.every((p) => !p.topic.endsWith("/config") || p.retain));
  assert.ok(fake.published.some((p) => p.topic === "homeassistant/lock/urmet_dev_1_7_door/config" && p.payload === ""));
});

test("entrances read after the start get the start's buttons and doorbells: a ring finds them, a press goes out, nothing is removed", async () => {
  const fake = new FakeMqtt();
  const { b, opened } = bridge(fake, undefined, ALL_ON, [
    { id: "dev-1", name: "Home" },
    { id: "dev-2", name: "Flat" },
  ]);
  await b.start(doors); // dev-1's: dev-2 did not answer at the start
  const rings = () => fake.published.filter((p) => p.topic.endsWith("/event") && p.payload).map((p) => p.topic);
  const ring = { placeId: "dev-2", from: "<sip:2.1_@sip.urmet.com>", caller: "Panel" };
  b.ringDoorbell(ring);
  assert.deepEqual(rings(), [], "no doorbell there yet");

  const before = fake.published.length;
  b.publishEntrances([{ placeId: "dev-2", doorId: 5, name: "Flat entrance", hasDoor: true, hasGate: false, topology: "2.1#" }]);
  const now = fake.published.slice(before);
  const door = fake.config("button", "urmet_dev_2_5_door")!;
  assert.equal(door.name, "Flat entrance door");
  assert.deepEqual(door.availability, [{ topic: "urmet/callme/availability" }, { topic: "urmet/callme/place/dev_2/availability" }]);
  assert.equal(fake.held("urmet/callme/place/dev_2/availability"), "online");
  assert.ok(fake.config("event", "urmet_dev_2_5_doorbell"));
  assert.deepEqual(
    now.filter((p) => p.topic.endsWith("/config") && !p.payload).map((p) => p.topic),
    [
      "homeassistant/lock/urmet_dev_2_5_door/config",
      "homeassistant/lock/urmet_dev_2_5_gate/config",
      "homeassistant/binary_sensor/urmet_dev_2_5_doorbell/config",
    ],
    "what older builds published for these entrances is cleared, and nothing else",
  );
  assert.ok(fake.held(cfgOf("button", "urmet_dev_1_7_door")), "the start's entities stay");

  b.ringDoorbell(ring);
  assert.deepEqual(rings(), ["urmet/callme/urmet_dev_2_5_doorbell/event"]);
  fake.message("urmet/callme/urmet_dev_2_5_door/set", "OPEN");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(opened, [[5, "door", "dev-2"]]);

  await b.stop(); // a shutdown, or a refused login, while a place was asked again
  const [published, subscribed] = [fake.published.length, fake.subscribed.length];
  b.publishEntrances([{ placeId: "dev-2", doorId: 6, name: "Cellar", hasDoor: true, hasGate: false, topology: "2.2#" }]);
  assert.deepEqual([fake.published.length, fake.subscribed.length], [published, subscribed]);
});

test("routes a press to the right relay and ignores unknown topics", async () => {
  const fake = new FakeMqtt();
  const { b, opened } = bridge(fake);
  await b.start(doors);
  fake.message("urmet/callme/urmet_dev_1_7_gate/set", "OPEN");
  fake.message("urmet/callme/nothing/set", "OPEN");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(opened, [[7, "gate", "dev-1"]]);
});

test("a 2Voice station's listed entrances get message-opened buttons on the place device, no extra doorbell", async () => {
  const fake = new FakeMqtt();
  const opened: unknown[][] = [];
  const callme = {
    places: [{ id: "p2", name: "Garden", family: "twovoice" }],
    open: async (...args: unknown[]) => void opened.push(args),
  } as unknown as CallMe;
  const b = new MqttBridge(FAKE, { connect: () => fake }, callme);
  await b.start(
    [{ placeId: "p2", doorId: 3, name: "Back gate", hasDoor: false, hasGate: true, topology: "0.1" }],
    [],
    [{ placeId: "p2", name: "Garden", station: "out-user" }],
  );
  const gate = fake.config("button", "urmet_p2_3_gate")!;
  assert.equal(gate.name, "Back gate gate");
  assert.deepEqual(gate.device, {
    identifiers: ["urmet_p2"],
    name: "Urmet Garden",
    manufacturer: "Urmet",
    model: "CallMe / 2Voice",
  });
  assert.equal(fake.config("button", "urmet_p2_3_door"), undefined, "no door_name, no door button");
  assert.equal(fake.config("event", "urmet_p2_3_doorbell"), undefined, "the station-keyed doorbell is the place's");
  assert.ok(fake.config("event", "urmet_p2_2voice_doorbell"));
  fake.message("urmet/callme/urmet_p2_3_gate/set", "OPEN");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(opened, [[3, "gate", "p2"]]);
});

test("2Voice places get door, gate, ready buttons and a doorbell keyed on the station", async () => {
  const fake = new FakeMqtt();
  const calls: string[] = [];
  const tv = {
    open: async (placeId: string, kind: string) => void calls.push(`open ${placeId} ${kind}`),
    prewarm: (placeId: string) => (calls.push(`warm ${placeId}`), true),
  };
  const { b } = bridge(fake, tv, undefined, [{ id: "p2", name: "Garden", family: "twovoice" }]);
  await b.start(
    [],
    [
      { placeId: "p2", name: "Garden", kind: "door" },
      { placeId: "p2", name: "Garden", kind: "gate" },
    ],
    [{ placeId: "p2", name: "Garden", station: "00_1E_E0_03_38_F8" }],
  );
  assert.equal(fake.config("button", "urmet_p2_2voice_door")!.name, "Garden door");
  assert.equal(fake.config("button", "urmet_p2_2voice_gate")!.name, "Garden gate");
  assert.equal(fake.config("button", "urmet_p2_2voice_prewarm")!.payload_press, "WARM");
  assert.equal((fake.config("button", "urmet_p2_2voice_door")!.device as any).model, "CallMe / 2Voice");
  assert.equal(fake.config("notify", "urmet_p2_2voice_announce"), undefined); // no announcer given
  fake.message("urmet/callme/urmet_p2_2voice_gate/set", "OPEN");
  fake.message("urmet/callme/urmet_p2_2voice_prewarm/set", "WARM");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["open p2 gate", "warm p2"]);
});

test("Ipercom cameras get an announce notify entity each, routed to that camera's target", async () => {
  const fake = new FakeMqtt();
  const said: string[] = [];
  const announcer = {
    announce: async (t: TalkTarget, msg: string) => (said.push(`${t.name}: ${msg}`), true),
  } as unknown as Announcer;
  const callme = { places: [{ id: "dev-1" }] } as unknown as CallMe;
  const b = new MqttBridge(FAKE, { connect: () => fake }, callme, undefined, announcer);
  await b.start(doors);
  const target = (name: string): TalkTarget => ({ name, fifo: "/tmp/x", start: () => true });
  b.publishIpercomAnnounce([
    { placeId: "dev-1", topologicalCode: "1.2#", name: "Main panel", target: target("[0]") },
    { placeId: "dev-1", topologicalCode: "1.3#", name: "Gate panel", target: target("[1]") },
  ]);
  const n = fake.config("notify", "urmet_dev_1_1_2__announce")!;
  assert.equal(n.name, "Main panel announce");
  assert.equal((n.device as any).model, "CallMe / Ipercom");
  assert.ok(fake.config("notify", "urmet_dev_1_1_3__announce"));
  fake.message("urmet/callme/urmet_dev_1_1_3__announce/set", "Be right down");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(said, ["[1]: Be right down"]);
});

test("two-way audio: each camera gets a microphone switch that shows the state its camera call gives it", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start(doors);
  // Camera "a" has a call on view, camera "b" has none: a switch takes "on" only during a call.
  const viewed = { a: true, b: false };
  const state = { a: false, b: false };
  const asked: [string, boolean][] = [];
  const mic = (k: "a" | "b", name: string) => ({
    uid: `urmet_dev_1_${k}_microphone`,
    name,
    placeId: "dev-1",
    isOn: () => state[k],
    set: (on: boolean) => {
      asked.push([k, on]);
      state[k] = on && viewed[k];
    },
  });
  b.publishMicrophones([mic("a", "Front"), mic("b", "Back")]);

  const cfg = fake.config("switch", "urmet_dev_1_a_microphone")!;
  assert.equal(cfg.name, "Front microphone");
  assert.equal(cfg.command_topic, "urmet/callme/urmet_dev_1_a_microphone/set");
  assert.equal(cfg.state_topic, "urmet/callme/urmet_dev_1_a_microphone/state");
  assert.equal(cfg.payload_on, "ON");
  assert.equal(cfg.payload_off, "OFF");
  assert.deepEqual((cfg.device as { identifiers: string[] }).identifiers, ["urmet_dev_1"], "joins the place's device");
  // Published off, retained, with the entity: nothing is remembered from before a restart.
  const states = () =>
    fake.published.filter((p) => p.topic.endsWith("_microphone/state")).map((p) => [p.topic.split("/")[2], p.payload, p.retain]);
  assert.deepEqual(states(), [
    ["urmet_dev_1_a_microphone", "OFF", true],
    ["urmet_dev_1_b_microphone", "OFF", true],
  ]);

  // A command is passed on, and what is reported back is the switch's own state: "on" takes for the
  // camera on view and not for the other, which Home Assistant then shows off again. Anything but
  // ON/OFF is ignored.
  fake.message("urmet/callme/urmet_dev_1_a_microphone/set", "on");
  fake.message("urmet/callme/urmet_dev_1_b_microphone/set", "ON");
  fake.message("urmet/callme/urmet_dev_1_b_microphone/set", "TOGGLE");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, [["a", true], ["b", true]]);
  assert.deepEqual(states().slice(2), [
    ["urmet_dev_1_a_microphone", "ON", true],
    ["urmet_dev_1_b_microphone", "OFF", true],
  ]);

  // The call ends and takes the switch along: no command, so the service has the states reported.
  state.a = false;
  b.reportMicrophones();
  assert.deepEqual(states().slice(4), [
    ["urmet_dev_1_a_microphone", "OFF", true],
    ["urmet_dev_1_b_microphone", "OFF", true],
  ]);
});

test("two-way audio off: the microphone switches an earlier run left with the broker are removed, and nothing else", async () => {
  // With the options on, the broker is not asked, and a config it kept is nobody's business.
  const on = new FakeMqtt();
  await bridge(on).b.start(doors);
  const kept = on.published.length;
  on.message(cfgOf("switch", "urmet_dev_1_a_microphone"), "{}", true);
  assert.equal(on.published.length, kept);
  assert.deepEqual(asked(on), []);

  const fake = new FakeMqtt();
  const { b } = bridge(fake, undefined, { ...ALL_ON, twoWayAudio: false });
  await b.start(doors);
  assert.deepEqual(asked(fake), ["homeassistant/switch/+/config"], "asks the broker what it holds: switches only");
  const before = fake.published.length;
  const removed = () => fake.published.slice(before).map((p) => [p.topic, p.payload, p.retain]);
  // What the broker holds: two switches of this account's place, one of another account, a
  // switch of something else altogether, and a config that was deleted already.
  fake.message(cfgOf("switch", "urmet_dev_1_a_microphone"), "{}", true);
  fake.message(cfgOf("switch", "urmet_dev_1_2voice_microphone"), "{}", true);
  fake.message(cfgOf("switch", "urmet_other_9_a_microphone"), "{}", true);
  fake.message(cfgOf("switch", "zigbee_plug"), "{}", true);
  fake.message(cfgOf("switch", "urmet_dev_1_b_microphone"), "", true);
  // One that is being published now, not kept: left alone. And a config topic of another shape.
  fake.message(cfgOf("switch", "urmet_dev_1_c_microphone"), "{}");
  fake.message("homeassistant/switch/node/urmet_dev_1_d_microphone/config", "{}", true);
  assert.deepEqual(removed(), [
    [cfgOf("switch", "urmet_dev_1_a_microphone"), "", true],
    ["urmet/callme/urmet_dev_1_a_microphone/state", "", true],
    [cfgOf("switch", "urmet_dev_1_2voice_microphone"), "", true],
    ["urmet/callme/urmet_dev_1_2voice_microphone/state", "", true],
  ]);

  // And none is published while the option is off, whoever asks.
  const n = fake.published.length;
  b.publishMicrophones([
    { uid: "urmet_dev_1_z_microphone", name: "Front", placeId: "dev-1", isOn: () => false, set: () => {} },
  ]);
  assert.equal(fake.published.length, n);
  assert.ok(!fake.subscribed.includes("urmet/callme/urmet_dev_1_z_microphone/set"));
});

test("video off: hang up, next camera, camera announcements and microphones an earlier run left are removed", async () => {
  const fake = new FakeMqtt();
  // two_way_audio needs video, so it is off with it.
  const { b } = bridge(fake, undefined, { ...ALL_ON, video: false });
  await b.start(doors);
  assert.deepEqual(asked(fake), [
    "homeassistant/button/+/config",
    "homeassistant/notify/+/config",
    "homeassistant/switch/+/config",
  ]);
  assert.ok(fake.config("event", "urmet_dev_1_7_doorbell"), "the doorbell does not depend on video");
  const before = fake.published.length;
  const removed = () => fake.published.slice(before).map((p) => p.topic);
  for (const [component, uid] of [
    ["button", "urmet_dev_1_hangup"],
    ["button", "urmet_dev_1_next_camera"],
    ["notify", "urmet_dev_1_1_2__announce"],
    ["switch", "urmet_dev_1_1_2__microphone"],
    // What stays: a door, the 2Voice buttons and announcements (they need no video), another
    // account's entities, other integrations'.
    ["button", "urmet_dev_1_7_door"],
    ["button", "urmet_dev_1_2voice_gate"],
    ["button", "urmet_dev_1_2voice_prewarm"],
    ["notify", "urmet_dev_1_2voice_announce"],
    ["button", "urmet_other_hangup"],
    ["button", "zigbee_identify"],
    ["notify", "mobile_app_announce"],
  ])
    fake.message(cfgOf(component, uid), "{}", true);
  assert.deepEqual(removed(), [
    cfgOf("button", "urmet_dev_1_hangup"),
    cfgOf("button", "urmet_dev_1_next_camera"),
    cfgOf("notify", "urmet_dev_1_1_2__announce"),
    cfgOf("switch", "urmet_dev_1_1_2__microphone"),
    "urmet/callme/urmet_dev_1_1_2__microphone/state",
  ]);
  assert.ok(fake.published.slice(before).every((p) => p.payload === "" && p.retain));
});

test("doorbell off: no doorbell event or ringing sensor is published, and the ones an earlier run left are removed", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake, undefined, { ...ALL_ON, doorbell: false });
  await b.start(doors, [], [{ placeId: "dev-1", name: "Casa", station: "st" }]);
  assert.ok(fake.config("button", "urmet_dev_1_7_door"), "the doors are there as ever");
  assert.ok(!fake.published.some((p) => p.payload && p.topic.startsWith("homeassistant/event/")));
  assert.ok(!fake.published.some((p) => p.payload && p.topic.startsWith("homeassistant/binary_sensor/")));
  assert.ok(!fake.published.some((p) => p.topic.endsWith("_ringing/state")), "nor their state");
  assert.deepEqual(asked(fake), ["homeassistant/binary_sensor/+/config", "homeassistant/event/+/config"]);
  const before = fake.published.length;
  fake.message(cfgOf("event", "urmet_dev_1_7_doorbell"), "{}", true);
  fake.message(cfgOf("event", "urmet_dev_1_2voice_doorbell"), "{}", true);
  fake.message(cfgOf("event", "urmet_other_7_doorbell"), "{}", true);
  fake.message(cfgOf("event", "some_other_doorbell"), "{}", true);
  fake.message(cfgOf("binary_sensor", "urmet_dev_1_7_ringing"), "{}", true);
  fake.message(cfgOf("binary_sensor", "urmet_dev_1_2voice_ringing"), "{}", true);
  fake.message(cfgOf("binary_sensor", "urmet_other_7_ringing"), "{}", true);
  fake.message(cfgOf("binary_sensor", "zigbee_plug_ringing"), "{}", true);
  fake.message(cfgOf("binary_sensor", "urmet_dev_1_7_doorbell"), "{}", true); // the doorbell of old builds: cleared at every start
  assert.deepEqual(
    fake.published.slice(before).map((p) => [p.topic, p.payload, p.retain]),
    [
      [cfgOf("event", "urmet_dev_1_7_doorbell"), "", true],
      [cfgOf("event", "urmet_dev_1_2voice_doorbell"), "", true],
      [cfgOf("binary_sensor", "urmet_dev_1_7_ringing"), "", true],
      ["urmet/callme/urmet_dev_1_7_ringing/state", "", true],
      [cfgOf("binary_sensor", "urmet_dev_1_2voice_ringing"), "", true],
      ["urmet/callme/urmet_dev_1_2voice_ringing/state", "", true],
    ],
  );
});

test("whatever the options, nothing a run publishes is removed in that run", async () => {
  const every: EntityOptions[] = [];
  for (const doorbell of [true, false])
    for (const video of [true, false])
      for (const twoWayAudio of [true, false]) every.push({ doorbell, video, twoWayAudio });
  for (const entities of every) {
    const fake = new FakeMqtt();
    const callme = {
      places: [{ id: "dev-1", name: "Home" }, { id: "p2", name: "Garden", family: "twovoice" }],
      open: async () => {},
    } as unknown as CallMe;
    const announcer = { announce: async () => true } as unknown as Announcer;
    const tv = { open: async () => {}, prewarm: () => true, talkTarget: () => ({}) } as unknown as TwoVoiceStation;
    const b = new MqttBridge(FAKE, { connect: () => fake, entities }, callme, tv, announcer);
    // Everything the add-on can publish, as index.ts would with every feature up.
    await b.start(
      [...doors, { placeId: "p2", doorId: 3, name: "Back gate", hasDoor: false, hasGate: true, topology: "0.1" }],
      [
        { placeId: "p2", name: "Garden", kind: "door" },
        { placeId: "p2", name: "Garden", kind: "gate" },
      ],
      [{ placeId: "p2", name: "Garden", station: "out-user" }],
    );
    const target: TalkTarget = { name: "[0]", fifo: "/tmp/x", start: () => true };
    b.publishIpercomAnnounce([{ placeId: "dev-1", topologicalCode: "1.2#", name: "Main", target }]);
    const mic = (uid: string, placeId: string) => ({ uid, name: "x", placeId, isOn: () => false, set: () => {} });
    b.publishMicrophones([mic("urmet_dev_1_1_2__microphone", "dev-1"), mic("urmet_p2_2voice_microphone", "p2")]);
    const places = [
      { placeId: "dev-1", name: "Home" },
      { placeId: "p2", name: "Garden" },
    ];
    b.publishHangup(places, async () => true);
    b.publishNextCamera(places.slice(1), async () => true);
    b.publishActivations([
      { placeId: "dev-1", id: 4, name: "A-007", trigger: "" },
      { placeId: "p2", id: 0, name: "Porch", trigger: "" },
    ]);
    b.publishEntrances([{ placeId: "dev-1", doorId: 9, name: "Garage", hasDoor: true, hasGate: false, topology: "1.4#" }]);

    const live = fake.published.filter((p) => p.topic.endsWith("/config") && p.payload).map((p) => p.topic);
    const has = (suffix: string) => live.some((t) => t.endsWith(`${suffix}/config`));
    const label = JSON.stringify(entities);
    // One device per place, and every entity of a place describes it the same: Home Assistant takes a
    // device's name from the entity it heard of last.
    const devices = new Map<string, Set<string>>();
    for (const p of fake.published.filter((x) => x.topic.endsWith("/config") && x.payload)) {
      const d = (JSON.parse(p.payload) as { device: { identifiers: string[] } }).device;
      devices.set(d.identifiers[0], (devices.get(d.identifiers[0]) ?? new Set()).add(JSON.stringify(d)));
    }
    assert.deepEqual(
      [...devices].map(([id, said]) => [id, [...said].map((d) => JSON.parse(d))]),
      [
        ["urmet_dev_1", [{ identifiers: ["urmet_dev_1"], name: "Urmet Home", manufacturer: "Urmet", model: "CallMe / Ipercom" }]],
        ["urmet_p2", [{ identifiers: ["urmet_p2"], name: "Urmet Garden", manufacturer: "Urmet", model: "CallMe / 2Voice" }]],
      ],
      label,
    );
    assert.equal(has("_doorbell"), entities.doorbell, label);
    assert.equal(has("_ringing"), entities.doorbell, label);
    assert.equal(has("urmet_p2_2voice_ringing") && has("urmet_dev_1_7_ringing"), entities.doorbell, label);
    assert.equal(has("_hangup"), entities.video, label);
    assert.equal(has("_next_camera"), entities.video, label);
    assert.equal(has("_1_2__announce"), entities.video, label);
    assert.equal(has("_microphone"), entities.video && entities.twoWayAudio, label);
    assert.ok(has("_2voice_announce") && has("_7_door") && has("_2voice_prewarm"), label);
    assert.ok(has("urmet_dev_1_4_activation") && has("urmet_p2_0_activation"), label);
    assert.ok(has("urmet_dev_1_9_door"), label);
    assert.equal(has("urmet_dev_1_9_doorbell"), entities.doorbell, label);

    // The broker answers the question with everything it holds, this run's entities included.
    const before = fake.published.length;
    for (const topic of live) fake.message(topic, "{}", true);
    assert.deepEqual(fake.published.slice(before), [], label);
  }
});

test("an activation is a button of its place: a stable id, the app's name for it, one request per press that is answered", async () => {
  const fake = new FakeMqtt();
  const asked: unknown[][] = [];
  let answer!: (failure?: Error) => void;
  const callme = {
    places: [{ id: "dev-1", name: "Home" }],
    activate: (...args: unknown[]) => {
      asked.push(args);
      return new Promise<void>((resolve, reject) => {
        answer = (failure) => (failure ? reject(failure) : resolve());
      });
    },
  } as unknown as CallMe;
  const b = new MqttBridge(FAKE, { connect: () => fake, entities: ALL_ON }, callme);
  const activations: Activation[] = [
    { placeId: "dev-1", id: 1, name: "A-007", trigger: "" },
    { placeId: "dev-1", id: 12, name: "Garden light", trigger: "" },
    { placeId: "dev-1", id: 3, name: " ", trigger: "" },
  ];
  await b.start([]);
  b.publishActivations(activations);
  const light = fake.config("button", "urmet_dev_1_1_activation")!;
  assert.equal(light.name, "Staircase light", "the station's default activation, named as the app names it");
  assert.equal(light.payload_press, "ACTIVATE");
  assert.equal(light.icon, "mdi:lightbulb");
  assert.equal(light.command_topic, "urmet/callme/urmet_dev_1_1_activation/set");
  assert.deepEqual(light.availability, [{ topic: "urmet/callme/availability" }, { topic: PLACE_1 }]);
  assert.deepEqual((light.device as { identifiers: string[] }).identifiers, ["urmet_dev_1"]);
  assert.equal(fake.config("button", "urmet_dev_1_12_activation")!.name, "Garden light");
  assert.equal(fake.config("button", "urmet_dev_1_3_activation")!.name, "Activation 3", "a place that gives it no name");

  const settle = () => new Promise((r) => setImmediate(r));
  const press = async () => {
    fake.message("urmet/callme/urmet_dev_1_12_activation/set", "ACTIVATE");
    await settle();
  };
  await press();
  await press(); // while the first still waits for its answer
  assert.deepEqual(asked, [[12, "dev-1"]], "the second press is let go, as on the app's screens");
  answer();
  await settle();
  await press();
  assert.deepEqual(asked, [[12, "dev-1"], [12, "dev-1"]], "once answered, the next press goes out");
  answer(new Error("activation failed: the place refused it: busy"));
  await settle();
  await press();
  assert.equal(asked.length, 3, "a press that failed does not hold up the next");
});

test("activations whose lists come once the bridge has been stopped are not published", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  const light: Activation[] = [{ placeId: "dev-1", id: 1, name: "Light", trigger: "" }];
  b.publishActivations(light); // before the start: no client yet
  await b.start([]);
  await b.stop();
  const [published, subscribed] = [fake.published.length, fake.subscribed.length];
  b.publishActivations(light); // a shutdown, or a refused login, came while the lists were read
  assert.deepEqual([fake.published.length, fake.subscribed.length], [published, subscribed]);
});

test("a stopped bridge says nothing more of itself or its places, also to a broker that comes back during the stop", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start(doors);
  fake.connect(); // the connection the start waited for (the fake's once() runs no on() listener)
  assert.equal(fake.held("urmet/callme/availability"), "online");
  assert.equal(fake.held(PLACE_1), "online");
  await b.stop();
  const said = fake.published.length;
  fake.connect(); // the broker back while the stop still waits for it: it was sent "offline" again
  b.reportPlaces(true); // a ring that starts or ends meanwhile
  assert.equal(fake.published.length, said);
  assert.equal(fake.held("urmet/callme/availability"), "offline");
});

test("a message the broker keeps on a command topic is no press, nor is an empty one: only one sent now is", async () => {
  const fake = new FakeMqtt();
  const { b, opened } = bridge(fake);
  await b.start(doors);
  const settle = () => new Promise((r) => setImmediate(r));
  // A press someone published with the retain flag: the broker hands it over at every subscribe,
  // at this start and at every reconnect.
  fake.message("urmet/callme/urmet_dev_1_7_door/set", "OPEN", true);
  // ...and the empty message that clears it, which the broker passes on as it comes.
  fake.message("urmet/callme/urmet_dev_1_7_door/set", "");
  await settle();
  assert.deepEqual(opened, []);
  assert.ok(!fake.published.some((p) => p.topic.endsWith("/set")), "the add-on publishes nothing on a command topic");
  fake.message("urmet/callme/urmet_dev_1_7_door/set", "OPEN");
  await settle();
  assert.deepEqual(opened, [[7, "door", "dev-1"]]);
});

test("an activation's name: the place's, its default one by what it switches, its number when it has none", () => {
  assert.equal(activationName({ id: 7, name: "A-007" }), "Staircase light");
  assert.equal(activationName({ id: 7, name: "a-007" }), "a-007", "the app compares the name as it is");
  assert.equal(activationName({ id: 2, name: "  Porch " }), "Porch");
  assert.equal(activationName({ id: 2, name: "" }), "Activation 2");
});

test("every entity that takes commands has its place's availability, whatever its kind; one that does not has the add-on's alone", async () => {
  const fake = new FakeMqtt();
  const announcer = { announce: async () => true } as unknown as Announcer;
  const tv = { open: async () => {}, prewarm: () => true, talkTarget: () => ({ name: "x", fifo: "/tmp/x", start: () => true }) };
  const callme = {
    places: [{ id: "dev-1", name: "Home" }, { id: "p2", name: "Garden", family: "twovoice" }],
    open: async () => {},
  } as unknown as CallMe;
  const b = new MqttBridge(FAKE, { connect: () => fake, entities: ALL_ON }, callme, tv as unknown as TwoVoiceStation, announcer);
  await b.start(
    doors,
    [
      { placeId: "p2", name: "Garden", kind: "door" },
      { placeId: "p2", name: "Garden", kind: "gate" },
    ],
    [{ placeId: "p2", name: "Garden", station: "00_1E_E0_03_38_F8" }],
  );
  b.publishActivations([
    { placeId: "dev-1", id: 4, name: "A-007", trigger: "" },
    { placeId: "p2", id: 0, name: "Porch", trigger: "" },
  ]);
  b.publishIpercomAnnounce([{ placeId: "dev-1", topologicalCode: "1.2#", name: "Main panel", target: { name: "[0]", fifo: "/tmp/x", start: () => true } }]);
  b.publishMicrophones([
    { uid: "urmet_dev_1_a_microphone", name: "Front", placeId: "dev-1", isOn: () => false, set: () => {} },
    { uid: "urmet_p2_2voice_microphone", name: "Garden", placeId: "p2", isOn: () => false, set: () => {} },
  ]);
  b.publishHangup([{ placeId: "dev-1", name: "Home" }, { placeId: "p2", name: "Garden" }], async () => true);
  b.publishNextCamera([{ placeId: "p2", name: "Garden" }], async () => true);
  const configs = fake.published.filter((x) => x.topic.endsWith("/config") && x.payload).map((x) => JSON.parse(x.payload));
  const commandable = configs.filter((c) => c.command_topic);
  // Every kind of entity that takes commands is among them.
  assert.deepEqual(commandable.map((c) => String(c.unique_id)).sort(), [
    "urmet_dev_1_1_2__announce",
    "urmet_dev_1_4_activation",
    "urmet_dev_1_7_door",
    "urmet_dev_1_7_gate",
    "urmet_dev_1_8_door",
    "urmet_dev_1_a_microphone",
    "urmet_dev_1_hangup",
    "urmet_p2_0_activation",
    "urmet_p2_2voice_announce",
    "urmet_p2_2voice_door",
    "urmet_p2_2voice_gate",
    "urmet_p2_2voice_microphone",
    "urmet_p2_2voice_prewarm",
    "urmet_p2_hangup",
    "urmet_p2_next_camera",
  ]);
  for (const c of commandable) {
    const place = String(c.unique_id).startsWith("urmet_p2_") ? "p2" : "dev_1";
    assert.deepEqual(
      [c.availability, c.availability_mode, c.availability_topic],
      [[{ topic: "urmet/callme/availability" }, { topic: `urmet/callme/place/${place}/availability` }], "all", undefined],
      String(c.unique_id),
    );
    assert.deepEqual(c.device.identifiers, [`urmet_${place}`], String(c.unique_id));
  }
  for (const c of configs.filter((c) => !c.command_topic))
    assert.deepEqual([c.availability_topic, c.availability], ["urmet/callme/availability", undefined], String(c.unique_id));
  assert.equal(
    configs.length - commandable.length,
    6,
    "the doorbells and their ringing sensors: two entrances and the 2Voice place",
  );
  assert.deepEqual([fake.held(PLACE_1), fake.held("urmet/callme/place/p2/availability")], ["online", "online"]);
});

test("a place that only receives calls: what starts something there reads unavailable until the cloud says otherwise; its doorbell does not", async () => {
  const fake = new FakeMqtt();
  const home = { id: "dev-1", name: "Home", receivesOnly: true }; // the session's place, updated in place at a reconnect
  const { b } = bridge(fake, undefined, undefined, [home, { id: "dev-2", name: "Other" }]);
  const PLACE_2 = "urmet/callme/place/dev_2/availability";
  await b.start([...doors, { placeId: "dev-2", doorId: 1, name: "Yard", hasDoor: true, hasGate: false, topology: "2.1#" }]);
  assert.deepEqual([fake.held(PLACE_1), fake.held(PLACE_2)], ["offline", "online"]);
  assert.equal(fake.published.filter((x) => x.topic === PLACE_1).length, 1, "said once, not once per entity");
  // Its doorbell still fires, and still reads available: it lists the add-on's availability alone.
  b.ringDoorbell({ placeId: "dev-1", from: "<sip:x@sip.urmet.com>", caller: "x", toUser: "1.2#" } as never);
  assert.ok(fake.published.some((x) => x.topic === "urmet/callme/urmet_dev_1_7_doorbell/event"));
  assert.equal(fake.config("event", "urmet_dev_1_7_doorbell")!.availability, undefined);

  // The session reconnected and the places were read again: nothing new, nothing said.
  let from = fake.published.length;
  b.reportPlaces();
  assert.deepEqual(fake.published.slice(from), []);
  // ...and at a later reconnect the cloud no longer lists it so: only what changed is said.
  home.receivesOnly = false;
  b.reportPlaces();
  assert.deepEqual(fake.published.slice(from), [{ topic: PLACE_1, payload: "online", retain: true }]);
  // ...and the other way round.
  home.receivesOnly = true;
  b.reportPlaces();
  assert.equal(fake.held(PLACE_1), "offline");

  // The broker is back after it was away (it may have lost what it held): all of it is said again.
  from = fake.published.length;
  fake.connect();
  assert.deepEqual(
    fake.published.slice(from).map((x) => `${x.topic} ${x.payload}`).sort(),
    ["urmet/callme/availability online", `${PLACE_1} offline`, `${PLACE_2} online`].sort(),
  );
});

test("a place a reconnect no longer lists reads unavailable, and keeps its entities until it is listed again", async () => {
  const fake = new FakeMqtt();
  const home = { id: "dev-1", name: "Home" };
  const places: object[] = [home];
  const { b } = bridge(fake, undefined, undefined, places);
  await b.start(doors);
  assert.equal(fake.held(PLACE_1), "online");
  const configs = fake.published.filter((x) => x.topic.startsWith("homeassistant/")).length;

  // The cloud's list at a reconnect has other places, not this one (callme.ts drops it): every
  // command for it would be refused as an unknown place.
  places.splice(0, 1, { id: "dev-9", name: "New" });
  b.reportPlaces();
  assert.equal(fake.held(PLACE_1), "offline");
  assert.ok(fake.config("button", "urmet_dev_1_7_door"), "its entities stay");
  assert.equal(fake.published.filter((x) => x.topic.startsWith("homeassistant/")).length, configs, "nothing is removed");
  // ...and a later list that has it again brings it back.
  places.splice(0, 1, home);
  b.reportPlaces();
  assert.equal(fake.held(PLACE_1), "online");
});

test("a 2Voice place that only receives calls can be acted on while it rings, and only then", async () => {
  const fake = new FakeMqtt();
  let ringing = false;
  const tv = {
    open: async () => {},
    prewarm: () => true,
    ringing: (placeId: string) => placeId === "p2" && ringing,
    onRinging: undefined as undefined | ((placeId: string) => void), // the service tells whoever sets this
  };
  const { b } = bridge(fake, tv, undefined, [
    { id: "p2", name: "Garden", family: "twovoice", receivesOnly: true },
    { id: "p3", name: "Yard", family: "twovoice" },
  ]);
  const at = (placeId: string) => fake.held(`urmet/callme/place/${placeId}/availability`);
  await b.start(
    [],
    [
      { placeId: "p2", name: "Garden", kind: "door" },
      { placeId: "p3", name: "Yard", kind: "door" },
    ],
    [],
  );
  assert.deepEqual([at("p2"), at("p3")], ["offline", "online"]);
  // Its station rings and the helper holds the ring: a press now answers it. The service says so.
  ringing = true;
  tv.onRinging!("p2");
  assert.deepEqual([at("p2"), at("p3")], ["online", "online"]);
  // The ring is over, answered or not.
  ringing = false;
  let from = fake.published.length;
  tv.onRinging!("p2");
  assert.deepEqual(fake.published.slice(from), [{ topic: "urmet/callme/place/p2/availability", payload: "offline", retain: true }]);
  // The rings of a place that can be called change nothing, and nothing is said.
  from = fake.published.length;
  tv.onRinging!("p3");
  assert.deepEqual(fake.published.slice(from), []);
});

test("ringDoorbell fires the matching entrance, else every doorbell of the place", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start(doors);
  // (the stale-discovery purge also publishes empty payloads to old */event topics; skip those)
  const events = () =>
    fake.published
      .filter((p) => p.topic.endsWith("/event") && p.payload)
      .map((p) => [p.topic, JSON.parse(p.payload)]);
  // The panel's From carries the topological code with `_` where the device list has `#`.
  b.ringDoorbell({ placeId: "dev-1", from: '"Panel" <sip:1.3_@sip.urmet.com>', caller: "Panel" });
  assert.deepEqual(events(), [
    [
      "urmet/callme/urmet_dev_1_8_doorbell/event",
      { event_type: "ring", caller: "Panel", topological_code: "1.3_", matched: true },
    ],
  ]);
  fake.published.length = 0;
  b.ringDoorbell({ placeId: "dev-1", from: "<sip:9.9@sip.urmet.com>", caller: "?" });
  assert.deepEqual(
    events().map((e) => e[0]).sort(),
    ["urmet/callme/urmet_dev_1_7_doorbell/event", "urmet/callme/urmet_dev_1_8_doorbell/event"],
  );
  assert.equal(events()[0][1].matched, false);
});

test("ringDoorbell adds the Subject's caller id and type when the ring carries them", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start([], [], [{ placeId: "dev-1", name: "Casa", station: "st" }]);
  const ring = () => {
    const p = fake.published.filter((x) => x.topic.endsWith("/event") && x.payload).pop()!;
    return [p.topic, JSON.parse(p.payload)];
  };
  b.ringDoorbell({
    placeId: "dev-1",
    from: '"Casa" <sip:st@sip.urmet.com>',
    caller: "Casa",
    callerId: "mcs",
    callerType: "callingstation_caller",
  });
  const [topic, ev] = ring();
  assert.equal(topic, "urmet/callme/urmet_dev_1_2voice_doorbell/event");
  assert.equal(ev.caller_id, "mcs");
  assert.equal(ev.caller_type, "callingstation_caller");
  b.ringDoorbell({ placeId: "dev-1", from: '"Casa" <sip:st@sip.urmet.com>', caller: "Casa" });
  assert.ok(!("caller_id" in ring()[1]), "no Subject, no extra attributes");
});

/** A "… ringing" sensor's state topic. */
const ringingState = (uid: string) => `urmet/callme/${uid}_ringing/state`;

test("each doorbell has a ringing sensor beside it that only reports, and a start has it off", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  // What an earlier run left: a ring that was going when it stopped.
  fake.publish(ringingState("urmet_dev_1_7"), "ON", { retain: true });
  await b.start(doors, [], [{ placeId: "dev-1", name: "Casa", station: "st" }]);
  const s = fake.config("binary_sensor", "urmet_dev_1_7_ringing")!;
  assert.equal(s.name, "Main entrance ringing");
  assert.equal(s.state_topic, ringingState("urmet_dev_1_7"));
  assert.deepEqual([s.payload_on, s.payload_off], ["ON", "OFF"]);
  assert.equal(s.command_topic, undefined);
  assert.equal(s.availability_topic, "urmet/callme/availability", "the add-on's availability alone, like the doorbell's");
  assert.equal(s.availability, undefined);
  assert.deepEqual(s.device, fake.config("event", "urmet_dev_1_7_doorbell")!.device, "the doorbell's device");
  assert.equal(fake.config("binary_sensor", "urmet_dev_1_2voice_ringing")!.name, "Casa ringing");
  for (const uid of ["urmet_dev_1_7", "urmet_dev_1_8", "urmet_dev_1_2voice"]) assert.equal(fake.held(ringingState(uid)), "OFF", uid);
});

test("a ringing sensor is on from its doorbell's ring until that ring's call is over", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start(doors, [], [{ placeId: "dev-1", name: "Casa", station: "st" }]);
  const held = () => ["urmet_dev_1_7", "urmet_dev_1_8", "urmet_dev_1_2voice"].map((u) => fake.held(ringingState(u)));
  const casa = (callId?: string) =>
    b.ringDoorbell({ placeId: "dev-1", from: '"Casa" <sip:st@sip.urmet.com>', caller: "Casa", callerId: "mcs", callId });

  casa("c1");
  assert.deepEqual(held(), ["OFF", "OFF", "ON"], "the doorbell the ring fired");
  // The end of another call, or of the same call at another place, is not this ring's.
  b.ringEnded({ placeId: "dev-1", callId: "c9", how: "canceled" });
  b.ringEnded({ placeId: "dev-2", callId: "c1", how: "canceled" });
  assert.deepEqual(held(), ["OFF", "OFF", "ON"]);
  b.ringEnded({ placeId: "dev-1", callId: "c1", how: "canceled" });
  assert.deepEqual(held(), ["OFF", "OFF", "OFF"]);
  // Its end again changes nothing, and says nothing.
  const from = fake.published.length;
  b.ringEnded({ placeId: "dev-1", callId: "c1", how: "canceled" });
  assert.deepEqual(fake.published.slice(from), []);

  // Two rings at once: on until both are over.
  casa("c2");
  casa("c3");
  b.ringEnded({ placeId: "dev-1", callId: "c2", how: "connection closed" });
  assert.deepEqual(held(), ["OFF", "OFF", "ON"], "the other ring is still going");
  b.ringEnded({ placeId: "dev-1", callId: "c3", how: "canceled" });
  assert.deepEqual(held(), ["OFF", "OFF", "OFF"]);

  // A ring that matches no entrance fires every doorbell of the place, and they ring together.
  b.ringDoorbell({ placeId: "dev-1", from: "<sip:9.9@sip.urmet.com>", caller: "?", callId: "c4" });
  assert.deepEqual(held(), ["ON", "ON", "ON"]);
  b.ringEnded({ placeId: "dev-1", callId: "c4", how: "ended" });
  assert.deepEqual(held(), ["OFF", "OFF", "OFF"]);

  // A ring without its call cannot be told over: the event fires, the sensors stay as they are.
  const events = fake.published.filter((p) => p.topic.endsWith("/event") && p.payload).length;
  casa(undefined);
  assert.equal(fake.published.filter((p) => p.topic.endsWith("/event") && p.payload).length, events + 1);
  assert.deepEqual(held(), ["OFF", "OFF", "OFF"]);
});

test("a ring whose end never comes stops reading ringing after RING_MAX_MS", async (t) => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start([], [], [{ placeId: "dev-1", name: "Casa", station: "st" }]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const state = () => fake.held(ringingState("urmet_dev_1_2voice"));
  b.ringDoorbell({ placeId: "dev-1", from: "<sip:st@sip.urmet.com>", caller: "Casa", callId: "c1" });
  t.mock.timers.tick(RING_MAX_MS - 1);
  assert.equal(state(), "ON");
  t.mock.timers.tick(1);
  assert.equal(state(), "OFF");
  // The same call ringing again is one ring, with one backstop, from its last ring.
  b.ringDoorbell({ placeId: "dev-1", from: "<sip:st@sip.urmet.com>", caller: "Casa", callId: "c2" });
  t.mock.timers.tick(10_000);
  b.ringDoorbell({ placeId: "dev-1", from: "<sip:st@sip.urmet.com>", caller: "Casa", callId: "c2" });
  t.mock.timers.tick(RING_MAX_MS - 10_000);
  assert.equal(state(), "ON", "the first ring's backstop is gone");
  t.mock.timers.tick(10_000 - 1);
  assert.equal(state(), "ON");
  t.mock.timers.tick(1);
  assert.equal(state(), "OFF");
});

test("a ring turns its doorbell's ringing sensor on before it fires the doorbell's event", async () => {
  // Home Assistant checks the conditions of an automation the event triggers before it reads the
  // next message: a "ringing is on" condition must find it on.
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start(doors, [], [{ placeId: "dev-1", name: "Casa", station: "st" }]);
  const sent = (from: number) => fake.published.slice(from).map((p) => [p.topic, p.payload === "ON" || p.payload === "OFF" ? p.payload : "ring"]);
  let from = fake.published.length;
  b.ringDoorbell({ placeId: "dev-1", from: "<sip:st@sip.urmet.com>", caller: "Casa", callId: "c1" });
  assert.deepEqual(sent(from), [
    [ringingState("urmet_dev_1_2voice"), "ON"],
    ["urmet/callme/urmet_dev_1_2voice_doorbell/event", "ring"],
  ]);
  // A ring that matches no entrance: every doorbell of the place is on before any of them fires.
  from = fake.published.length;
  b.ringDoorbell({ placeId: "dev-1", from: "<sip:9.9@sip.urmet.com>", caller: "?", callId: "c2" });
  const payloads = sent(from).map(([, p]) => p);
  assert.deepEqual([payloads.filter((p) => p === "ON").length, payloads.filter((p) => p === "ring").length], [3, 3]);
  assert.ok(payloads.lastIndexOf("ON") < payloads.indexOf("ring"), JSON.stringify(payloads));
});

test("stop turns off the sensors of the rings still going, then a ring's end publishes nothing, and no backstop is left", async (t) => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start(doors, [], [{ placeId: "dev-1", name: "Casa", station: "st" }]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  b.ringDoorbell({ placeId: "dev-1", from: "<sip:st@sip.urmet.com>", caller: "Casa", callId: "c1" });
  b.ringDoorbell({ placeId: "dev-1", from: "<sip:st@sip.urmet.com>", caller: "Casa", callId: "c2" });
  const at = fake.published.length;
  await b.stop();
  // OFF once for the sensor the two rings keep on, ahead of the "offline"; the ones not ringing are
  // not touched. The broker keeps OFF, so the next start does not read "ringing" from the "online".
  assert.deepEqual(
    fake.published.slice(at).map((p) => [p.topic, p.payload, p.retain]),
    [
      [ringingState("urmet_dev_1_2voice"), "OFF", true],
      ["urmet/callme/availability", "offline", true],
    ],
  );
  const from = fake.published.length;
  b.ringEnded({ placeId: "dev-1", callId: "c1", how: "connection closed" });
  t.mock.timers.tick(RING_MAX_MS);
  assert.deepEqual(fake.published.slice(from), []);
  assert.equal(fake.held("urmet/callme/availability"), "offline", "the sensor reads unavailable with the rest");
});

test("stop publishes a retained offline before disconnecting", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start([]);
  await b.stop();
  const last = fake.published[fake.published.length - 1];
  assert.deepEqual(last, { topic: "urmet/callme/availability", payload: "offline", retain: true });
});
