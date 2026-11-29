// Direct-to-device SIP MESSAGE send for the hybrid local door-open path: a one-shot plain TCP
// connection straight to a 2Voice station's LAN IP, bypassing the cloud (sip.urmet.com) entirely.
// Confirmed against real 1760/16 hardware (fw 1.6.0-4): the device executes an open_door_req
// (relay fires) and answers with a transaction response on the SAME connection before any
// correlated JSON reply would exist - there is no REGISTER, no persistent socket and nothing to
// wait for beyond that response, unlike the cloud path (sipClient.ts), whose reply arrives as a
// separate inbound MESSAGE on the registered connection.
import { randomBytes } from "node:crypto";
import * as net from "node:net";
import { SIP_USER_AGENT } from "./util.js";

const rnd = (n = 12) => randomBytes(24).toString("hex").slice(0, n);

/** Send a single SIP MESSAGE directly to host:port and resolve with the SIP status code of its
 *  transaction response. Rejects on a connect/timeout/parse failure or if the socket closes with
 *  no response. */
export function sendLocalMessage(
  host: string,
  port: number,
  fromUri: string,
  toUri: string,
  bodyObj: unknown,
  timeoutMs = 5000,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(bodyObj);
    const branch = "z9hG4bK" + rnd(16);
    const msg =
      [
        `MESSAGE ${toUri} SIP/2.0`,
        `Via: SIP/2.0/TCP ${host}:${port};branch=${branch};rport`,
        "Max-Forwards: 70",
        `From: <${fromUri}>;tag=${rnd(12)}`,
        `To: <${toUri}>`,
        `Call-ID: ${rnd(16)}`,
        "CSeq: 1 MESSAGE",
        `Contact: <${fromUri}>`,
        `User-Agent: ${SIP_USER_AGENT}`,
        "Content-Type: text/plain",
        `Content-Length: ${Buffer.byteLength(payload)}`,
      ].join("\r\n") + "\r\n\r\n" + payload;

    let settled = false;
    let buf = Buffer.alloc(0);
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`timeout waiting for response from ${host}:${port}`));
    }, timeoutMs);

    socket.on("connect", () => socket.write(msg));
    socket.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const start = buf.subarray(0, idx).toString("utf-8").split("\r\n")[0] || "";
      const status = parseInt(start.split(" ")[1], 10) || 0;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(status);
    });
    socket.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    socket.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`connection to ${host}:${port} closed with no response`));
    });
  });
}
