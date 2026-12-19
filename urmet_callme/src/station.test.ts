import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stationStore } from "./station.js";

// The learned stations on a file of the test's own.

function file(t: TestContext, content?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "urmet-stations-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "stations.json");
  if (content !== undefined) writeFileSync(path, content);
  return path;
}

test("a learned station is there after a restart, each place its own", (t) => {
  const path = file(t);
  const first = stationStore(path);
  assert.equal(first.load("instance-1"), undefined, "nothing learned yet, and no file yet");
  first.save("instance-1", "00_1E_E0_03_38_F8");
  first.save("other-1", "00_1E_E0_AA_BB_CC");
  assert.equal(first.load("instance-1"), "00_1E_E0_03_38_F8");
  // The next start: another store on the same file.
  const next = stationStore(path);
  assert.equal(next.load("instance-1"), "00_1E_E0_03_38_F8");
  assert.equal(next.load("other-1"), "00_1E_E0_AA_BB_CC");
  assert.equal(next.load("unknown-1"), undefined);
  // A station that changed (the device was replaced) replaces the old one.
  next.save("instance-1", "00_1E_E0_11_22_33");
  assert.equal(stationStore(path).load("instance-1"), "00_1E_E0_11_22_33");
  assert.equal(stationStore(path).load("other-1"), "00_1E_E0_AA_BB_CC");
});

test("a file that is not a list of stations is an empty store, and is put right by the next save", (t) => {
  for (const content of ["", "not json", "[]", '["00_1E_E0_03_38_F8"]', "null", "7", '"text"']) {
    const path = file(t, content);
    const store = stationStore(path);
    assert.equal(store.load("instance-1"), undefined, content);
    store.save("instance-1", "00_1E_E0_03_38_F8");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { "instance-1": "00_1E_E0_03_38_F8" }, content);
  }
});

test("what a file holds beside stations is left out: a station is text", (t) => {
  const path = file(t, JSON.stringify({ "a-1": "00_1E_E0_03_38_F8", "b-1": 7, "c-1": null, "d-1": { x: 1 }, "e-1": "" }));
  const store = stationStore(path);
  assert.equal(store.load("a-1"), "00_1E_E0_03_38_F8");
  for (const id of ["b-1", "c-1", "d-1", "e-1"]) assert.equal(store.load(id), undefined, id);
});

test("a station that cannot be written is still known for this run", (t) => {
  const path = join(file(t), "no-such-directory", "stations.json");
  const store = stationStore(path);
  store.save("instance-1", "00_1E_E0_03_38_F8"); // (logs that the next start learns it again)
  assert.equal(store.load("instance-1"), "00_1E_E0_03_38_F8");
  assert.equal(stationStore(path).load("instance-1"), undefined);
});
