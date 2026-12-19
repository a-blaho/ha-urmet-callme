#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
#
# tls_check.sh - the helpers check the certificate of the server they connect to (lpcommon.h,
# lp_create_core). Each helper is started against a stand-in server on this machine, once per
# certificate below, and the test reads what reached that server: a helper that accepts the
# certificate sends its REGISTER; one that refuses it sends a TLS alert saying why, and nothing else.
#
#   for the server's name, from an authority in the system's bundle   -> the REGISTER
#   for the server's name, from an authority nobody knows             -> alert 48, unknown authority
#   for another name, from the known authority                        -> alert 42, bad certificate
#   for the server's name, from the known authority, run out          -> alert 45, expired
#   the first one again, with the system's bundle taken away          -> alert 48
#
# The alert is part of what is expected: a certificate refused for another reason than the one its
# case is about fails the case. Nothing leaves the machine.
#
# An announcement's audio is fetched by the control plane (src/announce.ts fetchAudio), through
# Node's own TLS, which checks a certificate unless told otherwise; ffmpeg fetches nothing.
#
# The test puts an authority made on the spot into the system's bundle, and for the last case moves
# that bundle away (both undone at the end), so it wants root and a machine to throw away, and
# says so: THROWAWAY_SYSTEM=1. CI runs it on its runner. Locally, in a container (the helpers need
# the image's packages; linphone-cli brings the grammar liblinphone cannot start without):
#
#   docker run --rm -e THROWAWAY_SYSTEM=1 -v "$PWD/video-recv:/s:ro" ubuntu:24.04 sh -c '
#     apt-get update -qq && apt-get install -y -qq --no-install-recommends build-essential \
#       liblinphone-dev linphone-cli libopus-dev openssl ca-certificates >/dev/null &&
#     for h in recv station; do cc -O2 -Wall /s/$h.c -llinphone -lbctoolbox -lbellesip \
#       -lmediastreamer -lortp -lopus -o /tmp/$h || exit 1; done &&
#     sh /s/test/tls_check.sh /tmp/recv /tmp/station'
#
# The machine needs a route to somewhere (any container or runner has one): liblinphone takes a
# machine without one for offline and does not try to register.
set -eu

NAME=localhost # what the helpers are told the server is called (SIP_REALM); the stand-in listens there
PORT=5061      # where the helpers look for it (lp_add_account)
BUNDLE=/etc/ssl/certs/ca-certificates.crt # LP_ROOT_CA in lpcommon.h
ANCHOR=/usr/local/share/ca-certificates/urmet-tls-check.crt

if [ $# -ne 2 ]; then
  echo "usage: THROWAWAY_SYSTEM=1 $0 <recv> <station>   (the compiled helpers; see the header)" >&2
  exit 2
fi
if [ "${THROWAWAY_SYSTEM:-}" != 1 ] || [ "$(id -u)" != 0 ]; then
  echo "$0 changes the system's certificate bundle while it runs: run it as root on a machine to" >&2
  echo "throw away (a container, a CI runner) and say so with THROWAWAY_SYSTEM=1" >&2
  exit 2
fi
RECV=$1
STATION=$2

D=$(mktemp -d)
server_pid=
helper_pid=
cleanup() {
  # Every step, whatever became of the one before: under -e a step that failed (a kill of a process
  # already gone, after a run cut short) ended the trap, and the system's bundle stayed away.
  set +e
  [ -n "$helper_pid" ] && kill "$helper_pid" 2>/dev/null
  [ -n "$server_pid" ] && kill "$server_pid" 2>/dev/null
  [ -f "$D/bundle.away" ] && mv "$D/bundle.away" "$BUNDLE"
  rm -f "$ANCHOR"
  update-ca-certificates --fresh >/dev/null 2>&1
  rm -rf "$D"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

# --- the authorities and the certificates -------------------------------------------------------
cat > "$D/openssl.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = authority
prompt = no
[dn]
CN = tls-check
[authority]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign
subjectKeyIdentifier = hash
[ca]
default_ca = signing
[signing]
database = $D/index.txt
new_certs_dir = $D
serial = $D/serial
default_md = sha256
policy = any
copy_extensions = copy
unique_subject = no
[any]
commonName = supplied
EOF
: > "$D/index.txt"
echo 1000 > "$D/serial"

authority() { # $1 = its files
  openssl req -x509 -newkey rsa:2048 -nodes -config "$D/openssl.cnf" -subj "/CN=tls-check $1 authority" \
    -days 3 -keyout "$D/$1.key" -out "$D/$1.crt" 2>/dev/null
}
certificate() { # $1 = its files, $2 = the authority, $3 = the name it is for, $4 $5 = valid from, until
  openssl req -newkey rsa:2048 -nodes -config "$D/openssl.cnf" -subj "/CN=$3" \
    -addext "subjectAltName = DNS:$3" -keyout "$D/$1.key" -out "$D/$1.csr" 2>/dev/null
  openssl ca -batch -notext -config "$D/openssl.cnf" -cert "$D/$2.crt" -keyfile "$D/$2.key" \
    -startdate "$4" -enddate "$5" -in "$D/$1.csr" -out "$D/$1.crt" 2>/dev/null
}
day() { date -u -d "$1" +%Y%m%d%H%M%SZ; }

authority known
authority unknown
certificate good known "$NAME" "$(day yesterday)" "$(day tomorrow)"
certificate stranger unknown "$NAME" "$(day yesterday)" "$(day tomorrow)"
certificate misnamed known sip.example.org "$(day yesterday)" "$(day tomorrow)"
certificate expired known "$NAME" "$(day '3 days ago')" "$(day yesterday)"

cp "$D/known.crt" "$ANCHOR"
update-ca-certificates >/dev/null 2>&1
grep -q -F "$(sed -n 2p "$D/known.crt")" "$BUNDLE" || {
  echo "could not put the test's authority into $BUNDLE" >&2
  exit 1
}

# Inputs that stay open: openssl's server ends a connection when its input does, and the station
# helper exits when its commands end.
mkfifo "$D/server.in" "$D/helper.in"
exec 8<> "$D/server.in" 9<> "$D/helper.in"

# --- one case -----------------------------------------------------------------------------------
failed=0
check() { # $1 = helper, $2 = certificate, $3 = expected: REGISTER, or the number of the alert, $4 = the case in words
  what=$(basename "$1")
  : > "$D/seen"
  openssl s_server -accept "$PORT" -naccept 1 -quiet -cert "$D/$2.crt" -key "$D/$2.key" \
    <&8 > "$D/seen" 2> "$D/server.err" &
  server_pid=$!
  sleep 1
  rm -rf "$D/data" && mkdir "$D/data"
  if [ "$what" = station ]; then set -- "$1" "$2" "$3" "$4" "sip:nobody@$NAME"; fi
  SIP_REALM=$NAME RECV_DATA_DIR="$D/data" STATION_DATA_DIR="$D/data" RECV_DEBUG=1 STATION_DEBUG=1 \
    "$1" tls-check no-password ${5:+"$5"} <&9 > "$D/helper.out" 2>&1 &
  helper_pid=$!

  # Until the server has had its one connection (it ends then) or holds the helper's REGISTER.
  n=0
  while [ "$n" -lt 100 ] && kill -0 "$server_pid" 2>/dev/null && ! grep -q "^REGISTER sip:" "$D/seen"; do
    sleep 0.2
    n=$((n + 1))
  done
  if grep -q "^REGISTER sip:$NAME" "$D/seen"; then got=REGISTER
  elif kill -0 "$server_pid" 2>/dev/null; then got="no connection"
  else got=$(sed -n 's/.*SSL alert number \([0-9]*\).*/\1/p' "$D/server.err" | head -n 1)
  fi
  kill "$helper_pid" "$server_pid" 2>/dev/null || true
  wait "$helper_pid" "$server_pid" 2>/dev/null || true
  helper_pid=
  server_pid=

  if [ "${got:-nothing}" = "$3" ]; then
    echo "ok    $what: $4"
  else
    failed=1
    echo "FAIL  $what: $4: expected $3, got ${got:-no alert and no REGISTER}"
    sed 's/^/        server: /' "$D/server.err" | tail -n 5
    grep -v "LIME" "$D/helper.out" | sed 's/^/        helper: /' | tail -n 12
  fi
}

for helper in "$RECV" "$STATION"; do
  check "$helper" good REGISTER "a certificate for the server's name from a known authority is accepted"
  check "$helper" stranger 48 "one from an unknown authority is refused"
  check "$helper" misnamed 42 "one for another name is refused"
  check "$helper" expired 45 "one that has run out is refused"
  mv "$BUNDLE" "$D/bundle.away"
  check "$helper" good 48 "without the system's bundle nothing is accepted"
  mv "$D/bundle.away" "$BUNDLE"
done

[ "$failed" = 0 ] && echo "the helpers check the server's certificate"
exit "$failed"
