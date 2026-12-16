import assert from "node:assert/strict";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CameraPipeline,
  controlHandler,
  listenControl,
  publishAddress,
  type Camera,
  type ControlHandler,
  type ViewResult,
} from "./cameraPipeline.js";

test("listenControl binds 127.0.0.1 on an ephemeral port and serves the handler", async () => {
  const { server, port } = await listenControl(async (req, res) => {
    res.writeHead(200).end(`hit ${req.url}`);
  }, "test endpoint");
  try {
    assert.ok(port > 0);
    const res = await fetch(`http://127.0.0.1:${port}/call?cam=1`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "hit /call?cam=1");
  } finally {
    server.close();
  }
});

test("a throwing handler answers 500 instead of leaving the request open or crashing", async () => {
  const { server, port } = await listenControl(async () => {
    throw new Error("boom");
  }, "test endpoint");
  try {
    const res = await fetch(`http://127.0.0.1:${port}/hangup`);
    assert.equal(res.status, 500);
  } finally {
    server.close();
  }
});

test("publishAddress accepts only the embedded go2rtc's own address for a stream", () => {
  const ok = "rtsp://127.0.0.1:8554/4ab109becbff2eb7ec8c9d9fefe8fdaa";
  assert.equal(publishAddress(ok, 8554), ok, "what go2rtc puts in {output}");
  assert.equal(publishAddress("rtsp://127.0.0.1:18554/abc", 18554), "rtsp://127.0.0.1:18554/abc", "a moved RTSP port");
  assert.equal(publishAddress(ok, 18554), undefined, "another port than the embedded go2rtc's");
  assert.equal(publishAddress("rtsp://192.168.1.20:8554/abc", 8554), undefined, "another host");
  assert.equal(publishAddress("rtsp://127.0.0.1.example.com:8554/abc", 8554), undefined, "a look-alike host");
  assert.equal(publishAddress("rtsp://localhost:8554/abc", 8554), undefined, "a name instead of the address");
  assert.equal(publishAddress("rtsp://127.0.0.1:8554/a/b", 8554), undefined, "a path with more than a name");
  assert.equal(publishAddress("rtsp://127.0.0.1:8554/a?x=1", 8554), undefined, "a query");
  assert.equal(publishAddress("rtsp://127.0.0.1:8554/", 8554), undefined, "no name");
  assert.equal(publishAddress("http://127.0.0.1:8554/abc", 8554), undefined, "another scheme");
  assert.equal(publishAddress("rtsp://127.0.0.1:8554/abc\nrtsp://10.0.0.1/x", 8554), undefined, "a second line");
  assert.equal(publishAddress(null, 8554), undefined, "nothing");
  assert.equal(publishAddress("", 8554), undefined, "empty");
});

// ---- the cameras behind the endpoint, and the pipeline --------------------------------------------

/** A camera of either family, as the pipeline gets it: it records what it was asked, and answers
 *  what the test says. */
function camera(name: string, over: Partial<Camera> = {}) {
  const asked: string[] = [];
  const answers = { view: { ok: true } as ViewResult, talk: undefined as string | undefined };
  const cam: Camera = {
    placeId: "p1",
    key: name,
    name,
    view: async (out) => {
      asked.push(`view ${out}`);
      return answers.view;
    },
    talk: () => {
      asked.push("talk");
      return answers.talk;
    },
    microphoneOn: () => false,
    setMicrophone: () => false,
    ...over,
  };
  return { cam, asked, answers };
}

/** A request as stream.sh and talk.sh make them. */
async function ask(handler: ControlHandler, url: string) {
  const res = { code: 0, body: "" };
  const reply = {
    writeHead(code: number) {
      res.code = code;
      return reply;
    },
    end(body = "") {
      res.body = body;
    },
  };
  await handler({ url } as IncomingMessage, reply as unknown as ServerResponse);
  return res;
}
const out = (i: number, port = 8554) => `rtsp://127.0.0.1:${port}/urmet_cam_${i}`;

test("the control endpoint: a request goes to the camera its number names, whichever service the camera is of", async () => {
  // Two services' cameras in one list, as cameras.ts hands them over: the Ipercom ones first.
  const front = camera("Front");
  const back = camera("Back");
  const villa = camera("Villa", { placeId: "p2", key: "2voice" });
  const handler = controlHandler([front.cam, back.cam, villa.cam], 8554);

  assert.deepEqual(await ask(handler, `/call?cam=2&out=${out(2)}`), { code: 200, body: "ok" });
  assert.deepEqual(await ask(handler, `/call?cam=0&out=${out(0)}`), { code: 200, body: "ok" });
  assert.deepEqual(await ask(handler, "/talk?cam=1"), { code: 200, body: "ok" });
  assert.deepEqual(front.asked, [`view ${out(0)}`]);
  assert.deepEqual(back.asked, ["talk"]);
  assert.deepEqual(villa.asked, [`view ${out(2)}`]);
});

test("the control endpoint: a camera that cannot be shown answers 503 with its reason, a microphone that is not let in too", async () => {
  const front = camera("Front");
  const handler = controlHandler([front.cam], 8554);
  front.answers.view = { ok: false, why: "the place refused the call: busy (result 4)" };
  assert.deepEqual(await ask(handler, `/call?cam=0&out=${out(0)}`), {
    code: 503,
    body: "the place refused the call: busy (result 4)",
  });
  front.answers.talk = "its microphone switch is off";
  assert.deepEqual(await ask(handler, "/talk?cam=0"), { code: 503, body: "its microphone switch is off" });
});

test("the control endpoint: no such camera, an address that is not go2rtc's, a path that is not served; no camera is asked", async () => {
  const front = camera("Front");
  const handler = controlHandler([front.cam], 8554);
  for (const cam of ["9", "0x0", "-1", "00000", "0 ", ""]) {
    assert.deepEqual(await ask(handler, `/call?cam=${encodeURIComponent(cam)}&out=${out(0)}`), { code: 400, body: "no such camera" }, cam);
    assert.deepEqual(await ask(handler, `/talk?cam=${encodeURIComponent(cam)}`), { code: 400, body: "no such camera" }, cam);
  }
  assert.deepEqual(await ask(handler, `/call?out=${out(0)}`), { code: 400, body: "no such camera" });
  // The camera goes to the embedded go2rtc and nowhere else.
  assert.deepEqual(await ask(handler, "/call?cam=0&out=rtsp://192.0.2.7:8554/urmet_cam_0"), { code: 400, body: "bad out" });
  assert.deepEqual(await ask(handler, `/call?cam=0&out=${out(0, 9999)}`), { code: 400, body: "bad out" });
  assert.deepEqual(await ask(handler, "/call?cam=0"), { code: 400, body: "bad out" });
  // Nothing else is served: the helpers report on their own output, not here.
  assert.deepEqual(await ask(handler, "/hangup?cam=0"), { code: 404, body: "" });
  assert.deepEqual(await ask(handler, "/?cam=0"), { code: 404, body: "" });
  assert.deepEqual(front.asked, []);
});

/** The pipeline on stand-ins for go2rtc and the endpoint's socket. */
function pipeline() {
  const seen = {
    order: [] as string[],
    config: undefined as (() => string) | undefined,
    handler: undefined as ControlHandler | undefined,
    closed: 0,
    stopped: 0,
    gatePort: 0,
    gateStopped: 0,
  };
  const p = new CameraPipeline(
    { api: 1984, rtsp: 8554, webrtc: 8555 },
    {
      go2rtc: (config) => {
        seen.config = config;
        return { start: () => void seen.order.push("go2rtc"), stop: () => void seen.stopped++ };
      },
      listen: async (handler) => {
        seen.order.push("endpoint");
        seen.handler = handler;
        return { server: { close: () => void seen.closed++ }, port: 4242 };
      },
      gate: (port) => {
        seen.order.push("gate");
        seen.gatePort = port;
        return { stop: () => void seen.gateStopped++ };
      },
    },
  );
  return { p, seen };
}

test("the pipeline: one go2rtc for the cameras of both families, a stream each by its place in the list, the endpoint's port in each", async () => {
  const { p, seen } = pipeline();
  const front = camera("Front");
  const villa = camera("Villa", { placeId: "p2", key: "2voice", micFifo: "/tmp/urmet_mic_p2.alaw" });
  await p.start([front.cam, villa.cam]);
  // The endpoint first: go2rtc's config carries its port. The API port is the filter's.
  assert.deepEqual(seen.order, ["endpoint", "go2rtc", "gate"]);
  assert.equal(seen.gatePort, 1984);
  const config = seen.config!();
  assert.ok(config.includes(`urmet_cam_0: "exec:/app/stream.sh 0 {output} 4242#starttimeout=60"`), config);
  // A camera with a microphone gets the backchannel beside its stream, with its own FIFO; one
  // without gets none.
  assert.ok(config.includes(`    - "exec:/app/stream.sh 1 {output} 4242#starttimeout=60"`), config);
  assert.ok(config.includes(`    - "exec:/app/talk.sh 1 4242 /tmp/urmet_mic_p2.alaw#backchannel=1`), config);
  assert.equal(config.split("talk.sh").length - 1, 2, "the script is allowed once and used once");
  assert.ok(!config.includes("urmet_cam_2"));
  assert.ok(config.includes(`rtsp: { listen: "127.0.0.1:8554" }`), "RTSP is for the helpers, on this machine");

  // What the endpoint serves is these cameras, by the same numbers.
  assert.deepEqual(await ask(seen.handler!, `/call?cam=1&out=${out(1)}`), { code: 200, body: "ok" });
  assert.deepEqual(villa.asked, [`view ${out(1)}`]);
  assert.deepEqual(front.asked, []);
});

test("the pipeline: stop() closes the API port and the endpoint and ends go2rtc; a pipeline that never started stops too", async () => {
  const { p, seen } = pipeline();
  p.stop();
  assert.deepEqual([seen.gateStopped, seen.closed, seen.stopped], [0, 0, 0]);
  await p.start([camera("Front").cam]);
  p.stop();
  assert.deepEqual([seen.gateStopped, seen.closed, seen.stopped], [1, 1, 1]);
});
