// The Supervisor as the add-on reaches it (supervisor.ts): its socket wherever it offers one and
// the token only where it does not, Home Assistant's API behind it, and the broker, or why there is
// none. The stand-ins listen the way the Supervisor does: on a socket in a folder of the add-on's,
// or on TCP with a token.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { firstConnect } from "./startup.js";
import { type ApiEndpoint, apiRequest, brokerOf, describeApi, homeAssistantApi, supervisorApi } from "./supervisor.js";

const SOCKET = "/run/supervisor/api/supervisor.sock";
const TOKEN = "the-supervisor-token";
/** The MQTT service as the Mosquitto broker add-on registers it. */
const MOSQUITTO = {
  host: "core-mosquitto",
  port: 1883,
  ssl: false,
  protocol: "3.1.1",
  username: "addons",
  password: "s3cret-pw",
  addon: "core_mosquitto",
};

interface Seen {
  line: string;
  authorization?: string;
  contentType?: string;
  body: string;
}
type Answer = (req: IncomingMessage, res: ServerResponse) => void;

function serve(t: TestContext, answer: Answer) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({
        line: `${req.method} ${req.url}`,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        body,
      });
      answer(req, res);
    });
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { server, seen };
}

/** A Supervisor on a socket of the add-on's, as 2026.12 has it. */
async function onSocket(t: TestContext, answer: Answer): Promise<{ api: ApiEndpoint; socket: string; seen: Seen[] }> {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socket = join(dir, "supervisor.sock");
  const { server, seen } = serve(t, answer);
  await new Promise<void>((r) => server.listen(socket, r));
  return { api: { socket, prefix: "" }, socket, seen };
}

/** A Supervisor on TCP, asking for the token. */
async function onTcp(t: TestContext, answer: Answer): Promise<{ api: ApiEndpoint; seen: Seen[] }> {
  const { server, seen } = serve(t, answer);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { api: { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: TOKEN }, seen };
}

const json = (res: ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));

test("the Supervisor is reached on its socket wherever it offers one, and with the token only where it does not", () => {
  assert.deepEqual(supervisorApi({ SUPERVISOR_SOCKET: SOCKET, SUPERVISOR_TOKEN: TOKEN }), { socket: SOCKET, prefix: "" });
  assert.deepEqual(supervisorApi({ SUPERVISOR_TOKEN: TOKEN }), { base: "http://supervisor", token: TOKEN });
  assert.equal(supervisorApi({}), undefined);
  assert.equal(supervisorApi({ SUPERVISOR_SOCKET: "", SUPERVISOR_TOKEN: "" }), undefined);
  assert.equal(describeApi(supervisorApi({ SUPERVISOR_SOCKET: SOCKET, SUPERVISOR_TOKEN: TOKEN })), "socket");
  assert.equal(describeApi(supervisorApi({ SUPERVISOR_TOKEN: TOKEN })), "token");
  assert.equal(describeApi(undefined), "none");
});

test("Home Assistant's API is the Supervisor's /core, reached the same way; outside Home Assistant, HA_URL with its own token", () => {
  assert.deepEqual(homeAssistantApi({ SUPERVISOR_SOCKET: SOCKET, SUPERVISOR_TOKEN: TOKEN }), { socket: SOCKET, prefix: "/core" });
  assert.deepEqual(homeAssistantApi({ SUPERVISOR_TOKEN: TOKEN }), { base: "http://supervisor/core", token: TOKEN });
  assert.deepEqual(homeAssistantApi({ HA_URL: "http://ha.lan:8123/", HA_TOKEN: "long-lived" }), {
    base: "http://ha.lan:8123",
    token: "long-lived",
  });
  // A Home Assistant named in HA_URL is never handed the Supervisor's token.
  assert.equal(homeAssistantApi({ HA_URL: "http://ha.lan:8123", SUPERVISOR_TOKEN: TOKEN }), undefined);
  assert.equal(homeAssistantApi({}), undefined);
});

test("a request on the socket carries no token; its path, its JSON body, and the answer as fetch gives it", async (t) => {
  const clip = Buffer.alloc(300_000, 7); // more than a pipe's worth: the answer comes in pieces
  const { socket, seen } = await onSocket(t, (req, res) => {
    if (req.url === "/core/api/thing") return json(res, 201, { got: JSON.parse(seen[seen.length - 1].body) });
    if (req.url === "/core/api/clip") return void res.end(clip);
    if (req.url === "/core/api/nothing") return void res.writeHead(204).end();
    res.writeHead(404).end("no such thing");
  });
  const core: ApiEndpoint = { socket, prefix: "/core" };

  const made = await apiRequest(core, "/api/thing", { method: "POST", body: { a: 1 } });
  assert.equal(made.status, 201);
  assert.equal(made.headers.get("content-type"), "application/json");
  assert.deepEqual(await made.json(), { got: { a: 1 } });
  assert.ok(Buffer.from(await (await apiRequest(core, "/api/clip")).arrayBuffer()).equals(clip));
  const nothing = await apiRequest(core, "/api/nothing");
  assert.equal(nothing.status, 204);
  assert.equal(await nothing.text(), "");
  const missing = await apiRequest(core, "/api/missing");
  assert.equal(missing.ok, false);
  assert.equal(await missing.text(), "no such thing");

  assert.deepEqual(
    seen.map((s) => s.line),
    ["POST /core/api/thing", "GET /core/api/clip", "GET /core/api/nothing", "GET /core/api/missing"],
  );
  assert.equal(seen[0].contentType, "application/json");
  assert.ok(seen.every((s) => s.authorization === undefined), "the socket says who is asking");
});

test("a request with a URL carries the token", async (t) => {
  const { api, seen } = await onTcp(t, (_req, res) => json(res, 200, { result: "ok" }));
  assert.equal((await apiRequest(api, "/info")).status, 200);
  assert.deepEqual(seen.map((s) => [s.line, s.authorization]), [["GET /info", `Bearer ${TOKEN}`]]);
});

test("the broker is the one the Supervisor names: asked on the socket, with no token", async (t) => {
  const { api, seen } = await onSocket(t, (_req, res) => json(res, 200, { result: "ok", data: MOSQUITTO }));
  assert.deepEqual(await brokerOf(api), { protocol: "mqtt", hostname: "core-mosquitto", port: 1883, username: "addons", password: "s3cret-pw" });
  assert.deepEqual(seen.map((s) => [s.line, s.authorization]), [["GET /services/mqtt", undefined]]);
});

test("the broker asked with the token where there is no socket; one with TLS is mqtts", async (t) => {
  const { api, seen } = await onTcp(t, (_req, res) =>
    json(res, 200, { result: "ok", data: { ...MOSQUITTO, ssl: true, port: 8883 } }),
  );
  assert.deepEqual(await brokerOf(api), { protocol: "mqtts", hostname: "core-mosquitto", port: 8883, username: "addons", password: "s3cret-pw" });
  assert.deepEqual(seen.map((s) => [s.line, s.authorization]), [["GET /services/mqtt", `Bearer ${TOKEN}`]]);
});

test("a broker the Supervisor names by an IPv6 address, or with its port as text, is handed over as the socket takes it", async (t) => {
  // As an address it was written `mqtt://fd00::1:1883`, which names no host.
  let data: Record<string, unknown> = { ...MOSQUITTO, host: "fd00::1" };
  const { api } = await onSocket(t, (_req, res) => json(res, 200, { result: "ok", data }));
  assert.deepEqual(await brokerOf(api), { protocol: "mqtt", hostname: "fd00::1", port: 1883, username: "addons", password: "s3cret-pw" });
  data = { ...MOSQUITTO, host: "[fd00::1]", port: "1884" };
  assert.deepEqual(await brokerOf(api), { protocol: "mqtt", hostname: "fd00::1", port: 1884, username: "addons", password: "s3cret-pw" });
});

test("why there is no broker: the Supervisor's own words, and what to do about the usual one", async (t) => {
  let answer: (res: ServerResponse) => void = () => {};
  const { api } = await onSocket(t, (_req, res) => answer(res));

  // What the Supervisor said after its update to 2026.12.2, with Mosquitto running all along.
  answer = (res) => json(res, 400, { result: "error", message: "Service not enabled" });
  await assert.rejects(brokerOf(api), {
    message:
      'Home Assistant has no MQTT broker for add-ons (the Supervisor says "Service not enabled"): start the ' +
      "Mosquitto broker add-on, or restart it if it is running, which registers it again",
  });
  answer = (res) => json(res, 403, { result: "error", message: "No access to mqtt service!" });
  await assert.rejects(brokerOf(api), { message: "the Supervisor refused (HTTP 403: No access to mqtt service!)" });
  answer = (res) => res.writeHead(502).end("Bad\n  Gateway");
  await assert.rejects(brokerOf(api), { message: "the Supervisor refused (HTTP 502: Bad Gateway)" });
  answer = (res) => json(res, 500, { result: "error", message: "x".repeat(300) });
  await assert.rejects(brokerOf(api), { message: `the Supervisor refused (HTTP 500: ${"x".repeat(117)}...)` });
  answer = (res) => json(res, 200, { result: "ok", data: { port: 1883, password: "s3cret-pw" } });
  await assert.rejects(brokerOf(api), { message: "the Supervisor's answer names no broker" });
  answer = (res) => res.end("not JSON");
  await assert.rejects(brokerOf(api), { message: "the Supervisor's answer names no broker" });
});

test("a Supervisor that does not answer: no socket there, or no answer in time", async (t) => {
  await assert.rejects(brokerOf({ socket: "/nonexistent/supervisor.sock", prefix: "" }), {
    message: "the Supervisor did not answer (ENOENT)",
  });
  const { api } = await onSocket(t, () => {}); // takes the request and never answers
  await assert.rejects(brokerOf(api, 100), { message: "the Supervisor did not answer (no answer within 0.1 s)" });
});

test("the start asks until the Supervisor has a broker: a Mosquitto that registers late is waited for", async (t) => {
  let registered = false;
  const { api, seen } = await onSocket(t, (_req, res) =>
    registered
      ? json(res, 200, { result: "ok", data: MOSQUITTO })
      : json(res, 400, { result: "error", message: "Service not enabled" }),
  );
  const failed: number[] = [];
  const broker = await firstConnect(
    () => brokerOf(api),
    ({ attempt, error }) => {
      failed.push(attempt);
      assert.match(error.message, /^Home Assistant has no MQTT broker for add-ons/);
      assert.ok(!error.message.includes("s3cret-pw"));
      if (attempt === 2) registered = true; // Mosquitto restarted meanwhile
    },
    async () => {},
  );
  assert.equal(broker.hostname, "core-mosquitto");
  assert.deepEqual(failed, [1, 2]);
  assert.equal(seen.length, 3);
});
