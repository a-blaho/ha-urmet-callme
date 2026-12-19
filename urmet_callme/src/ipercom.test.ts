import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { IpercomGateway, NotDeliveredError, parseActivations, parseDoors, placeAnswer } from "./ipercom.js";
import { fitForLog, setLevel } from "./logger.js";
import {
  compareVersions,
  familyOf,
  offersActivations,
  Place,
  twoVoiceDoorRequests,
  twoVoiceGroupOf,
} from "./place.js";
import type { SipClient } from "./sipClient.js";

test("compareVersions compares like the app: numbers split on any non-digit", () => {
  assert.equal(compareVersions("1.5.0-13", "1.5.0-13"), 0);
  assert.equal(compareVersions("1.5.0_13", "1.5.0-13"), 0);
  assert.equal(compareVersions("1.5.0-14", "1.5.0-13"), 1);
  assert.equal(compareVersions("1.5.0", "1.5.0-13"), -1, "a missing part counts as 0");
  assert.equal(compareVersions("1.10.0", "1.9.9"), 1, "numeric, not lexical");
  assert.equal(compareVersions("v2.0", "0.2.0"), 0, "a leading non-digit is an empty part, counted as 0");
});

test("twoVoiceDoorRequests follows the app's per-group firmware thresholds", () => {
  assert.equal(twoVoiceGroupOf("1760/16U"), "1760_16");
  assert.equal(twoVoiceGroupOf("1760_31"), "1760_31");
  assert.equal(twoVoiceGroupOf("1083/83"), undefined);
  assert.equal(twoVoiceDoorRequests("1760/16", "1.5.0-13"), true);
  assert.equal(twoVoiceDoorRequests("1760/16", "1.5.0-12"), false);
  assert.equal(twoVoiceDoorRequests("1760/31", "4.9.9"), false);
  assert.equal(twoVoiceDoorRequests("1760/33U", "5.0.0-4"), true);
  assert.equal(twoVoiceDoorRequests("1083/83", "9.9.9"), false, "no door requests outside the 1760 groups");
  assert.equal(twoVoiceDoorRequests("1760/16", ""), false);
});

test("familyOf maps model codes", () => {
  assert.equal(familyOf("1060"), "ipercom");
  assert.equal(familyOf("1083/83"), "twovoice");
  assert.equal(familyOf("1760/16"), "twovoice");
  assert.equal(familyOf("1083/58A"), "twovoice");
  assert.equal(familyOf("1722/58 B"), "twovoice"); // whitespace ignored
  assert.equal(familyOf("9854/58"), "twovoice");
  assert.equal(familyOf(""), "unknown");
  assert.equal(familyOf("1083/59"), "unknown");
});

const doorsJson = JSON.stringify([
  { id: 7, device_name: "Main entrance", door_name: "door", gate_name: "gate", device_topology: "1.2" },
  { id: 8, device_name: "Side", door_name: "door" },
]);

test("parseDoors accepts the string-encoded inner response (real gateways)", () => {
  const reply = { result: 0, data: { response: [{ type: "residentDoors", response: doorsJson }] } };
  assert.deepEqual(parseDoors(reply, "p1"), [
    { placeId: "p1", doorId: 7, name: "Main entrance", hasDoor: true, hasGate: true, topology: "1.2" },
    { placeId: "p1", doorId: 8, name: "Side", hasDoor: true, hasGate: false, topology: "" },
  ]);
});

test("parseDoors accepts an object inner response and skips other item types", () => {
  const reply = {
    result: 0,
    data: {
      response: [
        { type: "somethingElse", response: "[]" },
        { type: "residentDoors", response: JSON.parse(doorsJson).slice(0, 1) },
      ],
    },
  };
  assert.equal(parseDoors(reply, "p2").length, 1);
  assert.equal(parseDoors(reply, "p2")[0].placeId, "p2");
});

test("parseDoors returns [] on an empty or shapeless reply", () => {
  assert.deepEqual(parseDoors({ result: 0 }, "p"), []);
  assert.deepEqual(parseDoors(undefined, "p"), []);
});

// ---- how a request is sent to a place, and when it is sent again (IpercomGateway.toPlace) ----

const OUT = "sip:out-user@sip.urmet.com"; // the place's OUTGOING account
const gwUri = (name: string) => `sip:${name}@sip.urmet.com`;

function place(uidType: string): Place {
  return new Place(
    {
      channel_number: "2",
      channel_id: "in-user",
      credentials: "in-pw",
      out_credentials_username: "out-user",
      device_uid: "dev",
      uid_type: uidType,
    },
    "sip.urmet.com",
  );
}

type Sent = { to: string; type: string; id: number; waitReply: boolean; body: Record<string, any> };

/** The gateway protocol on a stand-in for the instance account's SipClient. The gateway lookup
 *  answers with `gateway.name` (change it to move the gateway) and, when there is one,
 *  `gateway.version` as its software version; everything else is answered by `answer`. A missing `reply` is a reply that never comes; `later` is one that comes when the test
 *  says so (only for a request whose reply is read when it comes, sendRequest). */
function gatewayOn(answer: (s: Sent) => { status: number; reply?: unknown; later?: Promise<unknown> }) {
  const sent: Sent[] = [];
  const gateway: { name: string; version?: unknown } = { name: "gw1" };
  const send = (to: string, body: Record<string, any>, waitReply: boolean) => {
    const s: Sent = { to, type: body.type, id: body.id, waitReply, body };
    sent.push(s);
    if (s.type === "get_gateway_sip_address_req")
      return {
        status: 200,
        reply: {
          sip_address: `${gateway.name}@sip.urmet.com`,
          alive: true,
          ...(gateway.version === undefined ? {} : { uptk_version: gateway.version }),
        },
      };
    return answer(s);
  };
  const sip = {
    sendCallme: async (to: string, body: Record<string, any>, waitReply = true) => {
      const a = send(to, body, waitReply);
      return { status: a.status, reply: a.reply ?? null };
    },
    sendRequest: async (to: string, body: Record<string, any>) => {
      const a = send(to, body, true);
      const delivered = a.status >= 200 && a.status < 300;
      const later = "later" in a ? a.later : undefined;
      return { status: a.status, reply: delivered ? (later ?? Promise.resolve(a.reply ?? null)) : Promise.resolve(null) };
    },
  } as unknown as SipClient;
  const g = new IpercomGateway(
    () => sip,
    () => "sip:me@sip.urmet.com",
  );
  /** What went out, as `type>destination`. */
  const log = () => sent.map((s) => `${s.type}>${s.to}`);
  return { g, sent, gateway, log };
}

test("open: one open_door_req to the place's gateway, which is looked up once", async () => {
  const { g, sent, log } = gatewayOn(() => ({ status: 202, reply: { result: 0 } }));
  const p = place("1060");
  assert.deepEqual(await g.open(7, "gate", p), { result: 0 });
  await g.open(8, "door", p);
  assert.deepEqual(log(), [
    `get_gateway_sip_address_req>${OUT}`,
    `open_door_req>${gwUri("gw1")}`,
    `open_door_req>${gwUri("gw1")}`,
  ]);
  assert.equal(sent[1].body.door_id, 7);
  assert.equal(sent[1].body.door_type, "gate");
  assert.equal(sent[1].body.response_uri, "sip:me@sip.urmet.com");
  assert.equal(sent[1].body.channel, 2);
});

test("open: not delivered and the gateway has moved -> the same request goes to the new gateway, once", async () => {
  // Only the current gateway exists; a request to an earlier address is refused by the proxy.
  const { g, sent, gateway, log } = gatewayOn((s) =>
    s.to === gwUri(gateway.name) ? { status: 202, reply: { result: 0 } } : { status: 480 },
  );
  const p = place("1060");
  assert.equal(await g.resolveGateway(p), gwUri("gw1"));
  gateway.name = "gw2"; // it moves: the address kept here is stale now
  assert.deepEqual(await g.open(7, "door", p), { result: 0 });
  assert.deepEqual(log(), [
    `get_gateway_sip_address_req>${OUT}`,
    `open_door_req>${gwUri("gw1")}`,
    `get_gateway_sip_address_req>${OUT}`,
    `open_door_req>${gwUri("gw2")}`,
  ]);
  assert.equal(sent[3].id, sent[1].id, "the same request, not a new one");
  // The new gateway is the place's from now on.
  await g.open(7, "door", p);
  assert.deepEqual(log().slice(4), [`open_door_req>${gwUri("gw2")}`]);
});

test("open: not delivered at the new gateway either -> fails there, no third send", async () => {
  const { g, gateway, log } = gatewayOn(() => ({ status: 480 }));
  const p = place("1060");
  await g.resolveGateway(p);
  gateway.name = "gw2";
  await assert.rejects(g.open(7, "door", p), (e: Error) => {
    assert.ok(e instanceof NotDeliveredError);
    assert.equal(e.message, "open_door_req: SIP send status 480");
    return true;
  });
  assert.deepEqual(log(), [
    `get_gateway_sip_address_req>${OUT}`,
    `open_door_req>${gwUri("gw1")}`,
    `get_gateway_sip_address_req>${OUT}`,
    `open_door_req>${gwUri("gw2")}`,
  ]);
});

test("open: not delivered and the gateway is the same -> not sent again", async () => {
  const { g, log } = gatewayOn(() => ({ status: 480 }));
  await assert.rejects(g.open(7, "door", place("1060")), (e: Error) => {
    assert.match(e.message, /open_door_req: SIP send status 480/);
    assert.match(e.message, /still sip:gw1@sip\.urmet\.com.*not sent again/);
    return true;
  });
  assert.deepEqual(log(), [
    `get_gateway_sip_address_req>${OUT}`,
    `open_door_req>${gwUri("gw1")}`,
    `get_gateway_sip_address_req>${OUT}`,
  ]);
});

test("open: no reply in time -> not sent again (the request was delivered)", async () => {
  const { g, log } = gatewayOn(() => ({ status: 202 }));
  await assert.rejects(g.open(7, "door", place("1060")), /open failed: no reply within 15 s/);
  assert.deepEqual(log(), [`get_gateway_sip_address_req>${OUT}`, `open_door_req>${gwUri("gw1")}`]);
});

test("open: refused by the place -> not sent again", async () => {
  const { g, log } = gatewayOn(() => ({ status: 202, reply: { result: 3 } }));
  await assert.rejects(g.open(7, "door", place("1060")), /open failed: \{"result":3\}/);
  assert.deepEqual(log(), [`get_gateway_sip_address_req>${OUT}`, `open_door_req>${gwUri("gw1")}`]);
});

test("open on a 2Voice station: to its OUTGOING account, no gateway, never sent again", async () => {
  const ok = gatewayOn(() => ({ status: 202, reply: { result: 0 } }));
  await ok.g.open(3, "gate", place("1760/16"));
  assert.deepEqual(ok.log(), [`open_door_req>${OUT}`]);

  const down = gatewayOn(() => ({ status: 480 }));
  await assert.rejects(down.g.open(3, "gate", place("1760/16")), /open_door_req: SIP send status 480$/);
  assert.deepEqual(down.log(), [`open_door_req>${OUT}`]);
});

test("every request to an Ipercom place follows a gateway that moved: entrances, cameras, camera calls", async () => {
  const { g, sent, gateway, log } = gatewayOn((s) => {
    if (s.to !== gwUri(gateway.name)) return { status: 404 }; // only the current gateway exists
    if (s.type === "configuration_read_req")
      return {
        status: 202,
        reply: { type: "configuration_read_resp", result: 0, data: { response: [{ type: "residentDoors", response: doorsJson }] } },
      };
    if (s.type === "get_available_devices_req")
      return { status: 202, reply: { devices: [{ name: "Front", call_type: "calling_station", topological_code: "1.2#" }] } };
    return { status: 202 };
  });
  const p = place("1060");
  assert.equal(await g.resolveGateway(p), gwUri("gw1"));

  gateway.name = "gw2";
  assert.equal((await g.listDoors(p)).length, 2);
  gateway.name = "gw3";
  assert.deepEqual((await g.listDevices(p)).map((d) => d.name), ["Front"]);
  gateway.name = "gw4";
  // A camera call names the camera account as the one to call and to answer.
  await g.callDevice({ topologicalCode: "1.2#", vdsTypes: "v", responseUri: "sip:cam@sip.urmet.com" }, p);
  const calls = sent.filter((s) => s.type === "call_device_req");
  assert.deepEqual(calls.map((s) => s.to), [gwUri("gw3"), gwUri("gw4")]);
  assert.equal(calls[1].id, calls[0].id);
  assert.equal(calls[1].body.response_uri, "sip:cam@sip.urmet.com");
  assert.equal(calls[1].body.uri_to_call, "sip:cam@sip.urmet.com");
  assert.equal(calls[1].body.topological_code, "1.2#");
  assert.equal(
    log().filter((l) => l.startsWith("get_gateway_sip_address_req")).length,
    4,
    "one lookup at the start, one per move",
  );
});

test("a camera request that is not delivered to an unmoved gateway fails instead of being repeated", async () => {
  const { g, log } = gatewayOn(() => ({ status: 404 }));
  await assert.rejects(
    g.cancelCall({ topologicalCode: "1.2#" }, place("1060")),
    /cancel_call_req: SIP send status 404; the place's gateway is still sip:gw1@sip\.urmet\.com/,
  );
  assert.deepEqual(log(), [
    `get_gateway_sip_address_req>${OUT}`,
    `cancel_call_req>${gwUri("gw1")}`,
    `get_gateway_sip_address_req>${OUT}`,
  ]);
});

test("a failed second lookup is reported with the failure that led to it", async () => {
  const sent: string[] = [];
  let lookups = 0;
  const sip = {
    sendCallme: async (to: string, body: Record<string, any>) => {
      sent.push(`${body.type}>${to}`);
      if (body.type === "get_gateway_sip_address_req")
        return ++lookups === 1
          ? { status: 200, reply: { sip_address: "sip:gw1@sip.urmet.com" } }
          : { status: 0, reply: null };
      return { status: 0, reply: null }; // nothing answers: the connection is gone
    },
  } as unknown as SipClient;
  const g = new IpercomGateway(
    () => sip,
    () => "sip:me@sip.urmet.com",
  );
  await assert.rejects(
    g.open(7, "door", place("1060")),
    /open_door_req: SIP send status 0; looking the gateway up again failed too \(get_gateway_sip_address_req: SIP send status 0\)/,
  );
  assert.equal(sent.length, 3);
});

/** What the add-on writes to its log during the test, a line per entry. */
function logLines(t: TestContext): string[] {
  const lines: string[] = [];
  for (const out of ["log", "warn", "error"] as const)
    t.mock.method(console, out, (line: string) => void lines.push(line));
  return lines;
}

test("a camera request is in the debug log with its body, and the body without its token", async (t) => {
  const lines = logLines(t);
  setLevel("debug");
  t.after(() => setLevel("info"));
  const { g, sent } = gatewayOn(() => ({ status: 202 }));
  await g.callDevice({ topologicalCode: "1.2#", vdsTypes: "v", responseUri: "sip:cam@sip.urmet.com" }, place("1060"));

  const call = sent.find((s) => s.type === "call_device_req")!;
  assert.match(call.body.token, /^[0-9a-f]{40}$/, "what is sent has the token, made from the place's password");
  const shown = lines.find((l) => l.includes("call_device_req body: "))!;
  assert.ok(shown.includes(`"token":"<hidden>"`) && shown.includes(`"response_uri":"sip:cam@sip.urmet.com"`));
  assert.ok(!lines.join("\n").includes(call.body.token), "no line has it");
});

const CAMERA = { topologicalCode: "1.2#", vdsTypes: "v", responseUri: "sip:cam@sip.urmet.com" };

test("a place's answer to a camera request is read as the app reads it", () => {
  const read = (reply: unknown) => placeAnswer("call_device_req", reply);
  assert.deepEqual(read({ type: "call_device_resp", result: 0 }), { outcome: "accepted" });
  assert.deepEqual(read({ type: "call_device_resp", result: 4 }), { outcome: "refused", code: 4, why: "busy" });
  assert.deepEqual(read({ type: "call_device_resp", result: 5 }), { outcome: "refused", code: 5, why: "unreachable" });
  assert.deepEqual(read({ type: "call_device_resp", result: 13 }), { outcome: "refused", code: 13, why: "device not found" });
  assert.deepEqual(read({ type: "call_device_resp", result: 15 }), {
    outcome: "refused",
    code: 15,
    why: "the call was refused",
  });
  // A result the app has no name for is still a refusal, and a missing one is not an acceptance.
  assert.deepEqual(read({ type: "call_device_resp", result: 99 }), { outcome: "refused", code: 99, why: "result 99" });
  assert.equal(read({ type: "call_device_resp" }).outcome, "refused");
  assert.equal(read({ type: "call_device_resp", result: "0" }).outcome, "refused", "the app compares numbers");
  // An answer of another kind under the request's id is the app's own error, not an answer.
  assert.deepEqual(read({ type: "open_door_resp", result: 0 }), { outcome: "refused", code: -1, why: "an answer of another kind" });
  assert.deepEqual(read(null), { outcome: "silence" });
  // Each request has its own answer.
  assert.deepEqual(placeAnswer("cancel_call_req", { type: "cancel_call_resp", result: 0 }), { outcome: "accepted" });
  assert.equal(placeAnswer("cancel_call_req", { type: "call_device_resp", result: 0 }).outcome, "refused");
});

test("a reply whose type or result is an object or a list is a refusal, and never a throw (one ended the add-on)", async () => {
  const read = (reply: unknown) => placeAnswer("call_device_req", reply);
  // JSON, and String() and a template literal throw on it: toString is no function, valueOf gives
  // the object back.
  const odd = JSON.parse('{"toString": null}');
  const noResult = { outcome: "refused", code: NaN, why: "an answer without a valid result" };
  assert.deepEqual(read({ type: odd, result: 0 }), { outcome: "refused", code: -1, why: "an answer of another kind" });
  assert.deepEqual(read({ type: ["call_device_resp"], result: 0 }), { outcome: "refused", code: -1, why: "an answer of another kind" });
  assert.deepEqual(read({ type: "call_device_resp", result: odd }), noResult);
  assert.deepEqual(read({ type: "call_device_resp", result: [4] }), noResult);
  assert.deepEqual(read({ type: "call_device_resp", result: null }), noResult);

  // Through a camera request, whose answer is read where nothing waits for a rejection.
  let reply!: (r: unknown) => void;
  const { g } = gatewayOn(() => ({ status: 202, later: new Promise((r) => (reply = r)) }));
  const { answer } = await g.callDevice(CAMERA, place("1060"));
  reply(JSON.parse('{"type": "call_device_resp", "result": {"toString": null, "valueOf": null}}'));
  assert.deepEqual(await answer, { outcome: "refused", code: NaN, why: "an answer without a valid result" });
});

test("the reason given for a refusal is fixed words and a number, never text out of the reply", () => {
  // It reaches the camera's viewer through go2rtc, and the log, where a piece of an account's name
  // cut out of a longer text is no longer recognised as one.
  const read = (reply: unknown) => placeAnswer("call_device_req", reply);
  const account = "sip:001ee01a2b3c@sip.urmet.com";
  for (const reply of [
    { type: account, result: 0 },
    { type: "call_device_resp", result: account },
    { type: "call_device_resp", result: "4" },
    { type: "call_device_resp", result: 4.5 },
    { type: "call_device_resp", result: 1e300 },
    { type: "call_device_resp" },
  ]) {
    const a = read(reply);
    assert.equal(a.outcome, "refused");
    if (a.outcome !== "refused") continue;
    assert.match(a.why, /^(an answer of another kind|an answer without a valid result)$/, JSON.stringify(reply));
  }
  assert.deepEqual(read({ type: "call_device_resp", result: -3 }), { outcome: "refused", code: -3, why: "result -3" });
});

test("a camera request is done when it is delivered, and its answer is read when it comes", async () => {
  let reply!: (r: unknown) => void;
  const { g } = gatewayOn(() => ({ status: 202, later: new Promise((r) => (reply = r)) }));
  const { answer } = await g.callDevice(CAMERA, place("1060")); // resolved: the answer is still out
  let read: unknown;
  void answer.then((a) => (read = a));
  await new Promise((r) => setImmediate(r));
  assert.equal(read, undefined);
  reply({ type: "call_device_resp", result: 4 });
  assert.deepEqual(await answer, { outcome: "refused", code: 4, why: "busy" });
});

test("taking a camera request back has an answer of its own, and silence is an answer too", async () => {
  const yes = gatewayOn((s) => ({ status: 202, reply: { type: s.type.replace("_req", "_resp"), result: 0 } }));
  assert.deepEqual(await (await yes.g.cancelCall(CAMERA, place("1060"))).answer, { outcome: "accepted" });
  assert.deepEqual(await (await yes.g.callDevice(CAMERA, place("1060"))).answer, { outcome: "accepted" });
  const mute = gatewayOn(() => ({ status: 202 }));
  assert.deepEqual(await (await mute.g.callDevice(CAMERA, place("1060"))).answer, { outcome: "silence" });
  assert.deepEqual(await (await mute.g.cancelCall(CAMERA, place("1060"))).answer, { outcome: "silence" });
});

// ---- activations (the app's auxiliary actuators: a staircase light, a second lock) -----------------

test("offersActivations follows the app's per-model thresholds, on the place's own software version", () => {
  const p = (uidType: string, softwareVersion: string, receivesOnly = false) => ({
    family: familyOf(uidType),
    uidType,
    softwareVersion,
    receivesOnly,
  });
  assert.equal(offersActivations(p("1060", "8.0")), true);
  assert.equal(offersActivations(p("1060", "10.2.1")), true);
  assert.equal(offersActivations(p("1060", "7.9.9")), false);
  assert.equal(offersActivations(p("1060", "")), false, "a gateway that does not say its version has none, as in the app");
  assert.equal(offersActivations(p("1760/16", "1.2.0-10")), true);
  assert.equal(offersActivations(p("1760/16", "1.2.0-9")), false);
  assert.equal(offersActivations(p("1760/15U", "1.4.0")), true, "between the activations' threshold and the doors'");
  assert.equal(offersActivations(p("1760/31", "4.3.0_98")), true);
  assert.equal(offersActivations(p("1760/33", "4.3.0_97")), false);
  assert.equal(offersActivations(p("1760/16", "")), false);
  assert.equal(offersActivations(p("1083/83", "9.9.9")), false, "none outside the 1760 groups");
  assert.equal(offersActivations(p("1083/58A", "9.9.9")), false);
  assert.equal(offersActivations(p("9999", "99")), false);
  // A place that only receives calls: the app does not look it up, and grants it none of this.
  assert.equal(offersActivations(p("1060", "9.0", true)), false);
  assert.equal(offersActivations(p("1760/16", "1.6.0", true)), false);
});

const activationsJson = JSON.stringify([
  { id: 1, name: "A-007", trigger: "manual" },
  { id: 2, name: "Garden", trigger: "" },
]);
const activationsReply = (response: unknown) => ({
  type: "configuration_read_resp",
  result: 0,
  data: { response: [{ type: "activations", response }] },
});
/** A place that offers activations: the version its gateway or station gave at the start. */
const offering = (uidType: string, softwareVersion: string) => Object.assign(place(uidType), { softwareVersion });

test("parseActivations reads the list as the entrances are read: a JSON string inside (real gateways), or an object", () => {
  const asString = {
    result: 0,
    data: { response: [{ type: "residentDoors", response: doorsJson }, { type: "activations", response: activationsJson }] },
  };
  assert.deepEqual(parseActivations(asString, "p1"), [
    { placeId: "p1", id: 1, name: "A-007", trigger: "manual" },
    { placeId: "p1", id: 2, name: "Garden", trigger: "" },
  ]);
  assert.deepEqual(parseActivations(activationsReply(JSON.parse(activationsJson)), "p1"), parseActivations(asString, "p1"));
  assert.deepEqual(parseDoors(asString, "p1").length, 2, "and the entrances are still the entrances");
});

test("parseActivations: an empty list, an empty or missing response, or a shapeless reply is no activation", () => {
  for (const reply of [activationsReply("[]"), activationsReply(""), activationsReply(undefined), { result: 0 }, undefined])
    assert.deepEqual(parseActivations(reply, "p"), []);
});

test("parseActivations: an id written as text is that number; one with no whole number for an id, or listed twice, is left out", () => {
  const reply = activationsReply(
    JSON.stringify([
      { id: "3", name: "Gate light" },
      { name: "no id" },
      { id: 1.5, name: "half" },
      { id: "x", name: "text" },
      { id: 3, name: "again" },
      { id: 0, name: 7, trigger: null },
    ]),
  );
  assert.deepEqual(parseActivations(reply, "p"), [
    { placeId: "p", id: 3, name: "Gate light", trigger: "" },
    { placeId: "p", id: 0, name: "", trigger: "" },
  ]);
});

test("parseActivations: a list that is not JSON is an error, not an empty list", () => {
  assert.throws(() => parseActivations(activationsReply("[{"), "p"), SyntaxError);
});

test("listActivations: one configuration_read_req for the activations alone, to the gateway (Ipercom) or the station (2Voice)", async () => {
  const ip = gatewayOn(() => ({ status: 202, reply: activationsReply(activationsJson) }));
  assert.deepEqual((await ip.g.listActivations(offering("1060", "8.0"))).map((a) => `${a.placeId}:${a.id}`), ["dev-2:1", "dev-2:2"]);
  assert.deepEqual(ip.log(), [`get_gateway_sip_address_req>${OUT}`, `configuration_read_req>${gwUri("gw1")}`]);
  const request = ip.sent[1].body.data.request;
  assert.equal(request.length, 1);
  assert.equal(request[0].type, "activations");
  assert.ok(Number.isInteger(request[0].id));
  assert.equal(ip.sent[1].body.channel, 2);

  const tv = gatewayOn(() => ({ status: 202, reply: activationsReply("[]") }));
  assert.deepEqual(await tv.g.listActivations(offering("1760/16", "1.2.0-10")), []);
  assert.deepEqual(tv.log(), [`configuration_read_req>${OUT}`]);
});

test("a list's reply is judged as the app judges every reply: a refusal, an answer of another kind, or none fails it", async () => {
  const refused = gatewayOn(() => ({ status: 202, reply: { type: "configuration_read_resp", result: 11 } }));
  await assert.rejects(
    refused.g.listActivations(offering("1060", "8.0")),
    /^Error: list_activations failed: the place refused it: unsupported command$/,
  );
  const other = gatewayOn(() => ({ status: 202, reply: { type: "open_door_resp", result: 0 } }));
  await assert.rejects(other.g.listDoors(place("1060")), /^Error: list_doors failed: the place refused it: an answer of another kind/);
  const untyped = gatewayOn(() => ({ status: 202, reply: { result: 0, data: { response: [] } } }));
  await assert.rejects(untyped.g.listDoors(place("1060")), /an answer of another kind/);
  const silent = gatewayOn(() => ({ status: 202 }));
  await assert.rejects(silent.g.listActivations(offering("1060", "8.0")), /^Error: list_activations failed: no reply within 15 s$/);
  await assert.rejects(silent.g.listDoors(place("1060")), /^Error: list_doors failed: no reply within 15 s$/);
});

test("listActivations: nothing is asked of a place that does not offer activations, as the app checks before it asks", async () => {
  const { g, log } = gatewayOn(() => ({ status: 202, reply: activationsReply("[]") }));
  await assert.rejects(g.listActivations(place("1060")), /^Error: list_activations not sent: .*\(software not reported\)$/);
  const powerless = offering("1060", "9.0");
  powerless.receivesOnly = true;
  await assert.rejects(g.listActivations(powerless), /\(it only receives calls\)$/);
  assert.deepEqual(log(), []);
});

const ACTIVATED = { type: "activate_activation_by_id_resp", result: 0 };
const activations = (log: string[]) => log.filter((x) => x.startsWith("activate_activation_by_id_req"));

test("activate: one activate_activation_by_id_req naming it, to the place's gateway, or to a 2Voice station's OUTGOING account", async () => {
  const ip = gatewayOn(() => ({ status: 202, reply: ACTIVATED }));
  await ip.g.activate(5, offering("1060", "8.0"));
  assert.deepEqual(ip.log(), [`get_gateway_sip_address_req>${OUT}`, `activate_activation_by_id_req>${gwUri("gw1")}`]);
  assert.equal(ip.sent[1].body.activation_id, 5);
  assert.equal(ip.sent[1].body.channel, 2);
  assert.equal(ip.sent[1].body.response_uri, "sip:me@sip.urmet.com");

  const tv = gatewayOn(() => ({ status: 202, reply: ACTIVATED }));
  await tv.g.activate(0, offering("1760/31", "4.3.0_98"));
  assert.deepEqual(tv.log(), [`activate_activation_by_id_req>${OUT}`]);
  assert.equal(tv.sent[0].body.activation_id, 0);
});

test("activate: refused, answered with something else, or not answered: it fails, and it is not sent again", async () => {
  const refused = gatewayOn(() => ({ status: 202, reply: { type: "activate_activation_by_id_resp", result: 11 } }));
  await assert.rejects(refused.g.activate(5, offering("1060", "8.0")), /^Error: activation failed: the place refused it: unsupported command$/);
  assert.equal(activations(refused.log()).length, 1);

  const other = gatewayOn(() => ({ status: 202, reply: { type: "open_door_resp", result: 0 } }));
  await assert.rejects(other.g.activate(5, offering("1060", "8.0")), /activation failed: the place refused it: an answer of another kind/);
  assert.equal(activations(other.log()).length, 1);

  const silent = gatewayOn(() => ({ status: 202 }));
  await assert.rejects(
    silent.g.activate(5, offering("1060", "8.0")),
    /activation failed: no reply within 15 s \(the request was delivered, so it is not sent again\)/,
  );
  assert.equal(activations(silent.log()).length, 1);
});

test("activate: not delivered, it goes again only to a gateway that has moved, as every request does", async () => {
  const moved = gatewayOn((s) => (s.to === gwUri(moved.gateway.name) ? { status: 202, reply: ACTIVATED } : { status: 480 }));
  moved.gateway.version = "8.1";
  const p = place("1060");
  await moved.g.resolveGateway(p);
  moved.gateway.name = "gw2";
  await moved.g.activate(5, p);
  assert.deepEqual(moved.log(), [
    `get_gateway_sip_address_req>${OUT}`,
    `activate_activation_by_id_req>${gwUri("gw1")}`,
    `get_gateway_sip_address_req>${OUT}`,
    `activate_activation_by_id_req>${gwUri("gw2")}`,
  ]);
  assert.equal(moved.sent[3].id, moved.sent[1].id, "the same request, not a new one");

  const stuck = gatewayOn(() => ({ status: 480 }));
  await assert.rejects(stuck.g.activate(5, offering("1060", "8.0")), /still sip:gw1@sip\.urmet\.com.*not sent again/);
  assert.equal(activations(stuck.log()).length, 1);
});

test("activate: nothing is sent to a place that no longer offers activations, which the app checks at every press", async () => {
  const { g, log } = gatewayOn(() => ({ status: 202, reply: ACTIVATED }));
  // Its gateway's last answer did not say its version.
  await assert.rejects(
    g.activate(5, place("1060")),
    /^Error: activation not sent: the app offers no activations at this place now \(software not reported\)$/,
  );
  // The cloud has since listed it as one that only receives calls.
  const powerless = offering("1760/16", "1.6.0");
  powerless.receivesOnly = true;
  await assert.rejects(g.activate(5, powerless), /now \(it only receives calls\)$/);
  assert.deepEqual(log(), []);
});

test("the place's software version is what its last answer says: the gateway lookup's (uptk_version), a station's firmware", async () => {
  const { g, gateway } = gatewayOn((s) =>
    s.type === "get_fw_upgrade_status_req" ? { status: 202, reply: { fw_version: "1.2.0-10" } } : { status: 202 },
  );
  const ip = place("1060");
  assert.equal(ip.softwareVersion, "", "unknown until the place says it");
  gateway.version = "8.4.1";
  await g.resolveGateway(ip);
  assert.equal(ip.softwareVersion, "8.4.1");
  assert.equal(offersActivations(ip), true);
  gateway.version = 10; // a number is read as its text
  await g.resolveGateway(ip, true);
  assert.equal(ip.softwareVersion, "10");
  gateway.version = undefined; // an answer without one: the app then grants nothing that depends on it
  await g.resolveGateway(ip, true);
  assert.equal(ip.softwareVersion, "");
  assert.equal(offersActivations(ip), false);

  const tv = place("1760/16");
  assert.equal(await g.twoVoiceFirmware(tv), "1.2.0-10");
  assert.equal(tv.softwareVersion, "1.2.0-10");
  assert.equal(offersActivations(tv), true);
});

test("the gateway a place names stays out of the log from then on, as the place's own accounts do", async () => {
  const { g, gateway } = gatewayOn(() => ({ status: 480 }));
  gateway.name = "ugw5d1e0b7c93a2f4e601";
  await g.resolveGateway(place("1060"));
  assert.equal(fitForLog("To: <sip:ugw5d1e0b7c93a2f4e601@sip.urmet.com>"), "To: <sip:<gateway account>@sip.urmet.com>");
});
