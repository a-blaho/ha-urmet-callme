// The pieces of the camera pipeline that both video services (video.ts for Ipercom, twoVoiceStation.ts for
// 2Voice) share: the address a camera's media is published to, the FIFOs of the audio that goes the
// other way (announcements, the microphone), and the loopback HTTP control endpoint stream.sh, talk.sh
// and the helper call back into. The per-family call control stays in the services; only one of them
// runs at a time (index.ts).
//
// THE MEDIA PATH. The media helper relays the call's video and sound straight to go2rtc as two
// independent RTP streams (video-recv/campub.h), the way the official app plays them, so nothing here
// touches media. go2rtc starts a camera's stream on demand: it runs stream.sh with `{output}`, its own
// address for that stream, and waits for a publisher there. stream.sh passes the address to /call, the
// service hands it to the helper, and the helper connects.
import { execFileSync } from "node:child_process";
import { unlinkSync } from "node:fs";
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { logger } from "./logger.js";

const log = logger("camera");

export type ControlHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/** go2rtc's address for a camera's stream, as /call received it from stream.sh: accepted only when it
 *  is the embedded go2rtc itself (`rtsp://127.0.0.1:<its RTSP port>/<name>`). go2rtc's API is open on
 *  the LAN and lets a client pick stream.sh's arguments, so the address is checked here as well as in
 *  stream.sh and in the helper: the camera must never be sent anywhere else. */
export function publishAddress(out: string | null, rtspPort: number): string | undefined {
  const m = /^rtsp:\/\/127\.0\.0\.1:(\d{1,5})\/[0-9A-Za-z_-]{1,128}$/.exec(out ?? "");
  return m && Number(m[1]) === rtspPort ? (out as string) : undefined;
}

/** (Re)create the given paths as real FIFOs. The helper opens them O_RDWR|O_CREAT, so without a FIFO
 *  already there O_CREAT would make a plain file; a stale FIFO from a previous run is replaced. */
export function makeFifos(...paths: string[]): void {
  for (const p of paths) {
    try {
      unlinkSync(p);
    } catch {
      /* not there */
    }
    execFileSync("mkfifo", [p]);
  }
}

/** Bind the control endpoint on 127.0.0.1 and an EPHEMERAL port (0): the OS picks a free one, so a
 *  host-network clash on a fixed port (8099 was taken by Zigbee2MQTT on a real install) can't happen.
 *  The port is handed to stream.sh (argv $3) and the helper (RECV_*_URL). Resolves once listening. */
export function listenControl(
  handler: ControlHandler,
  tag: string,
): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    // An async handler's rejection would otherwise be an unhandled one (Node exits) with the response
    // left open: log it and fail the request.
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((e) => {
        log.error(`${tag}: ${req.method} ${req.url}: ${(e as Error).message}`);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
  });
  // Without an 'error' handler an EADDRINUSE (e.g. a respawn race) is an unhandled 'error' event
  // that crashes the process.
  server.on("error", (e) => log.error(`${tag} error: ${(e as Error).message}`));
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      log.info(`${tag} on 127.0.0.1:${port}`);
      resolve({ server, port });
    });
  });
}
