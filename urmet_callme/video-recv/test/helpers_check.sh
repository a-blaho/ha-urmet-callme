#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
#
# helpers_check.sh - the two compiled helpers through whole calls, without an intercom. One test
# process plays everything a helper talks to (standin.mjs: Urmet's SIP server, the panel or the
# station and its media, go2rtc's end of the camera stream) and drives the helper the way the
# control plane does, through its standard input and output. The scenarios are in recv_check.mjs
# (the Ipercom camera receiver) and station_check.mjs (the 2Voice station helper): every command
# and every machine line of the protocol in src/helperProtocol.ts, in the order the control plane
# relies on, and for the station also what it puts on the wire: its calls, their headers and
# offers, its tones. Nothing leaves the machine.
#
# The helpers check their server's certificate (tls_check.sh is the test of that), so the stand-in
# needs one they accept: this script makes an authority on the spot and puts it into the system's
# bundle (taken out again at the end). So it wants root and a machine to throw away, and says so:
# THROWAWAY_SYSTEM=1. CI runs it on its runner. Locally, in a container (the helper needs the
# image's packages: linphone-cli brings the grammar liblinphone cannot start without, the openh264
# plugin the video codec without which a camera call is answered without video):
#
#   docker run --rm -e THROWAWAY_SYSTEM=1 -v "$PWD/video-recv:/s:ro" ubuntu:24.04 sh -c '
#     apt-get update -qq && apt-get install -y -qq --no-install-recommends build-essential \
#       liblinphone-dev linphone-cli mediastreamer2-plugin-openh264 libopus-dev openssl \
#       ca-certificates nodejs >/dev/null &&
#     for h in recv station; do cc -O2 -Wall /s/$h.c -llinphone -lbctoolbox -lbellesip \
#       -lmediastreamer -lortp -lopus -o /tmp/$h || exit 1; done &&
#     sh /s/test/helpers_check.sh /tmp/recv /tmp/station'
#
# ECHO=1 shows the SIP requests and every line of the helper. The machine needs a route to somewhere
# (any container or runner has one): liblinphone takes a machine without one for offline and does
# not try to register. Node 18 or newer.
set -eu

NAME=localhost # what the helper is told the server is called (SIP_REALM); the stand-in listens there
BUNDLE=/etc/ssl/certs/ca-certificates.crt # LP_ROOT_CA in lpcommon.h
ANCHOR=/usr/local/share/ca-certificates/urmet-helpers-check.crt

if [ $# -ne 2 ]; then
  echo "usage: THROWAWAY_SYSTEM=1 $0 <recv> <station>   (the compiled helpers; see the header)" >&2
  exit 2
fi
if [ "${THROWAWAY_SYSTEM:-}" != 1 ] || [ "$(id -u)" != 0 ]; then
  echo "$0 puts a certificate authority into the system's bundle while it runs: run it as root on a" >&2
  echo "machine to throw away (a container, a CI runner) and say so with THROWAWAY_SYSTEM=1" >&2
  exit 2
fi
RECV=$1
STATION=$2
HERE=$(dirname "$0")

D=$(mktemp -d)
cleanup() {
  rm -f "$ANCHOR"
  update-ca-certificates --fresh >/dev/null 2>&1
  rm -rf "$D"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

openssl req -x509 -newkey rsa:2048 -nodes -subj "/CN=helpers-check authority" -days 2 \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" \
  -keyout "$D/ca.key" -out "$D/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=$NAME" -addext "subjectAltName=DNS:$NAME" \
  -keyout "$D/server.key" -out "$D/server.csr" 2>/dev/null
openssl x509 -req -in "$D/server.csr" -CA "$D/ca.crt" -CAkey "$D/ca.key" -CAcreateserial -days 2 \
  -copy_extensions copy -out "$D/server.crt" 2>/dev/null

cp "$D/ca.crt" "$ANCHOR"
update-ca-certificates >/dev/null 2>&1
grep -q -F "$(sed -n 2p "$D/ca.crt")" "$BUNDLE" || {
  echo "could not put the test's authority into $BUNDLE" >&2
  exit 1
}

# Both, also when the first fails: each says which of its steps did not hold.
rc=0
node "$HERE/recv_check.mjs" "$RECV" "$D/server.crt" "$D/server.key" || rc=1
node "$HERE/station_check.mjs" "$STATION" "$D/server.crt" "$D/server.key" || rc=1
exit $rc
