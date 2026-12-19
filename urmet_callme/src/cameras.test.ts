import assert from "node:assert/strict";
import { test } from "node:test";
import type { TalkTarget } from "./announce.js";
import type { Camera } from "./cameraPipeline.js";
import {
  microphoneSwitch,
  publishCameraEntities,
  startCameras,
  type CameraEntities,
  type IpercomCameras,
  type TwoVoiceCameras,
} from "./cameras.js";
import type { HangupPlace, IpercomAnnounceCam, MicrophoneSwitch } from "./mqtt.js";

// The cameras of an account with one family, the other, or both: which come up, in which order
// their streams are numbered, and which entities Home Assistant gets for them.

const camera = (placeId: string, key: string, name: string, over: Partial<Camera> = {}): Camera => ({
  placeId,
  key,
  name,
  view: async () => ({ ok: true }),
  talk: () => undefined,
  microphoneOn: () => false,
  setMicrophone: () => false,
  ...over,
});

/** A stand-in for the Ipercom service: panels `[placeId, code, name]`, each with a microphone when
 *  `mic` is set. */
function ipercom(panels: [string, string, string][], opts: { mic?: string; start?: () => Promise<boolean> } = {}) {
  const seen = { started: 0, hungUp: [] as string[], mics: {} as Record<string, boolean> };
  const cams = panels.map(([placeId, code, name], index) => ({
    ...camera(placeId, code, name, {
      micFifo: opts.mic,
      microphoneOn: () => seen.mics[code] ?? false,
      setMicrophone: (on) => (seen.mics[code] = on),
    }),
    index,
    topologicalCode: code,
  }));
  let up = false;
  const svc: IpercomCameras = {
    async start() {
      seen.started++;
      up = await (opts.start ?? (async () => cams.length > 0))();
      return up;
    },
    cameras: () => (up ? cams : []),
    hangup: async (placeId) => {
      seen.hungUp.push(placeId);
      return true;
    },
    talkTarget: (i): TalkTarget => ({ name: cams[i].name, fifo: "/tmp/talk", start: async () => false }),
  };
  return { svc, seen };
}

/** A stand-in for the 2Voice service: a camera per place `[placeId, name]`. */
function twoVoice(places: [string, string][], opts: { mic?: boolean } = {}) {
  const seen = { hungUp: [] as string[], next: [] as string[] };
  let cams: Camera[] = [];
  const svc: TwoVoiceCameras = {
    startVideo() {
      cams = places.map(([placeId, name]) =>
        camera(placeId, "2voice", name, { micFifo: opts.mic ? `/tmp/urmet_mic_${placeId}.alaw` : undefined }),
      );
      return cams.length > 0;
    },
    cameras: () => cams,
    hangup: (placeId) => {
      seen.hungUp.push(placeId);
      return false;
    },
    nextCamera: async (placeId) => {
      seen.next.push(placeId);
      return true;
    },
  };
  return { svc, seen };
}

/** A stand-in for go2rtc and the endpoint: the cameras it was started with. */
function pipelineOf(fail?: Error) {
  const seen = { made: 0, started: [] as string[][], stopped: 0 };
  const make = () => {
    seen.made++;
    return {
      async start(cameras: readonly Camera[]) {
        if (fail) throw fail;
        seen.started.push(cameras.map((c) => c.name));
      },
      stop: () => void seen.stopped++,
    };
  };
  return { make, seen };
}

/** A stand-in for the MQTT bridge: what it was asked to publish. */
function bridgeOf() {
  const got = {
    announce: [] as IpercomAnnounceCam[],
    hangup: [] as HangupPlace[],
    next: [] as HangupPlace[],
    mics: [] as MicrophoneSwitch[],
    reports: 0,
    press: {} as { hangup?: (placeId: string) => Promise<boolean>; next?: (placeId: string) => Promise<boolean> },
  };
  const bridge: CameraEntities = {
    publishIpercomAnnounce: (cams) => void got.announce.push(...cams),
    publishHangup: (places, handler) => {
      got.hangup.push(...places);
      got.press.hangup = handler;
    },
    publishNextCamera: (places, handler) => {
      got.next.push(...places);
      got.press.next = handler;
    },
    publishMicrophones: (mics) => void got.mics.push(...mics),
    reportMicrophones: () => void got.reports++,
  };
  return { bridge, got };
}

const PANELS: [string, string, string][] = [
  ["flat", "01010101__00", "Front"],
  ["flat", "01010102__00", "Back"],
];
const names: Record<string, string> = { flat: "Flat", villa: "Villa", cabin: "Cabin" };
const placeName = (id: string) => names[id] ?? id;

test("an account with both families: the Ipercom cameras first, then the 2Voice places', on one pipeline", async () => {
  const ip = ipercom(PANELS);
  const tv = twoVoice([["villa", "Villa"], ["cabin", "Cabin"]]);
  const pipe = pipelineOf();
  const set = await startCameras({ ipercom: ip.svc, twoVoice: tv.svc, pipeline: pipe.make });
  // urmet_cam_0 and urmet_cam_1 are what they were before the 2Voice cameras came: dashboards name them.
  assert.deepEqual(pipe.seen.started, [["Front", "Back", "Villa", "Cabin"]]);
  assert.deepEqual(set.cameras.map((c) => c.service === ip.svc), [true, true, false, false]);
  assert.equal(set.ipercom, ip.svc);
  assert.equal(set.twoVoice, tv.svc);
  assert.ok(set.pipeline);
});

test("an account with one family has that family's cameras, numbered from 0", async () => {
  const ip = ipercom(PANELS);
  const onlyIp = pipelineOf();
  const a = await startCameras({ ipercom: ip.svc, pipeline: onlyIp.make });
  assert.deepEqual(onlyIp.seen.started, [["Front", "Back"]]);
  assert.equal(a.twoVoice, undefined);

  const tv = twoVoice([["villa", "Villa"]]);
  const onlyTv = pipelineOf();
  const b = await startCameras({ twoVoice: tv.svc, pipeline: onlyTv.make });
  assert.deepEqual(onlyTv.seen.started, [["Villa"]]);
  assert.equal(b.ipercom, undefined);
});

test("a family that has no camera, or cannot start, leaves the other its cameras", async () => {
  const tv = twoVoice([["villa", "Villa"]]);
  // The Ipercom places have no camera (start() says false) ...
  const none = pipelineOf();
  const a = await startCameras({ ipercom: ipercom([]).svc, twoVoice: tv.svc, pipeline: none.make });
  assert.deepEqual(none.seen.started, [["Villa"]]);
  assert.equal(a.ipercom, undefined);
  // ... or their start fails outright ...
  const failed = pipelineOf();
  const broken = ipercom(PANELS, { start: async () => Promise.reject(new Error("the camera account could not be made")) });
  const b = await startCameras({ ipercom: broken.svc, twoVoice: tv.svc, pipeline: failed.make });
  assert.deepEqual(failed.seen.started, [["Villa"]]);
  assert.equal(b.ipercom, undefined);
  assert.deepEqual(b.cameras.map((c) => c.camera.name), ["Villa"]);
  // ... and the other way round: no 2Voice place has a station yet.
  const noStation = pipelineOf();
  const c = await startCameras({ ipercom: ipercom(PANELS).svc, twoVoice: twoVoice([]).svc, pipeline: noStation.make });
  assert.deepEqual(noStation.seen.started, [["Front", "Back"]]);
  assert.equal(c.twoVoice, undefined);
});

test("no camera at all: no go2rtc is started; a pipeline that cannot start is stopped and left out", async () => {
  const nothing = pipelineOf();
  const a = await startCameras({ ipercom: ipercom([]).svc, twoVoice: twoVoice([]).svc, pipeline: nothing.make });
  assert.deepEqual([nothing.seen.made, a.cameras.length, a.pipeline], [0, 0, undefined]);

  const failing = pipelineOf(new Error("listen EADDRINUSE"));
  const b = await startCameras({ ipercom: ipercom(PANELS).svc, pipeline: failing.make });
  assert.equal(b.pipeline, undefined);
  assert.equal(failing.seen.stopped, 1);
  assert.equal(b.cameras.length, 2, "the cameras are still the services': their entities stay");
});

test("the entities of the cameras: an announce per Ipercom camera, a hang-up per place, a next camera per 2Voice place", async () => {
  const ip = ipercom(PANELS);
  const tv = twoVoice([["villa", "Villa"]]);
  const set = await startCameras({ ipercom: ip.svc, twoVoice: tv.svc, pipeline: pipelineOf().make });
  const { bridge, got } = bridgeOf();
  assert.equal(publishCameraEntities(bridge, set, placeName), 0, "no two-way audio, no microphone switch");

  assert.deepEqual(
    got.announce.map((c) => [c.placeId, c.topologicalCode, c.name, c.target.name]),
    [
      ["flat", "01010101__00", "Front", "Front"],
      ["flat", "01010102__00", "Back", "Back"],
    ],
  );
  // One per place, not per camera, and named after the place.
  assert.deepEqual(got.hangup, [
    { placeId: "flat", name: "Flat" },
    { placeId: "villa", name: "Villa" },
  ]);
  assert.deepEqual(got.next, [{ placeId: "villa", name: "Villa" }]);
  assert.deepEqual(got.mics, []);

  // A press goes to the service that serves the place, and answers what that says.
  assert.equal(await got.press.hangup!("flat"), true);
  assert.equal(await got.press.hangup!("villa"), false);
  assert.equal(await got.press.hangup!("nowhere"), false);
  assert.deepEqual([ip.seen.hungUp, tv.seen.hungUp], [["flat"], ["villa"]]);
  assert.equal(await got.press.next!("villa"), true);
  assert.deepEqual(tv.seen.next, ["villa"]);
});

test("with two-way audio every camera has a microphone switch, with the id it always had, and a switch that goes off by itself is reported", async () => {
  const ip = ipercom(PANELS, { mic: "/tmp/urmet_mic_ipercom.alaw" });
  const tv = twoVoice([["villa 2", "Villa"]], { mic: true });
  const set = await startCameras({ ipercom: ip.svc, twoVoice: tv.svc, pipeline: pipelineOf().make });
  const { bridge, got } = bridgeOf();
  assert.equal(publishCameraEntities(bridge, set, placeName), 3);
  // Retained state in Home Assistant: these ids are the ones 1.6.0 published.
  assert.deepEqual(
    got.mics.map((m) => [m.uid, m.name, m.placeId]),
    [
      ["urmet_flat_01010101__00_microphone", "Front", "flat"],
      ["urmet_flat_01010102__00_microphone", "Back", "flat"],
      ["urmet_villa_2_2voice_microphone", "Villa", "villa 2"],
    ],
  );
  // The switch is its camera's.
  assert.equal(got.mics[1].isOn(), false);
  got.mics[1].set(true);
  assert.equal(got.mics[1].isOn(), true);
  assert.deepEqual(ip.seen.mics, { "01010102__00": true });
  // Either service's "it went off" reaches the bridge.
  ip.svc.onMicrophoneOff?.(set.cameras[0].camera);
  tv.svc.onMicrophoneOff?.(set.cameras[2].camera);
  assert.equal(got.reports, 2);
});

test("without two-way audio nobody is told about microphones; a 2Voice-only account gets no Ipercom announce", async () => {
  const tv = twoVoice([["villa", "Villa"]]);
  const set = await startCameras({ twoVoice: tv.svc, pipeline: pipelineOf().make });
  const { bridge, got } = bridgeOf();
  assert.equal(publishCameraEntities(bridge, set, placeName), 0);
  assert.equal(tv.svc.onMicrophoneOff, undefined);
  assert.deepEqual([got.announce, got.mics], [[], []]);
  assert.deepEqual(got.hangup, [{ placeId: "villa", name: "Villa" }]);
  assert.deepEqual(microphoneSwitch(camera("p-1", "2voice", "Door")).uid, "urmet_p_1_2voice_microphone");
});
