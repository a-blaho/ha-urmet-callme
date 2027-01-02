// MQTT bridge: publishes Home Assistant MQTT-discovery entities and routes their command topics.
//   button  one per openable relay (door/gate of each IPERCOM entrance, and of each entrance a 1760
//           2Voice station lists on new enough firmware; door + gate in-call tones per 2Voice place),
//           plus per place "ready" (2Voice pre-warm), "hang up" and "next camera" when video is on,
//           and one per activation a place lists (the app's activations: a staircase light...)
//   event   one doorbell per entrance/panel (device_class doorbell), firing `ring`
//   binary_sensor  one "… ringing" beside each doorbell: on from its ring until that ring's call is
//           over (answered somewhere, given up by the panel), so an automation can tell a ring that
//           is still going from one that has ended
//   notify  announcements: one per 2Voice place, and one per Ipercom camera when video is on
//   switch  two-way audio: one "microphone" per camera, whether the panel hears a viewer's microphone
//           (the app's microphone button: on only during a camera call, off again when it ends)
// The strike is momentary with no state feedback, so a stateless button models it (no lock state).
// Some of these exist only while an add-on option is on (OPTIONAL_KINDS): with the option off they
// are not published, and the ones an earlier run left with the broker are removed.
import mqtt, { IClientOptions, MqttClient } from "mqtt";
import { Announcer, type TalkTarget } from "./announce.js";
import { CallMe } from "./callme.js";
import { DoorbellRing, DoorbellRingEnd } from "./doorbell.js";
import { Activation, Door } from "./ipercom.js";
import { logger } from "./logger.js";
import { uriUser } from "./sipClient.js";
import type { Broker } from "./supervisor.js";
import { TwoVoiceDoor, TwoVoiceStation } from "./twoVoiceStation.js";
import { canonTopo, reasonOf, sanitize } from "./util.js";

const log = logger("mqtt");

const MODEL_IPERCOM = "CallMe / Ipercom";
const MODEL_TWOVOICE = "CallMe / 2Voice";

interface Doorbell {
  uid: string;
  placeId: string;
  topologyCanon: string; // canonicalized topological code for ring matching
  name: string;
  ringingUid: string; // its "… ringing" binary_sensor
}

/** How long a ring keeps its "… ringing" sensor on at most, should its end never reach the add-on
 *  (no CANCEL while the connection it came on stays up). The ring is over well before: Urmet's cloud
 *  cancels one that nobody answers after about a minute (59 s the longest seen, on a 2Voice
 *  station). */
export const RING_MAX_MS = 120_000;

// A 2Voice place's doorbell descriptor. 2Voice has no residentDoors, so the ring can't be keyed by a
// door's topological code; the panel INVITE's From carries the calling-station (OUT) username, so we
// match on that instead. Built per 2Voice place independently of 2Voice door-open.
export interface TwoVoiceDoorbell {
  placeId: string;
  name: string;
  station: string; // the calling-station (OUT) username the ring's From carries
}

/** An Ipercom camera's announcement entity (published once video is up). */
export interface IpercomAnnounceCam {
  placeId: string;
  topologicalCode: string; // with placeId, the entity's stable id
  name: string; // the camera (entrance panel)
  target: TalkTarget;
}

/** A camera's microphone switch (two-way audio; published once video is up). Its state is the
 *  camera call's (micSwitch.ts): off until switched on during one, and off again when it ends. */
export interface MicrophoneSwitch {
  uid: string; // the entity's unique id
  name: string; // the camera (entrance panel)
  placeId: string;
  isOn(): boolean;
  set(on: boolean): void; // ask for a state; isOn() then says what it is (on is refused without a call)
}

/** A place whose camera call the "hang up" / "next camera" buttons act on (published once video is up). */
export interface HangupPlace {
  placeId: string;
  name: string;
}

/** The subset of MqttClient the bridge uses; a test substitutes a fake through `options.connect`. */
export interface MqttLike {
  publish(topic: string, payload: string, opts?: { retain?: boolean; qos?: 0 | 1 | 2 }): unknown;
  publishAsync(topic: string, payload: string, opts?: { retain?: boolean; qos?: 0 | 1 | 2 }): Promise<unknown>;
  subscribe(topic: string): unknown;
  on(event: "connect", cb: () => void): unknown;
  on(event: "error", cb: (e: Error) => void): unknown;
  on(event: "close", cb: () => void): unknown;
  on(event: "message", cb: (topic: string, payload: Buffer, packet?: { retain?: boolean }) => void): unknown;
  once(event: "connect", cb: () => void): unknown;
  endAsync(): Promise<unknown>;
}

type CommandHandler = (payload: string) => void | Promise<void>;

// The name the app gives the activation a 1760/16 station lists by default (`A-007`) on its screens
// (`ActivationViewHolder.bind`, `LightAdapter`, from its strings `default_activation_1760_16` and
// `Activation_A007_Placeholder_Lights`): what it switches.
const DEFAULT_ACTIVATION = "A-007";

/** An activation's name in Home Assistant: the place's, as the app shows it (its default one by
 *  what it switches), or its number when the place gives it none. */
export function activationName(a: Pick<Activation, "id" | "name">): string {
  if (a.name === DEFAULT_ACTIVATION) return "Staircase light";
  return a.name.trim() || `Activation ${a.id}`;
}
type Component = "binary_sensor" | "button" | "event" | "notify" | "switch";

/** The add-on options that decide whether some entities exist at all (default: all on). */
export interface EntityOptions {
  doorbell: boolean; // the doorbell events
  video: boolean; // hang up, next camera, an Ipercom camera's announcements
  twoWayAudio: boolean; // with video: the microphone switches
}

/** A kind of entity that an option can switch off, as it shows in a discovery topic. */
interface OptionalKind {
  component: Component;
  /** Whether a unique id (the ids are built where the entity is published, below) is of this kind. */
  is(uid: string): boolean;
  off(o: EntityOptions): boolean;
  why: string; // for the log, when one is removed
  /** What the entity keeps with the broker besides its discovery config. */
  retained?(uid: string): string[];
}

// Every kind of entity that depends on an option. A 2Voice place's announcements are not among
// them: they play on the station call, video or not, and so do its door, gate and "ready" buttons.
const OPTIONAL_KINDS = {
  doorbell: {
    component: "event",
    is: (uid) => uid.endsWith("_doorbell"),
    off: (o) => !o.doorbell,
    why: "the doorbell option is off",
  },
  ringing: {
    component: "binary_sensor",
    is: (uid) => uid.endsWith("_ringing"),
    off: (o) => !o.doorbell,
    why: "the doorbell option is off",
    retained: (uid) => [`urmet/callme/${uid}/state`],
  },
  cameraButton: {
    component: "button",
    is: (uid) => uid.endsWith("_hangup") || uid.endsWith("_next_camera"),
    off: (o) => !o.video,
    why: "video is off",
  },
  cameraAnnounce: {
    component: "notify",
    is: (uid) => uid.endsWith("_announce") && !uid.endsWith("_2voice_announce"),
    off: (o) => !o.video,
    why: "video is off",
  },
  microphone: {
    component: "switch",
    is: (uid) => uid.endsWith("_microphone"),
    off: (o) => !o.twoWayAudio || !o.video,
    why: "two-way audio is off",
    retained: (uid) => [`urmet/callme/${uid}/state`],
  },
} satisfies Record<string, OptionalKind>;
type OptionalKindName = keyof typeof OPTIONAL_KINDS;

/** What goes wrong with the broker, in the log once for a run of the same failure. MQTT.js tries
 *  again every second, and a broker that refuses the login (a wrong mqtt_password) would otherwise
 *  write a line a second for as long as the add-on runs. How often it came is said when the run
 *  ends (another failure, or a connection), and every ten minutes while it lasts. */
export class FailureLog {
  static readonly REMIND_MS = 10 * 60_000;
  private reason = "";
  private repeats = 0;
  private since = 0;

  constructor(private now: () => number = Date.now) {}

  seen(reason: string): void {
    if (reason !== this.reason) {
      this.tell();
      this.reason = reason;
      this.since = this.now();
      log.error(`MQTT error: ${reason}`);
      return;
    }
    this.repeats++;
    if (this.now() - this.since >= FailureLog.REMIND_MS) {
      this.tell("; still trying");
      this.since = this.now();
    }
  }

  /** Connected: a failure that comes after this is a new one. */
  over(): void {
    if (!this.reason) return;
    this.tell();
    this.reason = "";
    log.info("MQTT: connected to the broker");
  }

  private tell(more = ""): void {
    if (this.repeats)
      log.error(`MQTT error: ${this.reason} (${this.repeats} more time${this.repeats === 1 ? "" : "s"}${more})`);
    this.repeats = 0;
  }
}

export class MqttBridge {
  private client!: MqttLike;
  private failure = new FailureLog();
  private handlers = new Map<string, CommandHandler>(); // command_topic -> what a message there does
  private doorbells: Doorbell[] = [];
  // The rings still going, by ringKey: the doorbells each fired on, and its RING_MAX_MS backstop.
  private rings = new Map<string, { bells: Doorbell[]; backstop: NodeJS.Timeout }>();
  private micStates: (() => void)[] = []; // per microphone switch: publish its state
  private ruledOut: Set<OptionalKindName>; // the kinds the options switch off
  // The places some entity starts something at, and what was last said of each (reportPlace).
  private shown = new Map<string, boolean | undefined>();
  private counts = { relays: 0, tvRelays: 0 };
  private stopped = false; // stop() was called: nothing is published from then on
  private availTopic = "urmet/callme/availability";
  private prefix: string; // HA MQTT-discovery topic prefix (default "homeassistant")

  constructor(
    private broker: Broker,
    private options: {
      discoveryPrefix?: string;
      /** The options an entity can depend on. One whose option is off is not published, and is
       *  removed from Home Assistant if an earlier run left it there. Default: all on. */
      entities?: EntityOptions;
      /** Test seam: builds the client. Defaults to mqtt.connect. */
      connect?: (opts: IClientOptions) => MqttLike;
    },
    private callme: CallMe,
    private twoVoice?: TwoVoiceStation, // present when 2Voice places are detected
    private announcer?: Announcer, // announcements (the `notify` entities)
  ) {
    this.prefix = options.discoveryPrefix || "homeassistant";
    const entities = options.entities ?? { doorbell: true, video: true, twoWayAudio: true };
    const names = Object.keys(OPTIONAL_KINDS) as OptionalKindName[];
    this.ruledOut = new Set(names.filter((n) => OPTIONAL_KINDS[n].off(entities)));
  }

  /** Whether the options switch a kind of entity off. Its publisher then publishes none, and
   *  removeRuledOut takes out the ones an earlier run left: the option alone decides, whoever asks. */
  private isOff(kind: OptionalKindName): boolean {
    return this.ruledOut.has(kind);
  }

  async start(
    doors: Door[],
    twoVoiceDoors: TwoVoiceDoor[] = [],
    twoVoiceDoorbells: TwoVoiceDoorbell[] = [],
  ) {
    const connect = this.options.connect ?? ((o) => mqtt.connect(o) as unknown as MqttClient);
    this.client = connect({
      ...this.broker, // the address's parts: MQTT.js parses no address of ours (supervisor.ts: Broker)
      // MQTT.js gives up for good on a broker that refuses the connection (a CONNACK with a reason
      // code), unless told otherwise: a broker that is restarting, or whose logins are not loaded yet,
      // would leave every entity unavailable until the add-on restarts. Asked again, as after a
      // network fault, with the broker's reason in the log (once for a run of the same one: below).
      reconnectOnConnackError: true,
      will: {
        topic: this.availTopic,
        payload: "offline",
        retain: true,
        qos: 1,
      },
    });
    // Re-assert availability on EVERY (re)connect. mqtt.js auto-reconnects after a network blip; the
    // broker fires our LWT "offline" on the drop, so without re-publishing "online" here the entities
    // would stay unavailable after any reconnect until an add-on restart. Not once the bridge has
    // been stopped: a broker that comes back while the stop waits for it is sent the stop's
    // "offline" again, and would hear "online" after it and keep that.
    // What became of each attempt: a connection, or an error, or neither, when the broker closes the
    // connection before it answers (a TLS port spoken to without TLS, a broker that drops a client it
    // will not take): MQTT.js reports nothing but the close then, and tried again every second
    // without a line in the log.
    let answered = false;
    this.client.on("connect", () => {
      answered = true;
      this.failure.over();
      if (this.stopped) return;
      this.client.publish(this.availTopic, "online", { retain: true });
      this.reportPlaces(true);
    });
    // Log (don't crash) on MQTT errors - mqtt.js keeps retrying, a refused connection too (above); an
    // unhandled 'error' would abort the whole add-on and take every entity offline.
    this.client.on("error", (e) => {
      answered = true;
      this.failure.seen(reasonOf(e));
    });
    this.client.on("close", () => {
      if (!answered && !this.stopped) this.failure.seen("the broker closed the connection before accepting it");
      answered = false;
    });
    await new Promise<void>((res) => this.client.once("connect", () => res()));
    // A message the broker kept (retain) is what it hands over at a subscribe, at this start and at
    // every reconnect: on a discovery topic perhaps an entity to take out (removeRuledOut), on a
    // command topic never a command. A press published with the retain flag would otherwise be
    // pressed again at every start and every reconnect, long after it was made: a door opened with
    // nobody there. Nor is an empty message a command: that is how a kept one is cleared.
    this.client.on("message", (t, p, packet) => {
      const payload = p.toString();
      if (packet?.retain) {
        if (!this.removeLeftover(t, payload) && payload && this.handlers.has(t))
          log.warn(
            `${t}: the broker keeps a message there, which is not taken for a command (only one sent ` +
              "now is); clear it at the broker",
          );
        return;
      }
      if (payload) void this.onCommand(t, payload);
    });
    // A place that only receives calls can be acted on while it rings, and only then (reachable).
    if (this.twoVoice) this.twoVoice.onRinging = () => this.reportPlaces();
    this.clearStaleDiscovery(doors);
    this.publishDoors(doors);
    this.publishTwoVoiceDoors(twoVoiceDoors);
    this.publishDoorbells(doors);
    this.publishTwoVoiceDoorbells(twoVoiceDoorbells);
    this.removeRuledOut();
    log.info(
      `connected to broker; published ${this.counts.relays} IPERCOM + ${this.counts.tvRelays} 2Voice ` +
        `button entities, ` +
        (this.isOff("doorbell") ? "no doorbells (the doorbell option is off)" : `${this.doorbells.length} doorbell(s)`),
    );
  }

  /** Remove entities from older builds so they don't linger in HA (MQTT discovery configs are
   *  retained). The relays used to be `lock` entities; the doorbell used to be a
   *  `binary_sensor`; missed-calls was a `sensor` then an `event` (now removed entirely).
   *  Publish an empty retained payload to each old config topic. */
  private clearStaleDiscovery(doors: Door[]) {
    const prefix = this.prefix;
    const del = (topic: string) =>
      this.client.publish(topic, "", { retain: true });
    this.clearStaleDoors(doors);
    for (const place of this.callme.places) {
      const uid = sanitize(`urmet_${place.id}_missed_calls`);
      del(`${prefix}/sensor/${uid}/config`); // old missed-calls sensor
      del(`${prefix}/event/${uid}/config`); // removed missed-calls event
      del(`urmet/callme/${uid}/state`);
      del(`urmet/callme/${uid}/state/attr`);
      del(`urmet/callme/${uid}/event`);
    }
  }

  /** The entrances' part of clearStaleDiscovery: what older builds published for each relay and
   *  doorbell. */
  private clearStaleDoors(doors: Door[]) {
    const prefix = this.prefix;
    const del = (topic: string) =>
      this.client.publish(topic, "", { retain: true });
    for (const d of doors) {
      for (const type of ["door", "gate"]) {
        const uid = sanitize(`urmet_${d.placeId}_${d.doorId}_${type}`);
        del(`${prefix}/lock/${uid}/config`); // relays were `lock` entities
        del(`urmet/callme/${uid}/state`);
      }
      const uid = sanitize(`urmet_${d.placeId}_${d.doorId}_doorbell`);
      del(`${prefix}/binary_sensor/${uid}/config`);
      del(`urmet/callme/${uid}/state`);
      del(`urmet/callme/${uid}/state/attr`);
    }
  }

  /** A place's device in Home Assistant: named after the place, described by its family. Every entity
   *  of a place gives exactly this. Home Assistant keeps one name per device and takes it from the
   *  entity it heard of last, so with a second name in play (an Ipercom door's own, as it used to be)
   *  the device's name was a matter of order. */
  private deviceFor(placeId: string) {
    const place = this.callme.places.find((p) => p.id === placeId);
    return {
      identifiers: [`urmet_${sanitize(placeId)}`],
      name: `Urmet ${place?.name ?? placeId}`,
      manufacturer: "Urmet",
      model: place?.family === "twovoice" ? MODEL_TWOVOICE : MODEL_IPERCOM,
    };
  }

  /** Publish one discovery config (retained) for an entity of a place, which is its device in Home
   *  Assistant, and, for a commandable entity, subscribe its command topic and remember what a
   *  message there does. `uid` is the unique_id and names both topics, so the ids older builds
   *  published stay stable.
   *  An entity that takes commands starts something at its place. So beside the add-on's own
   *  availability it has the place's (placeTopic), and reads unavailable while nothing can be
   *  started there (reachable). An event only reports: it has the add-on's alone. */
  private publishEntity(
    component: Component,
    uid: string,
    placeId: string,
    cfg: Record<string, unknown>,
    handler?: CommandHandler,
  ): void {
    const full: Record<string, unknown> = { ...cfg, device: this.deviceFor(placeId), unique_id: uid };
    if (handler) {
      const cmd = `urmet/callme/${uid}/set`;
      full.command_topic = cmd;
      full.availability = [{ topic: this.availTopic }, { topic: this.placeTopic(placeId) }];
      full.availability_mode = "all";
      this.handlers.set(cmd, handler);
      this.client.subscribe(cmd);
      if (!this.shown.has(placeId)) this.shown.set(placeId, undefined);
      this.reportPlace(placeId);
    } else full.availability_topic = this.availTopic;
    this.client.publish(`${this.prefix}/${component}/${uid}/config`, JSON.stringify(full), {
      retain: true,
    });
  }

  /** Where a place's own availability is said: "online" while something can be started there. */
  private placeTopic(placeId: string): string {
    return `urmet/callme/place/${sanitize(placeId)}/availability`;
  }

  /** Can something be started at the place now: a door opened, a camera or an announcement called
   *  for? Not at one that only receives calls (Place.receivesOnly), as the app offers nothing
   *  there. Unless it rings: the ring a 2Voice place makes is held by its helper, and a press, the
   *  camera or an announcement then gets that call (TwoVoiceStation.ringing), as on the app's
   *  screen for a call that comes in. Nor at one the cloud no longer lists (a reconnect dropped it,
   *  callme.ts): the session refuses every command for it, and its entities stay, unavailable,
   *  until a restart or a reconnect that lists it again. */
  private reachable(placeId: string): boolean {
    const place = this.callme.places.find((p) => p.id === placeId);
    if (!place) return false;
    return !place.receivesOnly || !!this.twoVoice?.ringing(placeId);
  }

  /** Say of every place with commandable entities whether something can be started there
   *  (reachable). For whoever knows that it may have changed: the session after a reconnect (the
   *  cloud is asked again then), the 2Voice service when a ring starts or ends. `again`: also what
   *  has not changed, for a broker that may have lost what it held. */
  reportPlaces(again = false): void {
    for (const placeId of this.shown.keys()) this.reportPlace(placeId, again);
  }

  private reportPlace(placeId: string, again = false): void {
    if (this.stopped) return; // its entities read unavailable from the stop on (stop)
    const on = this.reachable(placeId);
    const was = this.shown.get(placeId);
    if (was === on && !again) return;
    if (was !== on && (was !== undefined || !on)) {
      const place = this.callme.places.find((p) => p.id === placeId);
      const why = place ? "the place only receives calls" : "the cloud no longer lists the place";
      log.info(
        on
          ? `${place?.name ?? placeId}: its door, camera, announcement and activation entities are available`
          : `${place?.name ?? placeId}: its door, camera, announcement and activation entities are unavailable (${why})`,
      );
    }
    this.shown.set(placeId, on);
    this.client.publish(this.placeTopic(placeId), on ? "online" : "offline", { retain: true });
  }

  /** Run a press/command handler, logging the outcome in the entity's terms; never throws. */
  private async run(what: string, fn: () => void | Promise<void>, ok: string): Promise<void> {
    try {
      await fn();
      log.info(`${what}: ${ok}`);
    } catch (e) {
      log.error(`${what} FAILED:`, (e as Error).message);
    }
  }

  /** Whether a place is 2Voice (its listed entrances join the 2Voice device; its ring is matched on
   *  the station, not on a door's topology). */
  private isTwoVoice(placeId: string): boolean {
    return this.callme.places.find((p) => p.id === placeId)?.family === "twovoice";
  }

  /** One `button` entity PER openable relay (door/gate) of a listed entrance: every IPERCOM entrance,
   *  and the entrances a 1760 2Voice station lists (opened by message, like the app's doors list).
   *  The relay is a momentary door strike with no state feedback, so a stateless button (press =
   *  open pulse) models it honestly - no fabricated locked/unlocked state. */
  private publishDoors(doors: Door[]) {
    for (const d of doors) {
      const relays: Array<"door" | "gate"> = [];
      if (d.hasDoor) relays.push("door");
      if (d.hasGate) relays.push("gate");
      for (const type of relays) {
        const name = `${d.name} ${type}`;
        this.counts.relays++;
        this.publishEntity(
          "button",
          sanitize(`urmet_${d.placeId}_${d.doorId}_${type}`),
          d.placeId,
          {
            name,
            payload_press: "OPEN",
            icon: type === "gate" ? "mdi:door-sliding" : "mdi:door",
          },
          (payload) => {
            log.info(`press ${payload} for ${name}`);
            return this.run(
              `open ${name} (door_id=${d.doorId})`,
              () => this.callme.open(d.doorId, type, d.placeId),
              "OK",
            );
          },
        );
      }
    }
  }

  /** The entrances of a place that answered only after the start (startup.ts lateEntrances): their
   *  buttons and doorbells, published as the start publishes them, so with the ids they would have
   *  had then, and nothing removed. A ring at the place finds its doorbell from then on. A list that
   *  comes once the bridge has been stopped (a shutdown, a refused login) publishes nothing. */
  publishEntrances(doors: Door[]) {
    if (this.stopped || !this.client) return;
    const [relays, doorbells] = [this.counts.relays, this.doorbells.length];
    this.clearStaleDoors(doors);
    this.publishDoors(doors);
    this.publishDoorbells(doors);
    log.info(
      `published ${this.counts.relays - relays} IPERCOM button entities and ` +
        `${this.doorbells.length - doorbells} doorbell(s) of entrances read after the start`,
    );
  }

  /** One `button` per activation a place lists (the app's activations: a staircase light, a second
   *  lock...), on the place's device. Published after everything else: index.ts reads the lists
   *  last, so that no place that is slow to answer holds up the rest, and a list that comes once the
   *  bridge has been stopped (a shutdown, a refused login) publishes nothing. A press is one request
   *  to the place (CallMe.activate), sent once. As on the app's screens, a press that comes while
   *  the one before is still waiting for its answer is let go: what an activation switches is
   *  switched once per press that got an answer. */
  publishActivations(activations: Activation[]) {
    if (this.stopped || !this.client) return;
    for (const a of activations) {
      const name = activationName(a);
      let pending = false;
      this.publishEntity(
        "button",
        // The doors' form (urmet_<place>_<door>_<kind>), with the place's number for the activation,
        // never its name: one renamed at the installation keeps its entity.
        sanitize(`urmet_${a.placeId}_${a.id}_activation`),
        a.placeId,
        {
          name,
          payload_press: "ACTIVATE",
          icon: "mdi:lightbulb",
        },
        async (payload) => {
          if (pending) return void log.info(`press ${payload} for ${name}: let go, the press before is still waiting for its answer`);
          pending = true;
          log.info(`press ${payload} for ${name}`);
          try {
            await this.run(`activate ${name} (activation_id=${a.id})`, () => this.callme.activate(a.id, a.placeId), "OK");
          } finally {
            pending = false;
          }
        },
      );
    }
    if (activations.length) log.info(`published ${activations.length} activation button(s)`);
  }

  /** Per 2Voice place: a door and a gate `button` (press -> the station helper sends the tone on its
   *  call, placing a silent auto_insertion call if none is up), a "ready" button that pre-warms that
   *  call, and a `notify` entity for announcements. */
  private publishTwoVoiceDoors(doors: TwoVoiceDoor[]) {
    const tv = this.twoVoice;
    if (!tv) return;
    const places = new Map<string, string>(); // placeId -> name (one ready/announce per place)
    for (const d of doors) {
      places.set(d.placeId, d.name);
      const name = `${d.name} ${d.kind}`;
      this.counts.tvRelays++;
      this.publishEntity(
        "button",
        sanitize(`urmet_${d.placeId}_2voice_${d.kind}`),
        d.placeId,
        {
          name,
          payload_press: "OPEN",
          icon: d.kind === "gate" ? "mdi:door-sliding" : "mdi:door",
        },
        (payload) => {
          log.info(`press ${payload} for ${name} (2Voice)`);
          return this.run(`open ${name} (2Voice)`, () => tv.open(d.placeId, d.kind), "OK");
        },
      );
    }
    for (const [placeId, name] of places) {
      // Pre-warm: open the auto_insertion call NOW with no tone so a following door/gate press rides
      // an already-established call (instant). Mirrors placing the call when the station is picked, a
      // step before the unlock button. Fire-and-forget; the helper releases the bus on its own.
      this.publishEntity(
        "button",
        sanitize(`urmet_${placeId}_2voice_prewarm`),
        placeId,
        {
          name: `${name} ready`,
          payload_press: "WARM",
          icon: "mdi:phone-outgoing",
        },
        (payload) => {
          log.info(`pre-warm ${payload} for ${name} (2Voice)`);
          tv.prewarm(placeId);
        },
      );
      // Announcements: `notify.send_message` with text speaks it through a Home Assistant TTS engine, an
      // http(s) URL of an audio file plays the file (announce.ts logs its own progress and outcome).
      const announcer = this.announcer;
      if (announcer)
        this.publishEntity(
          "notify",
          sanitize(`urmet_${placeId}_2voice_announce`),
          placeId,
          {
            name: `${name} announce`,
            icon: "mdi:bullhorn",
          },
          (payload) => void announcer.announce(tv.talkTarget(placeId), payload),
        );
    }
  }

  /** One announcement `notify` entity per Ipercom camera (entrance panel), published once the video
   *  service is up: the clip plays on that camera's call (VideoService.startTalk). */
  publishIpercomAnnounce(cams: IpercomAnnounceCam[]) {
    const announcer = this.announcer;
    if (!announcer || this.isOff("cameraAnnounce")) return;
    for (const c of cams)
      this.publishEntity(
        "notify",
        sanitize(`urmet_${c.placeId}_${c.topologicalCode}_announce`),
        c.placeId,
        {
          name: `${c.name} announce`,
          icon: "mdi:bullhorn",
        },
        (payload) => void announcer.announce(c.target, payload),
      );
    log.info(`published ${cams.length} Ipercom announcement entit${cams.length === 1 ? "y" : "ies"}`);
  }

  /** One "microphone" `switch` per camera with two-way audio, published once the video service is
   *  up. On, a viewer's microphone on that camera reaches the entrance panel; off, the add-on holds
   *  it back. The state published is always the switch's own (`isOn`), after a command too: turning
   *  it on with no camera call on view does not take, and Home Assistant shows it off again. It is
   *  retained on the entity's state topic, so Home Assistant shows it right after its own restart. */
  publishMicrophones(mics: MicrophoneSwitch[]) {
    this.micStates = [];
    if (this.isOff("microphone")) return;
    for (const m of mics) {
      const name = `${m.name} microphone`;
      const stateTopic = `urmet/callme/${m.uid}/state`;
      const publishState = () =>
        this.client.publish(stateTopic, m.isOn() ? "ON" : "OFF", { retain: true });
      this.publishEntity(
        "switch",
        m.uid,
        m.placeId,
        {
          name,
          icon: "mdi:microphone",
          state_topic: stateTopic,
          payload_on: "ON",
          payload_off: "OFF",
        },
        (payload) => {
          const p = payload.trim().toUpperCase();
          if (p !== "ON" && p !== "OFF") return void log.warn(`${name}: ignoring command "${payload}"`);
          log.info(`switch ${p} for ${name}`);
          m.set(p === "ON");
          publishState();
        },
      );
      this.micStates.push(publishState);
      publishState();
    }
    log.info(`published ${mics.length} microphone switch(es)`);
  }

  /** Publish the state of the microphone switches again: one changed without a command (a switch
   *  goes off with its camera call). */
  reportMicrophones() {
    for (const publish of this.micStates) publish();
  }

  /** Take out of Home Assistant the entities the options rule out. One that an earlier run
   *  published would otherwise stay there (its discovery config is retained), available and
   *  pressable, with nothing behind it. Which ones there are is for the broker to say, not for us to
   *  work out: with video off the cameras are not even listed. So this subscribes to the discovery
   *  configs of the components concerned, the broker answers with the retained ones, and
   *  removeLeftover deletes those that are ours and of such a kind. Only the options count here: a
   *  feature that is on and failed to start has its entities left alone, they are back at the next
   *  start. */
  private removeRuledOut() {
    const components = new Set([...this.ruledOut].map((n) => OPTIONAL_KINDS[n].component));
    for (const component of components) this.client.subscribe(`${this.prefix}/${component}/+/config`);
  }

  /** A retained message, which is what the broker sends on subscribing: if it is the discovery
   *  config of an entity of one of this account's places, of a kind the options rule out
   *  (removeRuledOut), delete it and whatever else it keeps there, and say so (true). Only what this
   *  add-on would itself have published is touched; and since a kind that is off is published by
   *  nobody (isOff), never an entity of this run. A message that is not retained is someone
   *  publishing now, and never comes here. */
  private removeLeftover(topic: string, payload: string): boolean {
    const head = `${this.prefix}/`;
    if (!payload || !topic.startsWith(head)) return false;
    const [component, uid, last, ...more] = topic.slice(head.length).split("/");
    if (last !== "config" || more.length) return false;
    const name = [...this.ruledOut].find((n) => {
      const k: OptionalKind = OPTIONAL_KINDS[n];
      return k.component === component && k.is(uid);
    });
    if (!name) return false;
    if (!this.callme.places.some((p) => uid.startsWith(sanitize(`urmet_${p.id}_`)))) return false;
    const kind: OptionalKind = OPTIONAL_KINDS[name];
    this.client.publish(topic, "", { retain: true });
    for (const t of kind.retained?.(uid) ?? []) this.client.publish(t, "", { retain: true });
    log.info(`removed the ${component} ${uid} from Home Assistant: ${kind.why}`);
    return true;
  }

  /** One "hang up" `button` per place with a camera, published once the video service is up (it
   *  starts after the bridge, and only with `video: true`). A press ends the place's live camera
   *  call at once instead of waiting for the idle window; `handler` resolves whether a call
   *  was up. */
  publishHangup(places: HangupPlace[], handler: (placeId: string) => Promise<boolean>) {
    if (this.isOff("cameraButton")) return;
    for (const p of places) {
      const name = `${p.name} hang up`;
      this.publishEntity(
        "button",
        sanitize(`urmet_${p.placeId}_hangup`),
        p.placeId,
        {
          name,
          payload_press: "HANGUP",
          icon: "mdi:phone-hangup",
        },
        async (payload) => {
          log.info(`press ${payload} for ${name}`);
          try {
            const ended = await handler(p.placeId);
            log.info(`hang up ${p.name}: ${ended ? "call ended" : "no camera call was up"}`);
          } catch (e) {
            log.error(`hang up ${p.name} FAILED:`, (e as Error).message);
          }
        },
      );
    }
    log.info(`published ${places.length} hang-up button(s)`);
  }

  /** One "next camera" `button` per 2Voice place with video (issue #20). A station with several
   *  entrance panels shows one at a time on the camera call; a press moves that call to the next
   *  panel (TwoVoiceStation.nextCamera), and the door/gate buttons then open the panel being
   *  shown. `handler` resolves whether the switch went through. */
  publishNextCamera(places: HangupPlace[], handler: (placeId: string) => Promise<boolean>) {
    if (this.isOff("cameraButton")) return;
    for (const p of places) {
      const name = `${p.name} next camera`;
      this.publishEntity(
        "button",
        sanitize(`urmet_${p.placeId}_next_camera`),
        p.placeId,
        {
          name,
          payload_press: "NEXT",
          icon: "mdi:camera-switch",
        },
        async (payload) => {
          log.info(`press ${payload} for ${name}`);
          try {
            const switched = await handler(p.placeId);
            log.info(
              `next camera ${p.name}: ${switched ? "switched" : "not switched (no camera call up, or the switch did not go out)"}`,
            );
          } catch (e) {
            log.error(`next camera ${p.name} FAILED:`, (e as Error).message);
          }
        },
      );
    }
    log.info(`published ${places.length} next-camera button(s)`);
  }

  /** `what` is what rings: an Ipercom entrance, or a 2Voice place (whose rings all come from its
   *  station). */
  private publishDoorbell(uid: string, placeId: string, what: string, topology: string) {
    if (this.isOff("doorbell")) return;
    const name = `${what} doorbell`;
    // Its "… ringing" sensor: the doorbell's id with `_ringing` for `_doorbell`, which no other
    // binary_sensor's ends in (OPTIONAL_KINDS.ringing).
    const ringingUid = uid.replace(/_doorbell$/, "_ringing");
    this.doorbells.push({ uid, placeId, topologyCanon: canonTopo(topology), name, ringingUid });
    this.publishEntity("event", uid, placeId, {
      name,
      state_topic: `urmet/callme/${uid}/event`,
      event_types: ["ring"],
      device_class: "doorbell",
    });
    this.publishEntity("binary_sensor", ringingUid, placeId, {
      name: `${what} ringing`,
      state_topic: `urmet/callme/${ringingUid}/state`,
      payload_on: "ON",
      payload_off: "OFF",
      icon: "mdi:bell-ring",
    });
    this.publishRinging(ringingUid);
  }

  /** A ring's key: its place and its call (the same call can ring two accounts). */
  private static ringKey(placeId: string, callId: string): string {
    return `${placeId}\n${callId}`;
  }

  /** Publish a "… ringing" sensor's state: on while a ring that fired its doorbell is still going.
   *  Retained, so Home Assistant has it after its own restart; a start has no ring going, so the
   *  add-on's first publish of it is off, whatever an earlier run left. */
  private publishRinging(ringingUid: string) {
    if (this.stopped) return;
    const on = [...this.rings.values()].some((r) => r.bells.some((b) => b.ringingUid === ringingUid));
    this.client.publish(`urmet/callme/${ringingUid}/state`, on ? "ON" : "OFF", { retain: true });
  }

  /** The doorbells a ring fired on read "ringing" until its call is over (ringEnded), and at most
   *  RING_MAX_MS, should that end never come. */
  private startRinging(placeId: string, callId: string, bells: Doorbell[]) {
    const key = MqttBridge.ringKey(placeId, callId);
    this.endRinging(key); // the same call again: one ring
    const backstop = setTimeout(() => {
      const ended = this.endRinging(key);
      if (ended.length)
        log.warn(
          `doorbell ring: no end of its call came in ${RING_MAX_MS / 1000} s; ` +
            `${ended.map((b) => b.name).join(", ")} no longer ringing`,
        );
    }, RING_MAX_MS);
    backstop.unref?.(); // a ring going does not keep the process alive
    this.rings.set(key, { bells, backstop });
    for (const b of bells) this.publishRinging(b.ringingUid);
  }

  /** A ring is over: the doorbells it fired on no longer read "ringing" (unless another ring that
   *  fired them is still going). Returns them, none when the ring was not known. */
  private endRinging(key: string): Doorbell[] {
    const ring = this.rings.get(key);
    if (!ring) return [];
    clearTimeout(ring.backstop);
    this.rings.delete(key);
    for (const b of ring.bells) this.publishRinging(b.ringingUid);
    return ring.bells;
  }

  /** A ring's call is over (doorbell.ts): answered somewhere, given up by the panel, or lost with
   *  the connection it came on. A call that rang no doorbell here is ignored. */
  ringEnded(end: DoorbellRingEnd) {
    if (!this.client) return;
    const ended = this.endRinging(MqttBridge.ringKey(end.placeId, end.callId));
    if (ended.length)
      log.info(`doorbell ring over (call ${end.how}): ${ended.map((b) => b.name).join(", ")}`);
  }

  /** One doorbell `event` entity (device_class doorbell) PER door/panel, keyed by
   *  topological code so a ring routes to the exact entrance. */
  private publishDoorbells(doors: Door[]) {
    // A 2Voice place already has its doorbell keyed on the station (publishTwoVoiceDoorbells).
    for (const d of doors.filter((x) => !this.isTwoVoice(x.placeId)))
      this.publishDoorbell(
        sanitize(`urmet_${d.placeId}_${d.doorId}_doorbell`),
        d.placeId,
        d.name,
        d.topology,
      );
  }

  /** One doorbell `event` entity per 2Voice place. The ring arrives on the channel account carrying
   *  the calling-station (OUT) username in its From, so we key the match on that. Independent of 2Voice
   *  door-open - the ring works regardless of unlock (only `doorbell` gates the ring itself). */
  private publishTwoVoiceDoorbells(places: TwoVoiceDoorbell[]) {
    for (const p of places)
      this.publishDoorbell(
        sanitize(`urmet_${p.placeId}_2voice_doorbell`),
        p.placeId,
        p.name,
        p.station,
      );
  }

  /** Fire a `ring` event on the ringing door's entity. Matches the panel's topological code
   *  (from the INVITE From) to a door; if none matches, fires on all doors in the place. */
  ringDoorbell(ring: DoorbellRing) {
    if (!this.client) return;
    const topo = uriUser(ring.from);
    const c = canonTopo(topo);
    const inPlace = this.doorbells.filter((db) => db.placeId === ring.placeId);
    const matched = inPlace.filter((db) => db.topologyCanon === c);
    const targets = matched.length ? matched : inPlace;
    const payload = JSON.stringify({
      event_type: "ring",
      caller: ring.caller,
      topological_code: topo,
      matched: matched.length > 0,
      // What rang, from the INVITE's Subject: on a 2Voice station, whose rings all come From the
      // indoor station, the kind of panel ("mcp" main, "mcs" secondary). Only when present.
      ...(ring.callerId ? { caller_id: ring.callerId } : {}),
      ...(ring.callerType ? { caller_type: ring.callerType } : {}),
    });
    // "… ringing" goes on before the event fires: Home Assistant checks the conditions of an
    // automation the event triggers before it reads the next message, so a "ringing is on" condition
    // would otherwise find it still off. Without its call the ring's end could not be told: its
    // doorbells' "… ringing" stay as they are.
    if (ring.callId && targets.length) this.startRinging(ring.placeId, ring.callId, targets);
    for (const t of targets)
      this.client.publish(`urmet/callme/${t.uid}/event`, payload);
    if (matched.length)
      log.info(
        `doorbell ring: ${matched.map((m) => m.name).join(", ")} (${topo})`,
      );
    else
      log.warn(
        `doorbell ring from ${topo} matched no door in place ${ring.placeId}; ` +
          `fired on all ${targets.length} door(s) there`,
      );
  }

  /** A message on a command topic runs that entity's handler. Unknown topics are ignored. */
  private async onCommand(topic: string, payload: string) {
    const handler = this.handlers.get(topic);
    if (handler) await handler(payload);
  }

  /** Mark the entities unavailable and disconnect. AWAITED: the retained "offline" must be acked
   *  before the process exits, because a clean DISCONNECT discards the broker-side will -- exiting
   *  early used to leave every entity "available" after a stop until the next start. */
  async stop(): Promise<void> {
    this.stopped = true;
    // The rings still going end with the add-on: their sensors are published off, as the broker
    // keeps their state (retained). Left ON, a sensor would read "ringing" again at the next start,
    // from the "online" until that start publishes it off.
    const ringing = new Set<string>();
    for (const ring of this.rings.values()) {
      clearTimeout(ring.backstop);
      for (const b of ring.bells) ringing.add(b.ringingUid);
    }
    this.rings.clear();
    if (!this.client) return;
    try {
      // Sent ahead of the "offline" below, whose ack the stop waits for: the broker has them by then.
      for (const uid of ringing) this.client.publish(`urmet/callme/${uid}/state`, "OFF", { retain: true });
      await this.client.publishAsync(this.availTopic, "offline", {
        retain: true,
        qos: 1,
      });
      await this.client.endAsync();
    } catch (e) {
      log.warn(`MQTT shutdown: ${(e as Error).message}`);
    }
  }
}
