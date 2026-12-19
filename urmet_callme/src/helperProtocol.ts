// The line protocol between the Node control plane and the liblinphone helpers (video-recv/station.c,
// video-recv/recv.c). Both helpers read commands from stdin, one per line: a letter, and for V an
// address after it. They answer on stdout with machine lines mixed into their human log lines, in the
// order things happened. This module is the ONE place that spells the alphabet out; the C side
// documents the same letters and lines in each helper's usage text. Nothing else passes between a
// helper and the control plane: no signal but the one that stops it, no file, no request.
//
// THE 2VOICE HELPER (station.c), stdin:
//   1 / 2   door / gate tone on the station call (placed first if none is up)   -> RESULT 1|2 ok|fail
//   N       next camera: '3' on the live call, or a re-dial when its audio is open   -> RESULT N ok|fail
//           (presses and switches go out in the order they were sent, one tone at a time)
//   W       pre-warm: open the station call now, no tone                        -> no reply
//   H       release: hang up the station call now (the camera stops with it)     -> no reply
//   T       announcement: place/hold a call for a clip from the talk FIFO        -> no reply
//   M       microphone (two-way audio): open the audio of the call that is up for the viewer's voice
//           on the microphone FIFO; with only a held ring, answer it             -> no reply
//   Q       microphone off: discard that voice until the next M (the microphone switch); the call's
//           audio stays open                                                     -> no reply
//   V <go2rtc address>  camera: relay the station call's video and sound there  -> CAMERA ok|fail <why>
// and stdout:
//   RESULT <1|2|N> ok|fail[ (reason)]   one per tone/switch command, in the order received
//   RING held | RING gone               the helper holds / released a doorbell ring (*_ANSWER_RING)
//   CAMERA ok | CAMERA fail <why>       reply to V
//   CAMERA live | CAMERA end            the picture's first keyframe arrived / the picture stopped
//
// THE IPERCOM RECEIVER (recv.c) places no call: the control plane asks the place's gateway for one and
// the panel calls the receiver. So its V only names the viewer, and its stdin is:
//   V <go2rtc address>  where the camera goes: the address of the stream whose viewer waits. V alone =
//           nobody watches (an announcement's call). It takes effect at the next picture that starts:
//           a call answered, a ring shown (E), or K                              -> no reply
//   K       a viewer came to the call that is up (or to the ring on view): publish to the address of
//           the last V from the next keyframe, and ask the panel for one          -> no reply
//   H       hang up the call that is up (in-dialog BYE); with none up, give up the announcement
//           that waits for one (T)                                    -> CALL over | TALK done <n>
//   T       announcement: open the audio of the call that is up, or of the next one, for a clip from
//           the talk FIFO                                                         -> TALK done <n>
//   R       the same on the held doorbell ring, answering it      -> RING answered, TALK done <n>
//   P       the clip of the latest announcement is on its way into the talk FIFO (its writer has
//           begun): a clip that ends from here on is its own. One that played when it was asked
//           for is an earlier announcement's, which it replaces, and that one's end is not its end
//                                                                                -> no reply
//   E       show the held ring on the camera without answering it (early media)
//                                                          -> RING shown | RING dark | RING gone
//   M / Q   the microphone, as for the station; an M with no call up answers the held ring
// and stdout. The receiver has one call in hand at a time, and each is reported from the moment it
// is taken to its end, so every line can be told to belong to one call:
//   CALL answered        a panel's call to the camera account is being answered
//   RING answered        the held doorbell ring is being answered (R, M): the call in hand from here
//   CALL live            that call's media runs
//   CALL hangup <why>    the receiver is ending it itself (nobody watched it, no picture came)
//   CALL over            it is over, whoever ended it (after an H, or a hang-up of the receiver's
//                        own, its BYE is out and the answer still to come)
//   RING held <panel>    it holds a doorbell ring, unanswered, from that panel
//   RING shown           the held ring's picture goes to the viewer (E)
//   RING dark            the held ring has no picture to show (E): the panel sends none with it
//   RING gone            it holds none: the ring ended, or there was none to show (E) or to answer
//   TALK done <n>        its n-th announcement (T or R) is over: played, or given up
//   MESSAGE <text>       a text message to one of its accounts, as it came: the gateway's reply to
//                        the control plane's camera request goes to the camera account, which only
//                        the receiver holds
// Everything else on stdout is a log line to forward.

export const HelperCommand = {
  DOOR: "1",
  GATE: "2",
  NEXT_CAMERA: "N",
  PREWARM: "W",
  RELEASE: "H",
  TALK: "T",
  MICROPHONE: "M",
  MICROPHONE_OFF: "Q",
  TALK_ON_RING: "R", // recv only
  RING_PICTURE: "E", // recv only
  VIEWER_CAME: "K", // recv only
  CLIP_BEGUN: "P", // recv only
  CAMERA: "V",
} as const;

export type ToneDigit = "1" | "2" | "N";

/** The `V <address>` command line (without the trailing newline): relay the camera to go2rtc at this
 *  address, its own for the camera's stream (cameraPipeline.ts publishAddress). */
export function cameraCommand(address: string): string {
  return `${HelperCommand.CAMERA} ${address}`;
}

/** recv's `V`: where the camera goes from the next picture that starts. "" = nobody watches. */
export function viewerCommand(address: string): string {
  return address ? cameraCommand(address) : HelperCommand.CAMERA;
}

/** The `RESULT <cmd> ok|fail` line the station helper prints per command (stationcore.h): door/gate
 *  tones '1'/'2' and camera switches 'N', a fail with its reason. The answers of a kind are taken in
 *  the order of the commands, so a line taken for an answer that is none shifts them onto the wrong
 *  press. A whole line, as every machine line, and as the helper prints it: a line of its log can
 *  carry what the station sent (`call error`: the reason phrase), and with the answer matched
 *  anywhere in a line, a reason phrase that said `RESULT 1 ok` answered the press waiting. */
export function parseResult(line: string): { digit: ToneDigit; ok: boolean; why: string } | null {
  const m = /^RESULT ([12N]) (ok|fail)(?: \((.*)\))?$/.exec(line);
  return m ? { digit: m[1] as ToneDigit, ok: m[2] === "ok", why: m[3] ?? "" } : null;
}

export type HelperEvent =
  | { kind: "result"; digit: ToneDigit; ok: boolean; why: string } // why: a helper's own fixed words
  // held: a ring is held unanswered (panel: recv names the caller, the station has one); gone: none
  // is held. recv only: answered (it is the call in hand now), shown / dark (the answer to an E).
  | { kind: "ring"; status: "held" | "gone" | "answered" | "shown" | "dark"; panel: string }
  | { kind: "camera"; status: "ok" | "fail" | "live" | "end"; why: string }
  | { kind: "call"; status: "answered" | "live" | "hangup" | "over"; why: string } // recv
  | { kind: "talk"; seq: number } // recv
  | { kind: "message"; text: string } // recv
  | { kind: "log" };

/** Classify one stdout line from a helper. Machine lines are whole lines, exact from their first
 *  character (a log line starts with a stamp or a tag, so none can be taken for one); anything else is
 *  a log line. liblinphone's own lines are not among them: they go to stderr (lpcommon.h). */
export function parseHelperLine(line: string): HelperEvent {
  if (line === "RING gone" || line === "RING answered" || line === "RING shown" || line === "RING dark")
    return { kind: "ring", status: line.slice(5) as "gone" | "answered" | "shown" | "dark", panel: "" };
  const ring = /^RING held(?: (\S+))?$/.exec(line);
  if (ring) return { kind: "ring", status: "held", panel: ring[1] ?? "" };
  const cam = /^CAMERA (ok|fail|live|end)\b ?(.*)$/.exec(line);
  if (cam)
    return { kind: "camera", status: cam[1] as "ok" | "fail" | "live" | "end", why: cam[2] || "" };
  if (line === "CALL answered" || line === "CALL live" || line === "CALL over")
    return { kind: "call", status: line.slice(5) as "answered" | "live" | "over", why: "" };
  const hangup = /^CALL hangup(?: (.*))?$/.exec(line);
  if (hangup) return { kind: "call", status: "hangup", why: hangup[1] ?? "" };
  const talk = /^TALK done (\d{1,9})$/.exec(line);
  if (talk) return { kind: "talk", seq: Number(talk[1]) };
  if (line.startsWith("MESSAGE ") && line.length > 8) return { kind: "message", text: line.slice(8) };
  const r = parseResult(line);
  if (r) return { kind: "result", ...r };
  return { kind: "log" };
}
