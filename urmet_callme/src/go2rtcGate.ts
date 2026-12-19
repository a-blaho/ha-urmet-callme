// The only way to the embedded go2rtc's API (go2rtc.ts). go2rtc serves it on a socket inside this
// container (GO2RTC_API_SOCKET), which nothing outside the add-on can reach, and this filter serves
// the API port in its place: to the LAN (the WebRTC card's `server:`) and, through the panel, to Home
// Assistant's proxy (ingress.ts). It passes on what the card and go2rtc's own stream pages ask, for
// the add-on's own streams, and nothing else (`refusal`).
//
// Why a filter, and not go2rtc's own switches alone. The card cannot carry a login, and what go2rtc's
// switches leave open is still too much. Measured on the image's go2rtc (1.9.14):
//   - /api/streams takes PUT, PATCH and DELETE. Anyone on the LAN replaced `urmet_cam_0`'s source with
//     an address of their own, and go2rtc wrote it into its config. The viewers then saw that picture
//     as the entrance's. The same request could also remove the stream.
//   - Every endpoint that opens a stream takes an address in place of a stream's name (`src`), and
//     sometimes a `name` or a `dst` beside it. go2rtc then connected wherever it was told, even to a
//     service on this machine's loopback (an RTSP DESCRIBE, an HTTP POST). With `name` it replaced a
//     stream's source, and with `dst` it took media from the caller INTO a stream.
//   - A plain offer (POST /api/webrtc) whose media only go to go2rtc made the caller a source of the
//     stream it named, `src` or not (ExchangeSDP decides from the offer): video of anyone's choosing
//     as the entrance's, for a viewer whose call did not come. The card and the pages signal over
//     /api/ws, where `src` makes the caller a viewer and nothing else, so that path is not passed.
//   - On /api/ws, once it is open, go2rtc takes an offer as JSON ("webrtc") with ICE servers of the
//     sender's choosing in it (`ice_servers`), and then contacts them, wherever they are: a STUN or
//     TURN request from this machine to any address, the LAN's and its own included.
// So a request goes on only in the shape the card and the pages give it: one of their paths, with
// the method that path is for, and a query that names one of the add-on's streams (`src`, once) and
// says nothing else, except what a player tells about itself. Everything else gets a 403 here and
// never reaches go2rtc. On /api/ws the same goes for every message the client sends (ClientFrames):
// one of the kinds the card and the pages send, with text or nothing as its value, or the
// connection is closed.
import {
  createServer,
  IncomingHttpHeaders,
  IncomingMessage,
  request as httpRequest,
  Server,
  ServerResponse,
  STATUS_CODES,
} from "node:http";
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { logger } from "./logger.js";

const log = logger("go2rtc");

/** Where go2rtc serves its API: a socket of this container's own (go2rtc.ts writes it into go2rtc's
 *  config), which only this filter and the panel connect to. */
export const GO2RTC_API_SOCKET = "/tmp/go2rtc-api.sock";

/** A stream of the add-on's own, as go2rtc.ts names them. */
export const OWN_STREAM = /^urmet_cam_(?:0|[1-9]\d{0,3})$/;

// go2rtc's static pages (index.html, stream.html, video-rtc.js, ...): one name, one extension.
const PAGE = /^\/(?:[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,8})?$/;
// The characters a query of the card or of the pages is made of. Percent-escapes only when they are
// whole: go2rtc drops a pair it cannot decode, so the two would read such a query differently.
const QUERY_TEXT = /^[A-Za-z0-9_.~+=&,%-]*$/;
const BAD_ESCAPE = /%(?![0-9A-Fa-f]{2})/;
// What a player tells about itself: the codecs it takes (a probe), the media it wants (webrtc.html).
const CODECS = /^[A-Za-z0-9,]*$/;
const MEDIA = /^[A-Za-z0-9 ,]*$/;

type Rule = {
  methods: readonly string[];
  /** A WebSocket, and only that. */
  websocket: boolean;
  /** What the query must hold: nothing; one of the add-on's streams; that, or nothing (the list). */
  query: "none" | "stream" | "stream-or-none";
  /** What else it may say, once each, beside `src`. */
  also?: Readonly<Record<string, RegExp>>;
};
const READ = ["GET", "HEAD"];
// The paths go2rtc.ts lets go2rtc register (its allow_paths), and how they are used: "/api" is the
// version line of the pages, "/api/streams" the list (and a stream's details, or a probe of it), "/api/ws"
// the signalling of the card and the pages, "/api/frame.jpeg" a still. None of them is sent a body.
const RULES: Readonly<Record<string, Rule>> = {
  "/api": { methods: READ, websocket: false, query: "none" },
  "/api/streams": {
    methods: READ,
    websocket: false,
    query: "stream-or-none",
    also: { video: CODECS, audio: CODECS, microphone: CODECS },
  },
  "/api/ws": { methods: ["GET"], websocket: true, query: "stream", also: { media: MEDIA } },
  "/api/frame.jpeg": { methods: READ, websocket: false, query: "stream" },
};

/** Why a request may not go on to go2rtc, or nothing when it may. `websocket`: it asks for one.
 *  Fixed words, never anything of the request: the answer goes to whoever asked. A path and a query
 *  key are looked up among the rules' own names only: `constructor`, `__proto__` and `toString` are
 *  names every object answers to, and a query naming one got its function as a shape to test the
 *  value with, whose throw ended the add-on. */
export function refusal(
  req: { method?: string; url?: string; headers: IncomingHttpHeaders },
  websocket: boolean,
): string | undefined {
  const target = req.url ?? "";
  const q = target.indexOf("?");
  const path = q < 0 ? target : target.slice(0, q);
  const query = q < 0 ? "" : target.slice(q + 1);
  if (!QUERY_TEXT.test(query) || BAD_ESCAPE.test(query)) return "a query the pages never send";
  const method = req.method ?? "";
  const rule = Object.hasOwn(RULES, path) ? RULES[path] : undefined;
  if (!rule) {
    // A page: read, and that is all. The query is the page's own (go2rtc's file server ignores it).
    if (path.startsWith("/api") || !PAGE.test(path)) return "not a path of go2rtc's pages or of the card";
    if (websocket) return "a WebSocket is served on /api/ws only";
    return READ.includes(method) ? undefined : "a page is only read";
  }
  if (websocket !== rule.websocket) return websocket ? "a WebSocket is served on /api/ws only" : "/api/ws is a WebSocket";
  if (!rule.methods.includes(method)) return "not a method this path takes";
  const params = new URLSearchParams(query);
  if (rule.query === "none") return query ? "a query this path does not take" : undefined;
  if (rule.query === "stream-or-none" && !query) return undefined;
  const src = params.getAll("src");
  if (src.length !== 1 || !OWN_STREAM.test(src[0])) return "not one of the add-on's streams";
  for (const key of new Set(params.keys())) {
    if (key === "src") continue;
    const shape = rule.also && Object.hasOwn(rule.also, key) ? rule.also[key] : undefined;
    const values = params.getAll(key);
    if (!shape || values.length !== 1 || !shape.test(values[0])) return "a query this path does not take";
  }
  return undefined;
}

// What the card and the pages send on /api/ws (video-rtc.js and webrtc.html, the card's and
// go2rtc's): a JSON object with one of these as its `type`, and text (an offer's SDP, a candidate,
// the codecs a player takes) or nothing as its `value`. go2rtc also takes "webrtc", an offer as
// JSON, which can carry ICE servers for it to contact: nobody here sends that.
const WS_KINDS = new Set(["webrtc/offer", "webrtc/candidate", "mse", "mp4", "mjpeg", "hls"]);
// The longest message passed on: a browser's offer is a few kilobytes.
const WS_MESSAGE_MAX = 64 * 1024;

/** A message a client sent on /api/ws, as go2rtc is to get it: written anew from what was read, so
 *  that go2rtc reads exactly what was checked (its JSON reader takes a name in any case, and the
 *  last of two of the same name); or why it may not go on. Fixed words, as for a request. */
export function cardMessage(payload: Buffer): { json: string } | { why: string } {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
  } catch {
    return { why: "a message that is not text" };
  }
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return { why: "a message that is not JSON" };
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) return { why: "a message that is not a JSON object" };
  if (Object.keys(message).some((k) => k !== "type" && k !== "value")) return { why: "a message with more than a type and a value" };
  const { type, value } = message as { type?: unknown; value?: unknown };
  if (typeof type !== "string" || !WS_KINDS.has(type)) return { why: "a message of a kind the card and the pages do not send" };
  if (value !== undefined && typeof value !== "string") return { why: "a message whose value is not text" };
  return { json: JSON.stringify(value === undefined ? { type } : { type, value }) };
}

/** `text` as a client's frame (RFC 6455): one text frame, masked, as a client sends it. */
function clientFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const n = payload.length;
  const head = n < 126 ? 2 : n < 65536 ? 4 : 10;
  const frame = Buffer.allocUnsafe(head + 4 + n);
  frame[0] = 0x81; // the whole message, text
  if (n < 126) frame[1] = 0x80 | n;
  else if (n < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(n, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(n), 2);
  }
  const mask = randomBytes(4);
  mask.copy(frame, head);
  for (let i = 0; i < n; i++) frame[head + 4 + i] = payload[i] ^ mask[i & 3];
  return frame;
}

/** The client's side of an open /api/ws, read frame by frame. A message the card or the pages
 *  could have sent goes on (`pass`), written anew (cardMessage); a ping, a pong or a close goes on
 *  as it came; anything else (another kind of message, a binary one, a frame out of shape, an
 *  extension nobody agreed on) ends the connection (`refuse`), and nothing after it is read. A
 *  message in pieces is put together in one buffer, grown as it fills, so that what it holds is its
 *  bytes and never its count of pieces: a client may send empty pieces without end, and a list of
 *  them grew with every one, at six bytes a piece on the wire. */
export class ClientFrames {
  private buffered: Buffer = Buffer.alloc(0);
  private message: Buffer = Buffer.alloc(0); // the text message being put together: its first `size` bytes
  private size = 0;
  private open = false; // a message has begun and not ended
  private over = false;

  constructor(
    private readonly pass: (frame: Buffer) => void,
    private readonly refuse: (why: string) => void,
  ) {}

  push(chunk: Buffer): void {
    if (this.over) return;
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk;
    for (;;) {
      const frame = this.next();
      if (frame === null) return; // the rest is still to come
      const why = typeof frame === "string" ? frame : this.take(frame);
      if (why) {
        this.over = true;
        this.buffered = Buffer.alloc(0);
        return this.refuse(why);
      }
    }
  }

  /** The next whole frame, taken off the buffer; null while it is not all there; or why it may not
   *  go on, as soon as its header says so. */
  private next(): { fin: boolean; opcode: number; payload: Buffer; raw: Buffer } | string | null {
    const b = this.buffered;
    if (b.length < 2) return null;
    if (b[0] & 0x70) return "a frame with an extension nobody agreed on";
    if (!(b[1] & 0x80)) return "a frame a client did not mask";
    let length = b[1] & 0x7f;
    let at = 2;
    if (length === 126) {
      if (b.length < 4) return null;
      length = b.readUInt16BE(2);
      at = 4;
    } else if (length === 127) {
      if (b.length < 10) return null;
      const long = b.readBigUInt64BE(2);
      if (long > BigInt(WS_MESSAGE_MAX)) return "a message too long";
      length = Number(long);
      at = 10;
    }
    if (length > WS_MESSAGE_MAX) return "a message too long";
    const end = at + 4 + length;
    if (b.length < end) return null;
    const payload = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) payload[i] = b[at + 4 + i] ^ b[at + (i & 3)];
    this.buffered = b.subarray(end);
    return { fin: (b[0] & 0x80) !== 0, opcode: b[0] & 0x0f, payload, raw: b.subarray(0, end) };
  }

  /** What a whole frame does; why not, when it may not go on. */
  private take(f: { fin: boolean; opcode: number; payload: Buffer; raw: Buffer }): string | undefined {
    if (f.opcode >= 0x8) {
      // ping, pong, close: between the frames of a message too, never in pieces, short
      if (f.opcode > 0xa) return "a frame of a kind WebSocket does not have";
      if (!f.fin || f.payload.length > 125) return "a control frame out of shape";
      this.pass(f.raw);
      return undefined;
    }
    if (f.opcode === 0x1) {
      if (this.open) return "a message begun inside another";
      this.open = true;
    } else if (f.opcode === 0x0) {
      if (!this.open) return "the rest of a message that has not begun";
    } else if (f.opcode === 0x2) {
      return "a binary message: the card and the pages send text";
    } else {
      return "a frame of a kind WebSocket does not have";
    }
    const size = this.size + f.payload.length;
    if (size > WS_MESSAGE_MAX) return "a message too long";
    if (size > this.message.length) {
      const grown = Buffer.allocUnsafe(Math.min(WS_MESSAGE_MAX, Math.max(size, 2 * this.message.length, 1024)));
      this.message.copy(grown, 0, 0, this.size);
      this.message = grown;
    }
    f.payload.copy(this.message, this.size);
    this.size = size;
    if (!f.fin) return undefined;
    const message = cardMessage(this.message.subarray(0, this.size));
    this.message = Buffer.alloc(0);
    this.size = 0;
    this.open = false;
    if ("why" in message) return message.why;
    this.pass(clientFrame(message.json));
    return undefined;
  }
}

/** Whether an upgrade asks for a WebSocket (the only kind go2rtc serves). */
export function asksForWebSocket(req: IncomingMessage): boolean {
  return (req.headers.upgrade ?? "").toLowerCase() === "websocket";
}

/** Pass a request on to go2rtc's API and its answer back. `unreachable`: go2rtc is not there (not
 *  started yet, or between two of its runs), and nothing has been answered yet. */
export function forwardRequest(
  req: IncomingMessage,
  res: ServerResponse,
  socketPath: string,
  unreachable: () => void,
): void {
  const proxyReq = httpRequest(
    { socketPath, path: req.url, method: req.method, headers: req.headers },
    (pr) => {
      res.writeHead(pr.statusCode || 502, pr.headers);
      pr.pipe(res);
    },
  );
  proxyReq.on("error", () => {
    if (res.headersSent) return void res.end();
    unreachable();
  });
  req.pipe(proxyReq);
}

/** Hand a WebSocket over to go2rtc's API: the request with its own headers and, once go2rtc has
 *  switched the connection over (101), go2rtc's bytes to the client as they come, and the client's
 *  messages to go2rtc as the card and the pages send them (ClientFrames). Nothing of the client's
 *  goes on before that: go2rtc answers a handshake it turns down (a version it does not take, a key
 *  missing) with an ordinary HTTP error and keeps the connection open, and what the client wrote
 *  behind the handshake was read by go2rtc as requests of their own, past this filter (measured on
 *  1.9.14: a PUT behind a refused handshake added a stream). A handshake turned down gets go2rtc's
 *  status, in fixed words, and both connections are closed. No extension is asked for on the
 *  client's behalf (compression would hide the messages from the filter): go2rtc agrees to none
 *  anyway, and a frame that uses one is refused. */
export function forwardUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, socketPath: string): void {
  const headers = { ...req.headers };
  delete headers["sec-websocket-extensions"];
  const up = httpRequest({ socketPath, path: req.url, method: req.method, headers, agent: false });
  up.on("upgrade", (res: IncomingMessage, go2rtc: Duplex, go2rtcHead: Buffer) => {
    let raw = `HTTP/1.1 101 ${STATUS_CODES[101]}\r\n`;
    for (let i = 0; i < res.rawHeaders.length; i += 2) raw += `${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}\r\n`;
    socket.write(raw + "\r\n");
    if (go2rtcHead.length) socket.write(go2rtcHead);
    let held = false; // the client is not read while go2rtc has not taken what it was given
    const frames = new ClientFrames(
      (frame) => {
        if (go2rtc.write(frame) || held) return;
        held = true;
        socket.pause();
        go2rtc.once("drain", () => {
          held = false;
          socket.resume();
        });
      },
      (why) => {
        log.debug(`API port: a WebSocket from ${req.socket.remoteAddress} closed: ${why}`);
        socket.destroy();
        go2rtc.destroy();
      },
    );
    go2rtc.on("error", () => socket.destroy());
    socket.on("close", () => go2rtc.destroy());
    socket.on("end", () => go2rtc.end());
    go2rtc.pipe(socket);
    if (head.length) frames.push(head);
    socket.on("data", (chunk: Buffer) => frames.push(chunk));
  });
  up.on("response", (res: IncomingMessage) => {
    res.resume();
    const status = res.statusCode && res.statusCode >= 400 && res.statusCode <= 599 ? res.statusCode : 502;
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  up.on("error", () => socket.destroy());
  socket.on("error", () => up.destroy());
  up.end();
}

const REFUSED = "This port serves the add-on's cameras to the WebRTC card and go2rtc's stream pages, and nothing else.\n";

/** Refuse a request in words that say nothing of it. */
export function refuse(res: ServerResponse): void {
  res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
  res.end(REFUSED);
}

/** Refuse a WebSocket the same way. */
export function refuseUpgrade(socket: Duplex): void {
  socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(REFUSED)}\r\n\r\n${REFUSED}`);
}

/** Debug only: a LAN that scans ports would fill the log otherwise. */
function noteRefusal(req: IncomingMessage, why: string): void {
  log.debug(`API port: refused ${req.method} ${(req.url ?? "").slice(0, 120)} from ${req.socket.remoteAddress}: ${why}`);
}

/** The filter's server, not listening yet. */
export function gateServer(socketPath: string = GO2RTC_API_SOCKET): Server {
  const server = createServer((req, res) => {
    const why = refusal(req, false);
    if (why) {
      noteRefusal(req, why);
      return refuse(res);
    }
    forwardRequest(req, res, socketPath, () => {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("go2rtc is not up yet; try again in a moment.\n");
    });
  });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const why = asksForWebSocket(req) ? refusal(req, true) : "an upgrade to something else than a WebSocket";
    if (why) {
      noteRefusal(req, why);
      return refuseUpgrade(socket);
    }
    forwardUpgrade(req, socket, head, socketPath);
  });
  // A request the parser cannot read gets no answer: it is no request of the card's.
  server.on("clientError", (_e, socket) => socket.destroy());
  return server;
}

/** How long to wait before the API port is tried again when it cannot be had. */
const RETRY_MS = 10000;

/** Serve the API port on every interface, as go2rtc did. A port that is taken (another go2rtc, say)
 *  is tried again every RETRY_MS, with one line in the log, until it is free. A server that listens
 *  reports a connection it could not take (no file descriptor left, say) as an error too: that is no
 *  reason to listen again, which throws on a listening server and ended the add-on. A run of those
 *  is a line in the log, and another with their count once a connection is taken again. */
export function startGate(
  port: number,
  socketPath: string = GO2RTC_API_SOCKET,
  retryMs = RETRY_MS,
): { server: Server; stop(): void } {
  const server = gateServer(socketPath);
  let stopped = false;
  let failed = false;
  let untaken = 0;
  let retry: NodeJS.Timeout | undefined;
  // One listener for every try: listen() keeps the callback it is given when the port is taken, so
  // a port taken for long gathered one a try (Node warned of a leak past ten) and as many lines that
  // it was free again.
  server.on("listening", () => {
    if (failed) log.info(`API port :${port} is free again: the cameras are served there`);
  });
  const open = () => server.listen(port);
  server.on("connection", () => {
    if (!untaken) return;
    log.info(`API port :${port} takes connections again (${untaken} could not be taken)`);
    untaken = 0;
  });
  server.on("error", (e: NodeJS.ErrnoException) => {
    if (stopped) return;
    if (server.listening) {
      if (!untaken++) log.warn(`API port :${port}: a connection could not be taken (${e.code ?? e.message})`);
      return;
    }
    if (!failed)
      log.error(
        `API port :${port} cannot be served (${e.code ?? e.message}): the WebRTC card cannot reach the cameras ` +
          `until it can. Another go2rtc on it? Free the port, or set go2rtc_api_port. Trying again every ${retryMs / 1000} s`,
      );
    failed = true;
    retry = setTimeout(open, retryMs);
  });
  open();
  return {
    server,
    stop() {
      stopped = true;
      clearTimeout(retry);
      server.closeAllConnections();
      server.close();
    },
  };
}
