import { test } from "node:test";
import assert from "node:assert/strict";
import { micVerdict } from "./micSwitch.js";

test("micVerdict: without open-at-start, as in the Android app, the microphone opens the call's audio only when switched on", () => {
  const live = { viewed: true, ringView: false, live: true };
  assert.deepEqual(micVerdict({ switchOn: true, openAtStart: false, ...live }), { do: "talk" });
  assert.deepEqual(micVerdict({ switchOn: false, openAtStart: false, ...live }), { refuse: "its microphone switch is off" });
  assert.deepEqual(micVerdict({ switchOn: true, openAtStart: false, viewed: true, ringView: true, live: false }), { do: "answer" });
  assert.match(
    (micVerdict({ switchOn: true, openAtStart: false, viewed: true, ringView: false, live: false }) as { refuse: string }).refuse,
    /not up yet/,
    "talk.sh asks again until the call is up",
  );
  assert.match(
    (micVerdict({ switchOn: true, openAtStart: false, viewed: false, ringView: false, live: true }) as { refuse: string }).refuse,
    /not the one being viewed/,
  );
});

test("micVerdict: with open-at-start a switched-off microphone is let in on the open audio, held back", () => {
  const live = { viewed: true, ringView: false, live: true };
  assert.deepEqual(micVerdict({ switchOn: false, openAtStart: true, ...live }), { do: "open_muted" });
  assert.deepEqual(micVerdict({ switchOn: true, openAtStart: true, ...live }), { do: "talk" }, "on is on, as before");
  // Opening a ringing doorbell's audio would answer it: never without the switch.
  assert.match(
    (micVerdict({ switchOn: false, openAtStart: true, viewed: true, ringView: true, live: false }) as { refuse: string }).refuse,
    /answered only by switching it on/,
  );
  assert.deepEqual(micVerdict({ switchOn: true, openAtStart: true, viewed: true, ringView: true, live: false }), { do: "answer" });
  // Not before the call is up, and never for a camera that is not the one on view.
  assert.ok("refuse" in micVerdict({ switchOn: false, openAtStart: true, viewed: true, ringView: false, live: false }));
  assert.ok("refuse" in micVerdict({ switchOn: false, openAtStart: true, viewed: false, ringView: false, live: true }));
});
