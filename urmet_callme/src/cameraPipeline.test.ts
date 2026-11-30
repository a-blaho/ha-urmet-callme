import assert from "node:assert/strict";
import { test } from "node:test";
import { listenControl, publishAddress } from "./cameraPipeline.js";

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
