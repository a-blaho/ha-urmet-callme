import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  Announcer,
  classifyMessage,
  commandLine,
  fetchAudio,
  FETCH_LIMITS,
  ffmpegArgs,
  FROM_STDIN,
  LIMITS,
  MAX_WAITING,
  parseProgress,
  refusedAddress,
  type RunFfmpeg,
} from "./announce.js";
import { setLevel } from "./logger.js";

test("classifyMessage plays http(s) URLs and speaks everything else", () => {
  assert.deepEqual(classifyMessage(" https://x.example/chime.mp3 "), {
    kind: "url",
    value: "https://x.example/chime.mp3",
  });
  assert.deepEqual(classifyMessage("HTTP://x/a.wav"), { kind: "url", value: "HTTP://x/a.wav" });
  // Text that merely contains a URL, or a non-http scheme, is spoken - never fetched.
  assert.equal(classifyMessage("see https://x.example now").kind, "tts");
  assert.equal(classifyMessage("file:///etc/passwd").kind, "tts");
  assert.equal(classifyMessage("Leave the parcel at the door").kind, "tts");
});

test("ffmpegArgs decodes the clip on standard input to the call's PCM format, and reads nothing else", () => {
  const a = ffmpegArgs("/tmp/f.pcm", 30);
  const after = (flag: string) => a[a.indexOf(flag) + 1];
  assert.equal(after("-i"), FROM_STDIN);
  assert.equal(FROM_STDIN, "pipe:0");
  assert.equal(after("-protocol_whitelist"), "pipe");
  // The whitelist must precede -i to apply to the input.
  assert.ok(a.indexOf("-protocol_whitelist") < a.indexOf("-i"));
  assert.equal(after("-t"), "30");
  assert.equal(after("-ar"), "8000");
  assert.equal(after("-ac"), "1");
  assert.equal(after("-f"), "s16le");
  assert.equal(a[a.length - 1], "/tmp/f.pcm");
  assert.ok(!a.some((x) => /^https?:|^-headers$|^-rw_timeout$|^-tls_verify$/.test(x)), "no address, header or network option");
  assert.equal(commandLine(["-af", "adelay=400:all=1", "-i", "a b"]), "-af adelay=400:all=1 -i 'a b'");
});

test("parseProgress reads ffmpeg -progress blocks", () => {
  const p = parseProgress("total_size=33600\nout_time_us=2100000\nout_time_ms=2100000\nprogress=continue\n");
  assert.deepEqual(p, { totalSize: 33600, outTimeMs: 2100, end: false });
  assert.equal(parseProgress("total_size=N/A\nprogress=end\n").end, true);
  assert.equal(parseProgress("total_size=N/A\nprogress=end\n").totalSize, undefined);
});

// ---- an announcement, start to end --------------------------------------------------------------

const TOKEN = "the-supervisor-token";
/** A Home Assistant that is not there: for announcements of an audio URL, which need none. */
const NO_HA = { base: "http://127.0.0.1:9", token: TOKEN };
/** What the stand-in for fetchAudio hands over for every audio URL. */
const AUDIO = Buffer.from("the audio file at the address");
const FETCHED = async () => AUDIO;
const CLIP = Buffer.from("a spoken clip, as Home Assistant serves it ".repeat(4000)); // 172 kB, more than one pipe buffer

/** Home Assistant's API as the announcer uses it: the engines, a rendered clip's path, the clip. */
async function homeAssistant(t: TestContext, clipStatus = 200) {
  const seen: { path: string; authorization?: string }[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    seen.push({ path: `${req.method} ${req.url}`, authorization: req.headers.authorization });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(401).end();
    if (req.url === "/api/states") return void res.end(JSON.stringify([{ entity_id: "sun.sun" }, { entity_id: "tts.piper" }]));
    if (req.url === "/api/tts_get_url") return void res.end(JSON.stringify({ url: "http://ha.invalid/x.mp3", path: "/api/tts_proxy/x.mp3" }));
    if (req.url === "/api/tts_proxy/x.mp3") return void res.writeHead(clipStatus).end(clipStatus === 200 ? CLIP : "gone");
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

/** A stand-in for ffmpeg: it writes what it is handed on standard input to its output (the last
 *  argument, where ffmpeg writes the PCM) and reports like `-progress` does. */
const STAND_IN = `
  const fs = require("node:fs");
  const parts = [];
  process.stdin.on("data", (d) => parts.push(d));
  process.stdin.on("end", () => {
    const all = Buffer.concat(parts);
    fs.writeFileSync(process.argv[process.argv.length - 1], all);
    process.stdout.write("total_size=" + all.length + "\\nout_time_us=1000000\\nprogress=end\\n");
  });
`;

function quietLog(t: TestContext): string[] {
  const lines: string[] = [];
  for (const m of ["log", "warn", "error"] as const)
    t.mock.method(console, m, (line: unknown) => void lines.push(String(line)));
  setLevel("debug");
  t.after(() => setLevel("info"));
  return lines;
}

test("a spoken clip is fetched with the add-on's token and handed to ffmpeg, whose command line has no token", async (t) => {
  const lines = quietLog(t);
  const ha = await homeAssistant(t);
  const dir = mkdtempSync(join(tmpdir(), "announce-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fifo = join(dir, "talk.pcm");
  const ran: { args: string[] }[] = [];
  const run: RunFfmpeg = (args) => {
    ran.push({ args });
    return spawn(process.execPath, ["-e", STAND_IN, "--", ...args], { stdio: ["pipe", "pipe", "pipe"] });
  };
  let calls = 0;
  const announcer = new Announcer({ maxSeconds: 30 }, { base: ha.base, token: TOKEN }, run);

  assert.equal(await announcer.announce({ name: "Entrance", fifo, start: () => (calls++, true) }, "Leave the parcel at the door"), true);

  assert.equal(calls, 1);
  assert.equal(ran.length, 1);
  assert.deepEqual(ran[0].args, ffmpegArgs(fifo, 30));
  assert.ok(readFileSync(fifo).equals(CLIP), "ffmpeg was handed the clip, whole");
  assert.deepEqual(
    ha.seen.map((r) => r.path),
    ["GET /api/states", "POST /api/tts_get_url", "GET /api/tts_proxy/x.mp3"],
  );
  assert.ok(ha.seen.every((r) => r.authorization === `Bearer ${TOKEN}`));
  const all = ran[0].args.join(" ") + "\n" + lines.join("\n");
  assert.ok(!all.includes(TOKEN), "the token is on no command line and in no log line");
  assert.ok(lines.some((l) => /ffmpeg .* -i pipe:0 .*\(the clip, 172000 B, on its standard input\)$/.test(l)));
  assert.ok(lines.some((l) => /done: 1\.0s of audio \(172000 B/.test(l)));
});

test("a spoken clip that cannot be fetched fails the announcement before a call is asked for", async (t) => {
  const lines = quietLog(t);
  const ha = await homeAssistant(t, 404);
  let ran = 0;
  let calls = 0;
  const announcer = new Announcer({ ttsEngine: "tts.piper", maxSeconds: 30 }, { base: ha.base, token: TOKEN }, () => {
    ran++;
    throw new Error("not reached");
  });
  const target = { name: "Entrance", fifo: "/nonexistent/talk.pcm", start: () => (calls++, true) };
  assert.equal(await announcer.announce(target, "Hello"), false);
  assert.equal(calls, 0, "no call: a ring stays the visitor's, a camera its viewer's");
  assert.equal(ran, 0);
  assert.ok(lines.some((l) => /ERROR \[announce\] #1 \+\d+\.\ds FAILED: TTS clip: GET \/api\/tts_proxy\/x\.mp3: HTTP 404 gone$/.test(l)), lines.join("\n"));
});

test("on the Supervisor's socket, a spoken clip is fetched with no token at all, from Home Assistant's API at /core", async (t) => {
  const lines = quietLog(t);
  const dir = mkdtempSync(join(tmpdir(), "announce-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socket = join(dir, "supervisor.sock");
  const seen: { path: string; authorization?: string }[] = [];
  const supervisor = createServer((req: IncomingMessage, res) => {
    seen.push({ path: `${req.method} ${req.url}`, authorization: req.headers.authorization });
    if (req.url === "/core/api/tts_get_url") return void res.end(JSON.stringify({ path: "/api/tts_proxy/x.mp3" }));
    if (req.url === "/core/api/tts_proxy/x.mp3") return void res.end(CLIP);
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => supervisor.listen(socket, r));
  t.after(() => supervisor.close());
  const fifo = join(dir, "talk.pcm");
  const run: RunFfmpeg = (args) =>
    spawn(process.execPath, ["-e", STAND_IN, "--", ...args], { stdio: ["pipe", "pipe", "pipe"] });
  const announcer = new Announcer({ ttsEngine: "tts.piper", maxSeconds: 30 }, { socket, prefix: "/core" }, run);

  assert.equal(await announcer.announce({ name: "Entrance", fifo, start: () => true }, "Hello"), true, lines.join("\n"));

  assert.ok(readFileSync(fifo).equals(CLIP), "ffmpeg was handed the clip, whole");
  assert.deepEqual(
    seen.map((r) => r.path),
    ["POST /core/api/tts_get_url", "GET /core/api/tts_proxy/x.mp3"],
  );
  assert.ok(seen.every((r) => r.authorization === undefined), "the socket says who is asking");
});

test("an audio URL in a message is fetched by the add-on, and handed to ffmpeg like a spoken clip", async (t) => {
  const lines = quietLog(t);
  const dir = mkdtempSync(join(tmpdir(), "announce-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fifo = join(dir, "talk.pcm");
  const ran: { args: string[] }[] = [];
  const run: RunFfmpeg = (args) => {
    ran.push({ args });
    return spawn(process.execPath, ["-e", STAND_IN, "--", ...args], { stdio: ["pipe", "pipe", "pipe"] });
  };
  const fetched: string[] = [];
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, async (url) => (fetched.push(url), AUDIO));
  const message = " https://someone:secret@example.org/chime.mp3 ";
  assert.equal(await announcer.announce({ name: "Entrance", fifo, start: () => true }, message), true);
  assert.deepEqual(fetched, ["https://someone:secret@example.org/chime.mp3"]);
  assert.deepEqual(ran, [{ args: ffmpegArgs(fifo, 20) }]);
  assert.ok(readFileSync(fifo).equals(AUDIO), "ffmpeg was handed the file, whole");
  assert.ok(!lines.some((l) => l.includes("secret")), "a password in the address stays out of the log");
  assert.ok(lines.some((l) => l.includes('"https://<credentials>@example.org/chime.mp3"')), lines.join("\n"));

  // A key in the query (a signed address, a token) stays out of it too; the address is fetched whole.
  const signed = "http://homeassistant.local:8123/local/chime.mp3?authSig=eyJhbGciOi.key&x=1#t";
  assert.equal(await announcer.announce({ name: "Entrance", fifo, start: () => true }, signed), true);
  assert.equal(fetched[1], signed);
  assert.ok(!lines.some((l) => /authSig|eyJhbGciOi|x=1|#t/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => l.includes('"http://homeassistant.local:8123/local/chime.mp3?…"')), lines.join("\n"));
});

test("an audio URL that cannot be fetched fails the announcement before a call is asked for", async (t) => {
  const lines = quietLog(t);
  let ran = 0;
  let calls = 0;
  const announcer = new Announcer(
    { maxSeconds: 20 },
    NO_HA,
    () => {
      ran++;
      throw new Error("not reached");
    },
    LIMITS,
    async () => {
      throw new Error("HTTP 404");
    },
  );
  const target = { name: "Entrance", fifo: "/tmp/f.pcm", start: () => (calls++, true) };
  assert.equal(await announcer.announce(target, "https://example.org/gone.mp3"), false);
  assert.equal(calls, 0, "no call: a ring stays the visitor's, a camera its viewer's");
  assert.equal(ran, 0);
  assert.ok(lines.some((l) => /#1 \+\d+\.\ds FAILED: audio URL: HTTP 404$/.test(l)), lines.join("\n"));
});

// ---- a clip and the call it is for ----------------------------------------------------------------

/** A target that can tell when its call is over, and the test's hand on that. */
function callThatEnds() {
  let end!: () => void;
  const over = new Promise<void>((r) => (end = r));
  return { target: { name: "Entrance", fifo: "/tmp/f.pcm", start: () => ({ over }) }, end };
}
/** Stand-ins for ffmpeg, run and remembered: the n-th one runs scripts[n] (the last one from there). */
function standIns(t: TestContext, ...scripts: string[]) {
  const kids: ChildProcess[] = [];
  t.after(() => kids.forEach((k) => k.kill("SIGKILL")));
  const run: RunFfmpeg = () => {
    const script = scripts[Math.min(kids.length, scripts.length - 1)];
    const k = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    kids.push(k);
    return k;
  };
  return { kids, run };
}
const turn = () => new Promise((r) => setTimeout(r, 5));
/** ffmpeg as it is on Linux while no call has opened the pipe: it waits in its open, says nothing, and
 *  goes back to waiting after a SIGTERM (its handler has SA_RESTART; the image's ffmpeg 6.1 survived
 *  three, and left at the fourth signal, more than the add-on ever sent one writer). The stand-in
 *  ignores them all: only SIGKILL ends it. The macOS ffmpeg leaves on the first SIGTERM, so it cannot
 *  show this. */
const WAITS_FOR_A_CALL = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)';
/** ffmpeg that has its clip in the pipe at once. */
const WRITES_AT_ONCE = 'process.stdout.write("total_size=8\\nout_time_us=500000\\nprogress=end\\n")';
/** ffmpeg writing into the call: its first report, and the rest when the test lets it finish. */
const WRITES_UNTIL_TOLD = `process.on("SIGUSR2", () => process.stdout.write("total_size=16\\nout_time_us=900000\\nprogress=end\\n", () => process.exit(0)));
     process.stdout.write("total_size=8\\nout_time_us=500000\\nprogress=continue\\n");
     setInterval(() => {}, 1000);`;
/** ffmpeg handed a file that is no audio: it says so, and ends before any call. */
const SOURCE_GONE = 'process.stderr.write("pipe:0: Invalid data found when processing input\\n"); process.exit(1)';

test("a clip is fetched at its turn, not while it waits: what waits in line holds none", async (t) => {
  const lines = quietLog(t);
  const { run } = standIns(t, WRITES_AT_ONCE);
  const fetched: string[] = [];
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, async (url) => (fetched.push(url), AUDIO));
  const { target, ends } = callsThatEnd(t);
  const first = announcer.announce(target, "https://example.org/one.mp3");
  const second = announcer.announce(target, "https://example.org/two.mp3");
  assert.equal(await first, true, lines.join("\n"));
  await turn();
  assert.deepEqual(fetched, ["https://example.org/one.mp3"], "the second one's file is not fetched while it waits");
  ends[0](); // the first one is over on its call: the second one's turn
  assert.equal(await second, true, lines.join("\n"));
  assert.deepEqual(fetched, ["https://example.org/one.mp3", "https://example.org/two.mp3"]);
});

test("a clip that no call has taken when its call is over is stopped for good, not left for the next call", { timeout: 10000 }, async (t) => {
  const lines = quietLog(t);
  const { kids, run } = standIns(t, WAITS_FOR_A_CALL);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const call = callThatEnds();
  const done = announcer.announce(call.target, "https://example.org/chime.mp3");
  while (!kids.length) await turn();
  call.end();
  assert.equal(await done, false);
  assert.equal(kids[0].signalCode, "SIGKILL");
  assert.ok(lines.some((l) => /#1 \+\d+\.\ds FAILED: the call for it did not come, or was over before it took the clip$/.test(l)), lines.join("\n"));
});

test("a clip that no call takes within the time limit is stopped for good", { timeout: 10000 }, async (t) => {
  const lines = quietLog(t);
  const { kids, run } = standIns(t, WAITS_FOR_A_CALL);
  // 2Voice: the station tells nothing, so the time limit is all there is.
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, { ...LIMITS, startMs: 100 }, FETCHED);
  assert.equal(await announcer.announce({ name: "Entrance", fifo: "/tmp/f.pcm", start: () => true }, "https://example.org/chime.mp3"), false);
  assert.equal(kids[0].signalCode, "SIGKILL");
  assert.deepEqual(
    lines.filter((l) => /FAILED/.test(l)).map((l) => l.replace(/^.*#1 \+\d+\.\ds /, "")),
    ["FAILED: no call took the clip within 0.1s (see the [station] / [recv] lines above for why the call did not come up)"],
    "said once",
  );
});

test("a writer still at its clip long after the call took it is stopped", { timeout: 10000 }, async (t) => {
  const lines = quietLog(t);
  // ffmpeg whose call took the clip and then read no more of it, keeping the pipe open.
  const { kids, run } = standIns(
    t,
    `process.on("SIGTERM", () => {});
     process.stdout.write("total_size=8\\nout_time_us=500000\\nprogress=continue\\n");
     setInterval(() => {}, 1000);`,
  );
  const announcer = new Announcer({ maxSeconds: 0 }, NO_HA, run, { ...LIMITS, writeMarginMs: 100 }, FETCHED);
  assert.equal(await announcer.announce({ name: "Entrance", fifo: "/tmp/f.pcm", start: () => true }, "https://example.org/chime.mp3"), false);
  assert.equal(kids[0].signalCode, "SIGKILL");
  assert.deepEqual(
    lines.filter((l) => /FAILED/.test(l)).map((l) => l.replace(/^.*#1 \+\d+\.\ds /, "")),
    ["FAILED: still writing 0.1s after the call took the clip; stopped"],
  );
});

test("an announcement's writer that waits for its call is stopped for good when the announcer stops", { timeout: 10000 }, async (t) => {
  quietLog(t);
  const { kids, run } = standIns(t, WAITS_FOR_A_CALL);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const done = announcer.announce({ name: "Entrance", fifo: "/tmp/f.pcm", start: () => true }, "https://example.org/chime.mp3");
  while (!kids.length) await turn();
  announcer.stop();
  assert.equal(await done, false);
  assert.equal(kids[0].signalCode, "SIGKILL");
});

test("an announcement whose call is still being got ready when the announcer stops starts no writer", { timeout: 10000 }, async (t) => {
  quietLog(t);
  const { kids, run } = standIns(t, WRITES_AT_ONCE);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  let ready!: (v: boolean) => void;
  const done = announcer.announce({ name: "Entrance", fifo: "/tmp/f.pcm", start: () => new Promise<boolean>((r) => (ready = r)) }, "https://example.org/chime.mp3");
  while (!ready) await turn();
  announcer.stop();
  ready(true);
  assert.equal(await done, false);
  assert.equal(kids.length, 0);
});

test("an audio URL with a control character in it is refused, and kept out of the log", async (t) => {
  const lines = quietLog(t);
  let ran = 0;
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, () => {
    ran++;
    throw new Error("not reached");
  }, LIMITS, FETCHED);
  // A NUL in an argument makes the start of a process throw: that rejection, unhandled, ended the add-on.
  assert.equal(await announcer.announce({ name: "Entrance", fifo: "/tmp/f.pcm", start: () => true }, "https://example.org/a\u0000.mp3"), false);
  assert.equal(ran, 0);
  assert.ok(lines.some((l) => /#1 Entrance: an audio URL with a control character in it; nothing to announce$/.test(l)), lines.join("\n"));
  assert.ok(!lines.some((l) => l.includes("\u0000")));
});

test("an announcement never throws, whatever goes wrong in it, and leaves the line", { timeout: 10000 }, async (t) => {
  const lines = quietLog(t);
  const { run } = standIns(t, WRITES_AT_ONCE);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  // A target whose call breaks when it is looked at: nobody waits for an announcement (mqtt.ts), so
  // its rejection would go unhandled, which ends the add-on.
  const broken = { name: "Entrance", fifo: "/tmp/f.pcm", start: () => ({ get over(): Promise<void> { throw new Error("no such call"); } }) };
  assert.equal(await announcer.announce(broken, "https://example.org/1.mp3"), false);
  assert.ok(lines.some((l) => /#1 \+\d+\.\ds FAILED: no such call$/.test(l)), lines.join("\n"));
  assert.equal(await announcer.announce({ name: "Entrance", fifo: "/tmp/f.pcm", start: () => true }, "https://example.org/2.mp3"), true);
});

test("an ffmpeg whose start throws fails its announcement without a throw, and the next one goes", { timeout: 10000 }, async (t) => {
  const lines = quietLog(t);
  const { run: write } = standIns(t, WRITES_AT_ONCE);
  let n = 0;
  const run: RunFfmpeg = (args) => {
    // A start that throws (E2BIG, a NUL in an argument): no "error" follows.
    if (n++ === 0) throw new Error("spawn E2BIG");
    return write(args);
  };
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const target = { name: "Entrance", fifo: "/tmp/f.pcm", start: () => true };
  const [first, second] = await Promise.all([announcer.announce(target, "https://example.org/1.mp3"), announcer.announce(target, "https://example.org/2.mp3")]);
  assert.deepEqual([first, second], [false, true], lines.join("\n"));
  assert.ok(lines.some((l) => /#1 FAILED: cannot run ffmpeg: spawn E2BIG$/.test(l)), lines.join("\n"));
});

test("an ffmpeg that cannot be run fails its announcement once, and the next one goes", { timeout: 10000 }, async (t) => {
  const lines = quietLog(t);
  const { run: write } = standIns(t, WRITES_AT_ONCE);
  let n = 0;
  const run: RunFfmpeg = (args) =>
    // Not there: Node says so with an "error", and then a "close" (as for no descriptors left, an "error").
    n++ === 0 ? spawn(join(tmpdir(), "no-such-dir-for-the-test", "ffmpeg"), args, { stdio: ["ignore", "pipe", "pipe"] }) : write(args);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const target = { name: "Entrance", fifo: "/tmp/f.pcm", start: () => true };
  const [first, second] = await Promise.all([announcer.announce(target, "https://example.org/1.mp3"), announcer.announce(target, "https://example.org/2.mp3")]);
  assert.deepEqual([first, second], [false, true], lines.join("\n"));
  assert.deepEqual(
    lines.filter((l) => /#1 .*FAILED/.test(l)).map((l) => l.replace(/^.*#1 /, "")),
    [`FAILED: cannot run ffmpeg: spawn ${join(tmpdir(), "no-such-dir-for-the-test", "ffmpeg")} ENOENT`],
    "said once",
  );
});

test("how a writer ended is read once all its output is in, which can come after its exit", { timeout: 10000 }, async (t) => {
  const lines = quietLog(t);
  const ff = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: null, kill: () => true });
  let ran = false;
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, () => {
    ran = true;
    return ff as unknown as ChildProcess;
  }, LIMITS, FETCHED);
  const done = announcer.announce({ name: "Entrance", fifo: "/tmp/f.pcm", start: () => true }, "https://example.org/gone.mp3");
  while (!ran) await turn();
  // Node reported its exit before its last words were read (seen on Linux, 2 of 1500 under load).
  ff.emit("exit", 1, null);
  ff.stderr.end("pipe:0: Invalid data found when processing input\n");
  ff.stdout.end();
  await turn();
  ff.emit("close", 1, null);
  assert.equal(await done, false);
  assert.ok(lines.some((l) => /#1 \+\d+\.\ds FAILED after 0\.0s of audio .*: source: .*Invalid data found when processing input$/.test(l)), lines.join("\n"));
});

test("a clip that a call is taking is left to it when the target says the announcement is over", async (t) => {
  const lines = quietLog(t);
  // ffmpeg writing into a call: its first report, and the rest when the test lets it finish.
  const { kids, run } = standIns(
    t,
    `process.on("SIGUSR2", () => process.stdout.write("total_size=16\\nout_time_us=900000\\nprogress=end\\n", () => process.exit(0)));
     process.stdout.write("total_size=8\\nout_time_us=500000\\nprogress=continue\\n");
     setInterval(() => {}, 1000);`,
  );
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const call = callThatEnds();
  const done = announcer.announce(call.target, "https://example.org/chime.mp3");
  while (!lines.some((l) => /the call is taking the audio/.test(l))) await turn();
  call.end(); // the helper took a pause in the audio for the clip's end
  await turn();
  kids[0].kill("SIGUSR2");
  assert.equal(await done, true, lines.join("\n"));
  assert.equal(kids[0].signalCode, null, "it was not stopped");
});

test("the target is told once that the clip's writer has begun, when the call takes the clip", async (t) => {
  const lines = quietLog(t);
  // ffmpeg writing into a call: two reports while it writes, and its last one.
  const { run } = standIns(
    t,
    `process.stdout.write("total_size=8\\nout_time_us=500000\\nprogress=continue\\n");
     setTimeout(() => process.stdout.write("total_size=16\\nout_time_us=900000\\nprogress=continue\\n"), 10);
     setTimeout(() => process.stdout.write("total_size=24\\nout_time_us=1300000\\nprogress=end\\n", () => process.exit(0)), 30);`,
  );
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  let begun = 0;
  const over = new Promise<void>((end) => t.after(() => end())); // on until the test is done
  const target = { name: "Entrance", fifo: "/tmp/f.pcm", start: () => ({ over, begun: () => void begun++ }) };
  assert.equal(await announcer.announce(target, "https://example.org/chime.mp3"), true, lines.join("\n"));
  assert.equal(begun, 1, "told once, at the call's first taking of the clip");
});

// ---- announcements in turn ------------------------------------------------------------------------

/** A target like the Ipercom camera service: the call for each announcement is over when the test
 *  says so (recv's "TALK done"), well after its clip is all in the pipe. A call still on when the
 *  test is done is over then, as the helper's end would make it: the line's backstop would otherwise
 *  hold the test's process for its 60 s. */
function callsThatEnd(t: TestContext, fifo = "/tmp/f.pcm") {
  const ends: (() => void)[] = [];
  t.after(() => ends.forEach((end) => end()));
  const target = {
    name: "Entrance",
    fifo,
    start: () => {
      let end!: () => void;
      const over = new Promise<void>((r) => (end = r));
      ends.push(end);
      return { over };
    },
  };
  return { target, ends };
}
test("the next announcement's call is asked for only once the one before is over on its call", async (t) => {
  const lines = quietLog(t);
  const { kids, run } = standIns(t, WRITES_AT_ONCE);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const { target, ends } = callsThatEnd(t);
  const first = announcer.announce(target, "https://example.org/one.mp3");
  const second = announcer.announce(target, "https://example.org/two.mp3");
  assert.equal(await first, true, lines.join("\n"));
  // The first clip is all in the pipe, and plays out of it for seconds yet: the second waits.
  await turn();
  assert.equal(ends.length, 1, "no call asked for the second yet");
  assert.equal(kids.length, 1);
  assert.ok(lines.some((l) => /#2 waits its turn, after #1$/.test(l)), lines.join("\n"));
  ends[0](); // the helper says the first is over
  assert.equal(await second, true, lines.join("\n"));
  assert.equal(ends.length, 2);
  assert.equal(kids.length, 2);
  assert.ok(!lines.some((l) => /FAILED|replac/.test(l)), lines.join("\n"));
});

test("a helper that tells no end (2Voice): the next clip follows once the one before is all in the pipe", async (t) => {
  const lines = quietLog(t);
  const { kids, run } = standIns(t, WRITES_UNTIL_TOLD);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  let starts = 0;
  const target = { name: "Entrance", fifo: "/tmp/f.pcm", start: () => (starts++, true) };
  const first = announcer.announce(target, "https://example.org/one.mp3");
  const second = announcer.announce(target, "https://example.org/two.mp3");
  while (!lines.some((l) => /#1 \+\d+\.\ds the call is taking the audio/.test(l))) await turn();
  await turn();
  assert.equal(starts, 1, "the second waits while the first clip is being written");
  assert.equal(kids.length, 1);
  kids[0].kill("SIGUSR2");
  assert.equal(await first, true, lines.join("\n"));
  while (!lines.some((l) => /#2 \+\d+\.\ds the call is taking the audio/.test(l))) await turn();
  assert.equal(starts, 2);
  assert.equal(kids[0].signalCode, null, "the first clip was not stopped for it");
  kids[1].kill("SIGUSR2");
  assert.equal(await second, true, lines.join("\n"));
});

test("an announcement that gets no call lets the next one go, and they keep their order", async (t) => {
  const lines = quietLog(t);
  const { run } = standIns(t, WRITES_AT_ONCE);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const answers = [true, false, true]; // the second one's call cannot be had
  let n = 0;
  const target = { name: "Entrance", fifo: "/tmp/f.pcm", start: () => answers[n++] };
  const all = await Promise.all([1, 2, 3].map((i) => announcer.announce(target, `https://example.org/${i}.mp3`)));
  assert.deepEqual(all, [true, false, true], lines.join("\n"));
  const asked = lines.filter((l) => /asked the helper for a call/.test(l)).map((l) => /#(\d+)/.exec(l)?.[1]);
  assert.deepEqual(asked, ["1", "3"]);
  assert.ok(lines.some((l) => /#2 \+\d+\.\ds FAILED: no call possible for Entrance/.test(l)), lines.join("\n"));
});

test("an announcement whose call never came does not hold the line, though its writer ignores SIGTERM", { timeout: 10000 }, async (t) => {
  const lines = quietLog(t);
  const { kids, run } = standIns(t, WAITS_FOR_A_CALL, WRITES_AT_ONCE);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const { target, ends } = callsThatEnd(t);
  const first = announcer.announce(target, "https://example.org/1.mp3");
  const second = announcer.announce(target, "https://example.org/2.mp3");
  while (!kids.length) await turn();
  ends[0](); // the place refused the call (busy): its time there is over, and no call took the clip
  assert.equal(await first, false);
  // Stopped with SIGTERM it waited on, and so did every announcement behind it (box: busy, 2026-12-15).
  assert.equal(kids[0].signalCode, "SIGKILL");
  assert.equal(await second, true, lines.join("\n"));
  assert.equal(ends.length, 2);
});

test("an announcement whose clip failed before any call took it lets the next one go at once", { timeout: 10000 }, async (t) => {
  const lines = quietLog(t);
  const { run } = standIns(t, SOURCE_GONE, WRITES_AT_ONCE);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const { target, ends } = callsThatEnd(t);
  const both = await Promise.all([announcer.announce(target, "https://example.org/gone.mp3"), announcer.announce(target, "https://example.org/2.mp3")]);
  // The first one's time on its call is not over (the helper gives it up 25 s on), but nothing of it
  // is on that call: the second does not wait for it.
  assert.deepEqual(both, [false, true], lines.join("\n"));
  assert.equal(ends.length, 2, "the second one's call was asked for");
  assert.ok(lines.some((l) => /#1 \+\d+\.\ds FAILED after 0\.0s of audio .*: source: .*Invalid data found when processing input$/.test(l)), lines.join("\n"));
});

test("the line goes on, after a while, past a target that never says its time on the call is over", { timeout: 10000 }, async (t) => {
  const lines = quietLog(t);
  const { run } = standIns(t, WRITES_AT_ONCE);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, { ...LIMITS, overMs: 100 }, FETCHED);
  const { target, ends } = callsThatEnd(t);
  const both = await Promise.all([announcer.announce(target, "https://example.org/1.mp3"), announcer.announce(target, "https://example.org/2.mp3")]);
  assert.deepEqual(both, [true, true], lines.join("\n"));
  assert.equal(ends.length, 2, "the second one's call was asked for, with the first one's never over");
  assert.ok(
    lines.some((l) => /#1 Entrance: no word that its time on the call is over, 0\.1s after its clip was written; the next one goes$/.test(l)),
    lines.join("\n"),
  );
});

test("a spoken announcement is rendered at its turn: it keeps its place, however long the one before takes", async (t) => {
  const lines = quietLog(t);
  // Home Assistant renders the first message slower than the second.
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    if (req.url === "/api/tts_get_url") {
      const slow = (JSON.parse(body) as { message: string }).message === "slow";
      setTimeout(() => res.end(JSON.stringify({ path: `/api/tts_proxy/${slow ? "slow" : "fast"}.mp3` })), slow ? 150 : 0);
      return;
    }
    res.end(CLIP);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const { run } = standIns(t, WRITES_AT_ONCE);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const announcer = new Announcer({ ttsEngine: "tts.piper", maxSeconds: 20 }, { base, token: TOKEN }, run);
  const target = { name: "Entrance", fifo: "/tmp/f.pcm", start: () => true };
  assert.deepEqual(await Promise.all([announcer.announce(target, "slow"), announcer.announce(target, "fast")]), [true, true], lines.join("\n"));
  const order = (what: RegExp) => lines.filter((l) => what.test(l)).map((l) => /#(\d+)/.exec(l)?.[1]);
  assert.deepEqual(order(/TTS rendered/), ["1", "2"], "the second one is rendered once the first one is over");
  assert.deepEqual(order(/asked the helper for a call/), ["1", "2"]);
});

test(`at most ${MAX_WAITING} announcements wait behind the one playing; one more is dropped`, async (t) => {
  const lines = quietLog(t);
  const { run } = standIns(t, WRITES_AT_ONCE);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const { target, ends } = callsThatEnd(t);
  const inLine = Array.from({ length: MAX_WAITING + 1 }, (_, i) => announcer.announce(target, `https://example.org/${i + 1}.mp3`));
  assert.equal(await announcer.announce(target, "https://example.org/late.mp3"), false);
  const late = MAX_WAITING + 2;
  assert.ok(
    lines.some((l) => new RegExp(`#${late} Entrance: dropped, ${MAX_WAITING} announcements are waiting their turn already$`).test(l)),
    lines.join("\n"),
  );
  for (let i = 0; i <= MAX_WAITING; i++) {
    assert.equal(await inLine[i], true, lines.join("\n")); // its clip is in the pipe...
    ends[i](); // ...and has played: the next one's turn
  }
  assert.equal(ends.length, MAX_WAITING + 1, "the dropped one never asked for a call");
  // The line is empty again: the next one goes at once.
  assert.equal(await announcer.announce(target, "https://example.org/next.mp3"), true);
  assert.equal(ends.length, MAX_WAITING + 2);
});

test("announcements to different helpers do not wait for each other", async (t) => {
  quietLog(t);
  const { run } = standIns(t, WRITES_AT_ONCE);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const a = callsThatEnd(t, "/tmp/a.pcm");
  const b = callsThatEnd(t, "/tmp/b.pcm");
  assert.equal(await announcer.announce(a.target, "https://example.org/a.mp3"), true);
  // a's announcement is still on its call; b's goes all the same.
  assert.equal(await announcer.announce(b.target, "https://example.org/b.mp3"), true);
  assert.deepEqual([a.ends.length, b.ends.length], [1, 1]);
});

test("an announcement still waiting its turn is not started once the announcer stops", async (t) => {
  quietLog(t);
  const { run } = standIns(t, WRITES_AT_ONCE);
  const announcer = new Announcer({ maxSeconds: 20 }, NO_HA, run, LIMITS, FETCHED);
  const { target, ends } = callsThatEnd(t);
  assert.equal(await announcer.announce(target, "https://example.org/1.mp3"), true);
  const second = announcer.announce(target, "https://example.org/2.mp3");
  announcer.stop();
  ends[0]();
  assert.equal(await second, false);
  assert.equal(ends.length, 1, "no call was asked for it");
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

test("the real ffmpeg decodes a clip handed to it on standard input", { skip: !hasFfmpeg && "no ffmpeg here" }, async (t) => {
  const lines = quietLog(t);
  // One second of a 440 Hz tone as a 16 kHz mono WAV file: what a TTS engine may serve.
  const pcm = Buffer.alloc(16000 * 2);
  for (let i = 0; i < 16000; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16000)), i * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  const wav = Buffer.concat([header, pcm]);
  const server = createServer((req, res) =>
    req.url === "/api/tts_get_url" ? res.end(JSON.stringify({ path: "/api/tts_proxy/tone.wav" })) : res.end(wav),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), "announce-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "talk.pcm");
  const announcer = new Announcer({ ttsEngine: "tts.piper", maxSeconds: 30 }, { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: TOKEN });

  assert.equal(await announcer.announce({ name: "Entrance", fifo: out, start: () => true }, "Hello"), true, lines.join("\n"));

  // 0.4 s of lead-in and the second of tone, as 8 kHz 16-bit mono.
  assert.equal(statSync(out).size, (0.4 + 1) * 8000 * 2);
  assert.ok(lines.some((l) => /source: Input #0, wav, from 'pipe:0'/.test(l)), lines.join("\n"));
});


// ---- an audio URL, fetched ------------------------------------------------------------------------

test("an audio URL may not lead to this machine, to Home Assistant's own network or to no single host", () => {
  const refused = [
    "127.0.0.1", "127.255.255.254", "0.0.0.0", "169.254.169.254", "172.30.32.2", "172.30.33.17", "224.0.0.251",
    "255.255.255.255", "::1", "::", "::ffff:127.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "fe80::1", "ff02::1",
    "fd0c:ac1e:2100::2", "localhost", "", "not an address",
  ];
  for (const a of refused) assert.equal(refusedAddress(a), true, a);
  // Home Assistant itself, and the user's own network and the internet, are not.
  const allowed = ["172.30.32.1", "::ffff:172.30.32.1", "192.168.1.10", "10.0.0.5", "172.16.0.1", "100.64.0.1", "8.8.8.8", "2001:db8::1", "fd00::1"];
  for (const a of allowed) assert.equal(refusedAddress(a), false, a);
});

/** A web server for the fetch tests on `host`; `answer` answers a request, and every request is kept. */
async function webServer(t: TestContext, host: string, answer: (req: IncomingMessage, res: import("node:http").ServerResponse, port: number) => void) {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url} ${req.headers["user-agent"]}`);
    answer(req, res, (server.address() as AddressInfo).port);
  });
  await new Promise<void>((r) => server.listen(0, host, r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: (server.address() as AddressInfo).port, asked };
}

// The tests' servers are on this machine, which fetchAudio refuses: here 127.0.0.1 stands for the
// outside, and every other address (::1 among them) for the inside.
const outsideOnly = (address: string) => address !== "127.0.0.1";
const QUICK = { ...FETCH_LIMITS, timeoutMs: 2000 };

test("fetchAudio: the file, whole, after its redirects, each one's address checked where the connection is made", async (t) => {
  const file = Buffer.alloc(100000, 7);
  const outside = await webServer(t, "127.0.0.1", (req, res, port) => {
    if (req.url === "/a") return void res.writeHead(302, { Location: "/b" }).end();
    if (req.url === "/b") return void res.writeHead(301, { Location: `http://127.0.0.1:${port}/chime.mp3` }).end();
    if (req.url === "/chime.mp3") return void res.end(file);
    if (req.url === "/to-inside") return void res.writeHead(302, { Location: `http://[::1]:${inside.port}/x` }).end();
    if (req.url === "/to-a-name") return void res.writeHead(302, { Location: `http://localhost:${inside.port}/x` }).end();
    if (req.url === "/to-file") return void res.writeHead(302, { Location: "file:///etc/passwd" }).end();
    if (req.url === "/loop") return void res.writeHead(302, { Location: "/loop" }).end();
    res.writeHead(404).end();
  });
  const inside = await webServer(t, "::1", (_req, res) => res.end("an inside service"));
  const base = `http://127.0.0.1:${outside.port}`;
  const get = (path: string) => fetchAudio(base + path, QUICK, outsideOnly);

  assert.ok((await get("/a")).equals(file));
  assert.deepEqual(outside.asked, ["GET /a urmet-callme", "GET /b urmet-callme", "GET /chime.mp3 urmet-callme"]);
  await assert.rejects(get("/to-inside"), /::1 is an address of this machine/);
  // A name is connected to only at the addresses that pass: localhost's ::1 is left out, and its
  // 127.0.0.1 has no inside service on that port.
  await assert.rejects(get("/to-a-name"), (e: NodeJS.ErrnoException) => e.code === "ECONNREFUSED" || /is an address of this machine/.test(e.message));
  assert.deepEqual(inside.asked, [], "the inside service was never reached");
  await assert.rejects(get("/to-file"), /a redirect to file: is not followed/);
  await assert.rejects(get("/loop"), /more than 5 redirects/);
  await assert.rejects(get("/nothing-here"), /^Error: HTTP 404$/);
});

test("fetchAudio: an address of this machine is refused before anything is sent, written in any form", async (t) => {
  const inside = await webServer(t, "127.0.0.1", (_req, res) => res.end("an inside service"));
  for (const host of ["127.0.0.1", "0x7f.1", "2130706433", "127.1", "[::ffff:127.0.0.1]"])
    await assert.rejects(fetchAudio(`http://${host}:${inside.port}/x`, QUICK), /is an address of this machine/, host);
  await assert.rejects(fetchAudio(`http://localhost:${inside.port}/x`, QUICK), /localhost is an address of this machine/);
  assert.deepEqual(inside.asked, []);
});

test("fetchAudio: a file too big, one that grows too big, an empty one and one that does not come are refused", async (t) => {
  let hang: import("node:http").ServerResponse | undefined;
  t.after(() => hang?.destroy());
  const server = await webServer(t, "127.0.0.1", (req, res) => {
    if (req.url === "/big") return void res.writeHead(200, { "Content-Length": "2000" }).end(Buffer.alloc(2000));
    if (req.url === "/grows") {
      res.writeHead(200);
      res.write(Buffer.alloc(800));
      return void setTimeout(() => res.end(Buffer.alloc(800)), 20);
    }
    if (req.url === "/empty") return void res.end();
    hang = res; // never answers
  });
  const base = `http://127.0.0.1:${server.port}`;
  const small = { ...QUICK, maxBytes: 1000 };
  await assert.rejects(fetchAudio(`${base}/big`, small, outsideOnly), /more than 1000 B/);
  await assert.rejects(fetchAudio(`${base}/grows`, small, outsideOnly), /more than 1000 B/);
  await assert.rejects(fetchAudio(`${base}/empty`, QUICK, outsideOnly), /an empty file/);
  await assert.rejects(fetchAudio(`${base}/hangs`, { ...QUICK, timeoutMs: 200 }, outsideOnly), /not fetched within 0\.2s/);
});
