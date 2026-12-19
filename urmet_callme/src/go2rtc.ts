// The embedded go2rtc: its (hardened) config and a supervised process. One for all the cameras
// there are, whichever family serves them (cameraPipeline.ts starts it).
//
// SECURITY. go2rtc's API has no login the WebRTC card could carry (a browser sends no basic-auth on
// the card's fetch or WebSocket), and a bare go2rtc API is a remote shell: anyone who reaches it can
// add an `exec:`/`echo:` stream and run a command in the container, which holds the Urmet login.
// So nobody outside the add-on reaches it at all:
//   - api.listen / api.unix_listen: go2rtc serves its API on a socket inside this container
//                      (GO2RTC_API_SOCKET) and on no port. The API port the card points at is served
//                      by the add-on's own filter (go2rtcGate.ts), which passes on what the card and
//                      go2rtc's stream pages ask, for the add-on's own streams, and nothing else: no
//                      stream is added, changed or removed from outside, and go2rtc is never sent to
//                      an address someone gave it.
//   - rtsp.listen:     the RTSP server is on the loopback address only. The media helpers publish
//                      each camera INTO go2rtc over it ({output}; video-recv/campub.h); open on the
//                      LAN it let anyone publish into a stream, or into the address go2rtc set aside
//                      for a viewer's camera before the helper got there.
// go2rtc's own switches stay, behind the filter, so that one mistake does not undo the rest:
//   - app.modules:     load ONLY the modules the add-on uses. Drops echo/ffmpeg/hass/onvif/... so no
//                      other command-running or config-altering source exists at all.
//   - api.allow_paths: register ONLY the HTTP paths the card and the stream pages need. Every other
//                      endpoint is simply never registered: no /api/config (config editor), no
//                      /api/restart / /api/exit, no /api/log, no ffmpeg/onvif APIs.
//   - exec.allow_paths: the exec source may run ONLY /app/stream.sh (exact match on argv[0]), plus
//                      /app/talk.sh when two-way audio is on.
// And the config is REWRITTEN from scratch on every (re)spawn (see Go2rtcProcess): go2rtc writes a
// stream it is given into its config file, and a file changed that way never survives a restart.
//
// TWO-WAY AUDIO (the `two_way_audio` option) widens what a viewer can do from watching to talking:
// each stream gets a second, backchannel source, so whoever can open a stream with a microphone can
// speak out of the entrance panel (and thereby opens the call's audio, or answers a ring the camera
// is showing). No login is possible here for the same reason as above, which is why it is opt-in.
// These keys exist in go2rtc >= 1.9.x and unknown keys are silently ignored, so the Dockerfile pins
// the go2rtc version: an unpinned "latest" could rename a key and quietly drop the hardening.
import { ChildProcess, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { logger } from "./logger.js";
import { GO2RTC_API_SOCKET } from "./go2rtcGate.js";
import { childEnv } from "./proc.js";

const log = logger("go2rtc");

export const GO2RTC_CFG = "/tmp/go2rtc.yaml";
/** The only binary go2rtc's exec source may run (the per-camera producer). Must match the path the
 *  Dockerfile copies stream.sh to. */
export const STREAM_SCRIPT = "/app/stream.sh";
/** The backchannel (two-way audio) program: go2rtc pipes the viewer's microphone into it. Allowed only
 *  when a camera has a microphone FIFO. Must match the path the Dockerfile copies talk.sh to. */
export const TALK_SCRIPT = "/app/talk.sh";
/** What go2rtc asks the browser to send, and so what talk.sh receives on stdin: G.711 A-law, 8 kHz
 *  mono, raw (the RTP payloads back to back). Every browser offers it, it is the codec the intercom
 *  call itself uses, and the helpers decode it (video-recv/talkout.h MicIn). go2rtc does not transcode
 *  a backchannel: a format the browser cannot send (s16le, 16 kHz) would silently never connect. */
export const MIC_CODEC = "alaw/8000";
const RESPAWN_MS = 3000;

/** The cameras' ports. Configurable so the add-on can coexist with a user's OWN go2rtc add-on (which
 *  typically owns 1984/8554/8555). Under host networking these bind directly on the host, so they
 *  must be free. The `api` port is the one the WebRTC card's `server:` points at, served by the
 *  add-on's filter (go2rtcGate.ts); `rtsp` is go2rtc's, on the loopback address; `webrtc` is go2rtc's,
 *  on every interface (the browsers' media). */
export interface Go2rtcPorts {
  api: number;
  rtsp: number;
  webrtc: number;
  // Optional LAN IP to advertise as the WebRTC ICE candidate. Needed only in bridge networking (no
  // host_network): go2rtc otherwise advertises its internal Docker IP, which the browser can't reach.
  // With host networking this is empty (go2rtc sees the real interface itself).
  candidateIp?: string;
}

/** The go2rtc `webrtc:` config line - adds an explicit ICE candidate when candidateIp is set
 *  (bridge networking), otherwise just listens (host networking, go2rtc gathers its own). */
export function webrtcListen(ports: Go2rtcPorts): string {
  return ports.candidateIp
    ? `webrtc: { listen: ":${ports.webrtc}", candidates: [ "${ports.candidateIp}:${ports.webrtc}" ] }`
    : `webrtc: { listen: ":${ports.webrtc}" }`;
}

// Modules the add-on needs, nothing else (see the header):
//   api + ws   the HTTP API and its WebSocket endpoint (the card signals over api/ws)
//   rtsp       the RTSP server: the media helper publishes each camera INTO go2rtc over it
//              ({output}; video-recv/campub.h); on the loopback address only (see the header)
//   webrtc     what the card plays
//   mp4, mjpeg the MSE / snapshot players of go2rtc's own stream pages (ingress panel)
//   exec       the on-demand source: go2rtc runs stream.sh when a viewer comes, and that asks for the
//              camera's call
const MODULES = ["api", "ws", "rtsp", "webrtc", "mp4", "mjpeg", "exec"];
// HTTP paths that get registered. "/" is go2rtc's static web UI (the ingress panel), "/api" its
// version/info line (the UI fetches it), "/api/streams" the stream list, "/api/ws" the card's
// signalling endpoint, "/api/frame.jpeg" a still. Not "/api/webrtc", the plain offer/answer: nothing
// the add-on serves uses it, and go2rtc made the sender of an offer that only sends into a source of
// the stream it named (go2rtcGate.ts has the measurement).
// What of them reaches go2rtc, and in which shape, is the filter's to say (go2rtcGate.ts RULES).
const API_PATHS = ["/", "/api", "/api/streams", "/api/ws", "/api/frame.jpeg"];

const yamlList = (xs: string[]) => `[${xs.map((x) => JSON.stringify(x)).join(", ")}]`;

/** The microphone FIFO of a talk target (`key`: a sanitized place id, or a fixed word). talk.sh
 *  re-checks this exact shape before writing (a second line behind the filter, in case a stream
 *  were ever added from outside again), so keep the two in step. */
export const micFifo = (key: string) => `/tmp/urmet_mic_${key.replace(/[^a-zA-Z0-9_]/g, "_")}.alaw`;

/** The full go2rtc config: one on-demand exec stream per camera (`urmet_cam_<i>`, whichever family
 *  the camera is of, so the dashboard setup is the same for both) plus the hardening above.
 *  micFifos: two-way audio. Camera i with an entry gets a second source, a BACKCHANNEL: go2rtc starts
 *  talk.sh when a viewer connects with a microphone (the card's `media: video,audio,microphone`) and
 *  pipes that audio into it; a viewer without one never touches it. Empty = one-way, as before.
 *  starttimeout: how long go2rtc waits for the media helper to connect back via RTSP, which it does
 *  once the camera's call is up, before giving up with "exec: timeout" (default 30s). It has to
 *  outlast the longest wait for a call that still comes, and stream.sh's own limit (it holds /call
 *  for 55 s at most), so that a camera that cannot be had ends with stream.sh's reason and not
 *  with go2rtc's timeout: an Ipercom place has 15 s to answer the request and its panel 25 s more
 *  to call, after the hang-up of a camera that is being switched away from; the 2Voice path pays
 *  the station call's set-up. */
export function go2rtcConfig(
  cameras: number,
  callPort: number,
  ports: Go2rtcPorts,
  debug = false, // add-on log_level debug: also surface the scripts' stderr
  micFifos: (string | undefined)[] = [],
): string {
  // stream.sh argv: camera index, go2rtc's {output} RTSP URL (where the helper publishes), the control
  // port. talk.sh argv: camera index, the control port, the microphone FIFO it writes.
  const streams: string[] = [];
  let talk = false;
  for (let i = 0; i < cameras; i++) {
    const view = `"exec:${STREAM_SCRIPT} ${i} {output} ${callPort}#starttimeout=60"`;
    const mic = micFifos[i];
    if (!mic) {
      streams.push(`  urmet_cam_${i}: ${view}`);
      continue;
    }
    talk = true;
    streams.push(
      `  urmet_cam_${i}:`,
      `    - ${view}`,
      `    - "exec:${TALK_SCRIPT} ${i} ${callPort} ${mic}#backchannel=1#audio=${MIC_CODEC}"`,
    );
  }
  return [
    `app: { modules: ${yamlList(MODULES)} }`,
    // No port of its own: the API port is the filter's (go2rtcGate.ts), which reaches go2rtc here.
    `api: { listen: "", unix_listen: "${GO2RTC_API_SOCKET}", allow_paths: ${yamlList(API_PATHS)} }`,
    `exec: { allow_paths: ${yamlList(talk ? [STREAM_SCRIPT, TALK_SCRIPT] : [STREAM_SCRIPT])} }`,
    `rtsp: { listen: "127.0.0.1:${ports.rtsp}" }`,
    webrtcListen(ports),
    // go2rtc forwards an exec source's stderr to its log ONLY when the exec module logs at debug;
    // without this what stream.sh and talk.sh say (a refused argument, a refused call) is never seen.
    ...(debug ? ["log: { exec: debug }"] : []),
    "streams:",
    ...streams,
    "",
  ].join("\n");
}

/** The supervised go2rtc child: (re)writes the config and spawns; auto-respawns on exit (a crash
 *  would otherwise leave video dead until an add-on restart); stop() ends it without a respawn. */
export class Go2rtcProcess {
  private child?: ChildProcess;
  private stopping = false;

  constructor(private config: () => string) {}

  start(): void {
    this.spawn();
  }

  private spawn(): void {
    if (this.stopping) return;
    // Regenerate the config on EVERY spawn, not just the first: go2rtc writes a stream it is given
    // into the streams: section of the file, so a respawn starts from the add-on's own config, never
    // the file's.
    writeFileSync(GO2RTC_CFG, this.config());
    this.child = spawn("go2rtc", ["-config", GO2RTC_CFG], { env: childEnv(), stdio: "inherit" });
    this.child.on("error", (e) => log.error(`go2rtc spawn error: ${e.message}`));
    this.child.on("exit", (code) => {
      if (this.stopping) return;
      log.warn(`go2rtc exited (code ${code}); respawning in ${RESPAWN_MS}ms`);
      setTimeout(() => this.spawn(), RESPAWN_MS);
    });
  }

  stop(): void {
    this.stopping = true;
    this.child?.removeAllListeners("exit"); // don't let the exit handler respawn during shutdown
    this.child?.kill("SIGTERM");
  }
}
