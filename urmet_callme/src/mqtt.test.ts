import { test } from "node:test";
import assert from "node:assert/strict";
import type { Announcer, TalkTarget } from "./announce.js";
import type { CallMe } from "./callme.js";
import type { Door } from "./ipercom.js";
import { MqttBridge, MqttLike } from "./mqtt.js";
import type { TwoVoiceStation } from "./twoVoiceStation.js";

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
  /** Inject an inbound message as the broker would. */
  message(topic: string, payload: string) {
    for (const cb of this.listeners.get("message") ?? []) cb(topic, Buffer.from(payload));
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

function bridge(fake: FakeMqtt, tv?: object) {
  const opened: unknown[][] = [];
  const callme = {
    places: [{ id: "dev-1" }],
    open: async (...args: unknown[]) => void opened.push(args),
  } as unknown as CallMe;
  const b = new MqttBridge("mqtt://fake", { connect: () => fake }, callme, tv as TwoVoiceStation);
  return { b, opened };
}

test("publishes one button per relay and one doorbell per entrance, with stable ids", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start(doors);
  const door = fake.config("button", "urmet_dev_1_7_door")!;
  assert.equal(door.name, "Main entrance door");
  assert.equal(door.command_topic, "urmet/callme/urmet_dev_1_7_door/set");
  assert.equal(door.payload_press, "OPEN");
  assert.equal(door.availability_topic, "urmet/callme/availability");
  assert.deepEqual(door.device, {
    identifiers: ["urmet_dev_1"],
    name: "Urmet Main entrance",
    manufacturer: "Urmet",
    model: "CallMe / Ipercom",
  });
  assert.ok(fake.config("button", "urmet_dev_1_7_gate"));
  assert.equal(fake.config("button", "urmet_dev_1_8_gate"), undefined); // no gate_name -> no gate
  const bell = fake.config("event", "urmet_dev_1_7_doorbell")!;
  assert.equal(bell.device_class, "doorbell");
  assert.deepEqual(bell.event_types, ["ring"]);
  assert.equal(bell.command_topic, undefined); // events are not commandable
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
  const b = new MqttBridge("mqtt://fake", { connect: () => fake }, callme);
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
  const { b } = bridge(fake, tv);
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
  const b = new MqttBridge("mqtt://fake", { connect: () => fake }, callme, undefined, announcer);
  await b.start(doors);
  const target = (name: string): TalkTarget => ({ name, fifo: "/tmp/x", start: () => true });
  b.publishIpercomAnnounce([
    { placeId: "dev-1", topologicalCode: "1.2#", name: "Main panel", placeName: "Home", target: target("[0]") },
    { placeId: "dev-1", topologicalCode: "1.3#", name: "Gate panel", placeName: "Home", target: target("[1]") },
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
    deviceName: "Home",
    model: "CallMe / Ipercom",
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

test("stop publishes a retained offline before disconnecting", async () => {
  const fake = new FakeMqtt();
  const { b } = bridge(fake);
  await b.start([]);
  await b.stop();
  const last = fake.published[fake.published.length - 1];
  assert.deepEqual(last, { topic: "urmet/callme/availability", payload: "offline", retain: true });
});
