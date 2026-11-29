import { test } from "node:test";
import assert from "node:assert/strict";
import { IpercomGateway, parseDoors } from "./ipercom.js";
import { compareVersions, familyOf, Place, twoVoiceDoorRequests, twoVoiceGroupOf } from "./place.js";
import type { SipClient } from "./sipClient.js";

function makePlace(overrides: Partial<Place> = {}): Place {
  const p = new Place(
    {
      channel_number: "1",
      channel_id: "chan1",
      credentials: "pw123",
      out_credentials_username: "out1",
      uid_type: "1760/16",
    },
    "sip.urmet.com",
  );
  return Object.assign(p, overrides);
}

function fakeSip(sendCallme: SipClient["sendCallme"]): () => SipClient {
  return () => ({ sendCallme }) as unknown as SipClient;
}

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

test("open() sends straight to place.localIp and never touches the cloud when it succeeds", async () => {
  let localCalls = 0;
  let cloudCalls = 0;
  const gw = new IpercomGateway(
    fakeSip(async () => {
      cloudCalls++;
      return { status: 200, reply: { result: 0 } };
    }),
    () => "sip:instance@sip.urmet.com",
    async (host, port, from, to, body: any) => {
      localCalls++;
      assert.equal(host, "192.168.0.50");
      assert.equal(port, 5060);
      assert.equal(from, "sip:instance@sip.urmet.com");
      assert.equal(to, "sip:out1@sip.urmet.com");
      assert.equal(body.type, "open_door_req");
      assert.equal(body.door_type, "gate");
      assert.equal(body.door_id, 0);
      return 200;
    },
  );
  const reply = await gw.open(0, "gate", makePlace({ localIp: "192.168.0.50" }));
  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 0);
  assert.deepEqual(reply, { result: 0, local: true });
});

test("open() falls back to the cloud path when the local send fails", async () => {
  let cloudCalls = 0;
  const gw = new IpercomGateway(
    fakeSip(async () => {
      cloudCalls++;
      return { status: 200, reply: { result: 0 } };
    }),
    () => "sip:instance@sip.urmet.com",
    async () => {
      throw new Error("ECONNREFUSED");
    },
  );
  const reply = await gw.open(0, "gate", makePlace({ localIp: "192.168.0.50" }));
  assert.equal(cloudCalls, 1);
  assert.equal(reply.result, 0);
});

test("open() falls back to the cloud path when the device answers a non-2xx locally", async () => {
  let cloudCalls = 0;
  const gw = new IpercomGateway(
    fakeSip(async () => {
      cloudCalls++;
      return { status: 200, reply: { result: 0 } };
    }),
    () => "sip:instance@sip.urmet.com",
    async () => 403,
  );
  const reply = await gw.open(0, "gate", makePlace({ localIp: "192.168.0.50" }));
  assert.equal(cloudCalls, 1);
  assert.equal(reply.result, 0);
});

test("open() uses the cloud path directly when no localIp is configured (unchanged default)", async () => {
  let localCalls = 0;
  let cloudCalls = 0;
  const gw = new IpercomGateway(
    fakeSip(async () => {
      cloudCalls++;
      return { status: 200, reply: { result: 0 } };
    }),
    () => "sip:instance@sip.urmet.com",
    async () => {
      localCalls++;
      return 200;
    },
  );
  await gw.open(0, "door", makePlace());
  assert.equal(localCalls, 0);
  assert.equal(cloudCalls, 1);
});
