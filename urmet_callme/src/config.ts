// The add-on's options, read once into a typed Config with every default in one place.
//
// Under Home Assistant they are /data/options.json, which the Supervisor has checked against
// config.yaml's schema before it starts the add-on. Outside it (a developer's shell, a container
// run by hand) there is no such file and the environment stands in, variable by variable. Either
// source can still hand over something the rest of the add-on cannot work with: an environment
// variable is text that nobody checked, and a file is only as good as whoever wrote it. So each
// value is checked here, against the same bounds as the schema, and one that does not pass is not
// used: its default is, and the log says so (`problems`). Nothing here stops the add-on: only a
// login the cloud refuses does that (startup.ts).
//
// What a problem says is posted with the log, so it names the option and, for the options that
// are safe to show, what was found there. The login, the passwords and the broker's address
// (which can carry a password) are never shown.
import { readFileSync } from "node:fs";
import type { Go2rtcPorts } from "./go2rtc.js";
import { INGRESS_PORT } from "./ingress.js";
import type { Broker } from "./supervisor.js";

export interface Config {
  email: string;
  password: string;
  mqttUrl?: string;
  mqttUser?: string;
  mqttPass?: string;
  logLevel: LogLevel;
  doorbell: boolean;
  video: boolean;
  video2voiceAudio: boolean; // 2Voice camera: open the station's audio on every call (switch re-dials)
  twoWayAudio: boolean; // with video: a viewer with a microphone can talk to the visitor (go2rtc backchannel)
  micOpenAtStart: boolean; // Ipercom two-way audio: answer camera calls with the audio open; the switch only mutes
  door2voiceKeepaliveMs: number; // 2Voice: hold the call open this long for instant door-then-gate (0 = off)
  door2voicePrewarmHoldMs: number; // 2Voice: how long a "ready" (pre-warm) press keeps the call open
  door2voiceToneAfterAudioMs: number; // 2Voice: a call's first door/gate tone this long after the station's first audio
  door2voiceToneMaxWaitMs: number; // 2Voice: ...and this long after the call's media at the latest
  door2voiceDtmf: DtmfMethod; // 2Voice: how tones go out (rfc2833: in the call's audio; sip_info: SIP INFO; both)
  announceOpenAudio: boolean; // 2Voice announcements: send the open-audio digit ('4') before the clip
  announceTtsEngine?: string; // TTS entity for spoken announcements (none = the first one HA has)
  announceTtsLanguage?: string;
  announceMaxSeconds: number; // announcements are cut at this length
  announceIpercomDelayMs: number; // Ipercom announcements: silence before the clip (the panel's speaker comes on late)
  // The embedded go2rtc's ports. Under host networking they are the host's own, so they are options
  // (config.yaml has no Network tab to remap them): a user's own go2rtc add-on wants the defaults.
  go2rtcPorts: Go2rtcPorts;
}

const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
// How a 2Voice door/gate tone goes out: rfc2833 = a telephone-event in the call's audio (RTP), sip_info
// = a SIP INFO request on the call, both = each of them (a station that acts on both opens twice).
const DTMF_METHODS = ["rfc2833", "sip_info", "both"] as const;
export type DtmfMethod = (typeof DTMF_METHODS)[number];
export type LogLevel = (typeof LOG_LEVELS)[number];

export type Env = Record<string, string | undefined>;

/** How a value that was not used is shown: short, on one line, in JSON's spelling. */
function shown(v: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(v) ?? String(v);
  } catch {
    s = String(v);
  }
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

/** Reads one option at a time from the file's object, then from the environment, and keeps what it
 *  could not use. */
class Source {
  readonly problems: string[] = [];

  constructor(
    private readonly options: Record<string, unknown>,
    private readonly env: Env,
  ) {}

  /** The option as the file has it; nothing for one that is not set (the Supervisor leaves an
   *  optional one out, or writes null). */
  private option(key: string): unknown {
    const v = this.options[key];
    return v === null ? undefined : v;
  }

  /** Text: the option, else the variable, else nothing. Never shown when it does not pass. */
  text(key: string, variable: string): string | undefined {
    const v = this.option(key);
    if (typeof v === "string") {
      if (v) return v;
    } else if (v !== undefined) {
      this.problems.push(`${key}: not text; left out`);
    }
    return this.env[variable] || undefined;
  }

  /** Text whose surrounding blanks mean nothing (a name typed into a form). */
  name(key: string, variable: string): string | undefined {
    return this.text(key, variable)?.trim() || undefined;
  }

  /** The broker's address: the option, else the variable, else nothing (and then Home Assistant's
   *  own broker, which the start asks the Supervisor for: supervisor.ts). One the MQTT client cannot
   *  connect to is not used: given an address
   *  without its scheme (`core-mosquitto`) the client throws, which ended the add-on at every start,
   *  and one with a port but no scheme (`core-mosquitto:1883`) it takes for a host named after the
   *  port, so the start waited for ever. Never shown: it can carry a password. */
  broker(key: string, variable: string): string | undefined {
    // Blanks around it mean nothing (a form field), and one in front kept it from being an address.
    const v = this.text(key, variable)?.trim() || undefined;
    if (v === undefined || brokerAddress(v)) return v;
    const o = this.option(key);
    const where = typeof o === "string" && o ? key : variable;
    this.problems.push(
      `${where}: not an address of a broker (mqtt://host:1883 or mqtts://host:8883); using Home Assistant's broker, if it has one`,
    );
    return undefined;
  }

  /** true or false: the option, else the variable spelled `true` or `false`, else `fallback`. */
  flag(key: string, variable: string, fallback: boolean): boolean {
    const v = this.option(key);
    if (typeof v === "boolean") return v;
    if (v !== undefined) {
      // What the log says is used, as for the other kinds: the default, not the variable.
      this.problems.push(`${key}: ${shown(v)} is neither true nor false; using ${fallback}`);
      return fallback;
    }
    const e = this.env[variable];
    if (e === undefined || e === "") return fallback;
    if (e === "true") return true;
    if (e === "false") return false;
    this.problems.push(`${variable}: ${shown(e)} is neither true nor false; using ${fallback}`);
    return fallback;
  }

  /** A whole number from `min` to `max`, the schema's int(min,max): the option, else the variable,
   *  else `fallback`. */
  whole(key: string, variable: string | undefined, min: number, max: number, fallback: number): number {
    const passes = (n: number) => Number.isInteger(n) && n >= min && n <= max;
    const refuse = (where: string, v: unknown) =>
      void this.problems.push(`${where}: ${shown(v)} is not a whole number from ${min} to ${max}; using ${fallback}`);
    const v = this.option(key);
    if (v !== undefined) {
      if (typeof v === "number" && passes(v)) return v;
      refuse(key, v);
      return fallback;
    }
    const e = variable ? this.env[variable] : undefined;
    if (e === undefined || e === "") return fallback;
    // Digits only: Number() would also take "0x10", "1e3" and " 7 ".
    if (/^\d{1,9}$/.test(e) && passes(Number(e))) return Number(e);
    refuse(variable as string, e);
    return fallback;
  }

  /** One of a few words. */
  word<T extends string>(key: string, variable: string, words: readonly T[], fallback: T): T {
    const v = this.option(key);
    const pick = (where: string, x: unknown): T | undefined => {
      const w = typeof x === "string" ? (x.toLowerCase() as T) : undefined;
      if (w !== undefined && words.includes(w)) return w;
      this.problems.push(`${where}: ${shown(x)} is not one of ${words.join(", ")}; using ${fallback}`);
      return undefined;
    };
    if (v !== undefined && v !== "") return pick(key, v) ?? fallback;
    const e = this.env[variable];
    if (e === undefined || e === "") return fallback;
    return pick(variable, e) ?? fallback;
  }
}

/** The options as the add-on uses them, and what was found in them that it could not use (each a
 *  line for the log). `options` is the parsed file, whatever it holds. */
export function readOptions(options: unknown, env: Env): { config: Config; problems: string[] } {
  const isObject = typeof options === "object" && options !== null && !Array.isArray(options);
  const src = new Source(isObject ? (options as Record<string, unknown>) : {}, env);
  if (!isObject && options !== undefined) src.problems.push("the options are not a list of settings; using the defaults");

  const config: Config = {
    // No login is a normal first run, not a mistake: main() says what is missing, and waits.
    email: src.text("email", "CALLME_EMAIL") ?? "",
    password: src.text("password", "CALLME_PASSWORD") ?? "",
    mqttUrl: src.broker("mqtt_url", "MQTT_URL"),
    mqttUser: src.text("mqtt_username", "MQTT_USERNAME"),
    mqttPass: src.text("mqtt_password", "MQTT_PASSWORD"),
    logLevel: src.word("log_level", "LOG_LEVEL", LOG_LEVELS, "info"),
    doorbell: src.flag("doorbell", "CALLME_DOORBELL", true),
    video: src.flag("video", "CALLME_VIDEO", false),
    video2voiceAudio: src.flag("video_2voice_audio", "VIDEO_2VOICE_AUDIO", false),
    twoWayAudio: src.flag("two_way_audio", "TWO_WAY_AUDIO", false),
    micOpenAtStart: src.flag("two_way_audio_open_at_start", "TWO_WAY_AUDIO_OPEN_AT_START", true),
    door2voiceKeepaliveMs: src.whole("door_open_2voice_keepalive", undefined, 0, 60, 4) * 1000,
    door2voicePrewarmHoldMs: src.whole("door_open_2voice_prewarm_hold", undefined, 1, 60, 15) * 1000,
    door2voiceToneAfterAudioMs: src.whole("door_open_2voice_tone_after_audio", undefined, 0, 5000, 500),
    door2voiceToneMaxWaitMs: src.whole("door_open_2voice_tone_max_wait", undefined, 0, 10000, 3000),
    door2voiceDtmf: src.word("door_open_2voice_dtmf", "DOOR_2VOICE_DTMF", DTMF_METHODS, "rfc2833"),
    announceOpenAudio: src.flag("announce_open_audio", "ANNOUNCE_OPEN_AUDIO", true),
    announceTtsEngine: src.name("announce_tts_engine", "ANNOUNCE_TTS_ENGINE"),
    announceTtsLanguage: src.name("announce_tts_language", "ANNOUNCE_TTS_LANGUAGE"),
    announceMaxSeconds: src.whole("announce_max_seconds", "ANNOUNCE_MAX_SECONDS", 5, 120, 30),
    announceIpercomDelayMs: src.whole("announce_ipercom_delay", "ANNOUNCE_IPERCOM_DELAY", 0, 15, 5) * 1000,
    go2rtcPorts: {
      api: src.whole("go2rtc_api_port", "GO2RTC_API_PORT", 1, 65535, 1984),
      rtsp: src.whole("go2rtc_rtsp_port", "GO2RTC_RTSP_PORT", 1, 65535, 8554),
      webrtc: src.whole("go2rtc_webrtc_port", "GO2RTC_WEBRTC_PORT", 1, 65535, 8555),
      // Not an option: for a run without host networking, where go2rtc cannot see the LAN address.
      candidateIp: (env.WEBRTC_IP || "").trim() || undefined,
    },
  };
  return { config, problems: [...src.problems, ...mismatches(config)] };
}

/** Options that each pass and do not go together. Nothing is changed for them: the log says what
 *  will not work, and why. */
function mismatches(c: Config): string[] {
  const found: string[] = [];
  if (c.twoWayAudio && !c.video)
    found.push("two_way_audio needs video: true (the microphone rides the camera stream); ignoring it");
  if (c.video) {
    // The API and RTSP are TCP listeners, like the panel's; go2rtc's WebRTC port is opened for TCP
    // and UDP both, so it clashes with either too.
    const ports: [string, number][] = [
      ["go2rtc_api_port", c.go2rtcPorts.api],
      ["go2rtc_rtsp_port", c.go2rtcPorts.rtsp],
      ["go2rtc_webrtc_port", c.go2rtcPorts.webrtc],
      ["the Web UI page's port", INGRESS_PORT],
    ];
    for (let a = 0; a < ports.length; a++)
      for (let b = a + 1; b < ports.length; b++)
        if (ports[a][1] === ports[b][1])
          found.push(
            `${ports[a][0]} and ${ports[b][0]} are both ${ports[a][1]}: only one of the two can open it, ` +
              "so the cameras will not work until they differ",
          );
  }
  return found;
}

/** Whether `url` is something the MQTT client can connect to: a scheme it knows, written out with
 *  its `//`, and a host. A host name with a `%` in it names no host the client can reach (MQTT.js
 *  cuts it there). */
function brokerAddress(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      ["mqtt:", "mqtts:", "tcp:", "tls:", "ssl:", "ws:", "wss:"].includes(u.protocol) &&
      url.toLowerCase().startsWith(`${u.protocol}//`) && // the parser writes the scheme in lower case
      // A `\` is in no address, and the parser reads one in a WebSocket's as a `/`, where optionsBroker
      // cuts the login off at an `@` as written: `ws://me:12\x@host:port/mqtt` was checked as the host
      // `me` and then handed over as `host` (with no port to be had: the add-on ended at every start).
      !url.includes("\\") &&
      // A name or an address, as the parser reads the host: it keeps a `%` or a `;` in it (the first
      // in an mqtt address, the second in a WebSocket's), and no host is called that.
      /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)$/i.test(u.hostname)
    );
  } catch {
    return false;
  }
}

/** The parts of an address brokerAddress passed, as the parser that checked it reads them: what
 *  MQTT.js is handed (supervisor.ts: Broker), so that it parses nothing itself. It used Node's old
 *  parser, which read `ws://127.0.0.1;9001/mqtt` as a host `127.0.0.1` on port `80;9001` and then
 *  threw at the start, every start, and so did `ws://loc%61lhost:9001/mqtt`, which is localhost. */
function brokerParts(address: string): Omit<Broker, "username" | "password"> {
  const u = new URL(address);
  const scheme = u.protocol.slice(0, -1);
  // `tls` is MQTT.js's other name for `ssl` (its connect has the one transport under both names).
  const protocol = (scheme === "tls" ? "ssl" : scheme) as Broker["protocol"];
  const web = protocol === "ws" || protocol === "wss";
  const clientId = u.searchParams.get("clientId");
  return {
    protocol,
    hostname: web ? u.hostname : u.hostname.replace(/^\[(.*)\]$/, "$1"),
    ...(u.port ? { port: Number(u.port) } : {}),
    ...(web ? { path: u.pathname + u.search } : {}),
    ...(clientId ? { clientId } : {}),
  };
}

/** The broker the options name, as the MQTT client is handed it: the parts of the address, read by
 *  the parser that checked it (brokerParts), and the login beside them. MQTT.js read a login in an
 *  address with Node's old parser, which throws on a `%` that starts no escape (a password like
 *  `50%off`: the add-on ended at every start) and splits a password with a `:` in it at the wrong
 *  colon. A login in the address goes before mqtt_username and mqtt_password, as it did when MQTT.js
 *  read it; a part of it that is not percent-encoded is taken as written. */
export function optionsBroker(c: Pick<Config, "mqttUrl" | "mqttUser" | "mqttPass">): Broker | undefined {
  if (!c.mqttUrl) return undefined;
  const { url, login } = splitLogin(c.mqttUrl);
  const colon = login === undefined ? -1 : login.indexOf(":");
  const user = colon < 0 ? login : login!.slice(0, colon);
  const pass = colon < 0 ? undefined : login!.slice(colon + 1);
  return {
    ...brokerParts(url),
    username: user ? decoded(user) : c.mqttUser,
    password: pass ? decoded(pass) : c.mqttPass,
  };
}

/** `scheme://user:password@host...` as the address without `user:password@`, and that login as
 *  written: the authority ends at the first `/`, `?` or `#`, and its login at the last `@` in it,
 *  as the URL parser has it (which re-encodes a login: a `:` in a password would come out `%3A`). */
function splitLogin(address: string): { url: string; login?: string } {
  const start = address.indexOf("//") + 2;
  const rest = address.slice(start);
  const end = rest.search(/[/?#]/);
  const at = (end < 0 ? rest : rest.slice(0, end)).lastIndexOf("@");
  return at < 0 ? { url: address } : { url: address.slice(0, start) + rest.slice(at + 1), login: rest.slice(0, at) };
}

/** A login with its escapes decoded (`%40` is `@`), each run of them on its own: a `%` that starts
 *  no escape, or a run that is no UTF-8, stays as written. */
function decoded(part: string): string {
  return part.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** The options file, parsed. A file that is not there is a run outside Home Assistant, which is
 *  not a problem; one that is there and cannot be read is. */
export function readOptionsFile(
  path: string,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): { options: unknown; problem?: string } {
  let text: string;
  try {
    text = read(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { options: undefined };
    return { options: undefined, problem: `${path} cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"}); using the defaults` };
  }
  try {
    return { options: JSON.parse(text) };
  } catch {
    // (the parser's message quotes the text, which holds the login)
    return { options: undefined, problem: `${path} is not valid JSON; using the defaults` };
  }
}

/** The add-on's configuration: the options, read and checked. A broker they do not name is Home
 *  Assistant's, which the start asks the Supervisor for (supervisor.ts): asked here, once, a
 *  Supervisor that had none at that moment left the add-on without MQTT until it was restarted. */
export function loadConfig(
  path = "/data/options.json",
  env: Env = process.env,
): { config: Config; problems: string[] } {
  const file = readOptionsFile(path);
  const { config, problems } = readOptions(file.options, env);
  if (file.problem) problems.unshift(file.problem);
  return { config, problems };
}
