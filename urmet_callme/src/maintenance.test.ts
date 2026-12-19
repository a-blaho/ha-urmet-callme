import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { LoginRefusedError } from "./cloud.js";
import { MAINTENANCE_EVERY_MS, keepMaintained } from "./maintenance.js";

/** The tick on mock timers. `pass(n)` is the n-th pass; `step()` lets one period go by and everything
 *  that became due settle. */
function ticking(t: TestContext, pass: (n: number) => Promise<void>) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let passes = 0;
  const refusals: LoginRefusedError[] = [];
  const end = keepMaintained(
    () => pass(++passes),
    (e) => refusals.push(e),
  );
  const settle = () => new Promise<void>((r) => setImmediate(r));
  const step = async (periods = 1) => {
    for (let i = 0; i < periods; i++) {
      t.mock.timers.tick(MAINTENANCE_EVERY_MS);
      await settle();
    }
  };
  return { end, step, settle, refusals, passes: () => passes };
}

test("a pass every 25 s, the first one a period after the start", async (t) => {
  const { step, passes, end } = ticking(t, async () => {});
  assert.equal(MAINTENANCE_EVERY_MS, 25000);
  assert.equal(passes(), 0);
  await step();
  assert.equal(passes(), 1);
  await step(3);
  assert.equal(passes(), 4);
  end();
});

test("never two passes at once: a tick that finds one still running is skipped", async (t) => {
  let finish!: () => void;
  const { step, settle, passes, end } = ticking(t, (n) =>
    n === 1 ? new Promise<void>((r) => (finish = r)) : Promise.resolve(),
  );
  await step(4); // the first pass is still out: a slow reconnect
  assert.equal(passes(), 1);
  finish();
  await settle();
  await step();
  assert.equal(passes(), 2);
  end();
});

test("a pass that fails is tried again at the next tick: nobody is told, the passes go on", async (t) => {
  const { step, passes, refusals, end } = ticking(t, async (n) => {
    if (n <= 3) throw new Error("cannot reach the Urmet cloud (ETIMEDOUT)");
  });
  await step(5);
  assert.equal(passes(), 5);
  assert.deepEqual(refusals, []);
  end();
});

test("a login the cloud refuses ends the passes, and its owner is told once", async (t) => {
  const refused = new LoginRefusedError("invalid_credentials");
  const { step, passes, refusals } = ticking(t, async (n) => {
    if (n === 2) throw refused;
  });
  await step(2);
  assert.deepEqual(refusals, [refused]);
  await step(10); // four more minutes: the same login is not sent again
  assert.equal(passes(), 2);
  assert.equal(refusals.length, 1);
});

test("ended, for a shutdown: no further pass, and a refusal of the pass still running is no longer reported", async (t) => {
  let refuse!: (e: Error) => void;
  const { step, settle, passes, refusals, end } = ticking(
    t,
    () => new Promise<void>((_, reject) => (refuse = reject)),
  );
  await step();
  assert.equal(passes(), 1);
  end();
  refuse(new LoginRefusedError("account_pending_deletion"));
  await settle();
  await step(3);
  assert.equal(passes(), 1);
  assert.deepEqual(refusals, []);
});
