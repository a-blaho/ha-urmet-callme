// SPDX-License-Identifier: GPL-3.0-or-later
//
// standin.mjs - everything a helper talks to, played by one test process, so that a compiled helper
// can be run through whole calls without an intercom:
//
//   Registrar   Urmet's SIP server: takes the helper's registrations and carries every request to
//               and from it (TLS, port 5061, as lpcommon.h dials it)
//   Call        one call as the other end sees it: a panel's INVITE to the helper (a camera call, a
//               doorbell ring) or the helper's INVITE to a station, with its ACK, CANCEL, BYE, and
//               what the helper sends inside it (BYE, INFO, a re-INVITE)
//   Media       the other end's RTP: a few H.264 packets, enough for the relay to see a keyframe
//   Viewer      go2rtc's end of the camera stream: the RTSP server the helper publishes to
//   Helper      the helper itself: started with pipes, its standard output read line by line
//
// It is a stand-in, not a SIP stack: it speaks only what these tests need, to a peer that is
// liblinphone, on one machine. Plain Node (18 or newer), no packages. The scenarios are in
// recv_check.mjs (the Ipercom camera receiver) and station_check.mjs (the 2Voice helper);
// helpers_check.sh makes the certificate the helpers accept and runs them.
import { spawn } from "node:child_process";
import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import net from "node:net";
import tls from "node:tls";

const CRLF = "\r\n";
const rand = (n = 6) => randomBytes(n).toString("hex");

/** Resolves after `ms`. */
export const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait for `probe()` to return something truthy; throws `what` after `ms` (a function is asked
 *  then, for what there is to say at the end of the wait). */
export async function until(probe, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${typeof what === "function" ? what() : what}`);
    await pause(20);
  }
}

/** The final answer to a request of ours (Registrar.request), or an error when none comes: nothing
 *  here waits without an end, or a helper that does not answer would hang the build. */
const answerTo = (sent, what, ms = 10000) =>
  Promise.race([
    sent.done,
    pause(ms).then(() => {
      throw new Error(`no answer to the ${what} within ${ms} ms`);
    }),
  ]);

// ---- SIP messages ---------------------------------------------------------------------------------

/** One SIP message off the front of `buf` (a Buffer), or null when it is not all there yet.
 *  Returns { msg, rest }; a keep-alive (blank lines) comes back as msg.ping. */
export function takeMessage(buf) {
  if (buf.length >= 2 && buf[0] === 13 && buf[1] === 10) {
    let n = 0;
    while (buf.length >= n + 2 && buf[n] === 13 && buf[n + 1] === 10) n += 2;
    return { msg: { ping: true }, rest: buf.subarray(n) };
  }
  const end = buf.indexOf(CRLF + CRLF);
  if (end < 0) return null;
  const head = buf.subarray(0, end).toString("utf8");
  const lines = head.split(CRLF);
  const headers = [];
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }
  const all = (name) => headers.filter(([n]) => n.toLowerCase() === name.toLowerCase()).map(([, v]) => v);
  const get = (name) => all(name)[0];
  const length = Number(get("Content-Length") ?? get("l") ?? 0);
  if (buf.length < end + 4 + length) return null;
  const body = buf.subarray(end + 4, end + 4 + length).toString("utf8");
  const start = lines[0];
  const msg = { start, headers, get, all, body };
  const status = /^SIP\/2\.0 (\d{3}) ?(.*)$/.exec(start);
  if (status) {
    msg.status = Number(status[1]);
    msg.reason = status[2];
  } else {
    const req = /^([A-Z]+) (\S+) SIP\/2\.0$/.exec(start);
    if (!req) throw new Error(`not a SIP message: ${start}`);
    msg.method = req[1];
    msg.uri = req[2];
  }
  const cseq = /^(\d+)\s+([A-Z]+)/.exec(get("CSeq") ?? "");
  msg.cseq = cseq ? Number(cseq[1]) : 0;
  msg.cseqMethod = cseq ? cseq[2] : "";
  msg.branch = /branch=([^;,\s]+)/.exec(get("Via") ?? "")?.[1] ?? "";
  msg.callId = get("Call-ID") ?? get("i") ?? "";
  return { msg, rest: buf.subarray(end + 4 + length) };
}

const SRTP_SUITE = "AES_CM_128_HMAC_SHA1_80";
const CRYPTO_LINE = new RegExp(`^a=crypto:\\d+ ${SRTP_SUITE} inline:([A-Za-z0-9+/=]+)`);

const userOf = (header) => /sips?:([^@;>\s]+)@/.exec(header ?? "")?.[1] ?? "";
const tagOf = (header) => /;tag=([^;>\s]+)/.exec(header ?? "")?.[1] ?? "";
/** The URI inside a Contact / From / To value. */
const uriOf = (header) => /<([^>]+)>/.exec(header ?? "")?.[1] ?? (header ?? "").split(";")[0].trim();

/** What an SDP says about its streams: { audio: {ip, port, dir}, video: {...} }. A stream offered
 *  encrypted (the 2Voice helper's calls: SRTP, keys in the SDP) also has `key`, the key of its
 *  AES_CM_128_HMAC_SHA1_80 line; the sound has `events`, the payload type its tones travel as
 *  (RFC 2833). An IPv6 address is not read: `ip` is then "", which a Media sends to this machine,
 *  and that is where everything here is. */
export function readSdp(sdp) {
  const out = {};
  let ip = "";
  let cur = null;
  let sessionDir = "sendrecv";
  for (const line of sdp.split(/\r?\n/)) {
    const c = /^c=IN IP4 (\S+)/.exec(line);
    const m = /^m=(audio|video) (\d+) /.exec(line);
    const d = /^a=(sendrecv|sendonly|recvonly|inactive)$/.exec(line);
    const k = CRYPTO_LINE.exec(line);
    const ev = /^a=rtpmap:(\d+) telephone-event\/8000/.exec(line);
    if (m) cur = out[m[1]] = { ip, port: Number(m[2]), dir: sessionDir, line };
    else if (c && cur) cur.ip = c[1];
    else if (c) ip = c[1];
    else if (d && cur) cur.dir = d[1];
    else if (d) sessionDir = d[1];
    else if (k && cur && !cur.key) cur.key = Buffer.from(k[1], "base64");
    else if (ev && cur && cur.events === undefined) cur.events = Number(ev[1]);
  }
  for (const s of Object.values(out)) if (!s.ip) s.ip = ip;
  return out;
}

// ---- the registrar --------------------------------------------------------------------------------

/** Urmet's SIP server, as far as a helper can tell. */
export class Registrar {
  /** @param {{cert: Buffer|string, key: Buffer|string, name?: string, port?: number, trace?: (s: string) => void}} o */
  constructor({ cert, key, name = "localhost", port = 5061, trace }) {
    this.name = name;
    this.port = port;
    this.trace = trace ?? (() => {});
    this.bindings = new Map(); // account -> { contact, socket }
    this.pending = new Map(); // "<branch>|<method>" -> { resolve, provisional }
    this.calls = new Map(); // Call-ID -> Call
    this.placed = []; // calls the helper placed that no test has taken yet
    this.requests = []; // every request a helper sent: { method, callId, msg }
    this.sockets = new Set();
    this.server = tls.createServer({ cert, key }, (socket) => this.serve(socket));
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, () => resolve());
    });
  }

  close() {
    for (const s of this.sockets) s.destroy();
    this.server.close();
  }

  serve(socket) {
    this.sockets.add(socket);
    let buf = Buffer.alloc(0);
    socket.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const got = takeMessage(buf);
        if (!got) break;
        buf = got.rest;
        if (got.msg.ping) socket.write(CRLF); // the keep-alive's answer (RFC 5626)
        else this.incoming(got.msg, socket);
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => this.sockets.delete(socket));
  }

  incoming(msg, socket) {
    if (msg.status !== undefined) {
      this.trace(`<- ${msg.status} ${msg.reason} (${msg.cseqMethod})`);
      const p = this.pending.get(`${msg.branch}|${msg.cseqMethod}`);
      if (!p) return;
      if (msg.status < 200) {
        p.provisional.push(msg.status);
        p.early.push(msg);
        return;
      }
      this.pending.delete(`${msg.branch}|${msg.cseqMethod}`);
      p.resolve(msg);
      return;
    }
    this.trace(`<- ${msg.method} ${msg.uri}`);
    this.requests.push({ method: msg.method, callId: msg.callId, msg });
    if (msg.method === "REGISTER") return this.register(msg, socket);
    const call = this.calls.get(msg.callId);
    if (call) return call.fromHelper(msg, socket);
    if (msg.method === "INVITE") {
      // A call the helper places (the 2Voice helper calls its station).
      const placed = new Call(this, { socket, invite: msg });
      this.calls.set(msg.callId, placed);
      this.placed.push(placed);
      this.reply(socket, msg, 100, "Trying");
      return;
    }
    if (msg.method === "ACK") return;
    this.reply(socket, msg, 200, "OK");
  }

  register(msg, socket) {
    const account = userOf(msg.get("To"));
    const contact = msg.get("Contact") ?? "";
    const asked = /;expires=(\d+)/.exec(contact)?.[1] ?? msg.get("Expires") ?? "3600";
    if (Number(asked) === 0 || contact === "*") this.bindings.delete(account);
    else this.bindings.set(account, { contact: uriOf(contact), socket });
    const kept = contact.replace(/;expires=\d+/, "");
    this.reply(socket, msg, 200, "OK", {
      headers: contact && contact !== "*" ? [`Contact: ${kept};expires=${asked}`, `Expires: ${asked}`] : [],
      toTag: rand(4),
    });
  }

  /** The account's registration, once it is there. */
  registered(account, ms = 15000) {
    return until(() => this.bindings.get(account), ms, `the registration of ${account}`);
  }

  /** The next call the helper places, once its INVITE is there. */
  nextPlaced(ms = 15000) {
    return until(() => this.placed.shift(), ms, "an INVITE from the helper");
  }

  /** How many requests of this kind the helper has sent so far (in a call, or anywhere). */
  count(method, callId) {
    return this.requests.filter((r) => r.method === method && (!callId || r.callId === callId)).length;
  }

  reply(socket, req, status, reason, { headers = [], body = "", toTag, type } = {}) {
    let to = req.get("To") ?? "";
    if (toTag && !tagOf(to)) to += `;tag=${toTag}`;
    const lines = [
      `SIP/2.0 ${status} ${reason}`,
      ...req.all("Via").map((v) => `Via: ${v}`),
      `From: ${req.get("From")}`,
      `To: ${to}`,
      `Call-ID: ${req.callId}`,
      `CSeq: ${req.get("CSeq")}`,
      ...headers,
      ...(body ? [`Content-Type: ${type ?? "application/sdp"}`] : []),
      `Content-Length: ${Buffer.byteLength(body)}`,
    ];
    this.trace(`-> ${status} ${reason} (${req.method})`);
    socket.write(lines.join(CRLF) + CRLF + CRLF + body);
  }

  /** Send a request to the helper; resolves with its final response. `o.branch` repeats a
   *  transaction's branch (CANCEL, the ACK of a refusal); `o.noReply` is for an ACK. */
  request(socket, method, uri, o) {
    const branch = o.branch ?? `z9hG4bK.${rand()}`;
    const body = o.body ?? "";
    const lines = [
      `${method} ${uri} SIP/2.0`,
      `Via: SIP/2.0/TLS ${this.name}:${this.port};branch=${branch}`,
      "Max-Forwards: 70",
      `From: ${o.from}`,
      `To: ${o.to}`,
      `Call-ID: ${o.callId}`,
      `CSeq: ${o.cseq} ${method}`,
      "User-Agent: UrmetCallForwarding-Device/ (belle-sip/1.6.1)",
      ...(o.headers ?? []),
      ...(body ? [`Content-Type: ${o.type ?? "application/sdp"}`] : []),
      `Content-Length: ${Buffer.byteLength(body)}`,
    ];
    this.trace(`-> ${method} ${uri}`);
    // what came before the final response: the statuses, and the responses themselves
    const tx = { provisional: [], early: [] };
    const done = o.noReply
      ? Promise.resolve(null)
      : new Promise((resolve) => this.pending.set(`${branch}|${method}`, { resolve, ...tx }));
    socket.write(lines.join(CRLF) + CRLF + CRLF + body);
    return { branch, done, provisional: () => tx.provisional, early: () => tx.early };
  }

  /** A text message to an account, as the gateway's replies arrive (text/plain). Resolves with the
   *  status the helper answered. */
  async message(account, from, text) {
    const b = await this.registered(account);
    const sent = this.request(b.socket, "MESSAGE", b.contact, {
      from: `<sip:${from}@${this.name}>;tag=${rand(4)}`,
      to: `<sip:${account}@${this.name}>`,
      callId: rand(8),
      cseq: 20,
      body: text,
      type: "text/plain",
    });
    return (await answerTo(sent, "MESSAGE")).status;
  }

  /** A panel calls an account: the INVITE of a camera call or of a doorbell ring. With `givenUp`
   *  the caller gives it up in the same moment: the INVITE and its CANCEL reach the helper in one
   *  piece (one TLS record), so that it finds the call over when it first looks at it; `gone` is
   *  then the INVITE's final answer. */
  async invite(account, panel, sdp, { givenUp = false } = {}) {
    const b = await this.registered(account);
    const call = new Call(this, { socket: b.socket, account, panel, contact: b.contact, sdp });
    this.calls.set(call.callId, call);
    if (givenUp) b.socket.cork();
    call.start();
    if (givenUp) {
      call.gone = call.cancel(); // written before it first waits
      b.socket.uncork();
    }
    return call;
  }
}

// ---- a call ---------------------------------------------------------------------------------------

/** One call, from the end that is not the helper. */
export class Call {
  constructor(reg, o) {
    this.reg = reg;
    this.socket = o.socket;
    this.seen = []; // what the helper sent inside the call: { method, body, msg }
    this.cseq = 20;
    this.ended = false;
    this.reinvite = null; // how to answer a re-INVITE: (sdp) => sdp
    this.byeAfter = 0; // ms the helper's BYE waits for its answer (a panel that is slow to let go)
    if (o.invite) {
      // placed by the helper
      this.byHelper = true;
      this.inviteMsg = o.invite;
      this.callId = o.invite.callId;
      this.helper = o.invite.get("From");
      this.usTag = rand(4);
      this.us = `${o.invite.get("To")};tag=${this.usTag}`;
      this.to = userOf(o.invite.get("To")); // whom the helper called
      this.helperTarget = uriOf(o.invite.get("Contact"));
      this.offer = o.invite.body;
    } else {
      this.callId = rand(8);
      this.usTag = rand(4);
      this.us = `<sip:${o.panel}@${reg.name}>;tag=${this.usTag}`;
      this.helper = `<sip:${o.account}@${reg.name}>`;
      this.helperTarget = o.contact;
      this.sdp = o.sdp;
      this.contactHeader = `Contact: <sip:${o.panel}@${reg.name}:${reg.port};transport=tls>`;
    }
  }

  start() {
    this.tx = this.reg.request(this.socket, "INVITE", this.helperTarget, {
      from: this.us,
      to: this.helper,
      callId: this.callId,
      cseq: this.cseq,
      headers: [this.contactHeader, "Allow: INVITE, ACK, CANCEL, BYE, INFO, UPDATE, MESSAGE, OPTIONS", "Supported: replaces, outbound"],
      body: this.sdp,
    });
  }

  /** The helper's answer to our INVITE: its final response, acknowledged. For a 200 the call is up
   *  from here and `this.answer` holds the helper's media (readSdp). */
  async answered(ms = 15000) {
    const res = await Promise.race([
      this.tx.done,
      pause(ms).then(() => {
        throw new Error(`no final answer to the INVITE within ${ms} ms (so far: ${this.tx.provisional().join(", ") || "nothing"})`);
      }),
    ]);
    this.final = res;
    if (res.status >= 200 && res.status < 300) {
      this.helper = res.get("To");
      this.helperTarget = uriOf(res.get("Contact")) || this.helperTarget;
      this.answer = readSdp(res.body);
      this.answerSdp = res.body;
      this.ack();
    } else {
      this.ended = true;
      // the ACK of a refusal belongs to the INVITE's transaction
      this.reg.request(this.socket, "ACK", this.helperTarget, {
        from: this.us, to: res.get("To"), callId: this.callId, cseq: this.cseq, branch: this.tx.branch, noReply: true,
      });
    }
    return res;
  }

  ack() {
    this.reg.request(this.socket, "ACK", this.helperTarget, {
      from: this.us, to: this.helper, callId: this.callId, cseq: this.cseq, noReply: true,
    });
  }

  /** Has the helper said it is ringing (180)? */
  ringing() {
    return this.tx.provisional().includes(180);
  }

  /** The helper's early media: its 183 with the media it listens on, once that is here (a ring it
   *  shows on a camera without answering it). */
  async early(ms = 5000) {
    const res = await until(() => this.tx.early().find((m) => m.status === 183 && m.body), ms, "the helper's 183 with its media");
    return readSdp(res.body);
  }

  /** The caller gives up before an answer (the ring ends): CANCEL, then the helper's 487. Resolves
   *  with the INVITE's final answer, whatever it is: a call the helper has refused meanwhile was
   *  answered before the CANCEL, which may then get no answer of its own. */
  async cancel(ms = 5000) {
    const c = this.reg.request(this.socket, "CANCEL", this.helperTarget, {
      from: this.us, to: this.helper, callId: this.callId, cseq: this.cseq, branch: this.tx.branch,
    });
    await Promise.race([c.done, pause(ms)]);
    return this.answered();
  }

  /** The other end hangs up. */
  async bye() {
    this.ended = true;
    const sent = this.reg.request(this.socket, "BYE", this.helperTarget, {
      from: this.us, to: this.helper, callId: this.callId, cseq: ++this.cseq,
    });
    return (await answerTo(sent, "BYE")).status;
  }

  // -- a call the helper placed --

  /** Answer the helper's INVITE (200 with our media); resolves once its ACK is here. */
  async accept(sdp) {
    this.reg.reply(this.socket, this.inviteMsg, 200, "OK", {
      toTag: this.usTag,
      headers: [`Contact: <sip:station@${this.reg.name}:${this.reg.port};transport=tls>`],
      body: sdp,
    });
    await this.sent("ACK");
  }

  /** A header of the helper's INVITE (what it says about the call: auto_insertion, mac). */
  header(name) {
    return this.inviteMsg.get(name);
  }

  /** The station rings (180) before it answers the helper's INVITE. */
  rings() {
    this.reg.reply(this.socket, this.inviteMsg, 180, "Ringing", { toTag: this.usTag });
  }

  /** Refuse the helper's INVITE. */
  refuse(status, reason) {
    this.ended = true;
    this.reg.reply(this.socket, this.inviteMsg, status, reason, { toTag: this.usTag });
  }

  // -- what the helper sends inside the call --

  fromHelper(msg, socket) {
    this.seen.push({ method: msg.method, body: msg.body, msg });
    if (msg.method === "ACK") return;
    if (msg.method === "BYE" || msg.method === "CANCEL") this.ended = true;
    if (msg.method === "INVITE") {
      // a re-INVITE (the call's audio is opened): answered with the media it asks for, mirrored
      const sdp = this.reinvite ? this.reinvite(msg.body) : mirror(msg.body);
      this.reg.reply(socket, msg, 200, "OK", {
        headers: [`Contact: <sip:panel@${this.reg.name}:${this.reg.port};transport=tls>`],
        body: sdp,
      });
      return;
    }
    if (msg.method === "BYE" && this.byeAfter) return void setTimeout(() => this.reg.reply(socket, msg, 200, "OK"), this.byeAfter);
    this.reg.reply(socket, msg, 200, "OK");
    if (msg.method === "CANCEL" && this.inviteMsg) this.reg.reply(this.socket, this.inviteMsg, 487, "Request Terminated", { toTag: this.usTag });
  }

  /** The n-th request of this kind the helper sent inside the call, once it is there. */
  sent(method, ms = 10000, n = 1) {
    return until(() => this.seen.filter((s) => s.method === method)[n - 1], ms, `the helper's ${method}`);
  }

  count(method) {
    return this.seen.filter((s) => s.method === method).length;
  }

  /** The tones the helper has sent as requests inside the call so far, in order (SIP INFO with a
   *  dtmf-relay body: "134"). Its keyframe requests are INFO too, and are not tones. The tones it
   *  sends in its sound are Media.tones(). */
  infoTones() {
    return this.seen
      .filter((s) => s.method === "INFO")
      .map((s) => /^Signal=\s*(\S)/m.exec(s.body)?.[1] ?? "")
      .join("");
  }
}

/** An answer to an offer: the same streams, each direction seen from the other side. Of the keys an
 *  encrypted stream offers, the answer takes one suite's (and so uses the offerer's own key for its
 *  side too, which a stand-in may). */
export function mirror(offer) {
  const flip = { sendonly: "recvonly", recvonly: "sendonly" };
  return offer
    .split(/\r?\n/)
    .filter((l) => !l.startsWith("a=crypto:") || CRYPTO_LINE.test(l))
    .map((l) => {
      const d = /^a=(sendonly|recvonly)$/.exec(l);
      return d ? `a=${flip[d[1]]}` : l;
    })
    .join(CRLF);
}

/** A station's answer to a call the helper placed: the streams it was offered, mirrored, with the
 *  station's sound and camera here (`audioPort`, `videoPort`: a Media's), so that what the helper
 *  sends in its sound arrives where it can be listened to. */
export function stationAnswer(offer, audioPort, videoPort, ip = "127.0.0.1") {
  return mirror(offer)
    .split(CRLF)
    .map((l) => {
      const m = /^m=(audio|video) (\d+) (.*)$/.exec(l);
      if (m) return `m=${m[1]} ${m[2] === "0" ? 0 : m[1] === "audio" ? audioPort : videoPort} ${m[3]}`;
      // the helper names itself by the address it reached the server from, which may be IPv6 (::1)
      if (/^c=IN IP[46] /.test(l)) return `c=IN IP4 ${ip}`;
      return l.replace(/^(o=\S+ \S+ \S+) IN IP[46] \S+/, `$1 IN IP4 ${ip}`);
    })
    .join(CRLF);
}

// SRTP (RFC 3711), only what a short test needs: AES-128 in counter mode, HMAC-SHA1 with an 80-bit
// tag, no key derivation rate. Sending, the roll-over counter stays 0 (a few hundred packets from a
// low sequence number); receiving, it is followed, since the helper starts where it likes.
function srtpKeys(master) {
  const key = master.subarray(0, 16);
  const salt = master.subarray(16, 30);
  const derive = (label, n) => {
    const x = Buffer.from(salt);
    x[7] ^= label;
    return createCipheriv("aes-128-ctr", key, Buffer.concat([x, Buffer.alloc(2)])).update(Buffer.alloc(n));
  };
  return { cipher: derive(0, 16), auth: derive(1, 20), salt: derive(2, 14) };
}
/** One RTP packet (a 12-byte header and its payload) as SRTP under `keys`. */
function protect(packet, keys) {
  const iv = Buffer.alloc(16);
  keys.salt.copy(iv);
  for (let i = 0; i < 4; i++) iv[4 + i] ^= packet[8 + i]; // the SSRC
  iv[12] ^= packet[2]; // the packet index: a roll-over counter of 0, then the sequence number
  iv[13] ^= packet[3];
  const body = createCipheriv("aes-128-ctr", keys.cipher, iv).update(packet.subarray(12));
  const sent = Buffer.concat([packet.subarray(0, 12), body]);
  const tag = createHmac("sha1", keys.auth).update(sent).update(Buffer.alloc(4)).digest().subarray(0, 10);
  return Buffer.concat([sent, tag]);
}

/** The payload of one SRTP packet, or null when its tag does not fit `keys`. `at` carries the
 *  sender's roll-over counter from packet to packet ({roc, top}: RFC 3711, 3.3.1). */
function unprotect(p, keys, at) {
  const seq = p.readUInt16BE(2);
  let roc = at.roc;
  if (at.top >= 0) {
    if (at.top < 32768) {
      if (seq - at.top > 32768) roc = (roc - 1) >>> 0;
    } else if (at.top - 32768 > seq) roc = (roc + 1) >>> 0;
  }
  const n = p.length - 10;
  const rocBytes = Buffer.alloc(4);
  rocBytes.writeUInt32BE(roc);
  const tag = createHmac("sha1", keys.auth).update(p.subarray(0, n)).update(rocBytes).digest().subarray(0, 10);
  if (n < 12 || !tag.equals(p.subarray(n))) return null;
  if (at.top < 0 || roc > at.roc || (roc === at.roc && seq > at.top)) {
    at.roc = roc;
    at.top = seq;
  }
  const iv = Buffer.alloc(16);
  keys.salt.copy(iv);
  for (let i = 0; i < 4; i++) iv[4 + i] ^= p[8 + i];
  for (let i = 0; i < 4; i++) iv[8 + i] ^= rocBytes[i];
  iv[12] ^= p[2];
  iv[13] ^= p[3];
  return createCipheriv("aes-128-ctr", keys.cipher, iv).update(p.subarray(headerLength(p), n));
}
/** Where an RTP packet's payload starts: after the fixed header, its contributing sources and an extension. */
function headerLength(p) {
  let n = 12 + 4 * (p[0] & 0x0f);
  if (p[0] & 0x10 && p.length >= n + 4) n += 4 + 4 * p.readUInt16BE(n + 2);
  return n;
}

/** What a panel offers: sound both ways (G.711), its camera one way (H.264). */
export function panelOffer(audioPort, videoPort, ip = "127.0.0.1") {
  return [
    "v=0",
    `o=panel 3747 3747 IN IP4 ${ip}`,
    "s=Talk",
    `c=IN IP4 ${ip}`,
    "t=0 0",
    `m=audio ${audioPort} RTP/AVP 8 0 101`,
    "a=rtpmap:101 telephone-event/8000",
    `m=video ${videoPort} RTP/AVP 96`,
    "a=rtpmap:96 H264/90000",
    "a=fmtp:96 profile-level-id=42801F; packetization-mode=1",
    "a=sendonly",
    "",
  ].join(CRLF);
}

// ---- media ----------------------------------------------------------------------------------------

/** The other end's RTP sockets: one for sound, one for the camera. */
export class Media {
  static async open() {
    const m = new Media();
    m.audio = await bound();
    m.video = await bound();
    m.audioPort = m.audio.address().port;
    m.videoPort = m.video.address().port;
    m.seq = 100;
    m.ts = 90000;
    m.mark = 0xaa; // what this camera's pictures are filled with: a viewer can tell two cameras apart by it
    m.got = { audio: 0, video: 0, voice: 0 }; // packets from the helper; `voice`: of sound with something to hear in it
    m.keys = new Map(); // a stream's key -> what SRTP makes of it
    m.audio.on("message", (packet) => {
      m.got.audio++;
      if (voiced(packet)) m.got.voice++;
      m.listen(packet);
    });
    m.video.on("message", () => m.got.video++);
    return m;
  }

  /** Listen from now on for the tones in the sound a helper sends here. `stream` is the helper's
   *  side of that sound as its SDP has it (readSdp(...).audio): the payload type its tones travel
   *  as, and the key when the stream is encrypted. What was heard before is forgotten. */
  hear(stream) {
    this.ear = { pt: stream.events, keys: stream.key ? srtpKeys(stream.key) : null, roc: 0, top: -1, last: -1, heard: "", got: 0, shut: 0 };
  }

  /** The tones heard since hear(), in order: "134". */
  tones() {
    return this.ear?.heard ?? "";
  }

  /** How the listening stands, for a message about a tone that did not come. */
  heard() {
    const ear = this.ear;
    if (!ear) return "nobody listened";
    return (
      `heard "${ear.heard}" in ${ear.got} packet(s) of sound` +
      (ear.shut ? `, ${ear.shut} of them not opened by the stream's key` : "") +
      (ear.pt === undefined ? "; the helper's SDP names no payload type for tones" : "")
    );
  }

  // A tone is a run of packets of the events' payload type with one timestamp (RFC 2833); the first
  // byte of each says which tone.
  listen(p) {
    const ear = this.ear;
    const type = p.length < 12 ? -1 : p[1] & 0x7f;
    if (!ear || type < 0 || (p[0] & 0xc0) !== 0x80 || (type >= 72 && type <= 79)) return; // RTP only: 72..79 is RTCP on the same port
    ear.got++;
    const mine = type === ear.pt;
    let body = null;
    if (ear.keys) {
      body = unprotect(p, ear.keys, ear); // every packet: it is what keeps the roll-over counter
      if (!body) ear.shut++;
    } else body = p.subarray(headerLength(p));
    if (!mine || !body || body.length < 4) return;
    const ts = p.readUInt32BE(4);
    if (ts === ear.last) return;
    ear.last = ts;
    ear.heard += "0123456789*#ABCD"[body[0]] ?? "?";
  }

  /** One H.264 picture to `to` ({ip, port}, and `key` for a stream that is encrypted): a keyframe
   *  is its parameter sets and one IDR slice, any other picture one plain slice. The relay looks
   *  at the first two bytes of each and passes the rest on unread, so the rest is filler. */
  picture(to, keyframe) {
    if (keyframe) this.keyAt = Date.now();
    const keys = to.key && (this.keys.get(to.key) ?? this.keys.set(to.key, srtpKeys(to.key)).get(to.key));
    const nals = keyframe
      ? [Buffer.from([0x67, 0x42, 0x80, 0x1f, 0x00]), Buffer.from([0x68, 0xce, 0x3c, 0x80]), slice(0x65, this.mark)]
      : [slice(0x41, this.mark)];
    nals.forEach((nal, i) => {
      const head = Buffer.alloc(12);
      head[0] = 0x80;
      head[1] = 96 | (i === nals.length - 1 ? 0x80 : 0);
      head.writeUInt16BE(this.seq++ & 0xffff, 2);
      head.writeUInt32BE(this.ts >>> 0, 4);
      head.writeUInt32BE(0x55524d54, 8);
      const packet = Buffer.concat([head, nal]);
      this.video.send(keys ? protect(packet, keys) : packet, to.port, to.ip);
    });
    this.ts += 7200; // 80 ms, the panels' pace
  }

  /** The moment right after the camera's next keyframe, when the picture is running: what comes
   *  for the next second is no keyframe, so a viewer who attaches now and is handed the picture
   *  as it comes gets the middle of one. With `hold` the pictures stop there until go(), and the
   *  keyframe is given the time to pass through the helper (it leaves the helper's jitter buffer
   *  some 100 ms after it was sent): a test then decides what the first picture after it finds (a
   *  publisher that has moved, say), where the 80 ms between two pictures would leave that to
   *  chance, and the keyframe itself would be the first thing a publisher that moved at once got. */
  async afterKeyframe({ hold = false } = {}) {
    const last = this.keyAt;
    await until(() => this.keyAt !== last, 3000, "the camera's next keyframe");
    this.held = hold;
    if (hold) await pause(300);
  }

  /** A packet of the picture is lost on its way: the next one comes with a number further on. */
  lose() {
    this.seq++;
  }

  /** The pictures go on after a hold, where they stopped: the next one is no keyframe. */
  go() {
    this.held = false;
  }

  /** Pictures to `to` every 80 ms until stop() (a keyframe first, then one every second). */
  play(to) {
    let n = 0;
    clearInterval(this.timer); // the camera of one call at a time
    this.held = false;
    this.picture(to, true);
    this.timer = setInterval(() => {
      if (!this.held) this.picture(to, ++n % 12 === 0);
    }, 80);
  }

  /** The panel's sound to `to` ({ip, port}, and `key` for a stream that is encrypted) until stop():
   *  G.711 A-law silence, a packet every 20 ms. */
  sound(to) {
    const keys = to.key && srtpKeys(to.key);
    let seq = 500;
    let ts = 8000;
    clearInterval(this.soundTimer); // the sound of one call at a time
    this.soundTimer = setInterval(() => {
      const head = Buffer.alloc(12);
      head[0] = 0x80;
      head[1] = 8;
      head.writeUInt16BE(seq++ & 0xffff, 2);
      head.writeUInt32BE(ts >>> 0, 4);
      head.writeUInt32BE(0x55524d41, 8);
      ts += 160;
      const packet = Buffer.concat([head, Buffer.alloc(160, 0xd5)]);
      this.audio.send(keys ? protect(packet, keys) : packet, to.port, to.ip);
    }, 20);
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.soundTimer);
    this.timer = this.soundTimer = undefined;
  }

  close() {
    this.stop();
    this.audio.close();
    this.video.close();
  }
}

const slice = (header, mark) => Buffer.concat([Buffer.from([header, 0x88]), Buffer.alloc(40, mark)]);

/** Is this a packet of G.711 sound (not encrypted) with something to hear in it? A helper whose
 *  call has its audio open sends sound all the time: silence, until an announcement or the viewer's
 *  microphone has something to say. */
function voiced(p) {
  const type = p.length < 13 ? -1 : p[1] & 0x7f;
  if ((p[0] & 0xc0) !== 0x80 || (type !== 8 && type !== 0)) return false;
  const quiet = type === 8 ? [0xd5, 0x55] : [0xff, 0x7f]; // A-law's and mu-law's zero
  const body = p.subarray(headerLength(p));
  let loud = 0;
  for (const b of body) if (!quiet.includes(b)) loud++;
  return loud * 2 > body.length;
}

function bound() {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket("udp4");
    s.once("error", reject);
    s.bind(0, () => resolve(s));
  });
}

// ---- go2rtc's end of the camera stream --------------------------------------------------------------

/** The RTSP server a helper publishes the camera to. `streams` counts what arrived per address. */
export class Viewer {
  static async open() {
    const v = new Viewer();
    v.sessions = []; // { path, video, audio, socket }
    v.server = net.createServer((socket) => v.serve(socket));
    await new Promise((resolve) => v.server.listen(0, "127.0.0.1", resolve));
    v.port = v.server.address().port;
    return v;
  }

  /** The address of a stream here, as go2rtc hands it to stream.sh. */
  address(name) {
    return `rtsp://127.0.0.1:${this.port}/${name}`;
  }

  serve(socket) {
    // first: the kind of the first video packet (its NAL type: 7 = parameter sets, the start of a
    // keyframe as Media sends one; 1 = a plain slice, the middle of a picture)
    // marks: what the pictures that came were filled with (Media.mark): which camera's they were
    const s = { path: "", video: 0, audio: 0, first: null, marks: new Set(), recording: false, socket, closed: false };
    this.sessions.push(s);
    let buf = Buffer.alloc(0);
    socket.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length && buf[0] === 0x24) {
          // interleaved media: '$', channel, 16-bit length
          if (buf.length < 4) return;
          const len = buf.readUInt16BE(2);
          if (buf.length < 4 + len) return;
          if (buf[1] === 0) {
            const packet = buf.subarray(4, 4 + len);
            const nal = packet[headerLength(packet)] & 0x1f;
            if (!s.video++) s.first = nal;
            if (nal === 1 || nal === 5) s.marks.add(packet[packet.length - 1]);
          }
          if (buf[1] === 2) s.audio++;
          buf = buf.subarray(4 + len);
          continue;
        }
        const end = buf.indexOf(CRLF + CRLF);
        if (end < 0) return;
        const head = buf.subarray(0, end).toString("utf8");
        const length = Number(/^Content-Length:\s*(\d+)/im.exec(head)?.[1] ?? 0);
        if (buf.length < end + 4 + length) return;
        buf = buf.subarray(end + 4 + length);
        const [method, url] = head.split(CRLF)[0].split(" ");
        const cseq = /^CSeq:\s*(\d+)/im.exec(head)?.[1] ?? "0";
        const extra = [];
        if (method === "ANNOUNCE") s.path = url.replace(/^rtsp:\/\/[^/]+\//, "");
        if (method === "SETUP") extra.push(`Transport: ${/^Transport:\s*(.*)$/im.exec(head)?.[1]}`, "Session: 12345678");
        if (method === "RECORD") s.recording = true;
        socket.write(["RTSP/1.0 200 OK", `CSeq: ${cseq}`, ...extra].join(CRLF) + CRLF + CRLF);
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => (s.closed = true));
  }

  /** The stream being published to `name` now, if any. */
  stream(name) {
    return this.sessions.filter((s) => s.path === name && s.recording && !s.closed).pop();
  }

  /** The last viewer leaves: go2rtc closes the publisher's connection. */
  leave(name) {
    this.stream(name)?.socket.destroy();
  }

  close() {
    for (const s of this.sessions) s.socket.destroy();
    this.server.close();
  }
}

// ---- the helper -----------------------------------------------------------------------------------

/** Every helper started here, for what holds of all of them. */
export const helpers = [];

/** A line of liblinphone's own, as bctoolbox writes one (lpcommon.h lp_log_line writes the same). */
const LIBRARY_LINE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}:\d{3} \S+-(?:debug|trace|message|warning|error|fatal)-/;
/** The one the library writes at its load, before main() can say where: fixed words, nothing from
 *  outside in them. */
const AT_LOAD = "belle-sip-warning-There is no object pool created in thread";

/** A helper process: its standard output and error line by line, its standard input for commands. */
export class Helper {
  constructor(path, args, env, { echo = false } = {}) {
    helpers.push(this);
    this.lines = [];
    this.cursor = 0;
    this.exit = null;
    this.child = spawn(path, args, { env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    for (const [name, stream] of [["out", this.child.stdout], ["err", this.child.stderr]]) {
      let buf = "";
      stream.setEncoding("utf8");
      stream.on("data", (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (name === "out") this.lines.push(line);
          if (echo) console.log(`    ${name === "err" ? "!" : "|"} ${line}`);
        }
      });
    }
    this.child.stdin.on("error", () => {});
    this.child.on("exit", (code, signal) => (this.exit = { code, signal }));
  }

  /** A command line on the helper's standard input. */
  say(line) {
    this.child.stdin.write(line + "\n");
  }

  /** The next line (after the last one an expect() matched) that matches; throws with the lines
   *  since then when none comes within `ms`. `what` is a string (a whole line) or a RegExp. */
  async expect(what, ms = 10000) {
    const match = (l) => (typeof what === "string" ? l === what : what.test(l));
    const from = this.cursor;
    const end = Date.now() + ms;
    for (;;) {
      for (let i = this.cursor; i < this.lines.length; i++) {
        if (match(this.lines[i])) {
          this.cursor = i + 1;
          return this.lines[i];
        }
      }
      if (Date.now() > end || this.exit) {
        const tail = this.lines.slice(from).slice(-25).map((l) => `      ${l}`).join("\n");
        throw new Error(
          `the helper ${this.exit ? `ended (${JSON.stringify(this.exit)})` : `did not print within ${ms} ms`}: ${what}\n    its lines since the last match:\n${tail}`,
        );
      }
      await pause(15);
    }
  }

  /** liblinphone's own lines on its standard output, where the control plane reads the machine lines:
   *  they go to its standard error (lpcommon.h lp_log_to_stderr), the one at the library's load
   *  apart. */
  libraryLines() {
    return this.lines.filter((l) => LIBRARY_LINE.test(l) && !l.includes(AT_LOAD));
  }

  /** Did a matching line appear since the last expect()? (Does not move the cursor.) */
  printed(what) {
    return this.lines.slice(this.cursor).some((l) => (typeof what === "string" ? l === what : what.test(l)));
  }

  /** Stop it (SIGTERM) and wait for its end; resolves with its exit status. */
  async stop(ms = 5000) {
    if (!this.exit) this.child.kill("SIGTERM");
    await until(() => this.exit, ms, "the helper's exit").catch(() => this.child.kill("SIGKILL"));
    return this.exit;
  }
}
