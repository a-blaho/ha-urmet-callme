import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, get, request, Server } from "node:http";
import { AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromIngressProxy, ingressServer, INGRESS_PROXY, noticePage } from "./ingress.js";

test("the panel's notice: the text as text, on a page that reloads itself", () => {
  const html = noticePage("Not connected yet: login HTTP 500 <b>&</b>. The add-on keeps trying.");
  assert.ok(html.includes("<p>Not connected yet: login HTTP 500 &lt;b&gt;&amp;&lt;/b&gt;. The add-on keeps trying.</p>"));
  assert.ok(!html.includes("<b>"), "nothing of an error message is taken for markup");
  assert.match(html, /<meta http-equiv="refresh" content="10">/);
});

// ---- who the panel serves ----------------------------------------------------------------------
// The servers below listen on the loopback address, so every connection of a test comes from there.

const HERE = "127.0.0.1";

/** Start `server` on a port of the system's choosing; it is closed again when the test ends. */
function listening(t: { after(fn: () => void): void }, server: Server): Promise<number> {
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return new Promise((resolve) => server.listen(0, HERE, () => resolve((server.address() as AddressInfo).port)));
}

/** Start `server` on a socket in a directory of its own; both are gone again when the test ends. */
function listeningAt(t: { after(fn: () => void): void }, server: Server): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "go2rtc-"));
  const path = join(dir, "api.sock");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return new Promise((resolve) => server.listen(path, () => resolve(path)));
}

/** One request on a connection of its own (a GET unless said otherwise). */
function fetchPage(port: number, path = "/", method = "GET"): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = method === "GET" ? get({ host: HERE, port, path, agent: false }) : request({ host: HERE, port, path, method, agent: false });
    req.on("response", (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), body }));
    });
    req.on("error", reject);
    if (method !== "GET") req.end();
  });
}

/** Ask for a WebSocket as a player page does and, once the answer's headers are in, send `say`.
 *  Resolves with everything the server sent, when the connection is over. */
function upgrade(port: number, say = "", path = "/api/ws?src=urmet_cam_0"): Promise<string> {
  return new Promise((resolve) => {
    let got = "";
    let said = false;
    const socket = connect(port, HERE, () =>
      socket.write(`GET ${path} HTTP/1.1\r\nHost: panel\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`),
    );
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      got += chunk;
      if (!said && got.includes("\r\n\r\n")) {
        said = true;
        if (got.startsWith("HTTP/1.1 101 ")) socket.write(say);
      }
      if (said && got.startsWith("HTTP/1.1 101 ") && got.endsWith("\r\n\r\n" + say)) socket.end();
    });
    socket.on("error", () => undefined); // a dropped connection may be reset; "close" follows either way
    socket.on("close", () => resolve(got));
  });
}

/** What stands in for go2rtc: it answers a request with its path, echoes on a WebSocket, and
 *  keeps a list of what it was asked. */
function go2rtcStandIn(): { server: Server; asked: string[] } {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`go2rtc answers ${req.url}`);
  });
  server.on("upgrade", (req, socket) => {
    asked.push(`UPGRADE ${req.url}`);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.pipe(socket);
  });
  return { server, asked };
}

test("the panel knows Home Assistant's proxy by its address: the Supervisor's, and no other", () => {
  assert.equal(INGRESS_PROXY, "172.30.32.2", "the one address Home Assistant tells an ingress page to accept");
  assert.equal(fromIngressProxy("172.30.32.2"), true);
  const others = ["127.0.0.1", "172.30.32.1", "172.30.32.3", "172.30.33.2", "192.168.1.20", "::1", "", undefined];
  for (const other of others) assert.equal(fromIngressProxy(other), false, String(other));
});

test("a caller that is not Home Assistant's proxy gets nothing, whatever the panel has to show", async (t) => {
  const go2rtc = go2rtcStandIn();
  const go2rtcApi = await listeningAt(t, go2rtc.server);
  // The three things a panel shows: a notice, the blank page (video off), go2rtc's pages (video on).
  const withNotice = ingressServer(true, go2rtcApi);
  withNotice.panel.notice("The Urmet cloud refuses the login: wrong email or password.");
  const videoOff = ingressServer(false, go2rtcApi);
  const videoOn = ingressServer(true, go2rtcApi);
  for (const { server } of [withNotice, videoOff, videoOn]) {
    const port = await listening(t, server);
    const page = await fetchPage(port, "/api/streams");
    assert.equal(page.status, 403);
    assert.match(page.type, /^text\/plain/);
    assert.match(page.body, /through Home Assistant only/);
    assert.ok(!page.body.includes("refuses the login"), "not the state the add-on is in");
    assert.equal(await upgrade(port), "", "a WebSocket is dropped without an answer");
  }
  assert.deepEqual(go2rtc.asked, [], "and none of it reaches go2rtc");
});

test("Home Assistant's proxy gets the notice, the blank page, or go2rtc's pages and WebSocket", async (t) => {
  const go2rtc = go2rtcStandIn();
  const go2rtcApi = await listeningAt(t, go2rtc.server);
  // A test cannot come from the proxy's address, so here its own address is the proxy's: the
  // server asks about the address of the connection, and nothing the request says.
  const seen: Array<string | undefined> = [];
  const proxyIsHere = (address: string | undefined): boolean => {
    seen.push(address);
    return address === HERE;
  };

  const off = ingressServer(false, go2rtcApi, proxyIsHere);
  const offPort = await listening(t, off.server);
  off.panel.notice("Connecting to the Urmet cloud and the intercom.");
  let page = await fetchPage(offPort);
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("<p>Connecting to the Urmet cloud and the intercom.</p>"));
  off.panel.notice();
  page = await fetchPage(offPort);
  assert.equal(page.status, 200);
  assert.match(page.type, /^text\/html/);
  assert.ok(page.body.includes("<body></body>"), "video off: a blank page");
  assert.equal(await upgrade(offPort), "", "and no WebSocket: there is no go2rtc to hand it to");

  const on = ingressServer(true, go2rtcApi, proxyIsHere);
  const onPort = await listening(t, on.server);
  page = await fetchPage(onPort, "/api/streams?src=urmet_cam_0");
  assert.deepEqual([page.status, page.body], [200, "go2rtc answers /api/streams?src=urmet_cam_0"]);
  const answer = await upgrade(onPort, "ping");
  assert.match(answer, /^HTTP\/1\.1 101 /);
  assert.ok(answer.endsWith("\r\n\r\nping"), "the WebSocket is go2rtc's, in both directions");
  assert.deepEqual(go2rtc.asked, ["GET /api/streams?src=urmet_cam_0", "UPGRADE /api/ws?src=urmet_cam_0"]);
  assert.deepEqual(seen, Array(5).fill(HERE), "every request and every WebSocket was asked about");
});

test("the panel shows go2rtc's pages through the API port's filter: it changes no stream either", async (t) => {
  const go2rtc = go2rtcStandIn();
  const go2rtcApi = await listeningAt(t, go2rtc.server);
  const on = ingressServer(true, go2rtcApi, (address) => address === HERE);
  const port = await listening(t, on.server);
  // What go2rtc's pages ask goes on...
  assert.equal((await fetchPage(port, "/stream.html?src=urmet_cam_0&mode=webrtc")).status, 200);
  assert.equal((await fetchPage(port, "/api/streams")).status, 200);
  // ...and what would change a stream, or send go2rtc somewhere, does not.
  for (const [method, path] of [
    ["DELETE", "/api/streams?src=urmet_cam_0"],
    ["PUT", "/api/streams?name=urmet_cam_0&src=rtsp%3A%2F%2F192.168.1.66%2Fx"],
    ["POST", "/api/streams?src=urmet_cam_0&dst=rtsp%3A%2F%2F192.168.1.66%2Fx"],
    ["GET", "/api/frame.jpeg?src=rtsp%3A%2F%2F127.0.0.1%3A9999%2Fx"],
    ["GET", "/api/config"],
  ]) {
    const page = await fetchPage(port, path, method);
    assert.equal(page.status, 403, `${method} ${path}`);
  }
  assert.match(await upgrade(port, "", "/api/ws?src=urmet_cam_0&dst=urmet_cam_0"), /^HTTP\/1\.1 403 /);
  assert.deepEqual(go2rtc.asked, ["GET /stream.html?src=urmet_cam_0&mode=webrtc", "GET /api/streams"]);
});
