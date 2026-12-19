import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fitForLog, GATEWAY_LABEL, keepAccountOutOfLogs, keepLoginOutOfLogs, logger, setLevel } from "./logger.js";

const ADDRESS = "Jana.Novakova+dom@example.org";
// The same address as the cloud client writes it into the name of an account (cloud.ts).
const IN_A_NAME = "Jana_Novakova_dom_example_org";

/** What the add-on writes to its log during the test, a line per entry. */
function logLines(t: TestContext): string[] {
  const lines: string[] = [];
  for (const out of ["log", "warn", "error"] as const)
    t.mock.method(console, out, (line: string) => void lines.push(line));
  return lines;
}

test("the login address is kept out of a text in every form it travels in", () => {
  keepLoginOutOfLogs(ADDRESS);
  const cases: Array<[text: string, fit: string]> = [
    [`cloud login as ${ADDRESS}`, "cloud login as <login>"],
    [`as ${ADDRESS.toUpperCase()}, as ${ADDRESS.toLowerCase()}`, "as <login>, as <login>"],
    [
      `created unique SIP account cfwunique_${IN_A_NAME}_260607101500123`,
      "created unique SIP account cfwunique_<login>_260607101500123",
    ],
    [
      `Contact: <sip:cfwunique_${IN_A_NAME}_2606@192.168.1.10:40000;transport=tls>`,
      "Contact: <sip:cfwunique_<login>_2606@192.168.1.10:40000;transport=tls>",
    ],
    [
      `{"response_uri":"sip:cfwunique_${IN_A_NAME.toLowerCase()}_2606@sip.urmet.com"}`,
      `{"response_uri":"sip:cfwunique_<login>_2606@sip.urmet.com"}`,
    ],
    ["httpd_username=Jana.Novakova%2Bdom%40example.org&httpd_password=", "httpd_username=<login>&httpd_password="],
    [
      `From: <sip:gw@sip.urmet.com>\r\nTo: <sip:cfwunique_${IN_A_NAME}_1@sip.urmet.com>\r\n`,
      "From: <sip:gw@sip.urmet.com>\r\nTo: <sip:cfwunique_<login>_1@sip.urmet.com>\r\n",
    ],
  ];
  for (const [text, fit] of cases) assert.equal(fitForLog(text), fit);
});

test("what is not the address stays as it is", () => {
  keepLoginOutOfLogs(ADDRESS);
  for (const text of [
    "TLS connected 192.168.1.10:40000 -> sip.urmet.com:5061",
    "example.org answers, and Jana Novakova is a name, not the address",
    "SIP account = 0123abcd realm sip.urmet.com",
    "100% of the %s and the %d stay too",
  ])
    assert.equal(fitForLog(text), text);
});

test("a login that is not an address, or none at all, hides nothing", () => {
  keepLoginOutOfLogs("urmet");
  assert.equal(fitForLog("registered at sip.urmet.com"), "registered at sip.urmet.com");
  keepLoginOutOfLogs("");
  assert.equal(fitForLog(`anything, ${ADDRESS} too`), `anything, ${ADDRESS} too`);
});

test("an address on the internet is kept out of a line; one on the user's own network stays", () => {
  const cases: Array<[text: string, fit: string]> = [
    [
      "Via: SIP/2.0/TLS 192.168.1.10:33484;branch=z9hG4bK1;rport=40001;received=203.0.113.7",
      "Via: SIP/2.0/TLS 192.168.1.10:33484;branch=z9hG4bK1;rport=40001;received=<public address>",
    ],
    ["MESSAGE sip:cfw1@203.0.113.7:40001;transport=tls SIP/2.0", "MESSAGE sip:cfw1@<public address>:40001;transport=tls SIP/2.0"],
    ["connected to 198.51.100.20.", "connected to <public address>."],
    ["172.15.0.1 and 172.32.0.1 are no private network's", "<public address> and <public address> are no private network's"],
    ["Contact: <sip:cfw1@[2001:db8:85a3::8a2e:370:7334]:5061>", "Contact: <sip:cfw1@[<public address>]:5061>"],
    ["received=2a02:8308:a002:1f00::1;rport=5061", "received=<public address>;rport=5061"],
    // An IPv6 address with its port right after it, unbracketed, as liblinphone writes a stream's
    // address and as the SIP client wrote its own before it bracketed them: the colon of the port
    // kept the address from being matched at all. The port stays; it locates nothing.
    ["rtp to 2a02:8308:a002:1f00:21b:21ff:fe3a:5b41:7078", "rtp to <public address>:7078"],
    [
      "TLS connected 2a02:8308:a002:1f00:8d3c:51a2:9b0e:4c11:40000 -> sip.urmet.com:5061",
      "TLS connected <public address>:40000 -> sip.urmet.com:5061",
    ],
    ["Contact: <sip:cfw1@2a02:8308:a002:1f00::4c11:40000;transport=tls>", "Contact: <sip:cfw1@<public address>:40000;transport=tls>"],
    ["TLS connected [2a02:8308:a002:1f00::4c11]:40000", "TLS connected [<public address>]:40000"],
    // An IPv4 address written as an IPv6 one, dotted and in hexadecimal (Python's ipaddress writes
    // the latter), in every way its zeros can be written, also in capitals and with a port.
    ["received=::ffff:203.0.113.7;rport", "received=::ffff:<public address>;rport"],
    ["received=::ffff:cb00:7107;rport", "received=<public address>;rport"],
    ["from [::FFFF:CB00:7107]:5061", "from [<public address>]:5061"],
    ["from 0:0:0:0:0:ffff:cb00:7107 and ::0:ffff:c633:6414", "from <public address> and <public address>"],
    ["rtp to ::ffff:cb00:7107:7078", "rtp to <public address>:7078"],
  ];
  for (const [text, fit] of cases) assert.equal(fitForLog(text), fit);
  for (const text of [
    "10.0.0.5, 172.16.0.1, 172.31.255.255, 192.168.1.10, 127.0.0.1, 169.254.1.1, 100.64.0.1",
    "from the Supervisor 172.30.32.2, listening on 0.0.0.0:8098, mDNS at 224.0.0.251",
    "fe80::1%eth0 and ::1",
    // ...and the same rules for one written as an IPv6 address: 192.168.1.10, 127.0.0.1, 10.0.0.5
    "::ffff:c0a8:010a, [::ffff:7f00:1]:5060, 0:0:0:0:0:ffff:a00:5",
    // ...where the two groups after ffff are no whole address
    "0:ffff:cb00:7107, 1::ffff:cb00:7107, ::ffff:cb00:7107:1:2",
    "liblinphone 5.2.0, the OID 1.3.6.1.4.1.311, 999.1.1.1",
    "2026-12-11T19:13:00.106Z, at 20:13:00, hardware aa:bb:cc:dd:ee:ff",
  ])
    assert.equal(fitForLog(text), text);
});

test("a phone's push token is kept out of a line, in each form a registration carries it", () => {
  const cases: Array<[text: string, fit: string]> = [
    [
      "<sip:cfw1@192.168.1.23:50288;pn-prid=0123abcd:voip&4567ef89:remote;pn-provider=apns;pn-param=ABCDE12345.org.example.app.voip&remote;transport=tls>",
      "<sip:cfw1@192.168.1.23:50288;pn-prid=<push token>;pn-provider=apns;pn-param=ABCDE12345.org.example.app.voip&remote;transport=tls>",
    ],
    ["pn-provider=fcm;pn-prid=fXy-12_ab:APA91bHk", "pn-provider=fcm;pn-prid=<push token>"],
    ["pn-type=firebase;app-id=123;pn-tok=APA91bHk-9_x;pn-silent=1", "pn-type=firebase;app-id=123;pn-tok=<push token>;pn-silent=1"],
  ];
  for (const [text, fit] of cases) assert.equal(fitForLog(text), fit);
});

test("a registrar's reply keeps which binding is whose and loses what locates anyone", () => {
  const reply = [
    "SIP/2.0 200 Registration successful",
    "Via: SIP/2.0/TLS 192.168.1.10:33484;branch=z9hG4bK.abc;rport=40001;received=203.0.113.7",
    'Contact: <sip:cfw1@203.0.113.7:40001;transport=tls>;+sip.instance="<urn:uuid:6fa459ea-ee8a-3ca4-894e-db77e160355e>";reg-id=1;expires=3600',
    "Contact: <sip:cfw1@198.51.100.20:50288;pn-prid=0123abcd:remote;pn-provider=apns;transport=tls>;expires=3500",
    "Expires: 3600",
  ].join("\r\n");
  const fit = fitForLog(reply);
  assert.doesNotMatch(fit, /203\.0\.113\.7|198\.51\.100\.20|0123abcd/);
  assert.ok(fit.includes("TLS 192.168.1.10:33484;"), "the add-on's own address on the LAN");
  assert.ok(fit.includes("6fa459ea-ee8a-3ca4-894e-db77e160355e>\";reg-id=1;expires=3600"), "its binding, as granted");
  assert.ok(fit.includes("pn-provider=apns;transport=tls>;expires=3500"), "a phone's binding, as granted");
  assert.equal(fit.split("\r\n").length, 5, "every line still there");
});

test("every line the logger writes passes the filter, whatever the line is made of", (t) => {
  const lines = logLines(t);
  keepLoginOutOfLogs(ADDRESS);
  setLevel("debug");
  t.after(() => setLevel("info"));
  const log = logger("test");
  log.info(`SIP registered as cfwunique_${IN_A_NAME}_1 (200 OK)`);
  log.debug("an object:", { username: `cfwunique_${IN_A_NAME}_2`, list: [ADDRESS] });
  log.warn("an error:", new Error(`the cloud names ${ADDRESS}`));
  log.error(`raw SIP:\r\nTo: <sip:cfwunique_${IN_A_NAME}_3@sip.urmet.com>`, 42);
  log.info("100% of %s, as written");

  assert.equal(lines.length, 5);
  assert.doesNotMatch(lines.join("\n"), /novakova/i);
  assert.match(lines[0], /^\S+Z INFO  \[test\] SIP registered as cfwunique_<login>_1 \(200 OK\)$/);
  assert.match(lines[1], /^\S+Z DEBUG \[test\] an object: /);
  assert.ok(lines[1].includes("username: 'cfwunique_<login>_2'") && lines[1].includes("[ '<login>' ]"));
  assert.match(lines[2], /^\S+Z WARN  \[test\] an error: Error: the cloud names <login>\n/);
  assert.match(lines[3], /^\S+Z ERROR \[test\] raw SIP:\r\nTo: <sip:cfwunique_<login>_3@sip\.urmet\.com> 42$/);
  assert.ok(lines[4].endsWith("[test] 100% of %s, as written"), "a line is written as it is, percent signs too");
});

test("the add-on's SIP accounts are kept out of a line by name, a station's MAC in each way it is written", () => {
  keepAccountOutOfLogs("cfw_inst_8812ab", "<instance account>");
  keepAccountOutOfLogs("00_1E_E0_03_38_F8", "<P OUT account>");
  keepAccountOutOfLogs("cfwunique_someone_example_com_270611101010123", "<camera account>");
  keepLoginOutOfLogs("someone@example.com");
  assert.equal(
    fitForLog("From: <sip:cfw_inst_8812ab@sip.urmet.com>;tag=1\r\nTo: <sip:00_1E_E0_03_38_F8@sip.urmet.com>"),
    "From: <sip:<instance account>@sip.urmet.com>;tag=1\r\nTo: <sip:<P OUT account>@sip.urmet.com>",
  );
  assert.equal(fitForLog("mac: 00:1e:e0:03:38:f8"), "mac: <P OUT account>", "with colons, in any case");
  assert.equal(
    fitForLog('+sip.instance="<urn:uuid:6f0b2b1c-0000-1000-8000-001ee00338f8>"'),
    '+sip.instance="<urn:uuid:6f0b2b1c-0000-1000-8000-<P OUT account>>"',
    "without separators, at the end of an instance id",
  );
  // The camera account has the login in its name: it goes as a whole, not as the login's pieces.
  assert.equal(fitForLog("REGISTER sip:cfwunique_someone_example_com_270611101010123@sip.urmet.com"), "REGISTER sip:<camera account>@sip.urmet.com");
  // A name inside a longer one is not that account.
  assert.equal(fitForLog("cfw_inst_8812abc 001ee00338f80"), "cfw_inst_8812abc 001ee00338f80");
  keepLoginOutOfLogs("");
});

test("an account kept already keeps its label; another name with the same label is numbered; a short one is left alone", () => {
  keepAccountOutOfLogs("00_1E_E0_AA_BB_CC", "<Q OUT account>");
  keepAccountOutOfLogs("00_1E_E0_AA_BB_CC", "<something else>");
  keepAccountOutOfLogs("00_1E_E0_AA_BB_CD", "<Q OUT account>");
  keepAccountOutOfLogs("chan", "<short>");
  assert.equal(
    fitForLog("station 00_1E_E0_AA_BB_CD for place Q (was 00_1E_E0_AA_BB_CC); chan"),
    "station <Q OUT account 2> for place Q (was <Q OUT account>); chan",
  );
});

test("an Ipercom gateway's name is kept out of the answer that names it, in either form, and of later lines once ipercom.ts keeps it", () => {
  // The place's answer is written (at debug) before the add-on has read it, and its From is the gateway.
  const answer =
    "<<< RAW inbound:\nMESSAGE sip:inst@10.0.0.2:40000 SIP/2.0\r\nFrom: <sip:ugw7f3a9c2e41b8d605aa@sip.urmet.com>;tag=1\r\n" +
    'Content-Length: 99\r\n\r\n{"id":3,"type":"get_gateway_sip_address_resp","sip_address":"ugw7f3a9c2e41b8d605aa@sip.urmet.com","alive":true}';
  const shown = fitForLog(answer);
  assert.ok(!shown.includes("ugw7f3a9c2e41b8d605aa"), shown);
  assert.match(shown, /From: <sip:<gateway account>@sip\.urmet\.com>;tag=1/);
  assert.match(shown, /"sip_address":"<gateway account>@sip\.urmet\.com","alive":true/);
  // The field teaches no later line: any MESSAGE can have it, and names kept from it took the room of
  // the add-on's own. ipercom.ts keeps the gateway's once it has read the answer.
  const request = ">>> MESSAGE sip:ugw7f3a9c2e41b8d605aa@sip.urmet.com SIP/2.0";
  assert.equal(fitForLog(request), request);
  keepAccountOutOfLogs("ugw7f3a9c2e41b8d605aa", GATEWAY_LABEL);
  assert.equal(fitForLog(request), `>>> MESSAGE sip:${GATEWAY_LABEL}@sip.urmet.com SIP/2.0`);
  // another place's gateway, named with its scheme: replaced in its answer, and numbered once kept
  const other = '{"sip_address":"sip:vgw0123456789abcdef@sip.urmet.com"}';
  assert.equal(fitForLog(other), `{"sip_address":"sip:${GATEWAY_LABEL}@sip.urmet.com"}`);
  keepAccountOutOfLogs("vgw0123456789abcdef", GATEWAY_LABEL);
  assert.equal(fitForLog(other), '{"sip_address":"sip:<gateway account 2>@sip.urmet.com"}');
  // a value cut short, and a name too short to be an account's, are replaced where they stand only
  assert.equal(fitForLog('<<< inbound MESSAGE: {"sip_address":"wgw98765'), `<<< inbound MESSAGE: {"sip_address":"${GATEWAY_LABEL}`);
  assert.equal(fitForLog("wgw98765 elsewhere"), "wgw98765 elsewhere");
  assert.equal(fitForLog('{"sip_address":"gw1@sip.urmet.com"} gw1'), `{"sip_address":"${GATEWAY_LABEL}@sip.urmet.com"} gw1`);
});
