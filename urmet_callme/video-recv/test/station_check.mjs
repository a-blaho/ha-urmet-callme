// SPDX-License-Identifier: GPL-3.0-or-later
//
// station_check.mjs - the compiled 2Voice helper (station.c) through whole calls, with standin.mjs
// playing everything it talks to: Urmet's SIP server, the station it calls and that rings it, the
// station's camera, go2rtc's end of the camera stream. What is checked is what the control plane
// and the station can see of it: each command on its standard input (src/helperProtocol.ts), the
// calls it places for them and what it says in them (the headers, the offer, the tones and their
// order), and each machine line on its standard output.
//
// THE TONES are listened for where the helper sends them: in the call's sound, as RFC 2833 events
// (encrypted on a call it placed), which is what every release has sent and what stations have
// been seen to act on. The first step also holds that none goes as a request inside the call (SIP
// INFO, which is how the official apps send theirs, lpcommon.h has the whole of it): a helper that
// starts sending both has changed what a station gets for every press.
//
//   node station_check.mjs <station> <certificate> <key>   (helpers_check.sh makes those and runs this)
//
// ECHO=1 prints the SIP requests and every line of the helper as they come, TRACE=1 adds
// liblinphone's own trace to those lines, KEEP_GOING=1 runs the steps after a failed one too (each
// starts from no call). The helper's waits are
// set short here (its environment below); the one that is not adjustable, the 20 s a call may take to
// come up, is the last step.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Helper, Media, Registrar, Viewer, helpers, panelOffer, pause, readSdp, stationAnswer, until } from "./standin.mjs";

const [stationPath, certPath, keyPath] = process.argv.slice(2);
if (!keyPath) {
  console.error("usage: node station_check.mjs <station> <certificate> <key>");
  process.exit(2);
}
const echo = !!process.env.ECHO;
const KEEP = 1200; // ms a call is kept up after its last use (STATION_KEEPALIVE_MS)
const HOLD = 1500; // ms a pre-warmed call is held (STATION_PREWARM_HOLD_MS)
const IDLE = 2; // s without a viewer after which the picture stops (10 in the add-on)
const GAP = 300; // ms from a call's media to its first '3', and from a '3' to the '4' after it (1500)
const REDIAL = 400; // ms before a call is placed again (2500 in the add-on)
const SWAP = 900; // ms after a '3' in which no tone goes out: the app's swap pause (3000)
const TALK_START = 3000; // ms an announcement's clip may take to start once its call is up
const MAC = "001122334455";

const dir = mkdtempSync(join(tmpdir(), "station-check-"));
const clipFifo = join(dir, "talk.pcm");
execFileSync("mkfifo", [clipFifo]);

const reg = new Registrar({
  cert: readFileSync(certPath),
  key: readFileSync(keyPath),
  trace: echo ? (s) => console.log(`    sip ${s}`) : undefined,
});
await reg.listen();
const viewer = await Viewer.open();
const media = await Media.open();
/** A helper for the place whose channel account is `account`, as the control plane starts it. */
const start = (account, extra = {}) =>
  new Helper(
    stationPath,
    [account, "pw", "sip:station@localhost"],
    {
      SIP_REALM: "localhost",
      STATION_DATA_DIR: join(dir, account) + "/",
      STATION_KEEPALIVE_MS: String(KEEP),
      STATION_PREWARM_HOLD_MS: String(HOLD),
      STATION_IDLE_SECONDS: String(IDLE),
      STATION_AUDIO_IN: clipFifo,
      STATION_TALK_DTMF: "4",
      STATION_TALK_START_MS: String(TALK_START),
      STATION_ANSWER_RING: "1",
      STATION_SWITCH_GAP_MS: String(GAP),
      STATION_REDIAL_DELAY_MS: String(REDIAL),
      STATION_SWAP_DEBOUNCE_MS: String(SWAP),
      STATION_VIDEO: "1",
      STATION_DEBUG: "1",
      ...(process.env.TRACE ? { STATION_TRACE: "1" } : {}),
      ...extra,
    },
    { echo },
  );

let failed = 0;
const step = async (name, fn) => {
  const t0 = Date.now();
  try {
    await fn();
    console.log(`ok    ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}: ${e.message}`);
    if (!process.env.KEEP_GOING) throw e;
    // the steps after it, for a look at all of them: from no call, as each of them expects
    for (const h of [st, stb, sto]) if (h && !h.exit) h.say("H");
    media.stop();
    await pause(2500);
    reg.placed.length = 0;
  }
};
const check = (cond, what) => {
  if (!cond) throw new Error(what);
};
/** The call the helper places next, checked to be the kind it should be: what it tells the station
 *  about itself and what it offers. Not answered yet. */
const placed = async (kind, mac) => {
  const c = await reg.nextPlaced();
  const o = readSdp(c.offer);
  const says = `auto_insertion=${c.header("auto_insertion")} mac=${c.header("mac")}`;
  const offers = `audio ${o.audio?.dir}, video ${o.video && o.video.port ? o.video.dir : "none"}`;
  check(c.to === "station", `the helper called ${c.to}`);
  check(c.header("mac") === mac, `a call to ${mac ? "a phase-B" : "a cloud-listed"} station said: ${says}`);
  if (kind === "door") {
    check(c.header("auto_insertion") === (mac ? undefined : "true"), `a door call said: ${says}`);
    check(offers === (mac ? "audio sendrecv, video none" : "audio sendrecv, video recvonly"), `a door call offered ${offers}`);
  } else {
    check(c.header("auto_insertion") === undefined, `a camera call said: ${says}`);
    check(offers === "audio sendrecv, video recvonly", `a camera call offered ${offers}`);
  }
  return c;
};
/** The station answers a call: its sound and its camera are here from now on, and so the tones. */
const answer = async (c) => {
  const sdp = stationAnswer(c.offer, media.audioPort, media.videoPort);
  if (echo) for (const [whose, text] of [["the helper's offer", c.offer], ["the station's answer", sdp]]) console.log(`    ${whose}:\n${text.trim().replace(/\r/g, "").replace(/^/gm, "      ")}`);
  media.hear(readSdp(c.offer).audio);
  await c.accept(sdp);
};
/** ...placed and answered: the call is up. */
const up = async (kind, mac) => {
  const c = await placed(kind, mac);
  await answer(c);
  return c;
};
/** The tones the helper has sent in the sound of the call that was answered last: "134". */
const tones = () => media.tones();
/** ...are exactly `want`: waited for, since a tone is in the sound a moment after the helper has
 *  said that it sent it. */
const sounded = async (want, ms = 10000) => {
  await until(() => tones().length >= want.length, ms, () => `the tone(s) "${want}" from the helper (${media.heard()})`);
  check(tones() === want, `the tones were "${tones()}", not "${want}"`);
};
/** The station's camera on a call the helper placed: pictures to where the helper listens. */
const picture = (c) => media.play(readSdp(c.offer).video);
/** A clip for an announcement: `seconds` of silence into the FIFO the helper reads (s16le, 8 kHz).
 *  By a process of its own: opening a FIFO blocks until the other end has it open. */
const playClip = (seconds) =>
  spawn("sh", ["-c", `head -c ${Math.round(seconds * 16000)} /dev/zero > "${clipFifo}"`], { stdio: "ignore" });
const none = async (ms, what) => {
  await pause(ms);
  check(reg.placed.length === 0, what);
};

const st = start("chan"); // a cloud-listed station (a 1760: door calls with auto_insertion)
let stb; // a phase-B station (a 1083/58A: every call with its MAC)
let sto; // a station that only receives calls (the cloud lists its place so)
try {
  await step("the channel account registers, and the helper waits for commands", async () => {
    await reg.registered("chan");
    await st.expect(`[station] registered (keep-alive ${KEEP} ms), waiting for commands on stdin`);
  });

  await step("a door press with no call up: the door call, the tone once its media runs, RESULT 1 ok; the call ends after the keep-alive", async () => {
    st.say("1");
    const c = await up("door");
    await sounded("1");
    await st.expect("RESULT 1 ok");
    await pause(300);
    check(c.infoTones() === "", `the tone also went as a request inside the call: "${c.infoTones()}"`);
    const t0 = Date.now();
    await st.expect("[station] keep-alive idle -> hanging up", KEEP + 4000);
    check(Date.now() - t0 > KEEP - 400, `the call was ended ${Date.now() - t0} ms after the tone`);
    await c.sent("BYE");
  });

  await step("on a call that is up a press goes out at once, on that call; H hangs up at once", async () => {
    st.say("1");
    const c = await up("door");
    await st.expect("RESULT 1 ok");
    st.say("2");
    await st.expect("RESULT 2 ok", 1000);
    await sounded("12");
    await none(0, "a second call was placed for a press on a call that is up");
    st.say("H");
    await st.expect("[station] release requested -> hanging up", 1000);
    await c.sent("BYE");
  });

  await step("presses made while the call is set up wait for its media and go out in their order", async () => {
    st.say("2");
    st.say("1");
    const c = await placed("door");
    await none(400, "a second call was placed for a press during the first one's set-up");
    await answer(c);
    await st.expect("RESULT 2 ok");
    await st.expect("RESULT 1 ok");
    await sounded("21");
    st.say("H");
    await c.sent("BYE");
  });

  await step("a call the station refuses fails the press: RESULT 1 fail and why, and nothing is tried again", async () => {
    st.say("1");
    const c = await placed("door");
    c.refuse(486, "Busy Here");
    await st.expect("RESULT 1 fail (the station ended the call)");
    await none(REDIAL * 3, "the call was placed again after the station refused it");
  });

  await step("what the station says in a refusal stays in the log line that names it, line breaks and all: the press gets one answer", async () => {
    // belle-sip takes a bare line feed in a reason phrase, and what followed one began a line of its
    // own, where the control plane reads the answers to presses: this one answered the press "ok".
    const from = st.lines.length;
    st.say("1");
    const c = await placed("door");
    c.refuse(486, "Busy\nRESULT 1 ok\nHere\rRESULT 1 ok\rnow");
    await st.expect("RESULT 1 fail (the station ended the call)");
    const said = st.lines.slice(from);
    const answers = said.filter((l) => l.startsWith("RESULT"));
    check(answers.length === 1, `the press got ${answers.length} answers: ${answers.join(" | ")}`);
    check(
      said.some((l) => l.startsWith("[station] call error: 486 Busy RESULT 1 ok Here RESULT 1 ok now")),
      "the refusal's reason is not one log line",
    );
    check(!said.some((l) => l.includes("\r")), "a carriage return reached a line");
    await none(REDIAL * 3, "the call was placed again after the station refused it");
  });

  await step("W opens the call ahead of a press: with video on it is the camera call, no tone; a press rides it; it ends after the hold", async () => {
    st.say("W");
    const c = await up("camera");
    // The station's own sound, as a real one sends it once the panel is connected: the first door
    // or gate tone of a call waits for it (door_open_2voice_tone_after_audio), and for up to
    // door_open_2voice_tone_max_wait without it.
    media.sound(readSdp(c.offer).audio);
    await st.expect(/^\[station\] pre-warm: opening the camera call/);
    st.say("W");
    await st.expect("[station] pre-warm: a call is already up");
    await pause(300);
    check(tones() === "", `a pre-warm sent "${tones()}"`);
    st.say("1");
    await st.expect("RESULT 1 ok", 1000);
    await sounded("1");
    await st.expect("[station] keep-alive idle -> hanging up", HOLD + KEEP + 4000);
    await c.sent("BYE");
    media.stop();
  });

  await step("V: CAMERA ok, the camera call, and nothing to hear while it rings; CAMERA live at its first keyframe, the picture and the station's sound at the viewer; a viewer who comes anew gets the same call, from a keyframe; CAMERA end when nobody watches, then the call ends", async () => {
    st.say(`V ${viewer.address("cam0")}`);
    await st.expect("CAMERA ok");
    const c = await placed("camera");
    // The viewer is connected before the station answers. What a phone plays to its owner meanwhile
    // (a ringback tone, the beeps for the call before this one) is not the entrance's sound.
    c.rings();
    await until(() => viewer.stream("cam0"), 5000, "the publisher at the viewer's address");
    await pause(500);
    const early = viewer.stream("cam0").audio;
    check(early === 0, `the viewer got ${early} packets of sound before the station answered: the library's own tones`);
    await answer(c);
    picture(c);
    media.sound(readSdp(c.offer).audio);
    await st.expect("CAMERA live", 15000);
    await until(() => viewer.stream("cam0")?.video > 3, 5000, "video packets at the viewer");
    await until(() => viewer.stream("cam0")?.audio > 10, 5000, "the station's sound at the viewer");
    // The viewer comes anew (go2rtc starts the stream again, at another address) while the picture
    // runs. The pictures are held until the publisher is there, so that the first one it gets is
    // the one after a keyframe: handed on as it comes, that is the middle of a picture.
    await media.afterKeyframe({ hold: true });
    st.say(`V ${viewer.address("cam0b")}`);
    await st.expect("CAMERA ok", 1000);
    await until(() => viewer.stream("cam0b"), 5000, "the publisher at the new address");
    media.go();
    await st.expect("CAMERA live", 15000);
    await until(() => viewer.stream("cam0b")?.video > 3, 5000, "video packets at the new address");
    await until(() => viewer.stream("cam0b")?.audio > 10, 5000, "the station's sound at the new address");
    const first = viewer.stream("cam0b").first;
    check(first === 7, `the viewer who came to a running picture got it from its middle (the first packet's NAL type is ${first})`);
    check(!viewer.stream("cam0"), "the first address is still being published to");
    await none(0, "a second call was placed for the viewer who came anew");
    viewer.leave("cam0b");
    await st.expect("CAMERA end", (IDLE + 6) * 1000);
    await st.expect("[station] keep-alive idle -> hanging up", KEEP + 4000);
    await c.sent("BYE");
    media.stop();
  });

  await step("V on a door call that is up shows that call (a cloud-listed station sends its picture on it), from a keyframe; H ends the picture and the call", async () => {
    st.say("1");
    const c = await up("door");
    await st.expect("RESULT 1 ok");
    picture(c); // the station's picture runs from the call's start, and nobody takes it yet
    await pause(300);
    await media.afterKeyframe();
    st.say(`V ${viewer.address("cam1")}`);
    await st.expect("CAMERA ok", 1000);
    await none(0, "a camera call was placed next to the door call");
    await st.expect("CAMERA live", 15000);
    await until(() => viewer.stream("cam1")?.video > 3, 5000, "video packets at the viewer");
    const first = viewer.stream("cam1").first;
    check(first === 7, `the viewer who came to a running picture got it from its middle (the first packet's NAL type is ${first})`);
    st.say("H");
    await st.expect("CAMERA end", 1000);
    await c.sent("BYE");
    media.stop();
  });

  await step("N on the camera call sends one '3': RESULT N ok. In the swap pause after it a press, a further N and another press wait, and go out in that order", async () => {
    const from = st.lines.length;
    st.say(`V ${viewer.address("cam2")}`);
    await st.expect("CAMERA ok");
    const c = await up("camera");
    await st.expect(/^\[station\] media up/);
    const upAt = Date.now();
    st.say("N");
    await st.expect("RESULT N ok", GAP + 1000);
    check(Date.now() - upAt > GAP - 100, `a '3' went out ${Date.now() - upAt} ms after the call's media: a call takes none in its first moments`);
    const t0 = Date.now();
    await sounded("3");
    // The call before this one had a picture, and this one has sent none yet: what the helper knew
    // of that one is not this one's.
    check(!st.lines.slice(from).includes("CAMERA live"), "CAMERA live was said of a call that has sent no picture");
    await c.sent("INFO", 3000); // ...and it is asked for: a keyframe request inside the call
    picture(c); // a viewer who gets something is there for the rest of this
    st.say("1");
    st.say("N");
    st.say("2");
    await pause(SWAP / 2);
    check(tones() === "3", `inside the swap pause went out: "${tones()}"`);
    await st.expect("RESULT 1 ok", SWAP + 2000); // made before the switch: for the entrance shown then
    check(Date.now() - t0 > SWAP - 100, `the press went out ${Date.now() - t0} ms after the '3'`);
    await st.expect("RESULT N ok", 2000);
    const t1 = Date.now();
    await sounded("313");
    await st.expect("RESULT 2 ok", SWAP + 2000); // after the second '3''s own pause, for the entrance now shown
    check(Date.now() - t1 > SWAP - 100, `the second press went out ${Date.now() - t1} ms after the second '3'`);
    await sounded("3132");
    check(st.lines.slice(from).includes("CAMERA live"), "the picture that came was not reported: no CAMERA live");
    check(!st.lines.slice(from).includes("CAMERA end"), "the camera was reported off while it was watched");
    st.say("H");
    await st.expect("CAMERA end");
    await c.sent("BYE");
    media.stop();
  });

  await step("N with the audio open re-dials: BYE, the camera call again, the '3' before the audio is opened again, RESULT N ok; the next N two '3's; the camera stays on", async () => {
    const from = st.lines.length;
    st.say(`V ${viewer.address("cam3")}`);
    await st.expect("CAMERA ok");
    const c = await up("camera");
    picture(c);
    st.say("M"); // the viewer's microphone: the call's audio is opened, and wanted open from here on
    await sounded("4");
    st.say("N");
    await c.sent("BYE");
    const t0 = Date.now();
    const again = await up("camera");
    check(Date.now() - t0 > REDIAL - 200, `the call was placed again ${Date.now() - t0} ms after its end`);
    picture(again);
    await st.expect("RESULT N ok", GAP + SWAP + 3000);
    await sounded("34"); // the '3' while the audio is closed, then the audio for the microphone again
    // The station now shows its second panel; the next switch is to the third, and a call starts on
    // the first: two '3's on the call that is placed for it, of which the second answers.
    st.say("N");
    await again.sent("BYE");
    const third = await up("camera");
    picture(third);
    await st.expect("RESULT N ok", GAP + SWAP + 3000);
    await sounded("334");
    check(!st.lines.slice(from).includes("CAMERA end"), "the camera was reported off across the re-dials");
    st.say("H");
    await st.expect("CAMERA end");
    await third.sent("BYE");
    media.stop();
  });

  await step("N with no call up fails, and says why", async () => {
    st.say("N");
    await st.expect("RESULT N fail (no call up)", 1000);
  });

  await step("T: a door call for the clip, the open-audio tone, the clip (it starts late and plays past the wait for it: a clip that plays holds the call), then the keep-alive", async () => {
    st.say("T");
    const c = await up("door");
    await sounded("4");
    await st.expect(/^\[station\] announce: call ready \d+ ms after the request; waiting for the clip/);
    await pause(TALK_START - 1000);
    const t0 = Date.now();
    playClip(2);
    await st.expect(/^\[station\] announce: done; holding the call/, 15000);
    check(Date.now() - t0 > 1500, `the clip was over ${Date.now() - t0} ms after its start`);
    check(!c.seen.some((m) => m.method === "BYE"), "the call was ended while its clip played");
    await st.expect("[station] keep-alive idle -> hanging up", KEEP + 4000);
    await c.sent("BYE");
  });

  await step("T whose clip does not come lets the call go after its wait", async () => {
    st.say("T");
    const c = await up("door");
    await st.expect(/^\[station\] announce: no audio arrived within 3s of the call coming up; releasing the hold/, TALK_START + 4000);
    await st.expect("[station] keep-alive idle -> hanging up", KEEP + 4000);
    await c.sent("BYE");
  });

  await step("M on a call that is up opens its audio ('4'); with no call and no ring it is ignored", async () => {
    st.say("M");
    await st.expect("[station] microphone: requested with no call up -> ignored", 1000);
    st.say(`V ${viewer.address("cam4")}`);
    await st.expect("CAMERA ok");
    const c = await up("camera");
    await st.expect(/^\[station\] media up/);
    await pause(300);
    check(tones() === "", `a camera call's audio was opened unasked: "${tones()}"`);
    st.say("M");
    await sounded("4");
    st.say("Q");
    await st.expect("[station] microphone: switched off -> discarding its audio", 1000);
    st.say("H");
    await c.sent("BYE");
  });

  await step("a call placed again that the station declines is tried again after a longer wait, twice; the viewer, who gets nothing meanwhile, is not given up", async () => {
    const from = st.lines.length;
    st.say(`V ${viewer.address("cam6")}`);
    await st.expect("CAMERA ok");
    const c = await up("camera");
    picture(c);
    await st.expect("CAMERA live", 15000);
    st.say("M");
    await sounded("4");
    st.say("N");
    await c.sent("BYE");
    media.stop(); // a station sends nothing while no call is up
    const t0 = Date.now();
    await pause(200);
    const heard = viewer.stream("cam6").audio; // what the call that is over still had on its way
    const first = await placed("camera");
    first.refuse(486, "Busy Here");
    const second = await placed("camera");
    check(Date.now() - t0 > 3 * REDIAL - 300, `the second try came ${Date.now() - t0} ms after the call's end`);
    second.refuse(486, "Busy Here");
    const third = await placed("camera");
    // The viewer is connected all the while: what a phone plays to its owner for a call that ends
    // (two beeps) or is refused (a busy tone) is not for them.
    const more = viewer.stream("cam6").audio - heard;
    check(more === 0, `the viewer got ${more} packets of sound while no call was up: the library's own tones for a call that ends or is refused`);
    await answer(third);
    check(Date.now() - t0 > IDLE * 1000, `the tries took ${Date.now() - t0} ms, no longer than the idle time: this step shows nothing`);
    picture(third);
    await st.expect("RESULT N ok", GAP + SWAP + 3000);
    await sounded("34");
    check(!st.lines.slice(from).includes("CAMERA end"), "the camera was reported off while its call was being placed again");
    st.say("H");
    await st.expect("CAMERA end");
    await third.sent("BYE");
    media.stop();
  });

  await step("a ring that is over before the helper has looked at it is not held", async () => {
    const from = st.lines.length;
    // the INVITE and its CANCEL reach the helper together: it finds the ring over at its first look
    const ring = await reg.invite("chan", "station", panelOffer(media.audioPort, media.videoPort), { givenUp: true });
    const res = await ring.gone;
    check(res.status === 487, `the ring that was given up was answered ${res.status}`);
    await pause(400);
    const said = (what) => st.lines.slice(from).filter((l) => l === what).length;
    check(!said("RING held"), `a ring that was over was held: RING held ${said("RING held")}x, RING gone ${said("RING gone")}x`);
    st.say("1"); // ...and a press places a call of the helper's own
    const c = await up("door");
    await st.expect("RESULT 1 ok");
    st.say("H");
    await c.sent("BYE");
  });

  await step("a doorbell ring is held unanswered (RING held) and ends with RING gone; a second ring meanwhile is declined", async () => {
    const ring = await reg.invite("chan", "station", panelOffer(media.audioPort, media.videoPort));
    await st.expect("RING held");
    await pause(300);
    check(!ring.final, `the ring was answered ${ring.final?.status}`);
    const second = await reg.invite("chan", "station2", panelOffer(media.audioPort, media.videoPort));
    const declined = await second.answered();
    check(declined.status === 486, `a second ring was answered ${declined.status}`);
    await pause(200);
    check(!ring.final && !st.printed("RING gone"), "the held ring did not outlast the second one");
    const res = await ring.cancel();
    check(res.status === 487, `the ring that was given up was answered ${res.status}`);
    await st.expect("RING gone");
  });

  await step("a press during a ring answers the ring and sends the tone on it: no call of the helper's own", async () => {
    const ring = await reg.invite("chan", "station", panelOffer(media.audioPort, media.videoPort));
    await st.expect("RING held");
    st.say("1");
    const res = await ring.answered();
    check(res.status === 200, `the ring was answered ${res.status}`);
    media.hear(ring.answer.audio); // the ring's sound: the station offered it plain, and so it is
    await sounded("1");
    await st.expect("RESULT 1 ok");
    await none(0, "a call was placed although the station was ringing");
    await ring.sent("BYE", KEEP + 5000);
    await st.expect("RING gone");
  });

  await step("V during a ring shows the ring without answering it (early media): CAMERA ok, the picture at the viewer; its end is CAMERA end, RING gone", async () => {
    const ring = await reg.invite("chan", "station", panelOffer(media.audioPort, media.videoPort));
    await st.expect("RING held");
    st.say(`V ${viewer.address("cam5")}`);
    const early = await ring.early();
    await st.expect("CAMERA ok");
    media.play(early.video);
    await until(() => viewer.stream("cam5")?.video > 3, 5000, "the ring's picture at the viewer");
    check(!ring.final, `the ring was answered ${ring.final?.status}`);
    await ring.cancel();
    await st.expect("CAMERA end");
    await st.expect("RING gone");
    media.stop();
  });

  await step("M during a ring on view answers it (the app's answer button), and the visitor's call stays up while its picture comes and is watched: it is not hung up as its media comes up", async () => {
    const ring = await reg.invite("chan", "station", panelOffer(media.audioPort, media.videoPort));
    await st.expect("RING held");
    st.say(`V ${viewer.address("cam7")}`);
    const early = await ring.early();
    await st.expect("CAMERA ok");
    media.play(early.video);
    await until(() => viewer.stream("cam7")?.video > 3, 5000, "the ring's picture at the viewer");
    st.say("M");
    const res = await ring.answered();
    check(res.status === 200, `the ring was answered ${res.status}`);
    media.play(ring.answer.video);
    await st.expect("CAMERA live", 15000);
    await pause(KEEP + 2000);
    check(ring.count("BYE") === 0 && !st.printed("keep-alive idle"), "the answered ring was hung up on");
    await none(0, "a call was placed for the microphone");
    st.say("H");
    await ring.sent("BYE");
    await st.expect("CAMERA end");
    await st.expect("RING gone");
    media.stop();
  });

  await step("a phase-B station (its MAC in the environment): the door call says mac and offers sound only; its camera is a call of its own, with the entrance's sound when that option is on", async () => {
    stb = start("chanb", { STATION_MAC: MAC, STATION_OPEN_AUDIO_AT_START: "1" });
    await reg.registered("chanb");
    await stb.expect(`[station] registered (keep-alive ${KEEP} ms), waiting for commands on stdin`);
    stb.say("1");
    const c = await up("door", MAC);
    await stb.expect("RESULT 1 ok");
    await sounded("1");
    check(c.infoTones() === "", `the tone also went as a request inside the call: "${c.infoTones()}"`);

    // Its camera needs a call of its own kind: V ends the door call, and the camera call follows
    // after the pause a station needs between two calls.
    stb.say(`V ${viewer.address("camb")}`);
    await stb.expect("CAMERA ok", 1000);
    await c.sent("BYE");
    const t0 = Date.now();
    const cam = await up("camera", MAC);
    check(Date.now() - t0 > REDIAL - 200, `the camera call was placed ${Date.now() - t0} ms after the door call's end`);
    picture(cam);
    await stb.expect("CAMERA live", 15000);
    await sounded("4"); // the option: every camera call's audio is opened
    stb.say("H");
    await stb.expect("CAMERA end");
    await cam.sent("BYE");
    media.stop();
  });

  await step("the phase-B helper ends with its commands, hanging up first", async () => {
    stb.say("1");
    const c = await up("door", MAC);
    await stb.expect("RESULT 1 ok");
    stb.child.stdin.end();
    await c.sent("BYE");
    await until(() => stb.exit, 5000, "the helper's exit");
    check(stb.exit.code === 0, `exit ${JSON.stringify(stb.exit)}`);
  });

  await step("a station that only receives calls (the setting in the environment): a press, the camera, a pre-warm and an announcement place no call and say why; a press during its ring answers the ring, and after it none is placed either", async () => {
    sto = start("chanr", { STATION_RECEIVES_ONLY: "1" });
    await reg.registered("chanr");
    await sto.expect(`[station] registered (keep-alive ${KEEP} ms), waiting for commands on stdin`);
    sto.say("1");
    await sto.expect("RESULT 1 fail (the place only receives calls)", 1000);
    sto.say(`V ${viewer.address("camr")}`);
    await sto.expect("CAMERA fail the place only receives calls", 1000);
    sto.say("W");
    sto.say("T");
    await sto.expect("[station] announce: FAILED -- the place only receives calls", 1000);
    await none(1500, "a call was placed to a station that only receives calls");

    // The ring it makes itself is the call it can be had for.
    const ring = await reg.invite("chanr", "station", panelOffer(media.audioPort, media.videoPort));
    await sto.expect("RING held");
    sto.say("2");
    const res = await ring.answered();
    check(res.status === 200, `the ring was answered ${res.status}`);
    media.hear(ring.answer.audio);
    await sounded("2");
    await sto.expect("RESULT 2 ok");
    await ring.sent("BYE", KEEP + 5000);
    await sto.expect("RING gone");
    sto.say("1");
    await sto.expect("RESULT 1 fail (the place only receives calls)", 1000);
    await none(1000, "a call was placed to a station that only receives calls, after its ring");
    const exit = sto.stop();
    check((await exit)?.code === 0, `exit ${JSON.stringify(await exit)}`);
  });

  await step("a call that does not come up in 20 s fails the press and is given up", async () => {
    st.say("1");
    const c = await placed("door");
    await st.expect("RESULT 1 fail (the call never came up)", 26000);
    await c.sent("CANCEL");
  });

  await step("told to stop while a press waits for its call: the press is answered, the call given up, and the helper ends well", async () => {
    st.say("1");
    const c = await placed("door");
    const exit = st.stop();
    await st.expect("RESULT 1 fail (the helper is stopping)");
    await c.sent("CANCEL");
    check((await exit)?.code === 0, `exit ${JSON.stringify(await exit)}`);
  });

  await step("liblinphone's own lines went to standard error, none among the lines of a helper's standard output", async () => {
    // A line of the library's can carry what a peer sent, line breaks and all; on standard output
    // such a line could be taken for one of the helper's own (helperProtocol.ts).
    const strays = helpers.flatMap((h) => h.libraryLines());
    check(!strays.length, `${strays.length} of the library's lines on standard output, the first: ${strays[0]}`);
  });
} catch {
  if (!echo) for (const h of [st, stb, sto]) if (h) console.log(h.lines.slice(-40).map((l) => `      ${l}`).join("\n"));
} finally {
  await st.stop().catch(() => {});
  await stb?.stop().catch(() => {});
  await sto?.stop().catch(() => {});
  media.close();
  viewer.close();
  reg.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? "station_check: FAILED" : "station_check: all passed");
process.exit(failed ? 1 : 0);
