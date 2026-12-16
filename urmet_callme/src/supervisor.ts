// The Supervisor, as this add-on reaches it: its API, Home Assistant's API behind it (a spoken
// announcement's clip, announce.ts), and the one thing the start asks it for, the MQTT broker.
//
// How: since 2026.11.1 the Supervisor listens on a socket of its own for each add-on and names it in
// SUPERVISOR_SOCKET (/run/supervisor/api/supervisor.sock). A request there carries no token: the
// socket says who is asking. The way before it, `http://supervisor` with SUPERVISOR_TOKEN, still
// works and is on its way out: the Supervisor logs every add-on that uses it (a local one gets a
// Repairs entry), is to stop handing out the token by default, and then to drop the way. So the
// socket is used wherever it is offered, and the token only where it is not (an older Supervisor, or
// an add-on whose slug is too long for a socket path). One or the other, never one after the other:
// a socket that is offered and does not answer is a fault of the Supervisor's, and the log says it.
//
// The broker: config.yaml asks for the MQTT service (`services: mqtt:need`), and the Supervisor hands
// over the broker that registered itself for it; the Mosquitto broker add-on does that at every
// start of its own. The Supervisor can have none: Mosquitto not installed or not started yet, or its
// registration gone (after the Supervisor updated itself to 2026.12.2 it had none, with Mosquitto
// running all along, and every add-on that started from then on got no broker until Mosquitto was
// restarted). An add-on that went on without one would expose nothing and say nothing about why, so
// the start asks until it gets one (index.ts), and the log and the panel say what the answer was.
import { request } from "node:http";
import { Readable } from "node:stream";
import type { Env } from "./config.js";

/** Where an API is, and how a request to it says who is asking. */
export type ApiEndpoint =
  /** A socket of the Supervisor's, which identifies the caller; `prefix` leads every path. */
  | { socket: string; prefix: string }
  /** A URL, with a bearer token. */
  | { base: string; token: string };

/** The Supervisor's API, the way the Supervisor offers it to this add-on; none outside Home
 *  Assistant. */
export function supervisorApi(env: Env = process.env): ApiEndpoint | undefined {
  if (env.SUPERVISOR_SOCKET) return { socket: env.SUPERVISOR_SOCKET, prefix: "" };
  if (env.SUPERVISOR_TOKEN) return { base: "http://supervisor", token: env.SUPERVISOR_TOKEN };
  return undefined;
}

/** Home Assistant's API (config.yaml `homeassistant_api`): the Supervisor's way to it, at `/core`,
 *  or, outside Home Assistant, HA_URL with a long-lived token in HA_TOKEN. */
export function homeAssistantApi(env: Env = process.env): ApiEndpoint | undefined {
  if (env.HA_URL) return env.HA_TOKEN ? { base: env.HA_URL.replace(/\/+$/, ""), token: env.HA_TOKEN } : undefined;
  const supervisor = supervisorApi(env);
  if (!supervisor) return undefined;
  return "socket" in supervisor
    ? { socket: supervisor.socket, prefix: "/core" }
    : { base: `${supervisor.base}/core`, token: supervisor.token };
}

/** What the log says of the way an API is reached (never the token). */
export function describeApi(api: ApiEndpoint | undefined): string {
  return !api ? "none" : "socket" in api ? "socket" : "token";
}

export interface ApiRequest {
  method?: string;
  /** Sent as JSON. */
  body?: unknown;
  signal?: AbortSignal;
}

/** One request; the answer as fetch gives it, its body a stream. On a socket, a connection of its
 *  own (no keep-alive: requests are rare, and a Supervisor that restarts leaves none stale). */
export function apiRequest(api: ApiEndpoint, path: string, init: ApiRequest = {}): Promise<Response> {
  const method = init.method ?? "GET";
  const body = init.body === undefined ? undefined : JSON.stringify(init.body);
  const headers: Record<string, string> = body === undefined ? {} : { "Content-Type": "application/json" };
  if ("base" in api)
    return fetch(api.base + path, {
      method,
      headers: { ...headers, Authorization: `Bearer ${api.token}` },
      body,
      signal: init.signal,
    });
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: api.socket, path: api.prefix + path, method, headers, agent: false, signal: init.signal },
      (res) => {
        try {
          const status = res.statusCode ?? 502;
          const answer = new Headers();
          for (const [name, value] of Object.entries(res.headers))
            for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) answer.append(name, v);
          const noBody = status === 204 || status === 205 || status === 304;
          if (noBody) res.resume();
          resolve(
            new Response(noBody ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>), {
              status,
              statusText: res.statusMessage,
              headers: answer,
            }),
          );
        } catch (e) {
          res.destroy();
          reject(e); // a status fetch has no Response for (below 200)
        }
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** A broker, as the MQTT client is handed it: the parts of its address, which MQTT.js then takes as
 *  they are, and the login it takes. Handed an address, MQTT.js parses it itself, with Node's old
 *  parser, which misreads some addresses that are valid and throws on others, out of the start
 *  (config.ts: optionsBroker has the cases). */
export interface Broker {
  protocol: "mqtt" | "mqtts" | "tcp" | "ssl" | "ws" | "wss";
  /** A name or an address. An IPv6 address is in brackets for a WebSocket, whose address MQTT.js
   *  writes out, and without them for the others, whose socket it hands it to as it is. */
  hostname: string;
  /** None: the protocol's own (1883, 8883, 80, 443). */
  port?: number;
  /** A WebSocket's path, with its query. */
  path?: string;
  /** What an address's query named (`?clientId=...`), as MQTT.js read it from one. */
  clientId?: string;
  username?: string;
  password?: string;
}

/** How long the Supervisor gets to answer. */
const ANSWER_MS = 10_000;

/** Home Assistant's broker, as the Supervisor hands it over. Thrown, why there is none: the
 *  Supervisor's own words, or what kept it from answering. Never anything of an answer that named a
 *  broker, which holds the broker's password. */
export async function brokerOf(api: ApiEndpoint, timeoutMs = ANSWER_MS): Promise<Broker> {
  let r: Response;
  try {
    r = await apiRequest(api, "/services/mqtt", { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`the Supervisor did not answer (${unreachable(e, timeoutMs)})`);
  }
  if (!r.ok) {
    const said = await supervisorSays(r);
    if (/not enabled/i.test(said))
      throw new Error(
        `Home Assistant has no MQTT broker for add-ons (the Supervisor says "${said}"): start the ` +
          "Mosquitto broker add-on, or restart it if it is running, which registers it again",
      );
    throw new Error(`the Supervisor refused (HTTP ${r.status}${said ? `: ${said}` : ""})`);
  }
  let d: Record<string, unknown> | undefined;
  try {
    d = ((await r.json()) as { data?: Record<string, unknown> }).data;
  } catch {
    d = undefined;
  }
  if (!d || typeof d.host !== "string" || !d.host || (typeof d.port !== "number" && typeof d.port !== "string"))
    throw new Error("the Supervisor's answer names no broker");
  const port = Number(d.port);
  return {
    protocol: d.ssl === true ? "mqtts" : "mqtt",
    hostname: d.host.replace(/^\[(.*)\]$/, "$1"), // an IPv6 address as the socket takes it
    ...(Number.isInteger(port) && port > 0 ? { port } : {}),
    username: typeof d.username === "string" ? d.username : undefined,
    password: typeof d.password === "string" ? d.password : undefined,
  };
}

/** The message of a refusal (`{"result":"error","message":...}`), on one line and short. */
async function supervisorSays(r: Response): Promise<string> {
  const text = await r.text().catch(() => "");
  let said = text;
  try {
    const m = (JSON.parse(text) as { message?: unknown }).message;
    if (typeof m === "string") said = m;
  } catch {
    /* not JSON: the text itself */
  }
  said = said.replace(/\s+/g, " ").trim();
  return said.length > 120 ? `${said.slice(0, 117)}...` : said;
}

/** What kept a request from being answered, in a few words: the system's error code where there
 *  is one (ENOENT: no socket there; ECONNREFUSED: nobody listening; ENOTFOUND: no `supervisor`). */
function unreachable(e: unknown, timeoutMs: number): string {
  const err = e as { name?: string; code?: string; message?: string; cause?: { code?: string; message?: string } };
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return `no answer within ${timeoutMs / 1000} s`;
  return err?.code ?? err?.cause?.code ?? err?.cause?.message ?? err?.message ?? String(e);
}
