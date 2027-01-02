import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import * as tls from "node:tls";
import {
  callerName,
  headerValues,
  hostPort,
  MAX_BODY,
  MAX_HEAD,
  MAX_INVITES,
  SipClient,
  SipSocket,
  subjectCaller,
  uriUser,
  type SipBinding,
} from "./sipClient.js";
import { keepAccountOutOfLogs, setLevel } from "./logger.js";
import { stableUuid } from "./util.js";

test("subjectCaller reads the calling device from the Subject header", () => {
  const subj = (from: object) =>
    JSON.stringify({ type: "standard_call", from, to: { type: "mobile" } });
  assert.deepEqual(subjectCaller({ subject: subj({ type: "callingstation_caller", id: "mcp" }) }), {
    id: "mcp",
    type: "callingstation_caller",
    alias: undefined,
  });
  assert.equal(subjectCaller({ s: subj({ id: "mcs" }) }).id, "mcs", "compact header form");
  assert.equal(subjectCaller({ subject: subj({ id: "" }) }).id, undefined, "empty id is no id");
  assert.equal(subjectCaller({ subject: subj({ alias: "Gate" }) }).alias, "Gate");
  assert.deepEqual(subjectCaller({}), {});
  assert.deepEqual(subjectCaller({ subject: "Doorbell" }), {}, "not JSON");
  assert.deepEqual(subjectCaller({ subject: "null" }), {});
  assert.deepEqual(subjectCaller({ subject: '{"from":"x"}' }), {});
});

test("callerName formats display name + uri", () => {
  assert.equal(
    callerName('"Panel 1" <sip:cfw_abc@sip.urmet.com>;tag=1'),
    "Panel 1 (sip:cfw_abc@sip.urmet.com)",
  );
  assert.equal(callerName("<sip:x@h>"), "sip:x@h");
  assert.equal(callerName("sip:x@h"), "sip:x@h");
});

test("uriUser extracts the user part, ignoring params", () => {
  assert.equal(uriUser('"Panel" <sip:00_1E_E0_03_38_F8@sip.urmet.com;transport=tls>'), "00_1E_E0_03_38_F8");
  assert.equal(uriUser("<SIP:abc@h>"), "abc");
  assert.equal(uriUser("nonsense"), "");
});

/** An in-memory stand-in for the TLS socket: records what the client writes, lets the test push
 *  inbound bytes, and parses the client's requests so a reply can echo their Via branch. */
class FakeSocket extends EventEmitter implements SipSocket {
  destroyed = false;
  localAddress = "10.0.0.2";
  localPort = 40000;
  written: string[] = [];
  write(d: string | Buffer) {
    this.written.push(d.toString());
    return true;
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
  setTimeout() {}
  /** The last SIP request written (keepalive CRLFs skipped), split into start line + headers. */
  lastRequest(): { start: string; headers: Record<string, string>; body: string } {
    const raw = [...this.written].reverse().find((w) => !/^\r\n\r\n$/.test(w))!;
    const [head, body = ""] = raw.split("\r\n\r\n");
    const [start, ...lines] = head.split("\r\n");
    const headers: Record<string, string> = {};
    for (const l of lines) {
      const i = l.indexOf(":");
      headers[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim();
    }
    return { start, headers, body };
  }
  /** Feed a response to the last request, echoing its Via (with Flexisip's NAT annotations). */
  reply(status: number, reason: string, extra: string[] = [], body = "", received = "203.0.113.9") {
    const req = this.lastRequest();
    const via = req.headers["via"] + `;received=${received};rport=51000`;
    const msg =
      [
        `SIP/2.0 ${status} ${reason}`,
        `Via: ${via}`,
        `From: ${req.headers["from"]}`,
        `To: ${req.headers["to"]};tag=srv`,
        `Call-ID: ${req.headers["call-id"]}`,
        `CSeq: ${req.headers["cseq"]}`,
        ...extra,
        `Content-Length: ${Buffer.byteLength(body)}`,
      ].join("\r\n") +
      "\r\n\r\n" +
      body;
    this.emit("data", Buffer.from(msg));
  }
  /** Feed an inbound request (MESSAGE / INVITE / CANCEL) from the proxy. */
  request(method: string, callId: string, extra: string[] = [], body = "") {
    const msg =
      [
        `${method} sip:chan@10.0.0.2:40000 SIP/2.0`,
        `Via: SIP/2.0/TLS 198.51.100.1:5061;branch=z9hG4bK-proxy-${method}`,
        `Record-Route: <sip:198.51.100.1:5061;transport=tls;lr>`,
        `From: "Panel" <sip:1.2_@sip.urmet.com>;tag=p1`,
        `To: <sip:chan@sip.urmet.com>`,
        `Call-ID: ${callId}`,
        `CSeq: 1 ${method}`,
        ...extra,
        `Content-Length: ${Buffer.byteLength(body)}`,
      ].join("\r\n") +
      "\r\n\r\n" +
      body;
    this.emit("data", Buffer.from(msg));
  }
}

test("a server that takes the connection and never answers the TLS handshake fails the connect at its deadline", { timeout: 5000 }, async () => {
  // Otherwise the connect stays pending for ever, and the start's attempt or the maintenance pass waits on it.
  // Every handle of the test is unref'd, so that a connect that never settles fails the test at its
  // timeout instead of keeping the run alive.
  const held: Socket[] = [];
  const server = createServer((s) => {
    held.push(s);
    s.unref();
    s.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  const { port } = server.address() as AddressInfo;
  try {
    const sip = new SipClient(
      "127.0.0.1",
      port,
      "chan",
      "pw",
      "sip.urmet.com",
      "tls",
      (host, p, onConnect) => tls.connect({ host, port: p }, onConnect).unref(),
      300,
    );
    const t0 = Date.now();
    await assert.rejects(sip.connect(), /^Error: no TLS connection to 127\.0\.0\.1:\d+ within 0\.3 s$/);
    assert.ok(Date.now() - t0 < 2000, "at its deadline");
  } finally {
    for (const s of held) s.destroy();
    server.close();
  }
});

test("an IPv6 address is written in brackets wherever the client writes its own (RFC 3261), and so it reaches the log", async () => {
  // Unbracketed, its colons ran into the port's: a Via and a Contact no SIP parser reads as meant, and
  // a log line whose public address the log's filter could not find.
  const sock = new FakeSocket();
  sock.localAddress = "2a02:8308:a002:1f00:8d3c:51a2:9b0e:4c11";
  const sip = new SipClient("sip.urmet.com", 5061, "chan", "pw", "sip.urmet.com", "tls", (_h, _p, onConnect) => {
    setImmediate(onConnect);
    return sock;
  });
  await sip.connect();
  const reg = sip.register(3600);
  await new Promise((r) => setImmediate(r));
  let req = sock.lastRequest();
  assert.match(req.headers["via"], /^SIP\/2\.0\/TLS \[2a02:8308:a002:1f00:8d3c:51a2:9b0e:4c11\]:40000;branch=z9hG4bK[0-9a-f]+;rport$/);
  assert.match(req.headers["contact"], /^<sip:chan@\[2a02:8308:a002:1f00:8d3c:51a2:9b0e:4c11\]:40000;transport=tls>;/);
  // The public mapping the registrar reports (received=, never bracketed in a Via) is written the same way.
  sock.reply(200, "OK", [], "", "2a02:8308:a002:1f00::9");
  assert.equal(await reg, 200);
  const send = sip.sendCallme("sip:gw@sip.urmet.com", { id: 1, type: "x" }, false);
  await new Promise((r) => setImmediate(r));
  req = sock.lastRequest();
  assert.equal(req.headers["contact"], "<sip:chan@[2a02:8308:a002:1f00::9]:51000;transport=tls>");
  sock.reply(202, "Accepted");
  await send;
});

test("hostPort brackets an IPv6 address once, and leaves an IPv4 address and a name as they are", () => {
  assert.equal(hostPort("10.0.0.2", 40000), "10.0.0.2:40000");
  assert.equal(hostPort("sip.urmet.com", 5061), "sip.urmet.com:5061");
  assert.equal(hostPort("2a02:8308::9", 51000), "[2a02:8308::9]:51000");
  assert.equal(hostPort("[2a02:8308::9]", 51000), "[2a02:8308::9]:51000");
});

async function connected() {
  const sock = new FakeSocket();
  const sip = new SipClient("sip.urmet.com", 5061, "chan", "pw", "sip.urmet.com", "tls", (_h, _p, onConnect) => {
    setImmediate(onConnect);
    return sock;
  });
  await sip.connect();
  return { sock, sip };
}

test("REGISTER carries the stable instance id, answers the 407 with a digest, learns the public mapping and the granted expiry", async () => {
  const { sock, sip } = await connected();
  const uuid = stableUuid("urmet-callme:chan");
  const reg = sip.register(3600);
  await new Promise((r) => setImmediate(r));
  let req = sock.lastRequest();
  assert.equal(req.start, "REGISTER sip:sip.urmet.com;transport=tls SIP/2.0");
  assert.match(req.headers["contact"], new RegExp(`^<sip:chan@10\\.0\\.0\\.2:40000;transport=tls>;\\+sip\\.instance="<urn:uuid:${uuid}>";reg-id=1$`));
  assert.equal(req.headers["expires"], "3600");
  assert.equal(req.headers["user-agent"], "UrmetCallForwarding-Android");
  // Flexisip challenges every request, even on the registered connection.
  sock.reply(407, "Proxy Authentication Required", [
    'Proxy-Authenticate: Digest realm="sip.urmet.com", nonce="abc", qop="auth", algorithm=MD5',
  ]);
  await new Promise((r) => setImmediate(r));
  req = sock.lastRequest();
  assert.equal(req.start, "REGISTER sip:sip.urmet.com;transport=tls SIP/2.0");
  assert.match(req.headers["proxy-authorization"], /^Digest username="chan", realm="sip\.urmet\.com", nonce="abc", uri="sip:sip\.urmet\.com;transport=tls", response="[0-9a-f]{32}", algorithm=MD5, qop=auth, nc=00000001, cnonce="[0-9a-f]+"$/);
  // The 200 lists every binding on the account: ours (capped to 600 s) plus a phone with push params
  // and a wired call-forwarding device whose instance node is its MAC.
  sock.reply(200, "OK", [
    `Contact: <sip:chan@203.0.113.9:51000;transport=tls>;+sip.instance="<urn:uuid:${uuid}>";expires=600`,
    `Contact: <sip:chan@1.2.3.4:5060;pn-provider=fcm;pn-prid=x>;+sip.instance="<urn:uuid:11111111-2222-3333-4444-555555555555>";expires=3600`,
    `Contact: <sip:chan@5.6.7.8:5060>;+sip.instance="<urn:uuid:aaaaaaaa-bbbb-cccc-dddd-001ee00338f8>";expires=3600`,
  ]);
  assert.equal(await reg, 200);
  assert.deepEqual(sip.bindings(), [
    { contact: "sip:chan@1.2.3.4:5060;pn-provider=fcm;pn-prid=x", instanceId: "11111111-2222-3333-4444-555555555555", push: true },
    { contact: "sip:chan@5.6.7.8:5060", instanceId: "aaaaaaaa-bbbb-cccc-dddd-001ee00338f8", push: false },
  ]);
  assert.equal(sip.dueForReregister(), false); // just registered; half of 600 s not elapsed
  // Later requests advertise the public mapping Flexisip reported, not the LAN address.
  const send = sip.sendCallme("sip:gw@sip.urmet.com", { id: 1, type: "x" }, false);
  await new Promise((r) => setImmediate(r));
  req = sock.lastRequest();
  assert.equal(req.start, "MESSAGE sip:gw@sip.urmet.com SIP/2.0");
  assert.equal(req.headers["contact"], "<sip:chan@203.0.113.9:51000;transport=tls>");
  assert.equal(req.headers["content-type"], "text/plain");
  assert.equal(req.body, '{"id":1,"type":"x"}');
  sock.reply(202, "Accepted");
  assert.equal((await send).status, 202);
});

test("a REGISTER's reply goes into the log once its bindings were read (onBindings); a compact Contact is read as one", async (t) => {
  const logged = t.mock.method(console, "log", () => {});
  setLevel("debug");
  t.after(() => setLevel("info"));
  const { sock, sip } = await connected();
  const uuid = stableUuid("urmet-callme:chan");
  const seen: SipBinding[][] = [];
  sip.onBindings = (bindings) => {
    seen.push(bindings);
    keepAccountOutOfLogs("00_1E_E0_0A_0B_0C", "<test OUT account>"); // as the station discovery learns it
  };
  const reg = sip.register(3600);
  await new Promise((r) => setImmediate(r));
  sock.reply(200, "OK", [
    `m: <sip:chan@203.0.113.9:51000;transport=tls>;+sip.instance="<urn:uuid:${uuid}>";expires=600`,
    `m : <sip:chan@5.6.7.8:5060>;+sip.instance="<urn:uuid:aaaaaaaa-bbbb-cccc-dddd-001ee00a0b0c>";expires=3600`,
  ]);
  assert.equal(await reg, 200);
  const other = { contact: "sip:chan@5.6.7.8:5060", instanceId: "aaaaaaaa-bbbb-cccc-dddd-001ee00a0b0c", push: false };
  assert.deepEqual(sip.bindings(), [other]);
  assert.deepEqual(seen, [[other]]);
  await new Promise((r) => setImmediate(r)); // the reply's turn in the log
  const lines = logged.mock.calls.map((c) => String(c.arguments[0]));
  assert.ok(lines.some((l) => l.includes("registered (granted expires 600s)")), "the expiry of our own compact binding");
  const dump = lines.find((l) => l.includes("<<< RAW inbound:") && l.includes("SIP/2.0 200 OK"));
  assert.ok(dump, lines.join("\n"));
  assert.doesNotMatch(dump!, /001ee00a0b0c/i);
  assert.ok(dump!.includes("dddd-<test OUT account>>"), dump);
});

test("an inbound request goes into the log once it was read: the station an introduction names is not in it", async (t) => {
  const logged = t.mock.method(console, "log", () => {});
  setLevel("debug");
  t.after(() => setLevel("info"));
  const { sock, sip } = await connected();
  sip.onIntroduction = ({ mac }) => keepAccountOutOfLogs(mac.replace(/:/g, "_"), "<intro OUT account>");
  sock.request("MESSAGE", "intro-1", [], JSON.stringify({ type: "introduction_resp", mac: "00:1E:E0:0D:0E:0F", name: "Hall" }));
  const lines = logged.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes("<<< "));
  assert.equal(lines.length, 1, lines.join("\n"));
  for (const line of lines) {
    assert.doesNotMatch(line, /0D[:_]?0E[:_]?0F/i);
    assert.ok(line.includes('"mac":"<intro OUT account>"'), line);
  }
});

test("a MESSAGE is in the log whole, never cut short: an account cut in two is no longer matched", async (t) => {
  const logged = t.mock.method(console, "log", () => {});
  setLevel("debug");
  t.after(() => setLevel("info"));
  const { sock, sip } = await connected();
  sip.onIntroduction = ({ mac }) => keepAccountOutOfLogs(mac.replace(/:/g, "_"), "<cut OUT account>");
  // The MAC across the 160th character, where a shortened line of the message used to end:
  // 36 characters before the name, 9 after it, 11 of the MAC.
  const name = "x".repeat(160 - 36 - 9 - 11);
  const intro = JSON.stringify({ type: "introduction_resp", name, mac: "00:1E:E0:1A:2B:3C" });
  assert.equal(intro.indexOf("00:1E:E0:1A") + 11, 160);
  sock.request("MESSAGE", "intro-cut", [], intro);
  // One a media helper hands on: the gateway's reply to a camera request, sent to the camera account.
  keepAccountOutOfLogs("00_1E_E0_4D_5E_6F", "<cut device account>");
  const reply = JSON.stringify({ id: 4242, type: "call_device_resp", result: 0, note: "y".repeat(88), from: "00_1E_E0_4D_5E_6F" });
  assert.ok(reply.indexOf("00_1E_E0_4D") < 160 && reply.indexOf("00_1E_E0_4D") + 17 > 160);
  sip.acceptReply(reply);
  const lines = logged.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes("<<< "));
  assert.equal(lines.length, 2, lines.join("\n"));
  for (const line of lines) assert.doesNotMatch(line, /E0[:_]?1A|E0[:_]?4D/i, line);
  assert.ok(lines[0].includes('"mac":"<cut OUT account>"'), lines[0]);
  assert.ok(lines[1].includes('"from":"<cut device account>"'), lines[1]);
});

test("a MESSAGE reply is correlated by body id, inbound MESSAGEs are acked, keepalives are skipped", async () => {
  const { sock, sip } = await connected();
  const pending = sip.sendCallme("sip:gw@sip.urmet.com", { id: 42, type: "open_door_req" }, true, 1000);
  await new Promise((r) => setImmediate(r));
  sock.reply(202, "Accepted");
  // Keepalive CRLFs from the proxy, then the gateway's reply as a separate inbound MESSAGE (plus an
  // unrelated one that must not resolve ours).
  sock.emit("data", Buffer.from("\r\n\r\n"));
  sock.request("MESSAGE", "m1", ["Content-Type: text/plain"], JSON.stringify({ id: 7, type: "noise" }));
  sock.request("MESSAGE", "m2", ["Content-Type: text/plain"], JSON.stringify({ id: 42, type: "open_door_resp", result: 0 }));
  const { status, reply } = await pending;
  assert.equal(status, 202);
  assert.deepEqual(reply, { id: 42, type: "open_door_resp", result: 0 });
  // Both inbound MESSAGEs were answered 200 on the same connection, echoing Via + Record-Route.
  const acks = sock.written.filter((w) => w.startsWith("SIP/2.0 200 OK"));
  assert.equal(acks.length, 2);
  assert.match(acks[0], /Via: SIP\/2.0\/TLS 198\.51\.100\.1:5061;branch=z9hG4bK-proxy-MESSAGE/);
  assert.match(acks[0], /Record-Route: <sip:198\.51\.100\.1:5061;transport=tls;lr>/);
  assert.match(acks[0], /Call-ID: m1/);
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GW = "sip:gw@sip.urmet.com";

test("sendRequest is done at the delivery; its reply is read when it comes, and has its time from the delivery", async () => {
  const { sock, sip } = await connected();
  const sending = sip.sendRequest(GW, { id: 7, type: "call_device_req" }, 80);
  await wait(60); // the proxy takes its time over the request...
  sock.reply(202, "Accepted");
  const { status, reply } = await sending;
  assert.equal(status, 202);
  await wait(50); // ...110 ms after it was sent, 50 after it was delivered: the reply is still in time
  sock.request("MESSAGE", "m1", ["Content-Type: text/plain"], JSON.stringify({ id: 7, type: "call_device_resp", result: 4 }));
  assert.deepEqual(await reply, { id: 7, type: "call_device_resp", result: 4 });
});

test("a reply that does not come in its time is null; one that comes after that is nobody's", async () => {
  const { sock, sip } = await connected();
  const sending = sip.sendRequest(GW, { id: 8, type: "call_device_req" }, 30);
  await tick();
  sock.reply(202, "Accepted");
  const { reply } = await sending;
  assert.equal(await reply, null);
  sock.request("MESSAGE", "m1", ["Content-Type: text/plain"], JSON.stringify({ id: 8, type: "call_device_resp", result: 0 }));
  await tick();
  assert.equal(await reply, null);
});

test("a request that was not delivered has no reply to wait for", async () => {
  const { sock, sip } = await connected();
  const sending = sip.sendRequest(GW, { id: 9, type: "call_device_req" }, 60000);
  await tick();
  sock.reply(404, "Not Found");
  const { status, reply } = await sending;
  assert.equal(status, 404);
  assert.equal(await reply, null); // at once, not after the minute given
});

test("a reply can overtake its request's own 2xx, and one that reached another account is matched too (acceptReply)", async () => {
  const { sock, sip } = await connected();
  const first = sip.sendRequest(GW, { id: 10, type: "x_req" });
  await tick();
  sock.request("MESSAGE", "m1", ["Content-Type: text/plain"], JSON.stringify({ id: 10, type: "x_resp", result: 0 }));
  sock.reply(202, "Accepted");
  assert.deepEqual(await (await first).reply, { id: 10, type: "x_resp", result: 0 });

  // The camera account's messages come by way of the media helper, as text.
  const second = sip.sendRequest(GW, { id: 11, type: "call_device_req" });
  await tick();
  sock.reply(202, "Accepted");
  const { reply } = await second;
  sip.acceptReply("not JSON at all"); // whatever a stranger sends that account
  sip.acceptReply(JSON.stringify({ id: 12, type: "call_device_resp", result: 0 })); // not this request's
  sip.acceptReply(JSON.stringify({ id: 11, type: "call_device_resp", result: 5 }));
  assert.deepEqual(await reply, { id: 11, type: "call_device_resp", result: 5 });
});

test("a message whose body is JSON but no object is nobody's, and ends nothing", async () => {
  // Anybody can send an account a MESSAGE, and it is read in the socket's data handler: a throw
  // there ended the add-on.
  const { sock, sip } = await connected();
  const intros: { mac: string; name: string }[] = [];
  sip.onIntroduction = (info) => intros.push(info);
  const sending = sip.sendRequest(GW, { id: 13, type: "call_device_req" });
  await tick();
  sock.reply(202, "Accepted");
  const { reply } = await sending;
  for (const body of ["null", "13", '"text"', "[13]", "true"]) {
    sock.request("MESSAGE", `m-${body}`, ["Content-Type: text/plain"], body);
    sip.acceptReply(body);
  }
  sock.request("MESSAGE", "m-id", ["Content-Type: text/plain"], JSON.stringify({ id: "13", type: "call_device_resp" }));
  // an introduction whose fields are not text: read as none
  sock.request("MESSAGE", "m-intro", ["Content-Type: text/plain"], JSON.stringify({ type: "introduction_resp", mac: 5, name: ["x"] }));
  assert.deepEqual(intros, [{ mac: "", name: "" }]);
  sock.request("MESSAGE", "m-ok", ["Content-Type: text/plain"], JSON.stringify({ id: 13, type: "call_device_resp", result: 0 }));
  assert.deepEqual(await reply, { id: 13, type: "call_device_resp", result: 0 });
  // each was answered, as any MESSAGE is
  assert.equal(sock.written.filter((w) => w.startsWith("SIP/2.0 200 OK")).length, 8);
});

test("an inbound INVITE rings (100 + 180), fires onInvite, and is released 487 on CANCEL", async () => {
  const { sock, sip } = await connected();
  const rings: { from: string; callId: string }[] = [];
  sip.onInvite = ({ headers, callId }) => rings.push({ from: headers["from"], callId });
  sock.request("INVITE", "c1", ["Content-Type: application/sdp"], "v=0\r\n");
  assert.deepEqual(rings, [{ from: '"Panel" <sip:1.2_@sip.urmet.com>;tag=p1', callId: "c1" }]);
  const sent = sock.written.filter((w) => w.startsWith("SIP/2.0"));
  assert.match(sent[0], /^SIP\/2.0 100 Trying/);
  assert.match(sent[1], /^SIP\/2.0 180 Ringing/);
  assert.match(sent[1], /To: <sip:chan@sip\.urmet\.com>;tag=\w+/); // we add a To tag on the 180
  assert.equal(sent.length, 2); // never a 200: no media stack here
  sock.request("CANCEL", "c1");
  const after = sock.written.filter((w) => w.startsWith("SIP/2.0")).slice(2);
  assert.match(after[0], /^SIP\/2.0 200 OK/); // to the CANCEL
  assert.match(after[1], /^SIP\/2.0 487 Request Terminated/); // to the INVITE, same To tag
  assert.match(after[1], /CSeq: 1 INVITE/);
});

test("an inbound call's end is told: its CANCEL, a BYE, or the close of the connection it came on, and only that one's", async () => {
  const socks: FakeSocket[] = [];
  const sip = new SipClient("sip.urmet.com", 5061, "chan", "pw", "sip.urmet.com", "tls", (_h, _p, onConnect) => {
    const s = new FakeSocket();
    socks.push(s);
    setImmediate(onConnect);
    return s;
  });
  await sip.connect();
  const ends: string[] = [];
  sip.onInvite = () => {};
  sip.onCallEnd = ({ callId, how }) => void ends.push(`${callId} ${how}`);
  const [first] = socks;
  first.request("INVITE", "c1");
  first.request("CANCEL", "c1");
  first.request("INVITE", "c2");
  first.request("BYE", "c2");
  first.request("CANCEL", "c0"); // a call no longer remembered (MAX_INVITES) still ends: the handler matches
  first.request("INVITE", "c3");
  first.request("INVITE", "c4");
  assert.deepEqual(ends, ["c1 canceled", "c2 ended", "c0 canceled"]);
  // A new connection while the old one is still being torn down: the old one's close ends its own
  // calls, not the new one's.
  await sip.connect();
  socks[1].request("INVITE", "c5");
  first.destroy();
  assert.deepEqual(ends.slice(3), ["c3 connection closed", "c4 connection closed"]);
  sip.close();
  assert.deepEqual(ends.slice(5), ["c5 connection closed"]);
  assert.equal(ends.length, 6, "each call ended once");
});

test("an onCallEnd that throws does not break the SIP processing", async () => {
  const { sock, sip } = await connected();
  sip.onCallEnd = () => {
    throw new Error("the broker is away");
  };
  sock.request("INVITE", "c1");
  sock.request("CANCEL", "c1");
  const sent = sock.written.filter((w) => w.startsWith("SIP/2.0")).map((w) => w.split("\r\n")[0]);
  assert.deepEqual(sent, ["SIP/2.0 100 Trying", "SIP/2.0 180 Ringing", "SIP/2.0 200 OK", "SIP/2.0 487 Request Terminated"]);
  sock.request("OPTIONS", "o1");
  assert.equal(sock.written.filter((w) => w.startsWith("SIP/2.0 200 OK")).length, 2, "the next request is answered");
});

test("alive() is a pure probe and keepalive() writes the CRLF only while alive", async () => {
  const { sock, sip } = await connected();
  assert.equal(sip.alive(), true);
  sip.keepalive();
  assert.deepEqual(sock.written, ["\r\n\r\n"]);
  sock.destroy(); // the remote closed the connection
  assert.equal(sip.alive(), false);
  sip.keepalive();
  assert.equal(sock.written.length, 1); // nothing written to a dead socket
  assert.equal(sip.dueForReregister(), true); // never registered on this client
});

// ---- the login challenge ------------------------------------------------------------------------

const tick = () => new Promise((r) => setImmediate(r));
/** The fields of a credentials header. */
const fieldsOf = (value: string): Record<string, string> =>
  Object.fromEntries([...value.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g)].map((m) => [m[1], m[2] ?? m[3]]));
/** What a server works out to check a digest answer (RFC 7616 3.4.1). */
function serverSide(hashName: string, a: Record<string, string>, password: string, method: string): string {
  const hash = (x: string) => createHash(hashName).update(x).digest("hex");
  const ha1 = hash(`${a.username}:${a.realm}:${password}`);
  const ha2 = hash(`${method}:${a.uri}`);
  return a.qop ? hash(`${ha1}:${a.nonce}:${a.nc}:${a.cnonce}:${a.qop}:${ha2}`) : hash(`${ha1}:${a.nonce}:${ha2}`);
}

test("headerValues gives every value of a header, top to bottom, whatever its case", () => {
  const head = ["SIP/2.0 401 Unauthorized", "WWW-Authenticate: Digest a", "Via: x", "www-authenticate:Digest b", "To: <sip:a@b>"].join("\r\n");
  assert.deepEqual(headerValues(head, "www-authenticate"), ["Digest a", "Digest b"]);
  assert.deepEqual(headerValues(head, "proxy-authenticate"), []);
});

test("of several challenges the topmost one this client has the algorithm for is answered, with that algorithm", async () => {
  const { sock, sip } = await connected();
  const reg = sip.register(3600);
  await tick();
  sock.reply(401, "Unauthorized", [
    'WWW-Authenticate: Digest realm="sip.urmet.com", nonce="n512", qop="auth", algorithm=SHA-512-256',
    'WWW-Authenticate: Digest realm="sip.urmet.com", nonce="n256", opaque="op", qop="auth-int,auth", algorithm=SHA-256',
    'WWW-Authenticate: Digest realm="sip.urmet.com", nonce="nmd5", qop="auth", algorithm=MD5',
  ]);
  await tick();
  const req = sock.lastRequest();
  assert.equal(req.headers["proxy-authorization"], undefined, "a 401 is answered in Authorization");
  const a = fieldsOf(req.headers["authorization"]);
  assert.deepEqual(
    { algorithm: a.algorithm, nonce: a.nonce, qop: a.qop, opaque: a.opaque, nc: a.nc },
    { algorithm: "SHA-256", nonce: "n256", qop: "auth", opaque: "op", nc: "00000001" },
  );
  assert.equal(a.response, serverSide("sha256", a, "pw", "REGISTER"));
  sock.reply(200, "OK");
  assert.equal(await reg, 200);
});

test("a challenge that names no algorithm and no qop is answered the old way, with MD5", async () => {
  const { sock, sip } = await connected();
  const reg = sip.register(3600);
  await tick();
  sock.reply(407, "Proxy Authentication Required", [
    'Proxy-Authenticate: Digest realm="other.realm", nonce="plain"',
    'Proxy-Authenticate: Digest realm="sip.urmet.com", nonce="n256", qop="auth", algorithm=SHA-256',
  ]);
  await tick();
  const a = fieldsOf(sock.lastRequest().headers["proxy-authorization"]);
  assert.deepEqual(
    { algorithm: a.algorithm, realm: a.realm, nonce: a.nonce, qop: a.qop, cnonce: a.cnonce },
    { algorithm: "MD5", realm: "other.realm", nonce: "plain", qop: undefined, cnonce: undefined },
  );
  assert.equal(a.response, serverSide("md5", a, "pw", "REGISTER"));
  sock.reply(200, "OK");
  assert.equal(await reg, 200);
});

test("a challenge this client cannot answer is not answered wrongly: the request fails and the log says what was asked", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const { sock, sip } = await connected();
  const reg = sip.register(3600);
  await tick();
  const sent = sock.written.length;
  sock.reply(401, "Unauthorized", [
    'WWW-Authenticate: Digest realm="sip.urmet.com", nonce="n512", qop="auth", algorithm=SHA-512-256',
    'WWW-Authenticate: Digest realm="sip.urmet.com", nonce="nint", qop="auth-int", algorithm=MD5',
    'WWW-Authenticate: Bearer realm="sip.urmet.com"',
  ]);
  assert.equal(await reg, 401);
  assert.equal(sock.written.length, sent, "nothing more was sent");
  const lines = warned.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /REGISTER: the server asks for a login this client cannot give \(SHA-512-256, MD5, Bearer\)$/);
});


// ---- what the server sends that cannot be read as SIP, or should not be read as it says --------

/** A message as the server would send it, with the head given whole (no Content-Length added). */
const inbound = (head: string[], body = "") => Buffer.from(head.join("\r\n") + "\r\n\r\n" + body);
const headOf = (method: string, callId: string) => [
  `${method} sip:chan@10.0.0.2:40000 SIP/2.0`,
  `Via: SIP/2.0/TLS 198.51.100.1:5061;branch=z9hG4bK-${callId}`,
  "From: <sip:gw@sip.urmet.com>;tag=g1",
  "To: <sip:chan@sip.urmet.com>",
  `Call-ID: ${callId}`,
  `CSeq: 1 ${method}`,
];
const answers = (sock: FakeSocket) => sock.written.filter((w) => w.startsWith("SIP/2.0"));
const INTRO = JSON.stringify({ type: "introduction_resp", mac: "00:1E:E0:03:38:F8", name: "Hall" });

test("a Content-Length that is no length, or more than is read, drops the connection, and nothing of the message is read", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  // "-5" was a length that went backwards: the same message read again and again, the add-on stuck
  const lengths = ["-5", "12abc", "", "0x10", "1e3", String(MAX_BODY + 1), "99999999999"];
  for (const length of lengths) {
    const { sock, sip } = await connected();
    const intros: unknown[] = [];
    sip.onIntroduction = (i) => intros.push(i);
    sock.emit("data", inbound([...headOf("MESSAGE", "m1"), `Content-Length: ${length}`], INTRO));
    assert.equal(sip.alive(), false, `${length}: the connection is dropped`);
    assert.deepEqual([answers(sock), intros], [[], []], `${length}: neither answered nor read`);
  }
  const lines = warned.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(lines.length, lengths.length, "one line each, and no \"closed unexpectedly\" beside it");
  assert.match(lines[0], /the SIP server sent what cannot be read as SIP \(Content-Length "-5"\): connection dropped/);
  assert.match(lines[2], /\(Content-Length ""\)/);

  // The longest body that is read is read, and a message without the header has none, as before.
  const { sock, sip } = await connected();
  const intros: unknown[] = [];
  sip.onIntroduction = (i) => intros.push(i);
  const body = INTRO + " ".repeat(MAX_BODY - INTRO.length);
  sock.emit("data", inbound([...headOf("MESSAGE", "m2"), `Content-Length: ${MAX_BODY}`], body));
  sock.emit("data", inbound(headOf("OPTIONS", "o1")));
  assert.equal(sip.alive(), true);
  assert.equal(intros.length, 1);
  assert.deepEqual(answers(sock).map((a) => a.split("\r\n")[0]), ["SIP/2.0 200 OK", "SIP/2.0 200 OK"]);
});

test("a head longer than is read drops the connection, whether its end has come or not", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const pad = (head: string[], to: number) => `X-Pad: ${"a".repeat(to - Buffer.byteLength(head.join("\r\n")) - "\r\nX-Pad: ".length)}`;
  const head = [...headOf("OPTIONS", "o1"), "Content-Length: 0"];

  const endless = await connected(); // one that never ends grows no further than the bound
  endless.sock.emit("data", Buffer.from(head.join("\r\n") + "\r\n"));
  endless.sock.emit("data", Buffer.alloc(MAX_HEAD, "a"));
  assert.equal(endless.sip.alive(), false);

  const late = await connected(); // one that ends a byte too late
  late.sock.emit("data", inbound([...head, pad(head, MAX_HEAD + 1)]));
  assert.equal(late.sip.alive(), false);

  const longest = await connected(); // the longest that is read is answered
  longest.sock.emit("data", inbound([...head, pad(head, MAX_HEAD)]));
  assert.equal(longest.sip.alive(), true);
  assert.deepEqual(answers(longest.sock).map((a) => a.split("\r\n")[0]), ["SIP/2.0 200 OK"]);

  const lines = warned.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /cannot be read as SIP \(a head of more than 1024 KiB\)/);
});

test("compact header names are read as the full ones: a body ends where `l` says, a reply is matched by `v`", async () => {
  const { sock, sip } = await connected();
  const intros: { mac: string; name: string }[] = [];
  sip.onIntroduction = (i) => intros.push(i);
  const compact = [
    "MESSAGE sip:chan@10.0.0.2:40000 SIP/2.0",
    "v: SIP/2.0/TLS 198.51.100.1:5061;branch=z9hG4bK-c1",
    "f: <sip:gw@sip.urmet.com>;tag=g1",
    "t: <sip:chan@sip.urmet.com>",
    "i: compact-1",
    "CSeq: 1 MESSAGE",
    "c: text/plain",
    `l: ${Buffer.byteLength(INTRO)}`,
  ];
  // Read as no body before, the message's body was taken for the head of the next one.
  sock.emit("data", Buffer.concat([inbound(compact, INTRO), inbound(headOf("OPTIONS", "o1"))]));
  assert.deepEqual(intros, [{ mac: "00:1E:E0:03:38:F8", name: "Hall" }]);
  const [first, second] = answers(sock);
  assert.equal(
    first,
    [
      "SIP/2.0 200 OK",
      "Via: SIP/2.0/TLS 198.51.100.1:5061;branch=z9hG4bK-c1",
      "From: <sip:gw@sip.urmet.com>;tag=g1",
      "To: <sip:chan@sip.urmet.com>",
      "Call-ID: compact-1",
      "CSeq: 1 MESSAGE",
      "Content-Length: 0",
    ].join("\r\n") + "\r\n\r\n",
  );
  assert.match(second, /^SIP\/2.0 200 OK\r\n[^]*\r\nCall-ID: o1\r\n/);

  const sending = sip.sendRequest(GW, { id: 9, type: "call_device_req" });
  await tick();
  const req = sock.lastRequest();
  sock.emit(
    "data",
    inbound([
      "SIP/2.0 202 Accepted",
      `v: ${req.headers["via"]}`,
      `f: ${req.headers["from"]}`,
      `t: ${req.headers["to"]};tag=srv`,
      `i: ${req.headers["call-id"]}`,
      `CSeq: ${req.headers["cseq"]}`,
      "l: 0",
    ]),
  );
  assert.equal((await sending).status, 202);
});

test("a header called _start or _raw is the sender's: the message is read and answered as what it is", async () => {
  // The server passes on headers it does not know; these two named the start line and the head.
  const { sock, sip } = await connected();
  const rings: string[] = [];
  sip.onInvite = ({ callId }) => rings.push(callId);
  sock.request("MESSAGE", "m-fake", ["_start: INVITE sip:chan@sip.urmet.com SIP/2.0", "_raw: Via: nowhere"], "{}");
  assert.deepEqual(rings, [], "no ring");
  const [answer] = answers(sock);
  assert.match(answer, /^SIP\/2.0 200 OK\r\nVia: SIP\/2.0\/TLS 198.51.100.1:5061;branch=z9hG4bK-proxy-MESSAGE\r\n/);
  assert.match(answer, /\r\nCSeq: 1 MESSAGE\r\n/);
});

test("the calls remembered for their CANCEL are bounded: past MAX_INVITES the oldest is forgotten", async () => {
  const { sock, sip } = await connected();
  sip.onInvite = () => {};
  for (let i = 0; i <= MAX_INVITES; i++) sock.request("INVITE", `c${i}`, ["Content-Type: application/sdp"], "v=0\r\n");
  const firstLines = (from: number) => sock.written.slice(from).map((w) => w.split("\r\n")[0]);
  let from = sock.written.length;
  sock.request("CANCEL", "c0");
  assert.deepEqual(firstLines(from), ["SIP/2.0 200 OK"], "the oldest: its CANCEL is answered, its INVITE no more");
  from = sock.written.length;
  sock.request("CANCEL", "c1");
  assert.deepEqual(firstLines(from), ["SIP/2.0 200 OK", "SIP/2.0 487 Request Terminated"]);
});

test("callerName and uriUser read the first KiB of a header (their patterns take time with its square)", () => {
  const long = "x".repeat(20_000);
  assert.equal(callerName(long).length, 1024);
  assert.equal(callerName(`"Panel" <sip:abc@host>${long}`), "Panel (sip:abc@host)");
  assert.equal(uriUser(`${long}sip:abc@host`), "");
  assert.equal(uriUser(`"Panel" <sip:abc@host>${long}`), "abc");
});

test("an introduction handler that throws breaks nothing: the message is answered, and the next one read", async () => {
  // It runs in the socket's data handler, where a throw ends the add-on; the other hooks were
  // guarded already.
  const { sock, sip } = await connected();
  const intros: string[] = [];
  sip.onIntroduction = ({ mac }) => {
    intros.push(mac);
    if (intros.length === 1) throw new Error("a handler's bug");
  };
  const intro = (mac: string) => JSON.stringify({ type: "introduction_resp", mac, name: "Hall" });
  assert.doesNotThrow(() => sock.request("MESSAGE", "intro-1", ["Content-Type: text/plain"], intro("00:1E:E0:03:38:F8")));
  sock.request("MESSAGE", "intro-2", ["Content-Type: text/plain"], intro("00:1E:E0:AA:BB:CC"));
  assert.deepEqual(intros, ["00:1E:E0:03:38:F8", "00:1E:E0:AA:BB:CC"]);
  assert.equal(sock.written.filter((w) => w.startsWith("SIP/2.0 200 OK")).length, 2);
});
