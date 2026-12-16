import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, connect, type AddressInfo } from "node:net";
import { reasonOf, sanitize, sipUri, stableUuid, stationHelperUuid } from "./util.js";

test("what went wrong is said in words, also for a failure that gathers others and has no message", () => {
  assert.equal(reasonOf(new Error("no reply within 15 s")), "no reply within 15 s");
  const refused = (where: string) => Object.assign(new Error(`connect ECONNREFUSED ${where}`), { code: "ECONNREFUSED" });
  // Node's own for a name with two addresses that both refuse: the message is empty, theirs are not.
  const both = Object.assign(new AggregateError([refused("::1:5061"), refused("127.0.0.1:5061")]), { code: "ECONNREFUSED" });
  assert.equal(both.message, "");
  assert.equal(reasonOf(both), "connect ECONNREFUSED ::1:5061; connect ECONNREFUSED 127.0.0.1:5061");
  assert.equal(reasonOf(Object.assign(new AggregateError([]), { code: "ETIMEDOUT" })), "ETIMEDOUT", "else its code");
  assert.equal(reasonOf(new AggregateError([])), "AggregateError", "else what it is");
  assert.equal(reasonOf("a string"), "a string");
});

test("a real refused connection, to a name with one address or two, is never an empty reason", async () => {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((r) => server.close(() => r())); // nothing listens there now
  const error = await new Promise<unknown>((resolve) => connect({ host: "localhost", port }).on("error", resolve));
  assert.match(reasonOf(error), /ECONNREFUSED/);
});

test("sanitize keeps [A-Za-z0-9_] and replaces the rest", () => {
  assert.equal(sanitize("urmet_ab-12.x@y z"), "urmet_ab_12_x_y_z");
  assert.equal(sanitize(""), "");
});

// A gateway may answer with or without the scheme; either way the URI carries it exactly once.
test("sipUri adds the scheme only when the address lacks one", () => {
  assert.equal(sipUri("1060abc@sip.urmet.com"), "sip:1060abc@sip.urmet.com");
  assert.equal(sipUri("sip:1060abc@sip.urmet.com"), "sip:1060abc@sip.urmet.com");
  assert.equal(sipUri("SIPS:1060abc@sip.urmet.com"), "SIPS:1060abc@sip.urmet.com");
  assert.equal(sipUri(" sip:1060abc@sip.urmet.com "), "sip:1060abc@sip.urmet.com");
});

test("stableUuid is deterministic and RFC 4122 shaped", () => {
  const a = stableUuid("x");
  assert.equal(a, stableUuid("x"));
  assert.notEqual(a, stableUuid("y"));
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

// These seeds ARE the registrar identity of the running helpers (a changed value means a restart
// adds a binding instead of replacing it, the 1.0.5 bug). Pin the exact outputs.
test("stableUuid seeds used on the wire are pinned", () => {
  assert.equal(stableUuid("urmet-callme:user"), "b2dfa53e-af12-2e1e-0143-5ed0706ad4d0");
  assert.equal(
    stableUuid("urmet-opendoor:user:place1"),
    "06a3a7f5-2773-e405-7224-d551a6e52c24",
  );
  assert.equal(stationHelperUuid("user", "place1"), "06a3a7f5-2773-e405-7224-d551a6e52c24", "the station helper's");
  // The recv seeds (video.ts: the shared account B; the former video2voice.ts: channel account + place) used to
  // go through a duplicate of this function in video.ts; same recipe, so the same bindings.
  assert.equal(stableUuid("urmet-recv:userB"), "f86eb632-e31d-57c9-b963-5270befc26cb");
  assert.equal(stableUuid("urmet-recv:user:place1"), "0bf72356-9f74-9992-222f-807a54ae0dd3");
});
