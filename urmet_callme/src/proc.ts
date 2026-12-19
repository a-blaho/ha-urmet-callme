// Child-process helpers shared by the services that supervise liblinphone helpers / go2rtc.
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { fitForLog, logger } from "./logger.js";

const log = logger("proc");

/** The slice of ChildProcess these helpers read: a test's fake child implements it too. */
export interface ChildLike {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  once(event: "exit", cb: () => void): unknown;
}

/** True while the child is running (spawned and not yet exited). */
export function isAlive<T extends ChildLike>(child?: T): child is T {
  return !!child && child.exitCode === null && child.signalCode === null;
}

/** Resolve true when the child exits, false if it is still running after `timeoutMs`. Used at
 *  shutdown so a helper that is sending its in-dialog BYE (recv/station do that on SIGTERM) gets
 *  to finish before the container is torn down -- otherwise the panel keeps the call "busy" until
 *  its own session timer. Resolves immediately for a child that already exited. */
export function waitForExit(
  child: ChildLike | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (!isAlive(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

const PENDING_MAX = 64 * 1024; // a "line" longer than this is left out

/** Pass a helper's own diagnostics (its stderr: liblinphone's warnings and errors) on to the
 *  add-on's log, in whole lines and fit for it (logger.ts). A helper that inherits the add-on's
 *  stderr writes past the one place that keeps the login address out of the log, and the name of
 *  the account it registers carries that address. Whole lines, because an address that the pipe
 *  cut in two would not be recognised; so a line too long to hold until its end is left out, all
 *  of it, and the log says so. */
export function relayToLog(
  from: NodeJS.ReadableStream | null | undefined,
  write: (text: string) => void = (text) => void process.stderr.write(text),
): void {
  if (!from) return;
  let pending = "";
  let skipping = false; // the rest of a line that is left out, up to its end
  from.setEncoding("utf8");
  from.on("data", (chunk: string) => {
    pending += chunk;
    if (skipping) {
      const nl = pending.indexOf("\n");
      pending = nl < 0 ? "" : pending.slice(nl + 1);
      if (nl < 0) return;
      skipping = false;
    }
    const end = pending.lastIndexOf("\n") + 1;
    if (end) {
      write(fitForLog(pending.slice(0, end)));
      pending = pending.slice(end);
    }
    if (pending.length > PENDING_MAX) {
      write(`(a line of more than ${PENDING_MAX} characters was left out)\n`);
      pending = "";
      skipping = true;
    }
  });
  from.on("end", () => {
    if (pending && !skipping) write(fitForLog(pending) + "\n");
    pending = "";
  });
}

/** The slice of ChildProcess `whenGone` reads. */
export interface StartedChild {
  readonly pid?: number;
  on(event: "exit", cb: (code: number | null) => void): unknown;
  on(event: "error", cb: (e: Error) => void): unknown;
}

/** Call `gone` when a helper is no longer there: it exited, or it could not be started at all,
 *  which ends in "error" and never in "exit". Of that error only the message is used. The error
 *  itself lists the helper's arguments, an account and its password, and so does Node's own report
 *  of an error that nobody listens for, which ends the add-on as well. An error of a helper that
 *  did start (a signal that could not be sent) is no end: it is only reported. */
export function whenGone(child: StartedChild, gone: (why: string) => void, report: (what: string) => void): void {
  child.on("exit", (code) => gone(`exited (code ${code})`));
  child.on("error", (e) => {
    if (child.pid === undefined) gone(`could not be started (${e.message})`);
    else report(e.message);
  });
}

/** The slice of a started media helper (recv, station) its service uses. Node's ChildProcess is one;
 *  a test's stand-in (streams, and an exit the test triggers) is another. */
export interface HelperChild extends ChildLike, StartedChild {
  stdin: { writable: boolean; write(s: string): unknown; end(): unknown } | null;
  stdout: { setEncoding(e: BufferEncoding): unknown; on(ev: "data", cb: (d: string) => void): unknown } | null;
  removeAllListeners(ev: string): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

/** Start a media helper. Its three streams are its whole contact with the control plane
 *  (helperProtocol.ts): commands on stdin; on stdout its machine lines among its own log lines, which
 *  the service reads and passes on; on stderr liblinphone's lines, passed on here. Both outputs go
 *  through the log's filter: a helper registers accounts whose names carry the login address.
 *  A command written while the helper goes (it has closed its stdin, or has died and Node has not
 *  seen it yet) fails on that stream with EPIPE, and an error that nobody listens for ends the
 *  add-on. So it is listened for: the helper's end is reported where it is watched (whenGone), and
 *  what waited on that command is told then. */
export function spawnHelper(command: string, args: string[], env: NodeJS.ProcessEnv): HelperChild {
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", (e) =>
    log.info(`${basename(command)}: a command was not delivered, the helper no longer reads them (${e.message})`),
  );
  relayToLog(child.stderr);
  return child;
}

/** A start that threw, in words fit for the log, and whether another try can go better. Node
 *  throws, where it reports a missing program as an "error" (whenGone), for an argument it cannot
 *  hand on: one that is no text, holds a NUL, or is as long as Linux takes for one or longer (128 KiB,
 *  E2BIG); a try with the same arguments fails the same way. Any other throw may pass later.
 *  proc.test.ts holds both against Node's own start. Only the code is shown: the message holds the
 *  argument, which is an account or its password. */
export function startFailure(e: unknown): { why: string; again: boolean } {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  const named = typeof code === "string" && code !== "";
  const values = named && (code.startsWith("ERR_INVALID_ARG") || code === "E2BIG");
  return { why: `could not be started (${named ? code : "error"})`, again: !values };
}

/** Names of environment variables that only the control plane has a use for: the secrets (the
 *  broker's address among them: it can hold a password), and the Supervisor's sockets, where a
 *  request needs no token at all (supervisor.ts). */
const KEPT_HERE = /TOKEN|PASSWORD|SECRET|^SUPERVISOR_SOCKET$|_API_SOCKET$|^CALLME_EMAIL$|^MQTT_USERNAME$|^MQTT_URL$/i;

/** The environment a child process is started with: this process's own, without what only the control
 *  plane needs, plus the child's own settings. A media helper, ffmpeg and go2rtc (whose API is open on
 *  the LAN) have no use for Home Assistant's token, the Supervisor's socket or a login: what a process
 *  does not hold it cannot give away, and a way to the Supervisor it is not told of it does not take
 *  by mistake. */
export function childEnv(own: NodeJS.ProcessEnv = {}, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(from)) if (!KEPT_HERE.test(name)) env[name] = value;
  return { ...env, ...own };
}

