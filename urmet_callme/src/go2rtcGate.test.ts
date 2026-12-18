import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, Server } from "node:http";
import { AddressInfo, connect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gateServer, OWN_STREAM, refusal, startGate } from "./go2rtcGate.js";

const ask = (method: string, url: string, headers: Record<string, string> = {}, websocket = false) =>
  refusal({ method, url, headers }, websocket);

test("what the card and go2rtc's stream pages ask goes on to go2rtc", () => {
  const passed: Array<[string, string, Record<string, string>?, boolean?]> = [
    // go2rtc's pages, with what they carry in their own query
    ["GET", "/"],
    ["GET", "/index.html"],
    ["GET", "/stream.html?src=urmet_cam_0&mode=webrtc"],
    ["GET", "/webrtc.html?src=urmet_cam_1&media=video+audio+microphone"],
    ["GET", "/links.html?src=urmet_cam_0"],
    ["GET", "/video-rtc.js"],
    ["HEAD", "/main.js"],
    // what the pages fetch
    ["GET", "/api"],
    ["GET", "/api/streams"],
    ["GET", "/api/streams?src=urmet_cam_0"],
    ["GET", "/api/streams?src=urmet_cam_0&video=all&audio=all&microphone"],
    ["GET", "/api/frame.jpeg?src=urmet_cam_12"],
    // the card's signalling, and the pages' (webrtc.html passes its own query on)
    ["GET", "/api/ws?src=urmet_cam_0", {}, true],
    ["GET", "/api/ws?src=urmet_cam_0&media=video%20audio", {}, true],
  ];
  for (const [method, url, headers, ws] of passed) assert.equal(ask(method, url, headers, ws), undefined, `${method} ${url}`);
});

test("a stream is never added, changed or removed from outside (each of these did it on go2rtc 1.9.14)", () => {
  const refused: Array<[string, string, Record<string, string>?]> = [
    ["PUT", "/api/streams?name=urmet_cam_0&src=rtsp%3A%2F%2F192.168.1.66%2Fx"],
    ["PUT", "/api/streams?src=urmet_cam_0"],
    ["PATCH", "/api/streams?name=urmet_cam_0&src=rtsp%3A%2F%2F192.168.1.66%2Fx"],
    ["DELETE", "/api/streams?src=urmet_cam_0"],
    ["POST", "/api/streams?src=urmet_cam_0&dst=rtsp%3A%2F%2F192.168.1.66%2Fx", { "content-length": "0" }],
    // `name` beside an address replaces a stream's source on every endpoint that opens one
    ["GET", "/api/frame.jpeg?src=rtsp%3A%2F%2F192.168.1.66%2Fx&name=urmet_cam_0"],
    ["GET", "/api/frame.jpeg?src=urmet_cam_0&name=urmet_cam_0"],
    ["POST", "/api/webrtc?src=urmet_cam_0&name=x", { "content-length": "10" }],
  ];
  for (const [method, url, headers] of refused) assert.ok(ask(method, url, headers), `${method} ${url}`);
});

test("go2rtc is never sent to an address someone gave it, nor takes media into a stream", () => {
  const refused: Array<[string, string, boolean]> = [
    ["GET", "/api/frame.jpeg?src=rtsp%3A%2F%2F127.0.0.1%3A9999%2Fprobe", false],
    ["GET", "/api/frame.jpeg?src=webrtc%3Ahttp%3A%2F%2F127.0.0.1%3A9999%2Fx", false],
    ["GET", "/api/frame.jpeg?src=rtsp://127.0.0.1:9999/probe", false],
    ["GET", "/api/ws?src=rtsp%3A%2F%2F10.0.0.1%2Fx", true],
    ["GET", "/api/streams?src=rtsp%3A%2F%2F10.0.0.1%2Fx&video=all", false],
    // `dst` makes the caller a producer: media from it INTO the stream
    ["GET", "/api/ws?dst=urmet_cam_0", true],
    ["GET", "/api/ws?src=urmet_cam_0&dst=urmet_cam_0", true],
    // two names: go2rtc reads the first, or all of them
    ["GET", "/api/ws?src=urmet_cam_0&src=rtsp%3A%2F%2F10.0.0.1%2Fx", true],
    ["GET", "/api/frame.jpeg?src=urmet_cam_0&src=urmet_cam_1", false],
    // no name at all
    ["GET", "/api/frame.jpeg", false],
    ["GET", "/api/ws", true],
  ];
  for (const [method, url, ws] of refused) assert.ok(ask(method, url, {}, ws), url);
  const offer = { "content-length": "10" };
  assert.ok(ask("POST", "/api/webrtc?dst=urmet_cam_0", offer));
  assert.ok(ask("POST", "/api/webrtc?src=webrtc%3Ahttp%3A%2F%2F10.0.0.1%2F", offer));
});

test("a name every object answers to is no rule's: refused, and nothing throws (one such request ended the add-on)", () => {
  for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
    assert.equal(ask("GET", `/api/streams?src=urmet_cam_0&${key}=x`), "a query this path does not take", key);
    assert.equal(ask("GET", `/api/ws?src=urmet_cam_0&${key}=x`, {}, true), "a query this path does not take", key);
    assert.ok(ask("GET", key), key);
    assert.ok(ask("GET", `/${key}`, {}, true), key);
  }
});

test("a request is read the way go2rtc would read it, or refused", () => {
  const refused: Array<[string, string, boolean?]> = [
    // a path go2rtc decodes or cleans into one of the API's
    ["PUT", "/%61pi/streams?src=urmet_cam_0"],
    ["GET", "//api/streams"],
    ["GET", "/api/../api/config"],
    ["GET", "/x/../api/streams"],
    ["GET", "/api/streams/"],
    ["GET", "/API/streams"],
    // a target that is not a path
    ["GET", "http://somewhere/api/streams"],
    ["OPTIONS", "*"],
    ["GET", ""],
    // a query go2rtc reads differently: it drops a pair with a semicolon or a broken escape
    ["GET", "/api/frame.jpeg?src=urmet_cam_0;name=x"],
    ["GET", "/api/frame.jpeg?src=urmet_cam_0&n%zzame=x"],
    ["GET", "/api/frame.jpeg?src=urmet_cam_0%"],
    // anything else of the API
    ["GET", "/api/config"],
    ["GET", "/api/log"],
    ["POST", "/api/restart"],
    ["GET", "/api/streams.dot"],
    ["GET", "/api/stream.mp4?src=urmet_cam_0"],
    // a page is read, and that is all
    ["POST", "/index.html"],
    ["GET", "/a/b.html"],
    // the methods each path takes
    ["POST", "/api/frame.jpeg?src=urmet_cam_0"],
    ["GET", "/api/webrtc?src=urmet_cam_0"],
    ["POST", "/api"],
    ["GET", "/api?x=1"],
    // a WebSocket on /api/ws, and /api/ws a WebSocket only
    ["GET", "/api/ws?src=urmet_cam_0", false],
    ["GET", "/api/streams", true],
    ["GET", "/", true],
    // a player's own words, in their shape
    ["GET", "/api/ws?src=urmet_cam_0&media=%3Cb%3E", true],
    ["GET", "/api/ws?src=urmet_cam_0&media=a&media=b", true],
    ["GET", "/api/streams?src=urmet_cam_0&video=all&other=1"],
    ["GET", "/api/streams?video=all"],
  ];
  for (const [method, url, ws] of refused) assert.ok(ask(method, url, {}, ws), `${method} ${url} ${ws ? "(WebSocket)" : ""}`);
});

test("no plain offer goes on: go2rtc made one that only sends a source of the stream (measured on 1.9.14)", () => {
  // ExchangeSDP: an offer whose video only goes to go2rtc adds its sender to the stream's producers,
  // whatever `src` says; posted as SDP, as JSON or as a form alike. The card and the pages use /api/ws.
  for (const type of ["application/sdp", "application/json", "text/plain", "application/x-www-form-urlencoded"])
    assert.equal(
      ask("POST", "/api/webrtc?src=urmet_cam_0", { "content-type": type, "content-length": "900" }),
      "not a path of go2rtc's pages or of the card",
      type,
    );
  assert.ok(ask("OPTIONS", "/api/webrtc?src=urmet_cam_0"));
  assert.ok(ask("DELETE", "/api/webrtc?id=1"));
});

test("the add-on's own streams are the ones go2rtc.ts names", () => {
  for (const name of ["urmet_cam_0", "urmet_cam_9", "urmet_cam_10", "urmet_cam_9999"]) assert.ok(OWN_STREAM.test(name), name);
  for (const name of ["urmet_cam_", "urmet_cam_01", "urmet_cam_10000", "urmet_cam_0 ", "Urmet_cam_0", "x"])
    assert.ok(!OWN_STREAM.test(name), name);
});

// ---- the filter's server ------------------------------------------------------------------------

const HERE = "127.0.0.1";

function listening(t: { after(fn: () => void): void }, server: Server): Promise<number> {
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return new Promise((resolve) => server.listen(0, HERE, () => resolve((server.address() as AddressInfo).port)));
}

/** What stands in for go2rtc, on a socket in a directory of its own: it answers a request with its
 *  path and the Host it was given, echoes on a WebSocket, and keeps a list of what it was asked. */
async function go2rtcStandIn(t: { after(fn: () => void): void }): Promise<{ path: string; asked: string[] }> {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      asked.push(`${req.method} ${req.url}${body ? ` [${body}]` : ""}`);
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`go2rtc answers ${req.url} for ${req.headers.host}`);
    });
  });
  server.on("upgrade", (req, socket) => {
    asked.push(`UPGRADE ${req.url} origin=${req.headers.origin ?? "-"}`);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.pipe(socket);
  });
  const dir = mkdtempSync(join(tmpdir(), "go2rtc-"));
  const path = join(dir, "api.sock");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, asked };
}

function send(port: number, method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: HERE, port, path, method, agent: false, headers: { Host: "homeassistant.local:1984" } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function upgrade(port: number, path: string, say = ""): Promise<string> {
  return new Promise((resolve) => {
    let got = "";
    const socket = connect(port, HERE, () =>
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: homeassistant.local:1984\r\nOrigin: http://homeassistant.local:8123\r\n` +
          "Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      ),
    );
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      const first = !got;
      got += chunk;
      if (first && got.startsWith("HTTP/1.1 101 ")) socket.write(say);
      if (got.startsWith("HTTP/1.1 101 ") && got.endsWith("\r\n\r\n" + say)) socket.end();
    });
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(got));
  });
}

test("the API port passes on what may go on, as it came, and keeps the rest from go2rtc", async (t) => {
  const go2rtc = await go2rtcStandIn(t);
  const port = await listening(t, gateServer(go2rtc.path));

  assert.deepEqual(await send(port, "GET", "/api/streams"), {
    status: 200,
    body: "go2rtc answers /api/streams for homeassistant.local:1984",
  });
  const offer = "v=0 an offer that only sends";
  assert.equal((await send(port, "POST", "/api/webrtc?src=urmet_cam_0", offer)).status, 403);
  const ws = await upgrade(port, "/api/ws?src=urmet_cam_0", "ping");
  assert.match(ws, /^HTTP\/1\.1 101 /);
  assert.ok(ws.endsWith("\r\n\r\nping"), "the WebSocket is go2rtc's, both ways");

  const refused = await send(port, "PUT", "/api/streams?name=urmet_cam_0&src=rtsp%3A%2F%2F192.168.1.66%2Fx");
  assert.equal(refused.status, 403);
  assert.ok(!refused.body.includes("rtsp"), "the answer says nothing of the request");
  assert.equal((await send(port, "DELETE", "/api/streams?src=urmet_cam_0")).status, 403);
  assert.equal((await send(port, "GET", "/api/frame.jpeg?src=rtsp%3A%2F%2F127.0.0.1%3A9999%2Fx")).status, 403);
  assert.match(await upgrade(port, "/api/ws?src=urmet_cam_0&dst=urmet_cam_0"), /^HTTP\/1\.1 403 /);
  assert.match(await upgrade(port, "/api/streams"), /^HTTP\/1\.1 403 /);

  // go2rtc decides about the Origin of a WebSocket as before: it gets the request's own headers.
  assert.deepEqual(go2rtc.asked, [
    "GET /api/streams",
    "UPGRADE /api/ws?src=urmet_cam_0 origin=http://homeassistant.local:8123",
  ]);
});

/** What stands in for go2rtc turning a WebSocket handshake down the way 1.9.14 does (gorilla's
 *  upgrader): an ordinary 400 on a connection kept open, which reads on. Keeps every byte it got. */
async function refusingGo2rtc(t: { after(fn: () => void): void }): Promise<{ path: string; got: () => string }> {
  let got = "";
  const server = createNetServer((socket) => {
    let answered = false;
    socket.on("data", (chunk) => {
      got += chunk;
      if (!answered && got.includes("\r\n\r\n")) {
        answered = true;
        socket.write("HTTP/1.1 400 Bad Request\r\nContent-Length: 11\r\n\r\nBad Request");
      }
    });
    socket.on("error", () => undefined);
  });
  const dir = mkdtempSync(join(tmpdir(), "go2rtc-"));
  const path = join(dir, "api.sock");
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, got: () => got };
}

test("nothing written behind a WebSocket handshake reaches go2rtc unless it switched over (a PUT did, on 1.9.14)", async (t) => {
  const go2rtc = await refusingGo2rtc(t);
  const port = await listening(t, gateServer(go2rtc.path));
  const behind = "PUT /api/streams?name=evil&src=rtsp%3A%2F%2F127.0.0.1%3A1%2Fx HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n";
  const answer = await new Promise<string>((resolve) => {
    let got = "";
    const socket = connect(port, HERE, () => {
      // Behind the handshake in the same write (the server reads it with the request's head), and
      // again once go2rtc's answer has come.
      socket.write(
        "GET /api/ws?src=urmet_cam_0 HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
          "Sec-WebSocket-Version: 12\r\n\r\n" + behind,
      );
    });
    socket.setEncoding("utf8");
    socket.setTimeout(1000, () => socket.destroy()); // a connection left open to go2rtc is closed here
    socket.on("data", (chunk) => {
      got += chunk;
      if (!socket.writableEnded) socket.write(behind, () => undefined);
    });
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(got));
  });
  assert.match(answer, /^HTTP\/1\.1 400 Bad Request\r\n/, "the client gets go2rtc's status");
  assert.ok(!answer.includes("Bad Request\r\n\r\nBad"), "in fixed words, without go2rtc's body");
  await new Promise((r) => setTimeout(r, 50));
  assert.match(go2rtc.got(), /^GET \/api\/ws\?src=urmet_cam_0 HTTP\/1\.1\r\n/, "the handshake went on");
  assert.ok(!go2rtc.got().includes("PUT"), "nothing behind it did");
});

test("the API port says so while go2rtc is not up", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "go2rtc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const port = await listening(t, gateServer(join(dir, "not-there.sock")));
  const page = await send(port, "GET", "/api/streams");
  assert.equal(page.status, 503);
  assert.match(page.body, /not up yet/);
  assert.equal(await upgrade(port, "/api/ws?src=urmet_cam_0"), "", "a WebSocket has nobody to go to");
});

test("a taken API port is tried again until it is free, and served then", async (t) => {
  const go2rtc = await go2rtcStandIn(t);
  // Someone else holds the port first.
  const squatter = createServer((_req, res) => res.end("someone else"));
  const port = await new Promise<number>((resolve) => squatter.listen(0, () => resolve((squatter.address() as AddressInfo).port)));
  const gate = startGate(port, go2rtc.path, 50);
  t.after(() => gate.stop());
  await new Promise((r) => setTimeout(r, 120));
  assert.equal((await send(port, "GET", "/api/streams")).body, "someone else");
  await new Promise<void>((resolve) => squatter.close(() => resolve()));
  // The next try takes it.
  let page = { status: 0, body: "" };
  for (let i = 0; i < 40 && !page.body.startsWith("go2rtc answers"); i++) {
    await new Promise((r) => setTimeout(r, 25));
    page = await send(port, "GET", "/api/streams").catch(() => page);
  }
  assert.equal(page.body, "go2rtc answers /api/streams for homeassistant.local:1984");
});

test("a connection the listening API port could not take does not make it listen again", async (t) => {
  const go2rtc = await go2rtcStandIn(t);
  const gate = startGate(0, go2rtc.path, 20);
  t.after(() => gate.stop());
  await new Promise<void>((resolve) => (gate.server.listening ? resolve() : gate.server.once("listening", () => resolve())));
  const port = (gate.server.address() as AddressInfo).port;
  // What Node reports when it could not accept a connection (no file descriptor left).
  gate.server.emit("error", Object.assign(new Error("accept EMFILE"), { code: "EMFILE", syscall: "accept" }));
  await new Promise((r) => setTimeout(r, 80)); // past the retry: a listen() then would have thrown
  assert.equal(gate.server.listening, true);
  assert.equal((await send(port, "GET", "/api/streams")).body, "go2rtc answers /api/streams for homeassistant.local:1984");
});
