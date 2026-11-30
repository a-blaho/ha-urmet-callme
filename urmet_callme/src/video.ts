// Ipercom video service (optional; enabled by the `video` add-on option). ONE shared camera account,
// ONE `recv` (embedded liblinphone), ONE video call at a time:
//   - one shared dedicated SIP account B and one `recv` for ALL cameras
//   - recv registers B, auto-answers the current camera's INVITE, and relays the received H.264 and
//     sound to go2rtc as two independent RTP streams, as the official app plays them (nothing is
//     transcoded; video-recv/campub.h). Where to: the address in a control file, written per call
//   - go2rtc serves one on-demand stream per camera: for a viewer it runs stream.sh, which asks
//     GET /call?cam=<i>&out=<go2rtc's address for that stream>
//   - /call places the call (shared account A -> camera i, routed to account B via the split-account
//     trick), actively switching if another camera holds the single slot; /hangup?cam=<i> ends it
//     (in-dialog SIP BYE from recv)
//   - announcements (issue #24): startTalk(i) gets camera i's call up (switching if another camera
//     holds the slot), then a 'T' on recv's stdin opens its audio with a re-INVITE like the app's
//     Ipercom "open audio" and recv plays the clip from TALK_FIFO; the slot is held until recv pings
//     /talkdone
//   - a panel that is ringing ignores camera calls (tested), so recv also registers the places'
//     doorbell accounts and holds a ring ("RECV RING held <panel>"); an announcement to that panel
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
import { ChildProcess, spawn } from "node:child_process";
import type { TalkTarget } from "./announce.js";
import { micVerdict } from "./micSwitch.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { CallMe } from "./callme.js";
import { listenControl, makeFifos, publishAddress, type ControlHandler } from "./cameraPipeline.js";
import { Go2rtcPorts, Go2rtcProcess, go2rtcConfig, micFifo } from "./go2rtc.js";
import { AvailableDevice } from "./ipercom.js";
import { isDebug, logger } from "./logger.js";
import { HelperCommand, parseRecvRing } from "./helperProtocol.js";
import { isAlive, waitForExit } from "./proc.js";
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
// recv reads from here where the camera it is about to answer for goes: go2rtc's address for that
// camera's stream, as the viewer's /call brought it (empty = no viewer, e.g. a call placed for an
// announcement). Written BEFORE each call is placed, and again when a viewer comes back to a call
// still up. See recv.c camera_target().
const TARGET_FILE = "/tmp/recv_target";
// After an active switch displaces a camera, ignore that camera's own /call for this long, so two
// simultaneously-visible cards can't ping-pong the single slot back and forth.
const SWITCH_DEBOUNCE_MS = 4000;
// Gap between the END of the previous call (recv's /ended ping: our BYE was answered) and the re-call
// on an active switch. The app sends its next call_device_req ~0.6s after the BYE's 200 OK.
const SWITCH_SETTLE_MS = 600;
// How long cancel() waits for recv to confirm the call is over before giving up and moving on. A BYE
// round-trip through the relay is a few hundred ms; anything longer means recv had no call.
const END_WAIT_MS = 2500;
// How long to wait for the panel's INVITE after a call_device_req before treating it as withheld.
const BUSY_WAIT_MS = 8000;
// At shutdown: how long to let recv finish its in-dialog BYE (recv.c pumps it for ~1 s on SIGTERM).
const STOP_WAIT_MS = 2500;
// The one announcement FIFO: recv serves one call at a time, so one clip at a time (announce.ts).
export const TALK_FIFO = "/tmp/urmet_ipercom_talk.pcm";
// The one microphone FIFO (two-way audio): talk.sh writes the viewer's microphone into it and recv
// plays it on the call. One for all cameras, like TALK_FIFO: /talk only lets the camera that holds the
// call in, and recv reads it only on a call whose audio that request opened.
export const MIC_FIFO = micFifo("ipercom");
// Backstop for the announcement's hold on the slot if recv's /talkdone ping never comes: recv's own
// limits (20 s for the call + 25 s for the clip to start) plus the longest clip, with room to spare.
const TALK_HOLD_MARGIN_MS = 60000;

/** A persisted SIP account B (shared across cameras - one video call at a time). */
interface StoredAccount {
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

/** THE one call, as far as the control plane knows it:
 *    requested  call_device_req sent, recv has not reported media (the panel may still withhold the INVITE)
 *    live       recv reported media running (/connected): a dialog exists to BYE or to reuse
 *    ended      recv reported the dialog over (/ended) but cancel() has not run yet (the follow-up
 *               /hangup of a normal idle teardown lands here; it must not send a needless gateway cancel) */
interface Call {
  cam: number;
  state: "requested" | "live" | "ended";
  placedAt: number; // epoch ms the call_device_req went out (timing in the logs)
  retried: boolean; // the no-INVITE watchdog already re-requested this call once
  out: string; // go2rtc's address for the stream of the viewer it serves ("" = none: an announcement's call)
  ringView?: boolean; // not a call of ours: the held doorbell ring, shown with early media. No dialog
  // to BYE and no gateway request to cancel; it ends with the ring ("RECV RING gone").
  mic?: boolean; // two-way audio: this camera's microphone switch is on. It is the call's, like the
  // app's microphone button: a call starts without it and takes it along when it goes, and a viewer
  // who finds the call still up starts without it too (micGone).
  busyTimer?: ReturnType<typeof setTimeout>; // the no-INVITE watchdog
}

export class VideoService {
  private go2rtc?: Go2rtcProcess;
  private cams: Cam[] = [];
  private sharedBUser = ""; // the one shared camera account (cfwunique_)
  private sharedBUri = ""; // sip:<sharedBUser>@realm - every call's uri_to_call / response_uri
  private recv?: ChildProcess; // the single media receiver, registered as the shared account
  // The single video slot: which camera may stream now (claimed synchronously in /call so concurrent
  // requests serialize), and the state of the one call placed for it. `holder` can be set while
  // `call` is null (the call is about to be placed) and `call` can outlive `holder` (a camera that
  // never streamed was freed but its gateway request may still need cancelling).
  private holder: number | null = null;
  private call: Call | null = null;
  private displacedAt = new Map<number, number>(); // camera -> epoch ms it was last switched away (debounce)
  // An announcement holds the slot for this camera until recv reports it over (/talkdone?seq=<seq>,
  // seq = the count of 'T's this recv was sent), so a viewer of another camera can't switch the call
  // away mid-clip. `timer` is the backstop.
  private talking: { cam: number; seq: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private talkSeq = 0;
  private ringPanel: string | null = null; // the panel whose doorbell ring recv holds (its SIP user)
  /** Two-way audio: camera i's microphone switch went off without a command, with its call (micGone).
   *  Whoever shows the switch sets this. */
  onMicrophoneOff?: (i: number) => void;
  private endWaiters: Array<() => void> = []; // cancel()s waiting for recv's /ended ping
  private opChain: Promise<unknown> = Promise.resolve(); // serializes call/cancel (see serialize)
  private stopping = false;
  private server?: Server; // the /call + /hangup control endpoint (closed in stop())
  private callPort = 0; // ephemeral control port

  constructor(
    private callme: CallMe,
    private placeIds: string[], // the IPERCOM places whose cameras to serve (never a 2Voice place)
    private email: string, // the cache key for the persisted account (see StoredAccount.email)
    private ports: Go2rtcPorts,
    private talkMaxSeconds = 30, // announce_max_seconds: sizes the announcement's hold backstop
    private talkWarmupMs = 0, // announce_ipercom_delay: silence before the clip (the speaker comes on late)
    private twoWayAudio = false, // two_way_audio: a backchannel per stream for the viewer's microphone
    private micOpenAtStart = false, // two_way_audio_open_at_start: answer with the audio open, the switch only mutes
  ) {}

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
    const store = this.loadAccounts();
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
      this.saveAccounts(store);
    }
    const a = account!; // defined: reused cache hit, or freshly created just above
    this.sharedBUser = a.username;
    this.sharedBUri = `sip:${a.username}@${realm}`;
    log.info(`shared camera account B: ${reuse ? "reused" : "created"}`);

    for (const f of found) this.cams.push({ placeId: f.placeId, dev: f.dev });
    log.info(`cameras: ${this.cams.map((c, i) => `[${i}] ${c.dev.name} (place ${c.placeId})`).join(", ")}`);
    // Bind the control endpoint FIRST so its (ephemeral) port is known before recv/go2rtc use it.
    await this.serveCallEndpoint();
    // The microphone FIFO is made ONCE, not per recv spawn: a talk.sh waiting in open() on it must
    // find the same FIFO when a respawned recv opens it (recv discards what queued up meanwhile).
    if (this.twoWayAudio) {
      try {
        makeFifos(MIC_FIFO);
      } catch (e) {
        log.warn(`microphone FIFO not created (${(e as Error).message}); two-way audio is off`);
        this.twoWayAudio = false;
      }
    }
    this.spawnRecv(a.password);

    // go2rtc: one on-demand stream per camera, hardened config (see go2rtc.ts), auto-respawned.
    const mics = this.twoWayAudio ? this.cams.map(() => MIC_FIFO) : [];
    this.go2rtc = new Go2rtcProcess(() =>
      go2rtcConfig(this.cams.length, this.callPort, this.ports, isDebug(), mics),
    );
    this.go2rtc.start();
    log.info(
      `video ready: go2rtc api :${this.ports.api}, rtsp :${this.ports.rtsp}, webrtc :${this.ports.webrtc}; control :${this.callPort}; ${this.cams.length} camera(s)` +
        (this.twoWayAudio ? "; two-way audio on (a viewer with a microphone can talk)" : ""),
    );
    return true;
  }

  private loadAccounts(): Record<string, StoredAccount> {
    try {
      return JSON.parse(readFileSync(ACCOUNTS_FILE, "utf8"));
    } catch {
      return {}; // first run (no file) or dev mode without a writable /data
    }
  }

  private saveAccounts(store: Record<string, StoredAccount>) {
    try {
      writeFileSync(ACCOUNTS_FILE, JSON.stringify(store, null, 2));
    } catch (e) {
      log.warn(`could not persist video accounts (${(e as Error).message}); will re-create next start`);
    }
  }

  // The SINGLE media receiver, registered as the shared account. It answers whatever camera call the
  // control plane places and relays it to the go2rtc address in TARGET_FILE (set by placeCall before
  // each call). recv's /hangup, /connected and /ended pings carry no cam index -> the handler
  // resolves them to the current holder.
  private spawnRecv(pass: string) {
    if (this.stopping) return; // don't resurrect while shutting down
    try {
      makeFifos(TALK_FIFO);
    } catch (e) {
      log.warn(`announcement FIFO not created: ${(e as Error).message}`);
    }
    this.talkSeq = 0; // a fresh recv counts its 'T's from zero
    this.onRecvRing(null); // a fresh recv holds no ring
    this.clearTalk();
    this.writeTarget(""); // nothing to publish before the first placeCall
    const dataDir = `/tmp/lp_shared/`; // trailing slash: liblinphone appends the db filename
    mkdirSync(dataDir, { recursive: true });
    this.recv = spawn("recv", [this.sharedBUser, pass], {
      env: {
        ...process.env,
        SIP_REALM: this.callme.realm,
        RECV_TARGET_FILE: TARGET_FILE, // where the camera being viewed is published (go2rtc's address)
        RECV_DATA_DIR: dataDir,
        // Stable instance id: this single recv registers account B across respawns/camera switches;
        // without it each restart would leave a stale binding on B (see util.stableUuid).
        RECV_UUID: stableUuid(`urmet-recv:${this.sharedBUser}`),
        // No cam index: there's one call at a time; the handler maps these to the current holder.
        RECV_HANGUP_URL: `http://127.0.0.1:${this.callPort}/hangup`,
        RECV_CONNECTED_URL: `http://127.0.0.1:${this.callPort}/connected`,
        RECV_ENDED_URL: `http://127.0.0.1:${this.callPort}/ended`, // dialog over -> a switch may re-call
        RECV_IDLE_SECONDS: String(RECV_IDLE_SECONDS),
        RECV_AUDIO_IN: TALK_FIFO, // announcements: the clip recv plays into the call
        ...(this.twoWayAudio ? { RECV_MIC_IN: MIC_FIFO } : {}), // two-way audio: the viewer's microphone
        // two_way_audio_open_at_start: the camera call is answered with its audio open (recv.c has the why)
        ...(this.twoWayAudio && this.micOpenAtStart ? { RECV_AUDIO_OPEN: "1" } : {}),
        RECV_TALK_WARMUP_MS: String(this.talkWarmupMs),
        RECV_RING_ACCOUNTS: this.ringAccounts(),
        RECV_TALK_DONE_URL: `http://127.0.0.1:${this.callPort}/talkdone`,
        // log_level debug -> recv's own trace (SIP trace + per-5s audio RTP counters).
        ...(isDebug() ? { RECV_DEBUG: "1" } : {}),
      },
      stdio: ["pipe", "pipe", "inherit"], // stdin: announcement commands; stdout: logs + RECV RING lines
    });
    let out = "";
    this.recv.stdout?.setEncoding("utf8");
    this.recv.stdout?.on("data", (d: string) => {
      out += d;
      let nl: number;
      while ((nl = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, nl);
        out = out.slice(nl + 1);
        const ring = parseRecvRing(line);
        if (ring) this.onRecvRing(ring.held ? ring.panel : null);
        else process.stdout.write(line + "\n");
      }
    });
    this.recv.stdin?.on("error", () => {}); // EPIPE when recv dies; its exit handler respawns it
    this.recv.on("exit", (code) => {
      if (this.stopping) return;
      this.micGone(this.call); // whatever call it held went with it
      log.warn(`recv exited (code ${code}); respawning in 3s`);
      setTimeout(() => this.spawnRecv(pass), 3000);
    });
  }

  /** Does the ring recv holds come from camera i's panel? */
  private ringFrom(i: number): boolean {
    return !!this.ringPanel && canonTopo(this.ringPanel) === canonTopo(this.cams[i].dev.topologicalCode);
  }

  private onRecvRing(panel: string | null) {
    this.ringPanel = panel;
    const call = this.call;
    if (panel === null) {
      if (!call?.ringView) return;
      // The picture ended with the ring. A viewer still there reconnects to a normal camera call.
      log.info(`camera ${this.camName(call.cam)}: the ring is over, and its picture with it`);
      this.micGone(call);
      this.call = null;
      if (this.holder === call.cam) this.holder = null;
      return;
    }
    // The doorbell event can reach a camera request ahead of this line: such a request went to a panel
    // that ignores it. Show the ring instead (placeCall cancels the request first).
    if (call?.state === "requested" && !call.ringView && this.ringFrom(call.cam) && this.holder === call.cam)
      this.serialize(() => this.placeCall(call.cam, call.out)).catch((e) =>
        log.error(`video call ${this.camName(call.cam)} failed: ${(e as Error).message}`),
      );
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

  // Tell recv where the camera it is about to answer for goes: `out`, go2rtc's address for the stream a
  // viewer is waiting on ("" = nobody is: recv then publishes nothing). recv reads this when the
  // call's media comes up, and again on SIGUSR2.
  private writeTarget(out: string) {
    try {
      writeFileSync(TARGET_FILE, `${out}\n`);
    } catch (e) {
      log.warn(`could not write recv target (${(e as Error).message})`);
    }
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

  // Arm the "no INVITE arrived" watchdog for the call just requested. If recv never reports media (no
  // /connected) within the window, the panel silently withheld the INVITE -- which is how a busy
  // camera (or a monitor not set to "remote") manifests; there's no error message from the panel. A
  // healthy panel answers in ~1-2 s (measured), so BUSY_WAIT_MS is generous. The FIRST expiry retries
  // once: the slot is still ours and the viewer (go2rtc's exec) is still waiting for its stream, so a
  // fresh call_device_req (after a gateway cancel of the ringing one) turns a transient "busy" -- e.g.
  // the Urmet app briefly held the camera -- into a ~10 s recovery instead of the viewer sitting
  // black until go2rtc's 60 s producer timeout. The second expiry gives up and frees the slot so the
  // other camera can be viewed.
  private armBusyTimer(call: Call) {
    this.clearBusyTimer(call);
    call.busyTimer = setTimeout(() => {
      call.busyTimer = undefined;
      if (this.call !== call || call.state !== "requested") return; // landed or superseded meanwhile
      const i = call.cam;
      const retry = !call.retried && this.holder === i;
      log.warn(
        `camera ${this.camName(i)}: no video after ${BUSY_WAIT_MS / 1000}s - the panel didn't send the ` +
          `call. Likely BUSY (the Urmet app or another viewer has THIS camera) or the indoor monitor ` +
          `isn't set to "remote".${retry ? " Retrying once." : ""}`,
      );
      if (retry) {
        call.retried = true;
        // placeCall() cancels the ringing attempt at the gateway (never connected) and re-calls.
        this.serialize(() => this.placeCall(i, call.out)).catch((e) =>
          log.error(`video retry ${this.camName(i)} failed: ${(e as Error).message}`),
        );
        return;
      }
      // This camera claimed the single slot but never streamed (dead/busy) - free it so another camera
      // can be viewed instead of being blocked behind a camera that isn't working. The requested call
      // stays on record so the next placeCall cancels it at the gateway first.
      this.micGone(call);
      if (this.holder === i) this.holder = null;
    }, BUSY_WAIT_MS);
  }

  private clearBusyTimer(call: Call | null) {
    if (call?.busyTimer) {
      clearTimeout(call.busyTimer);
      call.busyTimer = undefined;
    }
  }

  // End the current call for camera i with a clean IN-DIALOG SIP BYE from the shared account (our
  // recv) to the door station. There is only ONE call at a time, so this is a no-op unless i is the
  // camera on record. On the SAME shared account the panel frees the channel instantly, so the next
  // camera's call connects fast (the whole point of the single-account model).
  // `keepSlot`: placeCall() re-calling the SAME camera must keep owning the slot across its own
  // teardown, or a concurrent /call for another camera sees a free slot and skips the switch path
  // (no BYE for this one -> two calls stacked on account B).
  private async cancel(i: number, keepSlot = false) {
    const call = this.call;
    if (!this.cams[i] || !call || call.cam !== i) return; // stale hangup for a camera that isn't current
    this.clearBusyTimer(call);
    this.micGone(call); // also when placeCall re-calls the same camera: a new call starts without it
    if (call.ringView) {
      // The ring keeps ringing: only our interest in its picture ends.
      this.call = null;
      if (this.holder === i && !keepSlot) this.holder = null;
      return;
    }
    // Poke the shared recv: if it holds a call it sends the in-dialog BYE (the teardown); if not,
    // SIGUSR1 is a no-op. Send it EVERY time the process is alive. (Do NOT gate on
    // ChildProcess.killed: Node sets that after ANY successful kill(), so it went true on the first
    // SIGUSR1 ever sent and every later switch silently skipped the BYE -- the panel then kept the
    // old call, liblinphone PAUSED it when the next INVITE arrived, and that zombie on-hold call
    // blocked every following camera request for minutes. This was the "inconsistent switching".)
    // Wait for recv's /ended ping when it really holds a dialog: the next call_device_req must go out
    // AFTER the BYE is answered (the app's sequence), not race it.
    const ended = call.state === "live" ? this.waitForEnd() : null;
    if (isAlive(this.recv)) {
      try {
        this.recv!.kill("SIGUSR1"); // -> recv.c on_sigusr1 -> linphone_call_terminate (in-dialog BYE)
      } catch (e) {
        log.warn(`recv BYE failed: ${(e as Error).message}`);
      }
    }
    if (ended) {
      const t0 = Date.now();
      const ok = await ended;
      log.info(
        `ended video call to ${this.camName(i)} (recv BYE ${ok ? `answered in ${Date.now() - t0}ms` : `not confirmed within ${END_WAIT_MS}ms`})`,
      );
    } else if (call.state === "ended") {
      log.info(`ended video call to ${this.camName(i)} (recv had no dialog)`);
    } else {
      // Never connected: the panel may still be ringing the door station with no INVITE to our recv
      // (nothing to BYE) -> abort it at the gateway.
      try {
        await this.callme.cancelCall(this.optsFor(i), this.cams[i].placeId);
        log.info(`cancelled ringing video call to ${this.camName(i)}`);
      } catch (e) {
        log.warn(`cancel_call ${this.camName(i)} failed: ${(e as Error).message}`);
      }
    }
    if (this.call === call) this.call = null;
    if (this.holder === i && !keepSlot) this.holder = null; // free the single video slot
    if (this.talking?.cam === i && !keepSlot) this.clearTalk(); // the call carrying the clip is gone
  }

  // Resolve true when recv pings /ended, false after END_WAIT_MS.
  private waitForEnd(): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.endWaiters = this.endWaiters.filter((w) => w !== done);
        resolve(false);
      }, END_WAIT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.endWaiters.push(done);
    });
  }

  /** The cameras, for the announcement entities (one per entrance panel). */
  cameras(): { index: number; placeId: string; name: string; topologicalCode: string }[] {
    return this.cams.map((c, index) => ({
      index,
      placeId: c.placeId,
      name: c.dev.name,
      topologicalCode: c.dev.topologicalCode,
    }));
  }

  /** Camera i as an announcement target (announce.ts). */
  talkTarget(i: number): TalkTarget {
    return { name: this.camName(i), fifo: TALK_FIFO, start: () => this.startTalk(i) };
  }

  /** Get camera i's call up for an announcement and tell recv to open its audio for the clip.
   *  Resolves once the call is placed (or already up) -- after any other camera's call is down, so
   *  the clip cannot land on it. False when recv is not running. */
  async startTalk(i: number): Promise<boolean> {
    if (!this.cams[i] || !isAlive(this.recv) || !this.recv?.stdin?.writable) return false;
    // Claim the slot now (like /call does), so a concurrent /call for another camera is refused.
    const prev = this.holder;
    this.holder = i;
    this.holdTalk(i, 0);
    await this.serialize(async () => {
      if (prev !== null && prev !== i) {
        log.info(`announcement: switching video ${this.camName(prev)} -> ${this.camName(i)}`);
        this.displacedAt.set(prev, Date.now());
        await this.cancel(prev);
        await new Promise((r) => setTimeout(r, SWITCH_SETTLE_MS));
      }
      const c = this.call;
      if (this.ringFrom(i) && c?.state !== "live") return; // answered below
      if (c?.cam === i && (c.state === "requested" || c.state === "live")) {
        log.info(`announcement: riding the ${c.state} call to ${this.camName(i)}`);
        return;
      }
      await this.placeCall(i);
    });
    if (this.holder !== i) return false; // the call was refused or replaced meanwhile
    // This panel is ringing, so it would ignore a camera call: answer the ring and play on that. It
    // becomes THE call: a viewer of this camera gets it, and /connected and the hang-up treat it as one.
    if (this.ringFrom(i) && this.call?.state !== "live") {
      log.info(`announcement: ${this.camName(i)} is ringing -> answering the doorbell call`);
      const old = this.call;
      this.clearBusyTimer(old);
      this.micGone(old);
      if (old && !old.ringView && old.state === "requested")
        void this.callme.cancelCall(this.optsFor(old.cam), this.cams[old.cam].placeId).catch(() => {});
      this.ringPanel = null; // recv answers it now ("RECV RING gone" follows)
      // A viewer of THIS camera keeps getting it: one whose ring is on view (the stream belongs to recv,
      // not to the ring's media), or one still waiting for a camera call that this ring made pointless.
      // Nobody watching -> nothing is published.
      const out = old?.cam === i ? old.out : "";
      if (!old?.ringView) this.writeTarget(out);
      this.call = { cam: i, state: "requested", placedAt: Date.now(), retried: false, out };
      this.recv!.stdin!.write(HelperCommand.TALK_ON_RING + "\n");
      this.holdTalk(i, ++this.talkSeq);
      return true;
    }
    // recv takes the 'T' for the call that is up or the next one it answers.
    this.recv!.stdin!.write(HelperCommand.TALK + "\n");
    this.holdTalk(i, ++this.talkSeq);
    return true;
  }

  /** Two-way audio: camera i's viewer connected with a microphone (talk.sh asks before it starts
   *  writing MIC_FIFO). Tell recv to open the audio of the call being viewed, the app's "open audio"
   *  before you talk. Returns why not, or undefined once recv was told. Unlike startTalk this never
   *  places or switches a call: the microphone belongs to a view, and talk.sh asks again every couple
   *  of seconds until that view's call is up. */
  private startMic(i: number): string | undefined {
    if (!this.twoWayAudio) return "two-way audio is off";
    if (!isAlive(this.recv) || !this.recv?.stdin?.writable) return "the camera receiver is not running";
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
      this.ringPanel = null; // recv answers it now ("RECV RING gone" follows)
      // The switch that answered it stays on for the call the ring becomes.
      this.call = { cam: i, state: "requested", placedAt: Date.now(), retried: false, out: c?.out ?? "", mic: true };
      this.recv.stdin.write(HelperCommand.MICROPHONE + "\n");
      return undefined;
    }
    if (verdict.do === "open_muted") {
      // two_way_audio_open_at_start with the switch off. The call was answered with its audio open,
      // so the 'M' has nothing to open (it would, if this call had come up listen-only after all);
      // the 'Q' right behind it holds the microphone back (recv reads them in order). The switch then
      // only sends 'M' and 'Q' on an open audio: no renegotiation, no pause in the picture.
      log.info(`microphone on ${this.camName(i)}: let in on the call's open audio, held back (its switch is off)`);
      this.recv.stdin.write(HelperCommand.MICROPHONE + "\n" + HelperCommand.MICROPHONE_OFF + "\n");
      return undefined;
    }
    log.info(
      `microphone on ${this.camName(i)}: ` +
        (this.micOpenAtStart ? "through to the panel, on the call's open audio" : "opening the call's audio"),
    );
    this.recv.stdin.write(HelperCommand.MICROPHONE + "\n");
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
      if (isAlive(this.recv) && this.recv?.stdin?.writable)
        this.recv.stdin.write(HelperCommand.MICROPHONE_OFF + "\n");
      return false;
    }
    if (!this.twoWayAudio || this.holder !== i || c?.cam !== i || c.state === "ended") {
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
    if (stillUp && isAlive(this.recv) && this.recv?.stdin?.writable)
      this.recv.stdin.write(HelperCommand.MICROPHONE_OFF + "\n");
    this.onMicrophoneOff?.(call.cam);
  }

  /** Whether two-way audio is running (it is switched off when its FIFO could not be made). */
  get talkBack(): boolean {
    return this.twoWayAudio;
  }

  /** Hold the slot for camera i while its announcement plays (seq 0 = not sent to recv yet). */
  private holdTalk(cam: number, seq: number) {
    this.clearTalk();
    const timer = setTimeout(() => {
      if (this.talking?.timer !== timer) return;
      log.warn(`announcement on ${this.camName(cam)}: no end reported by recv; releasing the slot`);
      this.talking = null;
    }, this.talkMaxSeconds * 1000 + this.talkWarmupMs + TALK_HOLD_MARGIN_MS);
    this.talking = { cam, seq, timer };
  }

  private clearTalk() {
    if (this.talking) clearTimeout(this.talking.timer);
    this.talking = null;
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
    await this.serialize(() => this.cancel(i));
    return true;
  }

  // Run call-control ops ONE AT A TIME, in arrival order, so a camera's own /call and /hangup (which
  // go2rtc can fire close together on a producer restart) can't interleave their place and cancel out
  // of order. This is just ordering; the one-at-a-time arbitration is in the /call handler.
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn); // run after the previous op, whatever its outcome
    this.opChain = run.catch(() => {}); // keep the chain alive if this op throws
    return run;
  }

  // Place the call for camera idx. `out` = go2rtc's address for the stream of the viewer who asked
  // ("" = nobody did: an announcement's call). The one-at-a-time arbitration is done in the /call
  // handler (it switches away from another holder), so here we just place idx -- BYEing any stale call
  // of its OWN first so we don't stack a duplicate on the same account B. Serialized via serialize();
  // never call directly.
  private async placeCall(idx: number, out = "") {
    const current = this.call;
    // REUSE what is up: the viewer of THIS camera came back (or go2rtc restarted its stream) while
    // recv still holds the call -- within recv's idle window -- or still shows the ring. Nothing to
    // BYE, nothing to re-call: recv publishes to the viewer's address again and nudges one keyframe so
    // the picture starts at once instead of at the panel's next periodic one. This is the instant
    // flip-back. Without a viewer (an announcement riding the call) there is nothing to do: the call
    // is up, and a viewer already watching it must not be made to wait for a keyframe.
    const reattach = () => {
      if (!out || !current) return;
      // A camera that opens starts with its microphone off, also on a call still up from the viewer
      // before: a switch that one left on is off again.
      this.micGone(current, true);
      current.out = out;
      this.writeTarget(out);
      try {
        this.recv?.kill("SIGUSR2");
      } catch {
        /* recv gone; its respawn path recovers */
      }
    };
    if (current?.cam === idx && current.ringView) {
      log.info(`camera ${this.camName(idx)}: already showing its ring`);
      reattach();
      return;
    }
    if (current?.cam === idx && current.state === "live") {
      log.info(`reusing live video call to ${this.camName(idx)}${out ? " (keyframe nudge)" : ""}`);
      reattach();
      return;
    }
    // A stale prior call (requested and never answered, or ended but not yet cancelled) -> clean it up
    // first, keeping the slot. Usually this camera's own; another camera's when the busy watchdog
    // freed the slot while its gateway request was still pending, which must be cancelled there or
    // the panel can still connect it later into THIS camera's stream.
    const retried = current?.cam === idx ? current.retried : false;
    if (current) await this.cancel(current.cam, true);
    this.writeTarget(out); // where the shared recv publishes the call it is about to answer
    // This panel is ringing: it would ignore a camera request, but the ring itself has the picture.
    if (this.ringFrom(idx) && this.recv?.stdin?.writable) {
      log.info(`camera ${this.camName(idx)}: ringing -> showing the ring (the phones keep ringing)`);
      this.call = { cam: idx, state: "requested", placedAt: Date.now(), retried: false, out, ringView: true };
      this.recv.stdin.write(HelperCommand.RING_PICTURE + "\n");
      return;
    }
    const call: Call = { cam: idx, state: "requested", placedAt: Date.now(), retried, out };
    this.call = call;
    await this.callme.callDevice(this.optsFor(idx), this.cams[idx].placeId);
    log.info(`placed video call to ${this.camName(idx)}`);
    // Watchdog: if recv doesn't report media within a few seconds, the panel never sent the INVITE -
    // surface WHY the camera is black (busy / not in remote mode). Skip if it already landed.
    if (this.call === call && call.state === "requested") this.armBusyTimer(call);
  }

  // go2rtc's stream.sh calls /call?cam=<i>&out=<go2rtc's address for the stream> (on view); its talk.sh
  // calls /talk?cam=<i> (a viewer with a microphone). The shared recv also calls /hangup, /connected
  // and /ended with NO cam index -> those resolve to the current holder (there's only one live call).
  private async serveCallEndpoint(): Promise<void> {
    const handler: ControlHandler = async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const camParam = u.searchParams.get("cam");
      // No cam index (recv's pings) -> the current camera. With one, fall back to 0.
      const idx = camParam !== null ? parseInt(camParam, 10) || 0 : (this.holder ?? this.call?.cam ?? 0);
      if (!this.cams[idx]) return void res.writeHead(400).end("no such camera");

      if (u.pathname === "/talkdone") {
        // recv: the announcement is over (played, given up, or its call ended). Only the latest one
        // releases the slot; an older one's late ping must not.
        const seq = Number(u.searchParams.get("seq"));
        if (this.talking && this.talking.seq === seq) {
          log.info(`announcement on ${this.camName(this.talking.cam)} over; the camera slot is free again`);
          this.clearTalk();
        }
        return void res.writeHead(200).end("ok");
      }
      if (u.pathname === "/hangup") {
        await this.serialize(() => this.cancel(idx));
        return void res.writeHead(200).end("ok");
      }
      if (u.pathname === "/talk") {
        // talk.sh (go2rtc's backchannel): a viewer of this camera has a microphone. 503 = not now; it
        // asks again shortly, so a refusal is only worth a debug line.
        const why = this.startMic(idx);
        if (why) log.debug(`microphone on ${this.camName(idx)}: not now (${why})`);
        return void res.writeHead(why ? 503 : 200).end(why ?? "ok");
      }
      if (u.pathname === "/connected") {
        // recv reported media running -> the call really connected; cancel the busy watchdog.
        const call = this.call;
        if (call) {
          this.clearBusyTimer(call);
          call.state = "live";
          call.retried = false; // a fresh retry budget for the next attempt
          log.info(
            `camera ${this.camName(call.cam)}: video established (${Date.now() - call.placedAt}ms after the request)`,
          );
        } else log.info(`camera ${this.camName(idx)}: video established (no call on record)`);
        return void res.writeHead(200).end("ok");
      }
      if (u.pathname === "/ended") {
        // recv's dialog is over (our BYE answered, or the panel hung up). Release whoever waits in
        // cancel(); a call the PANEL ended on its own just moves to `ended` (the follow-up /hangup of
        // a normal idle teardown must not look like a never-connected call and send a needless
        // gateway cancel).
        const call = this.call;
        if (call?.state === "live") {
          call.state = "ended";
          this.micGone(call);
        }
        const waiters = this.endWaiters;
        this.endWaiters = [];
        for (const w of waiters) w();
        if (!waiters.length && call)
          log.info(`video call to ${this.camName(call.cam)} ended (by the panel or recv idle)`);
        return void res.writeHead(200).end("ok");
      }
      if (u.pathname !== "/call") return void res.writeHead(404).end();
      // Where the viewer's stream is waiting for its publisher: only ever the embedded go2rtc.
      const out = publishAddress(u.searchParams.get("out"), this.ports.rtsp);
      if (!out) {
        log.warn(`camera ${this.camName(idx)}: /call without a valid go2rtc address -> refused`);
        return void res.writeHead(400).end("bad out");
      }

      // ONE VIDEO CALL AT A TIME, with an ACTIVE SWITCH. If another camera holds the slot, BYE the
      // current call, wait for recv to confirm the dialog is over (cancel() awaits /ended), settle
      // SWITCH_SETTLE_MS like the app, then re-call this camera on the same shared account. Debounce
      // the just-displaced camera briefly so two overlapping viewers can't ping-pong the slot back and
      // forth (only relevant if both cards are visible at once; with cameras on separate views this
      // never triggers). Claim the slot synchronously so concurrent /call requests serialize correctly.
      const now = Date.now();
      // An announcement is playing on another camera's call: don't switch it away mid-clip.
      if (this.talking && this.talking.cam !== idx) {
        log.info(`camera ${this.camName(idx)}: refused while an announcement plays on ${this.camName(this.talking.cam)}`);
        return void res.writeHead(503).end("announcement playing");
      }
      if (this.holder !== null && this.holder !== idx) {
        if (now - (this.displacedAt.get(idx) ?? 0) < SWITCH_DEBOUNCE_MS) {
          return void res.writeHead(503).end("switch debounced"); // avoid ping-pong
        }
        const prev = this.holder;
        this.displacedAt.set(prev, now);
        this.holder = idx;
        res.writeHead(200).end("ok");
        log.info(`switching video: ${this.camName(prev)} -> ${this.camName(idx)}`);
        this.serialize(async () => {
          await this.cancel(prev); // in-dialog BYE on the shared account, awaited to its end
          await new Promise((r) => setTimeout(r, SWITCH_SETTLE_MS)); // the app's post-BYE gap
          log.info(`switch: previous call down, re-calling after ${Date.now() - now}ms`);
          await this.placeCall(idx, out); // fresh call on the SAME account after the panel has released
        }).catch((e) => log.error(`video switch ${this.camName(idx)} failed: ${(e as Error).message}`));
        return;
      }
      this.holder = idx;
      res.writeHead(200).end("ok"); // ack instantly; place the call in the background
      this.serialize(() => this.placeCall(idx, out)).catch((e) =>
        log.error(`video call ${this.camName(idx)} failed: ${(e as Error).message}`),
      );
    };
    const { server, port } = await listenControl(handler, "control endpoint");
    this.server = server;
    this.callPort = port;
  }

  /** Stop go2rtc and recv. Resolves once recv has exited (it sends the in-dialog BYE for a live call
   *  on SIGTERM) or after STOP_WAIT_MS -- the caller must not exit the process before then, or the
   *  BYE never leaves and the panel keeps the camera call busy until its session timer. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.clearBusyTimer(this.call);
    this.clearTalk();
    this.server?.close();
    this.go2rtc?.stop();
    const recv = this.recv;
    recv?.removeAllListeners("exit");
    recv?.kill("SIGTERM");
    const clean = await waitForExit(recv, STOP_WAIT_MS);
    if (!clean) log.warn(`recv did not exit within ${STOP_WAIT_MS}ms; the panel may hold the call`);
  }
}
