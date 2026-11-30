// The microphone switches of two-way audio: one per camera, the app's microphone button.
//
// A camera card that carries a microphone stream sends the viewer's voice to the add-on for as long
// as it is open. The switch decides whether the entrance panel gets to hear it: ON passes it on (the
// call's audio is opened for it if it is not open yet, or the ring the camera shows is answered), OFF
// holds it back at the add-on. So a dashboard keeps ONE camera card, microphone included, and a
// button for the switch: nothing reconnects when it is pressed.
//
// Like the app's button, the switch belongs to the camera call on view, so there is no state to keep
// here or to remember across restarts: every call starts with it off, it can be switched on only
// while that call is up or coming up, and it is off again when the call is over. Nobody opens a
// camera and finds the microphone live because it was left on the last time. The services that own
// the calls hold it (video.ts on the call, twoVoiceStation.ts with the camera's picture; their
// setMicrophone); what is here is what a microphone gets on an Ipercom call.

/** What a viewer's microphone gets when it asks for the camera's call (talk.sh's /talk, every second
 *  until it is let in) or when its switch is turned on:
 *    talk        through to the panel: the call's audio is opened if it is not open yet
 *    answer      the camera shows a ringing doorbell: talking answers it, as the app's answer button
 *    open_muted  let in, but held back at the helper: the call's audio is open already (with
 *                `two_way_audio_open_at_start` the camera call is answered that way), so the switch
 *                then only unmutes and mutes, at once */
export type MicVerdict = { refuse: string } | { do: "talk" | "answer" | "open_muted" };

/** Decide it. The call's audio can be run two ways (recv.c g_audio_at_answer has the measurements).
 *  The official Android app answers a camera call listen-only and opens the audio with a re-INVITE
 *  when its microphone button is pressed; the panels seen so far stop and restart all their streams on
 *  that, so the sound drops for 1.4 s and the picture for 2.4 s in the middle of the view. With
 *  `openAtStart` (the default) the camera call is answered with its audio open and never
 *  renegotiated: a microphone is let in as soon as the call is up, held back at the helper while its
 *  switch is off, and the switch costs nothing. A ringing doorbell is the exception either way:
 *  opening its audio IS answering it, so that only ever happens with the switch on. */
export function micVerdict(s: {
  switchOn: boolean; // the camera's "... microphone" switch
  openAtStart: boolean; // the two_way_audio_open_at_start option
  viewed: boolean; // this camera holds the one call
  ringView: boolean; // ...and what it shows is the held doorbell ring (early media), not a call of ours
  live: boolean; // the call's media is up
}): MicVerdict {
  if (!s.switchOn && !s.openAtStart) return { refuse: "its microphone switch is off" };
  if (!s.viewed) return { refuse: "this camera is not the one being viewed" };
  if (s.ringView)
    return s.switchOn
      ? { do: "answer" }
      : { refuse: "its microphone switch is off (a ringing doorbell is answered only by switching it on)" };
  if (!s.live) return { refuse: "the camera call is not up yet" };
  return { do: s.switchOn ? "talk" : "open_muted" };
}
