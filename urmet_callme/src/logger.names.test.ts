import { test } from "node:test";
import assert from "node:assert/strict";
import { fitForLog, keepAccountOutOfLogs } from "./logger.js";

// The bounds of the log's filter of SIP account names, in a file of their own: they fill the
// filter's pattern, which the tests of logger.test.ts need empty.

test("a name the pattern cannot hold is kept out of a line all the same, and nothing throws", () => {
  // As V8 refused it: one name of 50000 characters beside two of the add-on's. Any MESSAGE can name
  // a station (an introduction's mac) or a gateway (a sip_address) as long as the message.
  keepAccountOutOfLogs("cfwunique_someone_example_com_1799999999", "<instance account>");
  keepAccountOutOfLogs("00_1E_E0_03_38_F8", "<OUT account>");
  const long = "a".repeat(50000);
  assert.doesNotThrow(() => keepAccountOutOfLogs(long, "<OUT account>"));
  assert.equal(fitForLog(`introduction_resp: mac=${long} name=Villa`), "introduction_resp: mac=<OUT account 2> name=Villa");
  // What the pattern holds is as it was: any case, a MAC in each way it is written.
  assert.equal(
    fitForLog("To: <sip:CFWUNIQUE_someone_example_com_1799999999@sip.urmet.com>; mac: 00:1e:e0:03:38:f8"),
    "To: <sip:<instance account>@sip.urmet.com>; mac: <OUT account>",
  );
  // A gateway's name as long as a body, in the field that names it, and kept as ipercom.ts keeps it
  // once it has read the answer: no throw either.
  const gateway = `gw${"7".repeat(200000)}`;
  assert.equal(fitForLog(`{"sip_address":"sip:${gateway}@10.0.0.9"}`), '{"sip_address":"sip:<gateway account>@10.0.0.9"}');
  assert.doesNotThrow(() => keepAccountOutOfLogs(gateway, "<gateway account>"));
  assert.equal(fitForLog(`calling ${gateway}`), "calling <gateway account>");
});


test("past the names the pattern holds, the latest are replaced as they are written, and nothing throws", () => {
  // A pattern of 3000 names took 44 ms a line (1000: 4 ms, measured in Node 22), and some 32000
  // were refused by V8: the pattern holds 256 names, and of those beyond it the latest 8 are kept.
  const name = (i: number) => `stn${String(i).padStart(6, "0")}`;
  for (let i = 0; i < 300; i++) assert.doesNotThrow(() => keepAccountOutOfLogs(name(i), "<station account>"));
  // In the pattern (two names were kept by the test before): every case, at a boundary only.
  assert.equal(fitForLog(`from ${name(0)}, from ${name(253).toUpperCase()}`), "from <station account>, from <station account 254>");
  assert.equal(fitForLog(`x${name(0)}`), `x${name(0)}`);
  // The latest eight past it, as written; the ones between are no longer kept (the bound).
  assert.equal(fitForLog(`${name(299)} ${name(292)}`), "<station account 300> <station account 293>");
  assert.equal(fitForLog(name(291)), name(291));
  // A name seen again keeps its label.
  keepAccountOutOfLogs(name(299), "<station account>");
  assert.equal(fitForLog(name(299)), "<station account 300>");
});

test("names in sip_address fields take no room from the add-on's own: past any number of them, an account kept later stays out", () => {
  // Any MESSAGE can have the field, as many as are sent, and at debug each one is written. Kept,
  // their names filled the pattern, and an account the add-on learned after them (a station that
  // introduced itself) was soon pushed out of the few replaced as written, and into the log. The
  // pattern is full by now (the test before), so this account is one of those few.
  keepAccountOutOfLogs("00_1E_E0_AA_BB_CC", "<late OUT account>");
  for (let i = 0; i < 300; i++) fitForLog(`{"sip_address":"junk${String(i).padStart(4, "0")}@198.51.100.7"}`);
  assert.equal(fitForLog("MESSAGE sip:00_1E_E0_AA_BB_CC@sip.urmet.com"), "MESSAGE sip:<late OUT account>@sip.urmet.com");
});
