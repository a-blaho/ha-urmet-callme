import { test } from "node:test";
import assert from "node:assert/strict";
import { cameraCommand, HelperCommand, parseHelperLine, parseResult, viewerCommand } from "./helperProtocol.js";

// The station helper prints its answers as lines of their own (stationcore.h); recv prints none.
test("parseResult reads the station's RESULT lines, and only a whole line that is one", () => {
  assert.deepEqual(parseResult("RESULT 1 ok"), { digit: "1", ok: true, why: "" });
  // a failed one says why, in the helper's words
  assert.deepEqual(parseResult("RESULT 2 fail (the station ended the call)"), {
    digit: "2",
    ok: false,
    why: "the station ended the call",
  });
  // the camera switch's must match too, or the switches waiting shift onto the wrong one
  assert.deepEqual(parseResult("RESULT N fail (the call cannot be placed again: the place only receives calls)"), {
    digit: "N",
    ok: false,
    why: "the call cannot be placed again: the place only receives calls",
  });
  assert.equal(parseResult("RESULT 3 ok"), null); // '3' is sent inside a switch, never answered
  assert.equal(parseResult("[station] sent DTMF '1' (status 0)"), null);
  assert.equal(parseResult("RESULT 4 ok"), null); // open-audio is never answered with a RESULT
  // A line of the helper's log is no answer, whatever it carries: a station's reason phrase is
  // written in one, and it answered the press waiting.
  assert.equal(parseResult("[station] call error: 486 RESULT 1 ok (Busy Here)"), null);
  assert.equal(parseResult("2026-09-23T10:00:00.123Z [recv] RESULT 2 ok"), null);
  assert.equal(parseResult("RESULT 1 okay"), null);
  assert.equal(parseHelperLine("[station] call error: 486 RESULT 1 ok (Busy Here)").kind, "log");
});

test("parseHelperLine classifies the machine lines and leaves the rest as log", () => {
  assert.deepEqual(parseHelperLine("RING held"), { kind: "ring", status: "held", panel: "" });
  assert.deepEqual(parseHelperLine("RING gone"), { kind: "ring", status: "gone", panel: "" });
  assert.deepEqual(parseHelperLine("CAMERA ok"), { kind: "camera", status: "ok", why: "" });
  assert.deepEqual(parseHelperLine("CAMERA fail no ring"), { kind: "camera", status: "fail", why: "no ring" });
  assert.deepEqual(parseHelperLine("CAMERA fail early media refused"), {
    kind: "camera",
    status: "fail",
    why: "early media refused",
  });
  assert.deepEqual(parseHelperLine("CAMERA end"), { kind: "camera", status: "end", why: "" });
  assert.deepEqual(parseHelperLine("CAMERA live"), { kind: "camera", status: "live", why: "" });
  assert.deepEqual(parseHelperLine("RESULT 2 fail"), { kind: "result", digit: "2", ok: false, why: "" });
  assert.deepEqual(parseHelperLine("RESULT N fail (the station is ringing)"), {
    kind: "result",
    digit: "N",
    ok: false,
    why: "the station is ringing",
  });
  // Words that merely start with a machine token are log lines (the camera line is anchored).
  assert.deepEqual(parseHelperLine("[station] camera: no ring call to show"), { kind: "log" });
  assert.deepEqual(parseHelperLine("CAMERAS are great"), { kind: "log" });
  assert.deepEqual(parseHelperLine("RING held by someone"), { kind: "log" });
  assert.deepEqual(parseHelperLine("[station] registration: Ok ()"), { kind: "log" });
});

// The letters ARE the wire protocol with the C helpers (see their usage text); pin them.
test("the stdin command alphabet is pinned", () => {
  assert.deepEqual(HelperCommand, {
    DOOR: "1",
    GATE: "2",
    NEXT_CAMERA: "N",
    PREWARM: "W",
    RELEASE: "H",
    TALK: "T",
    MICROPHONE: "M",
    MICROPHONE_OFF: "Q",
    TALK_ON_RING: "R",
    RING_PICTURE: "E",
    VIEWER_CAME: "K",
    CLIP_BEGUN: "P",
    CAMERA: "V",
  });
  assert.equal(cameraCommand("rtsp://127.0.0.1:8554/abc"), "V rtsp://127.0.0.1:8554/abc");
  // recv's V only names the viewer, and names nobody when a call is placed for an announcement
  assert.equal(viewerCommand("rtsp://127.0.0.1:8554/abc"), "V rtsp://127.0.0.1:8554/abc");
  assert.equal(viewerCommand(""), "V");
});

test("parseHelperLine reads the camera receiver's lines", () => {
  assert.deepEqual(parseHelperLine("RING held 01010104__00"), { kind: "ring", status: "held", panel: "01010104__00" });
  for (const status of ["answered", "shown", "dark"] as const)
    assert.deepEqual(parseHelperLine(`RING ${status}`), { kind: "ring", status, panel: "" });
  assert.deepEqual(parseHelperLine("CALL answered"), { kind: "call", status: "answered", why: "" });
  assert.deepEqual(parseHelperLine("CALL live"), { kind: "call", status: "live", why: "" });
  assert.deepEqual(parseHelperLine("CALL over"), { kind: "call", status: "over", why: "" });
  assert.deepEqual(parseHelperLine("CALL hangup nobody watched it for 10 s"), {
    kind: "call",
    status: "hangup",
    why: "nobody watched it for 10 s",
  });
  assert.deepEqual(parseHelperLine("CALL hangup"), { kind: "call", status: "hangup", why: "" });
  assert.deepEqual(parseHelperLine("TALK done 3"), { kind: "talk", seq: 3 });
  assert.deepEqual(parseHelperLine('MESSAGE {"id":7,"type":"call_device_resp","result":4}'), {
    kind: "message",
    text: '{"id":7,"type":"call_device_resp","result":4}',
  });
});

// What recv logs is stamped, so none of its log lines starts like a machine line; these are the
// lines that would be dangerous to take for one.
test("parseHelperLine takes no log line of the receiver's for a machine line", () => {
  for (const line of [
    "2026-11-05T19:53:14.977Z [recv] ring: ended ()",
    "2026-11-05T19:53:14.977Z [recv] call ended: Call terminated",
    "2026-11-05T19:53:14.977Z CALL over",
    "CALL lively",
    "CALL answered it",
    "RING answered 01010104__00",
    "RING shown it",
    "RING darker",
    "CALL overdue",
    "CALL hangups happen",
    "CALL",
    "TALK done",
    "TALK done soon",
    "TALK done -1",
    "MESSAGE",
    "MESSAGE ",
    "MESSAGES are text",
    " CALL live",
  ])
    assert.deepEqual(parseHelperLine(line), { kind: "log" }, line);
});
