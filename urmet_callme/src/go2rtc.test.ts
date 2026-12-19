import { test } from "node:test";
import assert from "node:assert/strict";
import { STREAM_SCRIPT, TALK_SCRIPT, go2rtcConfig, micFifo, webrtcListen } from "./go2rtc.js";

const ports = { api: 1984, rtsp: 8554, webrtc: 8555 };

test("go2rtcConfig keeps the LAN hardening keys", () => {
  const cfg = go2rtcConfig(2, 45123, ports);
  // module allowlist: nothing that runs commands or edits config besides exec (pinned below)
  assert.match(cfg, /^app: \{ modules: \[.*"exec".*\] \}$/m);
  for (const bad of ["echo", "ffmpeg", "hass", "onvif", "homekit", "srtp"])
    assert.ok(!cfg.includes(`"${bad}"`), `module ${bad} must not be loaded`);
  // API: on the add-on's own socket and no port (the API port is the filter's, go2rtcGate.ts), and
  // the card + stream pages' paths only
  assert.match(cfg, /^api: \{ listen: "", unix_listen: "\/tmp\/go2rtc-api\.sock", allow_paths: \[.*"\/api\/ws".*\] \}$/m);
  assert.ok(!cfg.includes(":1984"), "go2rtc serves no API port of its own");
  // RTSP: for the helpers on this machine, nobody on the LAN publishes into a stream
  assert.match(cfg, /^rtsp: \{ listen: "127\.0\.0\.1:8554" \}$/m);
  // (/api/webrtc: an offer that only sends made its sender a source of the stream it named)
  for (const bad of ["/api/config", "/api/log", "/api/restart", "/api/exit", "/api/webrtc"])
    assert.ok(!cfg.includes(bad), `${bad} must not be registered`);
  // exec may run only the stream script
  assert.match(cfg, new RegExp(`^exec: \\{ allow_paths: \\["${STREAM_SCRIPT}"\\] \\}$`, "m"));
});

test("go2rtcConfig emits one on-demand stream per camera with the call port", () => {
  const cfg = go2rtcConfig(2, 45123, ports);
  // argv: index, {output} (where the helper publishes), control port
  assert.match(
    cfg,
    /^  urmet_cam_0: "exec:\/app\/stream\.sh 0 \{output\} 45123#starttimeout=60"$/m,
  );
  assert.match(
    cfg,
    /^  urmet_cam_1: "exec:\/app\/stream\.sh 1 \{output\} 45123#starttimeout=60"$/m,
  );
  assert.ok(!cfg.includes("urmet_cam_2"));
  assert.match(cfg, /^rtsp: \{ listen: "127\.0\.0\.1:8554" \}$/m);
  assert.ok(cfg.endsWith("\n"));
});

test("two-way audio adds a backchannel source per camera and allows talk.sh, only when asked", () => {
  // Off: the stream lines and the exec allowlist are exactly the one-way ones (pinned above).
  assert.ok(!go2rtcConfig(2, 45123, ports).includes("talk.sh"));
  assert.ok(!go2rtcConfig(2, 45123, ports, false, []).includes("backchannel"));

  const cfg = go2rtcConfig(2, 45123, ports, false, [micFifo("ipercom"), undefined]);
  // Camera 0: the view source first (go2rtc matches a viewer's video/audio on it and never starts
  // talk.sh), then the backchannel: index, control port, FIFO; A-law 8 kHz, what the browser can send.
  assert.match(
    cfg,
    new RegExp(
      [
        '^  urmet_cam_0:$',
        '^    - "exec:/app/stream\\.sh 0 \\{output\\} 45123#starttimeout=60"$',
        '^    - "exec:/app/talk\\.sh 0 45123 /tmp/urmet_mic_ipercom\\.alaw#backchannel=1#audio=alaw/8000"$',
      ].join("\n"),
      "m",
    ),
  );
  // Camera 1 has no microphone FIFO: its stream stays the single source.
  assert.match(cfg, /^  urmet_cam_1: "exec:\/app\/stream\.sh 1 \{output\} 45123#starttimeout=60"$/m);
  assert.equal(cfg.match(/backchannel=1/g)?.length, 1);
  // exec may now run the two scripts, and still nothing else.
  assert.match(
    cfg,
    new RegExp(`^exec: \\{ allow_paths: \\["${STREAM_SCRIPT}", "${TALK_SCRIPT}"\\] \\}$`, "m"),
  );
});

test("micFifo names only what talk.sh accepts", () => {
  assert.equal(micFifo("ipercom"), "/tmp/urmet_mic_ipercom.alaw");
  // talk.sh takes /tmp/urmet_mic_<[A-Za-z0-9_]+>.alaw and nothing else: a place id can never add a
  // path separator or a dot.
  assert.equal(micFifo("../etc/x y"), "/tmp/urmet_mic____etc_x_y.alaw");
  assert.match(micFifo("12:ab"), /^\/tmp\/urmet_mic_[A-Za-z0-9_]+\.alaw$/);
});

test("go2rtcConfig surfaces exec stderr only in debug", () => {
  assert.ok(!go2rtcConfig(1, 1, ports).includes("log:"));
  assert.match(go2rtcConfig(1, 1, ports, true), /^log: \{ exec: debug \}$/m);
});

test("webrtcListen adds a candidate only in bridge networking", () => {
  assert.equal(webrtcListen(ports), 'webrtc: { listen: ":8555" }');
  assert.equal(
    webrtcListen({ ...ports, candidateIp: "192.168.1.5" }),
    'webrtc: { listen: ":8555", candidates: [ "192.168.1.5:8555" ] }',
  );
});
