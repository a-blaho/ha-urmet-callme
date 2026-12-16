// The camera pipeline, which both families' cameras share: what a camera is to the rest of the add-on
// (Camera), the one go2rtc and the one loopback HTTP control endpoint its two scripts call into
// (CameraPipeline: stream.sh for a viewer, talk.sh for a viewer's microphone), the address a camera's
// media is published to, the FIFOs of the audio that goes the other way (announcements, the
// microphone), and the start of a media helper.
// The call control stays with the family's service (video.ts for Ipercom, twoVoiceStation.ts for
// 2Voice), each behind the same Camera: an account with both families gets the cameras of both, as
// in the app. Until 1.6.1 each service ran a go2rtc and an endpoint of its own, so only one of them
// could, and an account with both had video for its Ipercom places only.
//
// THE MEDIA PATH. The media helper relays the call's video and sound straight to go2rtc as two
// independent RTP streams (video-recv/campub.h), the way the official app plays them, so nothing here
// touches media. go2rtc starts a camera's stream on demand: it runs stream.sh with `{output}`, its own
// address for that stream, and waits for a publisher there. stream.sh passes the address to /call, the
// service hands it to the helper, and the helper connects.
import { execFileSync } from "node:child_process";
import { unlinkSync } from "node:fs";
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { Go2rtcProcess, go2rtcConfig, type Go2rtcPorts } from "./go2rtc.js";
import { startGate } from "./go2rtcGate.js";
import { isDebug, logger } from "./logger.js";
import { childEnv, spawnHelper, type HelperChild } from "./proc.js";

const log = logger("camera");

export type ControlHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/** What someone who asked for a camera is told (stream.sh, through /call): it is on its way to
 *  them, or it is not, and why. `why` reaches the viewer's screen through go2rtc, whose API is open
 *  on the LAN: fixed words and the place's result, never a name, an id or an address. */
export type ViewResult = { ok: true } | { ok: false; why: string };

/** A camera, whichever family serves it: one stream in go2rtc and, with two-way audio, one
 *  microphone switch. What the pipeline and the entities need of it, and nothing of how its call
 *  comes about (an Ipercom panel is asked to call; a 2Voice station is called). */
export interface Camera {
  readonly placeId: string;
  /** What tells it apart from the other cameras of its place, in an entity's id: an Ipercom panel's
   *  topological code; "2voice" for the one camera a 2Voice place has. */
  readonly key: string;
  readonly name: string;
  /** Two-way audio: the FIFO talk.sh copies a viewer's microphone into. None: its stream takes no
   *  microphone. */
  readonly micFifo?: string;
  /** A viewer waits at `out`, go2rtc's address for the camera's stream. */
  view(out: string): Promise<ViewResult>;
  /** A viewer's microphone asks to be let in (talk.sh, every second until it is): why not now, or
   *  nothing once it is. */
  talk(): string | undefined;
  /** Its microphone switch, which is its call's, like the app's microphone button: `set` answers
   *  the state it is in afterwards ("on" does not take without a call on view). */
  microphoneOn(): boolean;
  setMicrophone(on: boolean): boolean;
}

/** A family's cameras, to whoever shows them (cameras.ts). */
export interface CameraService {
  /** Its cameras, in an order that stays: the pipeline numbers the streams by it. */
  cameras(): Camera[];
  /** End the place's camera call now (the "hang up" button). Whether there was one. */
  hangup(placeId: string): boolean | Promise<boolean>;
  /** A camera's microphone switch went off without a command: with its call, or when a viewer came
   *  to it anew. Whoever shows the switches sets this. */
  onMicrophoneOff?: (camera: Camera) => void;
}

/** go2rtc's address for a camera's stream, as /call received it from stream.sh: accepted only when it
 *  is the embedded go2rtc itself (`rtsp://127.0.0.1:<its RTSP port>/<name>`). Nobody outside the
 *  add-on can add a stream to go2rtc or pick stream.sh's arguments today (go2rtcGate.ts), but the
 *  address is still checked here as well as in stream.sh and in the helper: the camera must never be
 *  sent anywhere else, whatever a later change lets through. */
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
    execFileSync("mkfifo", [p], { env: childEnv() });
  }
}

/** What a camera service does to the system: start its media helper, (re)create a FIFO (announcements
 *  and the microphone). A test hands the service stand-ins for both. */
export interface HelperProcs {
  spawn(command: string, args: string[], env: NodeJS.ProcessEnv): HelperChild;
  mkfifo(path: string): void;
}
export const realProcs: HelperProcs = { spawn: spawnHelper, mkfifo: (path) => makeFifos(path) };

/** What the pipeline does to the system. A test hands it stand-ins. */
export interface PipelineSystem {
  go2rtc(config: () => string): { start(): void; stop(): void };
  listen(handler: ControlHandler, tag: string): Promise<{ server: { close(): unknown }; port: number }>;
  /** The filter that serves go2rtc's API on the API port (go2rtcGate.ts). */
  gate(port: number): { stop(): void };
}

/** What go2rtc's two scripts ask of the cameras: stream.sh asks /call?cam=<i>&out=<go2rtc's address
 *  for the stream> when camera i gets its first viewer, talk.sh asks /talk?cam=<i> when a viewer
 *  has a microphone. Nothing else is served: the helpers report on their own output. */
export function controlHandler(cameras: readonly Camera[], rtspPort: number): ControlHandler {
  return async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const camParam = u.searchParams.get("cam") ?? "";
    const i = /^\d{1,4}$/.test(camParam) ? Number(camParam) : -1;
    const cam = cameras[i];
    if (!cam) return void res.writeHead(400).end("no such camera");

    if (u.pathname === "/talk") {
      // 503 = not now; talk.sh asks again shortly, so a refusal is only worth a debug line.
      const why = cam.talk();
      if (why) log.debug(`microphone on camera [${i}] ${cam.name}: not now (${why})`);
      return void res.writeHead(why ? 503 : 200).end(why ?? "ok");
    }
    if (u.pathname !== "/call") return void res.writeHead(404).end();
    // Where the viewer's stream is waiting for its publisher: only ever the embedded go2rtc.
    const out = publishAddress(u.searchParams.get("out"), rtspPort);
    if (!out) {
      log.warn(`camera [${i}] ${cam.name}: /call without a valid go2rtc address -> refused`);
      return void res.writeHead(400).end("bad out");
    }
    // Answered when it is known what became of it. 503 -> stream.sh says the reason and exits ->
    // go2rtc gives its viewer that instead of a picture that never comes.
    const r = await cam.view(out);
    res.writeHead(r.ok ? 200 : 503).end(r.ok ? "ok" : r.why);
  };
}

/** The one go2rtc and the one control endpoint, for all the cameras there are: camera i of the list
 *  it is started with is the stream `urmet_cam_<i>`. */
export class CameraPipeline {
  private go2rtc?: { start(): void; stop(): void };
  private server?: { close(): unknown };
  private gate?: { stop(): void };

  constructor(
    private readonly ports: Go2rtcPorts,
    private readonly sys: PipelineSystem = {
      go2rtc: (config) => new Go2rtcProcess(config),
      listen: listenControl,
      gate: (port) => startGate(port),
    },
  ) {}

  async start(cameras: readonly Camera[]): Promise<void> {
    // The endpoint first: its (ephemeral) port goes into go2rtc's config.
    const { server, port } = await this.sys.listen(controlHandler(cameras, this.ports.rtsp), "control endpoint");
    this.server = server;
    // One on-demand stream per camera, hardened config (go2rtc.ts), started again when it exits.
    this.go2rtc = this.sys.go2rtc(() =>
      go2rtcConfig(cameras.length, port, this.ports, isDebug(), cameras.map((c) => c.micFifo)),
    );
    this.go2rtc.start();
    // The API port: what the card and the stream pages ask, for these streams (go2rtcGate.ts).
    this.gate = this.sys.gate(this.ports.api);
    const talking = cameras.filter((c) => c.micFifo).length;
    log.info(
      `video ready: card/API :${this.ports.api} (filtered), rtsp 127.0.0.1:${this.ports.rtsp}, webrtc :${this.ports.webrtc}; ` +
        `control :${port}; ${cameras.map((c, i) => `urmet_cam_${i} = ${c.name}`).join(", ")}` +
        (talking ? `; two-way audio on ${talking} of them (a viewer with a microphone can talk)` : ""),
    );
  }

  /** Nobody gets a camera from here on. The calls that are up end with their services. */
  stop(): void {
    this.gate?.stop();
    this.server?.close();
    this.go2rtc?.stop();
  }
}

/** Bind the control endpoint on 127.0.0.1 and an EPHEMERAL port (0): the OS picks a free one, so a
 *  host-network clash on a fixed port (8099 was taken by Zigbee2MQTT on a real install) can't happen.
 *  The port is handed to stream.sh and talk.sh as an argument. Resolves once listening. */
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
