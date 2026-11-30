#!/bin/sh
# go2rtc exec source target: how a viewer gets a camera. go2rtc runs this when the first viewer of a
# camera stream arrives, having set aside an address of its own for the stream ({output}) at which it
# now waits for a publisher. This script only makes the introduction: it hands that address to the
# control plane, which places the camera's call and passes the address on to the media helper. The
# helper then connects there itself and publishes the call's video and sound, as two independent
# streams, the way the official app plays them (video-recv/campub.h).
#
#   $1 = camera index      $2 = {output}, go2rtc's address for this stream      $3 = control endpoint port
# All three come from the go2rtc config the control plane writes (src/go2rtc.ts). The control port is
# ephemeral (a fixed 8099 clashed with Zigbee2MQTT under host networking).
#
# NO MEDIA PASSES THROUGH HERE. Until 1.6.0 this script ended in an ffmpeg that read the helper's raw
# H.264 and PCM from two FIFOs, re-timed and re-encoded them and muxed them onto one timeline. That
# made the sound wait for the picture (every pause in the panel's video held the sound back and then
# released it late) and needed a tower of settings to keep the two together. The helper now keeps the
# panel's own timing and sends the streams separately, so there is nothing left to do here.
#
# WHY IT STAYS AROUND. go2rtc needs a process to stand for the stream: it kills this one (SIGKILL, so
# no trap would run) when the last viewer leaves or the helper's connection ends, and it treats our
# exit as the stream failing. So after the introduction we simply wait to be killed.
#
# TEARDOWN is not done here either: go2rtc closes the helper's connection when the last viewer leaves,
# the helper sees that at once and ends the call after its idle time (RECV_IDLE_SECONDS; a viewer who
# comes straight back finds the call still up, and the control plane has the helper connect again).
CAM="${1:?camera index}"
OUTPUT="${2:?go2rtc output url}"
CALL_PORT="${3:?control port}"

# SECURITY: go2rtc's API is reachable on the LAN without authentication (see src/go2rtc.ts) and
# /api/streams accepts new exec streams; exec.allow_paths pins only argv[0] to this script, so a LAN
# client picks the arguments. Accept nothing but the shape the add-on itself generates: a camera index,
# a port, and an address of go2rtc on THIS machine. The control plane and the helper check the address
# again (it must be the embedded go2rtc's own), so the camera can never be published anywhere else.
case "$CAM" in ''|*[!0-9]*) echo "urmet: refusing camera index '$CAM'" >&2; exit 1;; esac
case "$CALL_PORT" in ''|*[!0-9]*) echo "urmet: refusing control port '$CALL_PORT'" >&2; exit 1;; esac
case "$OUTPUT" in rtsp://127.0.0.1:*/*) ;; *) echo "urmet: refusing output '$OUTPUT'" >&2; exit 1;; esac
rest="${OUTPUT#rtsp://127.0.0.1:}"
port="${rest%%/*}"
name="${rest#*/}"
case "$port" in ''|*[!0-9]*) echo "urmet: refusing output '$OUTPUT'" >&2; exit 1;; esac
case "$name" in ''|*[!0-9A-Za-z_-]*) echo "urmet: refusing output '$OUTPUT'" >&2; exit 1;; esac

# Ask for the call, telling the control plane where the viewer waits. It answers at once: the call is
# placed in the background and the helper publishes when its media is up (go2rtc waits up to its
# starttimeout for that). It serves ONE camera at a time: a request while another camera holds the
# slot either switches to this one or, during the ping-pong debounce, is refused with 503 -> curl -f
# fails -> we exit and go2rtc shows the stream as unavailable.
if ! curl -fsS -m 20 "http://127.0.0.1:${CALL_PORT}/call?cam=${CAM}&out=${OUTPUT}" >/dev/null 2>&1; then
  echo "urmet: camera ${CAM} not available (panel busy with another camera?)" >&2
  exit 1
fi

exec sleep infinity
