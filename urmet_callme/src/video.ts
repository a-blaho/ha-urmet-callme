// Ipercom video service (optional; enabled by the `video` add-on option). ONE shared camera account,
// ONE `recv` (embedded liblinphone), ONE video call at a time:
//   - one shared dedicated SIP account B and one `recv` for ALL cameras
//   - recv registers B, auto-answers the current camera's INVITE, and relays the received H.264 and
//     sound to go2rtc as two independent RTP streams, as the official app plays them (nothing is
//     transcoded; video-recv/campub.h). Where to: the address it is told before each call ('V')
//   - go2rtc serves one on-demand stream per camera: for a viewer it runs stream.sh, which asks
//     GET /call?cam=<i>&out=<go2rtc's address for that stream>. go2rtc and that endpoint are the
//     pipeline's (cameraPipeline.ts), shared with the 2Voice cameras; a camera here is what the
//     pipeline asks (cameras(): view, talk, the microphone switch)
//   - /call (view) asks the camera's place for the call (shared account A -> camera i, routed to account B
//     via the split-account trick), actively switching if another camera holds the single slot; an
//     'H' to recv ends it (in-dialog SIP BYE from recv), and recv ends by itself a call that nobody
//     watches any more
//   - the place answers that request before the panel calls, as it answers the app: accepted, or
//     refused and why (busy, unreachable...). The answer goes to account B, so recv hands it on
//     ("MESSAGE") and the session matches it to its request; what follows is the app's
//     (readAnswer). /call is answered when the outcome is known, so a camera that cannot be had
//     reaches its viewer as the reason, not as a picture that never comes
//   - recv and this service talk over recv's stdin and stdout and nothing else: commands one way, what
//     happened the other, in the order it happened (helperProtocol.ts has both alphabets)
//   - announcements (issue #24): startTalk(i) gets camera i's call up (switching if another camera
//     holds the slot), then a 'T' on recv's stdin opens its audio with a re-INVITE like the app's
//     Ipercom "open audio" and recv plays the clip from TALK_FIFO; the slot is held until recv
//     reports it over ("TALK done") or the call for it is gone, and then neither recv nor the clip
//     is left waiting for a call (talkLost)
//   - a panel that is ringing ignores camera calls (tested), so recv also registers the places'
//     doorbell accounts and holds a ring ("RING held <panel>"); an announcement to that panel
//     goes out on the ring itself: 'R' answers it like the app does. Opening the camera of the ringing
//     panel shows the ring without answering it ('E', early media), so the phones keep ringing
//   - two-way audio (the `two_way_audio` option): each go2rtc stream has a backchannel source, talk.sh,
//     which go2rtc starts when a viewer connects with a microphone. It asks GET /talk?cam=<i>. Whether
//     the panel hears it is the camera's microphone switch, which is the call's, like the app's
//     microphone button: off when a call starts, off again when it ends (setMicrophone). Switched on,
//     an 'M' on recv's stdin lets the microphone through on the camera call being viewed (opening its
//     audio first, the same way an announcement does, if the call was answered listen-only; or
//     answering the ring the camera is showing, as the app's answer button) and recv plays what
//     talk.sh copies into MIC_FIFO. Unlike an announcement it never places or switches a call: talking
//     rides the view
//
// The door station serves ~one video call at a time, so switching cameras BYEs the current call then
// re-calls on the same account. With a SEPARATE account per camera, switching cost ~30-40s because the
// panel kept the other camera "busy" until the abandoned session timed out; on ONE account the panel
// frees instantly. The panel also can't reliably serve two concurrent streams anyway.
import type { TalkCall, TalkTarget } from "./announce.js";
import { micVerdict } from "./micSwitch.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { realProcs, type Camera, type CameraService, type HelperProcs, type ViewResult } from "./cameraPipeline.js";
import { micFifo } from "./go2rtc.js";
import type { AvailableDevice, DeviceCallOpts, PlaceAnswer } from "./ipercom.js";
import { fitForLog, isDebug, keepAccountOutOfLogs, logger } from "./logger.js";
import { HelperCommand, parseHelperLine, viewerCommand } from "./helperProtocol.js";
import { childEnv, isAlive, startFailure, waitForExit, whenGone, type HelperChild } from "./proc.js";
import { canonTopo, stableUuid } from "./util.js";

const log = logger("video");

// How long recv keeps a call alive after its last viewer left (go2rtc then closes the stream recv
// publishes) before it hangs up. Long enough to ride out a go2rtc/WebRTC reconnect blip and to let a
// viewer who comes straight back find the call still up (the instant flip-back). For a call nobody
// watches the clock starts when the picture does.
const RECV_IDLE_SECONDS = 10;
// The shared account B, persisted in HA's add-on storage so we reuse it across restarts instead of
// minting (and orphaning) a fresh cloud account every start. Delete it to force a fresh account.
const ACCOUNTS_FILE = "/data/video_accounts.json";
// After an active switch displaces a camera, ignore that camera's own /call for this long, so two
// simultaneously-visible cards can't ping-pong the single slot back and forth.
const SWITCH_DEBOUNCE_MS = 4000;
// Gap between the END of the previous call (recv's "CALL over": its BYE is out) and the re-call on an
// active switch. The app sends its next call_device_req ~0.6s after the BYE's 200 OK.
const SWITCH_SETTLE_MS = 600;
// How long cancel() waits for recv to confirm the call is over before giving up and moving on (a BYE
// round-trip through the relay is a few hundred ms; anything longer means recv had no call), and for
// the place's word that a request is taken back.
const END_WAIT_MS = 2500;
// How long the panel's call may take to come once the place accepted the request for it: the app's
// wait in that state (BaseCallState.maxCallResponseWaitingTime). The wait before it, for the place's
// answer, is the 15 s every request has (ipercom.ts REPLY_TIMEOUT_MS).
const PANEL_CALL_WAIT_MS = 25000;
// At shutdown: how long to let recv finish its in-dialog BYE (recv.c gives it up to a second, and liblinphone's own stop follows).
const STOP_WAIT_MS = 2500;
// How long after recv went away it is started again.
const RESPAWN_MS = 3000;

/** The waits of the call flow, in ms. A test shortens them. */
export interface VideoTiming {
  switchDebounceMs: number;
  switchSettleMs: number;
  endWaitMs: number;
  panelCallWaitMs: number;
  stopWaitMs: number;
  respawnMs: number;
}
const DEFAULT_TIMING: VideoTiming = {
  switchDebounceMs: SWITCH_DEBOUNCE_MS,
  switchSettleMs: SWITCH_SETTLE_MS,
  endWaitMs: END_WAIT_MS,
  panelCallWaitMs: PANEL_CALL_WAIT_MS,
  stopWaitMs: STOP_WAIT_MS,
  respawnMs: RESPAWN_MS,
};
// The one announcement FIFO: recv serves one call at a time, so one clip at a time (announce.ts).
export const TALK_FIFO = "/tmp/urmet_ipercom_talk.pcm";
// The one microphone FIFO (two-way audio): talk.sh writes the viewer's microphone into it and recv
// plays it on the call. One for all cameras, like TALK_FIFO: /talk only lets the camera that holds the
// call in, and recv reads it only on a call whose audio that request opened.
export const MIC_FIFO = micFifo("ipercom");
// Backstop for the announcement's hold on the slot if recv's "TALK done" never comes: recv's own
// limits (20 s for the call + 25 s for the clip to start) plus the longest clip, with room to spare.
const TALK_HOLD_MARGIN_MS = 60000;
// Why a camera has no call when its place only receives calls: what a viewer reads, and the words
// the 2Voice helper has for the same (stationcore.h ST_RECEIVES_ONLY).
const RECEIVES_ONLY = "the place only receives calls";

/** A persisted SIP account B (shared across cameras - one video call at a time). */
export interface StoredAccount {
  username: string;
  password: string;
  realm: string;
  email: string; // whose login created it - invalidate the cache if the configured email changes
  expiryMs: number; // ~180 days out (matches the expiry encoded in the cfwunique_ username)
}

interface Cam {
  placeId: string; // the IPERCOM place this camera belongs to (its gateway takes the call)
  dev: AvailableDevice;
}

/** What the camera service asks of the session. CallMe is one; a test's stand-in is another. */
export interface CameraSession {
  readonly realm: string;
  readonly places: readonly { id: string; incomingUser: string; incomingPw: string; receivesOnly?: boolean }[];
  listDevices(placeId: string): Promise<AvailableDevice[]>;
  createUniqueSipAccount(): Promise<{ username: string; password: string }>;
  /** Both resolve once the request was delivered, with the place's answer to it still to come. */
  callDevice(opts: DeviceCallOpts, placeId: string): Promise<{ answer: Promise<PlaceAnswer> }>;
  cancelCall(opts: DeviceCallOpts, placeId: string): Promise<{ answer: Promise<PlaceAnswer> }>;
  /** A reply that came to the camera account (recv hands it on): the session matches it to its request. */
  replyArrived(text: string): void;
}

/** What the service does to the system. A test hands it stand-ins. */
export interface VideoSystem {
  procs: HelperProcs; // recv, and the FIFOs of announcements and the microphone
  loadAccounts(): Record<string, StoredAccount>; // the stored camera account (ACCOUNTS_FILE)
  saveAccounts(store: Record<string, StoredAccount>): void;
  mkdir(path: string): void;
}
const realSystem: VideoSystem = {
  procs: realProcs,
  loadAccounts: () => {
    try {
      return JSON.parse(readFileSync(ACCOUNTS_FILE, "utf8"));
    } catch {
      return {}; // first run (no file) or dev mode without a writable /data
    }
  },
  saveAccounts: (store) => {
    try {
      writeFileSync(ACCOUNTS_FILE, JSON.stringify(store, null, 2));
    } catch (e) {
      log.warn(`could not persist video accounts (${(e as Error).message}); will re-create next start`);
    }
  },
  mkdir: (path) => void mkdirSync(path, { recursive: true }),
};

export interface VideoOptions {
  placeIds: string[]; // the IPERCOM places whose cameras to serve (never a 2Voice place)
  email: string; // the cache key for the persisted account (see StoredAccount.email)
  talkMaxSeconds?: number; // announce_max_seconds: sizes the announcement's hold backstop
  talkWarmupMs?: number; // announce_ipercom_delay: silence before the clip (the speaker comes on late)
  twoWayAudio?: boolean; // two_way_audio: a backchannel per stream for the viewer's microphone
  micOpenAtStart?: boolean; // two_way_audio_open_at_start: answer with the audio open, the switch only mutes
  system?: Partial<VideoSystem>; // test seams
  timing?: Partial<VideoTiming>;
}

export type { ViewResult } from "./cameraPipeline.js";

/** An Ipercom camera: an entrance panel of one of the account's places. */
export interface IpercomCamera extends Camera {
  readonly index: number; // its number here (not the stream's: the pipeline counts all cameras)
  readonly topologicalCode: string;
}

/** THE one call, as far as the control plane knows it:
 *    requested  asked for: of the place (call_device_req), or of recv for the ring it holds ('E' to
 *               show it, 'R' or 'M' to answer it). No call is in recv's hands yet
 *    answered   recv has it in hand ("CALL answered": the panel's call came; "RING answered"): a
 *               dialog exists, to hang up with an 'H'
 *    live       its media runs ("CALL live"): a call to watch, to come back to, to talk on
 *  It leaves the record at its end ("CALL over"), when it is given up, or when recv goes. */
interface Call {
  cam: number;
  state: "requested" | "answered" | "live";
  placedAt: number; // epoch ms it was asked for (timing in the logs)
  out: string; // go2rtc's address for the stream of the viewer it serves ("" = none: an announcement's call)
  ringView?: boolean; // not a call of ours: the held doorbell ring, shown with early media. No dialog
  // to BYE and no request to take back; it stays "requested" and ends with the ring ("RING gone").
  answeredRing?: boolean; // the held doorbell ring, answered (an announcement, the microphone): a call
  // recv has in hand, with no request at the place behind it
  mic?: boolean; // two-way audio: this camera's microphone switch is on. It is the call's, like the
  // app's microphone button: a call starts without it and takes it along when it goes, and a viewer
  // who finds the call still up starts without it too (micGone).
  accepted?: boolean; // the place accepted the request for it (readAnswer)
  wait?: ReturnType<typeof setTimeout>; // ...and this is the wait for the panel's call
  endsBy?: string; // recv is ending it by itself ("CALL hangup"), and why
  /** What whoever asked for it is told. Once: the first outcome counts. */
  outcome: Promise<ViewResult>;
  settle(result: ViewResult): void;
}

/** The slot held for an announcement on camera `cam`: from the moment it is asked for until recv
 *  says it is over ("TALK done <seq>") or the call for it is gone, so that no viewer of another
 *  camera switches the call away under the clip. `seq`: recv's number for it (the count of 'T's and
 *  'R's this recv was sent), 0 until recv is told. `timer` is the backstop. `over` resolves when
 *  the hold ends, whatever ended it: for whoever writes the clip (TalkCall, announce.ts). */
interface TalkHold {
  cam: number;
  seq: number;
  timer: ReturnType<typeof setTimeout>;
  over: Promise<void>;
  end(): void;
}

/** `promise`, or null when it takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    void promise.then((v) => {
      clearTimeout(timer);
      resolve(v);
    });
  });
}

export class VideoService implements CameraService {
  private cams: Cam[] = [];
  private views: IpercomCamera[] = []; // the same cameras, as the pipeline and the entities see them
  private sharedBUser = ""; // the one shared camera account (cfwunique_)
  private sharedBUri = ""; // sip:<sharedBUser>@realm - every call's uri_to_call / response_uri
  private recv?: HelperChild; // the single media receiver, registered as the shared account
  // The single video slot: which camera may stream now (claimed synchronously in /call so concurrent
  // requests serialize), and the state of the one call placed for it. `holder` can be set while
  // `call` is null (the call is about to be placed); a call never outlives its holder.
  private holder: number | null = null;
  private call: Call | null = null;
  private displacedAt = new Map<number, number>(); // camera -> epoch ms it was last switched away (debounce)
  private talking: TalkHold | null = null; // an announcement holds the slot
  private talkSeq = 0;
  private ringPanel: string | null = null; // the panel whose doorbell ring recv holds (its SIP user)
  /** Two-way audio: a camera's microphone switch went off without a command, with its call
   *  (micGone). Whoever shows the switches sets this. */
  onMicrophoneOff?: (camera: Camera) => void;
  private endWaiters: Array<() => void> = []; // cancel()s waiting for recv's "CALL over"
  private takenBack: Promise<void> = Promise.resolve(); // the place's word on the last request taken back
  private opChain: Promise<unknown> = Promise.resolve(); // serializes call/cancel (see serialize)
  private stopping = false;
  private readonly placeIds: string[];
  private readonly email: string;
  private readonly talkMaxSeconds: number;
  private readonly talkWarmupMs: number;
  private twoWayAudio: boolean;
  private readonly micOpenAtStart: boolean;
  private readonly sys: VideoSystem;
  private readonly t: VideoTiming;

  constructor(
    private callme: CameraSession,
    opts: VideoOptions,
  ) {
    this.placeIds = opts.placeIds;
    this.email = opts.email;
    this.talkMaxSeconds = opts.talkMaxSeconds ?? 30;
    this.talkWarmupMs = opts.talkWarmupMs ?? 0;
    this.twoWayAudio = opts.twoWayAudio ?? false;
    this.micOpenAtStart = opts.micOpenAtStart ?? false;
    this.sys = { ...realSystem, ...opts.system };
    this.t = { ...DEFAULT_TIMING, ...opts.timing };
  }

  async start(): Promise<boolean> {
    const realm = this.callme.realm;
    // Cameras from EVERY IPERCOM place, each remembering its place: every call/cancel must name the
    // place explicitly so it goes to THAT place's gateway. (CallMe's place-less default is the
    // cloud's first place, which on a multi-place or mixed account is not necessarily an IPERCOM
    // one.) A place whose gateway is unreachable is skipped, not fatal for the others.
    const found: { placeId: string; dev: AvailableDevice }[] = [];
    for (const placeId of this.placeIds) {
      try {
        const devices = await this.callme.listDevices(placeId);
        for (const dev of devices)
          if (dev.callType === "calling_station") found.push({ placeId, dev });
      } catch (e) {
        log.warn(`place ${placeId}: camera discovery failed (${(e as Error).message}); skipping its cameras`);
      }
    }
    if (!found.length) {
      log.warn("no camera devices (calling_station) found; video not started");
      return false;
    }

    // ONE shared cfwunique_ account for ALL camera calls (one video call at a time; see the header).
    // Persisted + reused across restarts (keyed "shared") so we don't mint/orphan an account each
    // start. Recreated only when missing/expiring, through the cloud session CallMe already holds.
    // (Old builds stored a per-camera account keyed by topologicalCode; those keys are simply ignored
    // now and expire on the cloud in ~180 days.)
    const store = this.sys.loadAccounts();
    const WEEK = 7 * 24 * 3600 * 1000;
    const cached = store["shared"];
    const reuse =
      !!cached &&
      cached.email === this.email &&
      cached.realm === realm &&
      cached.expiryMs - Date.now() > WEEK;
    let account = cached;
    if (!reuse) {
      const b = await this.callme.createUniqueSipAccount();
      account = {
        username: b.username,
        password: b.password,
        realm,
        email: this.email,
        expiryMs: Date.now() + 180 * 24 * 3600 * 1000,
      };
      store["shared"] = account;
      this.sys.saveAccounts(store);
    }
    const a = account!; // defined: reused cache hit, or freshly created just above
    keepAccountOutOfLogs(a.username, "<camera account>");
    this.sharedBUser = a.username;
    this.sharedBUri = `sip:${a.username}@${realm}`;
    log.info(`shared camera account B: ${reuse ? "reused" : "created"}`);

    for (const f of found) this.cams.push({ placeId: f.placeId, dev: f.dev });
    log.info(`cameras: ${this.cams.map((c, i) => `[${i}] ${c.dev.name} (place ${c.placeId})`).join(", ")}`);
    // The microphone FIFO is made ONCE, not per recv spawn: a talk.sh waiting in open() on it must
    // find the same FIFO when a respawned recv opens it (recv discards what queued up meanwhile).
    if (this.twoWayAudio) {
      try {
        this.sys.procs.mkfifo(MIC_FIFO);
      } catch (e) {
        log.warn(`microphone FIFO not created (${(e as Error).message}); two-way audio is off`);
        this.twoWayAudio = false;
      }
    }
    this.spawnRecv(a.password);
    // The cameras as the pipeline and the entities see them. One microphone FIFO for all: only the
    // camera that holds the call is let in (talk).
    this.views = this.cams.map((c, index) => ({
      index,
      placeId: c.placeId,
      key: c.dev.topologicalCode,
      topologicalCode: c.dev.topologicalCode,
      name: c.dev.name,
      micFifo: this.twoWayAudio ? MIC_FIFO : undefined,
      view: (out) => this.view(index, out),
      talk: () => this.talk(index),
      microphoneOn: () => this.microphoneOn(index),
      setMicrophone: (on) => this.setMicrophone(index, on),
    }));
    return true;
  }

  // The SINGLE media receiver, registered as the shared account. It answers whatever camera call the
  // control plane asks a panel for and relays it to the go2rtc address it was told last ('V', sent by
  // placeCall before each call). What happens to its call comes back on its stdout (onRecvLine).
  private spawnRecv(pass: string) {
    if (this.stopping) return; // don't resurrect while shutting down
    try {
      this.sys.procs.mkfifo(TALK_FIFO);
    } catch (e) {
      log.warn(`announcement FIFO not created: ${(e as Error).message}`);
    }
    this.talkSeq = 0; // a fresh recv counts its 'T's from zero
    this.ringPanel = null; // a fresh recv holds no ring
    this.clearTalk();
    const dataDir = `/tmp/lp_shared/`; // trailing slash: liblinphone appends the db filename
    this.sys.mkdir(dataDir);
    // stdin: the commands; stdout: its machine lines and its log; stderr: liblinphone's own lines.
    // Both outputs are passed on through the log's filter: recv registers the camera account, whose
    // name carries the login address (logger.ts).
    const env = childEnv({
      SIP_REALM: this.callme.realm,
      RECV_DATA_DIR: dataDir,
      // Stable instance id: this single recv registers account B across respawns/camera switches;
      // without it each restart would leave a stale binding on B (see util.stableUuid).
      RECV_UUID: stableUuid(`urmet-recv:${this.sharedBUser}`),
      RECV_IDLE_SECONDS: String(RECV_IDLE_SECONDS),
      RECV_AUDIO_IN: TALK_FIFO, // announcements: the clip recv plays into the call
      ...(this.twoWayAudio ? { RECV_MIC_IN: MIC_FIFO } : {}), // two-way audio: the viewer's microphone
      // two_way_audio_open_at_start: the camera call is answered with its audio open (recv.c has the why)
      ...(this.twoWayAudio && this.micOpenAtStart ? { RECV_AUDIO_OPEN: "1" } : {}),
      RECV_TALK_WARMUP_MS: String(this.talkWarmupMs),
      RECV_RING_ACCOUNTS: this.ringAccounts(),
      // log_level debug -> recv's own trace (SIP trace + per-5s audio RTP counters).
      ...(isDebug() ? { RECV_DEBUG: "1" } : {}),
    });
    let recv: HelperChild;
    try {
      recv = this.sys.procs.spawn("recv", [this.sharedBUser, pass], env);
    } catch (e) {
      // A start that throws leaves no recv: the cameras get no call. Node throws for an argument it
      // cannot hand on (startFailure): no try passes with the camera account the cloud gave. Any
      // other is tried again like a recv that went. The throw ended the add-on at its start.
      const failed = startFailure(e);
      log.warn(
        `recv ${failed.why}` +
          (failed.again ? `; trying again in ${this.t.respawnMs / 1000}s` : ": not with the camera account the cloud gave"),
      );
      if (failed.again) setTimeout(() => this.spawnRecv(pass), this.t.respawnMs);
      return;
    }
    this.recv = recv;
    let out = "";
    recv.stdout?.setEncoding("utf8");
    recv.stdout?.on("data", (d: string) => {
      // A recv that is gone may still have lines on their way: they are about calls that went with it.
      if (this.recv !== recv) return;
      out += d;
      let nl: number;
      while ((nl = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, nl);
        out = out.slice(nl + 1);
        this.onRecvLine(line);
      }
    });
    // A recv that could not be started is as gone as one that exited, and is started again like it.
    whenGone(
      recv,
      (why) => {
        if (this.stopping || this.recv !== recv) return;
        this.recv = undefined;
        this.recvGone();
        log.warn(`recv ${why}; respawning in ${this.t.respawnMs / 1000}s`);
        setTimeout(() => this.spawnRecv(pass), this.t.respawnMs);
      },
      (what) => log.warn(`recv: ${what}`),
    );
    // A request that is out while recv was away: the panel's call can still come, to this recv.
    const asked = this.call;
    if (asked?.state === "requested" && !asked.ringView && !asked.answeredRing) this.tell(viewerCommand(asked.out));
  }

  /** One command line to recv (helperProtocol.ts). False when it is not there to take it. */
  private tell(command: string): boolean {
    const recv = this.recv;
    if (!isAlive(recv) || !recv.stdin?.writable) return false;
    try {
      recv.stdin.write(command + "\n");
    } catch (e) {
      log.warn(`recv did not take '${command[0]}' (${(e as Error).message})`);
      return false;
    }
    return true;
  }

  // A record for a call that is being asked for.
  private newCall(cam: number, out: string, as: Pick<Call, "ringView" | "answeredRing" | "mic"> = {}): Call {
    let settle!: (result: ViewResult) => void;
    const outcome = new Promise<ViewResult>((resolve) => (settle = resolve));
    return { cam, state: "requested", placedAt: Date.now(), out, outcome, settle, ...as };
  }

  // The call on record is no more: whoever waits for it is told why, its microphone switch goes off
  // and the slot is free. Nothing is asked of recv or of the place here (cancel() does that).
  private drop(call: Call, why: string) {
    clearTimeout(call.wait);
    this.micGone(call);
    call.settle({ ok: false, why });
    if (this.call !== call) return;
    this.call = null;
    if (this.holder === call.cam) this.holder = null;
    this.talkLost(call);
  }

  // The call that carried an announcement, or was to carry it, is no more, so the announcement is
  // over. recv is told when it still waits for that call (a 'T' with none up): left waiting, it
  // would open the next call it answers for the clip, and that is another camera's. A call it had
  // in hand it saw end itself, and a ring it was told to answer it answered or reported gone.
  private talkLost(call: Call) {
    const hold = this.talking;
    if (hold?.cam !== call.cam) return;
    if (hold.seq > 0 && call.state === "requested" && !call.answeredRing) this.tell(HelperCommand.RELEASE);
    this.clearTalk();
  }

  // A request for a camera call is given up: the place refused it, or what was to follow did not
  // come. Whoever waits for the camera is told at once. `takeBack`: the request may still be alive
  // at the place, so it is taken back there, in the queue like every exchange with the place.
  private giveUp(call: Call, why: string, takeBack: boolean, hint = "") {
    if (this.call !== call) return;
    log.warn(`camera ${this.camName(call.cam)}: ${why}${hint}`);
    if (!takeBack) return this.drop(call, why);
    call.settle({ ok: false, why });
    this.serialize(async () => {
      if (this.call === call) await this.cancel(call.cam, false, why);
    }).catch((e) => log.warn(`giving up ${this.camName(call.cam)}: ${(e as Error).message}`));
  }

  // What the place says to the request for a camera call, read as the app reads it
  // (CallStateCallMeBack, then CallStateWaitingForSipIncomingCall):
  //   accepted  the panel's call follows, and has panelCallWaitMs to come
  //   refused   that is the end of it, with the place's reason. Nothing is out, so nothing is taken back
  //   silence   no answer in the 15 s a request has: the app's timeout. Given up, and taken back at
  //             the place in case it is still at it
  // The call itself outruns its answer: once recv has it ("CALL answered"), what the place said or
  // did not say no longer matters (the app's AUTOINS_CONNECTED, in either state). There is no second
  // try: the app has none, and a viewer who is still there asks again (go2rtc runs stream.sh anew).
  // Read outside the queue: a request can wait 40 s for its end, and a switch to another camera
  // must not wait behind it.
  private readAnswer(call: Call, answer: Promise<PlaceAnswer>) {
    void answer.then((a) => {
      if (this.call !== call || call.state !== "requested") return; // the call came, or it was given up
      // What used to be the only sign of either, the panel's call staying out, had these two causes.
      const hint = ' (is the camera in use elsewhere, or the indoor monitor not set to "remote"?)';
      if (a.outcome === "refused")
        return this.giveUp(call, `the place refused the call: ${a.why}${a.code > 0 ? ` (result ${a.code})` : ""}`, false);
      if (a.outcome === "silence")
        return this.giveUp(call, "the place did not answer the request for the call, and no call came", true, hint);
      call.accepted = true;
      log.debug(`camera ${this.camName(call.cam)}: the place accepted the request; waiting for the panel's call`);
      call.wait = setTimeout(() => {
        if (this.call !== call || call.state !== "requested") return;
        const waited = `${this.t.panelCallWaitMs / 1000} s`;
        this.giveUp(call, `the place accepted the request, but the panel's call did not come within ${waited}`, true, hint);
      }, this.t.panelCallWaitMs);
    });
  }

  // recv is gone, and with it every call it had in hand and the ring it held: nothing is left to hang
  // up, to wait for or to come back to. A request the panel has not answered with a call yet stays:
  // the panel's call can still come, to the recv that is started next, and the request's own waits
  // go on (readAnswer).
  private recvGone() {
    const call = this.call;
    this.micGone(call);
    if (call && (call.state !== "requested" || call.ringView || call.answeredRing)) {
      log.info(`camera ${this.camName(call.cam)}: its call went with recv`);
      this.drop(call, "the camera receiver stopped");
    }
    this.clearTalk(); // an announcement it was playing is over
    this.releaseEndWaiters(); // a cancel() waiting for its "CALL over"
  }

  // One line of recv's stdout: something that happened there (helperProtocol.ts), or a line of its log.
  private onRecvLine(line: string) {
    const ev = parseHelperLine(line);
    if (ev.kind === "ring") return this.onRecvRing(ev.status, ev.panel);
    if (ev.kind === "talk") return this.onTalkDone(ev.seq);
    if (ev.kind === "call") {
      if (ev.status === "answered") return this.onCallAnswered();
      if (ev.status === "live") return this.onCallLive();
      if (ev.status === "over") return this.onCallOver();
      return this.onRecvHangup(ev.why);
    }
    // A message to the camera account: a place's answer to a request that named it (ipercom.ts
    // deviceCall). The session matches it by its id, like the answers that come to its own account.
    if (ev.kind === "message") return this.callme.replyArrived(ev.text);
    process.stdout.write(fitForLog(line) + "\n");
  }

  // "CALL answered": a panel's call came to the camera account and recv is answering it.
  private onCallAnswered() {
    const call = this.call;
    if (call?.state === "requested" && !call.ringView && !call.answeredRing) {
      clearTimeout(call.wait);
      call.state = "answered";
      log.info(
        `camera ${this.camName(call.cam)}: the panel's call came, ${Date.now() - call.placedAt}ms after the request ` +
          `(${call.accepted ? "which the place had accepted" : "ahead of the place's answer to it"})`,
      );
      return;
    }
    // Nobody waits for one: it answers a request that was given up since. Left alone it would stay
    // in recv's hands, where it turns away every call that comes after it, until nobody watching
    // ended it; and what it shows would go to whichever viewer was named last.
    log.warn("a panel's call came that no request is waiting for (one given up since?); hanging it up");
    this.tell(HelperCommand.RELEASE);
  }

  // "CALL live": the media of the call recv has in hand runs.
  private onCallLive() {
    const call = this.call;
    if (call?.state !== "answered") return; // of a call that is being hung up (onCallAnswered, onRecvRing)
    call.state = "live";
    log.info(`camera ${this.camName(call.cam)}: video established (${Date.now() - call.placedAt}ms after the request)`);
    call.settle({ ok: true });
  }

  // "CALL over": the call recv had in hand is over: hung up here (its BYE is out), ended by recv
  // itself ("CALL hangup" said why) or by the panel. A cancel() that asked for it does the rest;
  // otherwise the call leaves the record here and the slot is free.
  private onCallOver() {
    if (this.releaseEndWaiters()) return;
    const call = this.call;
    // Not the end of what is on record: nothing of that is in recv's hands.
    if (!call || call.ringView || call.state === "requested") return;
    log.info(
      `camera ${this.camName(call.cam)}: the call is over ` +
        (call.endsBy ? `(recv ended it: ${call.endsBy})` : "(ended by the panel)"),
    );
    this.drop(call, call.endsBy ? `the call was ended: ${call.endsBy}` : "the panel ended the call");
  }

  // "CALL hangup": recv is ending the call it has in hand by itself, and says why (nobody watched it
  // for RECV_IDLE_SECONDS, no picture came). Its "CALL over" follows, and with it the bookkeeping.
  private onRecvHangup(why: string) {
    const call = this.call;
    if (call && !call.ringView && call.state !== "requested") call.endsBy = why || "no reason given";
  }

  // "TALK done <seq>": the announcement is over (played, given up, or its call ended). Only the
  // latest one releases the slot; an older one's late line must not.
  private onTalkDone(seq: number) {
    if (!this.talking || this.talking.seq !== seq) return;
    log.info(`announcement on ${this.camName(this.talking.cam)} over; the camera slot is free again`);
    this.clearTalk();
    // It was to go out on the ring, and recv did not answer that (a call was up): nothing came of
    // the call recorded for it.
    const call = this.call;
    if (call?.answeredRing && call.state === "requested") this.drop(call, "the ring could not be answered");
  }

  private releaseEndWaiters(): number {
    const waiters = this.endWaiters;
    this.endWaiters = [];
    for (const w of waiters) w();
    return waiters.length;
  }

  /** Does the ring recv holds come from camera i's panel? */
  private ringFrom(i: number): boolean {
    return !!this.ringPanel && canonTopo(this.ringPanel) === canonTopo(this.cams[i].dev.topologicalCode);
  }

  // A "RING ..." line: what became of a doorbell ring in recv's hands.
  private onRecvRing(status: "held" | "gone" | "answered" | "shown" | "dark", panel: string) {
    const call = this.call;
    if (status === "held") {
      this.ringPanel = panel;
      // The doorbell event can reach a camera request ahead of this line: such a request went to a
      // panel that ignores it. Show the ring instead (placeCall takes the request back first; the
      // viewer who waits for it then waits for the ring's picture).
      if (call?.state === "requested" && !call.ringView && !call.answeredRing && this.ringFrom(call.cam) && this.holder === call.cam)
        this.serialize(() => this.placeCall(call.cam, call.out)).catch((e) =>
          log.error(`video call ${this.camName(call.cam)} failed: ${(e as Error).message}`),
        );
      return;
    }
    // The two answers to an 'E'.
    if (status === "shown") {
      if (call?.ringView) call.settle({ ok: true });
      return;
    }
    if (status === "dark") {
      if (!call?.ringView) return;
      log.warn(`camera ${this.camName(call.cam)}: its panel is ringing, and the ring has no picture to show`);
      return this.drop(call, "the panel is ringing, and its ring has no picture");
    }
    // gone, answered: recv holds no ring any more.
    this.ringPanel = null;
    const asked = call?.answeredRing && call.state === "requested" ? call : null; // an answer asked of recv
    if (status === "answered") {
      if (asked) return void (asked.state = "answered");
      log.warn("recv answered a doorbell ring that nobody is waiting for any more; hanging it up");
      return void this.tell(HelperCommand.RELEASE);
    }
    if (call?.ringView) {
      // The picture ended with the ring. A viewer still there reconnects to a normal camera call.
      log.info(`camera ${this.camName(call.cam)}: the ring is over, and its picture with it`);
      this.drop(call, "the ring ended");
    } else if (asked) {
      log.info(`camera ${this.camName(asked.cam)}: the ring was over before it could be answered`);
      this.drop(asked, "the ring ended before it was answered");
      this.releaseEndWaiters(); // a cancel() waiting for the end of a call that never began
    }
  }

  // The places' doorbell (channel) accounts, for recv to hold their rings: "user pass", a line each.
  // Read at each spawn. A rotated password reaches recv at its next respawn; until then the Node
  // listener still fires the doorbell event, only answering the ring is off.
  private ringAccounts(): string {
    return this.placeIds
      .map((id) => this.callme.places.find((p) => p.id === id))
      .filter((p) => p?.incomingUser && p.incomingPw)
      .map((p) => `${p!.incomingUser} ${p!.incomingPw}`)
      .join("\n");
  }

  // The call options for camera i; every call/cancel also passes this.cams[i].placeId so the request
  // goes to THAT place's gateway (see start()).
  private optsFor(i: number) {
    const cam = this.cams[i];
    return {
      topologicalCode: cam.dev.topologicalCode,
      vdsTypes: cam.dev.vdsTypes,
      displayName: cam.dev.name,
      responseUri: this.sharedBUri, // route the panel INVITE to the ONE shared account (recv)
    };
  }

  private camName(i: number) {
    return `[${i}] ${this.cams[i]?.dev.name}`;
  }

  // End what is on record for camera i. There is only ONE call at a time, so this is a no-op unless i
  // is the camera on record.
  //   - a call recv has in hand is hung up there: an 'H', recv's in-dialog BYE (the teardown the app
  //     uses; on the SAME shared account the panel frees the channel at once, so the next camera's
  //     call connects fast), and the wait for its "CALL over": the next request must go out after
  //     the call's end, as in the app (CallStateSwapCamerasIpercom acts on SIP_END)
  //   - a request the panel has not answered with a call is taken back at the place
  //     (cancel_call_req, the app's CallStateLocalTerminatingCall): without that the door station can
  //     hold the camera's channel busy until its own timer. The panel's call can still cross it:
  //     then it is in recv's hands after all, and is hung up there (while this waits; later, by
  //     onCallAnswered)
  //   - the ring on view just loses its viewer: it keeps ringing
  // `keepSlot`: placeCall() re-calling the SAME camera must keep owning the slot across its own
  // teardown, or a concurrent /call for another camera sees a free slot and skips the switch path
  // (no BYE for this one -> two calls stacked on account B).
  // `why`: what whoever still waits for this call is told (null: nothing, the caller sees to them).
  private async cancel(i: number, keepSlot = false, why: string | null = "the call was ended") {
    const call = this.call;
    if (!this.cams[i] || !call || call.cam !== i) return; // stale: that camera is not the one on record
    clearTimeout(call.wait);
    this.micGone(call); // also when placeCall re-calls the same camera: a new call starts without it
    if (why !== null) call.settle({ ok: false, why });
    if (!call.ringView) {
      if (call.state === "requested" && !call.answeredRing) await this.takeBack(call);
      // In recv's hands (also: since a moment ago), or about to be (a ring it was told to answer).
      if (call.state !== "requested" || call.answeredRing) await this.hangUpAtRecv(call);
    }
    if (this.call === call) this.call = null;
    if (this.holder === i && !keepSlot) this.holder = null; // free the single video slot
    if (!keepSlot) this.talkLost(call);
  }

  // Take a request for a camera call back at the place. Done once the place has the request to; its
  // word that the call is off is what the NEXT request waits for (`takenBack`, awaited in
  // placeCall), as the app goes on only then (CANCEL_CALL_RES_SUCCESS), though for endWaitMs at
  // most: a camera must not hang on an answer that stays out.
  private async takeBack(call: Call) {
    const name = this.camName(call.cam);
    try {
      const { answer } = await this.callme.cancelCall(this.optsFor(call.cam), this.cams[call.cam].placeId);
      log.info(`asked the place to take back the request for ${name}`);
      this.takenBack = within(answer, this.t.endWaitMs).then((a) => {
        if (a?.outcome === "accepted") log.debug(`the request for ${name} is off`);
        else if (a?.outcome === "refused") log.info(`the request for ${name} was not taken back: ${a.why}`);
        else log.debug(`no word from the place about the request for ${name} within ${this.t.endWaitMs}ms`);
      });
    } catch (e) {
      log.warn(`cancel_call ${name} failed: ${(e as Error).message}`);
    }
  }

  // Have recv hang up the call it has in hand (-> recvcore.h rc_end -> recv.c op_end -> linphone_call_terminate), and
  // wait for it to say the call is over.
  private async hangUpAtRecv(call: Call) {
    if (!this.tell(HelperCommand.RELEASE)) return; // recv is gone, and the call with it
    const t0 = Date.now();
    const ok = await this.waitForEnd();
    log.info(
      `ended video call to ${this.camName(call.cam)} ` +
        (ok ? `(recv hung up in ${Date.now() - t0}ms)` : `(recv did not report its end within ${this.t.endWaitMs}ms)`),
    );
  }

  // Resolve true when recv reports "CALL over" (or is gone itself), false after endWaitMs.
  private waitForEnd(): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.endWaiters = this.endWaiters.filter((w) => w !== done);
        resolve(false);
      }, this.t.endWaitMs);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.endWaiters.push(done);
    });
  }

  /** The cameras, one per entrance panel, in the order found at the start (none before it). */
  cameras(): IpercomCamera[] {
    return this.views;
  }

  /** Camera i as an announcement target (announce.ts). */
  talkTarget(i: number): TalkTarget {
    return { name: this.camName(i), fifo: TALK_FIFO, start: () => this.startTalk(i) };
  }

  /** Get camera i's call up for an announcement and tell recv to open its audio for the clip.
   *  Resolves once the call is asked for (or already up) -- after any other camera's call is down,
   *  so the clip cannot land on it -- with the end of the announcement's time on that call still to
   *  come (`over`). False when there is no call to be had: recv is not running, the request could
   *  not be sent, or the slot went to another camera meanwhile. */
  async startTalk(i: number): Promise<false | TalkCall> {
    if (!this.cams[i] || !isAlive(this.recv) || !this.recv.stdin?.writable) return false;
    if (this.uncallable(i)) {
      log.warn(`announcement on ${this.camName(i)}: no call for it, its place only receives calls`);
      return false;
    }
    // Claim the slot now (like /call does), so a concurrent /call for another camera is refused.
    const prev = this.holder;
    this.holder = i;
    const hold = this.holdTalk(i);
    // No call to carry the clip: the hold taken for it goes too (its backstop is more than a minute).
    const noCall = () => {
      if (this.talking === hold) this.clearTalk();
      return false as const;
    };
    try {
      await this.serialize(async () => {
        if (prev !== null && prev !== i) {
          log.info(`announcement: switching video ${this.camName(prev)} -> ${this.camName(i)}`);
          this.displacedAt.set(prev, Date.now());
          await this.cancel(prev, false, "an announcement took the call to another camera");
          await new Promise((r) => setTimeout(r, this.t.switchSettleMs));
        }
        const c = this.call;
        if (this.ringFrom(i) && !this.inHand(c)) return; // answered below
        if (c?.cam === i && !c.ringView) {
          log.info(`announcement: riding the ${c.state} call to ${this.camName(i)}`);
          return;
        }
        await this.placeCall(i);
      });
    } catch (e) {
      log.warn(`announcement on ${this.camName(i)}: no call for it (${(e as Error).message})`);
      return noCall();
    }
    if (this.holder !== i) return noCall(); // the call could not be asked for, or was replaced meanwhile
    if (!isAlive(this.recv)) return noCall(); // recv went away while the slot was being prepared
    // The hold ended while the call was being prepared: recv went away and is back, or its call was
    // lost (or another announcement took its place, which announce.ts's line does not do). Whoever
    // writes this one's clip has been told (`over`), so recv is not: it would wait for a clip that
    // does not come.
    if (this.talking !== hold) {
      log.info(`announcement on ${this.camName(i)}: given up before recv was told of it`);
      return false;
    }
    // This panel is ringing, so it would ignore a camera call: answer the ring and play on that. It
    // becomes THE call: a viewer of this camera gets it, and "CALL live" and the hang-up treat it as one.
    if (this.ringFrom(i) && !this.inHand(this.call)) {
      log.info(`announcement: ${this.camName(i)} is ringing -> answering the doorbell call`);
      const old = this.call;
      this.ringPanel = null; // recv answers it now ("RING answered" follows)
      // A viewer of THIS camera keeps getting it: one whose ring is on view (the stream belongs to recv,
      // not to the ring's media), or one still waiting for a camera call that this ring made pointless.
      // Nobody watching -> nothing is published.
      const out = old?.cam === i ? old.out : "";
      const call = this.newCall(i, out, { answeredRing: true });
      if (old) {
        clearTimeout(old.wait);
        this.micGone(old);
        void call.outcome.then(old.settle); // whoever waits for the old one gets this one's outcome
        if (!old.ringView && !old.answeredRing)
          void this.callme.cancelCall(this.optsFor(old.cam), this.cams[old.cam].placeId).catch(() => {});
      }
      if (!old?.ringView) this.tell(viewerCommand(out));
      this.call = call;
      this.tell(HelperCommand.TALK_ON_RING);
      hold.seq = ++this.talkSeq;
      return { over: hold.over, begun: () => this.clipBegun(hold) };
    }
    // recv takes the 'T' for the call that is up or the next one it answers.
    this.tell(HelperCommand.TALK);
    hold.seq = ++this.talkSeq;
    return { over: hold.over, begun: () => this.clipBegun(hold) };
  }

  /** The clip of the announcement that holds `hold` is on its way into the talk FIFO (announce.ts).
   *  recv is told while it is the latest one, so that the end of a clip that played when it was
   *  asked for, an earlier announcement's, is not taken for its own end ("P"). */
  private clipBegun(hold: TalkHold) {
    if (this.talking !== hold || !hold.seq) return;
    this.tell(HelperCommand.CLIP_BEGUN);
  }

  /** Does recv have this call in hand (answered, or its media running)? */
  private inHand(c: Call | null): boolean {
    return !!c && c.state !== "requested";
  }

  /** Is camera idx at a place that only receives calls? Asked of the session each time: the places
   *  are read again at a reconnect. */
  private receivesOnly(idx: number): boolean {
    return !!this.callme.places.find((p) => p.id === this.cams[idx]?.placeId)?.receivesOnly;
  }

  /** ...and is there nothing of its own to go on with: no ring of its panel, no call of its camera
   *  on record? Then no call is to be had for it, and none of another camera's is ended for it. */
  private uncallable(idx: number): boolean {
    return this.receivesOnly(idx) && !this.ringFrom(idx) && this.call?.cam !== idx;
  }

  /** Two-way audio: camera i's viewer connected with a microphone (talk.sh asks before it starts
   *  writing MIC_FIFO). Tell recv to open the audio of the call being viewed, the app's "open audio"
   *  before you talk. Returns why not, or undefined once recv was told. Unlike startTalk this never
   *  places or switches a call: the microphone belongs to a view, and talk.sh asks again every couple
   *  of seconds until that view's call is up. */
  private startMic(i: number): string | undefined {
    if (!this.cams[i]) return "no such camera";
    if (!this.twoWayAudio) return "two-way audio is off";
    if (!isAlive(this.recv) || !this.recv.stdin?.writable) return "the camera receiver is not running";
    const c = this.call;
    const viewed = this.holder === i && c?.cam === i;
    const verdict = micVerdict({
      switchOn: this.microphoneOn(i),
      openAtStart: this.micOpenAtStart,
      viewed,
      ringView: viewed && !!c?.ringView,
      live: viewed && c?.state === "live",
    });
    if ("refuse" in verdict) return verdict.refuse;
    if (verdict.do === "answer") {
      // The camera shows the held ring (early media). Talking answers it, as the app's answer button
      // does; recv makes it THE call (the same bookkeeping as an announcement during a ring).
      log.info(`microphone on ${this.camName(i)}: answering the doorbell call it is showing`);
      this.ringPanel = null; // recv answers it now ("RING answered" follows)
      // The switch that answered it stays on for the call the ring becomes.
      const call = this.newCall(i, c?.out ?? "", { mic: true, answeredRing: true });
      if (c) void call.outcome.then(c.settle); // a viewer still waiting for the ring's picture gets the call
      this.call = call;
      this.tell(HelperCommand.MICROPHONE);
      return undefined;
    }
    if (verdict.do === "open_muted") {
      // two_way_audio_open_at_start with the switch off. The call was answered with its audio open,
      // so the 'M' has nothing to open (it would, if this call had come up listen-only after all);
      // the 'Q' right behind it holds the microphone back (recv reads them in order). The switch then
      // only sends 'M' and 'Q' on an open audio: no renegotiation, no pause in the picture.
      log.info(`microphone on ${this.camName(i)}: let in on the call's open audio, held back (its switch is off)`);
      this.tell(HelperCommand.MICROPHONE);
      this.tell(HelperCommand.MICROPHONE_OFF);
      return undefined;
    }
    log.info(
      `microphone on ${this.camName(i)}: ` +
        (this.micOpenAtStart ? "through to the panel, on the call's open audio" : "opening the call's audio"),
    );
    this.tell(HelperCommand.MICROPHONE);
    return undefined;
  }

  /** The microphone switch of camera i (mqtt.ts publishes one per camera). It is the app's microphone
   *  button, so it belongs to the camera call: every call starts with it off, it can be switched on
   *  only while camera i's call is up or coming up (or its ring is on view), and it is off again when
   *  that call is over, or when a viewer comes anew to a call that outlived the one before (micGone).
   *  Returns the state it is in afterwards.
   *  On: recv is told to take the viewer's microphone ('M': it lets it through on the call's open
   *  audio, opens that audio first on a call answered listen-only, or answers the ring on view); on a
   *  call still coming up, the waiting talk.sh gets in on its next ask. Off: recv is told to discard it
   *  ('Q'); the call's audio stays open, as after the app's mute button. */
  setMicrophone(i: number, on: boolean): boolean {
    if (!this.cams[i]) return false;
    if (this.microphoneOn(i) === on) return on;
    const c = this.call;
    if (!on) {
      c!.mic = false; // it was on, so the call on record is camera i's
      log.info(`microphone switch of ${this.camName(i)}: off`);
      this.tell(HelperCommand.MICROPHONE_OFF);
      return false;
    }
    if (!this.twoWayAudio || this.holder !== i || c?.cam !== i) {
      log.info(
        `microphone switch of ${this.camName(i)}: stays off, this camera has no call on view ` +
          `(the switch is for the call being watched, like the app's microphone button)`,
      );
      return false;
    }
    c.mic = true;
    log.info(`microphone switch of ${this.camName(i)}: on, until this call ends`);
    const why = this.startMic(i); // sends 'M' when the call is up (or answers the ring on view)
    if (why) log.debug(`microphone on ${this.camName(i)}: nothing to open now (${why})`);
    return true;
  }

  /** Is camera i's microphone switch on? Only ever during its call. */
  microphoneOn(i: number): boolean {
    return !!this.call?.mic && this.call.cam === i;
  }

  // The microphone switch that was on for `call` is off again, and whoever shows it is told: the call
  // is over, given up or about to be replaced, or (`stillUp`) a new viewer came to it while it is
  // still up, and recv has to hold the microphone back on it from here. The one way a switch changes
  // without a command.
  private micGone(call: Call | null, stillUp = false) {
    if (!call?.mic) return;
    call.mic = false;
    log.info(
      `microphone switch of ${this.camName(call.cam)}: off again, ` +
        (stillUp ? "a viewer came to its call anew" : "its call is over"),
    );
    if (stillUp) this.tell(HelperCommand.MICROPHONE_OFF);
    this.onMicrophoneOff?.(this.views[call.cam]);
  }

  /** Whether two-way audio is running (it is switched off when its FIFO could not be made). */
  get talkBack(): boolean {
    return this.twoWayAudio;
  }

  /** Hold the slot for an announcement on camera cam (TalkHold). One at a time: announce.ts asks for
   *  the next one only once the one before's writer is gone, and its time on the call is over, or no
   *  call took its clip, or no word of its end came within a minute (its line). A hold still on then,
   *  that one's, ends here: the slot is this one's, and recv's next 'T' replaces that one's. */
  private holdTalk(cam: number): TalkHold {
    this.clearTalk();
    let end!: () => void;
    const over = new Promise<void>((resolve) => (end = resolve));
    const timer = setTimeout(() => {
      if (this.talking !== hold) return;
      log.warn(`announcement on ${this.camName(cam)}: no end reported by recv; releasing the slot`);
      this.clearTalk();
    }, this.talkMaxSeconds * 1000 + this.talkWarmupMs + TALK_HOLD_MARGIN_MS);
    const hold: TalkHold = { cam, seq: 0, timer, over, end };
    this.talking = hold;
    return hold;
  }

  /** The announcement's hold on the slot ends, and whoever writes its clip is told. */
  private clearTalk() {
    const hold = this.talking;
    if (!hold) return;
    clearTimeout(hold.timer);
    this.talking = null;
    hold.end();
  }

  /** The places with at least one camera stream. */
  placesServed(): string[] {
    return [...new Set(this.cams.map((c) => c.placeId))];
  }

  /** End the live camera call if it belongs to this place (the "hang up" button): the same in-dialog
   *  BYE as a viewer leaving, just now rather than after the idle window. Resolves true once
   *  the call is down, false when no call of this place was up. Note a dashboard card still showing
   *  the camera reconnects on its own and places a new call. */
  async hangup(placeId: string): Promise<boolean> {
    const i = this.holder;
    if (i === null || this.cams[i]?.placeId !== placeId) return false;
    log.info(`hanging up the camera call ${this.camName(i)}`);
    await this.serialize(() => this.cancel(i, false, "the call was hung up"));
    return true;
  }

  // Run call-control ops ONE AT A TIME, in arrival order, so a camera's own /call and the end of its
  // call before (which a go2rtc producer restart brings close together) can't interleave their place
  // and cancel out of order. This is just ordering; the one-at-a-time arbitration is in the /call
  // handler.
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn); // run after the previous op, whatever its outcome
    this.opChain = run.catch(() => {}); // keep the chain alive if this op throws
    return run;
  }

  /** A viewer asks for camera idx at `out`, go2rtc's address for their stream (stream.sh's /call).
   *  Resolves when it is known what became of that: the camera's call is up, or why there is none.
   *
   *  ONE VIDEO CALL AT A TIME, with an ACTIVE SWITCH. If another camera holds the slot, its call is
   *  ended first (cancel() waits for recv's "CALL over"), then SWITCH_SETTLE_MS like the app, then
   *  this camera is asked for on the same shared account. The camera that was just displaced is
   *  refused for a moment, so that two viewers at once cannot ping-pong the slot (only relevant if
   *  both cards are visible at once; with cameras on separate views this never triggers). The slot
   *  is claimed synchronously, so that concurrent requests line up correctly. */
  async view(idx: number, out: string): Promise<ViewResult> {
    if (!this.cams[idx]) return { ok: false, why: "no such camera" };
    // No call is to be had for it: said before another camera's call is ended for it.
    if (this.uncallable(idx)) {
      log.info(`camera ${this.camName(idx)}: not asked for, its place only receives calls`);
      return { ok: false, why: RECEIVES_ONLY };
    }
    const now = Date.now();
    // An announcement is playing on another camera's call: don't switch it away mid-clip.
    if (this.talking && this.talking.cam !== idx) {
      log.info(`camera ${this.camName(idx)}: refused while an announcement plays on ${this.camName(this.talking.cam)}`);
      return { ok: false, why: "an announcement is playing on another camera" };
    }
    const prev = this.holder;
    let placed: Promise<{ outcome: Promise<ViewResult> }>;
    if (prev !== null && prev !== idx) {
      if (now - (this.displacedAt.get(idx) ?? 0) < this.t.switchDebounceMs)
        return { ok: false, why: "another camera was opened in its place a moment ago" }; // avoid ping-pong
      this.displacedAt.set(prev, now);
      this.holder = idx;
      log.info(`switching video: ${this.camName(prev)} -> ${this.camName(idx)}`);
      placed = this.serialize(async () => {
        await this.cancel(prev, false, "another camera was opened"); // awaited to the call's end
        await new Promise((r) => setTimeout(r, this.t.switchSettleMs)); // the app's post-BYE gap
        log.info(`switch: previous call down, asking for the next after ${Date.now() - now}ms`);
        return this.placeCall(idx, out); // on the SAME account, after the panel has released
      });
    } else {
      this.holder = idx;
      placed = this.serialize(() => this.placeCall(idx, out));
    }
    try {
      // Outside the queue from here: the call's outcome can take its time (readAnswer).
      return await (await placed).outcome;
    } catch (e) {
      log.error(`video call ${this.camName(idx)} failed: ${(e as Error).message}`);
      return { ok: false, why: "the add-on could not ask for the camera (its log says why)" };
    }
  }

  /** A viewer of camera idx has a microphone (talk.sh's /talk, asked every second until it is let
   *  in). Returns why not now, or undefined once recv was told. */
  talk(idx: number): string | undefined {
    return this.startMic(idx);
  }

  // Ask for camera idx's call. `out` = go2rtc's address for the stream of the viewer who asked ("" =
  // nobody did: an announcement's call). The one-at-a-time arbitration is done by the caller (view()
  // switches away from another holder), so here we just place idx -- ending any stale call of its
  // OWN first so we don't stack a duplicate on the same account B. Serialized via serialize(); never
  // call directly. Resolves once the call is asked for, with what becomes of it still to come
  // (`outcome`): the queue is not held for that.
  private async placeCall(idx: number, out = ""): Promise<{ outcome: Promise<ViewResult> }> {
    const none = (why: string) => ({ outcome: Promise.resolve<ViewResult>({ ok: false, why }) });
    // The slot was claimed when this was queued. It can have gone since: to another camera (which is
    // then served next), or with a call of this camera's that ended meanwhile.
    if (this.holder === null) this.holder = idx;
    else if (this.holder !== idx) return none("another camera was opened");
    const current = this.call;
    // REUSE what is up: the viewer of THIS camera came back (or go2rtc restarted its stream) while
    // recv still has the call -- within recv's idle window -- or still shows the ring. Nothing to
    // BYE, nothing to ask for: recv is told the viewer's address ('V') and that the viewer came
    // ('K'), so it publishes there again and nudges one keyframe: the picture starts at once instead
    // of at the panel's next periodic one. This is the instant flip-back. Without a viewer (an
    // announcement riding the call) there is nothing to do: the call is up, and a viewer already
    // watching it must not be made to wait for a keyframe.
    if (current?.cam === idx && (current.ringView || this.inHand(current))) {
      log.info(
        current.ringView
          ? `camera ${this.camName(idx)}: already showing its ring`
          : `reusing the ${current.state} video call to ${this.camName(idx)}${out ? " (keyframe nudge)" : ""}`,
      );
      if (out) {
        // A camera that opens starts with its microphone off, also on a call still up from the
        // viewer before: a switch that one left on is off again.
        this.micGone(current, true);
        current.out = out;
        this.tell(viewerCommand(out));
        this.tell(HelperCommand.VIEWER_CAME);
      }
      return current;
    }
    // A request of this camera's that is still out is replaced by this one (usually the same viewer
    // asking again). When it is for the same stream, whoever waits for the old one waits on.
    const same = current?.cam === idx && current.out === out ? current : null;
    if (current) await this.cancel(current.cam, true, same ? null : "the camera was asked for again");
    const heir = (call: Call) => {
      if (same) void call.outcome.then(same.settle);
      return call;
    };
    // Not to be had after all: whoever waited on the old request is told too.
    const off = (why: string) => {
      same?.settle({ ok: false, why });
      return none(why);
    };
    if (this.holder !== idx) return off("another camera was opened"); // while the old request was taken back
    // The camera's place only receives calls (the cloud lists it so, Place.receivesOnly): no call is
    // asked for, as the app asks such a place for none. This is the one place a call is asked for
    // from, so it is where that is held; view() and startTalk() say it sooner (uncallable). A ring
    // of its own, taken just below, is the picture such a place has.
    if (this.receivesOnly(idx) && !this.ringFrom(idx)) {
      log.info(`camera ${this.camName(idx)}: not asked for, its place only receives calls`);
      this.holder = null;
      return off(RECEIVES_ONLY);
    }
    // Where the shared recv publishes the call it is about to answer. Before the request goes out: recv
    // reads its commands ahead of what the network brings, so the panel's call finds the address there.
    if (!this.tell(viewerCommand(out))) {
      // No recv, no camera: the panel's call would find nobody registered. It is started again by
      // itself (spawnRecv), and a viewer who is still there asks again.
      log.warn(`camera ${this.camName(idx)}: not asked for, the camera receiver is not running`);
      this.holder = null;
      return off("the camera receiver is restarting");
    }
    // This panel is ringing: it would ignore a camera request, but the ring itself has the picture.
    if (this.ringFrom(idx)) {
      log.info(`camera ${this.camName(idx)}: ringing -> showing the ring (the phones keep ringing)`);
      const call = heir(this.newCall(idx, out, { ringView: true }));
      this.call = call;
      this.tell(HelperCommand.RING_PICTURE); // -> "RING shown", or there is no picture to be had
      return call;
    }
    const call = heir(this.newCall(idx, out));
    this.call = call;
    let asked: { answer: Promise<PlaceAnswer> };
    try {
      await this.takenBack; // a request taken back just now: the place's word on it first (takeBack)
      asked = await this.callme.callDevice(this.optsFor(idx), this.cams[idx].placeId);
    } catch (e) {
      // It did not reach the place, so nothing is out there and nothing is taken back.
      log.warn(`camera ${this.camName(idx)}: not asked for (${(e as Error).message})`);
      this.drop(call, "the request did not reach the camera's place (the add-on's log says why)");
      return call;
    }
    log.info(`asked for the video call to ${this.camName(idx)}`);
    this.readAnswer(call, asked.answer);
    return call;
  }

  /** Stop recv. Resolves once it has exited (it sends the in-dialog BYE for a live call on SIGTERM)
   *  or after stopWaitMs -- the caller must not exit the process before then, or the BYE never
   *  leaves and the panel keeps the camera call busy until its session timer. (go2rtc and the
   *  endpoint are the pipeline's to stop, before this.) */
  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.call?.wait);
    this.call?.settle({ ok: false, why: "the add-on is stopping" }); // a /call still held open
    this.clearTalk();
    const recv = this.recv;
    recv?.removeAllListeners("exit");
    recv?.kill("SIGTERM");
    const clean = await waitForExit(recv, this.t.stopWaitMs);
    if (!clean) log.warn(`recv did not exit within ${this.t.stopWaitMs}ms; the panel may hold the call`);
  }
}
