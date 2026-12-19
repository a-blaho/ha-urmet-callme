// Announcements ("talk-out"; 2Voice issue #19, Ipercom issue #24): play a short clip out of an
// entrance panel's speaker, one-way - "Leave the parcel at the door", "Be right down". Exposed as an
// MQTT `notify` entity per 2Voice place and per Ipercom camera (mqtt.ts); the message is either text,
// spoken through one of Home Assistant's TTS engines, or an http(s) URL of an audio file.
//
// How the audio gets there: each target has a talk FIFO (TalkTarget.fifo). ffmpeg decodes the source
// to raw s16le 8 kHz mono (G.711 is forced on the calls) and writes it into the FIFO, and the helper
// holding the call reads it in real time in place of the silence it sends (video-recv/talkout.h):
//   - 2Voice: the place's station helper, on the call being viewed, one it holds, or one it places
//     for the clip (TwoVoiceStation.startTalk);
//   - Ipercom: the camera receiver, on that camera's call (placed for the clip if none is up), after
//     opening its audio with a re-INVITE like the app (VideoService.startTalk).
// ffmpeg's open of the FIFO blocks until the call's audio graph opens it, so the first progress report
// from ffmpeg is also the moment the call started taking the clip.
//
// One at a time, in turn: the announcements of one helper (one talk FIFO; on Ipercom all cameras share
// it, as they share the one camera call) play one after another, in the order they were asked for,
// each to its end. The next one is started only once the one before is over: on Ipercom when the
// camera service says so (TalkCall.over: recv's "TALK done", or its call is gone), on 2Voice once its
// clip is all in the pipe (the station tells no end; the next clip follows it there), and at once when
// no call took the one before (it failed: nothing of it is on a call to wait for). Its clip is got
// (rendered, fetched) only when its turn comes, and before a call is asked for: what waits in line
// holds no clip (up to MAX_CLIP_BYTES each), Home Assistant does not keep a rendered one for long
// (300 s by default), and a clip that cannot be had leaves the panel as it was (a ring stays the
// visitor's to answer; on Ipercom the camera stays with its viewer). A newer one never replaces one
// in line (it used to: of a quick second and third message, only the first and the last were heard).
// Every wait of the line has an end (LIMITS): what waits behind it is every later announcement of the
// helper.
//
// A clip's writer is stopped with SIGKILL, never SIGTERM. ffmpeg on Linux installs its SIGTERM handler
// with SA_RESTART, so one that waits in its open of the FIFO (no call has taken the clip) goes back to
// waiting after a SIGTERM, and leaves only once some call opens the pipe or a fourth signal comes:
// measured with the image's ffmpeg 6.1, alive after three, gone (exit 123) at the fourth. The add-on
// sent a writer three at most, so waited for, it held the line, and with it every later announcement,
// until a call opened the pipe (on Ipercom without two-way audio: until a restart). A raw PCM stream
// has nothing to finish, and the clip is given up either way.
//
// Where the audio comes from: this process fetches it, whole, and hands it to ffmpeg on its standard
// input; ffmpeg reads nothing else. A spoken clip is behind Home Assistant's API, which only this
// process reaches: through the Supervisor's socket, or with this add-on's token where there is no
// socket (supervisor.ts), and a command line is no place for a token (every process on the machine
// can read it). An audio URL is a message's, and a message is anyone's who can publish on the broker,
// while the add-on is on the host's network: fetched as it is, an address could send it to this
// machine's own services (the camera pipeline's control endpoint among them), to the Supervisor's and
// the add-ons' network, or to a cloud's metadata service. So every address on the way, the URL's and
// each redirect's, is checked where the connection is made (fetchAudio): one of those is refused, and
// one on the user's own network is not (an audio file on a NAS, or Home Assistant's /local/).
//
// Logging: every announcement gets a number (#n) and logs each step with its time since the
// request: source resolved (TTS engine/URL), which call carries it, when the call took the audio,
// what ffmpeg found in the source, and a summary of what was written. The helpers log their side
// (call setup, open-audio digit, levels/dropouts per clip, RTP counters) with the same "announce" /
// "talk-out" wording, so one announcement can be followed through the whole log.
import { ChildProcess, spawn } from "node:child_process";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { isDebug, logger } from "./logger.js";
import { childEnv } from "./proc.js";
import { type ApiEndpoint, apiRequest, homeAssistantApi } from "./supervisor.js";
import { reasonOf } from "./util.js";

const log = logger("announce");

// Silence ahead of the clip: the station may need a moment after the call comes up (and after the
// open-audio digit) before its speaker plays, which would otherwise eat the first syllable.
const LEAD_IN_MS = 400;
/** How long each wait of an announcement may last (the tests shorten them). */
export interface Limits {
  /** No progress from ffmpeg within this long = no call took the clip (the station helper's own
   *  limits are 20 s to get media + 25 s for the clip to start; this is the backstop above both). */
  startMs: number;
  /** Past announce_max_seconds, how long a writer may still be at its clip once a call took it: the
   *  call reads it at its own pace, after a warm-up of up to 15 s (announce_ipercom_delay). One still
   *  writing then is stuck (its call reads nothing, and keeps the pipe open), and is stopped. */
  writeMarginMs: number;
  /** How long the line waits, once a clip is all in the pipe, for its target to say that its time on
   *  the call is over (on Ipercom the clip's tail and the warm-up: seconds). Then the next one goes. */
  overMs: number;
}
export const LIMITS: Limits = { startMs: 50000, writeMarginMs: 60000, overMs: 60000 };
const HA_TIMEOUT_MS = 20000; // a TTS engine renders the whole clip before answering
// A clip is held in memory on its way to ffmpeg. A few sentences are some hundred kilobytes; this is
// the limit for a text nobody meant to be read out at a door, or a file nobody meant to play there.
const MAX_CLIP_BYTES = 32 * 1024 * 1024;
/** Announcements that may wait their turn behind the one playing, per helper; one more is dropped.
 *  A burst from a runaway automation would otherwise hold the panel (on Ipercom: every camera) for as
 *  long as all of it takes to play. */
export const MAX_WAITING = 5;
/** ffmpeg's name for its standard input: where a clip this process holds is handed over. */
export const FROM_STDIN = "pipe:0";

/** A call that was got ready for a clip, by a target that can tell how long it is there for it. */
export interface TalkCall {
  /** Resolves when the announcement's time on that call is over: it was played or given up there,
   *  or the call for it did not come or is gone. A clip that no call has taken by then is not left
   *  waiting in its pipe: the next call to open the pipe would be another one, at another panel. */
  over: Promise<void>;
  /** Its clip is on its way into the pipe: its writer has begun. A call that carries one
   *  announcement after another needs this to tell whose clip it is that ends: one that played when
   *  this one was asked for is the earlier one's (video.ts, recvcore.h). */
  begun?(): void;
}

/** Where an announcement plays: one entrance panel and the helper that can put a call to it. */
export interface TalkTarget {
  name: string; // for the logs
  fifo: string; // the talk FIFO the helper reads the clip from (its announcements play in turn)
  /** Get a call ready to carry the clip (placed, or the one that is up). Resolves false when no call
   *  is possible; the clip is written only after this resolves otherwise: true, or the call itself. */
  start(): boolean | TalkCall | Promise<boolean | TalkCall>;
}

export interface AnnounceOptions {
  ttsEngine?: string; // TTS entity (tts.piper, tts.google_translate_en_com, ...); empty = first found
  ttsLanguage?: string;
  maxSeconds: number; // clips are cut at this length so a long file cannot hold the 2Voice line
}

/** An announcement source: an audio URL (fetched and played) or text for TTS. */
export function classifyMessage(message: string): { kind: "url" | "tts"; value: string } {
  const m = message.trim();
  return /^https?:\/\/\S+$/i.test(m) ? { kind: "url", value: m } : { kind: "tts", value: m };
}

/** The ffmpeg command line that decodes the clip handed to it on its standard input into the call's
 *  PCM format, written to `fifo`. It names no source of its own: nothing of a message reaches it. */
export function ffmpegArgs(fifo: string, maxSeconds: number): string[] {
  return [
    "-hide_banner",
    "-nostdin", // no keys read from the terminal; a clip on standard input is read all the same
    "-nostats",
    "-loglevel",
    "info",
    "-progress",
    "pipe:1",
    // The clip this process hands over, and nothing else: never a URL, file: and friends.
    "-protocol_whitelist",
    "pipe",
    "-i",
    FROM_STDIN,
    "-af",
    `adelay=${LEAD_IN_MS}:all=1`,
    "-t",
    String(maxSeconds),
    "-ac",
    "1",
    "-ar",
    "8000",
    "-f",
    "s16le",
    "-y",
    fifo,
  ];
}

/** ffmpeg's command line as one would type it, for the log. */
export function commandLine(args: string[]): string {
  return args.map((a) => (/\s/.test(a) ? `'${a}'` : a)).join(" ");
}

/** Start ffmpeg, its standard input a pipe for the clip. */
export type RunFfmpeg = (args: string[]) => ChildProcess;
const runFfmpeg: RunFfmpeg = (args) => spawn("ffmpeg", args, { env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });

// ---- an audio URL, fetched ------------------------------------------------------------------------

/** Where an announcement's audio is never fetched from: this machine (the add-on is on the host's
 *  network: its own services and every other one bound to the loopback), a link's (169.254.169.254
 *  is a cloud's metadata service), Home Assistant's own network of the Supervisor and the add-ons
 *  (172.30.32.0/23, and fd0c:ac1e:2100::/48; Home Assistant itself, 172.30.32.1, is not refused:
 *  its /local/ files are an audio file's usual place), and no single host's (multicast, reserved).
 *  An address on the user's own network is not refused. An IPv4 address written as IPv6
 *  (::ffff:127.0.0.1) is the IPv4 address: BlockList checks it so. */
const REFUSED = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.30.32.0", 23], ["224.0.0.0", 3]] as const)
  REFUSED.addSubnet(net, bits, "ipv4");
// ::/96 holds the unspecified address, the loopback and the old IPv4-compatible forms.
for (const [net, bits] of [["::", 96], ["fe80::", 10], ["ff00::", 8], ["fd0c:ac1e:2100::", 48]] as const)
  REFUSED.addSubnet(net, bits, "ipv6");
const HOME_ASSISTANT = new BlockList();
HOME_ASSISTANT.addAddress("172.30.32.1", "ipv4");

/** True for an address an announcement's audio may not be fetched from (REFUSED), and for what is
 *  no address at all. */
export function refusedAddress(address: string): boolean {
  const family = isIP(address);
  if (!family) return true;
  const type = family === 4 ? "ipv4" : "ipv6";
  return REFUSED.check(address, type) && !HOME_ASSISTANT.check(address, type);
}

/** How long and how far an audio URL is followed. */
export interface FetchLimits {
  maxBytes: number;
  timeoutMs: number; // the whole of it: every redirect and the file
  redirects: number;
}
export const FETCH_LIMITS: FetchLimits = { maxBytes: MAX_CLIP_BYTES, timeoutMs: 20000, redirects: 5 };

const notHere = (host: string) =>
  new Error(`${host} is an address of this machine, of Home Assistant's own network, or of no single host: refused`);

/** The name lookup a request makes, with every address `refused` names left out: the connection is
 *  made to what is left, so the address checked is the address connected to (a name that resolves to
 *  an outside address for a check and to an inside one for the connection is no way round it). A
 *  name with nothing left fails. */
function checkedLookup(refused: (address: string) => boolean): LookupFunction {
  return (hostname, options, callback) =>
    dnsLookup(hostname, { ...options, all: true }, (err, found) => {
      if (err) return callback(err, "", 0);
      const allowed = (found as LookupAddress[]).filter((a) => !refused(a.address));
      if (!allowed.length) return callback(notHere(hostname), "", 0);
      if (options.all) callback(null, allowed);
      else callback(null, allowed[0].address, allowed[0].family);
    });
}

/** One GET, its answer's head. An address written as such is checked here: the lookup is not asked
 *  about one. */
function getOnce(url: URL, signal: AbortSignal, refused: (address: string) => boolean): Promise<IncomingMessage> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && refused(host)) return Promise.reject(notHere(host));
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: "GET",
      agent: false,
      lookup: checkedLookup(refused),
      signal,
      headers: { "User-Agent": "urmet-callme", Accept: "audio/*, */*;q=0.5" },
    });
    req.on("response", resolve);
    req.on("error", reject);
    req.end();
  });
}

/** An announcement's audio, whole, from an http(s) address: its redirects followed, http(s) only, up
 *  to `limits.redirects`, each address on the way checked (REFUSED, through `refused`), its size and
 *  its time limited. An https server's certificate is checked, as for every connection of the
 *  add-on (Node's own authorities). */
export async function fetchAudio(
  address: string,
  limits: FetchLimits = FETCH_LIMITS,
  refused: (address: string) => boolean = refusedAddress,
): Promise<Buffer> {
  const signal = AbortSignal.timeout(limits.timeoutMs);
  let url = new URL(address);
  try {
    for (let hop = 0; ; hop++) {
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`a redirect to ${url.protocol} is not followed`);
      const res = await getOnce(url, signal, refused);
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (status >= 300 && status < 400 && location) {
        res.resume();
        if (hop >= limits.redirects) throw new Error(`more than ${limits.redirects} redirects`);
        url = new URL(location, url);
        continue;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        throw new Error(`HTTP ${status}`);
      }
      const tooBig = new Error(`more than ${limits.maxBytes >= 1 << 20 ? `${limits.maxBytes >> 20} MB` : `${limits.maxBytes} B`}`);
      if (Number(res.headers["content-length"]) > limits.maxBytes) {
        res.destroy();
        throw tooBig;
      }
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of res as AsyncIterable<Buffer>) {
        size += part.length;
        if (size > limits.maxBytes) {
          res.destroy();
          throw tooBig;
        }
        parts.push(part);
      }
      if (!size) throw new Error("an empty file");
      return Buffer.concat(parts);
    }
  } catch (e) {
    if (signal.aborted) throw new Error(`not fetched within ${limits.timeoutMs / 1000}s`);
    throw e;
  }
}

/** A URL as the log may show it: without a name and password in it, and without its query and
 *  fragment, where an address that is signed or carries a token has its key (Home Assistant's own
 *  signed paths have it as `authSig`). The path says what was asked for. */
const shownUrl = (url: string) =>
  url.replace(/^(https?:\/\/)[^/?#]*@/i, "$1<credentials>@").replace(/([?#])[\s\S]*$/, "$1…");

/** One `-progress` block (key=value lines up to `progress=...`) -> the fields we report. */
export function parseProgress(block: string): {
  totalSize?: number;
  outTimeMs?: number;
  end: boolean;
} {
  const kv = new Map<string, string>();
  for (const line of block.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  const num = (k: string) => {
    const v = Number(kv.get(k));
    return Number.isFinite(v) ? v : undefined;
  };
  const us = num("out_time_us") ?? num("out_time_ms"); // both are microseconds in ffmpeg
  return {
    totalSize: num("total_size"),
    outTimeMs: us === undefined ? undefined : Math.round(us / 1000),
    end: kv.get("progress") === "end",
  };
}

interface Playing {
  id: number;
  ff: ChildProcess;
  lost: boolean; // stopped because its call was over before any call took it
}

/** How a clip's writer ended. */
interface Played {
  ok: boolean; // all of the clip is in the pipe
  took: boolean; // a call took it (so some of it may still play there)
}

/** Stop a clip's writer for good: SIGKILL (SIGTERM leaves one that waits for a call waiting). */
function stopWriter(ff: ChildProcess): void {
  ff.kill("SIGKILL");
}

/** The announcements of one helper, in the order they were asked for: the first is playing (or
 *  getting its call), the others wait. */
interface Line {
  ids: number[];
  end: Promise<void>; // the last one is over: the turn of the next one asked for
}

/** A text Home Assistant rendered: how to fetch its clip, and what to log. */
interface Rendered {
  clip: () => Promise<Buffer>;
  engine: string;
  display: string;
}

/** An announcement's place in its helper's line. */
interface Place {
  turn: Promise<void>; // those before it are over
  after?: number; // the one it waits for, if any
  leave(): void; // it is over: the next one's turn (once; later calls do nothing)
}

export class Announcer {
  private seq = 0;
  private playing = new Map<string, Playing>(); // talk FIFO -> clip being written
  private lines = new Map<string, Line>(); // talk FIFO -> the announcements in line for it
  private engine?: string; // resolved TTS engine, cached after the first lookup
  private stopping = false;

  /** `fetch`: how an audio URL is fetched (fetchAudio; the tests hand in a stand-in). */
  constructor(
    private opts: AnnounceOptions,
    private api: ApiEndpoint | undefined = homeAssistantApi(),
    private run: RunFfmpeg = runFfmpeg,
    private limits: Limits = LIMITS,
    private fetch: (url: string) => Promise<Buffer> = (url) => fetchAudio(url),
  ) {}

  /** Play `message` (text for TTS, or an http(s) audio URL) out of the target's entrance panel, after
   *  the announcements asked for before it on the same helper. Resolves when the clip has been handed
   *  to the call (or failed, or was dropped); never throws. */
  async announce(target: TalkTarget, message: string): Promise<boolean> {
    const id = ++this.seq;
    const t0 = Date.now();
    const at = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
    const name = target.name;
    const src = classifyMessage(message);
    if (!src.value) {
      log.warn(`#${id} ${name}: empty message, nothing to announce`);
      return false;
    }
    // A control character is in no address, and a NUL in an argument makes the start of ffmpeg
    // throw: refused, and kept out of the log.
    if (src.kind === "url" && /[\u0000-\u001f\u007f]/.test(src.value)) {
      log.warn(`#${id} ${name}: an audio URL with a control character in it; nothing to announce`);
      return false;
    }
    const shown = src.kind === "url" ? shownUrl(src.value) : src.value;
    log.info(
      `#${id} ${name}: announcement requested (${src.kind === "url" ? "audio URL" : `TTS, ${src.value.length} chars`}): ` +
        `"${shown.length > 80 ? shown.slice(0, 77) + "..." : shown}"`,
    );

    // 0. Its place in the helper's line, taken now: they play in the order they were asked for,
    //    however long each one's clip takes to render.
    const place = this.queueUp(target.fifo, id);
    if (!place) {
      log.warn(`#${id} ${name}: dropped, ${MAX_WAITING} announcements are waiting their turn already`);
      return false;
    }
    if (place.after) log.info(`#${id} waits its turn, after #${place.after}`);
    let held: Promise<unknown> | undefined; // what the line still waits for once this has returned
    try {
      // 1. Its turn: the announcements before it on this helper are over.
      await place.turn;
      if (this.stopping) return false;

      // 2. Its clip, whole: the audio at its URL, or the text rendered by Home Assistant and fetched.
      //    Now, and before any call is asked for (see the header).
      let input: Buffer;
      if (src.kind === "url") {
        try {
          input = await this.fetch(src.value);
        } catch (e) {
          log.error(`#${id} ${at()} FAILED: audio URL: ${reasonOf(e)}`);
          return false;
        }
      } else {
        let tts: Rendered;
        try {
          tts = await this.renderTts(src.value, id);
          log.info(`#${id} ${at()} TTS rendered by ${tts.engine}: ${tts.display}`);
        } catch (e) {
          log.error(`#${id} ${at()} FAILED: TTS: ${(e as Error).message}`);
          return false;
        }
        try {
          input = await tts.clip();
        } catch (e) {
          log.error(`#${id} ${at()} FAILED: TTS clip: ${reasonOf(e)}`);
          return false;
        }
      }
      if (this.stopping) return false;

      // 3. A call to carry it: the helper places one, or rides the one it has (2Voice: the camera
      //    being viewed, a pre-warm, the keep-alive after a press, the held ring it answers; Ipercom:
      //    the camera call, switched to this camera if another one holds it).
      let ready: boolean | TalkCall = false;
      try {
        ready = await target.start();
      } catch (e) {
        log.error(`#${id} ${at()} FAILED: no call for ${name}: ${(e as Error).message}`);
        return false;
      }
      if (!ready) {
        log.error(`#${id} ${at()} FAILED: no call possible for ${name} (helper not ready)`);
        return false;
      }
      log.info(`#${id} ${at()} asked the helper for a call`);
      if (this.stopping) return false;

      // 4. Decode into the target's talk FIFO. A call that is over before it takes the clip (the
      //    place refused it, or it was hung up) gets its writer stopped (play).
      const call = ready === true ? undefined : ready;
      const played = this.play(target.fifo, id, at, input, call);
      // The next one's turn: once this clip is all in the pipe and, where the target tells it, its
      // time on the call is over too (on Ipercom it plays out of the pipe for seconds after ffmpeg is
      // done with it), within LIMITS.overMs. One that no call took leaves at once: nothing of it is
      // on a call to wait for (on Ipercom the next one's request takes the camera's hold over).
      held = played.then((p) => (p.took && call ? this.overOrLate(call.over, id, name) : undefined));
      return (await played).ok;
    } catch (e) {
      // Nobody waits for an announcement (mqtt.ts): a rejection would go unhandled, and end the add-on.
      log.error(`#${id} ${at()} FAILED: ${reasonOf(e)}`);
      return false;
    } finally {
      if (held) void held.then(place.leave, place.leave);
      else place.leave();
    }
  }

  /** A place in the line of `fifo`'s helper; null when MAX_WAITING wait their turn there already. */
  private queueUp(fifo: string, id: number): Place | null {
    const line = this.lines.get(fifo) ?? { ids: [], end: Promise.resolve() };
    if (line.ids.length > MAX_WAITING) return null; // the one playing and MAX_WAITING waiting
    let leave!: () => void;
    const mine = new Promise<void>((r) => (leave = r));
    const turn = line.end;
    const after = line.ids[line.ids.length - 1];
    line.end = turn.then(() => mine);
    line.ids.push(id);
    this.lines.set(fifo, line);
    let left = false;
    return {
      turn,
      after,
      leave: () => {
        if (left) return;
        left = true;
        line.ids.splice(line.ids.indexOf(id), 1);
        if (!line.ids.length && this.lines.get(fifo) === line) this.lines.delete(fifo);
        leave();
      },
    };
  }

  /** The target's word that an announcement's time on its call is over, or LIMITS.overMs after its
   *  clip was written: the line does not wait for good on that word. The timer is an ordinary one,
   *  like startMs's: unref'd, it ended the wait only while something else kept the process alive
   *  (Node 22 ran out of events first, with the next announcement still waiting its turn). A stop
   *  is not held by it: the shutdown ends with process.exit. */
  private overOrLate(over: Promise<void>, id: number, name: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log.warn(
          `#${id} ${name}: no word that its time on the call is over, ${this.limits.overMs / 1000}s after its clip ` +
            "was written; the next one goes",
        );
        resolve();
      }, this.limits.overMs);
    });
    return Promise.race([over, late]).finally(() => clearTimeout(timer));
  }

  /** Write one clip into a talk FIFO with ffmpeg, handed the clip on its standard input. `call`: the
   *  call it is for, when the target can tell how long that is there. Settles within the limits: a
   *  writer that no call takes the clip from, or that is stuck at it, is stopped. Never rejects. */
  private play(fifo: string, id: number, at: () => string, clip: Buffer, call?: TalkCall): Promise<Played> {
    const t0 = Date.now();
    const args = ffmpegArgs(fifo, this.opts.maxSeconds);
    log.debug(`#${id} ffmpeg ${commandLine(args)} (the clip, ${clip.length} B, on its standard input)`);
    let ff: ChildProcess;
    try {
      ff = this.run(args);
    } catch (e) {
      // A start that throws (a NUL in an argument, or an argument longer than the system takes:
      // E2BIG): no "error" follows. One with no descriptors left gets an "error" instead.
      log.error(`#${id} FAILED: cannot run ffmpeg: ${reasonOf(e)}`);
      return Promise.resolve({ ok: false, took: false });
    }
    // ffmpeg stops reading once it has cut the clip at the limit, or when it is stopped: the write
    // that then fails is no failure of the announcement, and an unheard error would end the add-on.
    ff.stdin?.on("error", () => {});
    ff.stdin?.end(clip);
    const cur: Playing = { id, ff, lost: false };
    this.playing.set(fifo, cur);

    return new Promise((resolve) => {
      let took = 0; // ms since this clip was started when the call took the audio
      let timedOut = false; // stopped: no call took it in time
      let overran = false; // stopped: still writing long after a call took it
      let last = { totalSize: 0, outTimeMs: 0 };
      const errors: string[] = [];
      let out = "";
      let errBuf = "";
      let inOutput = false; // ffmpeg's stream dump: the source first, then what we write
      let deadline = setTimeout(() => {
        if (took) return;
        log.error(
          `#${id} ${at()} FAILED: no call took the clip within ${this.limits.startMs / 1000}s ` +
            "(see the [station] / [recv] lines above for why the call did not come up)",
        );
        timedOut = true;
        stopWriter(ff);
      }, this.limits.startMs);
      // The call it is for is over, and no call has taken it: it is not left waiting in its pipe for
      // the next call that opens it. One that a call is taking ends with that call (a broken pipe).
      void call?.over.then(() => {
        if (this.playing.get(fifo) !== cur || took) return;
        cur.lost = true;
        stopWriter(ff);
      });

      ff.stdout?.setEncoding("utf8");
      ff.stdout?.on("data", (d: string) => {
        out += d;
        let k: number;
        while ((k = out.search(/progress=(continue|end)\n/)) >= 0) {
          const endIdx = out.indexOf("\n", k) + 1;
          const p = parseProgress(out.slice(0, endIdx));
          out = out.slice(endIdx);
          last = { totalSize: p.totalSize ?? last.totalSize, outTimeMs: p.outTimeMs ?? last.outTimeMs };
          if (!took) {
            took = Date.now() - t0;
            log.info(`#${id} ${at()} the call is taking the audio (playback started)`);
            call?.begun?.();
            // From here the call sets the pace: the clip is all in the pipe within its length and the
            // warm-up. A writer still at it long after that is stuck, and holds the line: stopped.
            clearTimeout(deadline);
            const limitMs = this.opts.maxSeconds * 1000 + this.limits.writeMarginMs;
            deadline = setTimeout(() => {
              log.error(`#${id} ${at()} FAILED: still writing ${limitMs / 1000}s after the call took the clip; stopped`);
              overran = true;
              stopWriter(ff);
            }, limitMs);
          }
          log.debug(`#${id} ${at()} written ${(last.outTimeMs / 1000).toFixed(1)}s, ${last.totalSize} B`);
        }
      });
      ff.stderr?.setEncoding("utf8");
      ff.stderr?.on("data", (d: string) => {
        errBuf += d;
        let nl: number;
        while ((nl = errBuf.indexOf("\n")) >= 0) {
          const line = errBuf.slice(0, nl).trimEnd();
          errBuf = errBuf.slice(nl + 1);
          if (!line) continue;
          if (/^Output #/.test(line)) inOutput = true;
          if (/^\s*(Input #|Duration:|Stream #\d+:\d+.*Audio)/.test(line) && !inOutput)
            log.info(`#${id} source: ${line.trim()}`);
          else if (/^\s*Stream #\d+:\d+.*Audio/.test(line))
            log.info(`#${id} output: ${line.trim()}`);
          else if (/error|invalid|failed|not found|denied|refused|broken pipe|unable/i.test(line)) {
            errors.push(line.trim());
            log.warn(`#${id} ffmpeg: ${line.trim()}`);
          } else if (isDebug()) log.debug(`#${id} ffmpeg: ${line.trim()}`);
        }
      });
      let ended = false; // how it ended is read once: at its "error" or at its "close"
      ff.on("error", (e) => {
        // It could not be run (not there, no descriptors left): settled here. A "close" follows one
        // that was not there, and is ignored.
        if (ended) return;
        ended = true;
        clearTimeout(deadline);
        if (this.playing.get(fifo) === cur) this.playing.delete(fifo);
        log.error(`#${id} FAILED: cannot run ffmpeg: ${e.message}`);
        resolve({ ok: false, took: took > 0 });
      });
      // At "close", not "exit": "exit" can come before the last of its output is read (seen on Linux,
      // with the add-on busy), and that output says how it ended: whether a call took the clip, and
      // why it failed. "close" comes once all of it is in.
      ff.on("close", (code, signal) => {
        if (ended) return;
        ended = true;
        clearTimeout(deadline);
        if (this.playing.get(fifo) === cur) this.playing.delete(fifo);
        const audio = `${(last.outTimeMs / 1000).toFixed(1)}s of audio (${last.totalSize} B, incl. ${LEAD_IN_MS} ms lead-in)`;
        if (cur.lost) {
          log.error(`#${id} ${at()} FAILED: the call for it did not come, or was over before it took the clip`);
          return resolve({ ok: false, took: false });
        }
        if (code === 0) {
          // ffmpeg is done once the clip is in the FIFO, which buffers up to ~4 s: the call plays the
          // tail after this, and on Ipercom only after the speaker delay (the helper's "talk-out: clip
          // ended" line marks the real end). Its open of the FIFO waited for a call, so a call took it.
          log.info(
            `#${id} ${at()} done: ${audio} written; the call plays it out (see "talk-out: clip ended")` +
              (last.outTimeMs >= this.opts.maxSeconds * 1000 ? ` (cut at the ${this.opts.maxSeconds}s limit)` : ""),
          );
          return resolve({ ok: true, took: true });
        }
        const brokenPipe = errors.some((e) => /broken pipe/i.test(e));
        const why = brokenPipe
          ? "the call ended mid-clip"
          : errors.length
            ? `source: ${errors[errors.length - 1]}` // e.g. no audio file: ffmpeg fails before the call matters
            : !took
              ? "the call never took the audio"
              : `ffmpeg exited ${signal ?? code}`;
        // A writer stopped by a limit has said why already.
        if (!this.stopping && !timedOut && !overran) log.error(`#${id} ${at()} FAILED after ${audio}: ${why}`);
        resolve({ ok: false, took: took > 0 });
      });
    });
  }

  /** Render `text` with a Home Assistant TTS engine. Returns how to fetch the clip it made (from Home
   *  Assistant's API the way this process reaches it, or, for a Home Assistant that names no path,
   *  from the URL it names, as an audio URL is), and what to log. */
  private async renderTts(
    text: string,
    id: number,
  ): Promise<Rendered> {
    if (!this.api)
      throw new Error("no Home Assistant API access (no Supervisor socket or token; is homeassistant_api enabled?)");
    const engine = await this.ttsEngine(id);
    const body: Record<string, unknown> = { engine_id: engine, message: text, cache: true };
    if (this.opts.ttsLanguage) body.language = this.opts.ttsLanguage;
    const r = await this.ha("POST", "/api/tts_get_url", body);
    const d = (await r.json()) as { url?: string; path?: string };
    // Prefer the path through our own API base: HA's absolute `url` uses its configured internal or
    // external URL, which the add-on may not be able to reach.
    const { path, url } = d;
    if (path) return { clip: () => this.fetchClip(path), engine, display: path };
    if (url) return { clip: () => this.fetch(url), engine, display: shownUrl(url) };
    throw new Error(`tts_get_url returned no URL: ${JSON.stringify(d).slice(0, 200)}`);
  }

  /** A rendered clip, whole, from Home Assistant's API. */
  private async fetchClip(path: string): Promise<Buffer> {
    const r = await this.ha("GET", path);
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of (r.body ?? []) as AsyncIterable<Uint8Array>) {
      size += part.length;
      if (size > MAX_CLIP_BYTES) throw new Error(`GET ${path}: more than ${MAX_CLIP_BYTES >> 20} MB`);
      parts.push(Buffer.from(part));
    }
    if (!size) throw new Error(`GET ${path}: an empty clip`);
    return Buffer.concat(parts);
  }

  /** The configured TTS engine, or the first `tts.*` entity Home Assistant has (logged once). */
  private async ttsEngine(id: number): Promise<string> {
    if (this.opts.ttsEngine) return this.opts.ttsEngine;
    if (this.engine) return this.engine;
    const r = await this.ha("GET", "/api/states");
    const states = (await r.json()) as { entity_id: string }[];
    const engines = states.map((s) => s.entity_id).filter((e) => e.startsWith("tts."));
    if (!engines.length)
      throw new Error("Home Assistant has no TTS engine; add one (e.g. Piper or Google Translate) or set announce_tts_engine");
    this.engine = engines[0];
    log.info(
      `#${id} TTS engines found: ${engines.join(", ")}; using ${this.engine} (set announce_tts_engine to pick another)`,
    );
    return this.engine;
  }

  private async ha(method: string, path: string, body?: unknown): Promise<Response> {
    if (!this.api) throw new Error("no Home Assistant API access");
    const r = await apiRequest(this.api, path, { method, body, signal: AbortSignal.timeout(HA_TIMEOUT_MS) });
    if (!r.ok) {
      const text = (await r.text().catch(() => "")).slice(0, 200);
      throw new Error(`${method} ${path}: HTTP ${r.status} ${text}`);
    }
    return r;
  }

  /** Stop any clip being written (the helpers end their calls on their own shutdown). */
  stop(): void {
    this.stopping = true;
    for (const p of this.playing.values()) stopWriter(p.ff);
    this.playing.clear();
  }
}
