import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { TalkCall } from "./announce.js";
import { controlHandler, type HelperProcs } from "./cameraPipeline.js";
import type { AvailableDevice, DeviceCallOpts, PlaceAnswer } from "./ipercom.js";
import type { HelperChild } from "./proc.js";
import { stableUuid } from "./util.js";
import {
  MIC_FIFO,
  TALK_FIFO,
  VideoService,
  type CameraSession,
  type IpercomCamera,
  type StoredAccount,
  type VideoOptions,
  type VideoTiming,
} from "./video.js";

// The Ipercom camera service on stand-ins: a recv whose lines the test writes, a session whose places
// answer when the test says so, and no socket, file or process. go2rtc and the control endpoint are
// the pipeline's (cameraPipeline.test.ts); what stream.sh and talk.sh get from these cameras through
// it is tested here, on the pipeline's own handler.

/** A stand-in for recv: records what the service writes to its stdin and which signals it gets; the
 *  test feeds its stdout lines and decides when it exits. */
class FakeChild extends EventEmitter implements HelperChild {
  pid = 4711;
  stdin = new PassThrough();
  stdout = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: NodeJS.Signals[] = [];
  cmds: string[] = []; // the command lines written to stdin and not yet taken by the test

  constructor(
    public args: string[],
    public env: NodeJS.ProcessEnv,
  ) {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (d: string) => this.cmds.push(...d.split("\n").filter(Boolean)));
    this.stdin.on("error", () => {});
  }
  kill(signal: NodeJS.Signals = "SIGTERM") {
    this.kills.push(signal);
    return true;
  }
  exit(code = 0) {
    this.exitCode = code;
    this.emit("exit", code);
  }
}

class FakeProcs implements HelperProcs {
  spawns: FakeChild[] = [];
  fifos: string[] = [];
  spawn(_command: string, args: string[], env: NodeJS.ProcessEnv): HelperChild {
    const c = new FakeChild(args, env);
    this.spawns.push(c);
    return c;
  }
  mkfifo(path: string): void {
    this.fifos.push(path);
  }
}

const REALM = "sip.urmet.com";
const FRONT = "01010101__00"; // the cameras' panels, as the place lists them and as a ring names them
const BACK = "01010102__00";
const cam = (name: string, topologicalCode: string, callType = "calling_station"): AvailableDevice => ({
  name,
  callType,
  topologicalCode,
  vdsTypes: "v1",
  sipDestination: "",
});

/** One request to a place, and the place's answer to it for the test to give. */
interface Asked {
  type: "call" | "cancel";
  cam: string; // the camera's panel
  place: string;
  answer(a: PlaceAnswer): void;
}

/** A stand-in for the session: two places, the first with two cameras and a flat's intercom. */
class FakeSession implements CameraSession {
  realm = REALM;
  places: { id: string; incomingUser: string; incomingPw: string; receivesOnly?: boolean }[] = [
    { id: "p1", incomingUser: "chan1", incomingPw: "pw1" },
    { id: "p2", incomingUser: "chan2", incomingPw: "pw2" },
  ];
  devices: Record<string, AvailableDevice[] | Error> = {
    p1: [cam("Front", FRONT), cam("Flat 4", "01010004__00", "intercom"), cam("Back", BACK)],
  };
  created = 0; // camera accounts made
  asked: Asked[] = [];
  replies: string[] = []; // what recv handed on
  /** The next request does not reach its place. */
  undelivered?: Error;
  /** The next request is delivered when this resolves. */
  hold?: Promise<void>;
  /** What a place answers by itself; without an entry the test answers (or nobody does). */
  auto: { call?: PlaceAnswer; cancel?: PlaceAnswer } = { cancel: { outcome: "accepted" } };

  async listDevices(placeId: string) {
    const d = this.devices[placeId] ?? [];
    if (d instanceof Error) throw d;
    return d;
  }
  async createUniqueSipAccount() {
    this.created++;
    return { username: `cfwunique_cam${this.created}`, password: "campw" };
  }
  callDevice(opts: DeviceCallOpts, placeId: string) {
    return this.ask("call", opts, placeId);
  }
  cancelCall(opts: DeviceCallOpts, placeId: string) {
    return this.ask("cancel", opts, placeId);
  }
  replyArrived(text: string) {
    this.replies.push(text);
  }
  private async ask(type: "call" | "cancel", opts: DeviceCallOpts, place: string) {
    const failure = this.undelivered;
    this.undelivered = undefined;
    if (failure) throw failure;
    const hold = this.hold;
    this.hold = undefined;
    await hold;
    let answer!: (a: PlaceAnswer) => void;
    const answered = new Promise<PlaceAnswer>((r) => (answer = r));
    this.asked.push({ type, cam: opts.topologicalCode, place, answer });
    const auto = this.auto[type];
    if (auto) answer(auto);
    return { answer: answered };
  }
  /** What went to the places, in order: "call Front's panel", "cancel ...". */
  log() {
    return this.asked.map((a) => `${a.type} ${a.cam}`);
  }
  last() {
    return this.asked[this.asked.length - 1];
  }
}

/** Let stream events and awaited promises settle. */
async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const out = (name: string | number) => `rtsp://127.0.0.1:8554/${typeof name === "number" ? `urmet_cam_${name}` : name}`;
/** An announcement that got its call: `over` turns true when its time on that call has ended. */
function begun(call: false | TalkCall) {
  assert.ok(call, "the announcement got no call");
  const seen = { over: false };
  void call.over.then(() => (seen.over = true));
  return seen;
}
const ACCEPTED: PlaceAnswer = { outcome: "accepted" };
const BUSY: PlaceAnswer = { outcome: "refused", code: 4, why: "busy" };

function harness(opts: Partial<VideoOptions> = {}, timing: Partial<VideoTiming> = {}) {
  const procs = new FakeProcs();
  const session = new FakeSession();
  const disk = { store: {} as Record<string, StoredAccount> };
  const micOff: number[] = [];
  const make = () => {
    const svc = new VideoService(session, {
      placeIds: ["p1"],
      email: "user@example.com",
      system: {
        procs,
        loadAccounts: () => disk.store,
        saveAccounts: (s) => void (disk.store = s),
        mkdir: () => {},
      },
      // The waits of the call flow, in milliseconds a test can sit through.
      timing: { switchDebounceMs: 60, switchSettleMs: 5, endWaitMs: 40, panelCallWaitMs: 60, stopWaitMs: 30, respawnMs: 10, ...timing },
      ...opts,
    });
    svc.onMicrophoneOff = (c) => void micOff.push((c as IpercomCamera).index);
    return svc;
  };
  const h = {
    svc: make(),
    make,
    procs,
    session,
    disk,
    micOff,
    recv: () => procs.spawns[procs.spawns.length - 1],
    /** Lines from recv, and time for the service to act on them. */
    async say(...lines: string[]) {
      for (const l of lines) h.recv().stdout.write(l + "\n");
      await flush();
    },
    /** The commands recv was sent since the last look. */
    sent() {
      return h.recv().cmds.splice(0);
    },
    /** A request to the control endpoint, as stream.sh and talk.sh make them (go2rtc's RTSP port
     *  being 8554). */
    async http(url: string) {
      const res = { code: 0, body: "" };
      const reply = {
        writeHead(code: number) {
          res.code = code;
          return reply;
        },
        end(body = "") {
          res.body = body;
        },
      };
      await controlHandler(h.svc.cameras(), 8554)({ url } as IncomingMessage, reply as unknown as ServerResponse);
      return res;
    },
    /** Camera i's call, asked for by a viewer and up. */
    async up(i: number) {
      const view = h.svc.view(i, out(i));
      await flush();
      h.session.last().answer(ACCEPTED);
      await h.say("CALL answered", "CALL live");
      assert.deepEqual(await view, { ok: true });
      h.sent();
    },
  };
  return h;
}

/** A started service. */
async function started(opts: Partial<VideoOptions> = {}, timing: Partial<VideoTiming> = {}) {
  const h = harness(opts, timing);
  assert.equal(await h.svc.start(), true);
  return h;
}

// ---- start --------------------------------------------------------------------------------------

test("start(): the cameras of every Ipercom place, one camera account, one recv", async () => {
  const h = harness({ placeIds: ["p1", "p2"] });
  h.session.devices.p2 = [cam("Garage", "02010101__00")];
  assert.equal(await h.svc.start(), true);
  // The flat's intercom is no camera.
  assert.deepEqual(
    h.svc.cameras().map((c) => `${c.index} ${c.name} ${c.placeId}`),
    ["0 Front p1", "1 Back p1", "2 Garage p2"],
  );
  assert.deepEqual(h.svc.placesServed(), ["p1", "p2"]);
  assert.equal(h.session.created, 1);
  assert.equal(h.disk.store.shared.username, "cfwunique_cam1");
  assert.equal(h.disk.store.shared.email, "user@example.com");

  assert.equal(h.procs.spawns.length, 1);
  const recv = h.recv();
  assert.deepEqual(recv.args, ["cfwunique_cam1", "campw"]);
  assert.equal(recv.env.SIP_REALM, REALM);
  // The registrar binding of the process: a restart must replace it, not add one.
  assert.equal(recv.env.RECV_UUID, stableUuid("urmet-recv:cfwunique_cam1"));
  assert.equal(recv.env.RECV_RING_ACCOUNTS, "chan1 pw1\nchan2 pw2");
  assert.equal(recv.env.RECV_AUDIO_IN, TALK_FIFO);
  assert.equal(recv.env.RECV_MIC_IN, undefined, "two-way audio is off");
  assert.equal(recv.env.RECV_AUDIO_OPEN, undefined);
  assert.deepEqual(h.procs.fifos, [TALK_FIFO]);
  assert.equal(h.svc.talkBack, false);

  // What the pipeline and the entities get of a camera: its place, what tells it apart there (the
  // panel's code, which is in its entities' ids), and no microphone while two-way audio is off.
  assert.deepEqual(
    h.svc.cameras().map((c) => [c.placeId, c.key, c.micFifo]),
    [
      ["p1", FRONT, undefined],
      ["p1", BACK, undefined],
      ["p2", "02010101__00", undefined],
    ],
  );
});

test("start(): the stored account is used again, and made anew for another login, another realm or a near expiry", async () => {
  const h = harness();
  await h.svc.start();
  assert.equal(h.session.created, 1);
  const first = h.disk.store.shared;

  await h.make().start();
  assert.equal(h.session.created, 1, "a restart makes no account");
  assert.deepEqual(h.recv().args, ["cfwunique_cam1", "campw"]);

  h.disk.store = { shared: { ...first, email: "other@example.com" } };
  await h.make().start();
  assert.equal(h.session.created, 2);

  h.disk.store = { shared: { ...first, realm: "sip.elsewhere.example" } };
  await h.make().start();
  assert.equal(h.session.created, 3);

  h.disk.store = { shared: { ...first, expiryMs: Date.now() + 6 * 24 * 3600 * 1000 } };
  await h.make().start();
  assert.equal(h.session.created, 4);
  assert.deepEqual(h.recv().args, ["cfwunique_cam4", "campw"]);
});

test("start(): no camera, no video; a place that cannot be asked is passed over", async () => {
  const none = harness();
  none.session.devices.p1 = [cam("Flat 4", "01010004__00", "intercom")];
  assert.equal(await none.svc.start(), false);
  assert.equal(none.procs.spawns.length, 0);
  assert.equal(none.session.created, 0);
  assert.deepEqual(none.svc.cameras(), []);

  const one = harness({ placeIds: ["p1", "p2"] });
  one.session.devices.p1 = new Error("get_available_devices_req: no reply");
  one.session.devices.p2 = [cam("Garage", "02010101__00")];
  assert.equal(await one.svc.start(), true);
  assert.deepEqual(one.svc.cameras().map((c) => c.name), ["Garage"]);
});

test("two-way audio: recv gets the microphone FIFO, and with open-at-start answers with the audio open", async () => {
  const h = await started({ twoWayAudio: true, micOpenAtStart: true });
  assert.equal(h.recv().env.RECV_MIC_IN, MIC_FIFO);
  assert.deepEqual(h.svc.cameras().map((c) => c.micFifo), [MIC_FIFO, MIC_FIFO], "one microphone for whichever camera is on");
  assert.equal(h.recv().env.RECV_AUDIO_OPEN, "1");
  assert.deepEqual(h.procs.fifos, [MIC_FIFO, TALK_FIFO]);
  assert.equal(h.svc.talkBack, true);
  const listenOnly = await started({ twoWayAudio: true });
  assert.equal(listenOnly.recv().env.RECV_AUDIO_OPEN, undefined);
});

// ---- a view, and what the place says to it --------------------------------------------------------

test("a view: recv is told the viewer's address, the place is asked, and the viewer is answered when the call is up", async () => {
  const h = await started();
  let result: unknown;
  void h.svc.view(0, out(0)).then((r) => (result = r));
  await flush();
  assert.deepEqual(h.sent(), [`V ${out(0)}`]);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`]);
  assert.equal(h.session.last().place, "p1");

  // The place's answer comes to the camera account: recv hands it on, the session matches it.
  await h.say('MESSAGE {"id":7,"type":"call_device_resp","result":0}');
  assert.deepEqual(h.session.replies, ['{"id":7,"type":"call_device_resp","result":0}']);
  h.session.last().answer(ACCEPTED);
  await h.say("CALL answered");
  assert.equal(result, undefined, "the panel's call came, its media does not run yet");
  await h.say("CALL live");
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(h.sent(), [], "nothing more was asked of recv");
  assert.deepEqual(h.session.log(), [`call ${FRONT}`]);
});

test("refused: the viewer hears the place's reason at once, nothing is taken back or tried again, and the slot is free", async () => {
  const h = await started();
  const view = h.svc.view(0, out(0));
  await flush();
  h.session.last().answer(BUSY);
  assert.deepEqual(await view, { ok: false, why: "the place refused the call: busy (result 4)" });
  await sleep(80); // longer than any wait of the flow
  assert.deepEqual(h.session.log(), [`call ${FRONT}`], "one request: no second try, no cancel");
  assert.deepEqual(h.sent(), [`V ${out(0)}`]);

  // The other camera is asked for straight away: nothing holds the slot.
  void h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.sent(), [`V ${out(1)}`]);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `call ${BACK}`]);
});

test("no answer from the place and no call: given up, and the request is taken back there", async () => {
  const h = await started();
  const view = h.svc.view(0, out(0));
  await flush();
  h.session.last().answer({ outcome: "silence" }); // the 15 s a request has are over
  assert.deepEqual(await view, { ok: false, why: "the place did not answer the request for the call, and no call came" });
  await flush();
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `cancel ${FRONT}`]);
  assert.deepEqual(h.sent(), [`V ${out(0)}`], "recv had no call to hang up");
});

test("accepted, but the panel's call does not come in its time: given up and taken back", async () => {
  const h = await started();
  const t0 = Date.now();
  const view = h.svc.view(0, out(0));
  await flush();
  h.session.last().answer(ACCEPTED);
  const r = await view;
  assert.ok(Date.now() - t0 >= 55, "the panel had its time");
  assert.deepEqual(r, { ok: false, why: "the place accepted the request, but the panel's call did not come within 0.06 s" });
  await flush();
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `cancel ${FRONT}`]);
});

test("the call outruns its answer: once recv has it, what the place says or does not say changes nothing", async () => {
  for (const late of [BUSY, { outcome: "silence" } as PlaceAnswer]) {
    const h = await started();
    const view = h.svc.view(0, out(0));
    await flush();
    await h.say("CALL answered");
    h.session.last().answer(late);
    await flush();
    await h.say("CALL live");
    assert.deepEqual(await view, { ok: true });
    await sleep(80);
    assert.deepEqual(h.session.log(), [`call ${FRONT}`]);
    assert.deepEqual(h.sent(), [`V ${out(0)}`]);
  }
});

test("a request that does not reach the place: the viewer is told so without the error's text, and the slot is free", async () => {
  const h = await started();
  h.session.undelivered = new Error("call_device_req: SIP send status 404; the place's gateway is still sip:gw1@sip.urmet.com");
  const r = await h.svc.view(0, out(0));
  assert.deepEqual(r, { ok: false, why: "the request did not reach the camera's place (the add-on's log says why)" });
  assert.deepEqual(h.session.log(), [], "nothing is out, so nothing is taken back");
  void h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.session.log(), [`call ${BACK}`]);
});

test("a panel's call that no request is waiting for is hung up", async () => {
  const h = await started();
  await h.say("CALL answered", "CALL live");
  assert.deepEqual(h.sent(), ["H"]);
  await h.say("CALL over");
  // ...also one that comes after its request was refused.
  const view = h.svc.view(0, out(0));
  await flush();
  h.session.last().answer(BUSY);
  await view;
  h.sent();
  await h.say("CALL answered");
  assert.deepEqual(h.sent(), ["H"]);
});

// ---- the end of a call ----------------------------------------------------------------------------

test("a call the panel ends leaves the record: the next camera is asked for without a hang-up or a wait", async () => {
  const h = await started();
  await h.up(0);
  await h.say("CALL over");
  const t0 = Date.now();
  void h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.sent(), [`V ${out(1)}`]);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `call ${BACK}`]);
  assert.ok(Date.now() - t0 < 30);
});

test("a call recv ends by itself is over with its CALL over; the same camera is then asked for anew", async () => {
  const h = await started();
  await h.up(0);
  await h.say("CALL hangup nobody watched it for 10 s");
  assert.deepEqual(h.sent(), [], "recv is ending it: nothing to ask of it");
  await h.say("CALL over");
  void h.svc.view(0, out(0));
  await flush();
  assert.deepEqual(h.sent(), [`V ${out(0)}`]);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `call ${FRONT}`], "a new request, not a call that is gone");
});

test("recv's own hang-up, arriving during a switch, ends the old call and leaves the next camera's request alone", async () => {
  const h = await started();
  await h.up(0);
  const next = h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.sent(), ["H"]);
  await h.say("CALL hangup nobody watched it for 10 s", "CALL over");
  await sleep(20);
  assert.deepEqual(h.sent(), [`V ${out(1)}`]);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `call ${BACK}`], "the request for the next camera is not cancelled");
  h.session.last().answer(ACCEPTED);
  await h.say("CALL answered", "CALL live");
  assert.deepEqual(await next, { ok: true });
});

test("hangup(): recv hangs the call up, and it is done when recv says the call is over", async () => {
  const h = await started();
  assert.equal(await h.svc.hangup("p1"), false, "no call is up");
  await h.up(0);
  assert.equal(await h.svc.hangup("p2"), false, "not a call of that place");
  let done = false;
  const hung = h.svc.hangup("p1").then((r) => ((done = true), r));
  await flush();
  assert.deepEqual(h.sent(), ["H"]);
  assert.equal(done, false);
  await h.say("CALL over");
  assert.equal(await hung, true);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`], "a call that was up is not cancelled at the place");
  assert.equal(await h.svc.hangup("p1"), false);
});

test("a hang-up that recv does not confirm goes on after its wait", async () => {
  const h = await started();
  await h.up(0);
  const t0 = Date.now();
  assert.equal(await h.svc.hangup("p1"), true);
  assert.ok(Date.now() - t0 >= 35);
});

// ---- one call at a time ---------------------------------------------------------------------------

test("a switch: the call is hung up, its end awaited, then the next camera asked for; the one displaced must wait a moment", async () => {
  const h = await started();
  await h.up(0);
  const next = h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.sent(), ["H"]);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`], "not before the call is over");
  await h.say("CALL over");
  await sleep(20); // the settle time
  assert.deepEqual(h.sent(), [`V ${out(1)}`]);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `call ${BACK}`]);

  // The camera that was displaced does not take the slot straight back...
  assert.deepEqual(await h.svc.view(0, out(0)), { ok: false, why: "another camera was opened in its place a moment ago" });
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `call ${BACK}`]);
  // ...but a little later it does, and whoever waited for the other camera hears why they lost it.
  await sleep(70);
  void h.svc.view(0, out(0));
  assert.deepEqual(await next, { ok: false, why: "another camera was opened" });
});

test("switching away from a request still out: it is taken back, and the next request waits for the place's word", async () => {
  const h = await started();
  h.session.auto.cancel = undefined; // the place takes its time over the cancel
  const first = h.svc.view(0, out(0));
  await flush();
  void h.svc.view(1, out(1));
  assert.deepEqual(await first, { ok: false, why: "another camera was opened" });
  await sleep(20); // the settle time is over
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `cancel ${FRONT}`], "the next request is not out yet");
  assert.deepEqual(h.sent(), [`V ${out(0)}`, `V ${out(1)}`], "recv had nothing to hang up");
  h.session.last().answer(ACCEPTED); // "the request is off"
  await flush();
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `cancel ${FRONT}`, `call ${BACK}`]);
});

test("...but not for ever: without a word from the place the next request goes out after the wait", async () => {
  const h = await started();
  h.session.auto.cancel = undefined;
  void h.svc.view(0, out(0));
  await flush();
  void h.svc.view(1, out(1));
  await sleep(25);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `cancel ${FRONT}`]);
  await sleep(50); // endWaitMs
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `cancel ${FRONT}`, `call ${BACK}`]);
});

test("a panel's call that comes while its request is being taken back is hung up at recv", async () => {
  const h = await started();
  void h.svc.view(0, out(0));
  await flush();
  h.sent();
  let deliver!: () => void;
  h.session.hold = new Promise((r) => (deliver = r));
  const hung = h.svc.hangup("p1");
  await flush();
  await h.say("CALL answered"); // the two crossed
  deliver();
  await flush();
  assert.deepEqual(h.sent(), ["H"]);
  await h.say("CALL over");
  assert.equal(await hung, true);
});

test("a second view while a camera is waited for by an announcement on another one is refused", async () => {
  const h = await started();
  assert.ok(await h.svc.startTalk(0));
  assert.deepEqual(await h.svc.view(1, out(1)), { ok: false, why: "an announcement is playing on another camera" });
});

// ---- coming back to what is up --------------------------------------------------------------------

test("a viewer who comes back to a call that is up gets it at once: no request, the new address and a keyframe", async () => {
  const h = await started();
  await h.up(0);
  assert.deepEqual(await h.svc.view(0, out("again")), { ok: true });
  assert.deepEqual(h.sent(), [`V ${out("again")}`, "K"]);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`]);
});

test("the same camera asked for again while its request is out: one new request, and both askers get its outcome", async () => {
  const h = await started();
  const first = h.svc.view(0, out(0));
  await flush();
  const second = h.svc.view(0, out(0));
  await flush();
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `cancel ${FRONT}`, `call ${FRONT}`]);
  h.session.last().answer(ACCEPTED);
  await h.say("CALL answered", "CALL live");
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await second, { ok: true });
});

// ---- the doorbell ring recv holds -----------------------------------------------------------------

test("the camera of a ringing panel shows the ring: no request to the place, and the viewer is answered when it is shown", async () => {
  const h = await started();
  await h.say(`RING held ${FRONT}`);
  let result: unknown;
  void h.svc.view(0, out(0)).then((r) => (result = r));
  await flush();
  assert.deepEqual(h.sent(), [`V ${out(0)}`, "E"]);
  assert.equal(result, undefined);
  await h.say("RING shown");
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(h.session.log(), []);

  // The other panel's camera is a normal call (it is not the one ringing); the ring keeps ringing.
  await h.say("RING gone");
  void h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.sent(), [`V ${out(1)}`], "the ring's viewer was dropped with the ring: no switch, no hang-up");
  assert.deepEqual(h.session.log(), [`call ${BACK}`]);
});

test("a place that only receives calls: no call is asked for and none of another camera's ended, the viewer is told why; its ring is shown like any other", async () => {
  const YARD = "02010101__00";
  const h = harness({ placeIds: ["p1", "p2"] });
  h.session.devices.p2 = [cam("Yard", YARD)];
  assert.equal(await h.svc.start(), true); // cameras: 0 Front and 1 Back at p1, 2 Yard at p2
  h.session.places[0].receivesOnly = true; // what the cloud says of p1, read at a (re)connect
  await h.up(2);

  assert.deepEqual(await h.svc.view(0, out(0)), { ok: false, why: "the place only receives calls" });
  assert.equal(await h.svc.startTalk(1), false, "an announcement gets no call there either");
  assert.deepEqual(h.session.log(), [`call ${YARD}`], "the place was asked for nothing, and the other camera's call was not taken back");
  assert.deepEqual(h.sent(), [], "recv was told of no viewer and no announcement, and its call was left alone");
  const hung = h.svc.hangup("p2");
  await flush();
  assert.deepEqual(h.sent(), ["H"]);
  await h.say("CALL over");
  assert.equal(await hung, true, "the other place's call was still up");

  // The ring its panel makes is the picture it has: shown as any ring is, with no request to the place.
  await h.say(`RING held ${FRONT}`);
  let result: unknown;
  void h.svc.view(0, out(0)).then((r) => (result = r));
  await flush();
  assert.deepEqual(h.sent(), [`V ${out(0)}`, "E"]);
  await h.say("RING shown");
  assert.deepEqual(result, { ok: true });
  // ...and the other panel of that place, which does not ring, still has none.
  assert.deepEqual(await h.svc.view(1, out(1)), { ok: false, why: "the place only receives calls" });
  await h.say("RING gone");
  assert.deepEqual(h.session.log(), [`call ${YARD}`], "nothing was asked of the place that only receives calls");

  // The cloud no longer lists it so (the session's place is updated in place at a reconnect).
  h.session.places[0].receivesOnly = false;
  void h.svc.view(0, out(0));
  await flush();
  assert.equal(h.session.last().place, "p1");
  assert.equal(h.session.last().cam, FRONT);
});

test("a request that is out when its place turns into one that only receives calls is not repeated: asked for again, it is taken back", async () => {
  const h = await started();
  const first = h.svc.view(0, out(0));
  await flush();
  assert.deepEqual(h.session.log(), [`call ${FRONT}`]);
  h.session.places[0].receivesOnly = true; // a reconnect read the places again meanwhile
  // The same viewer asks again (go2rtc does, for a stream that has not started).
  assert.deepEqual(await h.svc.view(0, out(0)), { ok: false, why: "the place only receives calls" });
  assert.deepEqual(await first, { ok: false, why: "the place only receives calls" }, "whoever waited on the first request is told too");
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `cancel ${FRONT}`], "taken back, and not asked for again");
  // Nothing holds the slot: once the cloud says otherwise the camera is asked for like any.
  h.session.places[0].receivesOnly = false;
  void h.svc.view(0, out(0));
  await flush();
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `cancel ${FRONT}`, `call ${FRONT}`]);
});

test("a ring that is gone, or has no picture, when its camera is opened: the viewer is told", async () => {
  const gone = await started();
  await gone.say(`RING held ${FRONT}`);
  const v1 = gone.svc.view(0, out(0));
  await flush();
  await gone.say("RING gone");
  assert.deepEqual(await v1, { ok: false, why: "the ring ended" });

  const dark = await started();
  await dark.say(`RING held ${FRONT}`);
  const v2 = dark.svc.view(0, out(0));
  await flush();
  await dark.say("RING dark");
  assert.deepEqual(await v2, { ok: false, why: "the panel is ringing, and its ring has no picture" });
  // The slot is free again, and the panel still rings: its camera is still the ring.
  void dark.svc.view(0, out(0));
  await flush();
  assert.deepEqual(dark.sent().slice(-2), [`V ${out(0)}`, "E"]);
});

test("a ring that reaches a camera request already out: the request is taken back and its viewer gets the ring", async () => {
  const h = await started();
  const view = h.svc.view(0, out(0));
  await flush();
  h.sent();
  await h.say(`RING held ${FRONT}`);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `cancel ${FRONT}`]);
  assert.deepEqual(h.sent(), [`V ${out(0)}`, "E"]);
  await h.say("RING shown");
  assert.deepEqual(await view, { ok: true });
});

test("a ring recv answers that nobody is waiting for is hung up", async () => {
  const h = await started();
  await h.say(`RING held ${FRONT}`, "RING answered", "CALL live");
  assert.deepEqual(h.sent(), ["H"]);
});

// ---- announcements --------------------------------------------------------------------------------

test("an announcement: its camera's call is asked for, recv is told to play on it, and the slot is held until recv says it is over", async () => {
  const h = await started();
  const talk = begun(await h.svc.startTalk(0));
  assert.deepEqual(h.sent(), ["V", "T"], "nobody watches: no address to publish to");
  assert.deepEqual(h.session.log(), [`call ${FRONT}`]);
  h.session.last().answer(ACCEPTED);
  await h.say("CALL answered", "CALL live");

  const refused = { ok: false, why: "an announcement is playing on another camera" };
  assert.deepEqual(await h.svc.view(1, out(1)), refused);
  await h.say("TALK done 7"); // not this announcement's
  assert.deepEqual(await h.svc.view(1, out(1)), refused);
  assert.equal(talk.over, false);
  await h.say("TALK done 1");
  assert.equal(talk.over, true, "whoever writes the clip is told that its time on the call is over");
  void h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.sent(), ["H"], "the slot is free: the other camera switches the call away");
});

test("an announcement rides the call that is up, and a viewer of that camera keeps the picture", async () => {
  const h = await started();
  await h.up(0);
  assert.ok(await h.svc.startTalk(0));
  assert.deepEqual(h.sent(), ["T"]);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`]);
});

test("an announcement that replaces one still playing: recv hears when its own clip begins, and only for the latest", async () => {
  const h = await started();
  await h.up(0);
  const first = await h.svc.startTalk(0);
  const second = await h.svc.startTalk(0);
  assert.ok(first);
  assert.ok(second);
  assert.deepEqual(h.sent(), ["T", "T"]);
  first.begun?.();
  assert.deepEqual(h.sent(), [], "the replaced one's clip is not recv's business any more");
  second.begun?.();
  assert.deepEqual(h.sent(), ["P"], "the latest one's clip has begun: a clip that ends from here is its own");
  await h.say("TALK done 2");
  second.begun?.();
  assert.deepEqual(h.sent(), [], "nor once it is over");
});

test("an announcement to a ringing panel answers the ring, which then is the call", async () => {
  const h = await started();
  await h.say(`RING held ${FRONT}`);
  assert.ok(await h.svc.startTalk(0));
  assert.deepEqual(h.sent(), ["V", "R"]);
  assert.deepEqual(h.session.log(), [], "a ringing panel is not asked for a call");
  await h.say("RING answered", "CALL live");
  assert.deepEqual(h.sent(), [], "it is the call on record: nothing to hang up");
  // A viewer of that camera gets the call that is up.
  assert.deepEqual(await h.svc.view(0, out(0)), { ok: true });
  assert.deepEqual(h.sent(), [`V ${out(0)}`, "K"]);
});

test("an announcement on a ring that is on view keeps the viewer's stream where it is", async () => {
  const h = await started();
  await h.say(`RING held ${FRONT}`);
  const view = h.svc.view(0, out(0));
  await flush();
  await h.say("RING shown");
  await view;
  h.sent();
  assert.ok(await h.svc.startTalk(0));
  assert.deepEqual(h.sent(), ["R"]);
});

test("a ring that is over before it could be answered: no call is left on record, and the slot is free", async () => {
  const h = await started();
  await h.say(`RING held ${FRONT}`);
  assert.ok(await h.svc.startTalk(0));
  h.sent();
  await h.say("RING gone", "TALK done 1");
  void h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.sent(), [`V ${out(1)}`], "no announcement holds the slot, and there is no call to end first");
  assert.deepEqual(h.session.log(), [`call ${BACK}`]);
});

test("an announcement that gets no call does not keep the slot", async () => {
  const h = await started();
  h.session.undelivered = new Error("call_device_req: SIP send status 0");
  assert.equal(await h.svc.startTalk(0), false);
  assert.deepEqual(h.sent(), ["V"], "recv was told of no announcement, so there is none for it to give up");
  void h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.session.log(), [`call ${BACK}`], "the other camera is not refused for an announcement that never was");

  const down = await started();
  down.recv().exit(1);
  assert.equal(await down.svc.startTalk(0), false);
});

test("an announcement that cannot be asked for after the switch it needed gives its hold back", async () => {
  const h = await started();
  await h.up(1);
  const talk = h.svc.startTalk(0); // the call is with the other camera: that one is hung up first
  await flush();
  assert.deepEqual(h.sent(), ["H"]);
  h.recv().stdin.end(); // recv takes no more commands: it is going down, and its exit is not seen yet
  assert.equal(await talk, false);
  assert.deepEqual(
    await h.svc.view(1, out(1)),
    { ok: false, why: "the camera receiver is restarting" },
    "the other camera is not refused for an announcement that never was",
  );
});

test("an announcement whose call the place refuses is over at once: recv gives it up, the clip is not left waiting, the slot is free", async () => {
  const h = await started();
  const talk = begun(await h.svc.startTalk(0));
  h.sent();
  h.session.last().answer(BUSY);
  await flush();
  assert.deepEqual(h.sent(), ["H"], "recv waits for a call to play on, and would take the next camera's: it is told to give up");
  assert.equal(talk.over, true, "the clip must not wait for a call either");
  void h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `call ${BACK}`], "the other camera is asked for at once");
  await h.say("TALK done 1"); // recv's word on what it gave up: there is nothing left to end
  assert.deepEqual(h.sent(), [`V ${out(1)}`]);
});

test("hanging up a request that an announcement waits on gives the announcement up at recv too", async () => {
  const h = await started();
  const talk = begun(await h.svc.startTalk(0));
  h.sent();
  assert.equal(await h.svc.hangup("p1"), true);
  assert.deepEqual(h.session.log(), [`call ${FRONT}`, `cancel ${FRONT}`]);
  assert.deepEqual(h.sent(), ["H"], "no call to hang up there, but an announcement that waits for one");
  assert.equal(talk.over, true);

  // A call recv has in hand is hung up once, and recv ends the announcement with it.
  const up = await started();
  await up.up(0);
  const riding = begun(await up.svc.startTalk(0));
  up.sent();
  const hung = up.svc.hangup("p1");
  await flush();
  await up.say("TALK done 1", "CALL over");
  assert.equal(await hung, true);
  assert.deepEqual(up.sent(), ["H"]);
  assert.equal(riding.over, true);
});

test("a newer announcement for the same camera takes the hold over, and the older one's clip is off", async () => {
  const h = await started();
  const first = begun(await h.svc.startTalk(0));
  const second = begun(await h.svc.startTalk(0));
  assert.deepEqual(h.sent(), ["V", "T", "T"], "recv is told of both; the request for the call is the one that is out");
  assert.deepEqual(h.session.log(), [`call ${FRONT}`]);
  assert.deepEqual([first.over, second.over], [true, false]);
  await h.say("TALK done 1"); // the older one's
  assert.equal(second.over, false);
  await h.say("TALK done 2");
  assert.equal(second.over, true);

  // One that is overtaken while its call is still being prepared is not handed to recv at all.
  const busy = await started();
  await busy.up(1);
  const overtaken = busy.svc.startTalk(0); // waits for the other camera's call to end
  await flush();
  const newer = busy.svc.startTalk(0);
  await busy.say("CALL over");
  assert.equal(await overtaken, false);
  begun(await newer);
  assert.deepEqual(busy.sent(), ["H", "V", "T"], "one announcement at recv, the newer one's");
});

test("recv going away ends an announcement for whoever writes its clip", async () => {
  const h = await started();
  const talk = begun(await h.svc.startTalk(0));
  h.recv().exit(1);
  await flush();
  assert.equal(talk.over, true, "the next recv's first call must not get the clip");
});

// ---- the microphone switch ------------------------------------------------------------------------

test("the microphone switch is the call's: on only during its camera's call, and off again with it", async () => {
  const h = await started({ twoWayAudio: true });
  assert.equal(h.svc.setMicrophone(0, true), false, "no call on view");
  assert.equal(h.svc.talk(0), "its microphone switch is off");
  await h.up(0);
  assert.equal(h.svc.talk(0), "its microphone switch is off");
  assert.equal(h.svc.setMicrophone(1, true), false, "not the camera being viewed");
  assert.equal(h.svc.setMicrophone(0, true), true);
  assert.deepEqual(h.sent(), ["M"]);
  assert.equal(h.svc.talk(0), undefined);
  assert.deepEqual(h.sent(), ["M"]);
  assert.equal(h.svc.microphoneOn(0), true);

  assert.equal(h.svc.setMicrophone(0, false), false);
  assert.deepEqual(h.sent(), ["Q"]);
  assert.deepEqual(h.micOff, [], "a command is answered, not reported");

  h.svc.setMicrophone(0, true);
  await h.say("CALL over");
  assert.equal(h.svc.microphoneOn(0), false);
  assert.deepEqual(h.micOff, [0]);
  assert.equal(h.svc.talk(9), "no such camera");
});

test("a viewer who comes anew to a call still up finds the microphone off", async () => {
  const h = await started({ twoWayAudio: true });
  await h.up(0);
  h.svc.setMicrophone(0, true);
  h.sent();
  assert.deepEqual(await h.svc.view(0, out("again")), { ok: true });
  assert.deepEqual(h.sent(), ["Q", `V ${out("again")}`, "K"]);
  assert.deepEqual(h.micOff, [0]);
});

test("with the audio open from the start a microphone is let in held back, and the switch only unmutes", async () => {
  const h = await started({ twoWayAudio: true, micOpenAtStart: true });
  assert.equal(h.svc.talk(0), "this camera is not the one being viewed");
  await h.up(0);
  assert.equal(h.svc.talk(0), undefined);
  assert.deepEqual(h.sent(), ["M", "Q"]);
  assert.equal(h.svc.setMicrophone(0, true), true);
  assert.deepEqual(h.sent(), ["M"]);
});

test("switching the microphone on at a ring on view answers it, and the switch stays on for that call", async () => {
  const h = await started({ twoWayAudio: true });
  await h.say(`RING held ${FRONT}`);
  const view = h.svc.view(0, out(0));
  await flush();
  await h.say("RING shown");
  await view;
  h.sent();
  assert.equal(h.svc.setMicrophone(0, true), true);
  assert.deepEqual(h.sent(), ["M"]);
  await h.say("RING answered", "CALL live");
  assert.deepEqual(h.sent(), []);
  assert.equal(h.svc.microphoneOn(0), true);
  await h.say("CALL over");
  assert.deepEqual(h.micOff, [0]);
});

// ---- recv going away ------------------------------------------------------------------------------

test("recv exits: its call is gone with it and the slot free; it is started again, and its old lines count for nothing", async () => {
  const h = await started();
  await h.up(0);
  const old = h.recv();
  old.exit(1);
  await sleep(25);
  assert.equal(h.procs.spawns.length, 2);
  assert.deepEqual(h.recv().args, old.args);
  old.stdout.write("CALL answered\n");
  await flush();
  assert.deepEqual(h.sent(), [], "the new recv is not told to hang up a call of the old one");

  void h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.sent(), [`V ${out(1)}`], "no switch: nothing was left to end");
});

test("a request that is out when recv goes stays: the next recv is told its viewer, and takes the panel's call", async () => {
  const h = await started();
  const view = h.svc.view(0, out(0));
  await flush();
  h.recv().exit(1);
  await sleep(25);
  assert.deepEqual(h.sent(), [`V ${out(0)}`]);
  h.session.last().answer(ACCEPTED);
  await h.say("CALL answered", "CALL live");
  assert.deepEqual(await view, { ok: true });
});

test("no recv, no request: a camera opened while recv is away is refused, and takes no slot", async () => {
  const h = await started({}, { respawnMs: 60 });
  h.recv().exit(1);
  await flush();
  assert.deepEqual(await h.svc.view(0, out(0)), { ok: false, why: "the camera receiver is restarting" });
  assert.deepEqual(h.session.log(), []);
  await sleep(80);
  void h.svc.view(1, out(1));
  await flush();
  assert.deepEqual(h.session.log(), [`call ${BACK}`]);
});

test("a ring recv held is forgotten with it", async () => {
  const h = await started();
  await h.say(`RING held ${FRONT}`);
  h.recv().exit(1);
  await sleep(25);
  void h.svc.view(0, out(0));
  await flush();
  assert.deepEqual(h.sent(), [`V ${out(0)}`], "a camera call, not the ring's picture");
});

test("stop(): recv is told to end and waited for, and a viewer still waiting is answered", async () => {
  const h = await started();
  const view = h.svc.view(0, out(0));
  await flush();
  const stopped = h.svc.stop();
  assert.deepEqual(h.recv().kills, ["SIGTERM"]);
  assert.deepEqual(await view, { ok: false, why: "the add-on is stopping" });
  h.recv().exit(0);
  await stopped;
  await sleep(25);
  assert.equal(h.procs.spawns.length, 1, "a recv that was stopped is not started again");
});

// ---- the control endpoint -------------------------------------------------------------------------

test("the control endpoint: what stream.sh and talk.sh are told", async () => {
  const h = await started();
  assert.deepEqual(await h.http(`/call?cam=9&out=${out(9)}`), { code: 400, body: "no such camera" });
  assert.deepEqual(await h.http(`/call?cam=0x1&out=${out(0)}`), { code: 400, body: "no such camera" });
  assert.deepEqual(await h.http(`/call?out=${out(0)}`), { code: 400, body: "no such camera" });
  // The camera goes to the embedded go2rtc and nowhere else.
  assert.deepEqual(await h.http("/call?cam=0&out=rtsp://192.0.2.7:8554/urmet_cam_0"), { code: 400, body: "bad out" });
  assert.deepEqual(await h.http("/call?cam=0&out=rtsp://127.0.0.1:9999/urmet_cam_0"), { code: 400, body: "bad out" });
  assert.deepEqual(await h.http("/call?cam=0"), { code: 400, body: "bad out" });
  assert.deepEqual(await h.http("/hangup?cam=0"), { code: 404, body: "" });
  assert.deepEqual(await h.http("/talk?cam=0"), { code: 503, body: "two-way audio is off" });
  assert.deepEqual(h.session.log(), [], "none of these asked a place for anything");

  // /call is answered with what became of the call.
  h.session.auto.call = BUSY;
  assert.deepEqual(await h.http(`/call?cam=0&out=${out(0)}`), { code: 503, body: "the place refused the call: busy (result 4)" });
  h.session.auto.call = ACCEPTED;
  const asked = h.http(`/call?cam=1&out=${out(1)}`);
  await flush();
  await h.say("CALL answered", "CALL live");
  assert.deepEqual(await asked, { code: 200, body: "ok" });
});

// ---- a recv whose start throws ---------------------------------------------------------------------

test("start(): a recv whose start throws is a failed start in the log, never a throw; one the camera account cannot start is not tried again", async (t) => {
  // Node throws at the start for an argument it cannot hand on (a NUL, or one too long): the throw
  // came out of start() and ended the add-on, at every start, the cloud's account being the same.
  const warned = t.mock.method(console, "warn", () => {});
  const h = harness();
  h.procs.spawn = (_command, args) => {
    throw Object.assign(new TypeError(`The argument 'args[1]' must be a string without null bytes. Received '${args[1]}'`), {
      code: "ERR_INVALID_ARG_VALUE",
    });
  };
  assert.equal(await h.svc.start(), true); // the cameras are there; no call reaches them
  await sleep(40); // several respawn delays
  assert.equal(h.procs.spawns.length, 0);
  const lines = warned.mock.calls.map((c) => String(c.arguments[0]));
  assert.ok(lines.some((l) => l.includes("recv could not be started (ERR_INVALID_ARG_VALUE): not with the camera account")), lines.join("\n"));
  assert.ok(lines.every((l) => !l.includes("campw") && !l.includes("null bytes")), "Node's message, with the password, is not shown");

  // Any other failure is tried again like a recv that went.
  const again = harness();
  const real = again.procs.spawn.bind(again.procs);
  let refusals = 1;
  again.procs.spawn = (command, args, env) => {
    if (refusals-- > 0) throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" });
    return real(command, args, env);
  };
  assert.equal(await again.svc.start(), true);
  await sleep(40);
  assert.equal(again.procs.spawns.length, 1);
  assert.deepEqual(again.recv().args, ["cfwunique_cam1", "campw"]);
});
