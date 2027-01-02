// Minimal SIP-over-TLS client. One persistent TLS socket carries REGISTER + all
// out-of-dialog MESSAGEs + inbound replies, so Flexisip trusts them (connection
// trust - a fresh connection is rejected 503). No media; door-open is MESSAGE-only.
import { createHash, randomBytes } from "node:crypto";
import * as tls from "node:tls";
import { logger } from "./logger.js";
import { SIP_USER_AGENT, stableUuid } from "./util.js";

const log = logger("sip");

/** The slice of tls.TLSSocket the client uses. A test substitutes an in-memory fake through
 *  SipSocketFactory; production uses tls.connect. */
export interface SipSocket {
  write(data: string | Buffer): unknown;
  destroy(): void;
  readonly destroyed: boolean;
  on(event: "data", cb: (d: Buffer | string) => void): unknown;
  on(event: "error", cb: (e: Error) => void): unknown;
  on(event: "close", cb: () => void): unknown;
  setTimeout(ms: number): unknown;
  readonly localAddress?: string;
  readonly localPort?: number;
}
export type SipSocketFactory = (host: string, port: number, onConnect: () => void) => SipSocket;
const tlsSocketFactory: SipSocketFactory = (host, port, onConnect) =>
  tls.connect({ host, port, servername: host }, onConnect);

/** How long connect() may take, the TCP connection and the TLS handshake together. A server that
 *  takes the connection and never answers the handshake (an overloaded registrar, a proxy in the
 *  way) would otherwise keep it pending for ever, and with it, silently, the start's attempt
 *  (firstConnect) or the maintenance pass that reconnects, which skips every tick while one runs. */
export const CONNECT_MS = 20_000;

/** The most of one message that is read: its head (the start line and the headers) and its body.
 *  Far above anything the server sends (a registrar's 200 lists every phone on the account, a place's
 *  reply its devices), and a bound all the same. Past it, or with a length that is no number, the
 *  stream cannot be read any further (what comes next cannot be told from the rest of the message),
 *  so the connection is dropped and the next maintenance pass makes a new one. */
export const MAX_HEAD = 1 << 20;
export const MAX_BODY = 1 << 20;
/** The calls ringing here that are remembered for their CANCEL's 487; beyond it the oldest is
 *  forgotten. Anybody can call an account, and a call the server never ends would stay. */
export const MAX_INVITES = 32;
/** How an inbound call came to its end here (onCallEnd): its CANCEL, a BYE, or the close of the
 *  connection it came on. */
export type CallEnd = "canceled" | "ended" | "connection closed";
/** The compact forms of header names (RFC 3261 7.3.3), read as the full names. A Map: a plain
 *  object would hand a header called `constructor` its prototype's function. */
const COMPACT = new Map(
  Object.entries({
    i: "call-id", m: "contact", e: "content-encoding", l: "content-length", c: "content-type",
    f: "from", s: "subject", k: "supported", t: "to", v: "via",
  }),
);
/** A Contact header's line in a message as it came, in the long form or the compact one (`m:`). */
const CONTACT_LINE = /^(?:contact|m)[ \t]*:/i;
/** The most of a header that callerName and uriUser search. Theirs is far shorter, and a pattern
 *  that does not match takes time with the square of the text it is tried on. */
const HEADER_READ = 1024;

const rnd = (n = 12) => randomBytes(24).toString("hex").slice(0, n);
/** A field of a message that is to be text: anything else is none. */
const textOf = (v: unknown): string => (typeof v === "string" ? v : "");

/** A host and its port as SIP writes them (RFC 3261, 19.1.1 and 25.1): an IPv6 address in
 *  brackets, where its own colons would run into the port's. */
export function hostPort(host: string, port: number): string {
  const bare = host.replace(/^\[(.*)\]$/, "$1");
  return `${bare.includes(":") ? `[${bare}]` : bare}:${port}`;
}

/** Human-readable caller from a SIP From header: `"Name" <uri>` -> `Name (uri)`. */
export function callerName(from: string): string {
  from = from.slice(0, HEADER_READ);
  const name = /"?([^"<]*)"?\s*</.exec(from)?.[1]?.trim();
  const uri = /<([^>]+)>/.exec(from)?.[1] || from;
  return name ? `${name} (${uri})` : uri;
}

/** The calling device from an INVITE's `Subject` header (compact form `s`), a JSON object such as
 *  `{"type":"standard_call","from":{"type":"callingstation_caller","id":"mcp"},"to":{...}}`. A 2Voice
 *  ring always comes From the indoor station; `from.id` is the kind of panel that rang, not which one
 *  (observed on 1760 stations: `mcp` the main panel, `mcs` a secondary one, and the same `mcs` for both
 *  where there are two). The official app reads `from.alias` and `from.type` (SubjectHeader /
 *  HeaderDeviceInfo); `id` is the same object's third field. Returns {} when the header is absent or
 *  not that JSON. */
export function subjectCaller(headers: Record<string, string>): {
  id?: string;
  type?: string;
  alias?: string;
} {
  const raw = headers["subject"] ?? headers["s"];
  if (!raw) return {};
  try {
    const from = (JSON.parse(raw) as { from?: Record<string, unknown> } | null)?.from;
    if (!from || typeof from !== "object") return {};
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    return { id: str(from.id), type: str(from.type), alias: str(from.alias) };
  } catch {
    return {};
  }
}

/** User part of a SIP header's URI: `"Panel" <sip:abc@host>` -> `abc`. On a panel's INVITE this is
 *  the calling station's account - the 2Voice door-open target. */
export function uriUser(header: string): string {
  return /sip:([^@>;]+)@/i.exec(header.slice(0, HEADER_READ))?.[1] || "";
}

/** Via + Record-Route lines verbatim, in original order - a response MUST echo every
 *  Via the request carried (the proxy added its own) or it can't be routed back. */
function copyRoutingHeaders(rawHead: string): string[] {
  const out: string[] = [];
  for (const line of rawHead.split("\r\n").slice(1)) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const n = line.slice(0, i).trim().toLowerCase();
    if (n === "via" || n === "v") out.push("Via: " + line.slice(i + 1).trim());
    else if (n === "record-route")
      out.push("Record-Route: " + line.slice(i + 1).trim());
  }
  return out;
}

/** Every value of one header, top to bottom. `parseHeaders` keeps one value per name, which is right
 *  for what a message carries once. A challenge can come several times, once per algorithm the server
 *  offers, and which of them is answered must not depend on which line happened to be the last. */
export function headerValues(rawHead: string, name: string): string[] {
  const out: string[] = [];
  for (const line of rawHead.split("\r\n").slice(1)) {
    const i = line.indexOf(":");
    if (i > 0 && line.slice(0, i).trim().toLowerCase() === name) out.push(line.slice(i + 1).trim());
  }
  return out;
}

function parseAuth(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /(\w+)=("([^"]*)"|[^,]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(value)))
    out[m[1]] = m[3] !== undefined ? m[3] : m[2].trim();
  return out;
}

/** The digest algorithms this client computes, by the name a challenge gives them. */
const DIGEST_HASH: Record<string, string> = { MD5: "md5", "SHA-256": "sha256" };

/** What a challenge asks for, as far as it decides whether this client can answer it. */
function challengeTerms(value: string): { fields: Record<string, string>; algorithm: string; qop?: string } | undefined {
  if (!/^digest\s/i.test(value)) return undefined;
  const fields = parseAuth(value);
  const algorithm = (fields.algorithm || "MD5").toUpperCase(); // none named means MD5 (RFC 2617)
  // `qop` lists what the server takes; "auth" is the one computed here.
  const offered = fields.qop?.split(",").map((q) => q.trim().toLowerCase());
  if (!fields.nonce || !DIGEST_HASH[algorithm] || (offered && !offered.includes("auth"))) return undefined;
  return { fields, algorithm, qop: offered ? "auth" : undefined };
}

/** The answer to a 401/407: the credentials header's value, or undefined when none of the challenges
 *  can be answered. Of several the topmost one this client has the algorithm for is taken (RFC 8760
 *  4.1: a server lists them in its order of preference), and the answer is computed with the
 *  algorithm it names. */
export function answerChallenge(
  challenges: string[],
  user: string,
  pass: string,
  ownRealm: string,
  method: string,
  uri: string,
): string | undefined {
  for (const value of challenges) {
    const terms = challengeTerms(value);
    if (!terms) continue;
    const { fields, algorithm, qop } = terms;
    const hash = (s: string) => createHash(DIGEST_HASH[algorithm]).update(s).digest("hex");
    const realm = fields.realm || ownRealm;
    const nc = "00000001";
    const cnonce = rnd(16);
    const ha1 = hash(`${user}:${realm}:${pass}`);
    const ha2 = hash(`${method}:${uri}`);
    const resp = qop
      ? hash(`${ha1}:${fields.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
      : hash(`${ha1}:${fields.nonce}:${ha2}`);
    const parts = [
      `username="${user}"`,
      `realm="${realm}"`,
      `nonce="${fields.nonce}"`,
      `uri="${uri}"`,
      `response="${resp}"`,
      `algorithm=${algorithm}`,
    ];
    if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
    if (fields.opaque) parts.push(`opaque="${fields.opaque}"`);
    return "Digest " + parts.join(", ");
  }
  return undefined;
}

interface SipResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** One Contact binding the registrar holds for our account. A CallMe account is shared: the user's
 *  phones register on it and so does a call-forwarding device, so the binding list is a census of
 *  what else lives on the account (see SipClient.bindings). */
export interface SipBinding {
  contact: string; // the Contact URI
  instanceId: string; // +sip.instance UUID ("" when the binding carries none)
  push: boolean; // carries push-notification parameters, i.e. a phone rather than a wired device
}

export class SipClient {
  private socket!: SipSocket;
  private localIp = "";
  private localPort = 0;
  // Our public mapping as Flexisip sees it (from received=/rport= on responses).
  // Contacts MUST advertise this, not the LAN address, or in-dialog requests (ACK,
  // BYE) loose-route to an unreachable private IP and the call never establishes.
  private publicIp = "";
  private publicPort = 0;
  // RFC 5626 outbound: a stable instance id gives ONE binding (re-registers replace it,
  // instead of piling up).
  private instanceId = "";
  // Registration refresh is driven by the expiry the REGISTRAR GRANTS (the Contact `expires=` /
  // `Expires` header on the 200 OK), not a fixed timer - Flexisip may cap our requested value well
  // below it, and refreshing on a stale fixed interval could then let the binding lapse.
  private grantedExpires = 0; // seconds granted at the last successful REGISTER
  private lastRegisterMs = 0; // when that REGISTER landed (0 = never registered)
  private otherBindings: SipBinding[] = []; // everything else registered on this account
  private recvBuf = Buffer.alloc(0);
  private callIdReg = rnd(16);
  private fromTag = rnd(12);
  private cseqCounter = 1;
  private pendingResp = new Map<string, (r: SipResponse) => void>();
  private pendingMsg = new Map<number, (o: any) => void>();
  // The inbound calls ringing here, by Call-ID, with the connection each came on (its end: onCallEnd).
  private invites = new Map<
    string,
    { headers: Record<string, string>; toTag: string; socket: SipSocket }
  >();

  /** Fires on every inbound INVITE. Used by the doorbell listener to surface a panel ring
   *  (uses `headers`/`callId`). We ring (180) but never answer (no media) or decline, so the
   *  phone is undisturbed. */
  onInvite?: (info: {
    headers: Record<string, string>;
    callId: string;
  }) => void;

  /** Fires when an inbound call is over here. We never answer one, so it ends by the caller's side:
   *  a CANCEL (the cloud's, when the panel gives up, another device answers the call, or the add-on's
   *  own helper does), a BYE, or the connection it came on closing, after which no CANCEL for it can
   *  arrive. Used by the doorbell listener to tell that a ring is over. A CANCEL or BYE fires it
   *  whether or not the INVITE is still remembered (MAX_INVITES), so a call may end that never rang
   *  here: the handler matches the Call-ID. */
  onCallEnd?: (info: { callId: string; how: CallEnd }) => void;

  /** Fires on an inbound `introduction_resp` MESSAGE. Phase-B call-forwarding devices (1083/58A
   *  family) answer an `introduction_req` (sent to the shared account) with their MAC and a human
   *  name -- the app's device-discovery for devices the cloud does not list. */
  onIntroduction?: (info: { mac: string; name: string }) => void;

  /** Fires when a REGISTER's 200 has been read, with the account's other bindings (bindings()).
   *  Before that reply is written to the log: a device's instance id ends in its MAC, which is a
   *  station's account, and the station discovery keeps it out of the log from there on. */
  onBindings?: (bindings: SipBinding[]) => void;

  private closing = false; // set by close() so an intentional teardown doesn't log as an error

  constructor(
    private server: string,
    private port: number,
    private username: string,
    private password: string,
    private realm: string,
    private transport = "tls",
    private socketFactory: SipSocketFactory = tlsSocketFactory,
    private connectMs = CONNECT_MS,
  ) {}

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let deadline: NodeJS.Timeout | undefined;
      this.closing = false;
      const socket = this.socketFactory(this.server, this.port, () => {
        clearTimeout(deadline);
        this.localIp = this.socket.localAddress || "0.0.0.0";
        this.localPort = this.socket.localPort || 0;
        log.info(
          `TLS connected ${hostPort(this.localIp, this.localPort)} -> ${this.server}:${this.port}`,
        );
        settled = true;
        resolve();
      });
      this.socket = socket;
      this.socket.on("data", (d) => {
        // The socket has no encoding set, so `d` is always a Buffer at runtime; newer @types/node
        // type the event as Buffer | string, hence the guard.
        const chunk = typeof d === "string" ? Buffer.from(d) : d;
        this.recvBuf = Buffer.concat([this.recvBuf, chunk]);
        this.drain();
      });
      this.socket.on("error", (e) => {
        if (!settled) {
          settled = true;
          clearTimeout(deadline);
          reject(e);
          return;
        }
        // Post-connect failure: the connect promise is long settled, so reject is a no-op --
        // just log it. The maintenance loop's alive() probe drives reconnection.
        log.warn(`socket error: ${(e as Error).message}`);
      });
      this.socket.on("close", () => {
        if (!this.closing)
          log.warn("socket closed unexpectedly (reconnect on next keepalive)");
        this.dropCalls(socket);
      });
      this.socket.setTimeout(0);
      if (!settled)
        deadline = setTimeout(() => {
          if (settled) return;
          settled = true;
          this.closing = true; // ended here, not "closed unexpectedly"
          socket.destroy();
          reject(new Error(`no TLS connection to ${this.server}:${this.port} within ${this.connectMs / 1000} s`));
        }, this.connectMs);
    });
  }

  close() {
    this.closing = true;
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
  }
  /** CRLF keepalive (RFC 5626 double CRLF): keeps the NAT mapping and the registrar's connection warm.
   *  Call it from the maintenance loop while alive(); a write to a dead socket would only raise an
   *  async 'error' (logged as "socket error" on every tick), which is why the probe below no longer
   *  does it. */
  keepalive(): void {
    if (this.alive()) this.socket.write("\r\n\r\n");
  }
  /** True while the TLS socket exists and was not destroyed (a remote close destroys it). Pure probe,
   *  no side effect. */
  alive(): boolean {
    return !!this.socket && !this.socket.destroyed;
  }

  private uri() {
    return `sip:${this.username}@${this.realm}`;
  }
  private contact() {
    const ip = this.publicIp || this.localIp;
    const port = this.publicPort || this.localPort;
    return `<sip:${this.username}@${hostPort(ip, port)};transport=${this.transport}>`;
  }
  /** Stable per-account instance UUID (RFC 5626). */
  private instance(): string {
    if (!this.instanceId)
      this.instanceId = stableUuid(`urmet-callme:${this.username}`);
    return this.instanceId;
  }
  private via(branch: string) {
    return `SIP/2.0/${this.transport.toUpperCase()} ${hostPort(this.localIp, this.localPort)};branch=${branch};rport`;
  }

  private build(
    method: string,
    reqUri: string,
    toUri: string,
    callId: string,
    cseq: number,
    extra: string[],
    body: string,
    auth?: { which: "proxy" | "www"; value: string },
  ): { msg: string; branch: string } {
    const branch = "z9hG4bK" + rnd(16);
    const lines = [
      `${method} ${reqUri} SIP/2.0`,
      `Via: ${this.via(branch)}`,
      `Max-Forwards: 70`,
      `From: <sip:${this.username}@${this.realm}>;tag=${this.fromTag}`,
      `To: <${toUri}>`,
      `Call-ID: ${callId}`,
      `CSeq: ${cseq} ${method}`,
    ];
    if (auth)
      lines.push(
        `${auth.which === "proxy" ? "Proxy-Authorization" : "Authorization"}: ${auth.value}`,
      );
    lines.push(
      ...extra,
      `User-Agent: ${SIP_USER_AGENT}`,
      `Content-Length: ${Buffer.byteLength(body)}`,
    );
    return { msg: lines.join("\r\n") + "\r\n\r\n" + body, branch };
  }

  private sendAndWait(
    msg: string,
    branch: string,
    timeoutMs: number,
  ): Promise<SipResponse | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingResp.delete(branch);
        resolve(null);
      }, timeoutMs);
      this.pendingResp.set(branch, (r) => {
        clearTimeout(timer);
        this.pendingResp.delete(branch);
        resolve(r);
      });
      log.debug(`>>> ${msg.split("\r\n")[0]} (branch ${branch.slice(-8)})`);
      this.socket.write(msg);
    });
  }

  private async request(
    method: string,
    reqUri: string,
    toUri: string,
    extra: string[],
    body = "",
    callId?: string,
    timeoutMs = 12000,
  ): Promise<SipResponse | null> {
    callId = callId ?? rnd(16);
    let { msg, branch } = this.build(
      method,
      reqUri,
      toUri,
      callId,
      this.cseqCounter++,
      extra,
      body,
    );
    let res = await this.sendAndWait(msg, branch, timeoutMs);
    if (res && (res.status === 401 || res.status === 407)) {
      const which = res.status === 407 ? "proxy" : "www";
      const raw = res.headers["_raw"] || "";
      const own = headerValues(raw, which === "proxy" ? "proxy-authenticate" : "www-authenticate");
      const challenges = own.length ? own : headerValues(raw, which === "proxy" ? "www-authenticate" : "proxy-authenticate");
      const value = answerChallenge(challenges, this.username, this.password, this.realm, method, reqUri);
      if (!value) {
        // Not repeated without credentials: that would only be challenged again.
        const asked = challenges.map((c) => /algorithm=([^,\s]+)/i.exec(c)?.[1] ?? c.split(/\s/)[0]).join(", ");
        log.warn(`${method}: the server asks for a login this client cannot give (${asked || "no challenge sent"})`);
        return res;
      }
      const r2 = this.build(
        method,
        reqUri,
        toUri,
        callId,
        this.cseqCounter++,
        extra,
        body,
        { which, value },
      );
      res = await this.sendAndWait(r2.msg, r2.branch, timeoutMs);
    }
    if (res) log.debug(`<<< ${res.status}`);
    return res;
  }

  // ---- stream parsing ----
  private drain() {
    for (;;) {
      while (
        this.recvBuf.length >= 2 &&
        this.recvBuf[0] === 0x0d &&
        this.recvBuf[1] === 0x0a
      )
        this.recvBuf = this.recvBuf.subarray(2); // drop keepalive CRLFs
      const idx = this.recvBuf.indexOf("\r\n\r\n");
      // Without its blank line in the first MAX_HEAD + 4 bytes, the head is longer than MAX_HEAD.
      if (idx < 0 ? this.recvBuf.length >= MAX_HEAD + 4 : idx > MAX_HEAD)
        return this.unreadable(`a head of more than ${MAX_HEAD >> 10} KiB`);
      if (idx < 0) return;
      const head = this.recvBuf.subarray(0, idx).toString("utf-8");
      const headers = this.parseHeaders(head);
      // Only digits: parseInt read "-5" as a length that went backwards (the same message read again
      // and again, the add-on stuck) and "12abc" as 12. None is no body, as before.
      const length = headers["content-length"] ?? "0";
      if (!/^\d{1,7}$/.test(length) || Number(length) > MAX_BODY)
        return this.unreadable(`Content-Length ${JSON.stringify(length.slice(0, 20))}`);
      const total = idx + 4 + Number(length);
      if (this.recvBuf.length < total) return;
      const body = this.recvBuf.subarray(idx + 4, total).toString("utf-8");
      this.recvBuf = this.recvBuf.subarray(total);
      this.dispatch(headers, body);
    }
  }

  /** What the server sent cannot be read as SIP: the connection is dropped, and nothing more of it
   *  is read. alive() reads false from now on, so the next maintenance pass makes a new one. */
  private unreadable(why: string): void {
    log.warn(`the SIP server sent what cannot be read as SIP (${why}): connection dropped, a new one at the next pass`);
    this.recvBuf = Buffer.alloc(0);
    this.closing = true; // ended here, and said so: not "closed unexpectedly"
    this.socket.destroy();
  }

  /** One value per header, by its full name in lower case, plus the start line and the head as it
   *  came (`_start`, `_raw`). Those two are set last: the server passes on headers it does not know,
   *  and a sender's `_start:` would otherwise have made a MESSAGE read as an INVITE, its `_raw:` the
   *  Vias its answer is routed back by. */
  private parseHeaders(head: string): Record<string, string> {
    const lines = head.split("\r\n");
    const h: Record<string, string> = {};
    for (const line of lines.slice(1)) {
      const i = line.indexOf(":");
      if (i <= 0) continue;
      const name = line.slice(0, i).trim().toLowerCase();
      h[COMPACT.get(name) ?? name] = line.slice(i + 1).trim();
    }
    h._start = lines[0] || "";
    h._raw = head;
    return h;
  }

  private dispatch(headers: Record<string, string>, body: string) {
    const start = headers._start;
    if (!start.trim()) return;
    // A message goes into the log once it has been read: an account it names that the add-on
    // learns from it (an introduction's station, a ring's, a REGISTER's list of bindings) is kept
    // out of the log by then, in this message too (logger.ts keepAccountOutOfLogs). A request is
    // read here; a reply by the request that waits for it, which goes on once this has returned.
    const show = () => log.debug(`<<< RAW inbound:\n${headers._raw}${body ? "\n\n" + body : ""}\n---`);
    if (start.startsWith("SIP/2.0")) {
      setImmediate(show);
      const status = parseInt(start.split(" ")[1], 10);
      // Learn our public mapping from Flexisip's NAT annotations on our top Via.
      const via = headers["via"] || "";
      const rcv = /received=([^;,\s]+)/.exec(via)?.[1];
      const rp = /rport=(\d+)/.exec(via)?.[1];
      if (rcv) this.publicIp = rcv;
      if (rp) this.publicPort = parseInt(rp, 10);
      if (status < 200) return; // provisional
      const m = /branch=([^;,\s]+)/.exec(headers["via"] || "");
      const cb = m ? this.pendingResp.get(m[1]) : undefined;
      if (cb) cb({ status, headers, body });
      return;
    }
    const method = start.split(" ")[0];
    const callId = headers["call-id"] || "";
    if (method === "MESSAGE") {
      this.respondTo(headers, 200, "OK");
      this.readMessage(body); // in the log whole, with the rest of the request, once read (show)
    } else if (method === "OPTIONS") this.respondTo(headers, 200, "OK");
    else if (method === "INVITE") {
      // Inbound call to this account. On the doorbell (channel-account) client this is a
      // panel ring; `onInvite` surfaces it. We ring (180) but never answer (no media) or
      // decline, so the phone is undisturbed; the call releases cleanly on CANCEL/BYE.
      this.respondTo(headers, 100, "Trying");
      const toTag = rnd(10);
      this.respondTo(headers, 180, "Ringing", toTag); // ring, but never answer (no media stack)
      this.invites.set(callId, { headers, toTag, socket: this.socket });
      if (this.invites.size > MAX_INVITES) this.invites.delete(this.invites.keys().next().value!);
      if (this.onInvite) {
        // Expected inbound ring on a doorbell listener; the handler logs + routes it.
        try {
          this.onInvite({ headers, callId });
        } catch {
          /* handler errors must not break SIP processing */
        }
      } else {
        // No handler on this client (e.g. the instance account) - an inbound call here is
        // unexpected. We ring (180) but never answer (no media).
        log.warn(
          `INBOUND CALL: INVITE from ${callerName(headers["from"] || "")} ` +
            `(Call-ID ${callId}); no handler - not answered.`,
        );
      }
    } else if (method === "CANCEL") {
      this.respondTo(headers, 200, "OK"); // 200 to the CANCEL
      const inv = this.invites.get(callId);
      if (inv) {
        this.respondTo(inv.headers, 487, "Request Terminated", inv.toTag);
        this.invites.delete(callId);
      }
      log.info(`inbound call ${callId} canceled/ended`);
      this.callEnded(callId, "canceled");
    } else if (method === "BYE") {
      this.respondTo(headers, 200, "OK");
      this.invites.delete(callId);
      log.info(`inbound call ${callId} ended (BYE)`);
      this.callEnded(callId, "ended");
    } else if (method === "ACK")
      log.info(`inbound ACK for ${callId} - call established`);
    show();
  }

  /** An inbound call is over: whoever watches the calls (onCallEnd) is told. */
  private callEnded(callId: string, how: CallEnd): void {
    try {
      this.onCallEnd?.({ callId, how });
    } catch {
      /* handler errors must not break SIP processing */
    }
  }

  /** A connection closed: the calls that came on it can no longer be canceled to us, so they are
   *  over here. Only that connection's: connect() may have made a new one meanwhile. */
  private dropCalls(socket: SipSocket): void {
    for (const [callId, inv] of [...this.invites]) {
      if (inv.socket !== socket) continue;
      this.invites.delete(callId);
      log.info(`inbound call ${callId} over: its connection closed`);
      this.callEnded(callId, "connection closed");
    }
  }

  private respondTo(
    req: Record<string, string>,
    code: number,
    reason: string,
    toTag?: string,
  ) {
    let to = req["to"] || "";
    if (toTag && !/tag=/.test(to)) to += `;tag=${toTag}`;
    const routing = req["_raw"]
      ? copyRoutingHeaders(req["_raw"])
      : [`Via: ${req["via"] || ""}`];
    const resp =
      [
        `SIP/2.0 ${code} ${reason}`,
        ...routing,
        `From: ${req["from"] || ""}`,
        `To: ${to}`,
        `Call-ID: ${req["call-id"] || ""}`,
        `CSeq: ${req["cseq"] || ""}`,
        "Content-Length: 0",
      ].join("\r\n") + "\r\n\r\n";
    try {
      this.socket.write(resp);
    } catch {
      /* ignore */
    }
  }

  private readMessage(body: string) {
    let obj: unknown;
    try {
      obj = JSON.parse(body);
    } catch {
      return;
    }
    // Only an object is a message of the protocol. Anybody can send an account a MESSAGE, and this
    // runs in the socket's data handler, where a throw ends the add-on: a body of `null` did, on
    // reading its type, and so did an introduction whose MAC was not text.
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    const msg = obj as Record<string, unknown>;
    // introduction_resp is unsolicited (a device announcing itself on the shared account), so route
    // it by type via the hook rather than by id-correlation. Other replies correlate by body id.
    if (msg.type === "introduction_resp" && this.onIntroduction) {
      try {
        this.onIntroduction({ mac: textOf(msg.mac), name: textOf(msg.name) });
      } catch {
        /* a handler's error must not break SIP processing, as with the other hooks */
      }
      return;
    }
    const cb = typeof msg.id === "number" ? this.pendingMsg.get(msg.id) : undefined;
    if (cb) cb(msg);
  }

  // ---- public ----
  async register(expires = 3600): Promise<number> {
    const uuid = this.instance();
    const extra = [
      `Contact: ${this.contact()};+sip.instance="<urn:uuid:${uuid}>";reg-id=1`,
      `Expires: ${expires}`,
      "Supported: outbound, path, gruu",
    ];
    const res = await this.request(
      "REGISTER",
      `sip:${this.realm};transport=${this.transport}`,
      this.uri(),
      extra,
      "",
      this.callIdReg,
    );
    // On the 200, read our binding back from the Contact line carrying our instance uuid: the
    // expiry the registrar actually granted (which drives the refresh cadence).
    if (res && res.status === 200) {
      const line = (res.headers["_raw"] || "")
        .split("\r\n")
        .find((l) => CONTACT_LINE.test(l) && l.includes(uuid));
      // Granted lifetime: prefer `expires=` on OUR Contact binding, else the top-level `Expires`
      // header, else the value we requested (Flexisip echoes one of the first two).
      let granted = expires;
      const cexp = line && /;\s*expires=(\d+)/i.exec(line);
      const hexp = (res.headers["expires"] || "").trim();
      if (cexp) granted = parseInt(cexp[1], 10);
      else if (/^\d+$/.test(hexp)) granted = parseInt(hexp, 10);
      this.grantedExpires = granted;
      this.lastRegisterMs = Date.now();
      // DIAGNOSTIC: is OUR binding still in the registrar's response? On the synthesized 58A place
      // the station helper registers this SAME account on its own connection; if its +sip.instance
      // collides with ours it would REPLACE our binding (killing doorbell + door commands) rather
      // than add one. A "MISSING" here after the helper spawns is the smoking gun for that.
      log.debug(
        `our binding ${line ? "present" : "MISSING"} in the REGISTER 200 response`,
      );
      // Census of the OTHER bindings on this account (ours excluded by its instance uuid). A CallMe
      // account is shared, so this is where a call-forwarding device shows itself even when the HTTP
      // API lists no devices at all.
      this.otherBindings = (res.headers["_raw"] || "")
        .split("\r\n")
        .filter((l) => CONTACT_LINE.test(l) && !l.includes(uuid))
        .map((l) => ({
          contact: /<([^>]+)>/.exec(l)?.[1] || "",
          instanceId:
            /\+sip\.instance="?<?urn:uuid:([^">]+)>?"?/.exec(l)?.[1] || "",
          push: /pn-provider=|pn-prid=/i.test(l),
        }));
      try {
        this.onBindings?.(this.otherBindings);
      } catch {
        /* a handler's error must not fail the registration */
      }
      log.info(`registered (granted expires ${granted}s)`);
    }
    return res?.status ?? 0;
  }

  /** True when the registration should be refreshed: half the granted expiry has elapsed since the
   *  last successful REGISTER (or we never registered). Refreshing at half the granted lifetime
   *  leaves ample margin even if Flexisip caps the expiry well below what we asked for. */
  dueForReregister(): boolean {
    if (!this.lastRegisterMs) return true;
    const halfMs = Math.max(60, this.grantedExpires / 2) * 1000;
    return Date.now() - this.lastRegisterMs >= halfMs;
  }

  /** Bindings the registrar reported for this account at the last REGISTER, ours excluded. */
  bindings(): SipBinding[] {
    return this.otherBindings;
  }

  /** Send a CallMe MESSAGE (JSON body). Resolves when the message was delivered (a 2xx) or was not,
   *  with its reply still to come: `reply` resolves with the reply's body, matched by the body's id,
   *  or with null when the message was not delivered or no reply came within `timeoutMs` of the
   *  delivery. The app counts the same way: its reply timer starts over when the message is
   *  delivered (IdMatchingMessageSipClient.send). `timeoutMs` 0 waits for no reply. */
  async sendRequest(
    toUri: string,
    bodyObj: any,
    timeoutMs = 15000,
  ): Promise<{ status: number; reply: Promise<any> }> {
    const id = bodyObj.id as number;
    let settle!: (o: any) => void;
    const reply = new Promise<any>((resolve) => (settle = resolve));
    const done = (o: any) => {
      if (this.pendingMsg.get(id) === done) this.pendingMsg.delete(id);
      settle(o);
    };
    this.pendingMsg.set(id, done); // before it goes out: a reply can overtake the message's own 2xx

    const payload = JSON.stringify(bodyObj);
    const extra = [`Contact: ${this.contact()}`, "Content-Type: text/plain"];
    const res = await this.request("MESSAGE", toUri, toUri, extra, payload);
    const status = res?.status ?? 0;
    if (status < 200 || status >= 300 || timeoutMs <= 0) done(null);
    else {
      const timer = setTimeout(() => done(null), timeoutMs);
      void reply.then(() => clearTimeout(timer));
    }
    return { status, reply };
  }

  /** Send a CallMe MESSAGE (JSON body); optionally await the reply correlated by body.id. */
  async sendCallme(
    toUri: string,
    bodyObj: any,
    waitReply = true,
    timeoutMs = 15000,
  ): Promise<{ status: number; reply: any }> {
    const { status, reply } = await this.sendRequest(toUri, bodyObj, waitReply ? timeoutMs : 0);
    return { status, reply: await reply };
  }

  /** A reply that reached another of the add-on's accounts: matched like one that arrived here. A
   *  gateway sends its reply to the request's `response_uri`, and a camera request names the camera
   *  account there (ipercom.ts deviceCall), which the media helper holds: it hands the text on as
   *  it came. The app has one receiver for the messages of all its accounts
   *  (LinphoneMessageReceiverSipClient) in front of the same matching by id. */
  acceptReply(body: string): void {
    this.readMessage(body);
    // Once read, as every message is (dispatch), and whole: a line cut short can end inside an
    // account's name, and a name cut short is no longer matched (logger.ts keepAccountOutOfLogs).
    log.debug(`<<< MESSAGE handed on by a media helper:\n${body}\n---`);
  }
}
