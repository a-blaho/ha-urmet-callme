#!/bin/sh
# go2rtc exec BACKCHANNEL target: two-way audio (the `two_way_audio` option). go2rtc runs this when a
# viewer connects to a camera stream WITH a microphone (the WebRTC card's `media: video,audio,
# microphone`) and pipes that microphone into our stdin; it kills us (SIGKILL, like stream.sh) when
# the viewer leaves. We (1) ask the control plane to open the audio of the call being viewed, the way
# the official app's "open audio" button does before you talk, then (2) copy stdin into the camera's
# microphone FIFO, which the helper holding the call plays to the entrance panel.
#
#   $1 = camera index      $2 = control endpoint port      $3 = microphone FIFO to write
# All three come from the go2rtc config the control plane writes (src/go2rtc.ts).
#
# FORMAT: raw G.711 A-law, 8 kHz mono, exactly as it arrives (`#audio=alaw/8000` on the stream makes
# go2rtc negotiate that with the browser and hand us the RTP payloads back to back). No ffmpeg in
# between: the helper decodes it (video-recv/talkout.h MicIn), and every stage we do not add is latency
# the visitor does not hear.
#
# NEVER EXIT QUICKLY. go2rtc restarts a backchannel producer the moment it exits, with no delay, for as
# long as the viewer stays: a script that fails fast is respawned in a tight loop. So when the control
# plane says "not now" (the camera call is still coming up, or another camera has the line), we wait
# and ask again instead of exiting. The microphone audio that arrives meanwhile queues up in our stdin
# pipe; the helper drops such a backlog instead of playing it late.
#
# The copy ends when the call does: the helper closes the FIFO with the call's audio, cat dies of
# SIGPIPE, go2rtc starts us again, and we ask for the next call. Opening the FIFO blocks until the
# helper has the call's audio up, so nothing is written into a call that is not ours.
CAM="${1:?camera index}"
CALL_PORT="${2:?control port}"
MIC="${3:?microphone fifo}"

# SECURITY: as in stream.sh, these arguments come from the config the control plane writes, and nobody
# outside the add-on can add a stream (src/go2rtcGate.ts). Should that ever change, whoever could would
# choose these arguments (exec.allow_paths pins only argv[0]), so accept nothing but the shape the
# add-on generates: a camera index, a port, and an EXISTING microphone FIFO of the add-on's naming
# (src/go2rtc.ts micFifo) - never a path that would make cat create or overwrite a file.
refuse() {
  echo "urmet: talk: refusing $1" >&2
  sleep 5 # see NEVER EXIT QUICKLY
  exit 1
}
case "$CAM" in ''|*[!0-9]*) refuse "camera index '$CAM'";; esac
case "$CALL_PORT" in ''|*[!0-9]*) refuse "control port '$CALL_PORT'";; esac
case "$MIC" in /tmp/urmet_mic_*.alaw) ;; *) refuse "microphone path '$MIC'";; esac
name="${MIC#/tmp/urmet_mic_}"
name="${name%.alaw}"
case "$name" in ''|*[!A-Za-z0-9_]*) refuse "microphone path '$MIC'";; esac
[ -p "$MIC" ] || refuse "'$MIC' (not a FIFO)"

# Ask until the control plane takes it. It refuses (503) while this camera's call is not up, and while
# the camera's microphone switch is off (asking every second is what makes switching it on take
# effect). go2rtc kills us when the viewer leaves, so this loop needs no limit of its own.
until curl -fsS -m 10 "http://127.0.0.1:${CALL_PORT}/talk?cam=${CAM}" >/dev/null 2>&1; do
  sleep 1
done

exec cat >"$MIC"
