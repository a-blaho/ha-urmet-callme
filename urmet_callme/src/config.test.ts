import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import mqtt from "mqtt";
import { loadConfig, optionsBroker, readOptions, readOptionsFile, type Config } from "./config.js";

// The options as the add-on reads them: the file the Supervisor wrote, the environment where there
// is no such file, and what happens to a value neither of them should have handed over.

const DEFAULTS: Config = {
  email: "",
  password: "",
  mqttUrl: undefined,
  mqttUser: undefined,
  mqttPass: undefined,
  logLevel: "info",
  doorbell: true,
  video: false,
  video2voiceAudio: false,
  twoWayAudio: false,
  micOpenAtStart: true,
  door2voiceKeepaliveMs: 4000,
  door2voicePrewarmHoldMs: 15000,
  door2voiceToneAfterAudioMs: 500,
  door2voiceToneMaxWaitMs: 3000,
  door2voiceDtmf: "rfc2833",
  announceOpenAudio: true,
  announceTtsEngine: undefined,
  announceTtsLanguage: undefined,
  announceMaxSeconds: 30,
  announceIpercomDelayMs: 5000,
  go2rtcPorts: { api: 1984, rtsp: 8554, webrtc: 8555, candidateIp: undefined },
};

test("no options and an empty environment: every default, and nothing to say", () => {
  for (const options of [undefined, {}]) {
    assert.deepEqual(readOptions(options, {}), { config: DEFAULTS, problems: [] });
  }
});

test("the options of the Configuration tab, as the Supervisor writes them", () => {
  const { config, problems } = readOptions(
    {
      email: "user@example.com",
      password: "pw",
      doorbell: false,
      video: true,
      video_2voice_audio: true,
      two_way_audio: true,
      two_way_audio_open_at_start: false,
      go2rtc_api_port: 11984,
      go2rtc_rtsp_port: 18554,
      go2rtc_webrtc_port: 18555,
      door_open_2voice_keepalive: 0,
      door_open_2voice_prewarm_hold: 60,
      announce_tts_engine: "  tts.piper ",
      announce_tts_language: "sk",
      announce_open_audio: false,
      announce_max_seconds: 120,
      announce_ipercom_delay: 0,
      log_level: "debug",
      mqtt_url: "mqtts://broker.example:8883",
      mqtt_username: "ha",
      mqtt_password: "secret",
    },
    {},
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(config, {
    email: "user@example.com",
    password: "pw",
    mqttUrl: "mqtts://broker.example:8883",
    mqttUser: "ha",
    mqttPass: "secret",
    logLevel: "debug",
    doorbell: false,
    video: true,
    video2voiceAudio: true,
    twoWayAudio: true,
    micOpenAtStart: false,
    door2voiceKeepaliveMs: 0,
    door2voicePrewarmHoldMs: 60000,
    door2voiceToneAfterAudioMs: 500,
    door2voiceToneMaxWaitMs: 3000,
    door2voiceDtmf: "rfc2833",
    announceOpenAudio: false,
    announceTtsEngine: "tts.piper",
    announceTtsLanguage: "sk",
    announceMaxSeconds: 120,
    announceIpercomDelayMs: 0,
    go2rtcPorts: { api: 11984, rtsp: 18554, webrtc: 18555, candidateIp: undefined },
  } satisfies Config);
});

test("an optional option that is left empty, or null, is one that is not set", () => {
  const { config, problems } = readOptions(
    { announce_tts_engine: "", announce_tts_language: "   ", mqtt_url: "", go2rtc_api_port: null, video: null, log_level: "" },
    {},
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(config, DEFAULTS);
});

test("outside Home Assistant the environment stands in, and an option wins over its variable", () => {
  const env = {
    CALLME_EMAIL: "dev@example.com",
    CALLME_PASSWORD: "devpw",
    MQTT_URL: "mqtt://127.0.0.1:1883",
    MQTT_USERNAME: "u",
    MQTT_PASSWORD: "p",
    LOG_LEVEL: "WARN",
    CALLME_DOORBELL: "false",
    CALLME_VIDEO: "true",
    VIDEO_2VOICE_AUDIO: "true",
    TWO_WAY_AUDIO: "true",
    TWO_WAY_AUDIO_OPEN_AT_START: "false",
    ANNOUNCE_OPEN_AUDIO: "false",
    ANNOUNCE_TTS_ENGINE: "tts.cloud",
    ANNOUNCE_TTS_LANGUAGE: "en",
    ANNOUNCE_MAX_SECONDS: "60",
    ANNOUNCE_IPERCOM_DELAY: "2",
    GO2RTC_API_PORT: "21984",
    GO2RTC_RTSP_PORT: "28554",
    GO2RTC_WEBRTC_PORT: "28555",
    WEBRTC_IP: " 192.0.2.10 ",
  };
  const fromEnv = readOptions(undefined, env);
  assert.deepEqual(fromEnv.problems, []);
  assert.deepEqual(fromEnv.config, {
    ...DEFAULTS,
    email: "dev@example.com",
    password: "devpw",
    mqttUrl: "mqtt://127.0.0.1:1883",
    mqttUser: "u",
    mqttPass: "p",
    logLevel: "warn",
    doorbell: false,
    video: true,
    video2voiceAudio: true,
    twoWayAudio: true,
    micOpenAtStart: false,
    announceOpenAudio: false,
    announceTtsEngine: "tts.cloud",
    announceTtsLanguage: "en",
    announceMaxSeconds: 60,
    announceIpercomDelayMs: 2000,
    go2rtcPorts: { api: 21984, rtsp: 28554, webrtc: 28555, candidateIp: "192.0.2.10" },
  });

  const both = readOptions(
    { email: "user@example.com", video: false, announce_max_seconds: 10, go2rtc_api_port: 1984, log_level: "error" },
    env,
  );
  assert.equal(both.config.email, "user@example.com");
  assert.equal(both.config.video, false, "a false in the options is an answer, not a gap");
  assert.equal(both.config.announceMaxSeconds, 10);
  assert.equal(both.config.go2rtcPorts.api, 1984);
  assert.equal(both.config.logLevel, "error");
  assert.equal(both.config.password, "devpw", "what the options leave out still comes from the environment");
});

test("a value that cannot be used is not used: the default is, and the log is told which option and why", () => {
  const { config, problems } = readOptions(
    {
      doorbell: "no",
      video: 1,
      go2rtc_api_port: 0,
      go2rtc_rtsp_port: 70000,
      go2rtc_webrtc_port: "8555",
      door_open_2voice_keepalive: 2.5,
      door_open_2voice_prewarm_hold: 0,
      announce_max_seconds: 4,
      announce_ipercom_delay: 16,
      log_level: "verbose",
      announce_tts_engine: 7,
    },
    {},
  );
  assert.deepEqual(config, DEFAULTS);
  assert.deepEqual(problems, [
    'log_level: "verbose" is not one of debug, info, warn, error; using info',
    'doorbell: "no" is neither true nor false; using true',
    "video: 1 is neither true nor false; using false",
    "door_open_2voice_keepalive: 2.5 is not a whole number from 0 to 60; using 4",
    "door_open_2voice_prewarm_hold: 0 is not a whole number from 1 to 60; using 15",
    "announce_tts_engine: not text; left out",
    "announce_max_seconds: 4 is not a whole number from 5 to 120; using 30",
    "announce_ipercom_delay: 16 is not a whole number from 0 to 15; using 5",
    "go2rtc_api_port: 0 is not a whole number from 1 to 65535; using 1984",
    "go2rtc_rtsp_port: 70000 is not a whole number from 1 to 65535; using 8554",
    'go2rtc_webrtc_port: "8555" is not a whole number from 1 to 65535; using 8555',
  ]);
});

test("the environment is text nobody checked: a number or a flag in it is read strictly", () => {
  // What Number() would have taken, and a port of NaN is what go2rtc was then started with.
  for (const bad of ["abc", "0x7c0", "1e3", " 1984", "1984.0", "-1", "0", "65536", "99999999999"]) {
    const { config, problems } = readOptions(undefined, { GO2RTC_API_PORT: bad });
    assert.equal(config.go2rtcPorts.api, 1984, bad);
    assert.deepEqual(problems, [`GO2RTC_API_PORT: ${JSON.stringify(bad)} is not a whole number from 1 to 65535; using 1984`]);
  }
  assert.equal(readOptions(undefined, { GO2RTC_API_PORT: "" }).config.go2rtcPorts.api, 1984, "an empty variable is none");
  for (const bad of ["1", "yes", "TRUE", "off"]) {
    const on = readOptions(undefined, { CALLME_VIDEO: bad });
    assert.equal(on.config.video, false, bad);
    assert.deepEqual(on.problems, [`CALLME_VIDEO: ${JSON.stringify(bad)} is neither true nor false; using false`]);
    const off = readOptions(undefined, { CALLME_DOORBELL: bad });
    assert.equal(off.config.doorbell, true, bad);
  }
  assert.deepEqual(readOptions(undefined, { LOG_LEVEL: "loud" }).problems, [
    'LOG_LEVEL: "loud" is not one of debug, info, warn, error; using info',
  ]);
});

test("the login, a password and the broker's address are never shown, whatever is wrong with them", () => {
  const { config, problems } = readOptions(
    { email: ["user@example.com"], password: { secret: "hunter2" }, mqtt_password: 123456, mqtt_url: "broker.example:1883 hunter2" },
    {},
  );
  assert.equal(config.email, "");
  assert.equal(config.password, "");
  assert.equal(config.mqttPass, undefined);
  assert.equal(config.mqttUrl, undefined);
  assert.deepEqual(problems, [
    "email: not text; left out",
    "password: not text; left out",
    "mqtt_url: not an address of a broker (mqtt://host:1883 or mqtts://host:8883); using Home Assistant's broker, if it has one",
    "mqtt_password: not text; left out",
  ]);
  const all = problems.join("\n");
  for (const secret of ["user@example.com", "hunter2", "123456", "broker.example"]) assert.ok(!all.includes(secret), secret);
});

test("a broker's address the MQTT client cannot connect to is not used, so Home Assistant's broker is asked for", () => {
  const read = (mqtt_url: string) => readOptions({ mqtt_url }, {});
  for (const ok of ["mqtt://core-mosquitto:1883", "mqtts://broker.example:8883", "mqtt://user:pw@192.0.2.5", "ws://broker.example:9001/mqtt", "wss://broker.example/mqtt", "MQTT://core-mosquitto:1883", "mqtt://[fd00::1]:1883", "ws://loc%61lhost:9001/mqtt", "mqtt://mqtt_broker:1883"]) {
    assert.deepEqual(read(ok).problems, [], ok);
    assert.equal(read(ok).config.mqttUrl, ok);
  }
  // Blanks around it are no part of it: one in front was refused, so Home Assistant's broker was used.
  assert.deepEqual(read(" mqtt://127.0.0.1:1883 ").problems, []);
  assert.equal(read(" mqtt://127.0.0.1:1883 ").config.mqttUrl, "mqtt://127.0.0.1:1883");
  assert.equal(read("   ").config.mqttUrl, undefined, "only blanks: none named");
  assert.deepEqual(read("   ").problems, []);
  // Without its scheme the client threw at the start, which ended the add-on (at every start), and
  // with a port but no scheme it dialled a host named after the port, so the start waited for ever.
  // A host name with a `%` names no host (MQTT.js cut `core%2Dmosquitto` to `core`), and a special
  // scheme without its `//` is no address as written (the URL parser forgives it, the client does not).
  // A WebSocket's host keeps a `;` (the parser takes it there), and none is called that: MQTT.js
  // read `ws://127.0.0.1;9001/mqtt` as port `80;9001` and threw at every start.
  // A `\` is a `/` to the parser in a WebSocket's address, and was not where the login was cut off:
  // checked as the host `me`, the first was handed over as `host:badport` (the add-on ended at every
  // start), and the second as `evil.example`, another host than the one checked.
  for (const bad of ["core-mosquitto", "core-mosquitto:1883", "192.0.2.5:1883", "http://broker.example", "mqtt://", "not an address", "mqtt://core%2Dmosquitto:1883", "ws:broker.example:9001/mqtt", "ws://127.0.0.1;9001/mqtt", "wss://bro ker.example/mqtt", "ws://me:12\\x@host:badport/mqtt", "wss://me@host\\@evil.example/", "mqtt://user:p\\w@192.0.2.5:1883"]) {
    assert.equal(read(bad).problems.length, 1, bad);
    assert.equal(read(bad).config.mqttUrl, undefined, bad);
  }
  // Taken from the environment, the variable is named.
  assert.deepEqual(readOptions(undefined, { MQTT_URL: "core-mosquitto" }).problems, ["MQTT_URL: not an address of a broker (mqtt://host:1883 or mqtts://host:8883); using Home Assistant's broker, if it has one"]);
});

test("an option that does not pass is replaced by its default, as the log says, whatever the environment holds", () => {
  // The flag took the variable after it had said it used the default; the number and the word did not.
  const flag = readOptions({ video: 1 }, { CALLME_VIDEO: "true" });
  assert.equal(flag.config.video, false);
  assert.deepEqual(flag.problems, ["video: 1 is neither true nor false; using false"]);
  const whole = readOptions({ go2rtc_api_port: "x" }, { GO2RTC_API_PORT: "2000" });
  assert.equal(whole.config.go2rtcPorts.api, 1984);
  assert.deepEqual(whole.problems, ['go2rtc_api_port: "x" is not a whole number from 1 to 65535; using 1984']);
});

test("the broker the options name is handed to the client as the parts of its address, and the login beside them", () => {
  const parts = (mqttUrl: string, mqttUser?: string, mqttPass?: string) => optionsBroker({ mqttUrl, mqttUser, mqttPass });
  const at = { protocol: "mqtt", hostname: "192.0.2.5" } as const;
  assert.equal(optionsBroker({ mqttUrl: undefined }), undefined, "none named: Home Assistant's is asked for");
  // A `%` that starts no escape is part of the password (MQTT.js threw on it, at every start); a `:`
  // in the password is the password's (MQTT.js split at the last one); an escape is decoded.
  assert.deepEqual(parts("mqtt://ha:50%off@192.0.2.5:1883"), { ...at, port: 1883, username: "ha", password: "50%off" });
  assert.deepEqual(parts("mqtt://us%zz@192.0.2.5"), { ...at, username: "us%zz", password: undefined });
  assert.deepEqual(parts("mqtt://user:pa:ss@192.0.2.5:1883"), { ...at, port: 1883, username: "user", password: "pa:ss" });
  assert.deepEqual(parts("mqtts://us%40er:p%40ss@broker.example:8883"), { protocol: "mqtts", hostname: "broker.example", port: 8883, username: "us@er", password: "p@ss" });
  assert.deepEqual(parts("mqtt://a@b:c@192.0.2.5:1883"), { ...at, port: 1883, username: "a@b", password: "c" }, "the login ends at the last @");
  assert.deepEqual(parts("mqtt://u:p%C3%A9%%41@192.0.2.5"), { ...at, username: "u", password: "p\u00e9%A" }, "each run of escapes on its own");
  // A WebSocket's path and query go with it, and its host as the parser reads it: an escape decoded,
  // an IPv6 address in its brackets (MQTT.js writes the address out); the other protocols' without
  // them (it hands those to the socket). No port: the protocol's own. `tls` is MQTT.js's `ssl`.
  assert.deepEqual(parts("ws://user:pw@broker.example:9001/mqtt?x=1"), { protocol: "ws", hostname: "broker.example", port: 9001, path: "/mqtt?x=1", username: "user", password: "pw" });
  assert.deepEqual(parts("wss://broker.example"), { protocol: "wss", hostname: "broker.example", path: "/", username: undefined, password: undefined });
  assert.deepEqual(parts("ws://loc%61lhost:9001/mqtt"), { protocol: "ws", hostname: "localhost", port: 9001, path: "/mqtt", username: undefined, password: undefined });
  assert.equal(parts("ws://[fd00::1]:9001/mqtt")?.hostname, "[fd00::1]");
  assert.deepEqual(parts("mqtt://[fd00::1]:1883"), { ...at, hostname: "fd00::1", port: 1883, username: undefined, password: undefined });
  assert.equal(parts("tls://broker.example:8883")?.protocol, "ssl");
  assert.deepEqual(parts("MQTT://user:pw@192.0.2.5"), { ...at, username: "user", password: "pw" });
  // A client id in the query, which MQTT.js took from an address, is still taken.
  assert.deepEqual(parts("mqtt://192.0.2.5?clientId=hall"), { ...at, clientId: "hall", username: undefined, password: undefined });
  // A login in the address goes before the options' own; what it lacks, they give.
  assert.deepEqual(parts("mqtt://user:pw@192.0.2.5", "other", "secret"), { ...at, username: "user", password: "pw" });
  assert.deepEqual(parts("mqtt://user@192.0.2.5", "other", "secret"), { ...at, username: "user", password: "secret" });
  assert.deepEqual(parts("mqtt://192.0.2.5:1883", "other", "secret"), { ...at, port: 1883, username: "other", password: "secret" });
});

test("MQTT.js takes those parts as they are: no URIError, the password whole", async () => {
  // The real client, against a port where nothing listens (it is told to try once).
  const broker = optionsBroker({ mqttUrl: "mqtt://ha:50%o:ff@127.0.0.1:1" })!;
  const client = mqtt.connect({ ...broker, reconnectPeriod: 0, connectTimeout: 1000 });
  client.on("error", () => {});
  try {
    assert.equal(client.options.hostname, "127.0.0.1");
    assert.equal(client.options.port, 1);
    assert.equal(client.options.username, "ha");
    assert.equal(client.options.password, "50%o:ff");
  } finally {
    client.end(true);
  }
});

test("options that do not go together are named, and left as they are", () => {
  const mic = readOptions({ two_way_audio: true }, {});
  assert.equal(mic.config.twoWayAudio, true);
  assert.deepEqual(mic.problems, ["two_way_audio needs video: true (the microphone rides the camera stream); ignoring it"]);
  assert.deepEqual(readOptions({ two_way_audio: true, video: true }, {}).problems, []);

  const clash = readOptions({ video: true, go2rtc_api_port: 8554, go2rtc_webrtc_port: 8098 }, {});
  assert.deepEqual(clash.problems, [
    "go2rtc_api_port and go2rtc_rtsp_port are both 8554: only one of the two can open it, so the cameras will not work until they differ",
    "go2rtc_webrtc_port and the Web UI page's port are both 8098: only one of the two can open it, so the cameras will not work until they differ",
  ]);
  // Without video go2rtc is not started, so its ports are nobody's business.
  assert.deepEqual(readOptions({ go2rtc_api_port: 8554 }, {}).problems, []);
});

test("options that are not a list of settings at all", () => {
  for (const odd of [[], "text", 5, true]) {
    const { config, problems } = readOptions(odd, {});
    assert.deepEqual(config, DEFAULTS);
    assert.deepEqual(problems, ["the options are not a list of settings; using the defaults"]);
  }
  assert.deepEqual(readOptions(null, {}).problems, ["the options are not a list of settings; using the defaults"]);
});

test("the options file: not there is a run outside Home Assistant; there and unreadable is said", () => {
  const missing = () => {
    throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
  };
  assert.deepEqual(readOptionsFile("/data/options.json", missing), { options: undefined });
  const denied = () => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  };
  assert.deepEqual(readOptionsFile("/data/options.json", denied), {
    options: undefined,
    problem: "/data/options.json cannot be read (EACCES); using the defaults",
  });
  // The parser quotes what it choked on, and that text holds the login: its message is not passed on.
  const broken = readOptionsFile("/data/options.json", () => '{"email": "user@example.com", "password": "hunter2",');
  assert.deepEqual(broken, { options: undefined, problem: "/data/options.json is not valid JSON; using the defaults" });
  assert.deepEqual(readOptionsFile("/data/options.json", () => '{"video": true}'), { options: { video: true } });
});

test("loadConfig(): a broker's address that cannot be used is left out, and the Supervisor is not asked here", (t) => {
  // Home Assistant's broker is the start's to ask for, until there is one (supervisor.ts, index.ts):
  // asked here, once, a Supervisor that had none at that moment left the add-on without MQTT.
  const asked = t.mock.method(globalThis, "fetch", async () => assert.fail("the options do not ask the Supervisor"));
  const { config, problems } = loadConfig("/nonexistent/urmet-options.json", {
    SUPERVISOR_SOCKET: "/run/supervisor/api/supervisor.sock",
    SUPERVISOR_TOKEN: "token",
    MQTT_URL: "core-mosquitto",
  });
  assert.deepEqual(problems, [
    "MQTT_URL: not an address of a broker (mqtt://host:1883 or mqtts://host:8883); using Home Assistant's broker, if it has one",
  ]);
  assert.equal(config.mqttUrl, undefined);
  assert.equal(asked.mock.callCount(), 0);
});

test("loadConfig(): a file that is not there and no Supervisor: the environment and the defaults, no broker", () => {
  const { config, problems } = loadConfig("/nonexistent/urmet-options.json", { CALLME_EMAIL: "dev@example.com" });
  assert.deepEqual(problems, []);
  assert.deepEqual(config, { ...DEFAULTS, email: "dev@example.com" });
});

test("the add-on's schema and this reader agree: every option in config.yaml is read here, within the same bounds", () => {
  // The schema is what the Supervisor checks the Configuration tab against; the reader checks the
  // same values again for a source the Supervisor never saw. A bound changed in one place only, or
  // an option added to the schema and never read, shows here.
  const yaml = readFileSync(new URL("../config.yaml", import.meta.url), "utf8");
  const schema = [...yaml.slice(yaml.indexOf("\nschema:\n")).matchAll(/^  (\w+): "?([^"\n]+?)"?$/gm)].map((m) => [m[1], m[2]]);
  assert.ok(schema.length >= 20, `the schema was not found in config.yaml (${schema.length} entries)`);
  const about = (key: string, value: unknown) => readOptions({ [key]: value }, {}).problems.filter((p) => p.startsWith(`${key}:`));
  for (const [key, type] of schema) {
    const int = /^int\((\d+),(\d+)\)\??$/.exec(type);
    const list = /^list\(([^)]+)\)\??$/.exec(type);
    if (int) {
      const [min, max] = [Number(int[1]), Number(int[2])];
      assert.deepEqual(about(key, min), [], `${key}: ${min} is in the schema's range`);
      assert.deepEqual(about(key, max), [], `${key}: ${max} is in the schema's range`);
      assert.equal(about(key, min - 1).length, 1, `${key}: ${min - 1} is below the schema's range`);
      assert.equal(about(key, max + 1).length, 1, `${key}: ${max + 1} is above the schema's range`);
    } else if (list) {
      for (const word of list[1].split("|")) assert.deepEqual(about(key, word), [], `${key}: ${word}`);
      assert.equal(about(key, "none of them").length, 1, key);
    } else if (/^bool\??$/.test(type)) {
      assert.deepEqual(about(key, true), [], key);
      assert.equal(about(key, "true").length, 1, `${key} takes true and false only`);
    } else if (/^(str|password)\??$/.test(type)) {
      assert.equal(about(key, 5).length, 1, `${key} takes text only`);
    } else {
      assert.fail(`${key}: a kind of option this test does not know (${type})`);
    }
  }
});
