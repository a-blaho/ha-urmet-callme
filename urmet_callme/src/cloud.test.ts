import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Cloud, LoginRefusedError } from "./cloud.js";
import { keepLoginOutOfLogs, setLevel } from "./logger.js";

const LOGIN = "/tool/index.php";
const WHY = "/tool/webapi/public/index.php/check_gdpr_27287";
const SIPDATA = "/tool/multiapi/private/userdata/callme-sdk/sipdata";

interface Sent {
  path: string;
  method: string;
  body: string;
  timed: boolean; // the request carries a time limit
}

/** A stand-in for the cloud: every request the client makes goes to `answer`. */
function cloudAnswering(t: TestContext, answer: (s: Sent) => Response) {
  const sent: Sent[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const s: Sent = {
      path: String(url).replace("https://www.cloud.urmet.com", ""),
      method: init?.method ?? "GET",
      body: String(init?.body ?? ""),
      timed: init?.signal instanceof AbortSignal,
    };
    sent.push(s);
    return answer(s);
  });
  return sent;
}

// What the real cloud answers: 200 and a session cookie to a login it lets in; a redirect, with a
// cookie all the same, to one it refuses.
const cookie = { "set-cookie": "PHPSESSID=abc; path=/" };
const letIn = () => new Response("<html>", { status: 200, headers: cookie });
const sentBack = () => new Response(null, { status: 302, headers: { ...cookie, location: "/tool" } });
const status = (n: number, body = "") => new Response(body, { status: n });
const why = (exitCode: unknown) => status(200, JSON.stringify({ exit_code: exitCode }));

/** The error a promise ends in (undefined if it does not). */
const failure = (p: Promise<unknown>): Promise<Error | undefined> =>
  p.then(
    () => undefined,
    (e: Error) => e,
  );

test("a login the cloud lets in: one request, with a time limit, and nobody is asked why", async (t) => {
  const sent = cloudAnswering(t, letIn);
  await new Cloud().login(" user@example.com ", " secret ");
  assert.deepEqual(
    sent.map((s) => [s.method, s.path, s.body]),
    [["POST", LOGIN, "httpd_username=user%40example.com&httpd_password=secret"]],
  );
  assert.ok(sent[0].timed);
});

test("a login the cloud refuses: it is asked why, as the app asks, and each of its three reasons is told apart", async (t) => {
  const reasons = [
    ["3", "invalid_credentials", /wrong email or password/],
    ["1", "account_not_enabled", /not active/],
    ["2", "account_pending_deletion", /being deleted/],
    [3, "invalid_credentials", /wrong email or password/], // the code as a number
  ] as const;
  for (const [code, reason, text] of reasons) {
    const sent = cloudAnswering(t, (s) => (s.path === WHY ? why(code) : sentBack()));
    const e = await failure(new Cloud().login(" user@example.com ", " wrong "));
    assert.ok(e instanceof LoginRefusedError, `exit_code ${code}`);
    assert.equal(e.reason, reason);
    assert.match(e.message, text);
    assert.deepEqual(
      sent.map((s) => [s.method, s.path, s.body]),
      [
        ["POST", LOGIN, "httpd_username=user%40example.com&httpd_password=wrong"],
        ["POST", WHY, "uname=user%40example.com&upsw=wrong"],
      ],
    );
    t.mock.restoreAll();
  }
});

test("a failed login the cloud gives no known reason for stays an error that may pass", async (t) => {
  const answers: [string, () => Response][] = [
    ["a code the app does not know", () => why("0")],
    ["no code", () => status(200, "{}")],
    ["a name every object has", () => why("constructor")],
    ["not JSON", () => status(200, "<html>login</html>")],
    ["null", () => status(200, "null")],
    ["a server error", () => status(500, "oops")],
  ];
  for (const [what, answer] of answers) {
    cloudAnswering(t, (s) => (s.path === WHY ? answer() : status(403)));
    const e = await failure(new Cloud().login("user@example.com", "secret"));
    assert.ok(e && !(e instanceof LoginRefusedError), what);
    assert.equal(e.message, "login HTTP 403", what);
    t.mock.restoreAll();
  }
  // ...and when the question itself gets no answer
  cloudAnswering(t, (s) => {
    if (s.path === WHY) throw new TypeError("fetch failed");
    return status(401);
  });
  const e = await failure(new Cloud().login("user@example.com", "secret"));
  assert.ok(e && !(e instanceof LoginRefusedError));
  assert.equal(e.message, "login HTTP 401");
});

test("a redirect the cloud gives no reason for is not a failed login yet: the next request will tell", async (t) => {
  const sent = cloudAnswering(t, (s) => (s.path === WHY ? why("0") : sentBack()));
  await new Cloud().login("user@example.com", "secret");
  assert.deepEqual(sent.map((s) => s.path), [LOGIN, WHY]);
});

test("a server error at login is not a refusal: the cloud is not even asked", async (t) => {
  // What the cloud would say meanwhile does not count: on 2026-11-05 a correct login got HTTP 500.
  const sent = cloudAnswering(t, (s) => (s.path === WHY ? why("3") : status(500)));
  const e = await failure(new Cloud().login("user@example.com", "secret"));
  assert.ok(e && !(e instanceof LoginRefusedError));
  assert.equal(e.message, "login HTTP 500");
  assert.deepEqual(sent.map((s) => s.path), [LOGIN]);
});

test("a cloud that cannot be reached: the error says what failed, not just that fetch did", async (t) => {
  cloudAnswering(t, () => {
    throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND www.cloud.urmet.com") });
  });
  let e = await failure(new Cloud().login("user@example.com", "secret"));
  assert.ok(e && !(e instanceof LoginRefusedError));
  assert.equal(e.message, "cannot reach the Urmet cloud (getaddrinfo ENOTFOUND www.cloud.urmet.com)");
  t.mock.restoreAll();

  // several addresses tried: the cause has a code and no message
  cloudAnswering(t, () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error(""), { code: "ETIMEDOUT" }) });
  });
  e = await failure(new Cloud().getMyDevices());
  assert.equal(e?.message, "cannot reach the Urmet cloud (ETIMEDOUT)");
  t.mock.restoreAll();

  // the request's own time limit
  cloudAnswering(t, () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  });
  e = await failure(new Cloud().login("user@example.com", "secret"));
  assert.equal(e?.message, "cannot reach the Urmet cloud (no answer within 20 s)");
});

test("a refused login is sent once: no second try, and the session is not even asked for", async (t) => {
  const sent = cloudAnswering(t, (s) => (s.path === WHY ? why("3") : sentBack()));
  const e = await failure(new Cloud().loginAndSipAccount("user@example.com", "wrong"));
  assert.ok(e instanceof LoginRefusedError);
  assert.deepEqual(sent.map((s) => s.path), [LOGIN, WHY]);
});

/** loginAndSipAccount against a cloud that never gives a session: every request after a login is
 *  sent back to the login page, three times over (the waits of 1 s and 2 s are stepped through). */
async function neverASession(t: TestContext, login: () => Response, exitCode = "0") {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = cloudAnswering(t, (s) => (s.path === LOGIN ? login() : s.path === WHY ? why(exitCode) : status(302)));
  const outcome = failure(new Cloud().loginAndSipAccount("user@example.com", "secret"));
  const settle = () => new Promise<void>((r) => setImmediate(r));
  for (const ms of [1000, 2000]) {
    await settle();
    t.mock.timers.tick(ms);
  }
  return { e: await outcome, paths: sent.map((s) => s.path) };
}

test("let in three times and never given a session: the cloud is asked whether it refuses the account", async (t) => {
  // A refusal answered with 200 at the login (not seen, not ruled out) must not be tried for ever.
  const { e, paths } = await neverASession(t, letIn, "3");
  assert.ok(e instanceof LoginRefusedError);
  assert.equal(e.reason, "invalid_credentials");
  assert.deepEqual(paths, [LOGIN, SIPDATA, LOGIN, SIPDATA, LOGIN, SIPDATA, WHY]);
});

test("...and when it does not, the failure is the session's, which may pass", async (t) => {
  const { e, paths } = await neverASession(t, letIn);
  assert.ok(e && !(e instanceof LoginRefusedError));
  assert.equal(e.message, "sipdata HTTP 302");
  assert.deepEqual(paths, [LOGIN, SIPDATA, LOGIN, SIPDATA, LOGIN, SIPDATA, WHY]);
});

test("...the same when each login was a redirect the cloud gave no reason for: it is not asked a fourth time", async (t) => {
  const { e, paths } = await neverASession(t, sentBack);
  assert.ok(e && !(e instanceof LoginRefusedError));
  assert.equal(e.message, "sipdata HTTP 302");
  assert.deepEqual(paths, [LOGIN, WHY, SIPDATA, LOGIN, WHY, SIPDATA, LOGIN, WHY, SIPDATA]);
});

// ---- what the log has of an account ------------------------------------------------------------

/** What the add-on writes to its log during the test, a line per entry. */
function logLines(t: TestContext): string[] {
  const lines: string[] = [];
  for (const out of ["log", "warn", "error"] as const)
    t.mock.method(console, out, (line: string) => void lines.push(line));
  return lines;
}

test("creating the camera's account: the password goes to the cloud and not to the log, the name to both, in the log without the address", async (t) => {
  const lines = logLines(t);
  setLevel("debug"); // the level a log is asked for in a report
  keepLoginOutOfLogs("Jana.Novakova@example.org"); // as the add-on does at its start
  t.after(() => {
    setLevel("info");
    keepLoginOutOfLogs("");
  });
  const sent = cloudAnswering(t, () => status(200));
  const account = await new Cloud().createUniqueSipAccount("Jana.Novakova@example.org", "sip.urmet.com");

  // What the cloud is asked is the app's request: name, realm and password in the path.
  assert.match(account.username, /^cfwunique_Jana_Novakova_example_org_\d{15}$/);
  assert.equal(account.realm, "sip.urmet.com");
  assert.deepEqual(
    sent.map((s) => `${s.method} ${s.path}`),
    [`POST /tool/callmeapi/private/create_sip_account_no_mail_confirm/${account.username}/sip.urmet.com/${account.password}`],
  );

  // What the log has of it.
  const all = lines.join("\n");
  assert.ok(account.password.length >= 32 && !all.includes(account.password), "no line has the password");
  assert.doesNotMatch(all, /novakova/i, "nor the address, in the account's name either");
  assert.ok(!all.includes(account.username.slice(-15)), "nor the account's name: it is what it takes to call it");
  assert.ok(
    lines.some((l) =>
      l.endsWith(`POST /tool/callmeapi/private/create_sip_account_no_mail_confirm/<camera account>/sip.urmet.com/<password> -> 200`),
    ),
    "the request is in the debug log, without them",
  );
  assert.ok(lines.some((l) => l.endsWith(`created unique SIP account <camera account>`)));
});
