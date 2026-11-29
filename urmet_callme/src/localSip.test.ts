import { test } from "node:test";
import assert from "node:assert/strict";
import * as net from "node:net";
import { sendLocalMessage } from "./localSip.js";

function startServer(
  respond: (req: string) => string,
): Promise<{ port: number; close: () => void; requests: string[] }> {
  const requests: string[] = [];
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let buf = "";
      socket.on("data", (d) => {
        buf += d.toString("utf-8");
        if (buf.indexOf("\r\n\r\n") < 0) return;
        requests.push(buf);
        socket.end(respond(buf));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({ port, close: () => server.close(), requests });
    });
  });
}

test("sendLocalMessage builds a MESSAGE to host/port and resolves with the response status", async () => {
  const { port, close, requests } = await startServer(
    () => "SIP/2.0 200 Ok\r\nContent-Length: 0\r\n\r\n",
  );
  try {
    const status = await sendLocalMessage(
      "127.0.0.1",
      port,
      "sip:from@sip.urmet.com",
      "sip:to@sip.urmet.com",
      { channel: 1, type: "open_door_req", door_type: "gate" },
    );
    assert.equal(status, 200);
    assert.match(requests[0], /^MESSAGE sip:to@sip\.urmet\.com SIP\/2\.0/);
    assert.match(requests[0], /From: <sip:from@sip\.urmet\.com>/);
    assert.match(requests[0], /"door_type":"gate"/);
  } finally {
    close();
  }
});

test("sendLocalMessage resolves with a non-2xx status too (the caller decides pass/fail)", async () => {
  const { port, close } = await startServer(
    () => "SIP/2.0 403 Forbidden\r\nContent-Length: 0\r\n\r\n",
  );
  try {
    const status = await sendLocalMessage("127.0.0.1", port, "sip:a@b", "sip:c@d", { x: 1 });
    assert.equal(status, 403);
  } finally {
    close();
  }
});

test("sendLocalMessage rejects when the connection closes with no response", async () => {
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  try {
    await assert.rejects(() => sendLocalMessage("127.0.0.1", port, "sip:a@b", "sip:c@d", { x: 1 }));
  } finally {
    server.close();
  }
});

test("sendLocalMessage rejects on connection refused", async () => {
  await assert.rejects(() =>
    sendLocalMessage("127.0.0.1", 59999, "sip:a@b", "sip:c@d", { x: 1 }, 1000),
  );
});
