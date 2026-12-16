# Ubuntu 24.04 base -- REQUIRED for the video path. The camera pipeline embeds liblinphone plus a
# custom mediastreamer2 tap filter (video-recv/recv.c) that must win the H.264 decoder lookup, and
# that tap is VERSION-FRAGILE: on Debian trixie (liblinphone 5.3.105 / mediastreamer2 v14) it stops
# producing frames -- the camera call connects but recv never reports media, so stream.sh gets a 503
# and go2rtc shows the camera "unavailable" (the 2Voice video regression Noemi caught, 2026-09).
# 2Voice door-open is unaffected (station.c's door call does not need the tap). Ubuntu 24.04 is
# the PROVEN media environment -- do NOT "modernize" the base to Debian/Alpine without re-verifying
# video on a real panel. ubuntu:24.04 is multi-arch, so the composable-actions CI
# (.github/workflows) still builds per-arch with no build.yaml. No S6 here, so config.yaml sets
# init: true (tini reaps the ffmpeg/go2rtc/stream.sh grandchildren).
#
# SINGLE-STAGE on purpose: a multi-stage split shrinks the image but (a) doubles the apt phase and
# (b) separates the compile-time and run-time liblinphone/mediastreamer -- another place the fragile
# media stack can drift. Keep single-stage until video is re-verified; optimize size later, via beta.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

# go2rtc is PINNED and checksum-verified, not "latest". src/go2rtc.ts keeps its API off the network
# (api.listen empty, api.unix_listen: only the add-on's filter, src/go2rtcGate.ts, reaches it) and
# hardens it with go2rtc config keys (app.modules, api.allow_paths, exec.allow_paths); go2rtc silently
# ignores keys it doesn't know, so an unpinned upgrade that renamed one would quietly undo it. Bump the
# version deliberately: update BOTH sha256s (sha256sum of go2rtc_linux_amd64 / go2rtc_linux_arm64
# from the release) and re-check those keys still exist.
ARG GO2RTC_VERSION=1.9.14
ARG GO2RTC_SHA256_AMD64=32d616af226bd731678ffde328b94cfb94e30339bfefc469cfb76323144615a6
ARG GO2RTC_SHA256_ARM64=359fabade8a7a51e81a55fe6df6b0ef81764a5e1d63179577534eaaa71904b50

# NOTE: linphone-cli is REQUIRED (not just for its binaries): it pulls linphone-common, which ships
# /usr/share/belr/grammars/identity_grammar. Without it liblinphone FATALs ("Unable to load Identity
# Address grammar") and recv crash-loops. liblinphone-dev alone only provides the sdp/vcard grammars.
# Do NOT drop linphone-cli to slim the image. On Ubuntu, liblinphone-dev pulls the mediastreamer/ortp
# dev symlinks, so recv/station link -lmediastreamer -lortp (NOT the Debian -lmediastreamer2).
# ca-certificates is needed at run time too, and not only by curl and node: the helpers check the
# SIP server's certificate against its bundle (video-recv/lpcommon.h, LP_ROOT_CA) and connect to
# no server without it.
#
# Node comes from NodeSource's repository, checked against NodeSource's signing key, which is kept
# here (nodesource.asc: "NSolid <nsolid-gpg@nodesource.com>", fingerprint
# 6F71 F525 2828 41EE DAF8 51B4 2F59 B5F9 9B1B E0B4) instead of running their setup script as root at
# every build. The source and the pin are the ones that script writes.
COPY nodesource.asc /usr/share/keyrings/nodesource.asc
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl build-essential pkg-config \
      liblinphone-dev linphone-cli mediastreamer2-plugin-openh264 libopus-dev ffmpeg \
 && printf '%s\n' 'Types: deb' 'URIs: https://deb.nodesource.com/node_22.x' 'Suites: nodistro' \
      'Components: main' 'Signed-By: /usr/share/keyrings/nodesource.asc' \
      > /etc/apt/sources.list.d/nodesource.sources \
 && printf '%s\n' 'Package: nodejs' 'Pin: origin deb.nodesource.com' 'Pin-Priority: 600' \
      > /etc/apt/preferences.d/nodejs \
 && apt-get update \
 && apt-get install -y --no-install-recommends nodejs \
 && command -v npm \
 && node --version \
 && arch="$(dpkg --print-architecture)" \
 && case "$arch" in \
      amd64) sum="$GO2RTC_SHA256_AMD64" ;; \
      arm64) sum="$GO2RTC_SHA256_ARM64" ;; \
      *) echo "no go2rtc checksum for $arch" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/go2rtc \
      "https://github.com/AlexxIT/go2rtc/releases/download/v${GO2RTC_VERSION}/go2rtc_linux_${arch}" \
 && echo "$sum  /usr/local/bin/go2rtc" | sha256sum -c - \
 && chmod +x /usr/local/bin/go2rtc \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json* tsconfig.json tsconfig.build.json ./
RUN npm ci
COPY src ./src
COPY video-recv/recv.c ./recv.c
COPY video-recv/recvcore.h ./recvcore.h
COPY video-recv/station.c ./station.c
COPY video-recv/stationcore.h ./stationcore.h
COPY video-recv/lpcommon.h ./lpcommon.h
COPY video-recv/talkout.h ./talkout.h
COPY video-recv/h264tap.h ./h264tap.h
COPY video-recv/h264rtp.h ./h264rtp.h
COPY video-recv/campub.h ./campub.h
COPY stream.sh ./stream.sh
COPY talk.sh ./talk.sh

# Build the TS control plane, compile the liblinphone helpers (recv = the Ipercom camera receiver,
# station = the 2Voice station helper), drop dev deps.
RUN npm run build \
 && cc -O2 -Wall recv.c -llinphone -lbctoolbox -lbellesip -lmediastreamer -lortp -lopus \
      -o /usr/local/bin/recv \
 && cc -O2 -Wall station.c -llinphone -lbctoolbox -lbellesip -lmediastreamer -lortp -lopus \
      -o /usr/local/bin/station \
 && chmod +x /app/stream.sh /app/talk.sh \
 && npm prune --omit=dev

ENV NODE_ENV=production
CMD ["node", "dist/index.js"]
