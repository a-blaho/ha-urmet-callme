// The CallMe session: cloud login -> instance SIP account -> places -> SIP registration, plus the
// parts that hang off it (ipercom.ts for the gateway protocol, doorbell.ts for the per-place ring
// listeners, stationDiscovery.ts for the phase-B place the cloud does not list). index.ts talks to
// this one object; the modules behind it never see each other.
import { Cloud, InstanceAccount } from "./cloud.js";
import { DoorbellListeners, DoorbellRing, DoorbellRingEnd } from "./doorbell.js";
import { Activation, AvailableDevice, DeviceCallOpts, Door, IpercomGateway, PlaceAnswer } from "./ipercom.js";
import { keepAccountOutOfLogs, logger } from "./logger.js";
import { Place } from "./place.js";
import { SipClient } from "./sipClient.js";
import { StationDiscovery } from "./stationDiscovery.js";

const log = logger("callme");

/** The two things the session reaches the outside world through. CallMe builds the real ones; a test
 *  hands in stand-ins. */
export interface CallMeParts {
  cloud?: Pick<Cloud, "loginAndSipAccount" | "getMyDevices" | "createUniqueSipAccount">;
  /** The instance account's SIP client (not yet connected). */
  sipClient?: (realm: string, username: string, password: string) => SipClient;
}

export class CallMe {
  instance!: InstanceAccount;
  realm!: string;
  places: Place[] = [];
  /** Every place the cloud has listed, by id, as handed out (connect). */
  private handedOut = new Map<string, Place>();
  sip!: SipClient;
  responseUri!: string;
  /** The one cloud HTTP session (cookie jar); re-logged-in on every connect(). Shared with the video
   *  service, which mints its camera account through it instead of logging in a second time. */
  readonly cloud: NonNullable<CallMeParts["cloud"]>;
  readonly gateway = new IpercomGateway(
    () => this.sip,
    () => this.responseUri,
  );
  private doorbell?: DoorbellListeners;
  private stations = new StationDiscovery(() => this.instance);
  private newSipClient: NonNullable<CallMeParts["sipClient"]>;

  constructor(
    private email: string,
    private password: string,
    parts: CallMeParts = {},
  ) {
    this.cloud = parts.cloud ?? new Cloud();
    this.newSipClient =
      parts.sipClient ??
      ((realm, username, password) => new SipClient(realm, 5061, username, password, realm, "tls"));
  }

  /** Fires when a synthesized place's station account is known (introduction, census, disk, or a
   *  later ring). The 2Voice helper needs that URI at spawn time. */
  get onStationLearned(): ((place: Place) => void) | undefined {
    return this.stations.onStationLearned;
  }
  set onStationLearned(fn: ((place: Place) => void) | undefined) {
    this.stations.onStationLearned = fn;
  }

  async connect(): Promise<this> {
    log.info("connecting: cloud login");
    // login + sipdata, with a retry for the transient post-(re)install 302 (see loginAndSipAccount).
    this.instance = await this.cloud.loginAndSipAccount(this.email, this.password);
    keepAccountOutOfLogs(this.instance.username, "<instance account>");
    log.info("cloud login OK; SIP account fetched (sipdata)");
    this.realm = this.instance.realm;
    log.info(`SIP account = ${this.instance.username} realm ${this.realm}`);
    const data = await this.cloud.getMyDevices();
    const listed = this.places.filter((p) => !p.synthesized); // what the cloud listed before
    if (data.length) {
      // Update the places IN PLACE, keyed by id: on a reconnect the 2Voice/video/announce services
      // still hold the Place objects handed out at startup, so a fresh array would leave them with
      // stale credentials (Place.update). Places the cloud no longer lists are dropped with a warning.
      // One that a later answer lists again is the object handed out before, which the services
      // still hold, and which keeps what the place said of itself (its software version: a gateway
      // is looked up once per place, ipercom.ts).
      const next: Place[] = [];
      for (const d of data) {
        const fresh = new Place(d, this.realm);
        const existing = this.handedOut.get(fresh.id);
        const was = existing?.receivesOnly ?? false;
        if (existing) {
          existing.update(d);
          next.push(existing);
        } else {
          this.handedOut.set(fresh.id, fresh);
          next.push(fresh);
        }
        // What the cloud says of the place's power supply decides whether anything is started at
        // it (Place.receivesOnly). Said at every connect, and when it is over.
        if (fresh.receivesOnly)
          log.warn(
            `place ${fresh.id} (${fresh.name}): the cloud lists it as one that only receives calls ` +
              "(no power supply of its own; the official app shows such a place as one that cannot be " +
              "contacted). Its doorbell works; no call is placed to it, so its door, camera and " +
              "announcement entities are unavailable, a 2Voice place's except while it rings, and " +
              "no activation is triggered there",
          );
        else if (was)
          log.info(`place ${fresh.id} (${fresh.name}): the cloud no longer lists it as one that only receives calls`);
      }
      const gone = this.places.filter((p) => !next.includes(p));
      if (gone.length)
        log.warn(
          `get_my_devices no longer lists place(s) ${gone.map((p) => p.id).join(", ")}; their entities stay until a restart`,
        );
      this.places = next;
    } else if (listed.length) {
      // A reconnect of an account whose places the cloud did list, and now it lists none. Taken at
      // its word that would cost every one of them: the doors' buttons would name places this
      // session no longer knows, and the place built from the instance account (below) would stand
      // in for devices that are nothing like it. An answer without devices is much more likely a
      // failed answer than an emptied account, so the places stay as they are, with the credentials
      // they have; the next reconnect asks again, and a restart starts from what the cloud says then.
      log.warn(
        `get_my_devices listed no devices on this reconnect; keeping the ${listed.length} place(s) it ` +
          `listed before (${listed.map((p) => p.id).join(", ")}). If they were removed from the ` +
          "account, restart the add-on",
      );
    } else {
      // Phase-B CallMe devices (1083/58A family) are not listed by the cloud. The 2Voice door-open
      // path only needs this account plus the station URI, learned by StationDiscovery.
      if (!this.stations.place)
        log.warn("get_my_devices listed no devices; using a 2Voice place built from the instance SIP account");
      this.places = [this.stations.synthesize(this.realm)];
    }
    log.info(
      `${this.places.length} place(s): ${this.places.map((p) => `${p.id}(${p.name})`).join(", ")}`,
    );
    // Surface each device's model code. The raw uid_type is a numeric model (e.g. "1060", "1760_16"),
    // logged as-is rather than classified. For an unfamiliar model, set log_level: debug and inspect
    // the "device shape (redacted)" line above (secrets are masked) to assess support.
    for (const p of this.places)
      log.info(`device ${p.id} (${p.name || "?"}): uid_type=${p.uidType || "(none)"}`);
    await this.connectSip();
    if (this.stations.place) await this.stations.introduce(this.sip, this.responseUri);
    return this;
  }

  /** SIP register the instance account. On a reconnect this replaces this.sip; the old socket is
   *  closed first so a half-open connection from a prior drop isn't leaked, and the phase-B hooks
   *  (introduction replies, instance-account rings) are re-attached to the new client. A connection
   *  is kept only once it is registered: maintain() takes one it finds alive for a session that was
   *  built, so one whose registration failed is closed here and the next pass starts over. */
  async connectSip(): Promise<void> {
    this.responseUri = `sip:${this.instance.username}@${this.realm}`;
    this.sip?.close();
    this.sip = this.newSipClient(this.realm, this.instance.username, this.instance.password);
    // Attached before the registration: the reply to it lists the account's bindings, among them a
    // station the discovery keeps out of the log before that reply is written there (onBindings).
    this.stations.attach(this.sip);
    try {
      await this.sip.connect();
      const st = await this.sip.register();
      if (st !== 200) throw new Error(`SIP registration failed (${st || "no answer"})`);
    } catch (e) {
      this.sip.close();
      throw e;
    }
    log.info(`SIP registered as ${this.instance.username} (200 OK)`);
  }

  /** One maintenance pass over the session's own connection; the maintenance tick calls it, and so
   *  does the start, for which "no connection yet" is the same as "connection lost" (startup.ts).
   *  While the connection is up: a keepalive, and the registration refreshed when it is due. A refresh
   *  that is refused, or gets no answer, is not left to be repeated on the same connection with the
   *  same credentials at every tick while the registration runs out: the connection is dropped and
   *  the session rebuilt from the cloud (connect), which is also what a connection found dead gets.
   *  `reconnected` runs after such a rebuild whether it succeeded or not: connect() re-reads the
   *  places before it registers, so whoever holds them has to look again either way. Throws when
   *  the rebuild fails; the next pass tries again. */
  async maintain(reconnected?: () => void): Promise<void> {
    if (this.sip?.alive()) {
      this.sip.keepalive();
      if (!this.sip.dueForReregister()) return;
      const st = await this.sip.register();
      if (st === 200) return;
      log.warn(
        `SIP registration refresh failed (${st || "no answer"}); dropping the connection and reconnecting`,
      );
      this.sip.close();
    }
    try {
      await this.connect();
    } finally {
      reconnected?.();
    }
  }

  close() {
    this.sip?.close();
    this.doorbell?.close();
  }

  /** Fire `onRing` when an entrance panel rings a place: the per-place channel accounts get their own
   *  listeners (DoorbellListeners); the synthesized phase-B place rings on the instance account itself
   *  and is tapped there. Only fires when the monitor is set to "remote" - that's when the panel
   *  forwards the call. We ring but never answer (no media) and never decline, so the phone is
   *  undisturbed. `onRingEnd` fires when a ring's call is over. */
  async startDoorbell(
    onRing: (r: DoorbellRing) => void,
    onRingEnd: (e: DoorbellRingEnd) => void = () => {},
  ): Promise<void> {
    const synthesized = this.places.filter((p) => p.synthesized);
    if (synthesized.length) this.stations.listenRing(this.sip, onRing, onRingEnd);
    this.doorbell = new DoorbellListeners(this.realm, this.newSipClient);
    await this.doorbell.start(this.places.filter((p) => !p.synthesized), onRing, onRingEnd);
  }

  /** Keepalive / re-register the doorbell listeners; call from the maintenance loop. */
  async maintainDoorbell(): Promise<void> {
    await this.doorbell?.maintain();
  }

  /** Mint the dedicated camera account on the cloud through the already-authenticated session. */
  createUniqueSipAccount(): Promise<InstanceAccount> {
    return this.cloud.createUniqueSipAccount(this.email, this.realm);
  }

  private place(id?: string): Place {
    if (!id) {
      // Guard the default: with no places at all, every caller below would otherwise fail on a
      // property of undefined rather than saying what's wrong.
      if (!this.places.length) throw new Error("no places on this account");
      return this.places[0];
    }
    const p = this.places.find((x) => x.id === id);
    if (!p) throw new Error(`unknown place ${id}`);
    return p;
  }

  // ---- IPERCOM gateway protocol, by place id (ipercom.ts); the door and activation requests also
  // serve the 1760 2Voice stations that support them ----
  resolveGateway(placeId?: string, force = false): Promise<string> {
    return this.gateway.resolveGateway(this.place(placeId), force);
  }
  listDoors(placeId?: string): Promise<Door[]> {
    return this.gateway.listDoors(this.place(placeId));
  }
  twoVoiceFirmware(placeId?: string): Promise<string> {
    return this.gateway.twoVoiceFirmware(this.place(placeId));
  }
  listDevices(placeId?: string): Promise<AvailableDevice[]> {
    return this.gateway.listDevices(this.place(placeId));
  }
  callDevice(opts: DeviceCallOpts, placeId?: string): Promise<{ answer: Promise<PlaceAnswer> }> {
    return this.gateway.callDevice(opts, this.place(placeId));
  }
  /** A reply that arrived on an account a media helper holds (the camera account): it answers a
   *  request that went out on the instance account's connection, and is matched there. */
  replyArrived(text: string): void {
    this.sip?.acceptReply(text);
  }
  cancelCall(opts: DeviceCallOpts, placeId?: string): Promise<{ answer: Promise<PlaceAnswer> }> {
    return this.gateway.cancelCall(opts, this.place(placeId));
  }
  open(doorId: number, doorType: "door" | "gate" = "door", placeId?: string): Promise<any> {
    return this.gateway.open(doorId, doorType, this.place(placeId));
  }
  // The place is named, never the first one by default: an activation switches something there.
  listActivations(placeId: string): Promise<Activation[]> {
    return this.gateway.listActivations(this.place(placeId));
  }
  activate(activationId: number, placeId: string): Promise<void> {
    return this.gateway.activate(activationId, this.place(placeId));
  }
}
