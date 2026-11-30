# ha-urmet-callme — developer notes

Unofficial Home Assistant **add-on** (`urmet_callme/`, the whole product) that drives an Urmet CallMe
intercom: door/gate unlock, doorbell events and, opt-in, the entrance cameras. It re-implements the
official app's cloud + SIP client (pure TypeScript) and embeds liblinphone for anything that needs
media (two small C helpers). Not affiliated with Urmet.

## Layout

```
urmet_callme/
  src/            TypeScript control plane (node:test unit tests live beside the modules)
  video-recv/     recv.c (Ipercom camera receiver), station.c (2Voice station helper: door, camera,
                  ring, announcements, microphone on the one call), lpcommon.h / h264tap.h /
                  talkout.h shared; campub.h (the camera publisher) and h264rtp.h are plain C
  stream.sh       go2rtc exec target: hands go2rtc's address for the stream to the control plane
                  (which places the call) and waits; no media passes through it
  talk.sh         go2rtc backchannel target (two-way audio): asks for open audio, then copies the
                  viewer's microphone (G.711 A-law) into the helper's microphone FIFO
  config.yaml     add-on manifest; version must match package.json and have a CHANGELOG section
  Dockerfile      Ubuntu 24.04 + node 22 + liblinphone + libopus + go2rtc + ffmpeg (announcement
                  clips only), single stage on purpose
  DOCS.md         user documentation (what the add-on exposes and why)
  deploy-local.sh push a working tree to a Home Assistant box as a local add-on
.github/workflows CI (typecheck, tests, build, compile the helpers, version/changelog, shellcheck);
                  images are built only by a v<version> tag
REFACTOR-PLAN.md  the 2026-11 cleanup analysis and its phases
reverse-engineering/  GIT-IGNORED: the official apps, their jadx output and the protocol notes
                  derived from them (Urmet's IP; see its README.md). Never commit, never copy from it.
```

## Modules (`urmet_callme/src`)

| Module | Role |
|---|---|
| `index.ts` | composition root: config, wiring, shutdown, the 25 s maintenance tick |
| `cloud.ts` | Urmet cloud HTTP: login, `sipdata`, `get_my_devices`, unique account creation |
| `urmetCrypto.ts`, `token.ts`, `query.ts` | the `sipdata` cipher, the MESSAGE token, the MESSAGE body |
| `sipClient.ts` | one TLS socket per account: REGISTER, out-of-dialog MESSAGE, inbound INVITE ring-only |
| `callme.ts` | the session: cloud login, instance SIP account, places (updated in place on reconnect), SIP registration; thin by-place-id delegates to the three below |
| `place.ts`, `ipercom.ts`, `doorbell.ts`, `stationDiscovery.ts` | the place model and `familyOf`; the Ipercom gateway MESSAGE protocol (resolve, doors, devices, open, call/cancel), whose door requests also serve 1760 2Voice stations on new firmware (sent to the OUT account); per-place doorbell listeners; the phase-B place the cloud does not list (introduction, census, ring) |
| `twoVoiceStation.ts` | 2Voice: one persistent `station` helper per place; door/gate/ready/announce and, with video, the camera on its single call |
| `video.ts` | Ipercom camera service: shared account B, `recv`, one slot (`holder`) and one explicit call state (`requested` / `live` / `ended`) |
| `cameraPipeline.ts`, `go2rtc.ts`, `helperProtocol.ts` | the shared control endpoint, the check of the address a camera is published to, the FIFOs of announcements and the microphone, the hardened go2rtc config (and, with `two_way_audio`, its backchannel source per stream), the helper stdin/stdout alphabet |
| `announce.ts` | 2Voice announcements (TTS or URL → talk FIFO) |
| `mqtt.ts`, `micSwitch.ts` | MQTT discovery entities and command routing (`publishEntity`); what a viewer's microphone gets on an Ipercom call (the per-camera microphone switches themselves are held by the services, see the rule below) |
| `util.ts`, `proc.ts`, `logger.ts`, `station.ts` | pure helpers, child-process helpers, logging, learned stations |

## Rules that are not obvious from the code

- **Mimic the official app.** Before designing any call/DTMF/media behaviour, read the call site and
  the UI gating in the decompiled Uin (CallMe Five) app and copy it: `reverse-engineering/PROTOCOL-UIN.md`
  is the item-by-item comparison, `reverse-engineering/callme/callme-five-2.3.0/sources/com/urmet/` the
  source. The 4.5.4 app there is the legacy client; use it only for phase-B behaviour.
- **Wire identities are pinned.** `stableUuid` seeds (`urmet-callme:`, `urmet-opendoor:`, `urmet-recv:`)
  are the registrar bindings of the running processes; changing one makes a restart add a binding
  instead of replacing it. The tests pin them.
- **One call per 2Voice station.** The camera call *is* the door call, so one `station` process per
  place owns it and serves door, camera, ring and announcements on it; never spawn a second
  liblinphone process against a 2Voice station.
- **Entity ids are retained MQTT state.** `publishEntity` uids (`urmet_<place>_<door>_<kind>`, …) must
  stay stable across releases; `clearStaleDiscovery` purges ids older builds used.
- **Helper protocol.** The stdin letters and stdout `RESULT`/`RING`/`CAMERA` lines are defined once in
  `helperProtocol.ts` and documented in each helper's usage text; keep them in step.
- **Live audio is never queued.** The microphone path (talk.sh → FIFO → `talkout.h` MicIn) has no
  ffmpeg and drops a backlog instead of playing it late; a clip (announcement) is the opposite, paced
  by the full pipe. Don't route one through the other's FIFO. talk.sh must also never exit quickly:
  go2rtc restarts a backchannel producer immediately, with no back-off.
- **The camera is relayed, not processed.** The official app plays the panel's video and sound as
  two independent RTP streams. The helpers do the same towards go2rtc (`campub.h`): the H.264
  packets go on as received with the panel's timestamps, the decoded sound as Opus, each on its own
  clock, and the browser's WebRTC stack plays them. Never put a muxer, a transcoder or a shared
  timeline back in between: an ffmpeg there held the sound whenever the panel paused its video
  (about 2 s every time the audio of a running call is opened) and released it late. Sound is Opus on purpose:
  go2rtc repacks G.711 into 128 ms packets with timestamps of its own for browsers, which put the
  picture 0.3 s behind the sound (measured; `campub.h` has the numbers).
- **The microphone switch is the call's.** Like the app's microphone button it has no state of its
  own: every camera call (2Voice: every view) starts with it off, it takes "on" only while that
  camera is being viewed, and it goes off with the call, or when a viewer comes anew to a call still
  up (`micGone` in `video.ts` and `twoVoiceStation.ts`, which reports it to MQTT). Do not persist it
  or give it a default of "on": nobody may open a camera and find the microphone live.
- **Ipercom: no re-INVITE in the middle of a view.** The panels seen so far run liblinphone 3.x
  (2017, `belle-sip/1.6.1` in their User-Agent): a changed stream direction restarts ALL their
  streams (measured: no sound for 1.4 s, no video for 2.4 s). So with two-way audio the camera call
  is answered with its audio open (`two_way_audio_open_at_start`, default on) and the microphone is
  muted in the helper. This is a deliberate departure from the Android app, which answers listen-only
  and re-INVITEs; `recv.c` `g_audio_at_answer` has the measurements. Do not "fix" it back.
- **The publish address is go2rtc's own.** It travels go2rtc → stream.sh → `/call` → helper, and
  go2rtc's API is open on the LAN, so each of the three checks that it is `rtsp://127.0.0.1:<the
  embedded go2rtc's port>/<name>`. Keep all three.
- **Versioning.** `config.yaml` and `package.json` versions must match and `CHANGELOG.md` must have a
  `## <version>` section (CI enforces it). Changing options/schema needs a version bump for the
  Supervisor to pick the schema up.

## Build, test, deploy

```bash
cd urmet_callme && npm ci
npm run typecheck   # tsc over src/ including the tests
npm test            # node:test unit tests (src/**/*.test.ts)
npm run build       # dist/ as the image builds it
```

`video-recv/test/mic_test.c` unit-tests the live microphone reader (plain C, Linux FIFO semantics, so
run it in a container: its header has the command; CI runs it). `video-recv/test/h264rtp_test.c`
and `campub_test.c` unit-test the camera relay (which packets go to the viewer; the publisher,
against a stand-in for go2rtc; plain C, the latter needs libopus; same place for the commands, CI
runs them).

The C helpers need `liblinphone-dev` and `libopus-dev` (Ubuntu 24.04); CI compiles them, or use Docker locally:
`docker run --rm -v "$PWD/video-recv:/s" ubuntu:24.04 sh -c 'apt-get update -qq && apt-get install -y -qq build-essential liblinphone-dev libopus-dev >/dev/null && cc -O2 -Wall /s/recv.c -llinphone -lbctoolbox -lbellesip -lmediastreamer -lortp -lopus -o /tmp/recv && cc -O2 -Wall /s/station.c -llinphone -lbctoolbox -lbellesip -lmediastreamer -lortp -lopus -o /tmp/station'`.

Testing on real hardware: `deploy-local.sh` (it detects `/local_apps` vs `/addons`). On the HA Green,
stop the store add-on first (it reclaims the go2rtc ports on every Supervisor restart) and prove the
new image is live by grepping the add-on log for a line only the new code prints; `ha apps update` at
an unchanged version is a no-op, use `ha apps rebuild`.
