// A place = one channel of one intercom device the cloud lists for the account (an apartment on a
// building's entrance system), with the SIP accounts the protocol needs and the family that decides
// how its door opens.
import { NO_ACCOUNT, PlaceData } from "./cloud.js";

/** Device family, derived from the raw get_my_devices `uid_type` MODEL code. IPERCOM opens doors
 *  with a cloud open_door_req (pure-Node); 2Voice opens with an in-call DTMF tone (the liblinphone
 *  `station` helper). The official app's model list is as strict as this one: an unknown model is
 *  dropped there too. */
export type Family = "ipercom" | "twovoice" | "unknown";
export function familyOf(uidType: string): Family {
  const u = (uidType || "").toLowerCase().replace(/\s+/g, "");
  if (u === "1060") return "ipercom";
  if (u === "1083/83" || u.startsWith("1760/")) return "twovoice";
  // The 2Voice CallMe call-forwarding devices (1083/58A, 1722/58A, 9854/58). Matched on the model
  // prefix because the trailing letter varies between catalogue/firmware revisions.
  if (/^(1083\/58|1722\/58|9854\/58)/.test(u)) return "twovoice";
  return "unknown";
}

/** The official app's firmware compare (`Utils.compareVersions`): split on every non-digit and
 *  compare the numbers left to right, a missing part counting as 0 ("1.5.0-13" vs "1.5.0_13" are
 *  equal). An empty part (a leading or doubled separator) counts as 0 too, where the app would throw. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[^0-9]/);
  const pb = b.split(/[^0-9]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = parseInt(pa[i] ?? "", 10) || 0;
    const y = parseInt(pb[i] ?? "", 10) || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** The app's 2Voice place group for a 1760 `uid_type` (`IPlace.Model.getGroup`): the two 1760
 *  families have different firmware lines, so the door-request threshold differs. Other 2Voice
 *  models (1083/83, the phase-B call-forwarding devices) have no door requests in the app. */
export function twoVoiceGroupOf(uidType: string): "1760_16" | "1760_31" | undefined {
  const u = (uidType || "").toUpperCase().replace(/\s+/g, "").replace(/_/g, "/");
  if (["1760/15", "1760/16", "1760/15U", "1760/16U", "1760/941", "1760/18", "1760/19"].includes(u))
    return "1760_16";
  if (["1760/31", "1760/33", "1760/31U", "1760/33U", "1760/32"].includes(u)) return "1760_31";
  return undefined;
}

/** Whether the app lists a 1760 station's entrances (`residentDoors`) and opens them with
 *  `open_door_req`, without a call: `SUPPORTS_DOORS_REQUESTS` from
 *  `IPlace.Group.getAdditionalCapabilities`, firmware >= 1.5.0-13 (1760/16 group) or >= 5.0.0-4
 *  (1760/31 group), the version read with `get_fw_upgrade_status_req`. */
export function twoVoiceDoorRequests(uidType: string, fwVersion: string): boolean {
  const group = twoVoiceGroupOf(uidType);
  if (!group || !fwVersion) return false;
  return compareVersions(fwVersion, group === "1760_16" ? "1.5.0-13" : "5.0.0-4") >= 0;
}

/** The station's MAC in `mac`-header form (colons), when its account IS a MAC. Those are the "phase B"
 *  devices (the 1083/58A family): the cloud does not list them, the app builds their account from the
 *  MAC it learns at introduction, and it dials them with a `mac` header instead of `auto_insertion:
 *  true` - they answer 486 Busy to the latter. A cloud-listed station has a generated account name, no
 *  MAC shape, and keeps the auto_insertion header. Returns "" for a non-MAC account. */
export function macHeaderOf(user: string): string {
  return /^([0-9a-f]{2}_){5}[0-9a-f]{2}$/i.test(user)
    ? user.replace(/_/g, ":")
    : "";
}

export class Place {
  // The account fields are (re)assigned by update(), hence the definite-assignment marks.
  channel!: number;
  incomingUser!: string; // INCOMING/channel account username (doorbell calls arrive here)
  incomingPw!: string; // token password / INCOMING credentials ("" when absent)
  outgoingUser!: string; // gateway-query target (OUTGOING)
  outgoingPw!: string; // OUTGOING account password ("" when absent; needed for the 2Voice path)
  id: string;
  name!: string;
  uidType!: string; // raw device model code from get_my_devices ("1060" = IPERCOM, "1760/16" = 2Voice)
  // Set when the family can't be read from uid_type - i.e. on the place synthesized from the
  // instance account, where the cloud described no device at all (see StationDiscovery).
  familyOverride?: Family;
  // True for that synthesized place. Its station (OUTGOING) account is the device's MAC-shaped SIP
  // name, recovered from the registrar's binding census (or restored from disk).
  synthesized = false;
  // Hybrid local door-open (opt-in, set from config - never from cloud data): when present,
  // open_door_req goes straight to this LAN address instead of through the cloud. See ipercom.ts.
  localIp?: string;
  localPort?: number;
  constructor(
    d: PlaceData,
    public realm: string,
  ) {
    this.id = `${d.device_uid || d.Mac_Address}-${d.channel_number}`;
    this.update(d);
  }

  /** Refresh the account data from a (re)fetched get_my_devices entry. The services that drive the
   *  helpers (twoVoiceStation, announce) hold Place objects by reference, so a reconnect must update
   *  the existing object rather than replace it, or rotated channel credentials never reach them
   *  until a restart (see CallMe.connect). The id is derived from the same entry and never changes,
   *  so it is set once in the constructor. */
  update(d: PlaceData): void {
    this.channel = parseInt(d.channel_number, 10);
    this.incomingUser = d.channel_id || "";
    // "*" is the cloud's "no account here" placeholder - treat it as absent, not a password.
    this.incomingPw =
      d.credentials && d.credentials !== NO_ACCOUNT ? d.credentials : "";
    this.outgoingUser = d.out_credentials_username || "";
    this.outgoingPw =
      d.out_credentials_password && d.out_credentials_password !== NO_ACCOUNT
        ? d.out_credentials_password
        : "";
    // Display name precedence: relation_name -> device_name -> "APT-<channel>".
    this.name = d.relation_name || d.device_name || `APT-${d.channel_number}`;
    this.uidType = d.uid_type || "";
  }
  get outgoingUri() {
    return `sip:${this.outgoingUser}@${this.realm}`;
  }
  /** Device family (ipercom / twovoice / unknown), from uid_type. Selects the door-open path. */
  get family(): Family {
    return this.familyOverride ?? familyOf(this.uidType);
  }
}
