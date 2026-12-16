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
// So a request goes on only in the shape the card and the pages give it: one of their paths, with
// the method that path is for, and a query that names one of the add-on's streams (`src`, once) and
// says nothing else, except what a player tells about itself. Everything else gets a 403 here and
// never reaches go2rtc.
import {
  createServer,
  IncomingHttpHeaders,
  IncomingMessage,
  request as httpRequest,
  Server,
  ServerResponse,
} from "node:http";
import { connect as netConnect } from "node:net";
import type { Duplex } from "node:stream";
import { logger } from "./logger.js";

const log = logger("go2rtc");

/** Where go2rtc serves its API: a socket of this container's own (go2rtc.ts writes it into go2rtc's
 *  config), which only this filter and the panel connect to. */
export const GO2RTC_API_SOCKET = "/tmp/go2rtc-api.sock";

/** A stream of the add-on's own, as go2rtc.ts names them. */
export const OWN_STREAM = /^urmet_cam_(?:0|[1-9]\d{0,3})$/;

/** The largest body passed on: a WebRTC offer, some kilobytes. */
export const MAX_BODY = 256 * 1024;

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
// the signalling of the card and the pages, "/api/webrtc" a plain offer, "/api/frame.jpeg" a still.
const RULES: Readonly<Record<string, Rule>> = {
  "/api": { methods: READ, websocket: false, query: "none" },
  "/api/streams": {
    methods: READ,
    websocket: false,
    query: "stream-or-none",
    also: { video: CODECS, audio: CODECS, microphone: CODECS },
  },
  "/api/ws": { methods: ["GET"], websocket: true, query: "stream", also: { media: MEDIA } },
  "/api/webrtc": { methods: ["POST"], websocket: false, query: "stream" },
  "/api/frame.jpeg": { methods: READ, websocket: false, query: "stream" },
};

/** Why a request may not go on to go2rtc, or nothing when it may. `websocket`: it asks for one.
 *  Fixed words, never anything of the request: the answer goes to whoever asked. */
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
  const rule = RULES[path];
  if (!rule) {
    // A page: read, and that is all. The query is the page's own (go2rtc's file server ignores it).
    if (path.startsWith("/api") || !PAGE.test(path)) return "not a path of go2rtc's pages or of the card";
    if (websocket) return "a WebSocket is served on /api/ws only";
    return READ.includes(method) ? undefined : "a page is only read";
  }
  if (websocket !== rule.websocket) return websocket ? "a WebSocket is served on /api/ws only" : "/api/ws is a WebSocket";
  if (!rule.methods.includes(method)) return "not a method this path takes";
  if (method === "POST") {
    const length = req.headers["content-length"];
    if (req.headers["transfer-encoding"] || !length || !/^\d{1,9}$/.test(length) || Number(length) > MAX_BODY)
      return "a body without its length, or longer than an offer";
  }
  const params = new URLSearchParams(query);
  if (rule.query === "none") return query ? "a query this path does not take" : undefined;
  if (rule.query === "stream-or-none" && !query) return undefined;
  const src = params.getAll("src");
  if (src.length !== 1 || !OWN_STREAM.test(src[0])) return "not one of the add-on's streams";
  for (const key of new Set(params.keys())) {
    if (key === "src") continue;
    const shape = rule.also?.[key];
    const values = params.getAll(key);
    if (!shape || values.length !== 1 || !shape.test(values[0])) return "a query this path does not take";
  }
  return undefined;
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

/** Hand a WebSocket over to go2rtc's API: the request as it came, then the bytes both ways. */
export function forwardUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, socketPath: string): void {
  const up = netConnect({ path: socketPath }, () => {
    let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    up.write(raw + "\r\n");
    if (head && head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on("error", () => socket.destroy());
  socket.on("error", () => up.destroy());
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
 *  is tried again every RETRY_MS, with one line in the log, until it is free. */
export function startGate(
  port: number,
  socketPath: string = GO2RTC_API_SOCKET,
  retryMs = RETRY_MS,
): { stop(): void } {
  const server = gateServer(socketPath);
  let stopped = false;
  let failed = false;
  let retry: NodeJS.Timeout | undefined;
  const open = () => {
    server.listen(port, () => {
      if (failed) log.info(`API port :${port} is free again: the cameras are served there`);
    });
  };
  server.on("error", (e: NodeJS.ErrnoException) => {
    if (stopped) return;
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
    stop() {
      stopped = true;
      clearTimeout(retry);
      server.closeAllConnections();
      server.close();
    },
  };
}
