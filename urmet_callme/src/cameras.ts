// The cameras of an account, of both families, and what Home Assistant gets for them besides
// their streams: started here, in the order their streams are numbered in, and published here.
//
// An Ipercom place has a camera per entrance panel, on a call its gateway is asked for (video.ts);
// a 2Voice place has one, the picture of the call its station helper holds (twoVoiceStation.ts).
// Both are behind the same interface (cameraPipeline.ts Camera) and share one go2rtc, as they
// share the official app. A family that cannot start leaves the other its cameras.
//
// THE ORDER. Camera i of the list is the stream `urmet_cam_<i>`, and that name is in people's
// dashboards: the Ipercom cameras first, as ever, then the 2Voice places'.
import type { TalkTarget } from "./announce.js";
import type { Camera, CameraService } from "./cameraPipeline.js";
import { logger } from "./logger.js";
import type { HangupPlace, IpercomAnnounceCam, MicrophoneSwitch } from "./mqtt.js";
import { sanitize } from "./util.js";

const log = logger("camera");

/** The Ipercom camera service, as far as this module needs it (video.ts VideoService). */
export interface IpercomCameras extends CameraService {
  /** Ask the places for their cameras and start the helper. False when there is no camera. */
  start(): Promise<boolean>;
  cameras(): (Camera & { readonly index: number; readonly topologicalCode: string })[];
  /** Camera i (its `index`) as what an announcement is played on. */
  talkTarget(i: number): TalkTarget;
}

/** The 2Voice service, as far as this module needs it (twoVoiceStation.ts TwoVoiceStation). */
export interface TwoVoiceCameras extends CameraService {
  /** A camera per place that has a station to call. False when no place has one. */
  startVideo(): boolean;
  nextCamera(placeId: string): Promise<boolean>;
}

/** go2rtc and the control endpoint (cameraPipeline.ts CameraPipeline). */
export interface Pipeline {
  start(cameras: readonly Camera[]): Promise<void>;
  stop(): void;
}

/** What came up. */
export interface CameraSet {
  /** Every camera, in the order of its stream's number, with the service that serves it. */
  cameras: { camera: Camera; service: CameraService }[];
  /** The Ipercom service, when it has cameras. */
  ipercom?: IpercomCameras;
  /** The 2Voice service, when it has cameras. */
  twoVoice?: TwoVoiceCameras;
  /** Running, when there is a camera at all. */
  pipeline?: Pipeline;
}

/** Start the cameras of the families the account has (`ipercom`: the service for its Ipercom
 *  places, not started yet; `twoVoice`: the 2Voice service, its helpers started), then one pipeline
 *  for all of them. Nothing here throws: what fails is logged, and the rest goes on. */
export async function startCameras(from: {
  ipercom?: IpercomCameras;
  twoVoice?: TwoVoiceCameras;
  pipeline: () => Pipeline;
}): Promise<CameraSet> {
  const set: CameraSet = { cameras: [] };
  if (from.ipercom) {
    try {
      if (await from.ipercom.start()) set.ipercom = from.ipercom;
    } catch (e) {
      log.warn(`Ipercom video setup failed: ${(e as Error).message}`);
    }
  }
  try {
    if (from.twoVoice?.startVideo()) set.twoVoice = from.twoVoice;
  } catch (e) {
    log.warn(`2Voice video setup failed: ${(e as Error).message}`);
  }
  for (const service of [set.ipercom, set.twoVoice])
    if (service) set.cameras.push(...service.cameras().map((camera) => ({ camera, service })));
  if (!set.cameras.length) return set;
  const pipeline = from.pipeline();
  try {
    await pipeline.start(set.cameras.map((c) => c.camera));
    set.pipeline = pipeline;
  } catch (e) {
    log.warn(`video setup failed: ${(e as Error).message}`);
    pipeline.stop(); // whatever of it did start
  }
  return set;
}

/** The part of the MQTT bridge the cameras' entities go through (mqtt.ts MqttBridge). */
export interface CameraEntities {
  publishIpercomAnnounce(cams: IpercomAnnounceCam[]): void;
  publishHangup(places: HangupPlace[], handler: (placeId: string) => Promise<boolean>): void;
  publishNextCamera(places: HangupPlace[], handler: (placeId: string) => Promise<boolean>): void;
  publishMicrophones(mics: MicrophoneSwitch[]): void;
  reportMicrophones(): void;
}

/** A camera's microphone switch. Its id is retained state in Home Assistant: the place, then what
 *  tells the camera apart there (an Ipercom panel's code; "2voice"). */
export function microphoneSwitch(camera: Camera): MicrophoneSwitch {
  return {
    uid: sanitize(`urmet_${camera.placeId}_${camera.key}_microphone`),
    name: camera.name,
    placeId: camera.placeId,
    isOn: () => camera.microphoneOn(),
    set: (on) => void camera.setMicrophone(on),
  };
}

/** The entities that exist only with cameras, published late because they need the camera list:
 *  - an "… announce" per Ipercom camera (an announcement rides its camera call; a 2Voice place has
 *    its own whether or not there is video);
 *  - a "… hang up" button per place with a camera: ends its camera call now (on 2Voice: the
 *    station call, whatever it was placed for);
 *  - with two-way audio, a "… microphone" switch per camera. A card can then carry the microphone
 *    all the time and a dashboard button decides whether the panel hears it, with nothing
 *    reconnecting. Like the app's microphone button the switch is the camera call's: off when a
 *    call starts, off again when it ends, so there is nothing to remember here (micSwitch.ts; the
 *    services' setMicrophone);
 *  - a "… next camera" button per 2Voice place with a camera: a station with several entrance
 *    panels shows them one at a time on the camera call, switched by an in-call tone (issue #20).
 *    Ipercom cameras are separate streams already, so they get none.
 *  Whether an entity is published at all is the options' business, and the bridge's (mqtt.ts
 *  OPTIONAL_KINDS). `placeName`: what a place is called. Returns how many microphone switches
 *  there are. */
export function publishCameraEntities(
  bridge: CameraEntities,
  set: CameraSet,
  placeName: (placeId: string) => string,
): number {
  const named = (placeId: string): HangupPlace => ({ placeId, name: placeName(placeId) });
  const ipercom = set.ipercom;
  if (ipercom)
    bridge.publishIpercomAnnounce(
      ipercom.cameras().map((c) => ({
        placeId: c.placeId,
        topologicalCode: c.topologicalCode,
        name: c.name,
        target: ipercom.talkTarget(c.index),
      })),
    );

  // (a Map keeps the order its keys came in: the places in the order of their first camera)
  const servedBy = new Map(set.cameras.map(({ camera, service }) => [camera.placeId, service]));
  if (servedBy.size)
    bridge.publishHangup(
      [...servedBy.keys()].map(named),
      async (placeId) => (await servedBy.get(placeId)?.hangup(placeId)) ?? false,
    );

  const mics = set.cameras.filter(({ camera }) => camera.micFifo).map(({ camera }) => microphoneSwitch(camera));
  if (mics.length) {
    // A switch that goes off by itself (its call ended, a viewer came anew) is told to Home Assistant.
    for (const service of new Set(set.cameras.map((c) => c.service)))
      service.onMicrophoneOff = () => bridge.reportMicrophones();
    bridge.publishMicrophones(mics);
  }

  const twoVoice = set.twoVoice;
  if (twoVoice) {
    const places = [...new Set(twoVoice.cameras().map((c) => c.placeId))];
    bridge.publishNextCamera(places.map(named), (placeId) => twoVoice.nextCamera(placeId));
  }
  return mics.length;
}
