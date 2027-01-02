// Add-on entry point, the composition root: read the options (config.ts), get the MQTT broker
// (supervisor.ts), connect the session (startup.ts), build what the account's places need (the
// 2Voice service, the MQTT bridge, the doorbells, the cameras: cameras.ts), keep it maintained
// (maintenance.ts), and stop it in order. The places' activations come last, and then the Ipercom
// places the start went on without are asked again (startup.ts).
import { Announcer } from "./announce.js";
import { CallMe } from "./callme.js";
import { CameraPipeline } from "./cameraPipeline.js";
import { publishCameraEntities, startCameras, type CameraSet } from "./cameras.js";
import { LoginRefusedError } from "./cloud.js";
import { loadConfig, optionsBroker } from "./config.js";
import { type IngressPanel, startIngressServer } from "./ingress.js";
import { keepLoginOutOfLogs, logger, setLevel } from "./logger.js";
import { keepMaintained } from "./maintenance.js";
import { MqttBridge } from "./mqtt.js";
import {
  firstConnect,
  type IpercomEntrances,
  lateEntrances,
  placeActivations,
  refusedNotice,
  sessionAndEntrances,
  twoVoiceEntrances,
} from "./startup.js";
import { type Broker, brokerOf, describeApi, supervisorApi } from "./supervisor.js";
import { TwoVoiceDoor, TwoVoiceStation } from "./twoVoiceStation.js";
import { reasonOf } from "./util.js";
import { VideoService } from "./video.js";

const log = logger("main");

/** The ingress panel (served through HA's authenticated proxy): the go2rtc camera UI when video is
 *  on, otherwise blank (the entities and the log report status), and a notice while the add-on is
 *  not working. */
function openPanel(videoEnabled: boolean): IngressPanel | undefined {
  try {
    return startIngressServer(videoEnabled);
  } catch (e) {
    log.warn(`ingress panel failed to start: ${reasonOf(e)}`);
    return undefined;
  }
}

/** How long stopping what is running may take before the process goes on without it (a stuck helper,
 *  a broker out of reach). */
const STOP_DEADLINE_MS = 6000;

/** Stay up with nothing to do, until the add-on is stopped (main()'s stop handler ends the
 *  process). For an add-on that cannot go on before the user has changed something (not configured,
 *  or its login refused, at the start or later): an exit would read as a crash, and a Supervisor
 *  watchdog would start the add-on again, into the same state. The timer is what holds the
 *  process; it does not rest on the panel having got its port. */
function idle(): void {
  setInterval(() => {}, 0x7fffffff);
}

async function main() {
  // A stop request (SIGTERM from the Supervisor, Ctrl-C) is handled from the first moment, by one
  // handler whose work grows with what is running. Until there are services to shut down in order
  // (from the first helper on, below), the process just ends, by itself and with status 0. Left to the signal's default
  // action it ends with 143, which the Supervisor takes for a failure: a warning in its log, and
  // the add-on's state "error" instead of "stopped" (seen on a start that was idling).
  let stop = (sig: string): void => {
    log.info(`shutdown (${sig})`);
    process.exit(0);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));

  const { config: cfg, problems } = loadConfig();
  setLevel(cfg.logLevel);
  // Before any line could carry it: the login address stays out of the log (logger.ts has the why).
  keepLoginOutOfLogs(cfg.email);
  // What the options held that could not be used, or does not go together (config.ts).
  for (const problem of problems) log.warn(`options: ${problem}`);

  // First-run friendliness: with no credentials there's nothing to connect to. Rather than exit
  // (which HA surfaces as an "unknown error"), say on the panel and in the log what is missing, and
  // idle.
  if (!cfg.email || !cfg.password) {
    const missing =
      "Not configured yet: open the Configuration tab, enter your Urmet CallMe email and password, then Start again.";
    log.warn(missing);
    openPanel(false)?.notice(missing); // nothing runs yet (no go2rtc)
    return idle();
  }

  // The broker: the one the options name, else Home Assistant's, which the Supervisor hands over
  // (supervisor.ts). Outside Home Assistant there may be none.
  const supervisor = supervisorApi();
  let broker: Broker | undefined = optionsBroker(cfg);
  log.info(
    `starting: mqtt=${broker ? "options" : supervisor ? "home-assistant" : "no"} ` +
      `supervisor=${describeApi(supervisor)} logLevel=${cfg.logLevel}`,
  );
  // The panel comes first: until the session is up there are no entities to show how the add-on is
  // doing, so the panel says it (and why), where "Open Web UI" leads.
  const panel = openPanel(cfg.video);

  // Home Assistant's broker is asked for until the Supervisor has one, with the first connect's
  // pauses (startup.ts). Everything the add-on shows goes through it, and a broker that is missing
  // for a while (Mosquitto not started yet, or its registration lost) is no reason to go on without
  // one for good: that is what one question at the start did. Nothing runs yet, so a stop request
  // meanwhile just ends the process.
  if (!broker && supervisor) {
    let unanswered = 0;
    broker = await firstConnect(
      () => brokerOf(supervisor),
      ({ attempt, error, retryInS }) => {
        unanswered = attempt;
        log.warn(`no MQTT broker yet (attempt ${attempt}): ${reasonOf(error)}; asking again in ${retryInS} s`);
        panel?.notice(`Waiting for Home Assistant's MQTT broker: ${reasonOf(error)}. The add-on keeps asking.`);
      },
    );
    if (unanswered) log.info(`Home Assistant's MQTT broker: given at attempt ${unanswered + 1}`);
  }

  const callme = new CallMe(cfg.email, cfg.password);

  // The first connect: the session, and the entrances of the Ipercom places. Tried until it works
  // (startup.ts): a cloud or an intercom that cannot be reached when the add-on starts must not
  // leave it stopped. A login the cloud refuses is the one thing not tried again: the add-on says
  // why, in the log and on the panel, and idles until it is restarted with that put right.
  panel?.notice("Connecting to the Urmet cloud and the intercom.");
  let failures = 0;
  let started: IpercomEntrances;
  try {
    started = await firstConnect(
      () => sessionAndEntrances(callme),
      ({ attempt, error, retryInS }) => {
        failures = attempt;
        log.warn(`cannot start yet (attempt ${attempt}): ${reasonOf(error)}; trying again in ${retryInS} s`);
        panel?.notice(`Not connected yet: ${reasonOf(error)}. The add-on keeps trying; its log has the details.`);
      },
    );
  } catch (e) {
    if (!(e instanceof LoginRefusedError)) throw e;
    const refused = refusedNotice(e);
    log.error(`${refused} Not trying again until then.`);
    panel?.notice(refused);
    return idle();
  }
  if (failures) log.info(`connected at attempt ${failures + 1}`);
  panel?.notice();
  const doors = started.doors;

  // Split places by family: IPERCOM opens doors with the pure-Node open_door_req; 2Voice needs the
  // liblinphone DTMF path. Only IPERCOM places have a gateway/residentDoors (their entrances were
  // listed above); a 2Voice-only account would otherwise hang/fail on gateway resolve.
  const ipercomPlaces = callme.places.filter((p) => p.family === "ipercom");
  const twoVoicePlaces = callme.places.filter((p) => p.family === "twovoice");
  const unknownPlaces = callme.places.filter((p) => p.family === "unknown");
  if (unknownPlaces.length)
    log.warn(
      `unrecognized device model(s): ${unknownPlaces.map((p) => `${p.id}(uid_type=${p.uidType})`).join(", ")} - not exposed`,
    );

  // 2Voice entrances that are opened by message, where the app does that (startup.ts).
  doors.push(...(await twoVoiceEntrances(callme)));

  // 2Voice doorbells: a doorbell `event` entity per 2Voice place (its ring arrives on the channel
  // account with the OUT/calling-station username in the From). Independent of 2Voice door-open.
  const twoVoiceDoorbells = twoVoicePlaces.map((p) => ({
    placeId: p.id,
    name: p.name,
    station: p.outgoingUser,
  }));

  // Announcements (a `notify` entity per 2Voice place, and per Ipercom camera once video is up): TTS or
  // an audio URL played out of the entrance panel on a call the family's helper holds.
  const announcer = new Announcer({
    ttsEngine: cfg.announceTtsEngine,
    ttsLanguage: cfg.announceTtsLanguage,
    maxSeconds: cfg.announceMaxSeconds,
  });

  // What runs from here on is stopped in one way, ORDERED and AWAITED, and once: the maintenance
  // passes end, the helpers get SIGTERM and a bounded moment to send their in-dialog BYEs (a call
  // left un-BYE'd stays busy on the panel until its session timer), then MQTT publishes the retained
  // "offline" and disconnects cleanly. Both ends of a run go through it: a stop request, and a login
  // the cloud refuses at a reconnect (below). It takes the stop request over before the first
  // helper starts: the start can wait long after that (for a broker out of reach, say), with the
  // 2Voice helpers up and perhaps holding a ring.
  let twoVoice: TwoVoiceStation | undefined;
  let bridge: MqttBridge | undefined;
  let video: VideoService | undefined;
  let cameras: CameraSet | undefined;
  let endMaintenance = (): void => {};
  const lateAsking = new AbortController(); // the places that missed the start, asked again (below)
  let servicesStopped: Promise<void> | undefined;
  const stopServices = (): Promise<void> =>
    (servicesStopped ??= (async () => {
      endMaintenance();
      lateAsking.abort();
      announcer?.stop();
      cameras?.pipeline?.stop(); // nobody gets a camera from here on
      const results = await Promise.allSettled([video?.stop(), twoVoice?.stop()]);
      for (const r of results)
        if (r.status === "rejected")
          log.warn(`shutdown: ${reasonOf(r.reason)}`);
      await bridge?.stop();
    })());

  // A stop request: stop what is running, then exit. A hard deadline keeps a stuck helper from
  // holding the stop past the Supervisor's own timeout. One set of handlers avoids the earlier bug
  // where the MQTT handler's process.exit() pre-empted the separately-registered video handler and
  // left recv/go2rtc running: the handlers registered at the top of main() stay the only ones, and
  // from here on this is what they do. The start goes no further once one has come (stopping).
  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info(`shutdown (${sig})`);
    setTimeout(() => {
      log.warn("shutdown deadline reached; exiting");
      process.exit(0);
    }, STOP_DEADLINE_MS).unref();
    await stopServices();
    log.info("shutdown complete");
    process.exit(0);
  };
  stop = (sig) => void shutdown(sig);

  // 2Voice: one persistent `station` helper per detected 2Voice place owns the single call to its
  // station and does door/gate, pre-warm, announcements, the held ring and (with video) the camera on
  // it. Auto-enabled like IPERCOM doors: each place gets a door + gate button.
  let twoVoiceDoors: TwoVoiceDoor[] = [];
  if (twoVoicePlaces.length) {
    twoVoice = new TwoVoiceStation(twoVoicePlaces, callme.realm, {
      keepaliveMs: cfg.door2voiceKeepaliveMs,
      prewarmHoldMs: cfg.door2voicePrewarmHoldMs,
      toneAfterAudioMs: cfg.door2voiceToneAfterAudioMs,
      toneMaxWaitMs: cfg.door2voiceToneMaxWaitMs,
      talkDtmf: cfg.announceOpenAudio ? "4" : "",
      audioAtStart: cfg.video2voiceAudio,
      video: cfg.video,
      twoWayAudio: cfg.twoWayAudio,
    });
    log.info(
      `2Voice announcements enabled: TTS engine ${cfg.announceTtsEngine ?? "(first found)"}` +
        `${cfg.announceTtsLanguage ? `, language ${cfg.announceTtsLanguage}` : ""}, ` +
        `open-audio digit ${cfg.announceOpenAudio ? "'4'" : "off"}, max ${cfg.announceMaxSeconds}s`,
    );
    twoVoiceDoors = twoVoice.doors();
    twoVoice.start(); // spawn a persistent, pre-registered helper per place (fast opens)
    callme.onStationLearned = (p) => twoVoice?.stationLearned(p.id);
    log.info(
      `2Voice door-open enabled for ${twoVoicePlaces.length} place(s), ${twoVoiceDoors.length} relay(s): ` +
        twoVoicePlaces.map((p) => `${p.id}(${p.name})`).join(", "),
    );
    const awaiting = twoVoicePlaces.filter((p) => !p.outgoingUser);
    if (awaiting.length)
      log.warn(
        `place(s) ${awaiting.map((p) => p.id).join(", ")} have no station yet ` +
          "(call-forwarding device not in the SIP census)",
      );
  }

  // The bridge is told which options are on: an entity whose option is off is not published, and
  // one an earlier run left in Home Assistant is removed, since it would look usable and do nothing.
  // That is the options' doing alone: a feature that is on and then fails to start below leaves its
  // entities where they are (a failure, not a decision).
  if (broker) {
    bridge = new MqttBridge(
      broker,
      { entities: { doorbell: cfg.doorbell, video: cfg.video, twoWayAudio: cfg.twoWayAudio } },
      callme,
      twoVoice,
      announcer,
    );
    await bridge.start(doors, twoVoiceDoors, twoVoiceDoorbells);
  } else {
    log.warn("no MQTT broker: the options name none and there is no Supervisor to ask; nothing to expose");
  }
  if (stopping) return; // a stop request came while the start waited for the broker

  // Doorbell: register each place's channel account and fire an MQTT `event` when the
  // entrance panel rings it, with its "… ringing" sensor on until the ring's call is over. Only
  // fires when the monitor is set to "remote" (that's when the panel forwards the call). Harmless
  // if MQTT is absent - it still logs the ring.
  if (cfg.doorbell) {
    try {
      await callme.startDoorbell(
        (r) => bridge?.ringDoorbell(r),
        (e) => bridge?.ringEnded(e),
      );
    } catch (e) {
      log.warn(`doorbell setup failed: ${reasonOf(e)}`);
    }
  }

  if (stopping) return; // a stop request came while the doorbells were set up: no camera is started

  // Video (optional): the cameras of both families on one go2rtc, and the entities that exist
  // only with cameras (cameras.ts). The Ipercom service is built here, where its options are, and
  // kept for the stop: from its start on it may have a helper running, cameras or not.
  if (cfg.video) {
    if (ipercomPlaces.length)
      video = new VideoService(callme, {
        placeIds: ipercomPlaces.map((p) => p.id),
        email: cfg.email,
        talkMaxSeconds: cfg.announceMaxSeconds,
        talkWarmupMs: cfg.announceIpercomDelayMs,
        twoWayAudio: cfg.twoWayAudio,
        micOpenAtStart: cfg.micOpenAtStart,
      });
    cameras = await startCameras({
      ipercom: video,
      twoVoice,
      pipeline: () => new CameraPipeline(cfg.go2rtcPorts),
    });
    // A stop request that came while they started found no pipeline to stop (stopServices stops
    // what there is when it runs): go2rtc and the API port, started since, are stopped here.
    if (stopping) {
      cameras.pipeline?.stop();
      return;
    }
    if (cameras.ipercom) {
      if (cfg.twoWayAudio)
        log.info(
          cfg.micOpenAtStart
            ? "two-way audio (Ipercom): camera calls are answered with their audio open, so the " +
                "microphone switch only unmutes and mutes (two_way_audio_open_at_start)"
            : "two-way audio (Ipercom): camera calls are answered listen-only and their audio is " +
                "opened when a microphone is switched on, as in the Android app; a panel on old " +
                "firmware restarts its streams then (two_way_audio_open_at_start: false)",
        );
      log.info(
        `Ipercom announcements enabled (one per camera, on its camera call): TTS engine ` +
          `${cfg.announceTtsEngine ?? "(first found)"}` +
          `${cfg.announceTtsLanguage ? `, language ${cfg.announceTtsLanguage}` : ""}, ` +
          `delay ${cfg.announceIpercomDelayMs / 1000}s, max ${cfg.announceMaxSeconds}s`,
      );
    }
    if (bridge) {
      const mics = publishCameraEntities(
        bridge,
        cameras,
        (placeId) => callme.places.find((x) => x.id === placeId)?.name ?? placeId,
      );
      if (mics)
        log.info(
          `two-way audio: ${mics} microphone switch(es), each off until it is switched on ` +
            `during a camera call and off again when that call ends`,
        );
    }
  }

  if (stopping) return; // nothing more is started once a stop request has come

  // The cloud refuses the login at a reconnect: the password was changed since the start, or the
  // account is gone. What the start does with a refusal, done to a running add-on. Nothing is
  // tried again (the passes have ended, maintenance.ts); the log and the panel say why; and what
  // was running is stopped as for a shutdown, so that the entities read unavailable instead of
  // looking usable and doing nothing. Then the add-on idles until it is restarted: a stop request
  // finds the services stopped and ends the process.
  const standDown = async (e: LoginRefusedError) => {
    const refused = refusedNotice(e);
    log.error(`${refused} Not trying again until then; stopping what was running.`);
    panel?.notice(refused);
    idle();
    // The broker may be the one thing out of reach: the session is closed either way.
    await Promise.race([
      stopServices(),
      new Promise((r) => setTimeout(r, STOP_DEADLINE_MS).unref()),
    ]);
    callme.close();
    log.info("stopped what was running; waiting to be restarted");
  };

  // maintenance: keepalive + expiry-driven re-register (SIP + doorbell listeners), one pass every
  // 25 s and never two at once (maintenance.ts). Each client refreshes when half its
  // REGISTRAR-GRANTED expiry has elapsed (sip.dueForReregister()), not on a fixed timer - so a
  // lifetime Flexisip caps below our assumption can't silently lapse. A dead connection, or a
  // refresh that fails, gets the session rebuilt (callme.maintain).
  endMaintenance = keepMaintained(
    async () => {
      // connect() updates the places before it registers: a helper whose account or station changed
      // is respawned even when the registration then fails (retried next tick), and what the cloud
      // now says of each place (can it be called?) is shown.
      await callme.maintain(() => {
        twoVoice?.placesRefreshed();
        bridge?.reportPlaces();
      });
      if (cfg.doorbell) await callme.maintainDoorbell();
    },
    (e) =>
      void standDown(e).catch((err) =>
        log.error(`stopping after the refused login: ${(err as Error).message}`),
      ),
  );

  // Last, the places' activations (a staircase light...), where the app offers them: the discovery
  // above has asked each place for its software version, which says so (startup.ts). One request
  // per place, which a place that does not answer holds for its 15 s: so nothing above waits for
  // them, a stop request meanwhile gets the ordered shutdown, and a list that comes once the bridge
  // has been stopped (a shutdown, a refused login) publishes nothing. Without MQTT nothing would
  // show them, and they are not asked for. They are something extra: nothing here ends the add-on.
  if (bridge) {
    try {
      bridge.publishActivations(await placeActivations(callme));
    } catch (e) {
      log.warn(`activations: ${reasonOf(e)}`);
    }
  }

  // And the Ipercom places the start went on without: asked again until each answers, and what each
  // then gives published as the start would have (startup.ts lateEntrances). Not before the
  // activations above, which asked every place whose software version was known by then; only with
  // MQTT, as nothing else would show them; and never once what runs has been stopped (stopServices).
  const late = bridge;
  if (late && started.missed.length && !lateAsking.signal.aborted)
    void lateEntrances(
      callme,
      started.missed,
      (found, activations) => {
        late.publishEntrances(found);
        late.publishActivations(activations);
      },
      lateAsking.signal,
    ).catch((e) => log.warn(`entrances asked for again: ${reasonOf(e)}`));
}

main().catch((e) => {
  log.error("fatal:", e);
  process.exit(1);
});
