// Urmet cloud HTTP: login (cookie session), fetch+decrypt SIP account, get_my_devices.
// A login can fail in two ways that must not be mixed up. The cloud can refuse it (LoginRefusedError:
// wrong credentials, an account that is not active or is being deleted), which only the user can
// change; or it cannot be reached, or answers with a server error, which may pass by itself.
import { randomUUID } from "node:crypto";
import { keepAccountOutOfLogs, logger } from "./logger.js";
import { decrypt } from "./urmetCrypto.js";

const log = logger("cloud");

const BASE = "https://www.cloud.urmet.com";
const LOGIN = "/tool/index.php";
const LOGIN_REFUSAL = "/tool/webapi/public/index.php/check_gdpr_27287";
// The app's HTTP client gives a request 20 s (OkHTTPClient.java:58). Without a limit of our own a
// cloud that accepts the connection and then says nothing holds a request for minutes.
const REQUEST_TIMEOUT_MS = 20000;
const SIPDATA = "/tool/multiapi/private/userdata/callme-sdk/sipdata";
const GMD = "/tool/callmeapi/private/get_my_devices";

export interface InstanceAccount {
  username: string;
  password: string;
  realm: string;
}

export interface PlaceData {
  channel_number: string;
  channel_id: string; // INCOMING username
  credentials: string; // INCOMING password (token password)
  out_credentials_username: string; // OUTGOING (gateway-query target)
  out_credentials_password?: string; // OUTGOING password (authenticates the OUTGOING leg)
  uid_type?: string; // raw device MODEL code (e.g. "1060" = IPERCOM, "1760/16" = 2Voice), not a group name
  device_uid?: string;
  Mac_Address?: string;
  device_name?: string; // installation name
  relation_name?: string; // user's own label for the place; preferred for display
  // Channel flags bitmask (the app's FlagsHandler): bit 0 = MAIN_POWER_SUPPLY_DOWN (the app then marks
  // the place unavailable and strips its calls), bit 1 = JOIN_ONLY_BY_TOKEN, bit 2 = JOIN_DISABLED.
  flags?: number | string;
}

/** True when the cloud flags the place's main power supply as down (bit 0 of `flags`). */
export function isPowerDown(d: PlaceData): boolean {
  const n = typeof d.flags === "string" ? parseInt(d.flags, 10) : d.flags;
  return !!n && Number.isFinite(n) && (n & 1) === 1;
}
// A `credentials` / `out_credentials_password` value of "*" is the cloud's placeholder for
// "no such account" - treat it as absent, never as a real password.
export const NO_ACCOUNT = "*";

// Render a get_my_devices entry SAFE to log or share when diagnosing a device. Secrets/identifiers
// are masked to `<str:N>` (a field's presence and length are shown, not its value); only the
// non-sensitive TYPE fields needed for family detection are shown in the clear. Recurses into nested
// objects/arrays so the full structure is visible.
const SHAPE_SAFE_KEYS = new Set([
  "uid_type",
  "call_type",
  "vds_types",
  "device_type",
  "type",
]);
function redactShape(v: unknown, key = ""): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string")
    return SHAPE_SAFE_KEYS.has(key) ? v : `<str:${v.length}>`;
  if (Array.isArray(v)) return v.map((x) => redactShape(x, key));
  if (typeof v === "object")
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, val]) => [
        k,
        redactShape(val, k),
      ]),
    );
  return `<${typeof v}>`;
}

/** Why the cloud does not let an account in. The app asks it after a login that failed and shows its
 *  user one of these three (Authenticator.java:38); so do we. */
export type LoginRefusal = "invalid_credentials" | "account_not_enabled" | "account_pending_deletion";

// The cloud's `exit_code` for each of them.
const REFUSAL_BY_CODE = new Map<string, LoginRefusal>([
  ["1", "account_not_enabled"],
  ["2", "account_pending_deletion"],
  ["3", "invalid_credentials"],
]);

const REFUSAL_TEXT: Record<LoginRefusal, string> = {
  invalid_credentials: "wrong email or password",
  account_not_enabled: "the account is not active",
  account_pending_deletion: "the account is being deleted",
};

/** The cloud answered the login and said no, and said why. Trying again changes nothing, and a
 *  password that is wrong should not be sent over and over: this is for the user to put right. Any
 *  other way a login fails is an ordinary Error. */
export class LoginRefusedError extends Error {
  constructor(readonly reason: LoginRefusal) {
    super(`the Urmet cloud refuses the login: ${REFUSAL_TEXT[reason]}`);
    this.name = "LoginRefusedError";
  }
}

/** What a fetch that got no response failed on. Node says only "fetch failed" and keeps the reason
 *  (no name resolution, connection refused, timed out) in the error's cause. */
function unreachableWhy(e: unknown): string {
  const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (err?.name === "TimeoutError") return `no answer within ${REQUEST_TIMEOUT_MS / 1000} s`;
  return err?.cause?.message || err?.cause?.code || err?.message || String(e);
}

export class Cloud {
  private cookie = "";

  /** One request to the cloud. `shown` is the request as the log may have it: the path, except for
   *  the one request whose path carries a password (`createUniqueSipAccount`). */
  private async req(path: string, init: RequestInit = {}, shown = path): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("User-Agent", "UrmetCallForwarding-Android");
    if (this.cookie) headers.set("Cookie", this.cookie);
    let res: Response;
    try {
      res = await fetch(BASE + path, {
        ...init,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      throw new Error(`cannot reach the Urmet cloud (${unreachableWhy(e)})`);
    }
    log.debug(`${init.method || "GET"} ${shown} -> ${res.status}`);
    const setCookie = (res.headers as any).getSetCookie?.() as
      | string[]
      | undefined;
    if (setCookie?.length) {
      const jar = setCookie.map((c) => c.split(";")[0]);
      this.cookie = jar.join("; ");
    }
    return res;
  }

  /** Resolves with the status the login passed with: 200, or 302 when the cloud redirected it and
   *  named no reason for a refusal. */
  async login(email: string, password: string): Promise<number> {
    const body = new URLSearchParams({
      httpd_username: email.trim(),
      httpd_password: password.trim(), // both fields are trimmed before submit
    });
    const res = await this.req(LOGIN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    // What the cloud answers, as measured: 200 to a login it lets in (every login in five weeks of
    // a real account's log), a redirect to one it refuses (302, for an account that does not exist,
    // 2026-12-09). The app takes 200 alone for a login that worked and at anything else asks the
    // cloud why (Authenticator.java:83, :89); so do we. Only the cloud's reason makes a refusal. A
    // server error is none, whatever the cloud would say while it is failing, so it is not asked
    // then (a correct login got HTTP 500 on 2026-11-05).
    if (res.status !== 200) {
      if (res.status < 500) {
        const reason = await this.loginRefusal(email, password);
        if (reason) throw new LoginRefusedError(reason);
      }
      // A redirect the cloud gives no reason for is left to the next request to judge, as it always
      // was here (loginAndSipAccount); any other status is a failed login, of the kind that may pass.
      if (res.status !== 302) throw new Error(`login HTTP ${res.status}`);
    }
    if (!this.cookie) throw new Error("login returned no session cookie");
    return res.status;
  }

  /** Ask the cloud why it refuses a login, as the app does after one that failed
   *  (Authenticator.java:106): the same two values under other names, answered with an `exit_code`.
   *  Undefined when it names none of the reasons the app knows, or does not answer: the failure then
   *  stays what it was, an error that may pass. */
  private async loginRefusal(email: string, password: string): Promise<LoginRefusal | undefined> {
    try {
      const res = await this.req(LOGIN_REFUSAL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ uname: email.trim(), upsw: password.trim() }),
      });
      const answer = JSON.parse(await res.text()) as { exit_code?: unknown } | null;
      return REFUSAL_BY_CODE.get(String(answer?.exit_code));
    } catch (e) {
      log.debug(`the cloud gave no reason for the failed login: ${(e as Error).message}`);
      return undefined;
    }
  }

  async sipAccount(): Promise<InstanceAccount> {
    const res = await this.req(SIPDATA);
    if (res.status !== 200) throw new Error(`sipdata HTTP ${res.status}`);
    const b64 = (await res.text()).replace(/\s+/g, "");
    const plain = decrypt(Buffer.from(b64, "base64")).toString("utf-8");
    const obj = JSON.parse(plain);
    // Credential precedence: use the EXISTING account only when currentSipCredentialsType ==
    // "TYPE_EXISTING" AND it's present; otherwise the autogenerated one. Always preferring
    // autogenerated would register the WRONG SIP identity for an account in existing-credentials mode.
    const order =
      obj.currentSipCredentialsType === "TYPE_EXISTING"
        ? ["existingSipCredentials", "autogeneratedSipCredentials"]
        : ["autogeneratedSipCredentials", "existingSipCredentials"];
    for (const k of order) {
      const acc = obj[k];
      if (acc?.username && acc?.password) {
        return {
          username: acc.username,
          password: acc.password,
          realm: acc.realm,
        };
      }
    }
    throw new Error("no usable SIP credentials in sipdata");
  }

  /** Log in, then fetch the SIP account, retrying a TRANSIENT sipdata redirect. Right after a
   *  (re)install the sipdata GET can 302 to the login page because the freshly-set session cookie
   *  hasn't taken yet; that used to be a fatal `sipdata HTTP 302`. Re-log in (fresh cookie) and retry
   *  a couple of times with a short backoff. A real failure (a login the cloud refuses, or a
   *  non-redirect sipdata error) is not retried. Still sent back to the login page after the last
   *  try, the cloud is asked whether it is the account it refuses, unless login() has asked it
   *  already: we do not follow redirects as the app does, so a refusal the cloud answered with 200
   *  would otherwise pass for a session that is slow to start, and be tried for ever. */
  async loginAndSipAccount(
    email: string,
    password: string,
  ): Promise<InstanceAccount> {
    const attempts = 3;
    for (let attempt = 1; ; attempt++) {
      let passedWith = 0; // the status this try's login passed with
      try {
        passedWith = await this.login(email, password);
        return await this.sipAccount();
      } catch (e) {
        const msg = (e as Error).message || "";
        const transient = /sipdata HTTP 3\d\d/.test(msg); // a redirect = session not ready yet
        if (!transient) throw e;
        if (attempt >= attempts) {
          const reason = passedWith === 200 ? await this.loginRefusal(email, password) : undefined;
          throw reason ? new LoginRefusedError(reason) : e;
        }
        log.warn(
          `${msg}; session not ready, re-logging in and retrying (attempt ${attempt}/${attempts - 1})`,
        );
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }

  /** Create a DEDICATED per-instance SIP account on the cloud: username
   *  `cfwunique_<email>_<expiry-ts>`, random password. Using a dedicated account (not the shared
   *  autogenerated one, which the phone also registers) gives a clean single registration -
   *  required for the panel to stream video. */
  async createUniqueSipAccount(
    email: string,
    realm: string,
  ): Promise<InstanceAccount> {
    const user = email.trim().replace(/[^a-zA-Z0-9]/g, "_");
    const d = new Date(Date.now() + 180 * 24 * 3600 * 1000); // expiry encoded in the name
    const p = (n: number, l = 2) => String(n).padStart(l, "0");
    const ts =
      p(d.getFullYear() % 100) +
      p(d.getMonth() + 1) +
      p(d.getDate()) +
      p(d.getHours()) +
      p(d.getMinutes()) +
      p(d.getSeconds()) +
      p(d.getMilliseconds(), 3);
    const username = `cfwunique_${user}_${ts}`;
    keepAccountOutOfLogs(username, "<camera account>"); // before the request: its path has the name
    const password = randomUUID();
    // The API takes the new account's password in the path; the log gets the request without it.
    const create = `/tool/callmeapi/private/create_sip_account_no_mail_confirm/${username}/${realm}`;
    const res = await this.req(`${create}/${password}`, { method: "POST", body: "" }, `${create}/<password>`);
    if (res.status !== 200)
      throw new Error(`create_sip_account HTTP ${res.status}`);
    log.info(`created unique SIP account ${username}`);
    return { username, password, realm };
  }

  async getMyDevices(): Promise<PlaceData[]> {
    const res = await this.req(
      `${GMD}?pn-type=android&pn-token=no_android_push_token`,
    );
    if (res.status !== 200)
      throw new Error(`get_my_devices HTTP ${res.status}`);
    const json = (await res.json()) as {
      data?: PlaceData[];
    } & Record<string, unknown>;
    const data = json.data ?? [];
    // At debug level, log each device's REDACTED shape so the get_my_devices field structure for a
    // given device can be inspected safely (secrets masked).
    for (const dev of data) {
      log.debug(`device shape (redacted): ${JSON.stringify(redactShape(dev))}`);
    }
    // Diagnostic for accounts that yield NO places (unsupported model, or devices under a different
    // envelope key): the per-device log above prints nothing when data[] is empty, so dump the whole
    // response shape (redacted) + its top-level keys. This is how we learn where a model like the
    // 1722/58A puts its devices, without exposing any secrets. Ask the user for these two lines.
    if (!data.length) {
      log.debug(
        `get_my_devices returned no data[]; top-level keys: [${Object.keys(json).join(", ")}]`,
      );
      log.debug(
        `get_my_devices response (redacted): ${JSON.stringify(redactShape(json))}`,
      );
    }
    return data;
  }
}
