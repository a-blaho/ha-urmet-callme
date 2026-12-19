// The IPERCOM gateway protocol: JSON requests in out-of-dialog SIP MESSAGEs (query.ts bodies) sent on
// the instance account's connection. Everything is dynamic: resolve the place's GATEWAY from its
// OUTGOING account, then ask the gateway for its entrances (`residentDoors`), its cameras
// (`get_available_devices_req`), to open a door (`open_door_req`) or to have a camera call us back
// (`call_device_req` / `cancel_call_req`). Replies are separate inbound MESSAGEs correlated by body id.
// A 1760 2Voice station on new enough firmware speaks the same door requests (the app's doors list:
// `residentDoors` + `open_door_req`), addressed to its OUTGOING account directly - the app resolves a
// gateway only for Ipercom (`CallMeCommand.Kind.getDestination`) - after `get_fw_upgrade_status_req`
// tells the firmware version (place.ts twoVoiceDoorRequests).
// How a request is sent, and when it is sent again, is the app's message broker's rule, in one place
// here (IpercomGateway.toPlace): never on a doubt, only when it did not reach a gateway that has
// since moved.
import { GATEWAY_LABEL, keepAccountOutOfLogs, logger } from "./logger.js";
import { offersActivations, Place } from "./place.js";
import { buildBody, randId } from "./query.js";
import { SipClient } from "./sipClient.js";
import { sipUri } from "./util.js";

const log = logger("ipercom");

// How long the reply to a request is waited for: the app's 15 s for every request the add-on sends
// (`CallMeCommand.Kind.getTimeout`).
const REPLY_TIMEOUT_MS = 15000;

/** A request that did not reach its destination: its SIP MESSAGE got no 2xx, because the proxy
 *  refused it or nothing answered at all (status 0). The app's MESSAGE_NOT_DELIVERED, and the only
 *  failure after which it looks a place's gateway up again (IpercomGateway.toPlace). A reply that
 *  does not come is a different failure: that request was delivered. */
export class NotDeliveredError extends Error {
  constructor(
    typeReq: string,
    readonly status: number,
  ) {
    super(`${typeReq}: SIP send status ${status}`);
    this.name = "NotDeliveredError";
  }
}

export interface Door {
  placeId: string;
  doorId: number;
  name: string;
  hasDoor: boolean;
  hasGate: boolean;
  topology: string;
}

/** An activation (an auxiliary actuator of the installation: a staircase light, a second lock), as
 *  the place lists it: the app's `{id, name, trigger}` (ActivationQueryResponse). */
export interface Activation {
  placeId: string;
  id: number; // what a trigger names (activation_id)
  name: string; // "" when the place gives none
  trigger: string; // listed with it; the app keeps it and does nothing else with it
}

/** The activations in a `configuration_read` / `activations` reply. The inner `response` is read
 *  like the entrances' (parseDoors): a JSON string on real gateways, an object on some firmware; an
 *  empty one is no activation at all, as in the app (ActivationsQuery.decodeItemResponse). An entry
 *  whose id is not a whole number cannot be triggered and is left out, and so is an id listed twice
 *  at a place (its entity would be the first one's). */
export function parseActivations(reply: any, placeId: string): Activation[] {
  const found: Activation[] = [];
  for (const item of reply?.data?.response ?? []) {
    if (item?.type !== "activations") continue;
    const inner = typeof item.response === "string" ? (item.response ? JSON.parse(item.response) : []) : item.response;
    for (const a of Array.isArray(inner) ? inner : []) {
      const id = typeof a?.id === "string" && a.id.trim() !== "" ? Number(a.id) : a?.id;
      if (!Number.isInteger(id)) {
        log.warn(`place ${placeId}: an activation without a usable id is left out (${JSON.stringify(a).slice(0, 120)})`);
        continue;
      }
      if (found.some((f) => f.id === id)) {
        log.warn(`place ${placeId}: activation ${id} is listed twice; the first is kept`);
        continue;
      }
      found.push({
        placeId,
        id,
        name: typeof a.name === "string" ? a.name : "",
        trigger: typeof a.trigger === "string" ? a.trigger : "",
      });
    }
  }
  return found;
}

export interface AvailableDevice {
  name: string;
  callType: string; // "calling_station" = camera, "intercom", ...
  topologicalCode: string;
  vdsTypes: string;
  sipDestination: string;
}

/** Why a place offers no activations (offersActivations), for the log. */
function noActivations(place: Place): string {
  return place.receivesOnly ? "it only receives calls" : `software ${place.softwareVersion || "not reported"}`;
}

/** What a reply's `result` means when it is not 0: the app's CallMeProtocolErrorCode. */
const RESULT_MEANS: Record<number, string> = {
  1: "not authorised",
  2: "invalid channel",
  3: "invalid timestamp",
  4: "busy",
  5: "unreachable",
  6: "no such call",
  10: "unable to complete",
  11: "unsupported command",
  12: "unknown topological code",
  13: "device not found",
  14: "the call timed out",
  15: "the call was refused",
  16: "invalid parameters",
};

/** How a place answered a request about a camera call (`call_device_req`, `cancel_call_req`), as the
 *  app reads it (SipCommandExecutor.validate): accepted (a camera call then follows its request);
 *  refused, with the reason the place gives; or no answer within the 15 s every request has. */
export type PlaceAnswer =
  | { outcome: "accepted" }
  | { outcome: "refused"; code: number; why: string }
  | { outcome: "silence" };

/** Read the reply to `typeReq` (null: none came). Never throws, whatever the reply holds: the
 *  answer to a camera request is read where nothing waits for a rejection (deviceCall, and
 *  video.ts readAnswer), and a throw there ended the add-on. The reason given is fixed words and
 *  the result's number, never text taken from the reply: it reaches a camera's viewer through
 *  go2rtc, whose API port is open on the LAN, and the log, where a piece of an account's name cut
 *  out of a longer text is no longer recognised as one (logger.ts). */
export function placeAnswer(typeReq: string, reply: any): PlaceAnswer {
  if (reply == null) return { outcome: "silence" };
  // The app takes a reply of another kind under this id for an error of its own, not for an answer.
  if (reply.type !== typeReq.replace(/_req$/, "_resp")) return { outcome: "refused", code: -1, why: "an answer of another kind" };
  const code: unknown = reply.result;
  if (code === 0) return { outcome: "accepted" };
  // The app compares numbers: anything else is no result, and it is not shown.
  if (typeof code !== "number" || !Number.isSafeInteger(code))
    return { outcome: "refused", code: NaN, why: "an answer without a valid result" };
  return { outcome: "refused", code, why: RESULT_MEANS[code] ?? `result ${code}` };
}

/** Options for a device (camera) call/cancel request. */
export interface DeviceCallOpts {
  topologicalCode: string;
  vdsTypes?: string;
  displayName?: string;
  callType?: string;
  /** Route the panel's INVITE to a DIFFERENT account (the split-account trick) for this call
   *  only, without changing the response_uri door-open replies still need. */
  responseUri?: string;
}

/** The entrances in a `configuration_read` / `residentDoors` reply. The inner `response` is a JSON
 *  STRING on real gateways (the app double-decodes it) but an object on some firmware, so both are
 *  accepted. An entry with neither door_name nor gate_name is still listed (it can still ring). */
export function parseDoors(reply: any, placeId: string): Door[] {
  const doors: Door[] = [];
  for (const item of reply?.data?.response ?? []) {
    if (item.type !== "residentDoors") continue;
    const inner =
      typeof item.response === "string"
        ? JSON.parse(item.response)
        : item.response;
    for (const d of inner ?? []) {
      doors.push({
        placeId,
        doorId: d.id,
        name: d.device_name,
        hasDoor: !!d.door_name,
        hasGate: !!d.gate_name,
        topology: d.device_topology || "",
      });
    }
  }
  return doors;
}

export class IpercomGateway {
  // placeId -> the gateway URI of the last lookup; looked up again when a request is not delivered
  // there (toPlace).
  private gateways = new Map<string, string>();

  /** `sip` / `responseUri` are getters because CallMe replaces its SipClient on every reconnect. */
  constructor(
    private sip: () => SipClient,
    private responseUri: () => string,
  ) {}

  /** A request body for a place. `responseUri` is where its reply goes: our own account, unless a
   *  camera call routes it elsewhere (deviceCall). */
  private body(
    place: Place,
    typeReq: string,
    extra?: Record<string, unknown>,
    responseUri = this.responseUri(),
  ): Record<string, unknown> {
    return buildBody({
      typeReq,
      channel: place.channel,
      responseUri,
      tokenPassword: place.incomingPw,
      extra,
    });
  }

  /** Send one request to `destUri`, once. Returns its reply: null when none came in time, or when
   *  none is waited for. Throws NotDeliveredError when the MESSAGE itself was not accepted. */
  private async deliver(
    destUri: string,
    body: Record<string, unknown>,
    waitReply = true,
  ): Promise<any> {
    const { status, reply } = await this.sip().sendCallme(destUri, body, waitReply, REPLY_TIMEOUT_MS);
    if (status < 200 || status >= 300) throw new NotDeliveredError(String(body.type), status);
    return reply;
  }

  /** As deliver(), for a request whose reply is read when it comes: resolves once the request was
   *  delivered, with its reply still to come (null when none comes in time). */
  private async deliverAsked(destUri: string, body: Record<string, unknown>): Promise<{ reply: Promise<any> }> {
    const { status, reply } = await this.sip().sendRequest(destUri, body, REPLY_TIMEOUT_MS);
    if (status < 200 || status >= 300) throw new NotDeliveredError(String(body.type), status);
    return { reply };
  }

  /** Send a request to a place the way the app's message broker does (`ServiceProvider`: an
   *  `AutoRenewableBroker` for a gateway, a `StandardBroker` for an OUTGOING account).
   *  A 2Voice station is its OUTGOING account, which the cloud names and which does not move: one
   *  send. An Ipercom place is reached through its gateway, whose address CAN change behind the one
   *  cached here. So when the request is not delivered there, the gateway is looked up again, and
   *  the same request goes out once more only if the lookup names a different gateway.
   *  Nothing else is ever sent twice: not a request whose reply does not come (it was delivered,
   *  and may well have been carried out), and not one the place refused. */
  private toPlace(place: Place, body: Record<string, unknown>, waitReply = true): Promise<any> {
    return this.route(place, body, (destUri) => this.deliver(destUri, body, waitReply));
  }

  /** The broker's rule (toPlace), whatever `send` does with the reply. */
  private async route<T>(
    place: Place,
    body: Record<string, unknown>,
    send: (destUri: string) => Promise<T>,
  ): Promise<T> {
    if (place.family === "twovoice") return send(place.outgoingUri);
    const gw = await this.resolveGateway(place);
    try {
      return await send(gw);
    } catch (e) {
      if (!(e instanceof NotDeliveredError)) throw e;
      let renewed: string;
      try {
        renewed = await this.resolveGateway(place, true);
      } catch (again) {
        throw new Error(`${e.message}; looking the gateway up again failed too (${(again as Error).message})`);
      }
      if (renewed === gw)
        throw new Error(`${e.message}; the place's gateway is still ${gw}, so the request is not sent again`);
      log.info(
        `${body.type}: not delivered to ${gw}; the gateway of place ${place.id} is now ${renewed}, sending it there`,
      );
      return send(renewed);
    }
  }

  /** A request to a place's OUTGOING account itself: the gateway lookup and the firmware version,
   *  which the app sends through a plain `StandardBroker`. Sent once. */
  private query(destUri: string, typeReq: string, place: Place): Promise<any> {
    return this.deliver(destUri, this.body(place, typeReq));
  }

  /** The place's gateway: `get_gateway_sip_address_req` to its OUTGOING account, cached per place
   *  and re-resolved on demand (`force`) after a delivery failure. */
  async resolveGateway(place: Place, force = false): Promise<string> {
    if (!force && this.gateways.has(place.id)) return this.gateways.get(place.id)!;
    const reply = await this.query(place.outgoingUri, "get_gateway_sip_address_req", place);
    if (!reply?.sip_address)
      throw new Error(`gateway resolution failed: ${JSON.stringify(reply)}`);
    const gw = sipUri(String(reply.sip_address));
    // Its name stays out of the log from here on (logger.ts), as the place's own accounts' do. The
    // answer's own line, which `debug` wrote before this, has it replaced where the field names it.
    keepAccountOutOfLogs(gw.replace(/^sips?:/i, "").split("@")[0], GATEWAY_LABEL);
    this.gateways.set(place.id, gw);
    // `alive` (defaults true when absent) is the panel's own reachability flag; false normally
    // means the place is unreachable. We still try (the flag is occasionally stale and a real open
    // may succeed) but warn loudly so a black/timed-out open has an explanation.
    if (reply.alive === false)
      log.warn(
        `gateway(${place.id}) reports alive=false - the entrance panel may be offline; open may fail`,
      );
    // The gateway's software version (the app's BrokerInfo version, which every lookup replaces):
    // what the place may be asked for by message follows from it (place.ts offersActivations). A
    // number is read as its text, as the app's JSON reader does for a text field.
    const version = reply.uptk_version;
    place.softwareVersion = typeof version === "string" || typeof version === "number" ? String(version) : "";
    log.info(
      `gateway(${place.id}) resolved = ${reply.sip_address} (alive=${reply.alive}, ` +
        `software ${place.softwareVersion || "not reported"})`,
    );
    return gw;
  }

  /** A 2Voice station's firmware version (`get_fw_upgrade_status_req` to its OUTGOING account, as
   *  the app's BrokerInfoQuery does for the 1760 groups); "" when the reply carries none. Kept on
   *  the place as its software version (place.ts offersActivations). */
  async twoVoiceFirmware(place: Place): Promise<string> {
    const reply = await this.query(place.outgoingUri, "get_fw_upgrade_status_req", place);
    const fw = typeof reply?.fw_version === "string" ? reply.fw_version : "";
    place.softwareVersion = fw;
    return fw;
  }

  /** One `configuration_read_req` for one kind of list, never two in one request (the app's
   *  `ActivationsQuery` and its doors' query each ask for theirs alone): sent like every request to
   *  the place (toPlace), and judged as the app judges every reply (`SipCommandExecutor.validate`,
   *  placeAnswer): a `configuration_read_resp` with result 0, or the list is not read. `what` names
   *  the list in the error. */
  private async configurationRead(place: Place, type: "residentDoors" | "activations", what: string): Promise<any> {
    const typeReq = "configuration_read_req";
    const reply = await this.toPlace(place, this.body(place, typeReq, { data: { request: [{ id: randId(), type }] } }));
    const answer = placeAnswer(typeReq, reply);
    if (answer.outcome === "silence") throw new Error(`${what} failed: no reply within ${REPLY_TIMEOUT_MS / 1000} s`);
    if (answer.outcome === "refused") throw new Error(`${what} failed: the place refused it: ${answer.why}`);
    return reply;
  }

  /** The place's entrances (`residentDoors`): from its gateway (Ipercom), or from the station's
   *  OUTGOING account itself (2Voice). */
  async listDoors(place: Place): Promise<Door[]> {
    return parseDoors(await this.configurationRead(place, "residentDoors", "list_doors"), place.id);
  }

  /** The place's activations, asked like its entrances, and not at all of a place that does not
   *  offer them, which the app checks before it asks too (`CompositeActivationService.update`). */
  async listActivations(place: Place): Promise<Activation[]> {
    if (!offersActivations(place))
      throw new Error(`list_activations not sent: the app offers no activations at this place now (${noActivations(place)})`);
    return parseActivations(await this.configurationRead(place, "activations", "list_activations"), place.id);
  }

  /** The place's callable devices (cameras, intercoms) via get_available_devices_req. Cameras have
   *  call_type "calling_station" and carry the vds_types that call_device_req needs to make the panel
   *  actually stream video. */
  async listDevices(place: Place): Promise<AvailableDevice[]> {
    const reply = await this.toPlace(place, this.body(place, "get_available_devices_req"));
    const raw: any[] = reply?.devices ?? [];
    return raw.map((d) => ({
      name: d.name ?? "",
      callType: d.call_type ?? "",
      topologicalCode: d.topological_code ?? "",
      vdsTypes: d.vds_types ?? "",
      sipDestination: d.sip_destination ?? "",
    }));
  }

  /** Ask an entrance panel to call us back for monitoring. The panel then sends an INVITE to the
   *  `responseUri` (the shared camera account) whose SDP offer carries the cloud RTP relay. To get
   *  VIDEO (not just audio) the request must carry the camera's vds_types + topological_code.
   *  Signaling only; the media is answered by `recv`. Resolves once the request was delivered, with
   *  the place's answer to it still to come: the app waits for that answer before it waits for the
   *  call (CallStateCallMeBack). */
  callDevice(opts: DeviceCallOpts, place: Place): Promise<{ answer: Promise<PlaceAnswer> }> {
    return this.deviceCall("call_device_req", opts, place);
  }

  /** End a monitoring call via a gateway `cancel_call_req` whose body is IDENTICAL to the
   *  `call_device_req` that started the call, only the type differs. For a call that never
   *  established a SIP dialog to BYE, as in the app (CallStateLocalTerminatingCall): without a
   *  teardown the door station can hold that camera's channel "busy" until its own session timer,
   *  which makes rapid re-views fail. Resolves once the request was delivered, with the place's
   *  answer still to come: the app goes on when the place has said the request is off. */
  cancelCall(opts: DeviceCallOpts, place: Place): Promise<{ answer: Promise<PlaceAnswer> }> {
    return this.deviceCall("cancel_call_req", opts, place);
  }

  private async deviceCall(
    typeReq: "call_device_req" | "cancel_call_req",
    opts: DeviceCallOpts,
    place: Place,
  ): Promise<{ answer: Promise<PlaceAnswer> }> {
    const target = opts.responseUri ?? this.responseUri();
    const body = this.body(
      place,
      typeReq,
      {
        call_type: opts.callType ?? "calling_station",
        display_name: opts.displayName ?? "HomeAssistant",
        topological_code: opts.topologicalCode,
        uri_to_call: target,
        vds_types: opts.vdsTypes ?? "",
      },
      target,
    );
    log.info(`${typeReq} -> ${await this.resolveGateway(place)}`);
    // Without its token: that is made from the place's password (query.ts), and a debug log is posted.
    log.debug(`${typeReq} body: ${JSON.stringify({ ...body, token: "<hidden>" })}`);
    // The place's answer (`call_device_resp`) goes to `response_uri`, which for a camera call is the
    // camera account `recv` registers, not this connection: recv hands it on and it is matched here
    // by its id like any other reply (SipClient.acceptReply).
    const { reply } = await this.route(place, body, (destUri) => this.deliverAsked(destUri, body));
    const answer = reply.then((r) => placeAnswer(typeReq, r));
    void answer.then((a) => log.debug(`${typeReq} answered: ${a.outcome}${a.outcome === "refused" ? ` (${a.why})` : ""}`));
    return { answer };
  }

  /** Open a door/gate: one `open_door_req`, sent like every request to the place (toPlace). As in
   *  the app it is never repeated on a doubt: a reply that does not come, or a refusal, fails the
   *  press, and whoever pressed presses again. Repeating it here could open the door a second time,
   *  or open it late, when nobody is standing there any more. */
  async open(doorId: number, doorType: "door" | "gate", place: Place): Promise<any> {
    const reply = await this.toPlace(
      place,
      this.body(place, "open_door_req", { door_id: doorId, door_type: doorType }),
    );
    if (reply == null)
      throw new Error(
        `open failed: no reply within ${REPLY_TIMEOUT_MS / 1000} s (the request was delivered, so it is not sent again)`,
      );
    if (reply.result !== 0) throw new Error(`open failed: ${JSON.stringify(reply)}`);
    log.info(`opened ${doorType} door_id=${doorId} on place ${place.id}: result=${reply.result}`);
    return reply;
  }

  /** Trigger an activation: one `activate_activation_by_id_req` naming it, sent like a door open and,
   *  like it, never again on a doubt: what it switches (a light, a lock) must not switch twice, or
   *  late. The reply is read as the app reads every command's (placeAnswer). Nothing is sent to a
   *  place that no longer offers activations, which the app checks at every press too
   *  (`CompositeActivationService.trigger`): the buttons are published at the start, and since then
   *  the cloud may have said that the place only receives calls, or its gateway's lookup no longer
   *  the software that has them. */
  async activate(activationId: number, place: Place): Promise<void> {
    if (!offersActivations(place))
      throw new Error(`activation not sent: the app offers no activations at this place now (${noActivations(place)})`);
    const typeReq = "activate_activation_by_id_req";
    const reply = await this.toPlace(place, this.body(place, typeReq, { activation_id: activationId }));
    const answer = placeAnswer(typeReq, reply);
    if (answer.outcome === "silence")
      throw new Error(
        `activation failed: no reply within ${REPLY_TIMEOUT_MS / 1000} s (the request was delivered, so it is not sent again)`,
      );
    if (answer.outcome === "refused") throw new Error(`activation failed: the place refused it: ${answer.why}`);
    log.info(`activated ${activationId} on place ${place.id}`);
  }
}
