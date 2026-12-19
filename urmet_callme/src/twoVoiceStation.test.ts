import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { PlaceData } from "./cloud.js";
import { Place } from "./place.js";
import type { HelperProcs } from "./cameraPipeline.js";
import type { HelperChild } from "./proc.js";
import {
  HelperTiming,
  micFifoOf,
  talkFifoOf,
  TwoVoiceStation,
  TwoVoiceStationOptions,
} from "./twoVoiceStation.js";

/** A stand-in for the station helper process: records what the service writes to its stdin and
 *  which signals it gets; the test feeds its stdout lines and decides when it exits. */
class FakeChild extends EventEmitter implements HelperChild {
  stdin = new PassThrough();
  stdout = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid: number | undefined = 4242; // started (failToStart: never was)
  kills: NodeJS.Signals[] = [];
  cmds = ""; // everything written to stdin so far

  constructor(
    public args: string[],
    public env: NodeJS.ProcessEnv,
  ) {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (d: string) => (this.cmds += d));
    this.stdin.on("error", () => {});
  }
  kill(signal: NodeJS.Signals = "SIGTERM") {
    this.kills.push(signal);
    return true;
  }
  /** The process ends on its own (or after a SIGTERM). */
  exit(code = 0) {
    this.exitCode = code;
    this.emit("exit", code);
  }
  /** The process is killed by a signal. */
  die(signal: NodeJS.Signals) {
    this.signalCode = signal;
    this.emit("exit", null);
  }
  /** The process could not be started: Node says so with an "error" and never an "exit". */
  failToStart(message: string) {
    this.pid = undefined;
    this.emit("error", new Error(message));
  }
  /** One stdout line from the helper. */
  say(line: string) {
    this.stdout.write(line + "\n");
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
const STATION = "00_1E_E0_03_38_F8";
const OTHER_STATION = "00_1E_E0_AA_BB_CC";

function place(over: Partial<PlaceData> = {}): Place {
  return new Place(
    {
      channel_number: "1",
      channel_id: "chan1",
      credentials: "pw1",
      out_credentials_username: STATION,
      device_uid: "dev1",
      device_name: "Door",
      uid_type: "1083/58A",
      ...over,
    },
    REALM,
  );
}

function service(p: Place, timing: Partial<HelperTiming> = {}, opts: Partial<TwoVoiceStationOptions> = {}) {
  const procs = new FakeProcs();
  const svc = new TwoVoiceStation([p], REALM, {
    keepaliveMs: 4000,
    prewarmHoldMs: 15000,
    talkDtmf: "4",
    audioAtStart: false,
    timing: { respawnMs: 10, restartExitMs: 20, cameraReplyMs: 50, openTimeoutMs: 200, switchTimeoutMs: 200, ...timing },
    procs,
    ...opts,
  });
  return { svc, procs };
}

/** Let stream events and awaited promises settle. */
async function flush(rounds = 6) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("start() spawns one helper per place with the channel account, the station URI and the mac header", () => {
  const p = place();
  const { svc, procs } = service(p);
  svc.start();
  assert.equal(procs.spawns.length, 1);
  const c = procs.spawns[0];
  assert.deepEqual(c.args, ["chan1", "pw1", `sip:${STATION}@${REALM}`]);
  assert.equal(c.env.STATION_MAC, "00:1E:E0:03:38:F8");
  assert.equal(c.env.STATION_AUDIO_IN, talkFifoOf(p.id));
  assert.ok(procs.fifos.includes(talkFifoOf(p.id)), "the announcement FIFO is (re)created");
});

test("video on: the helper gets STATION_VIDEO, so its pre-warm is the camera call", () => {
  const p = place();
  const off = service(p);
  off.svc.start();
  assert.equal(off.procs.spawns[0].env.STATION_VIDEO, undefined, "video off: the pre-warm is unchanged");
  const on = service(p, {}, { video: true });
  on.svc.start();
  assert.equal(on.procs.spawns[0].env.STATION_VIDEO, "1");
});

test("two-way audio: the helper gets the microphone FIFO only with video, and 'M' only while the camera is on", async () => {
  const p = place();
  // Off (the default), and on without video (nothing to ride on): no FIFO, no env, every request refused.
  for (const opts of [{ video: true }, { twoWayAudio: true }]) {
    const off = service(p, {}, opts);
    off.svc.start();
    assert.equal(off.procs.spawns[0].env.STATION_MIC_IN, undefined);
    assert.ok(!off.procs.fifos.includes(micFifoOf(p.id)));
    off.procs.spawns[0].say("CAMERA ok");
    await flush();
    assert.equal(off.svc.microphone(p.id), "two-way audio is off");
    assert.equal(off.procs.spawns[0].cmds, "");
  }

  const { svc, procs } = service(p, {}, { video: true, twoWayAudio: true });
  svc.start();
  const c = procs.spawns[0];
  assert.match(micFifoOf(p.id), /^\/tmp\/urmet_mic_[A-Za-z0-9_]+\.alaw$/, "the shape talk.sh accepts");
  assert.equal(c.env.STATION_MIC_IN, micFifoOf(p.id));
  assert.ok(procs.fifos.includes(micFifoOf(p.id)), "the microphone FIFO is created");
  // The microphone rides a view: with no picture on, talk.sh is told to ask again, and no call is placed.
  assert.equal(svc.microphone(p.id), "the camera is not being viewed");
  assert.equal(c.cmds, "");
  // A view starts with the microphone switch off, like the app's button: the viewer's microphone waits.
  c.say("CAMERA ok");
  await flush();
  assert.equal(svc.microphone(p.id), "its microphone switch is off");
  assert.equal(c.cmds, "");
  assert.equal(svc.setMicrophone(p.id, true), true);
  await flush();
  assert.equal(c.cmds, "M\n", "switched on: the helper opens the audio at once");
  assert.equal(svc.microphone(p.id), undefined, "and talk.sh is let in when it asks");
  await flush();
  assert.equal(c.cmds, "M\nM\n");
  c.say("CAMERA end");
  await flush();
  assert.equal(svc.microphone(p.id), "the camera is not being viewed");
  assert.equal(svc.microphone("nope"), "the station helper is not ready");
});

test("two-way audio: the microphone switch is the view's: off when it starts, off again when it ends", async () => {
  const p = place();
  const { svc, procs } = service(p, {}, { video: true, twoWayAudio: true });
  svc.start();
  assert.equal(svc.startVideo(), true);
  const c = procs.spawns[0];
  const wentOff: string[] = [];
  svc.onMicrophoneOff = (camera) => wentOff.push(camera.placeId);
  assert.equal(svc.microphoneOn(p.id), false, "off until someone switches it on");

  // With nobody watching there is no call for it to belong to: it does not take.
  assert.equal(svc.setMicrophone(p.id, true), false);
  assert.equal(svc.microphoneOn(p.id), false);
  assert.equal(svc.setMicrophone(p.id, false), false, "off is off");
  c.say("CAMERA ok");
  await flush();
  assert.equal(c.cmds, "", "and nothing of it is left for the view that starts next");
  assert.equal(svc.microphone(p.id), "its microphone switch is off");

  // On during the view: the helper opens the audio now, without waiting for talk.sh to ask.
  assert.equal(svc.setMicrophone(p.id, true), true);
  assert.equal(svc.microphoneOn(p.id), true);
  await flush();
  assert.equal(c.cmds, "M\n");
  // Off while the microphone flows: the helper discards it ('Q'), nothing is hung up; on brings it back.
  assert.equal(svc.setMicrophone(p.id, false), false);
  svc.setMicrophone(p.id, false); // no change, nothing sent twice
  await flush();
  assert.equal(c.cmds, "M\nQ\n");
  svc.setMicrophone(p.id, true);
  await flush();
  assert.equal(c.cmds, "M\nQ\nM\n");
  assert.deepEqual(wentOff, [], "commands are answered, not reported");

  // The view ends with the switch on: it is off again, whoever shows it is told, and the helper
  // holds the voice back ('Q'): the call can outlive the picture, and a voice still on its way must
  // not reach the entrance under a switch that reads off.
  c.say("CAMERA end");
  await flush();
  assert.equal(svc.microphoneOn(p.id), false);
  assert.deepEqual(wentOff, [p.id]);
  assert.equal(c.cmds, "M\nQ\nM\nQ\n");
  // The next view starts silent, whatever the last one ended with.
  c.say("CAMERA ok");
  await flush();
  assert.equal(svc.microphoneOn(p.id), false);
  assert.equal(svc.microphone(p.id), "its microphone switch is off");
  assert.equal(c.cmds, "M\nQ\nM\nQ\n");

  // A picture that fails, and a helper that dies, end the view the same way.
  svc.setMicrophone(p.id, true);
  c.say("CAMERA fail no answer");
  await flush();
  assert.equal(svc.microphoneOn(p.id), false);
  assert.equal(c.cmds, "M\nQ\nM\nQ\nM\nQ\n", "the helper holds it back after a picture that failed too");
  c.say("CAMERA ok");
  await flush();
  svc.setMicrophone(p.id, true);
  c.exit(1);
  assert.equal(svc.microphoneOn(p.id), false);
  assert.deepEqual(wentOff, [p.id, p.id, p.id]);
  assert.equal(svc.setMicrophone("nope", true), false, "an unknown place has no switch");
});

test("a place without a station gets no helper until placesRefreshed() or stationLearned() sees one", () => {
  const p = place({ out_credentials_username: "" });
  const { svc, procs } = service(p);
  svc.start();
  assert.equal(procs.spawns.length, 0);
  svc.placesRefreshed();
  assert.equal(procs.spawns.length, 0, "still no station");
  p.outgoingUser = STATION;
  svc.placesRefreshed();
  assert.equal(procs.spawns.length, 1, "the station is known now");
  svc.stationLearned(p.id);
  assert.equal(procs.spawns.length, 1, "same station: no second helper");
});

test("a changed station restarts the helper, but only once the old one has exited", async () => {
  const p = place();
  const { svc, procs } = service(p);
  svc.start();
  svc.stationLearned(p.id);
  await flush();
  assert.equal(procs.spawns.length, 1, "unchanged station: nothing to do");

  p.outgoingUser = OTHER_STATION;
  svc.stationLearned(p.id);
  await flush();
  const old = procs.spawns[0];
  assert.deepEqual(old.kills, ["SIGTERM"]);
  assert.equal(old.stdin.writable, false, "its stdin is closed too");
  assert.equal(procs.spawns.length, 1, "no replacement while the old helper still runs");

  old.exit(0);
  await flush();
  assert.equal(procs.spawns.length, 2);
  assert.equal(procs.spawns[1].args[2], `sip:${OTHER_STATION}@${REALM}`);
});

test("changed channel credentials restart the helper; one that ignores SIGTERM is killed first", async () => {
  const p = place();
  const { svc, procs } = service(p, { restartExitMs: 20 });
  svc.start();
  const old = procs.spawns[0];

  svc.placesRefreshed();
  await flush();
  assert.deepEqual(old.kills, [], "same account and station: untouched");

  p.incomingPw = "pw2";
  svc.placesRefreshed();
  await flush();
  assert.deepEqual(old.kills, ["SIGTERM"]);
  await sleep(40); // past restartExitMs with no exit
  assert.deepEqual(old.kills, ["SIGTERM", "SIGKILL"]);
  assert.equal(procs.spawns.length, 1, "still waiting for the kill to land");

  old.die("SIGKILL");
  await flush();
  assert.equal(procs.spawns.length, 2);
  assert.equal(procs.spawns[1].args[1], "pw2");
});

test("the delayed respawn after an exit never adds a second helper", async () => {
  const p = place();
  const { svc, procs } = service(p, { respawnMs: 10 });
  svc.start();
  procs.spawns[0].exit(1); // the helper died: a respawn is due in 10 ms
  await flush();
  p.outgoingUser = OTHER_STATION;
  svc.stationLearned(p.id); // no child right now -> spawns at once
  await flush();
  assert.equal(procs.spawns.length, 2);
  await sleep(30); // the respawn timer fires into a place that already has its helper
  assert.equal(procs.spawns.length, 2, "the timer's spawn is a no-op");
  assert.equal(procs.spawns[1].exitCode, null);
});

test("a dead helper is respawned after the respawn delay when nothing else did", async () => {
  const p = place();
  const { svc, procs } = service(p, { respawnMs: 10 });
  svc.start();
  procs.spawns[0].exit(1);
  await flush();
  assert.equal(procs.spawns.length, 1);
  await sleep(30);
  assert.equal(procs.spawns.length, 2);
});

test("a helper that could not be started is started again after the respawn delay, like one that exited", async () => {
  const p = place();
  const { svc, procs } = service(p, { respawnMs: 10 });
  svc.start();
  procs.spawns[0].failToStart("spawn station EAGAIN");
  await flush();
  assert.equal(procs.spawns.length, 1);
  await sleep(30);
  assert.equal(procs.spawns.length, 2, "started again");
  procs.spawns[1].emit("error", new Error("kill EPERM")); // an error of one that runs is no end
  await sleep(30);
  assert.equal(procs.spawns.length, 2);
  assert.deepEqual(procs.spawns[1].kills, []);
});

test("replies from a retired helper never answer the replacement's commands", async () => {
  const p = place();
  const { svc, procs } = service(p);
  svc.start();
  const old = procs.spawns[0];
  p.incomingPw = "pw2";
  svc.placesRefreshed();
  await flush();
  old.exit(0);
  await flush();
  const fresh = procs.spawns[1];

  let outcome: string | undefined;
  const opened = svc.open(p.id, "door").then(
    () => (outcome = "ok"),
    (e: Error) => (outcome = e.message),
  );
  await flush();
  assert.equal(fresh.cmds, "1\n", "the tone went to the new helper");

  old.say("RESULT 1 ok"); // a buffered line from the retired process
  await flush();
  assert.equal(outcome, undefined, "a stale reply must not resolve the new helper's command");

  fresh.say("RESULT 1 ok");
  await opened;
  assert.equal(outcome, "ok");
});

test("a restart fails the commands queued on the old helper instead of leaving them hanging", async () => {
  const p = place();
  const { svc, procs } = service(p);
  svc.start();
  const pending = svc.open(p.id, "gate");
  await flush();
  p.outgoingUser = OTHER_STATION;
  svc.stationLearned(p.id);
  await assert.rejects(pending, /restarting/);
});

test("CAMERA lines drive the camera flag; next camera goes to the helper with or without a viewer", async () => {
  const p = place();
  const { svc, procs } = service(p);
  svc.start();
  const c = procs.spawns[0];

  // Nobody watching: the helper decides (a "ready" call can be switched; no call at all cannot).
  const unwatched = svc.nextCamera(p.id);
  await flush();
  assert.equal(c.cmds, "N\n", "the switch goes out although no picture is being fed");
  c.say("RESULT N fail (no call up)");
  assert.equal(await unwatched, false, "the helper's fail is the answer");
  assert.equal(svc.hangup(p.id), false, "hang-up reports no picture was up");
  assert.equal(c.cmds, "N\nH\n");

  c.say("CAMERA ok");
  await flush();
  assert.equal(svc.hasCall(p.id), true);
  const switched = svc.nextCamera(p.id);
  await flush();
  assert.equal(c.cmds, "N\nH\nN\n");
  c.say("RESULT N ok");
  assert.equal(await switched, true);

  c.say("CAMERA fail the station call could not be placed");
  await flush();
  assert.equal(svc.hasCall(p.id), false, "a fail after ok ends the picture");

  c.say("CAMERA ok");
  await flush();
  c.say("CAMERA end");
  await flush();
  assert.equal(svc.hasCall(p.id), false);
});

test("the camera, as the pipeline gets it: one per place with a station, and a viewer is told what became of the request", async () => {
  const p = place();
  // The helper that exits below is to be still away when the viewer comes: with the usual 10 ms it
  // was sometimes back already on a busy machine, and the request went to it.
  const { svc, procs } = service(p, { respawnMs: 1000 }, { video: true });
  svc.start();
  assert.deepEqual(svc.cameras(), [], "none before startVideo()");
  assert.equal(svc.startVideo(), true);
  const [camera] = svc.cameras();
  // "2voice" is in the id of the place's microphone switch: it stays.
  assert.deepEqual([camera.placeId, camera.key, camera.name, camera.micFifo], [p.id, "2voice", p.name, undefined]);
  assert.deepEqual(svc.placesServed(), [p.id]);
  const c = procs.spawns[0];
  const out = "rtsp://127.0.0.1:8554/urmet_cam_0";

  // The helper takes the request: the picture follows on its call. A second viewer who asks
  // meanwhile joins the request instead of repeating it.
  const first = camera.view(out);
  const second = camera.view(out);
  await flush();
  assert.equal(c.cmds, `V ${out}\n`);
  c.say("CAMERA ok");
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await second, { ok: true });

  // The helper has no picture to give: its words go to the viewer's screen.
  const refused = camera.view(out);
  await flush();
  c.say("CAMERA fail the station call could not be placed");
  assert.deepEqual(await refused, { ok: false, why: "the station call could not be placed" });

  // The helper says nothing (cameraReplyMs): the viewer is not left waiting for it.
  assert.deepEqual(await camera.view(out), { ok: false, why: "no reply from the station helper" });
  assert.equal(c.cmds, `V ${out}\n`.repeat(3));

  // The helper is away (it exited and is not back yet): refused at once, in fixed words.
  c.exit(1);
  await flush();
  assert.deepEqual(await camera.view(out), {
    ok: false,
    why: "the station helper is not ready (it may still be registering)",
  });
  await svc.stop();
});

test("with two-way audio a camera names its place's microphone FIFO; a place without a station has no camera", () => {
  const p = place();
  const on = service(p, {}, { video: true, twoWayAudio: true });
  on.svc.start();
  assert.equal(on.svc.startVideo(), true);
  assert.equal(on.svc.cameras()[0].micFifo, micFifoOf(p.id));

  const none = service(place({ out_credentials_username: undefined }), {}, { video: true });
  none.svc.start();
  assert.equal(none.svc.startVideo(), false);
  assert.deepEqual(none.svc.cameras(), []);
});

test("RING lines track the held doorbell ring; a tone's failure is reported", async () => {
  const p = place();
  const { svc, procs } = service(p);
  svc.start();
  const c = procs.spawns[0];
  c.say("RING held");
  await flush();
  assert.equal(svc.ringing(p.id), true);
  c.say("RING gone");
  await flush();
  assert.equal(svc.ringing(p.id), false);

  const opened = svc.open(p.id, "door");
  await flush();
  c.say("[station] sent DTMF '1' (status -1)");
  c.say("RESULT 1 fail");
  await assert.rejects(opened, /tone not delivered/);

  // a failure that says why is reported in the helper's words
  const again = svc.open(p.id, "door");
  await flush();
  c.say("RESULT 1 fail (the station ended the call)");
  await assert.rejects(again, /^Error: open failed \(the station ended the call\)$/);
});

test("a place that only receives calls: its helper is told so, and replaced when the cloud says otherwise", async () => {
  const ordinary = service(place());
  ordinary.svc.start();
  assert.equal(ordinary.procs.spawns[0].env.STATION_RECEIVES_ONLY, undefined, "a place that can be called: nothing is said");

  const p = place({ flags: 1 }); // the cloud's flag for a place without its main power supply
  assert.equal(p.receivesOnly, true);
  const { svc, procs } = service(p);
  svc.start();
  assert.equal(procs.spawns[0].env.STATION_RECEIVES_ONLY, "1");

  // A reconnect read the places again and nothing changed: the helper stays.
  svc.placesRefreshed();
  await flush();
  assert.deepEqual([procs.spawns.length, procs.spawns[0].kills], [1, []]);

  // At a later one the cloud no longer lists it so: the helper is replaced by one that may call.
  p.update({ channel_number: "1", channel_id: "chan1", credentials: "pw1", out_credentials_username: STATION, uid_type: "1083/58A", device_name: "Door" });
  assert.equal(p.receivesOnly, false);
  svc.placesRefreshed();
  await flush();
  assert.deepEqual(procs.spawns[0].kills, ["SIGTERM"]);
  procs.spawns[0].exit(0);
  await flush();
  assert.equal(procs.spawns.length, 2);
  assert.equal(procs.spawns[1].env.STATION_RECEIVES_ONLY, undefined);

  // ...and the other way round.
  p.receivesOnly = true;
  svc.placesRefreshed();
  await flush();
  procs.spawns[1].exit(0);
  await flush();
  assert.equal(procs.spawns[2].env.STATION_RECEIVES_ONLY, "1");
});

test("onRinging: whoever shows what can be done at a place is told when its ring starts and when it ends", async () => {
  const p = place();
  const { svc, procs } = service(p);
  svc.start();
  const told: string[] = [];
  svc.onRinging = (placeId) => void told.push(`${placeId} ${svc.ringing(placeId) ? "rings" : "quiet"}`);
  const c = procs.spawns[0];
  c.say("RING held");
  await flush();
  c.say("RING gone");
  c.say("RING gone"); // (said once by the helper; twice would be nothing new)
  await flush();
  assert.deepEqual(told, [`${p.id} rings`, `${p.id} quiet`]);

  // The helper that holds a ring goes away: the ring it held is nobody's any more.
  c.say("RING held");
  await flush();
  c.exit(1);
  await flush();
  assert.deepEqual(told.slice(2), [`${p.id} rings`, `${p.id} quiet`]);
  assert.equal(svc.ringing(p.id), false);

  // One that cannot be told (the broker is away) does not stop the helper's lines from being read.
  await sleep(30); // the respawn
  const next = procs.spawns[1];
  svc.onRinging = () => {
    throw new Error("not connected");
  };
  next.say("RING held");
  next.say("CAMERA ok");
  await flush();
  assert.equal(svc.ringing(p.id), true);
  const stopped = svc.stop();
  await flush();
  next.exit(0);
  await stopped;
});

test("a tone with no reply in time rejects, and keeps its place until the helper answers it", async () => {
  const p = place();
  const { svc, procs } = service(p, { openTimeoutMs: 150 });
  svc.start();
  const c = procs.spawns[0];
  await assert.rejects(svc.open(p.id, "door"), /no reply/);
  // The helper answers every press in its turn: the first one's answer, when it comes, is that
  // press's, and the next press gets its own.
  let settled = false;
  const second = svc.open(p.id, "gate").finally(() => (settled = true));
  await flush();
  c.say("RESULT 1 ok");
  await flush();
  assert.equal(settled, false, "the late answer is not taken for the next press");
  c.say("RESULT 2 fail (the station call could not be placed)");
  await assert.rejects(second, /open failed \(the station call could not be placed\)/);
});

test("no more presses and switches go to the helper than it keeps waiting: the one too many is refused here", async () => {
  const p = place();
  const { svc, procs } = service(p, { openTimeoutMs: 5000, switchTimeoutMs: 5000 });
  svc.start();
  const c = procs.spawns[0];
  const waiting = Array.from({ length: 32 }, () => svc.open(p.id, "door"));
  await assert.rejects(svc.open(p.id, "gate"), /too many presses and switches are waiting already/);
  assert.equal(await svc.nextCamera(p.id), false, "a switch too");
  await flush();
  assert.equal(c.cmds, "1\n".repeat(32), "the one too many never reaches the helper");
  for (let i = 0; i < 32; i++) c.say("RESULT 1 ok");
  await Promise.all(waiting);
  const more = svc.open(p.id, "gate");
  await flush();
  c.say("RESULT 2 ok");
  await more;
  await svc.stop();
});

test("stop() terminates every helper and resolves once they have exited", async () => {
  const p = place();
  const { svc, procs } = service(p);
  svc.start();
  const c = procs.spawns[0];
  const stopped = svc.stop();
  await flush();
  assert.deepEqual(c.kills, ["SIGTERM"]);
  c.exit(0);
  await stopped;
  assert.equal(svc.hasCall(p.id), false);
});

// ---- a start that throws ---------------------------------------------------------------------------

/** Node's error for a NUL in an argument: its message holds the argument, here the password. */
const nulInArgument = (args: string[]) =>
  Object.assign(new TypeError(`The argument 'args[1]' must be a string without null bytes. Received '${args[1]}'`), {
    code: "ERR_INVALID_ARG_VALUE",
  });

test("a helper whose start throws is a failed start in the log, never a throw; values that cannot pass wait for the next station", async (t) => {
  // Node throws at the start for an argument it cannot hand on (a NUL, or one too long): the throw
  // ended the add-on, and at every start for a station that is kept.
  const warned = t.mock.method(console, "warn", () => {});
  const p = place();
  const { svc, procs } = service(p);
  const real = procs.spawn.bind(procs);
  let refuse = true;
  procs.spawn = (command, args, env) => {
    if (refuse) throw nulInArgument(args);
    return real(command, args, env);
  };
  assert.doesNotThrow(() => svc.start());
  await sleep(60); // several respawn delays
  assert.equal(procs.spawns.length, 0, "no try at every respawn delay");
  assert.throws(() => svc.open(p.id), /not ready/); // what asks for the helper is told
  const lines = warned.mock.calls.map((c) => String(c.arguments[0]));
  assert.ok(lines.some((l) => l.includes(`2Voice helper [${p.id}] could not be started (ERR_INVALID_ARG_VALUE)`)), lines.join("\n"));
  assert.ok(lines.every((l) => !l.includes("pw1") && !l.includes("null bytes")), "Node's message, with the password, is not shown");
  // the next station is tried, and starts
  refuse = false;
  p.outgoingUser = OTHER_STATION;
  svc.stationLearned(p.id);
  await flush();
  assert.equal(procs.spawns.length, 1);
  assert.equal(procs.spawns[0].args[2], `sip:${OTHER_STATION}@${REALM}`);
  await svc.stop();
});

test("a start that throws for another reason is tried again like a helper that went", async (t) => {
  t.mock.method(console, "warn", () => {});
  const p = place();
  const { svc, procs } = service(p);
  const real = procs.spawn.bind(procs);
  let refusals = 1;
  procs.spawn = (command, args, env) => {
    if (refusals-- > 0) throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" });
    return real(command, args, env);
  };
  svc.start();
  assert.equal(procs.spawns.length, 0);
  await sleep(40);
  assert.equal(procs.spawns.length, 1);
  await svc.stop();
});
