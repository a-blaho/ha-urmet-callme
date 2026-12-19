import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { keepLoginOutOfLogs } from "./logger.js";
import { childEnv, relayToLog, spawnHelper, startFailure, whenGone } from "./proc.js";

// The name of the account a camera helper registers, for the login jana.novakova@example.org.
const ADDRESS = "jana.novakova@example.org";
const ACCOUNT = "cfwunique_jana_novakova_example_org_260607101500123";
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a helper's own lines reach the log whole, without the login address even where the pipe cut it in two", async () => {
  keepLoginOutOfLogs(ADDRESS);
  const from = new PassThrough();
  const written: string[] = [];
  relayToLog(from, (text) => void written.push(text));

  from.write("liblinphone-warning-the first line\nbelle-sip-error-refresher of sip:cfwunique_jana_nov");
  await tick();
  assert.deepEqual(written, ["liblinphone-warning-the first line\n"], "only what is complete so far");

  from.write("akova_example_org_260607101500123@sip.urmet.com failed\nthe last line, never ended");
  await tick();
  assert.equal(written[1], "belle-sip-error-refresher of sip:cfwunique_<login>_260607101500123@sip.urmet.com failed\n");

  from.end();
  await tick();
  assert.equal(written[2], "the last line, never ended\n", "what was left when the helper ended, as a line");
  assert.equal(written.length, 3);
});

test("a helper's lines reach the log without a public address or a phone's push token either", async () => {
  const from = new PassThrough();
  const written: string[] = [];
  relayToLog(from, (text) => void written.push(text));
  from.write(
    "Via: SIP/2.0/TLS 192.168.1.10:33484;rport=40001;received=203.0.113.7\n" +
      "Contact: <sip:cfw1@198.51.100.20:50288;pn-prid=0123abcd:remote;pn-provider=apns;transport=tls>;expires=3600\n",
  );
  from.end();
  await tick();
  assert.equal(
    written.join(""),
    "Via: SIP/2.0/TLS 192.168.1.10:33484;rport=40001;received=<public address>\n" +
      "Contact: <sip:cfw1@<public address>:50288;pn-prid=<push token>;pn-provider=apns;transport=tls>;expires=3600\n",
  );
});

test("a line longer than the relay holds is left out whole, not passed on in pieces the log's filter cannot read", async () => {
  keepLoginOutOfLogs(ADDRESS);
  const from = new PassThrough();
  const written: string[] = [];
  relayToLog(from, (text) => void written.push(text));
  from.write("the line before\n" + "x".repeat(70 * 1024) + " registering sip:cfwunique_jana_nov");
  await tick();
  from.write("akova_example_org_260607101500123@sip.urmet.com\nthe line after\n");
  await tick();
  assert.deepEqual(written, [
    "the line before\n",
    `(a line of more than ${64 * 1024} characters was left out)\n`,
    "the line after\n",
  ]);
  from.write("x".repeat(70 * 1024)); // ...and one the helper never ends
  from.end();
  await tick();
  assert.equal(written.length, 4);
});

test("the stderr of a real child process comes out through the relay", async () => {
  keepLoginOutOfLogs(ADDRESS);
  const says = `process.stderr.write("registering sip:${ACCOUNT}@sip.urmet.com\\n"); process.stderr.write("its second line\\n")`;
  const child = spawn(process.execPath, ["-e", says], { stdio: ["ignore", "ignore", "pipe"] });
  const written: string[] = [];
  relayToLog(child.stderr, (text) => void written.push(text));
  await once(child, "close");
  assert.equal(
    written.join(""),
    "registering sip:cfwunique_<login>_260607101500123@sip.urmet.com\nits second line\n",
  );
});

test("a child without that stream has nothing to relay", () => {
  relayToLog(null);
  relayToLog(undefined);
});

// ---- a helper that is no longer there ----------------------------------------------------------

test("a command written to a helper that no longer reads them does not end the add-on", async () => {
  // A real child that has closed its standard input and runs on, as a helper does while it ends: the
  // write fails on the stream with EPIPE, which ends the process when nobody listens for it.
  const child = spawnHelper("/bin/sh", ["-c", "exec 0<&-; sleep 2"], childEnv());
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(child.stdin?.writable, true, "Node still takes the stream for writable");
  child.stdin?.write("Q\n");
  await new Promise((r) => setTimeout(r, 300));
  child.kill();
  await once(child as unknown as EventEmitter, "exit");
});

test("a helper that cannot be started is reported gone, by the error's message and without its arguments", async () => {
  // A real one: Node tells of a failed start in an "error" event whose error lists the arguments.
  const child = spawn("/nonexistent/urmet-helper", ["cfwunique_account", "the-account-password"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const reported: string[] = [];
  const why = await new Promise<string>((resolve) => whenGone(child, resolve, (what) => void reported.push(what)));
  assert.equal(why, "could not be started (spawn /nonexistent/urmet-helper ENOENT)");
  assert.deepEqual(reported, []);
});

test("a helper that exits is gone once; an error of one that runs is reported and is no end", () => {
  const child = Object.assign(new EventEmitter(), { pid: 4242 });
  const gone: string[] = [];
  const reported: string[] = [];
  whenGone(child, (why) => void gone.push(why), (what) => void reported.push(what));

  child.emit("error", new Error("kill EPERM")); // a signal that could not be sent: it still runs
  assert.deepEqual([gone, reported], [[], ["kill EPERM"]]);
  child.emit("exit", 1);
  assert.deepEqual(gone, ["exited (code 1)"]);
});

// ---- what a child process is given ---------------------------------------------------------------

test("a child gets the environment without the control plane's secrets, and its own settings on top", () => {
  const ours = {
    PATH: "/usr/bin",
    LANG: "C.UTF-8",
    SUPERVISOR_TOKEN: "t1",
    HASSIO_TOKEN: "t2",
    HA_TOKEN: "t3",
    // A request on one of the Supervisor's sockets needs no token: the socket is the way in.
    SUPERVISOR_SOCKET: "/run/supervisor/api/supervisor.sock",
    SUPERVISOR_CORE_API_SOCKET: "/run/supervisor/core/core.sock",
    HOMEASSISTANT_API_SOCKET: "/run/supervisor/core/core.sock",
    CALLME_EMAIL: "jana.novakova@example.org",
    CALLME_PASSWORD: "p1",
    MQTT_USERNAME: "addons",
    MQTT_PASSWORD: "p2",
    MQTT_URL: "mqtt://addons:p3@core-mosquitto:1883",
    client_secret: "s",
    LOG_LEVEL: "debug",
  };
  assert.deepEqual(childEnv({ RECV_DEBUG: "1", LANG: "en_US.UTF-8" }, ours), {
    PATH: "/usr/bin",
    LANG: "en_US.UTF-8",
    LOG_LEVEL: "debug",
    RECV_DEBUG: "1",
  });
  assert.deepEqual(childEnv({}, { SUPERVISOR_TOKEN: "t" }), {});
});

test("a real child started with that environment has no token to give away", async () => {
  process.env.SUPERVISOR_TOKEN = "the-token-under-test";
  try {
    const child = spawn(process.execPath, ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env)))"], {
      env: childEnv({ STATION_DEBUG: "1" }),
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    await once(child, "close");
    const names = JSON.parse(out) as string[];
    assert.ok(names.includes("STATION_DEBUG") && names.includes("PATH"));
    assert.ok(!names.includes("SUPERVISOR_TOKEN"));
  } finally {
    delete process.env.SUPERVISOR_TOKEN;
  }
});


// ---- what a start can be handed, and a start that threw -----------------------------------------

test(
  "on Linux, an argument one byte short of the limit starts, and one at it is thrown at the start and not tried again",
  { skip: process.platform === "linux" ? false : "the limit is Linux's" },
  async () => {
    // Counted in bytes, the closing NUL included: an introduction's MAC of 128 KiB was such a station.
    const short = spawn("true", ["x".repeat(128 * 1024 - 1)]);
    assert.deepEqual(await once(short, "exit"), [0, null]);
    let thrown: unknown;
    try {
      spawn("true", ["\u00e9".repeat(64 * 1024)]);
    } catch (e) {
      thrown = e;
    }
    assert.deepEqual(startFailure(thrown), { why: "could not be started (E2BIG)", again: false });
  },
);

test("a start that threw: only its code is shown, and arguments that cannot pass are not tried again", () => {
  // A NUL, against Node's own start: it throws before any program is looked for, on every system,
  // and its error names the argument, here a password.
  let thrown: unknown;
  try {
    spawn("true", ["user", "pw\0secret"]);
  } catch (e) {
    thrown = e;
  }
  assert.deepEqual(startFailure(thrown), { why: "could not be started (ERR_INVALID_ARG_VALUE)", again: false });
  const coded = (code: string, message = `spawn ${code}`) => Object.assign(new Error(message), { code });
  assert.deepEqual(startFailure(coded("E2BIG")), { why: "could not be started (E2BIG)", again: false });
  assert.deepEqual(startFailure(coded("ERR_INVALID_ARG_TYPE", "not a string")), {
    why: "could not be started (ERR_INVALID_ARG_TYPE)",
    again: false,
  });
  // anything else may pass at a later try
  assert.deepEqual(startFailure(coded("ENOMEM")), { why: "could not be started (ENOMEM)", again: true });
  assert.deepEqual(startFailure(new Error("odd")), { why: "could not be started (error)", again: true });
  assert.deepEqual(startFailure(undefined), { why: "could not be started (error)", again: true });
});
