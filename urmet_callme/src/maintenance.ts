// The maintenance tick of a running add-on: every 25 s one pass over the session (a keepalive, the
// registration refreshed when it is due, a dead connection rebuilt: CallMe.maintain, and the same
// for the doorbell listeners). A pass that fails is logged and the next one tries again, which is
// how a connection lost to an outage comes back by itself.
//
// One failure ends the passes: the cloud refusing the login when the session is rebuilt
// (LoginRefusedError: the password was changed since the start, the account is gone). Tried again,
// the same login would go out every 25 s for as long as the add-on runs. So the tick stops there
// and tells its owner, once, which does with it what the start does with a refusal (index.ts).
import { LoginRefusedError } from "./cloud.js";
import { logger } from "./logger.js";
import { reasonOf } from "./util.js";

const log = logger("main"); // the tick is main()'s: its lines read the same from here

export const MAINTENANCE_EVERY_MS = 25000;

/** Run `pass` every MAINTENANCE_EVERY_MS, never two at once: setInterval does not wait for its
 *  callback, and a slow reconnect (cloud latency, a SIP stall during an outage: exactly when it
 *  matters) would otherwise let the next tick start a second one, racing two SIP clients onto the
 *  session. A tick that finds the previous pass still running is skipped.
 *
 *  Returns what ends the passes, for a shutdown. A login the cloud refuses ends them too, and
 *  `refused` is told; not when the passes had been ended while that pass was still running. */
export function keepMaintained(
  pass: () => Promise<void>,
  refused: (e: LoginRefusedError) => void,
): () => void {
  let busy = false;
  let ended = false;
  const end = () => {
    ended = true;
    clearInterval(timer);
  };
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await pass();
    } catch (e) {
      if (!(e instanceof LoginRefusedError)) log.error(`maintenance: ${reasonOf(e)}`);
      else if (!ended) {
        end();
        refused(e);
      }
    } finally {
      busy = false;
    }
  }, MAINTENANCE_EVERY_MS);
  return end;
}
