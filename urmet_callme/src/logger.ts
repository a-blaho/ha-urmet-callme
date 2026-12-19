// Tiny leveled logger. Level set once from config (log_level). Tagged, timestamped.
//
// The log is what people post when they report a problem (DOCS.md asks for it, at debug level), so
// some things are kept out of it here, where every line passes. The login address: that cannot be
// left to the lines themselves, as the accounts the add-on creates on the cloud carry the address in
// their names (`cfwunique_<address>_<expiry>`, cloud.ts), and those names are in requests, replies
// and SIP messages that the log shows on purpose. The SIP accounts' names, for the same reason: a
// name is what it takes to send the account a message or to call it, which is half of being its
// station or ringing as its door (the other half is Urmet's server, which checks who calls). A
// password is another matter: nothing here would catch one, so no line is ever handed a password, a
// part of one, or a token made from one.
import { isIPv6 } from "node:net";
import { format } from "node:util";

export type Level = "debug" | "info" | "warn" | "error";
const RANK: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};
let threshold = RANK.info;

export function setLevel(l?: string): void {
  const k = (l || "").toLowerCase() as Level;
  if (k in RANK) threshold = RANK[k];
}

/** True at `log_level: debug`; the media helpers get their own trace switch from it. */
export function isDebug(): boolean {
  return threshold <= RANK.debug;
}

let login: RegExp | undefined;

/** What stands in a line where the login address was. */
export const LOGIN_HIDDEN = "<login>";

/** Keep the login address out of every line from now on: itself, and in the forms it travels in.
 *  An account's name has it with every character that is not a letter or a digit replaced by "_";
 *  a form has those characters percent-encoded. So what is looked for is the address's runs of
 *  letters and digits, in their order, with anything of that kind between them. A login of a single
 *  run is no address and is left alone: masking a plain word wherever it stands would point at it. */
export function keepLoginOutOfLogs(address: string): void {
  const runs = address.match(/[a-z0-9]+/gi) ?? [];
  login = runs.length > 1 ? new RegExp(runs.join("(?:%[0-9a-f]{2}|[^a-z0-9\\s])+"), "gi") : undefined;
}

// The add-on's SIP accounts, by name, with what stands in a line where the name was: the names the
// pattern holds, and the latest of those it has no room for (see keepAccountOutOfLogs).
const accounts = new Map<string, string>();
let accountNames: RegExp | undefined;
let accountLabels: string[] = [];
let asWritten: Array<[name: string, label: string]> = [];
// How many names each label has stood for: the next one gets the next number.
const labelled = new Map<string, number>();

/** A station's account is its MAC (00_1E_E0_03_38_F8), which travels written in other ways too: with
 *  colons in a `mac` header, without separators at the end of an instance id. */
const MAC_NAME = /^(?:[0-9a-f]{2}[_:-]?){5}[0-9a-f]{2}$/i;
const pattern = (n: string) =>
  MAC_NAME.test(n) ? n.replace(/[_:-]/g, "").match(/../g)!.join("[_:-]?") : n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** How many names the pattern holds, and how long one of them may be. A real installation has a few
 *  dozen, none longer than the cloud's own (`cfwunique_<address>_<expiry>`, an address being at most
 *  254 characters); but a MESSAGE can name one (an introduction's `mac`, taken as the station as the
 *  app takes it: stationDiscovery.ts), as long as the message and as many as are sent. In Node 22 a
 *  pattern of 1000 names takes 4 ms a line and one of 3000, 44 ms; and V8 refuses patterns past
 *  limits of its own (`Regular expression too large`; one name of 50000 characters beside two of the
 *  add-on's was refused): that throw ended the add-on wherever a line was being written, and at
 *  every start for a station, whose name is kept (stationDiscovery.ts). */
const PATTERN_NAMES = 256;
const PATTERN_NAME_LENGTH = 512;
/** How many of the names the pattern does not hold are kept out of the log: the latest, replaced as
 *  they are written. */
const AS_WRITTEN = 8;

/** Keep a SIP account's name out of every line from now on; `label` stands where it was (as
 *  `<camera account>`). A name of fewer than 6 characters is no account the cloud makes, and masking
 *  a short word wherever it stands would point at it. A name kept already keeps its first label, and
 *  a second name with the same label gets it numbered (`<… 2>`): a log still shows that a station
 *  was replaced, or that two places' accounts differ. A name the pattern has no room for (too long,
 *  one too many, or one V8 refuses) is replaced as it is written, and only the latest AS_WRITTEN of
 *  those are; nothing here throws. */
export function keepAccountOutOfLogs(name: string, label: string): void {
  if (name.length < 6 || accounts.has(name) || asWritten.some(([n]) => n === name)) return;
  const count = (labelled.get(label) ?? 0) + 1;
  labelled.set(label, count);
  const shown = count === 1 ? label : label.replace(/>?$/, ` ${count}>`);
  if (accounts.size < PATTERN_NAMES && name.length <= PATTERN_NAME_LENGTH) {
    // The longest first: an account whose name holds another's is replaced whole.
    const names = [...accounts.keys(), name].sort((a, b) => b.length - a.length);
    try {
      accountNames = new RegExp(`(?<![a-z0-9])(?:${names.map((n) => `(${pattern(n)})`).join("|")})(?![a-z0-9])`, "gi");
      accounts.set(name, shown);
      accountLabels = names.map((n) => accounts.get(n)!);
      return;
    } catch {
      // refused by V8 (see PATTERN_NAMES): replaced as written, below
    }
  }
  asWritten = [[name, shown] as [string, string], ...asWritten].slice(0, AS_WRITTEN);
}

/** An Ipercom place's gateway, where its requests go: the place names it in its answer to
 *  `get_gateway_sip_address_req` (`sip_address`, as `user@host` or `sip:user@host`), and that answer
 *  is written at `debug` before the add-on has read it. So a name in that field is replaced in the
 *  line that has it, wherever it stands there (the answer's From is the gateway), and ipercom.ts
 *  keeps it out of the log from then on, once it has read the answer. It is not kept here: any
 *  MESSAGE can have the field, as many as are sent, and names kept from it took the room of the
 *  add-on's own (PATTERN_NAMES), whose latest went into the log once more of them came. A value cut
 *  short (a body shown in part) is replaced all the same, where it stands. */
export const GATEWAY_LABEL = "<gateway account>";
// The look-ahead before the scheme: an optional scheme in front of it would give a label way.
const GATEWAY_FIELD = /("sip_address"\s*:\s*"(?!(?:sips?:)?<)(?:sips?:)?)([^"@\s]+)/gi;

/** What stands in a line where an address on the internet was, and where a push token was. */
export const PUBLIC_ADDRESS_HIDDEN = "<public address>";
export const PUSH_TOKEN_HIDDEN = "<push token>";

// The registrar's replies, which a debug log shows whole, name the public address it sees this
// add-on at (Via received=, our own Contact) and list every phone signed in to the account, with
// the address it registered from and the token its push service wakes it with. None of that may
// go out with a posted log: an address on the internet locates a home, a token names a phone.
//
// An IPv4 address standing alone, not a piece of a longer dotted number (a version, an OID).
const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\.?\d)/g;
// A global unicast IPv6 address (2000::/3) in any of its written forms: its first group always has
// four digits, which a clock's 20:13:00 and a hardware address do not. A port written right after
// it, without the brackets (`addr:40000`, as liblinphone writes a stream's address), is kept: on
// its own it locates nothing, and its colon would otherwise keep the address from being matched.
const IPV6 = /(?<![\da-f:])[23][\da-f]{3}(?::[\da-f]{0,4}){2,7}(?::(\d{1,5}))?(?![\da-f:])/gi;
// An IPv4 address written as an IPv6 one in hexadecimal (::ffff:cb00:7107 is 203.0.113.7), as some
// software writes what a dual-stack socket gives it: judged by the IPv4 rules (locatesNothing). The
// dotted form, ::ffff:203.0.113.7, is the IPv4 pattern's. Only a whole address is one (isIPv6, on
// what precedes the two groups); a port written right after it is kept, as above.
const MAPPED_IPV4 = /(?<![\da-f:])([0:]*:ffff:)([\da-f]{1,4}):([\da-f]{1,4})(?::(\d{1,5}))?(?![\da-f:.])/gi;
// A push token: RFC 8599's pn-prid, and pn-tok, the older Linphone form. The add-on registers for
// no push, so every one in a line is a phone's.
const PUSH_TOKEN = /(pn-(?:prid|tok)=)[^;>,\s"]+/gi;

/** An IPv4 address that locates nothing: a private network's (RFC 1918, and the carriers' shared
 *  100.64.0.0/10), this machine's, a link's, or no single host's (0/8, multicast and above). */
function locatesNothing(a: number, b: number): boolean {
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    a >= 224 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** `text` as it may be written to the log. Everything written passes through here: the lines of
 *  the logger below, and the helpers' own lines, which are passed on as they come (proc.ts). It
 *  keeps no SIP account's name and no login (above), no address on the internet and no push token.
 *  An address on the user's own network stays: it locates nothing, and a problem there is read
 *  from it. */
export function fitForLog(text: string): string {
  // A gateway's name in a `sip_address` field, whole (what follows it ends it), and long enough to
  // be an account's (keepAccountOutOfLogs): replaced in this line only (GATEWAY_FIELD).
  const fieldNames: string[] = [];
  for (const m of text.matchAll(GATEWAY_FIELD)) {
    const after = text[m.index + m[0].length];
    if ((after === "@" || after === '"') && m[2].length >= 6) fieldNames.push(m[2]);
  }
  let named = text;
  for (const [name, shown] of asWritten) named = named.split(name).join(shown); // first: a long one whole
  if (accountNames)
    named = named.replace(accountNames, (...m: unknown[]) => accountLabels[(m.slice(1, 1 + accountLabels.length) as (string | undefined)[]).findIndex((g) => g !== undefined)]);
  // After the names kept, whose labels a gateway kept by ipercom.ts keeps; the longest first.
  for (const name of fieldNames.sort((a, b) => b.length - a.length)) named = named.split(name).join(GATEWAY_LABEL);
  return (login ? named.replace(login, LOGIN_HIDDEN) : named)
    .replace(GATEWAY_FIELD, `$1${GATEWAY_LABEL}`) // what the names above leave: cut short, or short
    .replace(PUSH_TOKEN, `$1${PUSH_TOKEN_HIDDEN}`)
    .replace(IPV4, (ip: string, a: string, b: string, c: string, d: string) => {
      const noAddress = [a, b, c, d].some((n) => Number(n) > 255);
      return noAddress || locatesNothing(Number(a), Number(b)) ? ip : PUBLIC_ADDRESS_HIDDEN;
    })
    .replace(MAPPED_IPV4, (text: string, head: string, high: string, low: string, port?: string) => {
      if (!isIPv6(`${head}${high}:${low}`)) return text;
      const v4 = parseInt(high, 16);
      return locatesNothing(v4 >> 8, v4 & 0xff) ? text : PUBLIC_ADDRESS_HIDDEN + (port ? `:${port}` : "");
    })
    .replace(IPV6, (_address: string, port?: string) => PUBLIC_ADDRESS_HIDDEN + (port ? `:${port}` : ""));
}

function emit(level: Level, tag: string, args: unknown[]): void {
  if (RANK[level] < threshold) return;
  // The whole line first, then the filter: an argument can be an object or an error, and the
  // address can sit anywhere in what becomes of it.
  const line = fitForLog(format(`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${tag}]`, ...args));
  const write =
    level === "error"
      ? console.error
      : level === "warn"
        ? console.warn
        : console.log;
  write(line);
}

export interface Log {
  debug: (...a: unknown[]) => void;
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
}

export function logger(tag: string): Log {
  return {
    debug: (...a) => emit("debug", tag, a),
    info: (...a) => emit("info", tag, a),
    warn: (...a) => emit("warn", tag, a),
    error: (...a) => emit("error", tag, a),
  };
}
