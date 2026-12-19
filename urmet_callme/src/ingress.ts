// The Home Assistant ingress web UI: the page behind "Open Web UI", which Home Assistant shows,
// through its own proxy, to people who are logged in to it. Its job is to
// host the embedded go2rtc web UI (live camera streams) when video is enabled: go2rtc's UI uses
// relative paths, so it resolves under the ingress sub-path, and WebRTC/MSE signalling runs over the
// proxied WebSocket while media flows on go2rtc's own (host-networked) path. With video OFF there is
// nothing to show - the entities and the add-on log already report status - so we serve a blank page
// rather than a redundant status dashboard. (ingress: true also raises the add-on security rating.)
// The one exception is an add-on that is not working at all (not configured, not connected yet, its
// login refused): then there are no entities to tell, so the panel says it in a sentence (`notice`).
//
// The login is Home Assistant's, not the panel's: nothing here asks who is there. That holds only if
// nobody can walk around the proxy, and under host networking the port is on every interface of the
// machine. So the server itself serves Home Assistant's proxy and no one else (`fromIngressProxy`),
// which is what Home Assistant asks of every ingress page. Anyone else is told so in a sentence and
// gets nothing: not the cameras' pages, not what state the add-on is in.
//
// What of go2rtc the panel shows goes through the same filter as the API port (go2rtcGate.ts): a
// person logged in to Home Assistant gets the cameras' pages, and the panel changes no stream either.
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import {
  asksForWebSocket,
  forwardRequest,
  forwardUpgrade,
  GO2RTC_API_SOCKET,
  refusal,
  refuse,
  refuseUpgrade,
} from "./go2rtcGate.js";
import { logger } from "./logger.js";

const log = logger("ingress");

export const INGRESS_PORT = 8098; // must match config.yaml `ingress_port`

/** Home Assistant's ingress proxy as this server sees it: the Supervisor, whose address on the
 *  add-ons' network is fixed. It is the one address Home Assistant's guide for these pages ("Add a
 *  web interface with ingress") tells an add-on to accept, refusing every other. */
export const INGRESS_PROXY = "172.30.32.2";

/** Whether a connection comes from Home Assistant's proxy. The server listens on IPv4 only, so a
 *  peer's address is plain dotted text; anything else is not the proxy. */
export function fromIngressProxy(remoteAddress: string | undefined): boolean {
  return remoteAddress === INGRESS_PROXY;
}

const REFUSAL =
  "This page is served through Home Assistant only. Open it from the add-on's page there: Open Web UI.\n";

/** A refused request's address, as the log shows it: its start. Anyone on the network can send one,
 *  each as long as Node takes a request's head (16 KiB), and at `debug` each is a line. */
const shownUrl = (req: IncomingMessage) => (req.url ?? "").slice(0, 120);

// A blank, theme-aware page (CSS system color `Canvas` follows the viewer's light/dark theme).
// `refresh` is set only while waiting for go2rtc to come up, so the panel self-heals into the camera
// UI once it answers; the video-off page is static.
function blankPage(refreshSeconds?: number): string {
  const refresh = refreshSeconds
    ? `<meta http-equiv="refresh" content="${refreshSeconds}">`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">${refresh}
<title>Urmet CallMe</title>
<style>:root{color-scheme:light dark}html,body{margin:0;height:100%;background:Canvas}</style>
</head><body></body></html>`;
}

/** A page that says one thing, for while the add-on is not working. It reloads itself, so it gives
 *  way to the camera UI (or to a newer notice) without anyone touching it. */
export function noticePage(text: string): string {
  const escaped = text.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="10">
<title>Urmet CallMe</title>
<style>:root{color-scheme:light dark}html,body{margin:0;height:100%;background:Canvas;color:CanvasText}
body{display:flex;align-items:center;justify-content:center;font:16px/1.5 system-ui,sans-serif}
p{max-width:36em;margin:1.5em}</style>
</head><body><p>${escaped}</p></body></html>`;
}

export interface IngressPanel {
  /** Say `text` on the panel in place of what it shows otherwise; with nothing, back to that. */
  notice(text?: string): void;
}

function sendPage(res: ServerResponse, html: string): void {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

/** The panel's server, not listening yet. `letIn` says whose connections are served: Home
 *  Assistant's proxy and nobody else (the tests, which cannot come from that address, say otherwise
 *  to see what the proxy gets). `go2rtcApi`: the socket go2rtc serves its API on. */
export function ingressServer(
  videoEnabled: boolean,
  go2rtcApi: string = GO2RTC_API_SOCKET,
  letIn: (remoteAddress: string | undefined) => boolean = fromIngressProxy,
): { server: Server; panel: IngressPanel } {
  let notice: string | undefined;
  // HTTP: with video on, proxy to go2rtc (its camera UI), through the filter; on connection error
  // (go2rtc still starting) serve a short auto-refreshing blank page so it self-heals. With video
  // off, always blank. A notice comes before either, and who is asking (`stranger`) before everything.
  const stranger = (req: IncomingMessage): boolean => {
    const from = req.socket.remoteAddress;
    if (letIn(from)) return false;
    log.debug(`refused ${req.method} ${shownUrl(req)} from ${from}: only Home Assistant's proxy (${INGRESS_PROXY}) is served`);
    return true;
  };
  const server = createServer((req, res) => {
    if (stranger(req)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
      return void res.end(REFUSAL);
    }
    if (notice !== undefined) return void sendPage(res, noticePage(notice));
    if (!videoEnabled) return void sendPage(res, blankPage());
    const why = refusal(req, false);
    if (why) {
      log.debug(`panel: refused ${req.method} ${shownUrl(req)}: ${why}`);
      return refuse(res);
    }
    forwardRequest(req, res, go2rtcApi, () => sendPage(res, blankPage(3)));
  });
  // WebSocket: forward the upgrade to go2rtc (its WebRTC/MSE players signal over ws). Only meaningful
  // with video on, and only for Home Assistant's proxy; otherwise drop it.
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (stranger(req) || !videoEnabled || notice !== undefined) return void socket.destroy();
    const why = asksForWebSocket(req) ? refusal(req, true) : "an upgrade to something else than a WebSocket";
    if (why) {
      log.debug(`panel: refused ${req.method} ${shownUrl(req)}: ${why}`);
      return refuseUpgrade(socket);
    }
    forwardUpgrade(req, socket, head, go2rtcApi);
  });
  return {
    server,
    panel: {
      notice: (text) => {
        notice = text;
      },
    },
  };
}

export function startIngressServer(videoEnabled: boolean): IngressPanel {
  const { server, panel } = ingressServer(videoEnabled);
  server.on("error", (e) =>
    log.error(`ingress server error: ${(e as Error).message}`),
  );
  // Every IPv4 interface: on which of this machine's addresses the proxy's connection arrives is the
  // Supervisor's business (today the gateway of the add-ons' network). Who is served is not.
  server.listen(INGRESS_PORT, "0.0.0.0", () =>
    log.info(
      videoEnabled
        ? `ingress panel on :${INGRESS_PORT}, for Home Assistant only (go2rtc's camera pages, when it is up)`
        : `ingress panel on :${INGRESS_PORT}, for Home Assistant only (blank - video off)`,
    ),
  );
  return panel;
}
