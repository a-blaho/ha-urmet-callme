// Doorbell listeners: one SipClient per place registered on its INCOMING/channel account, where the
// entrance panel's INVITE (the ring) arrives when the indoor monitor is set to "remote". We ring (180)
// but never answer (no media) and never decline, so the phone is undisturbed; the ring is surfaced
// as an MQTT `event`. The synthesized phase-B place rings on the instance account itself and is
// handled by StationDiscovery, not here.
import { logger } from "./logger.js";
import { Place } from "./place.js";
import { callerName, SipClient, subjectCaller, type CallEnd } from "./sipClient.js";

const log = logger("doorbell");

export interface DoorbellRing {
  placeId: string;
  from: string; // raw From header of the panel's INVITE
  caller: string; // human-readable caller (name/uri)
  // The calling device from the INVITE's Subject header (see subjectCaller): on a 2Voice station
  // `callerId` is the kind of panel that rang (main or secondary), not which one. Absent when the
  // header is.
  callerId?: string;
  callerType?: string;
  // The ring's SIP call: its end (DoorbellRingEnd) names the same one.
  callId?: string;
}

/** A ring is over: its call was canceled (the panel gave up, or the call was answered, on another
 *  device or by the add-on) or ended, or the connection it came on closed. */
export interface DoorbellRingEnd {
  placeId: string;
  callId: string;
  how: CallEnd;
}

/** What a listener needs of its SIP client (sipClient.ts SipClient). */
export type DoorbellSip = Pick<
  SipClient,
  "onInvite" | "onCallEnd" | "connect" | "register" | "close" | "alive" | "keepalive" | "dueForReregister"
>;

export class DoorbellListeners {
  // user/pw: the credentials the client was built with, to notice a change on a live connection.
  private clients: { sip: DoorbellSip; place: Place; user: string; pw: string }[] = [];
  private onRing: (r: DoorbellRing) => void = () => {};
  private onRingEnd: (e: DoorbellRingEnd) => void = () => {};

  /** `newClient`: a SIP client for an account, not yet connected. The session hands in the one it
   *  makes its own with; a test, a stand-in. */
  constructor(
    private realm: string,
    private newClient: (realm: string, username: string, password: string) => DoorbellSip = (realm, username, password) =>
      new SipClient(realm, 5061, username, password, realm, "tls"),
  ) {}

  /** A client for the place's channel account as it is NOW (Place.update refreshes the credentials on
   *  a reconnect, so a client is never reused across a reconnect). */
  private makeClient(place: Place): DoorbellSip {
    const sip = this.newClient(this.realm, place.incomingUser, place.incomingPw);
    sip.onInvite = ({ headers, callId }) => {
      const from = headers["from"] || "";
      const caller = callerName(from);
      const subj = subjectCaller(headers);
      log.info(
        `DOORBELL RING on place ${place.id}: ${caller}${subj.id ? ` [${subj.type ?? "?"} ${subj.id}]` : ""} (call ${callId})`,
      );
      try {
        this.onRing({ placeId: place.id, from, caller, callerId: subj.id, callerType: subj.type, callId });
      } catch (e) {
        log.error(`doorbell handler error: ${(e as Error).message}`);
      }
    };
    sip.onCallEnd = ({ callId, how }) => {
      try {
        this.onRingEnd({ placeId: place.id, callId, how });
      } catch (e) {
        log.error(`doorbell handler error: ${(e as Error).message}`);
      }
    };
    return sip;
  }

  /** Register the channel account of each given place on its own connection and fire `onRing` when
   *  the entrance panel calls it, and `onRingEnd` when that call is over. A listener whose first
   *  connect/REGISTER fails is recorded anyway and retried by maintain() instead of being lost until
   *  the next add-on restart. */
  async start(
    places: Place[],
    onRing: (r: DoorbellRing) => void,
    onRingEnd: (e: DoorbellRingEnd) => void = () => {},
  ): Promise<void> {
    this.onRing = onRing;
    this.onRingEnd = onRingEnd;
    for (const place of places) {
      if (!place.incomingUser || !place.incomingPw) {
        log.warn(`place ${place.id} has no channel account; doorbell unavailable`);
        continue;
      }
      const sip = this.makeClient(place);
      this.clients.push({ sip, place, user: place.incomingUser, pw: place.incomingPw });
      try {
        await sip.connect();
        const st = await sip.register();
        if (st !== 200) {
          log.warn(
            `doorbell listener register failed for ${place.incomingUser} (${st}); retrying on the next maintenance tick`,
          );
          sip.close();
          continue;
        }
        log.info(`doorbell listener registered as ${place.incomingUser} (place ${place.id})`);
      } catch (e) {
        log.warn(
          `doorbell listener setup failed for place ${place.id}: ${(e as Error).message}; retrying on the next maintenance tick`,
        );
      }
    }
  }

  /** Keepalive / re-register every listener; call from the maintenance loop. Each refreshes on its
   *  OWN granted expiry (dueForReregister), so a capped lifetime can't lapse it; a dead connection is
   *  reconnected and re-registered. */
  async maintain(): Promise<void> {
    for (const c of this.clients) {
      const { place } = c;
      try {
        const changed = c.user !== place.incomingUser || c.pw !== place.incomingPw;
        if (!c.sip.alive() || changed) {
          // Rebuilt, not reconnected: the place's credentials may have changed since (a reconnect
          // re-reads get_my_devices), and the old client would re-register the stale password forever,
          // whether its connection dropped or stayed up.
          if (changed) log.info(`doorbell listener for place ${place.id}: channel credentials changed; rebuilding it`);
          c.sip.close();
          c.sip = this.makeClient(place);
          c.user = place.incomingUser;
          c.pw = place.incomingPw;
          const sip = c.sip;
          await sip.connect();
          const st = await sip.register();
          if (st === 200)
            log.info(`doorbell listener re-registered as ${place.incomingUser} (place ${place.id})`);
          else {
            log.warn(`doorbell listener register failed for ${place.incomingUser} (${st}); rebuilt next tick`);
            sip.close();
          }
        } else {
          c.sip.keepalive();
          if (c.sip.dueForReregister()) {
            const st = await c.sip.register();
            if (st !== 200) {
              // A refused refresh on a live connection: drop it so the next tick rebuilds the client
              // from the place's current credentials instead of retrying these forever.
              log.warn(`doorbell listener refresh failed for ${place.incomingUser} (${st}); rebuilt next tick`);
              c.sip.close();
            }
          }
        }
      } catch (e) {
        log.debug(`doorbell listener ${place.id}: ${(e as Error).message}; retry next tick`);
      }
    }
  }

  close(): void {
    for (const c of this.clients) c.sip.close();
  }
}
