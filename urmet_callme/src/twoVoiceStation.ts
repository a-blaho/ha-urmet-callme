// 2Voice control plane: ONE persistent `station` helper (video-recv/station.c) per 2Voice place, driven
// over stdin (src/helperProtocol.ts). 2Voice panels have NO cloud open_door_req (that's IPERCOM) and no
// on-demand camera call: the door is opened by placing a SIP call to the station and sending an in-call
// tone, and the camera is the H.264 the station sends on that same call. One call per station, so one
// process owns it and does both -- door/gate, pre-warm, announcements, the doorbell ring it holds, and,
// with `video: true`, the camera, which the helper relays to go2rtc (the same go2rtc + stream.sh
// pipeline as the IPERCOM receiver; see cameraPipeline.ts). With `two_way_audio` on top, the
// viewer's microphone goes out on that call too, once the place's microphone switch is on (off when a
// view starts, like the app's microphone button; setMicrophone): talk.sh asks /talk, an 'M' has the
// helper open the audio, and it plays what talk.sh copies into the place's microphone FIFO.
//
// Why persistent: a cold SIP register per press cost ~2-3 s; the helper registers once at startup and
// each press pays only the call-setup time (or nothing, on a call already up: keep-alive, pre-warm, or
// the camera being viewed -- exactly how the app unlocks while viewing).
import { mkdirSync } from "node:fs";
import { macHeaderOf, Place } from "./place.js";
import type { TalkTarget } from "./announce.js";
import { realProcs, type Camera, type CameraService, type HelperProcs, type ViewResult } from "./cameraPipeline.js";
import { micFifo } from "./go2rtc.js";
import { cameraCommand, HelperCommand, parseHelperLine } from "./helperProtocol.js";
import { isDebug, logger } from "./logger.js";
import { childEnv, startFailure, waitForExit, whenGone, type HelperChild } from "./proc.js";
import { reasonOf, sanitize, stationHelperUuid } from "./util.js";

const log = logger("2voice");

const DIGIT: Record<"door" | "gate", string> = {
  door: HelperCommand.DOOR,
  gate: HelperCommand.GATE,
};
// Per-open wait for the RESULT line. The helper's own worst case (no media) is 20 s; give more before
// giving up on the reply (the helper stays alive regardless -- no kill needed).
const OPEN_TIMEOUT_MS = 45000;
// A camera switch is one '3' on the live call, but with the audio open it is a BYE, a new call, then up
// to three '3's ~1.5 s apart, so its confirmation can take well past a door tone's.
const SWITCH_TIMEOUT_MS = 45000;
// How long a camera request may wait for the helper's CAMERA reply. The helper reads stdin only once
// registered, and right after a (re)spawn that takes up to 15 s (station.c lp_wait_registered), so a
// request queued meanwhile is answered late, not never; stream.sh's curl gives /call 55 s.
const CAMERA_REPLY_MS = 18000;
const RESPAWN_MS = 3000; // auto-restart a helper that died (e.g. registration dropped)
const RESTART_EXIT_MS = 3000; // how long a restart waits for the old helper to exit before SIGKILL

/** The timings above, overridable (tests run the lifecycle in milliseconds). */
export interface HelperTiming {
  openTimeoutMs: number;
  switchTimeoutMs: number;
  cameraReplyMs: number;
  respawnMs: number;
  restartExitMs: number;
}
const DEFAULT_TIMING: HelperTiming = {
  openTimeoutMs: OPEN_TIMEOUT_MS,
  switchTimeoutMs: SWITCH_TIMEOUT_MS,
  cameraReplyMs: CAMERA_REPLY_MS,
  respawnMs: RESPAWN_MS,
  restartExitMs: RESTART_EXIT_MS,
};

const IDLE_SECONDS = 10; // camera off (and the call released after the keep-alive) with no reader this long

/** Announcements (announce.ts): the place's talk FIFO. PCM written here (s16le, 8 kHz mono) goes
 *  out on the station call as its audio (the helper reads it as STATION_AUDIO_IN, talkout.h). */
export const talkFifoOf = (placeId: string) => `/tmp/urmet_talk_${sanitize(placeId)}.pcm`;

/** Two-way audio: the place's microphone FIFO. talk.sh (go2rtc's backchannel) writes the viewer's
 *  microphone here as G.711 A-law, and the helper plays it on the station call (STATION_MIC_IN,
 *  talkout.h MicIn). */
export const micFifoOf = (placeId: string) => micFifo(placeId);

/** An openable 2Voice relay (a door and a gate per place; see doors()). */
export interface TwoVoiceDoor {
  placeId: string;
  name: string;
  kind: "door" | "gate";
}

interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Given up on (no answer in its time), and kept in its place: the helper answers every press and
   *  switch in its turn, and that answer, when it comes, must not be taken for the next one's. */
  gone?: boolean;
}

/** The presses and switches the helper keeps waiting (stationcore.h STATION_QUEUE). It answers one
 *  that finds them all taken at once, ahead of the ones that wait, while the answers of a kind are
 *  taken here in the order of the commands: so no more than this are sent to it. */
const HELPER_QUEUE = 32;

interface Helper {
  place: Place;
  child?: HelperChild;
  outUri?: string; // station URI the live child was spawned with (it takes it as argv)
  inUser?: string; // channel account the live child registers (argv too): a change needs a respawn
  inPw?: string;
  receivesOnly?: boolean; // ...and whether it was told that the place only receives calls (its env)
  buf: string; // stdout line-assembly buffer
  // FIFOs of in-flight commands awaiting their reply, in order (the helper answers each class in the
  // order received): door/gate tones (RESULT 1|2), camera switches (RESULT N), camera requests (CAMERA
  // ok|fail). Queues, not single slots, so rapid consecutive presses all reach the helper.
  tones: Waiter[];
  switches: Waiter[];
  camWaiters: ((failure: string | undefined) => void)[];
  ringing: boolean; // the helper holds the place's doorbell ring call: "RING held/gone"
  camOn: boolean; // the camera is being fed (CAMERA ok seen, no CAMERA end yet)
  mic: boolean; // two-way audio: the place's microphone switch is on (setMicrophone). Only ever while
  // camOn: it is the app's microphone button, off when a view starts and off again when it ends.
  restarting?: boolean; // restart() is waiting for the old child to exit; a second request joins it
}

export interface TwoVoiceStationOptions {
  keepaliveMs: number; // >0: hold the call open this long after the last activity; 0: per press
  prewarmHoldMs: number; // how long a prewarm() (ready button) keeps the call open
  toneAfterAudioMs?: number; // a call's first door/gate tone this long after the station's first audio (helper default 500)
  toneMaxWaitMs?: number; // ...and this long after the call's media at the latest (helper default 3000)
  dtmfMethod?: "rfc2833" | "sip_info" | "both"; // how tones go out (helper default rfc2833: in the call's audio)
  talkDtmf: string; // announcements: the open-audio digit sent first ("" = none)
  audioAtStart: boolean; // `video_2voice_audio`: open the station's audio on every camera call
  video?: boolean; // 2Voice video is on: the pre-warm places the camera call (the app's camera screen)
  twoWayAudio?: boolean; // with video: a backchannel per stream for the viewer's microphone
  timing?: Partial<HelperTiming>; // test seam
  procs?: HelperProcs; // test seam
}

export class TwoVoiceStation implements CameraService {
  private helpers = new Map<string, Helper>(); // placeId -> its station helper
  private stopping = false;
  /** Two-way audio: a place's microphone switch went off without a command, with the camera's
   *  picture (micGone). Whoever shows the switches sets this. */
  onMicrophoneOff?: (camera: Camera) => void;
  /** A place's ring is held from now on, or no longer (ringing()). Whoever shows what can be done
   *  at a place sets this: at one that only receives calls, its ring is all there is to act on. */
  onRinging?: (placeId: string) => void;
  // Video (startVideo): one camera per place with a station, fed by that place's helper.
  private cams: Camera[] = [];
  private readonly t: HelperTiming;
  private readonly procs: HelperProcs;

  constructor(
    private places: Place[],
    private realm: string,
    private opts: TwoVoiceStationOptions,
  ) {
    this.t = { ...DEFAULT_TIMING, ...opts.timing };
    this.procs = opts.procs ?? realProcs;
  }

  /** The 2Voice places' openable relays: a DOOR (DTMF '1') and a GATE (DTMF '2') per place. 2Voice
   *  has no capability discovery for a gate - the app hardcodes GATE_DTMF='2' and offers both - so we
   *  expose both and the user uses whichever their installation has wired. */
  doors(): TwoVoiceDoor[] {
    return this.places.flatMap((p) => [
      { placeId: p.id, name: p.name, kind: "door" as const },
      { placeId: p.id, name: p.name, kind: "gate" as const },
    ]);
  }

  /** Spawn one persistent, pre-registered helper per 2Voice place. Call once at startup. */
  start(): void {
    for (const p of this.places) {
      if (!p.incomingUser || !p.incomingPw) {
        log.warn(`2Voice place ${p.id} has no channel account; door-open unavailable`);
        continue;
      }
      this.helpers.set(p.id, {
        place: p,
        buf: "",
        tones: [],
        switches: [],
        camWaiters: [],
        ringing: false,
        camOn: false,
        mic: false,
      });
      try {
        this.procs.mkfifo(talkFifoOf(p.id));
      } catch (e) {
        log.warn(`announcement FIFO for ${p.id} not created: ${(e as Error).message}`);
      }
      // Made once here, not per helper spawn: a talk.sh waiting in open() on it must find the same
      // FIFO when a respawned helper opens it (the helper discards what queued up meanwhile).
      if (this.micOn) {
        try {
          this.procs.mkfifo(micFifoOf(p.id));
        } catch (e) {
          log.warn(`microphone FIFO for ${p.id} not created: ${(e as Error).message}`);
        }
      }
      if (!p.outgoingUser) {
        log.warn(`2Voice place ${p.id} has no station account yet; waiting for the device to register`);
        continue;
      }
      this.spawn(p.id);
    }
  }

  /** Start (or restart) the helper now that the station URI is known. It fixes the URI at spawn. */
  stationLearned(placeId: string): void {
    if (this.stopping) return;
    const h = this.helpers.get(placeId);
    if (!h || !h.place.outgoingUser) return;
    if (h.child && h.outUri === h.place.outgoingUri) return;
    this.restartInBackground(placeId, "its station changed");
  }

  /** After a reconnect re-read the places (callme.connect updates them in place): a helper took its
   *  channel account and station URI as argv at spawn, so one whose values changed is restarted with
   *  the current ones; the rest keep running. */
  placesRefreshed(): void {
    if (this.stopping) return;
    for (const [placeId, h] of this.helpers) {
      if (!h.child) {
        // Never spawned (no station at start(), and stationLearned missed it) or between an exit and
        // its respawn: a station known by now gets its helper; the respawn timer's spawn() then no-ops.
        if (h.place.outgoingUser && !h.restarting) this.spawn(placeId);
        continue;
      }
      if (
        h.inUser !== h.place.incomingUser ||
        h.inPw !== h.place.incomingPw ||
        h.outUri !== h.place.outgoingUri
      )
        this.restartInBackground(placeId, "its account or station changed");
      else if (h.receivesOnly !== h.place.receivesOnly)
        this.restartInBackground(
          placeId,
          h.place.receivesOnly ? "the cloud now lists it as one that only receives calls" : "it can be called again",
        );
    }
  }

  /** Replace the place's helper (if one runs) with one spawned from the place's current values. The
   *  old process is gone BEFORE the new one starts: both would register the same channel account from
   *  the same liblinphone data dir, and the old one may still hold the station call. One restart per
   *  place at a time; a request arriving during the wait is covered, spawn() reads the place then. */
  private async restart(placeId: string, why: string): Promise<void> {
    const h = this.helpers.get(placeId);
    if (!h || h.restarting) return;
    h.restarting = true;
    try {
      const old = h.child;
      if (old) {
        log.info(`2Voice helper for ${placeId}: ${why}; restarting it`);
        old.removeAllListeners("exit");
        h.child = undefined;
        this.setRinging(h, false);
        this.cameraOff(h);
        for (const w of h.camWaiters.splice(0)) w("the station helper is restarting");
        for (const w of [...h.tones.splice(0), ...h.switches.splice(0)]) {
          clearTimeout(w.timer);
          w.reject(new Error("station helper restarting"));
        }
        try {
          old.stdin?.end(); // stdin closed -> the helper hangs up and exits on its own
        } catch {
          /* ignore */
        }
        old.kill("SIGTERM");
        if (!(await waitForExit(old, this.t.restartExitMs))) {
          log.warn(`2Voice helper for ${placeId} did not exit within ${this.t.restartExitMs}ms; killing it`);
          old.kill("SIGKILL");
          await waitForExit(old, 1000);
        }
      }
    } finally {
      h.restarting = false;
    }
    // After the flag is down: spawn() refuses while a restart is in flight (that guard is for the
    // delayed respawn timer), and nothing async runs between here and it.
    if (!this.stopping) this.spawn(placeId);
  }

  /** restart() for a caller that does not wait for it: a failure is a line in the log, where an
   *  unhandled rejection would end the add-on. */
  private restartInBackground(placeId: string, why: string): void {
    this.restart(placeId, why).catch((e) => log.warn(`2Voice helper for ${placeId} was not restarted (${reasonOf(e)})`));
  }

  private spawn(placeId: string): void {
    if (this.stopping) return;
    const h = this.helpers.get(placeId);
    if (!h) return;
    // One process per place: a delayed respawn after an exit must not add a second helper when a
    // restart (station learned, account changed) already replaced it or is about to.
    if (h.child || h.restarting) return;
    const p = h.place;
    if (!p.outgoingUser) return; // station still unknown; stationLearned() spawns us later
    const outUri = p.outgoingUri;
    const mac = macHeaderOf(p.outgoingUser);
    // DIAGNOSTIC: log EXACTLY which door-open header this station will get. `mac` is the 58A path;
    // `auto_insertion` is cloud-listed 2Voice. If a 58A ends up on auto_insertion (because its
    // station account wasn't MAC-shaped), the station answers 486 and the door won't open -- pair
    // this line with the helper's own "outgoing header" + call-error-code lines to confirm.
    log.info(
      `2Voice place ${p.id} (${p.name}): door-open via ${mac ? `mac header ${mac}` : "auto_insertion"} to station ${p.outgoingUser}`,
    );
    const dataDir = `/tmp/lp_2v_${sanitize(p.id)}/`;
    try {
      mkdirSync(dataDir, { recursive: true });
    } catch {
      /* the helper falls back to a default dir */
    }
    const env = childEnv({
      SIP_REALM: this.realm,
      STATION_DATA_DIR: dataDir,
      STATION_KEEPALIVE_MS: String(this.opts.keepaliveMs),
      STATION_PREWARM_HOLD_MS: String(this.opts.prewarmHoldMs),
      ...(this.opts.toneAfterAudioMs !== undefined ? { STATION_TONE_AFTER_AUDIO_MS: String(this.opts.toneAfterAudioMs) } : {}),
      ...(this.opts.toneMaxWaitMs !== undefined ? { STATION_FIRST_TONE_MS: String(this.opts.toneMaxWaitMs) } : {}),
      ...(this.opts.dtmfMethod ? { LP_DTMF_METHOD: this.opts.dtmfMethod } : {}),
      STATION_IDLE_SECONDS: String(IDLE_SECONDS),
      STATION_UUID: stationHelperUuid(p.incomingUser, p.id),
      STATION_AUDIO_IN: talkFifoOf(p.id),
      ...(this.micOn ? { STATION_MIC_IN: micFifoOf(p.id) } : {}),
      STATION_TALK_DTMF: this.opts.talkDtmf,
      // Hold a doorbell ring so an announcement / door press during it can answer it (the station
      // refuses new calls while it rings) and the camera can show it. A pre-warm never answers it.
      STATION_ANSWER_RING: "1",
      ...(mac ? { STATION_MAC: mac } : {}),
      // With video, "ready" opens the camera call (audio closed), so "next camera" and the door tones
      // can act on it with nobody watching, in the app's order: picture, '3', pause, tone.
      ...(this.opts.video ? { STATION_VIDEO: "1" } : {}),
      // The entrance sound on the camera stream; without it the audio stays closed like the app's,
      // so next camera is a live '3' instead of a new call.
      ...(this.opts.audioAtStart ? { STATION_OPEN_AUDIO_AT_START: "1" } : {}),
      // The cloud lists the place as one that only receives calls (Place.receivesOnly): the helper
      // then places none, and serves the ring the station makes as it does any other.
      ...(p.receivesOnly ? { STATION_RECEIVES_ONLY: "1" } : {}),
      ...(isDebug() ? { STATION_DEBUG: "1" } : {}),
    });
    let child: HelperChild;
    try {
      child = this.procs.spawn("station", [p.incomingUser, p.incomingPw, outUri], env);
    } catch (e) {
      // A start that throws leaves no helper, and what asks for one is told so. Node throws for an
      // argument it cannot hand on (startFailure): no try passes with these values, so the next comes
      // with a station learned anew or the account read again (stationLearned, placesRefreshed). Any
      // other is tried again like a helper that went. The throw ended the add-on, and at every start
      // for a station that is kept (stationDiscovery.ts).
      const failed = startFailure(e);
      if (!failed.again) {
        log.warn(`2Voice helper [${p.id}] ${failed.why}: not with this account and station, tried with the next`);
        return;
      }
      log.warn(`2Voice helper [${p.id}] ${failed.why}; trying again in ${this.t.respawnMs}ms`);
      if (!this.stopping) setTimeout(() => this.spawn(placeId), this.t.respawnMs);
      return;
    }
    h.child = child;
    h.outUri = outUri;
    h.inUser = p.incomingUser;
    h.inPw = p.incomingPw;
    h.receivesOnly = p.receivesOnly;
    h.buf = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => this.onStdout(placeId, child, d));
    // A helper that could not be started is as gone as one that exited, and is started again like
    // it: Node reports a failed start with an "error" and no "exit" (whenGone).
    whenGone(
      child,
      (why) => this.helperGone(placeId, child, why),
      (what) => log.warn(`2Voice helper [${p.id}]: ${what}`),
    );
    log.info(`2Voice station helper starting for ${p.id} (${p.name}) via ${p.outgoingUser}`);
  }

  /** The place's helper is no longer there (whenGone): what waited on it is told, and another is
   *  started after the respawn delay. A helper that restart() or stop() retired is no longer the
   *  place's, and its end changes nothing. */
  private helperGone(placeId: string, child: HelperChild, why: string): void {
    const h = this.helpers.get(placeId);
    if (!h || h.child !== child) return;
    const p = h.place;
    h.child = undefined;
    this.setRinging(h, false);
    if (h.camOn) {
      this.cameraOff(h);
      log.info(`2Voice camera ${p.name}: the helper ${why}, the picture ends`);
    }
    for (const w of h.camWaiters.splice(0)) w(`the station helper ${why}`);
    for (const w of [...h.tones.splice(0), ...h.switches.splice(0)]) {
      clearTimeout(w.timer);
      w.reject(new Error(`station helper ${why}`));
    }
    if (!this.stopping) {
      log.warn(`2Voice helper [${p.id}] ${why}; respawning in ${this.t.respawnMs}ms`);
      setTimeout(() => this.spawn(placeId), this.t.respawnMs);
    }
  }

  // Assemble the helper's stdout into lines: consume the machine lines, forward the rest to the log.
  private onStdout(placeId: string, child: HelperChild, data: string): void {
    const h = this.helpers.get(placeId);
    // A retired helper (restart(), or one that exited) may still flush buffered lines after its exit
    // event: they must not answer the replacement's queued commands or set its camera state.
    if (!h || h.child !== child) return;
    h.buf += data;
    let nl: number;
    while ((nl = h.buf.indexOf("\n")) >= 0) {
      const line = h.buf.slice(0, nl).trimEnd();
      h.buf = h.buf.slice(nl + 1);
      if (!line) continue;
      const ev = parseHelperLine(line);
      if (ev.kind === "ring") {
        this.setRinging(h, ev.status === "held");
        log.debug(line);
        continue;
      }
      if (ev.kind === "camera") {
        log.debug(line);
        // One V is in flight at a time (camera() joins a pending one), so its reply answers every waiter.
        if (ev.status === "ok") {
          h.camOn = true;
          for (const w of h.camWaiters.splice(0)) w(undefined);
        } else if (ev.status === "fail") {
          // Also after an earlier ok: a camera-switch re-dial that could not be placed fails this way
          // (no CAMERA end follows), and the next request must send a fresh V.
          this.cameraOff(h);
          for (const w of h.camWaiters.splice(0)) w(ev.why || "failed");
        } else if (ev.status === "live") {
          log.info(`2Voice camera ${h.place.name}: video established`);
        } else if (ev.status === "end") {
          if (h.camOn) log.info(`2Voice camera ${h.place.name}: the picture ended`);
          this.cameraOff(h);
        }
        continue;
      }
      log.info(line); // the helper's lines are already "[station] …"
      if (ev.kind === "result") {
        // The helper answers each class in the order it received the commands -> match FIFO.
        const q = ev.digit === "N" ? h.switches : h.tones;
        const w = q.shift();
        if (!w) continue;
        clearTimeout(w.timer);
        if (w.gone) {
          // The answer to one given up on. The helper gives a press up before this side does
          // (press_wait_ms), so a tone that went out after all is a fault, and the log says so.
          if (ev.ok && ev.digit !== "N")
            log.warn(`2Voice ${h.place.name}: a press given up on went out after all, late (RESULT ${ev.digit} ok)`);
          continue;
        }
        // A failure in the helper's own words (the station ended the call, the station is ringing...).
        if (ev.ok) w.resolve();
        else if (ev.digit === "N") w.reject(new Error(`the switch did not go out${ev.why ? ` (${ev.why})` : ""}`));
        else w.reject(new Error(`open failed (${ev.why || "tone not delivered"})`));
      }
    }
  }

  private helperReady(placeId: string): Helper {
    const h = this.helpers.get(placeId);
    if (!h) throw new Error(`unknown 2Voice place ${placeId}`);
    if (!h.child || !h.child.stdin?.writable)
      throw new Error(
        h.place.outgoingUser
          ? `2Voice helper for ${placeId} not ready (registering?)`
          : `station for ${placeId} not known yet`,
      );
    return h;
  }

  /** Write a command and wait for its reply line (queued in `queue`), rejecting after `timeoutMs`. */
  private command(h: Helper, queue: Waiter[], cmd: string, timeoutMs: number): Promise<void> {
    // Those given up on count: they wait in the helper until it answers them.
    if (h.tones.length + h.switches.length >= HELPER_QUEUE)
      return Promise.reject(new Error("too many presses and switches are waiting already"));
    return new Promise<void>((resolve, reject) => {
      const entry: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          entry.gone = true; // in its place still, until the helper's answer for it comes
          reject(new Error("no reply from the station helper in time"));
        }, timeoutMs),
      };
      queue.push(entry);
      h.child!.stdin!.write(cmd + "\n");
    });
  }

  /** Open a 2Voice door/gate: the tone goes on the station call that is up (the camera being viewed,
   *  a pre-warm, the keep-alive after a press) or on one the helper places for it. Resolves when the
   *  helper reports RESULT ok; rejects on fail/timeout/dead helper. */
  open(placeId: string, kind: "door" | "gate" = "door"): Promise<void> {
    const h = this.helperReady(placeId);
    log.info(`opening ${kind} on 2Voice place ${placeId} (${h.place.name})`);
    // No busy-reject: the helper queues tones received while the call is setting up and sends them at
    // StreamsRunning, so a rapid second press (door then gate) isn't lost.
    return this.command(h, h.tones, DIGIT[kind], this.t.openTimeoutMs);
  }

  /** Pre-warm a place's call (the "ready" button): open the station call NOW, with no tone, so the
   *  unlock press moments later rides an already-established call (instant). Fire-and-forget; the
   *  helper releases the bus on its own if no press follows, and does nothing when a call is up. */
  prewarm(placeId: string): boolean {
    const h = this.helpers.get(placeId);
    if (!h || !h.child || !h.child.stdin?.writable) return false;
    log.info(`pre-warming 2Voice call for ${placeId} (${h.place.name})`);
    h.child.stdin.write(HelperCommand.PREWARM + "\n");
    return true;
  }

  /** Hang up the station call NOW (the "hang up" button) rather than on its own idle timer; the camera
   *  stops with it. Resolves true when a camera picture was up. A dashboard card still showing the
   *  camera reconnects on its own and asks for a new call. */
  hangup(placeId: string): boolean {
    const h = this.helpers.get(placeId);
    if (!h?.child?.stdin?.writable) return false;
    const wasOn = h.camOn;
    log.info(`hanging up the 2Voice call for ${placeId} (${h.place.name})`);
    h.child.stdin.write(HelperCommand.RELEASE + "\n");
    return wasOn;
  }

  /** True while the helper holds the place's doorbell ring call (still ringing, or answered for an
   *  announcement / door press). */
  ringing(placeId: string): boolean {
    return this.helpers.get(placeId)?.ringing ?? false;
  }

  // The place's ring is held, or no longer: whoever shows what can be done there is told (onRinging).
  private setRinging(h: Helper, on: boolean) {
    if (h.ringing === on) return;
    h.ringing = on;
    try {
      this.onRinging?.(h.place.id);
    } catch (e) {
      log.warn(`2Voice place ${h.place.id}: its ring's ${on ? "start" : "end"} was not shown (${(e as Error).message})`);
    }
  }

  /** The place's name, for logs. */
  placeName(placeId: string): string | undefined {
    return this.helpers.get(placeId)?.place.name;
  }

  /** Get a call ready to carry an announcement (announce.ts): the helper places or keeps one, sends
   *  the open-audio digit once its media runs, and holds it while the clip plays. True when asked. */
  startTalk(placeId: string): boolean {
    const h = this.helpers.get(placeId);
    if (!h?.child?.stdin?.writable) return false;
    h.child.stdin.write(HelperCommand.TALK + "\n");
    return true;
  }

  /** Two-way audio needs the camera stream to ride on. */
  private get micOn(): boolean {
    return !!(this.opts.twoWayAudio && this.opts.video);
  }

  /** Two-way audio: a viewer of the place's camera connected with a microphone (talk.sh asks before
   *  it starts writing the place's microphone FIFO). With the place's microphone switch on, tell the
   *  helper to open the audio of the call it holds, the app's open-audio button before you talk (or to
   *  answer the ring the camera is showing). Returns why not, or undefined once the helper was told;
   *  talk.sh asks again every second. Only while the camera is on: the microphone rides a view, it
   *  never places a call. */
  microphone(placeId: string): string | undefined {
    if (!this.micOn) return "two-way audio is off";
    const h = this.helpers.get(placeId);
    if (!h?.child?.stdin?.writable) return "the station helper is not ready";
    if (!h.camOn) return "the camera is not being viewed";
    if (!h.mic) return "its microphone switch is off";
    log.info(`microphone on 2Voice camera ${h.place.name}: opening the call's audio`);
    h.child.stdin.write(HelperCommand.MICROPHONE + "\n");
    return undefined;
  }

  /** The place's microphone switch (mqtt.ts publishes one per place with a camera). It is the app's
   *  microphone button, so it belongs to the camera view: every view starts with it off, it can be
   *  switched on only while the camera's picture is on, and it is off again when that is over, or
   *  when a viewer comes anew to a picture that outlived the one before (micGone). Returns the state
   *  it is in afterwards.
   *  Off, a viewer's microphone is held back: it is not let in (/talk answers 503 and talk.sh keeps
   *  asking), and if it is flowing on the call up, the helper is told to discard it ('Q'); the call's
   *  audio stays open, as after the app's mute button. On: the helper opens the call's audio and takes
   *  the microphone ('M'). */
  setMicrophone(placeId: string, on: boolean): boolean {
    const h = this.helpers.get(placeId);
    if (!h) return false;
    if (h.mic === on) return on;
    if (on && !(this.micOn && h.camOn)) {
      log.info(
        `microphone switch of 2Voice camera ${h.place.name}: stays off, the camera is not being viewed ` +
          `(the switch is for the call being watched, like the app's microphone button)`,
      );
      return false;
    }
    h.mic = on;
    log.info(`microphone switch of 2Voice camera ${h.place.name}: ${on ? "on, until this view ends" : "off"}`);
    if (on) {
      const why = this.microphone(placeId); // sends 'M'
      if (why) log.debug(`microphone on 2Voice camera ${h.place.name}: nothing to open now (${why})`);
    } else if (h.child?.stdin?.writable) {
      h.child.stdin.write(HelperCommand.MICROPHONE_OFF + "\n");
    }
    return on;
  }

  /** Is the place's microphone switch on? Only ever while its camera is being viewed. */
  microphoneOn(placeId: string): boolean {
    return !!this.helpers.get(placeId)?.mic;
  }

  // The camera's picture is off (it ended or failed, or the helper is gone): the microphone switch
  // that was on for it goes with it.
  private cameraOff(h: Helper) {
    h.camOn = false;
    this.micGone(h, "its view is over");
  }

  // The microphone switch that was on is off again, and whoever shows it is told. The one way a
  // switch changes without a command. The helper holds the voice back from here, as after the
  // switch's own off ('Q'): the call can outlive the picture the switch was for (the voice itself
  // keeps it up), and nothing may reach the entrance under a switch that reads off.
  private micGone(h: Helper, why: string) {
    if (!h.mic) return;
    h.mic = false;
    log.info(`microphone switch of 2Voice camera ${h.place.name}: off again, ${why}`);
    if (h.child?.stdin?.writable) h.child.stdin.write(HelperCommand.MICROPHONE_OFF + "\n");
    const camera = this.cams.find((c) => c.placeId === h.place.id);
    if (camera) this.onMicrophoneOff?.(camera);
  }

  /** Whether two-way audio is running for the camera streams (the option, and video on). */
  get talkBack(): boolean {
    return this.micOn;
  }

  /** The place as an announcement target (announce.ts). */
  talkTarget(placeId: string): TalkTarget {
    return {
      name: this.placeName(placeId) ?? placeId,
      fifo: talkFifoOf(placeId),
      start: () => this.startTalk(placeId),
    };
  }

  // ---- video (opt-in) ----

  /** The cameras: one per place that has a station to call, the picture of the one call its helper
   *  holds. The pipeline (cameraPipeline.ts) gives each a stream in go2rtc, and stream.sh's /call
   *  for it comes here as view(). False when no place can have one. */
  startVideo(): boolean {
    const usable = this.places.filter((p) => p.incomingUser && p.incomingPw && p.outgoingUser);
    if (!usable.length) {
      log.warn("no 2Voice place with channel + station account; 2Voice video not started");
      return false;
    }
    this.cams = usable.map((p) => ({
      placeId: p.id,
      key: "2voice",
      name: p.name,
      micFifo: this.micOn ? micFifoOf(p.id) : undefined,
      view: (out) => this.view(p.id, out),
      talk: () => this.microphone(p.id),
      microphoneOn: () => this.microphoneOn(p.id),
      setMicrophone: (on) => this.setMicrophone(p.id, on),
    }));
    log.info(`2Voice cameras: ${this.cams.map((c) => c.name).join(", ")}`);
    return true;
  }

  /** The cameras (none without startVideo). */
  cameras(): Camera[] {
    return this.cams;
  }

  /** The places with a camera. */
  placesServed(): string[] {
    return this.cams.map((c) => c.placeId);
  }

  /** A viewer waits at `out`, go2rtc's address for the place's stream: ask the place's helper to
   *  relay the camera there. That is the picture of the call it has (the held ring with early
   *  media, as the app's "view camera"; the call being viewed or held) or of a camera call it
   *  places. Asked again while the picture is on, it is a viewer who came back (go2rtc closed the
   *  stream when the last one left and now waits for a new publisher): the helper connects again
   *  and asks the station for a keyframe.
   *  Resolves with the helper's answer: it took the request (the picture follows on the call), or
   *  why there is none. The reason reaches the viewer's screen, so it is fixed words, the helper's
   *  or the ones here, and never a place's name or id. */
  private view(placeId: string, out: string): Promise<ViewResult> {
    const h = this.helpers.get(placeId);
    const name = h?.place.name ?? placeId;
    if (!h?.child?.stdin?.writable) {
      const why = h?.place.outgoingUser
        ? "the station helper is not ready (it may still be registering)"
        : "the place's station is not known yet";
      log.warn(`2Voice camera ${name}: ${why}`);
      return Promise.resolve({ ok: false, why });
    }
    // A request already in flight (two viewers racing, go2rtc restarting the stream) is joined, not
    // repeated.
    const pending = h.camWaiters.length > 0;
    if (!pending) {
      log.info(`2Voice camera ${name}: ${h.camOn ? "a viewer came back" : "requesting the picture"}`);
      // A camera that opens starts with its microphone off, also on a picture still on from the viewer
      // before: a switch that one left on is off again, and the helper holds the microphone back.
      if (h.camOn && h.mic) this.micGone(h, "a viewer came to its picture anew");
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (failure: string | undefined) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (failure) log.warn(`2Voice camera ${name}: ${failure}`);
        resolve(failure ? { ok: false, why: failure } : { ok: true });
      };
      const timer = setTimeout(() => {
        const k = h.camWaiters.indexOf(finish);
        if (k >= 0) h.camWaiters.splice(k, 1);
        finish("no reply from the station helper");
      }, this.t.cameraReplyMs);
      h.camWaiters.push(finish);
      if (!pending) h.child!.stdin!.write(cameraCommand(out) + "\n");
    });
  }

  /** True while the place's camera picture is being fed. */
  hasCall(placeId: string): boolean {
    return this.helpers.get(placeId)?.camOn ?? false;
  }

  /** Switch the place's call to the station's next entrance panel (issue #20, the app's next arrow):
   *  the helper sends the '3' on the call it holds while its audio is closed, or re-dials when the
   *  audio is open on a call that shows the picture. Nobody has to watch: on a "ready" (pre-warm)
   *  call an automation can switch and then open the entrance shown, the helper holding the tone
   *  through the app's 3 s swap pause. False when no call is up (a new call starts on the first panel
   *  anyway), the audio is open with no picture (an announcement's call), or the switch did not go
   *  out; the helper says which. */
  async nextCamera(placeId: string): Promise<boolean> {
    const h = this.helpers.get(placeId);
    if (!h?.child?.stdin?.writable) return false;
    try {
      await this.command(h, h.switches, HelperCommand.NEXT_CAMERA, this.t.switchTimeoutMs);
      return true;
    } catch (e) {
      log.info(`next camera on ${h.place.name}: ${(e as Error).message}`);
      return false;
    }
  }

  /** Stop every helper; resolves once they exited (each BYEs a held call on the way out) or after a
   *  bounded wait, so the caller can exit the process without cutting a BYE short. */
  async stop(): Promise<void> {
    this.stopping = true;
    const children: HelperChild[] = [];
    for (const h of this.helpers.values()) {
      for (const w of [...h.tones, ...h.switches]) clearTimeout(w.timer);
      h.tones = [];
      h.switches = [];
      h.child?.removeAllListeners("exit");
      try {
        h.child?.stdin?.end(); // closes the helper's stdin -> it exits cleanly
      } catch {
        /* ignore */
      }
      h.child?.kill("SIGTERM");
      if (h.child) children.push(h.child);
    }
    this.helpers.clear();
    await Promise.all(children.map((c) => waitForExit(c, 2500)));
  }
}
