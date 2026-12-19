// SPDX-License-Identifier: GPL-3.0-or-later
//
// recv_check.mjs - the compiled camera receiver (recv.c) through whole calls, with standin.mjs
// playing everything it talks to. What is checked is its contract with the control plane
// (src/helperProtocol.ts): each command on its standard input, and each machine line on its
// standard output, at the moment and in the order the control plane relies on.
//
//   node recv_check.mjs <recv> <certificate> <key>      (helpers_check.sh makes those and runs this)
//
// ECHO=1 prints the SIP requests and every line of the helper as they come.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Call, Helper, Media, Registrar, Viewer, helpers, panelOffer, pause, readSdp, stationAnswer, until } from "./standin.mjs";

const [recvPath, certPath, keyPath] = process.argv.slice(2);
if (!keyPath) {
  console.error("usage: node recv_check.mjs <recv> <certificate> <key>");
  process.exit(2);
}
const echo = !!process.env.ECHO;
const IDLE = 2; // seconds without a viewer after which recv ends a call (10 in the add-on)
const PANEL = "01010101__00"; // an entrance panel, as its calls name it
const RING_PANEL = "01010102__00";
const RING_SECONDS = 3; // how long the second helper holds a ring nobody answers (60 in the add-on, the app's)

const dir = mkdtempSync(join(tmpdir(), "recv-check-"));
const clipFifo = join(dir, "talk.pcm");
const micFifo = join(dir, "mic.alaw");
execFileSync("mkfifo", [clipFifo, micFifo]);

const reg = new Registrar({
  cert: readFileSync(certPath),
  key: readFileSync(keyPath),
  trace: echo ? (s) => console.log(`    sip ${s}`) : undefined,
});
await reg.listen();
const viewer = await Viewer.open();
const media = await Media.open();
const media2 = await Media.open(); // a second panel's camera, for when two are on at once
media2.mark = 0xbb;
/** Which cameras' pictures a stream at the viewer has got so far: "aa", "bb", or "aa,bb". */
const cameras = (name) => [...(viewer.stream(name)?.marks ?? [])].map((m) => m.toString(16)).sort().join(",");
const recv = new Helper(
  recvPath,
  ["camB", "pw"],
  {
    SIP_REALM: "localhost",
    RECV_DATA_DIR: join(dir, "data") + "/",
    RECV_RING_ACCOUNTS: "ringacct ringpw",
    RECV_IDLE_SECONDS: String(IDLE),
    RECV_AUDIO_IN: clipFifo,
    RECV_DEBUG: "1",
  },
  { echo },
);

let open; // a second helper, started later: the same program with other settings
let failed = 0;
const step = async (name, fn) => {
  const t0 = Date.now();
  try {
    await fn();
    console.log(`ok    ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}: ${e.message}`);
    throw e;
  }
};
const check = (cond, what) => {
  if (!cond) throw new Error(what);
};
/** A camera call from a panel, answered by the helper. */
const cameraCall = async (panel = PANEL) => {
  const call = await reg.invite("camB", panel, panelOffer(media.audioPort, media.videoPort));
  const res = await call.answered();
  check(res.status === 200, `the camera call was answered ${res.status}`);
  return call;
};
/** A clip for an announcement: `seconds` of silence into the FIFO the helper reads (s16le, 8 kHz).
 *  By a process of its own: opening a FIFO blocks until the other end has it open. */
const playClip = (seconds) =>
  spawn("sh", ["-c", `head -c ${Math.round(seconds * 16000)} /dev/zero > "${clipFifo}"`], { stdio: "ignore" });
/** A clip with something to hear in it: `seconds` of a 500 Hz square wave. Its process is done once
 *  all of it is in the FIFO, which takes a reader: until the helper opens its end, it waits in its
 *  open(), so `exitCode` stays null for as long as nothing of the helper's reads the FIFO. */
const playTone = (seconds) =>
  spawn(
    process.execPath,
    [
      "-e",
      `const b = Buffer.alloc(${Math.round(seconds * 16000)});
       for (let i = 0; i < b.length; i += 2) b.writeInt16LE((i >> 4) & 1 ? 8000 : -8000, i);
       require("fs").writeFileSync(process.argv[1], b);`,
      clipFifo,
    ],
    { stdio: "ignore" },
  );
/** The viewer's microphone, as go2rtc writes it into the helper's FIFO for as long as a viewer's
 *  card is open, whatever the microphone switch says: G.711 A-law, 20 ms at a time, here a tone at
 *  full level. By a process of its own (opening the FIFO waits for the call's audio); it ends when
 *  the helper closes its end, with the call. `opened` says whether its open() has gone through,
 *  that is, whether anything of the helper's has read the FIFO. */
const speak = () => {
  const p = spawn(
    process.execPath,
    [
      "-e",
      `const fs = require("fs");
       const block = Buffer.alloc(160);
       for (let i = 0; i < block.length; i++) block[i] = (i >> 2) & 1 ? 0x2a : 0xaa;
       fs.open(process.argv[1], "w", (err, fd) => {
         if (err) process.exit(0);
         process.stdout.write("open\\n");
         setInterval(() => fs.write(fd, block, (e) => e && process.exit(0)), 20);
       });`,
      micFifo,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  p.opened = false;
  p.stdout.on("data", () => (p.opened = true));
  return p;
};
/** The machine lines the helper has printed so far. */
const said = (start) => recv.lines.filter((l) => l.startsWith(start));
/** The lines among `lines` that tell the control plane about a call or a ring. */
const news = (lines) => lines.filter((l) => /^(CALL|RING) /.test(l));

try {
  await step("the camera account and the doorbell account register", async () => {
    await reg.registered("camB");
    await reg.registered("ringacct");
    await recv.expect(/registration: LinphoneRegistrationOk/);
  });

  await step("a message to the camera account is handed on as it came, and no receipt goes back", async () => {
    const before = reg.count("MESSAGE");
    const reply = '{"id":7,"type":"call_device_resp","result":4,"version":2}';
    check((await reg.message("camB", "gateway", reply)) === 200, "the message was not accepted");
    await recv.expect(`MESSAGE ${reply}`);
    // on one line, whatever line breaks it had
    await reg.message("camB", "gateway", '{"id":8,\r\n"type":"x"}');
    await recv.expect('MESSAGE {"id":8,  "type":"x"}');
    await pause(700);
    check(reg.count("MESSAGE") === before, "the helper sent a message of its own back (a delivery receipt)");
  });

  let call;
  await step("V names the viewer: the call a panel then makes is answered and relayed there", async () => {
    // The V and, right behind it, the call: the helper reads its commands before what the network brought.
    recv.say(`V ${viewer.address("cam0")}`);
    call = await cameraCall();
    check(call.answer.video?.dir === "recvonly", `video answered ${call.answer.video?.dir}`);
    check(call.answer.audio?.dir === "recvonly", `audio answered ${call.answer.audio?.dir}`);
    // The call is reported from the moment it is taken: answered, then live.
    await recv.expect("CALL answered");
    await recv.expect("CALL live");
    await until(() => viewer.stream("cam0"), 5000, "the publisher at the viewer's address");
    media.play(call.answer.video);
    await until(() => viewer.stream("cam0")?.video > 5, 5000, "video packets at the viewer");
  });

  await step("a V during a call moves nothing; K sends the camera to the new viewer, from a keyframe, and asks for one", async () => {
    recv.say(`V ${viewer.address("cam1")}`);
    await pause(500);
    check(!viewer.stream("cam1"), "the picture moved on a V alone");
    check(viewer.stream("cam0"), "the first viewer lost the picture on a V alone");
    const infos = call.count("INFO");
    // The pictures are held until the publisher has moved, so that the first one the new viewer
    // gets is the one after a keyframe: handed on as it comes, that is the middle of a picture.
    await media.afterKeyframe({ hold: true });
    recv.say("K");
    await until(() => viewer.stream("cam1"), 5000, "the publisher at the new address");
    media.go();
    await until(() => call.count("INFO") > infos, 5000, "the keyframe request (INFO)");
    await until(() => viewer.stream("cam1")?.video > 2, 8000, "video packets at the new address");
    const first = viewer.stream("cam1").first;
    check(first === 7, `the viewer who came to a running picture got it from its middle (the first packet's NAL type is ${first})`);
    check(!viewer.stream("cam0"), "the first address is still being published to");
  });

  await step("a second call while one is up is declined, and so is a ring; the call that is up goes on", async () => {
    const from = recv.lines.length;
    const second = await reg.invite("camB", RING_PANEL, panelOffer(media.audioPort, media.videoPort));
    const res = await second.answered();
    check(res.status === 486, `a second camera call was answered ${res.status}`);
    const ring = await reg.invite("ringacct", RING_PANEL, panelOffer(media.audioPort, media.videoPort));
    const res2 = await ring.answered();
    check(res2.status === 486, `a ring that came during a call was answered ${res2.status}`);
    await pause(300);
    const told = news(recv.lines.slice(from));
    check(!told.length, `the control plane was told of a call that was declined: ${told}`);
    check(call.count("BYE") === 0, "the call that was up was ended for the one that came");
    const sofar = viewer.stream("cam1")?.video;
    await until(() => viewer.stream("cam1")?.video > sofar + 3, 5000, "the picture going on at the viewer");
  });

  await step("a packet of the picture lost on its way: the panel is asked for a keyframe at once", async () => {
    await media.afterKeyframe(); // the panel's own next keyframe is a second away
    const infos = call.count("INFO");
    media.lose();
    await until(() => call.count("INFO") > infos, 700, "the keyframe request (INFO) for the lost packet");
    const sofar = viewer.stream("cam1").video;
    await until(() => viewer.stream("cam1")?.video > sofar + 3, 5000, "the picture going on at the viewer from the next keyframe");
  });

  await step("M on a call that is up opens its audio the way the app does: a re-INVITE with the audio both ways", async () => {
    recv.say("M");
    const re = await call.sent("INVITE", 15000);
    const asked = readSdp(re.body);
    check(asked.audio?.dir === "sendrecv", `the audio was reopened ${asked.audio?.dir}`);
    check(asked.video?.dir === "recvonly", `the re-INVITE changed the video to ${asked.video?.dir}`);
    await pause(600);
    check(call.count("INVITE") === 1, `the audio was opened ${call.count("INVITE")} times`);
    check(!news(recv.lines.slice(recv.cursor)).length, `opening the audio was news: ${news(recv.lines.slice(recv.cursor))}`);
  });

  await step("H ends the call: BYE, then CALL over, and no CALL hangup (it was asked for)", async () => {
    recv.say("H");
    await call.sent("BYE");
    await recv.expect("CALL over");
    media.stop();
    check(!said("CALL hangup").length, `the helper called its own hang-up: ${said("CALL hangup")}`);
    recv.say("H"); // with no call up: nothing happens, and nothing is reported
    await recv.expect(/hang-up asked with no call up/);
  });

  await step("the panel hangs up: CALL over and nothing else, and the viewer's stream ends with its call", async () => {
    recv.say(`V ${viewer.address("gone0")}`);
    const c = await cameraCall();
    await recv.expect("CALL live");
    media.play(c.answer.video);
    await until(() => viewer.stream("gone0")?.video > 3, 5000, "video packets at the viewer");
    const hangups = said("CALL hangup").length;
    const status = await c.bye();
    check(status === 200, `the panel's BYE was answered ${status}`);
    await recv.expect("CALL over");
    media.stop();
    check(said("CALL hangup").length === hangups, "the helper said it hung up a call that the panel ended");
    check(c.count("BYE") === 0, "the helper sent a BYE of its own for a call that the panel ended");
    await until(() => !viewer.stream("gone0"), 3000, "the viewer's stream to end with its call");
  });

  await step("a call let go while the panel still owes the answer to its BYE: what comes of it later is not the next call's", async () => {
    recv.say(`V ${viewer.address("late0")}`);
    const first = await cameraCall();
    await recv.expect("CALL live");
    first.byeAfter = 2500; // a panel that takes its time
    recv.say("H");
    await first.sent("BYE");
    await recv.expect("CALL over", 3000); // said with the BYE out: a camera switch does not wait for a slow panel
    // the next camera's call comes while the first is still on its way out
    recv.say(`V ${viewer.address("late1")}`);
    const second = await cameraCall();
    await recv.expect("CALL live");
    media.play(second.answer.video);
    await until(() => viewer.stream("late1")?.video > 3, 5000, "the second call's picture at the viewer");
    const overs = said("CALL over").length;
    await pause(3000); // the first call's BYE is answered meanwhile, and the library lets that call go
    check(said("CALL over").length === overs, "the end of the call that was let go was taken for the end of the call in hand");
    const sofar = viewer.stream("late1")?.video;
    await until(() => viewer.stream("late1")?.video > sofar + 3, 5000, "the second call's picture going on");
    recv.say("H");
    await second.sent("BYE"); // it is still a call to hang up
    await recv.expect("CALL over");
    media.stop();
  });

  await step("a call that comes in the moment the one before is hung up is taken or declined, and the lines say which", async () => {
    recv.say(`V ${viewer.address("race0")}`);
    const first = await cameraCall();
    await recv.expect("CALL live");
    const overs = said("CALL over").length;
    // The next call and the hang-up of the first, at once. Which of the two the helper comes to
    // first is the machine's business, and both happen here from run to run: a call that finds
    // the first still up is declined, one that finds it gone is taken. Either way the lines are
    // true: one CALL over for the call that was hung up, and none for one that is up.
    const second = await reg.invite("camB", PANEL, panelOffer(media.audioPort, media.videoPort));
    recv.say("H");
    const res = await second.answered();
    await first.sent("BYE");
    await recv.expect("CALL over");
    if (res.status === 200) {
      // taken: from here it is the call in hand, and the end of the first is not its end
      await recv.expect("CALL live");
      media.play(second.answer.video);
      await until(() => viewer.stream("race0")?.video > 3, 5000, "the second call's picture at the viewer");
      check(said("CALL over").length === overs + 1, "the call that was taken was reported over while it is up");
      recv.say("H");
      await second.sent("BYE");
      await recv.expect("CALL over");
      media.stop();
    } else {
      check(res.status === 486, `the second call was answered ${res.status}`);
      check(said("CALL over").length === overs + 1, "a call that was declined was reported over");
    }
    console.log(`      (the second call was ${res.status === 200 ? "taken" : "declined"})`);
  });

  await step(`a call nobody watches is ended after ${IDLE} s: CALL hangup, BYE, CALL over, in that order`, async () => {
    recv.say(`V ${viewer.address("cam2")}`);
    const c = await cameraCall();
    await recv.expect("CALL live");
    media.play(c.answer.video);
    await until(() => viewer.stream("cam2")?.video > 3, 5000, "video packets at the viewer");
    const overs = said("CALL over").length;
    viewer.leave("cam2");
    await recv.expect(`CALL hangup nobody watched it for ${IDLE} s`, (IDLE + 6) * 1000);
    // (the lines up to the one just matched: "CALL over" can be here already, a moment behind it)
    check(recv.lines.slice(0, recv.cursor).filter((l) => l === "CALL over").length === overs, "CALL over came before CALL hangup");
    await c.sent("BYE");
    await recv.expect("CALL over");
    media.stop();
  });

  await step("a call whose picture never starts is given up: CALL hangup, then CALL over", async () => {
    recv.say(`V ${viewer.address("cam3")}`);
    const c = await cameraCall();
    await recv.expect("CALL live");
    media.sound(c.answer.audio); // the panel's sound arrives and reaches the viewer; its picture does not
    await recv.expect("CALL hangup no picture came", 20000); // 12 s in recvcore.h
    check(c.count("INFO") >= 8, `the panel was asked for a keyframe ${c.count("INFO")} times in 12 s (once a second is the rule)`);
    await c.sent("BYE");
    await recv.expect("CALL over");
    media.stop();
    check(viewer.sessions.some((s) => s.path === "cam3" && s.audio > 50), "the call's sound did not reach the viewer");
  });

  await step("a doorbell ring is held (RING held <panel>); E shows it without answering (RING shown); it ends with RING gone", async () => {
    const calls = said("CALL").length;
    const ring = await reg.invite("ringacct", RING_PANEL, panelOffer(media.audioPort, media.videoPort));
    await recv.expect(`RING held ${RING_PANEL}`);
    await until(() => ring.ringing(), 3000, "180 Ringing");
    // one ring is held: a second one is left to the phones, and the control plane hears nothing of it
    const other = await reg.invite("ringacct", PANEL, panelOffer(media.audioPort, media.videoPort));
    const refused = await other.answered();
    check(refused.status === 486, `a second ring was answered ${refused.status}`);
    check(!news(recv.lines.slice(recv.cursor)).length, `a second ring was reported: ${news(recv.lines.slice(recv.cursor))}`);
    recv.say(`V ${viewer.address("ring0")}`);
    recv.say("E");
    await recv.expect("RING shown");
    const early = await ring.early();
    check(early.video?.port > 0, "no video in the helper's early media");
    media.play(early.video);
    await until(() => viewer.stream("ring0")?.video > 3, 8000, "the ring's picture at the viewer");
    recv.say("E"); // a viewer who comes again to the ring on view is told the same
    await recv.expect("RING shown");
    media.stop();
    const res = await ring.cancel();
    check(res.status === 487, `the ring that was given up was answered ${res.status}`);
    await recv.expect("RING gone");
    check(said("CALL").length === calls, `a ring that was only shown was reported as a call: ${said("CALL").slice(calls)}`);
    recv.say("E"); // nothing is held any more: said again, so that a viewer is not left waiting
    await recv.expect("RING gone");
  });

  await step("a burst of messages in the round that ends the held ring: the ring's end is not lost among them", async () => {
    const ring = await reg.invite("ringacct", RING_PANEL, panelOffer(media.audioPort, media.videoPort));
    await recv.expect(`RING held ${RING_PANEL}`);
    await until(() => ring.ringing(), 3000, "180 Ringing");
    // Forty messages, which anyone can send to an account, and the ring's CANCEL behind them, in one
    // piece on the ring's connection: the helper reads them in one round. What comes from outside
    // fills the queue at 32 reports; the ring's end, the 41st, was dropped with the messages, and the
    // helper then held a ring that was over and declined every ring after it.
    const b = await reg.registered("ringacct");
    b.socket.cork();
    for (let i = 0; i < 40; i++)
      reg.request(b.socket, "MESSAGE", b.contact, {
        from: `<sip:gateway@${reg.name}>;tag=b${i}`,
        to: `<sip:ringacct@${reg.name}>`,
        callId: `burst${i}`,
        cseq: 20,
        body: `{"id":${1000 + i},"type":"x"}`,
        type: "text/plain",
      });
    const given = ring.cancel(); // written before it first waits, behind the messages
    b.socket.uncork();
    await recv.expect("RING gone");
    check((await given).status === 487, "the ring that was given up was not answered 487");
    check(recv.lines.some((l) => l.includes("a message is dropped")), "no message was dropped: the burst did not fill the queue");
    const next = await reg.invite("ringacct", RING_PANEL, panelOffer(media.audioPort, media.videoPort));
    await recv.expect(`RING held ${RING_PANEL}`); // nothing is left of the ring that was over
    await next.cancel();
    await recv.expect("RING gone");
  });

  await step("a burst of messages and a ring behind it in one round: the messages past the queue are dropped, the ring is not", async () => {
    // Dropped with the messages, the ring was left ringing, the core knowing nothing of it, until its
    // inc_timeout (60 s). liblinphone holds at most ten calls and turns away the rest itself, so a
    // ring or a call is never dropped here: the core answers or declines it.
    const b = await reg.registered("ringacct");
    const ring = new Call(reg, { socket: b.socket, account: "ringacct", panel: RING_PANEL, contact: b.contact, sdp: panelOffer(media.audioPort, media.videoPort) });
    reg.calls.set(ring.callId, ring);
    const from = recv.lines.length;
    b.socket.cork();
    for (let i = 0; i < 40; i++)
      reg.request(b.socket, "MESSAGE", b.contact, {
        from: `<sip:gateway@${reg.name}>;tag=c${i}`,
        to: `<sip:ringacct@${reg.name}>`,
        callId: `burstring${i}`,
        cseq: 20,
        body: `{"id":${2000 + i},"type":"x"}`,
        type: "text/plain",
      });
    ring.start(); // the INVITE, written behind the messages in the same piece
    b.socket.uncork();
    await recv.expect(`RING held ${RING_PANEL}`);
    await until(() => ring.ringing(), 3000, "180 Ringing");
    check(recv.lines.slice(from).some((l) => l.includes("a message is dropped")), "no message was dropped: the burst did not fill the queue");
    const res = await ring.cancel();
    check(res.status === 487, `the ring that was given up was answered ${res.status}`);
    await recv.expect("RING gone");
  });

  await step("a ring without a picture cannot be shown: E is answered RING dark, and the ring stays held", async () => {
    // The panel's offer without its video line.
    const soundOnly = panelOffer(media.audioPort, media.videoPort).split("\r\n").slice(0, 7).concat("").join("\r\n");
    check(!soundOnly.includes("m=video") && soundOnly.includes("m=audio"), "the offer made here is not a sound-only one");
    const ring = await reg.invite("ringacct", RING_PANEL, soundOnly);
    await recv.expect(`RING held ${RING_PANEL}`);
    recv.say(`V ${viewer.address("ring1")}`);
    recv.say("E");
    await recv.expect("RING dark");
    check(!recv.printed("RING gone"), "the ring was given up for having no picture");
    const res = await ring.cancel();
    check(res.status === 487, `the ring that was given up was answered ${res.status}`);
    await recv.expect("RING gone");
  });

  await step("a ring on view and a camera call to another panel, side by side: the viewer gets the one they came to", async () => {
    const ring = await reg.invite("ringacct", RING_PANEL, panelOffer(media2.audioPort, media2.videoPort));
    await recv.expect(`RING held ${RING_PANEL}`);
    recv.say(`V ${viewer.address("side0")}`);
    recv.say("E");
    await recv.expect("RING shown");
    media2.play((await ring.early()).video);
    await until(() => viewer.stream("side0")?.video > 3, 8000, "the ring's picture at the viewer");
    // the viewer opens another panel's camera while the ring keeps ringing
    recv.say(`V ${viewer.address("side1")}`);
    const c = await cameraCall();
    await recv.expect("CALL live");
    media.play(c.answer.video);
    await until(() => viewer.stream("side1")?.video > 8, 8000, "the call's picture at the viewer");
    check(cameras("side1") === "aa", `the viewer of the call got the pictures of: ${cameras("side1")} (aa = the call's panel, bb = the ringing one)`);
    check(!ring.final, `the ring was answered ${ring.final?.status} when a camera call came`);
    // back to the ringing panel: E again
    recv.say(`V ${viewer.address("side2")}`);
    recv.say("E");
    await recv.expect("RING shown");
    await until(() => viewer.stream("side2")?.video > 8, 8000, "the ring's picture at the viewer again");
    check(cameras("side2") === "bb", `the viewer of the ring got the pictures of: ${cameras("side2")}`);
    check(viewer.stream("side2").first === 7, `the ring's picture came from its middle (NAL type ${viewer.stream("side2").first})`);
    // and back to the call: K
    recv.say(`V ${viewer.address("side3")}`);
    recv.say("K");
    await until(() => viewer.stream("side3")?.video > 8, 8000, "the call's picture at the viewer again");
    check(cameras("side3") === "aa", `the viewer who came back to the call got the pictures of: ${cameras("side3")}`);
    // the ring ends: the stream is the call's, and stays
    const res = await ring.cancel();
    check(res.status === 487, `the ring that was given up was answered ${res.status}`);
    await recv.expect("RING gone");
    media2.stop();
    const sofar = viewer.stream("side3")?.video;
    await until(() => viewer.stream("side3")?.video > sofar + 5, 5000, "the call's picture going on after the ring's end");
    recv.say("H");
    await c.sent("BYE");
    await recv.expect("CALL over");
    media.stop();
  });

  await step("a ring that is over before the helper has looked at it is not held, and such a call is not answered", async () => {
    const from = recv.lines.length;
    // the INVITE and its CANCEL reach the helper together: it finds the ring over at its first look
    const ring = await reg.invite("ringacct", RING_PANEL, panelOffer(media.audioPort, media.videoPort), { givenUp: true });
    const res = await ring.gone;
    check(res.status === 487, `the ring that was given up was answered ${res.status}`);
    const c = await reg.invite("camB", PANEL, panelOffer(media.audioPort, media.videoPort), { givenUp: true });
    const res2 = await c.gone;
    check(res2.status === 487, `the camera call that was given up was answered ${res2.status}`);
    await pause(400);
    const told = news(recv.lines.slice(from));
    check(!told.length, `the control plane was told of what was over before it began: ${told}`);
  });

  await step("a caller's name reaches the control plane as one plain word, whatever the call says it is", async () => {
    const ring = await reg.invite("ringacct", "0101~02!00", panelOffer(media.audioPort, media.videoPort));
    await recv.expect("RING held 0101?02?00");
    const res = await ring.cancel();
    check(res.status === 487, `the ring that was given up was answered ${res.status}`);
    await recv.expect("RING gone");
  });

  await step("R answers the held ring for an announcement: RING answered, CALL live, TALK done 1", async () => {
    const ring = await reg.invite("ringacct", RING_PANEL, panelOffer(media.audioPort, media.videoPort));
    await recv.expect(`RING held ${RING_PANEL}`);
    const gone = said("RING gone").length;
    recv.say("V"); // nobody watches
    recv.say("R");
    const res = await ring.answered();
    check(res.status === 200, `the ring was answered ${res.status}`);
    check(ring.answer.audio?.dir === "sendrecv", `the ring's audio was answered ${ring.answer.audio?.dir}`);
    await recv.expect("RING answered");
    await recv.expect("CALL live");
    playClip(0.6);
    await recv.expect("TALK done 1", 30000);
    recv.say("H");
    await ring.sent("BYE");
    await recv.expect("CALL over");
    check(said("RING gone").length === gone, "an answered ring was also reported gone");
    // With no ring to answer, the one who asked hears that, and the announcement is over at once.
    recv.say("R");
    await recv.expect("RING gone");
    await recv.expect("TALK done 2");
  });

  await step("M with a ring held and no call up answers it, like the app's answer button: RING answered, CALL live", async () => {
    const ring = await reg.invite("ringacct", RING_PANEL, panelOffer(media.audioPort, media.videoPort));
    await recv.expect(`RING held ${RING_PANEL}`);
    recv.say("M");
    const res = await ring.answered();
    check(res.status === 200, `the ring was answered ${res.status}`);
    await recv.expect("RING answered");
    await recv.expect("CALL live");
    recv.say("H");
    await ring.sent("BYE");
    await recv.expect("CALL over");
  });

  await step("a call hung up and the held ring answered in one breath: the end of the first is not the end of the second", async () => {
    const ring = await reg.invite("ringacct", RING_PANEL, panelOffer(media2.audioPort, media2.videoPort));
    await recv.expect(`RING held ${RING_PANEL}`);
    recv.say(`V ${viewer.address("breath0")}`);
    const c = await cameraCall();
    await recv.expect("CALL live");
    const overs = said("CALL over").length;
    // Both commands in one write, so the helper reads them in one round: the first call is hung up
    // and let go, the ring is answered and is the call, and only then does the report of the first
    // call's end come to be looked at. It is that call's, and that call is nobody's any more.
    recv.say("H\nM");
    await c.sent("BYE");
    const res = await ring.answered();
    check(res.status === 200, `the ring was answered ${res.status}`);
    await recv.expect("CALL over");
    await recv.expect("RING answered");
    await recv.expect("CALL live");
    media2.play(ring.answer.video);
    await until(() => viewer.stream("breath0")?.video > 3, 8000, "the answered ring's picture at the viewer");
    check(cameras("breath0") === "bb", `the viewer got the pictures of: ${cameras("breath0")} (bb = the panel that rang)`);
    check(said("CALL over").length === overs + 1, "the answered ring was reported over while it is up");
    recv.say("H");
    await ring.sent("BYE");
    await recv.expect("CALL over");
    media2.stop();
  });

  await step("T before a call opens that call's audio for the clip: TALK done 3, then the idle hang-up", async () => {
    recv.say("V");
    recv.say("T");
    const c = await cameraCall();
    await recv.expect("CALL live");
    const re = await c.sent("INVITE", 15000); // the audio is opened the way the app opens it
    check(readSdp(re.body).audio?.dir === "sendrecv", `the audio was reopened ${readSdp(re.body).audio?.dir}`);
    playClip(0.6);
    await recv.expect("TALK done 3", 30000);
    await recv.expect(`CALL hangup nobody watched it for ${IDLE} s`, (IDLE + 8) * 1000);
    await c.sent("BYE");
    await recv.expect("CALL over");
  });

  await step("H with no call up gives up the announcement that waits for one: TALK done 4, and the next call is not opened for it", async () => {
    recv.say("V");
    recv.say("T");
    await recv.expect(/announce #4: requested -> waiting for the panel's call/);
    recv.say("H");
    await recv.expect("TALK done 4");
    // The call that comes next is some other camera's: it is answered like any call, and left as it is.
    const c = await cameraCall();
    await recv.expect("CALL live");
    media.play(c.answer.video);
    await recv.expect(`CALL hangup nobody watched it for ${IDLE} s`, (IDLE + 8) * 1000);
    await c.sent("BYE");
    await recv.expect("CALL over");
    media.stop();
    check(c.count("INVITE") === 0, "the audio of a later call was opened for an announcement that had been given up");
  });

  await step("a ring on view beside a camera call: the call's announcement plays on the call, and the ringing panel hears none of it", async () => {
    const ring = await reg.invite("ringacct", RING_PANEL, panelOffer(media2.audioPort, media2.videoPort));
    await recv.expect(`RING held ${RING_PANEL}`);
    recv.say(`V ${viewer.address("gate0")}`);
    recv.say("E");
    await recv.expect("RING shown");
    media2.play((await ring.early()).video);
    await until(() => viewer.stream("gate0")?.video > 3, 8000, "the ring's picture at the viewer");
    // the viewer opens another panel's camera, and an announcement is made to that panel
    recv.say(`V ${viewer.address("gate1")}`);
    const c = await cameraCall();
    await recv.expect("CALL live");
    media.play(c.answer.video);
    // the panel answers the re-INVITE with its own sound port, where what the helper says is counted
    c.reinvite = (sdp) => stationAnswer(sdp, media.audioPort, media.videoPort);
    const heard = media.got.voice;
    const rang = media2.got.voice;
    recv.say("T");
    await c.sent("INVITE", 15000); // its audio opened for the clip, as the app opens it
    playTone(1);
    await recv.expect("TALK done 5", 30000);
    await until(() => media.got.voice > heard + 25, 5000, `the clip at the call's panel (${media.got.voice - heard} packets)`);
    check(media2.got.voice === rang, `the ringing panel heard the call's announcement (${media2.got.voice - rang} packets)`);
    check(!ring.final, `the ring was answered ${ring.final?.status} for an announcement to another panel`);
    const res = await ring.cancel();
    check(res.status === 487, `the ring that was given up was answered ${res.status}`);
    await recv.expect("RING gone");
    recv.say("H");
    await c.sent("BYE");
    await recv.expect("CALL over");
    media.stop();
    media2.stop();
  });

  await step("what is not a command is ignored, and says so", async () => {
    recv.say("Z");
    await recv.expect(/a command that is not one of ours was ignored: Z/);
    recv.say("V " + "x".repeat(2000));
    await recv.expect(/a command line longer than \d+ bytes was dropped/);
    recv.say("M");
    await recv.expect(/microphone: requested with no call up -> ignored/);
    // none of it ended the helper or cost it its commands
    recv.say(`V ${viewer.address("cam4")}`);
    await recv.expect(/the camera's viewer: rtsp:/);
  });

  await step("its commands ending does not end it; told to stop, it hangs up first", async () => {
    recv.child.stdin.end();
    await pause(600);
    check(!recv.exit, `the helper ended with its commands (${JSON.stringify(recv.exit)})`);
    const c = await cameraCall();
    await recv.expect("CALL live");
    await until(() => viewer.stream("cam4"), 5000, "the publisher at the viewer's address");
    const exit = recv.stop();
    await c.sent("BYE");
    await recv.expect("CALL over"); // said to the end: a call is reported from its answer to this line
    check((await exit)?.code === 0, `exit ${JSON.stringify(await exit)}`);
  });

  // ---- the helper as the add-on runs it with two-way audio (two_way_audio_open_at_start, its default)
  open = new Helper(
    recvPath,
    ["camC", "pw"],
    {
      SIP_REALM: "localhost",
      RECV_DATA_DIR: join(dir, "data2") + "/",
      RECV_IDLE_SECONDS: String(IDLE),
      RECV_AUDIO_OPEN: "1",
      RECV_MIC_IN: micFifo,
      RECV_AUDIO_IN: clipFifo,
      RECV_TALK_START_MS: "1000", // a clip has a second to start (25 s in the add-on)
      RECV_RING_ACCOUNTS: "ringC ringpw",
      RECV_RING_SECONDS: String(RING_SECONDS),
    },
    { echo },
  );
  /** A camera call to that helper, answered, with its picture running at the viewer. */
  const openCall = async (name) => {
    open.say(`V ${viewer.address(name)}`);
    const c = await reg.invite("camC", PANEL, panelOffer(media.audioPort, media.videoPort));
    const res = await c.answered();
    check(res.status === 200, `the camera call was answered ${res.status}`);
    await open.expect("CALL live");
    media.play(c.answer.video);
    await until(() => viewer.stream(name)?.video > 3, 5000, "video packets at the viewer");
    return c;
  };
  /** The helper's own sound to the panel goes on for `packets` more packets (20 ms each). */
  const soundGoesOn = (packets) => {
    const sofar = media.got.audio;
    return until(() => media.got.audio > sofar + packets, 5000, "the helper's sound at the panel");
  };

  await step("with RECV_AUDIO_OPEN a call is answered with its audio open, and nothing of the viewer's goes out before an M; Q holds it back again", async () => {
    await reg.registered("camC");
    const c = await openCall("open0");
    check(c.answer.audio?.dir === "sendrecv", `audio answered ${c.answer.audio?.dir}`);
    check(c.answer.video?.dir === "recvonly", `video answered ${c.answer.video?.dir}`);
    const before = media.got.voice; // (an announcement played to this panel earlier)
    const mic = speak();
    try {
      await soundGoesOn(50);
      check(media.got.voice === before, `the viewer's voice went out before the microphone was switched on (${media.got.voice - before} packets)`);
      open.say("M");
      await until(() => media.got.voice > before + 10, 5000, `the viewer's voice at the panel after M (the helper sent ${media.got.audio} packets of sound)`);
      check(c.count("INVITE") === 0, "the call was renegotiated for the microphone, though its audio was open");
      // a call the viewer's voice is heard on is in use, whether or not anybody takes its picture
      viewer.leave("open0");
      await pause((IDLE + 2) * 1000);
      check(!open.printed(/^CALL (hangup|over)/), "a call the viewer was talking on was ended for nobody watching");
      open.say("Q");
      await pause(400); // what was on its way
      const heard = media.got.voice;
      await soundGoesOn(30);
      check(media.got.voice === heard, `the viewer's voice still went out after Q (${media.got.voice - heard} packets)`);
      open.say("M");
      await until(() => media.got.voice > heard + 10, 5000, "the viewer's voice at the panel again after M");
    } finally {
      mic.kill();
    }
    open.say("H"); // ...with the microphone left on
    await c.sent("BYE");
    await open.expect("CALL over");
    media.stop();
  });

  await step("a clip that plays is not given up, however long it plays: TALK done at its end", async () => {
    const c = await openCall("open2");
    open.say("T");
    const t0 = Date.now();
    playClip(2.5); // longer than the second it had to start in
    await open.expect("TALK done 1", 15000);
    check(Date.now() - t0 > 2200, `the announcement was reported over ${Date.now() - t0} ms after its clip of 2.5 s began`);
    check(c.count("INVITE") === 0, "the call was renegotiated for the clip, though its audio was open");
    open.say("H");
    await c.sent("BYE");
    await open.expect("CALL over");
    media.stop();
  });

  await step("T while a clip plays: that clip's end is not the new announcement's end; its own clip's, after P, is", async () => {
    const c = await openCall("open3");
    open.say("T");
    await open.expect(/announce #2: requested -> riding the call already up/);
    playClip(2);
    await open.expect(/talk-out: clip started/);
    open.say("T");
    await open.expect(/announce #3: requested -> riding the call already up/);
    await open.expect(/announce #3: the clip before it has played; waiting for its own/, 8000);
    check(!open.printed(/^TALK done/), "the end of the clip that played when it was asked for was taken for its end");
    const t0 = Date.now();
    playClip(1); // within the second this helper gives a clip to start
    await open.expect(/talk-out: clip started/);
    open.say("P");
    await open.expect("TALK done 3", 8000);
    check(Date.now() - t0 > 900, `the announcement was reported over ${Date.now() - t0} ms after its clip of 1 s began`);
    open.say("H");
    await c.sent("BYE");
    await open.expect("CALL over");
    media.stop();
  });

  await step(`a ring nobody answers is held for the time it is given (${RING_SECONDS} s here), and then given up: RING gone`, async () => {
    await reg.registered("ringC");
    const ring = await reg.invite("ringC", RING_PANEL, panelOffer(media2.audioPort, media2.videoPort));
    const t0 = Date.now();
    await open.expect(`RING held ${RING_PANEL}`);
    await pause((RING_SECONDS - 1) * 1000);
    check(!open.printed(/^RING gone/), `the ring was given up within ${Date.now() - t0} ms`);
    await open.expect("RING gone", 4000);
    const res = await ring.answered();
    check(res.status >= 400, `the ring that was given up was answered ${res.status}`);
    check(Date.now() - t0 < (RING_SECONDS + 3) * 1000, `the ring was held for ${Date.now() - t0} ms`);
  });

  await step("a ring on view reads neither the clip nor the viewer's microphone until it is answered; answered for an announcement, the clip plays on it", async () => {
    const ring = await reg.invite("ringC", RING_PANEL, panelOffer(media2.audioPort, media2.videoPort));
    await open.expect(`RING held ${RING_PANEL}`); // held for RING_SECONDS: what follows takes about one
    open.say(`V ${viewer.address("gate2")}`);
    open.say("E");
    await open.expect("RING shown");
    media2.play((await ring.early()).video);
    const rang = media2.got.voice;
    const clip = playTone(0.6);
    const mic = speak();
    try {
      await pause(600); // the ring's early media runs, its sound going to the panel all the while
      check(clip.exitCode === null, "a ring that was only shown took the announcement's clip");
      check(!mic.opened, "a ring that was only shown read the viewer's microphone");
      check(media2.got.voice === rang, `the ringing panel heard something (${media2.got.voice - rang} packets)`);
      open.say("R");
      await open.expect("RING answered");
      await open.expect("CALL live");
      await until(() => clip.exitCode !== null, 5000, "the clip taken by the ring once it was answered");
      await open.expect(/^TALK done \d+$/, 15000);
      await until(() => media2.got.voice > rang + 15, 5000, `the clip at the panel whose ring was answered (${media2.got.voice - rang} packets)`);
    } finally {
      mic.kill();
      clip.kill();
    }
    open.say("H");
    await ring.sent("BYE");
    await open.expect("CALL over");
    media2.stop();
  });

  await step("two helpers on one machine with a call each, at the same time: each call's picture goes to its own helper", async () => {
    // The add-on runs one helper for the Ipercom cameras and one per 2Voice place, all on the host's
    // network: two of them can have a call up at the same moment.
    const other = new Helper(
      recvPath,
      ["camD", "pw"],
      { SIP_REALM: "localhost", RECV_DATA_DIR: join(dir, "data3") + "/", RECV_IDLE_SECONDS: String(IDLE) },
      { echo },
    );
    try {
      await reg.registered("camD");
      open.say(`V ${viewer.address("two0")}`);
      other.say(`V ${viewer.address("two1")}`);
      const a = await reg.invite("camC", PANEL, panelOffer(media.audioPort, media.videoPort));
      const b = await reg.invite("camD", RING_PANEL, panelOffer(media2.audioPort, media2.videoPort));
      for (const c of [a, b]) {
        const res = await c.answered();
        check(res.status === 200, `a camera call was answered ${res.status}`);
      }
      await open.expect("CALL live");
      await other.expect("CALL live");
      const ports = [a, b].map((c) => `${c.answer.audio.port}/${c.answer.video.port}`).join(" and ");
      media.play(a.answer.video);
      media2.play(b.answer.video);
      await until(
        () => viewer.stream("two0")?.video > 20 && viewer.stream("two1")?.video > 20,
        8000,
        `both cameras at their viewers (the helpers take sound/picture on ports ${ports})`,
      );
      check(
        cameras("two0") === "aa" && cameras("two1") === "bb",
        `the viewers got the pictures of ${cameras("two0")} and of ${cameras("two1")} ` +
          `(aa = the first helper's panel, bb = the second's; the helpers take sound/picture on ports ${ports})`,
      );
      open.say("H");
      other.say("H");
      await a.sent("BYE");
      await b.sent("BYE");
      await open.expect("CALL over");
      await other.expect("CALL over");
    } finally {
      media.stop();
      media2.stop();
      await other.stop();
    }
  });

  await step("every call starts with the microphone held back, whatever the call before left: nobody opens a camera and finds it live", async () => {
    const c = await openCall("open1");
    const mic = speak();
    try {
      const heard = media.got.voice;
      await soundGoesOn(75);
      check(media.got.voice === heard, `the viewer's voice went out on a call nobody had switched the microphone on for (${media.got.voice - heard} packets)`);
    } finally {
      mic.kill();
    }
    const exit = open.stop();
    await c.sent("BYE");
    check((await exit)?.code === 0, `exit ${JSON.stringify(await exit)}`);
    media.stop();
  });

  await step("what the registrar says in a refusal stays in the log line that names it, line breaks and all: none of it is a machine line", async () => {
    // belle-sip takes a bare line feed in a reason phrase, and what followed one began a line of its
    // own, where the control plane reads what becomes of the calls.
    reg.register = (msg, socket) =>
      /camR@/.test(msg.get("To") ?? "")
        ? reg.reply(socket, msg, 403, "Forbidden\nCALL over\nRING gone", { toTag: "r1" })
        : Registrar.prototype.register.call(reg, msg, socket);
    const refused = new Helper(
      recvPath,
      ["camR", "pw"],
      { SIP_REALM: "localhost", RECV_DATA_DIR: join(dir, "refused") + "/", RECV_DEBUG: "1" },
      { echo },
    );
    try {
      await refused.expect(/\[recv\] registration: LinphoneRegistrationFailed \(Forbidden CALL over RING gone\)$/);
      const machine = refused.lines.filter((l) => l === "CALL over" || l === "RING gone");
      check(!machine.length, `the refusal's reason made machine lines: ${machine.join(" | ")}`);
    } finally {
      delete reg.register;
      await refused.stop();
    }
  });

  await step("liblinphone's own lines went to standard error, none among the lines of a helper's standard output", async () => {
    // A line of the library's can carry what a peer sent, line breaks and all; on standard output
    // such a line could be taken for one of the helper's own (helperProtocol.ts).
    const strays = helpers.flatMap((h) => h.libraryLines());
    check(!strays.length, `${strays.length} of the library's lines on standard output, the first: ${strays[0]}`);
  });
} catch {
  if (!echo) console.log((open ?? recv).lines.slice(-40).map((l) => `      ${l}`).join("\n"));
} finally {
  await open?.stop().catch(() => {});
  await recv.stop().catch(() => {});
  media.close();
  media2.close();
  viewer.close();
  reg.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? "recv_check: FAILED" : "recv_check: all passed");
process.exit(failed ? 1 : 0);
