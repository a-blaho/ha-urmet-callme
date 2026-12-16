/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * campub.h - publishes the camera to go2rtc the way the official app plays it: as two independent
 * streams, each on its own clock.
 *
 * THE MODEL. In the app, liblinphone receives the panel's video and sound as two RTP streams and
 * plays each as it arrives; nothing combines them, so when the panel pauses its video (it does, for
 * about 2 s, whenever the audio of a running call is opened) the picture holds and the sound carries on. The
 * add-on cannot draw on a screen: its viewer is a browser behind go2rtc. So the helper is a RELAY
 * between the two: the same two streams go on to go2rtc untouched, and the browser's WebRTC stack
 * does what liblinphone's players do in the app.
 *   - video: the panel's H.264 RTP payloads as received (no decode, no repacketizing), with the
 *     panel's own timestamps;
 *   - sound: what liblinphone decoded for the "speaker", encoded to Opus in 20 ms packets, timestamps
 *     counting samples.
 * Both are RTP over one RTSP connection (TCP interleaved) to go2rtc's `{output}` address, the same
 * way ffmpeg would publish, except that nothing here puts the two on a common timeline.
 *
 * WHY OPUS, when the call itself is G.711 and browsers play G.711. Because of what go2rtc does with
 * G.711 on its way to a browser: it repacks it into 1024-byte packets (128 ms) and numbers them with
 * timestamps of its own. Measured 2026-11-29 in a browser on this pipeline: the sound sat ~190 ms in
 * the browser's buffer, and the browser, lining the picture up against those timestamps, held the
 * picture back ~490 ms: the picture ran about 0.3 s behind the sound. Opus is WebRTC's own codec and
 * go2rtc passes its packets through untouched, timestamps included.
 *
 * WHAT THIS REPLACED (2026-11). The helper used to strip the RTP, write raw H.264 and PCM into two
 * FIFOs, and an ffmpeg per viewer re-timed, re-encoded and muxed them. Raw bytes carry no timestamps,
 * so ffmpeg had to invent them from its wall clock; it reads sound only as far as the picture has
 * got, so every video pause held the sound back and then released it in one late burst. Keeping the
 * RTP timing removes the reason for all of it.
 *
 * LIFE OF A CONNECTION. The includer names the target (campub_set_target) when a camera's media is
 * wanted; a sender thread connects, announces both tracks (so go2rtc can answer its viewer before the
 * first picture exists) and then writes whatever the media threads queue. go2rtc closes the
 * connection the moment its last viewer leaves: that is the "nobody is watching" signal
 * (campub_connected, and campub_video/campub_audio returning 0). Between calls on a connection that
 * stays (a 2Voice camera switch re-dials) RTCP sender reports keep go2rtc from timing the publisher
 * out (it gives a silent one 15 s).
 *
 * TIMESTAMPS. A relay is the sender of its own RTP stream, so its timestamps must make sense on
 * their own:
 *   - video follows the panel's timestamps (their spacing is the capture timing). When they jump
 *     back, or ahead of real time (the panel restarted its encoder), the stream is re-anchored so
 *     that it advances by the wall-clock time that passed instead;
 *   - sound counts samples (at Opus's 48 kHz clock), and after a pause in the sound (the audio graph is rebuilt when the
 *     call's audio opens) skips ahead by the length of the pause, with the marker bit, as RTP
 *     senders do after silence. Continuing without the skip would look like a network delay to the
 *     viewer's player, which would then buffer that much sound for good.
 *
 * The includer defines CAMPUB_LOG(fmt, ...) before including. One includer per binary. The pure parts
 * (URL check, clocks, packet building) and the connection are unit-tested in
 * test/campub_test.c against a stand-in server.
 */
#ifndef URMET_CAMPUB_H
#define URMET_CAMPUB_H

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <opus/opus.h>
#include <poll.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#ifndef CAMPUB_LOG
#error "define CAMPUB_LOG before including campub.h"
#endif
#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0 /* macOS (unit tests): SO_NOSIGPIPE on the socket instead */
#endif

#define CAMPUB_VIDEO_PT 96
#define CAMPUB_AUDIO_PT 97
#define CAMPUB_VIDEO_RATE 90000
#define CAMPUB_AUDIO_RATE 8000   /* what comes in: the call is G.711, so 8 kHz mono */
#define CAMPUB_AUDIO_FRAME 160   /* samples per Opus packet: 20 ms */
#define CAMPUB_AUDIO_CLOCK 48000 /* Opus RTP timestamps count at 48 kHz whatever the sound's rate */
#define CAMPUB_AUDIO_BITRATE 24000 /* plenty for narrowband speech */
/* Video: the panel's timestamps may run this far ahead of the wall clock between two pictures before
 * that counts as a jump (its pictures are ~80 ms apart; a restart lands anywhere in 2^32). */
#define CAMPUB_VIDEO_JUMP_MS 1000
/* Sound: packets later than this after the previous one ended follow a pause, not ticker jitter
 * (buffers are 10-20 ms long and the ticker catches up within one or two). */
#define CAMPUB_AUDIO_GAP_MS 100
#define CAMPUB_QUEUE_BYTES (512 * 1024) /* ~20 s of the panel's video: only a stuck go2rtc fills it */
#ifndef CAMPUB_KEEPALIVE_MS /* (the unit test shortens these two) */
#define CAMPUB_KEEPALIVE_MS 5000
#endif
#ifndef CAMPUB_IO_TIMEOUT_MS
#define CAMPUB_IO_TIMEOUT_MS 3000
#endif
#define CAMPUB_CONNECT_TRIES 3
#define CAMPUB_URL_MAX 256

/* ---- pure parts -------------------------------------------------------------------------------- */

/* The target must be go2rtc on THIS machine: rtsp://127.0.0.1:<port>/<path>. The address comes from
 * go2rtc through stream.sh and the control plane. Nobody outside the add-on can give go2rtc a stream
 * today (src/go2rtcGate.ts), but it is still checked at every step, whatever a later change lets
 * through; here it keeps the camera from ever being sent to another host. */
static int campub_parse_url(const char *url, int *port, char *path, size_t pathsz) {
  static const char prefix[] = "rtsp://127.0.0.1:";
  if (!url || strncmp(url, prefix, sizeof prefix - 1) != 0) return 0;
  const char *p = url + sizeof prefix - 1;
  long v = 0;
  int digits = 0;
  for (; *p >= '0' && *p <= '9' && digits < 6; p++, digits++) v = v * 10 + (*p - '0');
  if (!digits || v < 1 || v > 65535 || *p != '/') return 0;
  p++;
  const size_t n = strlen(p);
  if (n == 0 || n >= pathsz || n > 128) return 0;
  for (size_t k = 0; k < n; k++) {
    const char c = p[k];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '-'))
      return 0;
  }
  *port = (int)v;
  memcpy(path, p, n + 1);
  return 1;
}

/* One track's outgoing timestamps (see TIMESTAMPS above). */
typedef struct {
  int started;
  uint32_t out;    /* the timestamp last handed out */
  uint32_t src;    /* video: the panel's timestamp it stands for */
  long long at_ms; /* when (video: the first packet of that picture; sound: when the packet was complete) */
  long jumps;      /* re-anchors (video) or pauses skipped (sound) */
} CampubClock;

static uint32_t campub_wall_ts(long long now_ms, uint32_t rate) {
  return (uint32_t)((unsigned long long)now_ms * rate / 1000);
}

/* Video: `src` is the panel's RTP timestamp of this packet. All packets of a picture share it. */
static uint32_t campub_video_ts(CampubClock *c, uint32_t src, long long now_ms) {
  if (!c->started) {
    c->started = 1;
    c->out = campub_wall_ts(now_ms, CAMPUB_VIDEO_RATE);
  } else if (src != c->src) {
    const int32_t d = (int32_t)(src - c->src);
    const long long wall = now_ms - c->at_ms;
    if (d <= 0 || (long long)d / (CAMPUB_VIDEO_RATE / 1000) > wall + CAMPUB_VIDEO_JUMP_MS) {
      /* Not a later moment on the same clock: carry on from here by the time that really passed.
       * (A picture that merely arrives LATE keeps its own spacing: it was captured back then.) */
      c->out += (uint32_t)(wall > 0 ? wall * (CAMPUB_VIDEO_RATE / 1000) : 1);
      c->jumps++;
    } else {
      c->out += (uint32_t)d;
    }
  } else {
    return c->out;
  }
  c->src = src;
  c->at_ms = now_ms;
  return c->out;
}

/* Sound: one 20 ms packet, complete at `now_ms`. *talkspurt is set when it follows a pause (or is the
 * first): the packet then carries the marker bit. */
static uint32_t campub_audio_ts(CampubClock *c, long long now_ms, int *talkspurt) {
  const uint32_t step = CAMPUB_AUDIO_CLOCK / CAMPUB_AUDIO_RATE * CAMPUB_AUDIO_FRAME; /* 960 */
  const long long frame_ms = CAMPUB_AUDIO_FRAME * 1000 / CAMPUB_AUDIO_RATE;          /* 20 */
  *talkspurt = 0;
  if (!c->started) {
    c->started = 1;
    c->out = campub_wall_ts(now_ms, CAMPUB_AUDIO_CLOCK);
    *talkspurt = 1;
  } else {
    c->out += step;
    const long long pause = now_ms - c->at_ms - frame_ms;
    if (pause > CAMPUB_AUDIO_GAP_MS) {
      c->out += (uint32_t)(pause * (CAMPUB_AUDIO_CLOCK / 1000));
      c->jumps++;
      *talkspurt = 1;
    }
  }
  c->at_ms = now_ms;
  return c->out;
}

/* An RTSP-interleaved RTP packet: '$', channel, 16-bit length, 12-byte RTP header, payload. Returns
 * its size, or 0 when it does not fit `cap` (or cannot be framed at all). */
static size_t campub_frame(uint8_t *out, size_t cap, int channel, int pt, int marker, uint16_t seq,
                           uint32_t ts, uint32_t ssrc, const uint8_t *payload, size_t len) {
  const size_t rtp = 12 + len;
  if (rtp > 0xFFFF || 4 + rtp > cap) return 0;
  out[0] = '$';
  out[1] = (uint8_t)channel;
  out[2] = (uint8_t)(rtp >> 8);
  out[3] = (uint8_t)rtp;
  out[4] = 0x80;
  out[5] = (uint8_t)((marker ? 0x80 : 0) | (pt & 0x7F));
  out[6] = (uint8_t)(seq >> 8);
  out[7] = (uint8_t)seq;
  out[8] = (uint8_t)(ts >> 24);
  out[9] = (uint8_t)(ts >> 16);
  out[10] = (uint8_t)(ts >> 8);
  out[11] = (uint8_t)ts;
  out[12] = (uint8_t)(ssrc >> 24);
  out[13] = (uint8_t)(ssrc >> 16);
  out[14] = (uint8_t)(ssrc >> 8);
  out[15] = (uint8_t)ssrc;
  memcpy(out + 16, payload, len);
  return 4 + rtp;
}

/* The announcement: both tracks, before any media exists. No parameter sets: the panel sends them
 * in the stream with every keyframe (h264rtp.h). */
static const char campub_sdp[] =
    "v=0\r\n"
    "o=- 0 0 IN IP4 127.0.0.1\r\n"
    "s=Urmet CallMe camera\r\n"
    "c=IN IP4 127.0.0.1\r\n"
    "t=0 0\r\n"
    "m=video 0 RTP/AVP 96\r\n"
    "a=rtpmap:96 H264/90000\r\n"
    "a=fmtp:96 packetization-mode=1\r\n"
    "a=control:trackID=0\r\n"
    "m=audio 0 RTP/AVP 97\r\n"
    "a=rtpmap:97 opus/48000/2\r\n"
    "a=fmtp:97 sprop-stereo=0\r\n"
    "a=control:trackID=1\r\n";

/* ---- the connection ---------------------------------------------------------------------------- */

enum { CAMPUB_VIDEO = 0, CAMPUB_AUDIO = 1 };

static struct {
  pthread_mutex_t mu;
  pthread_cond_t cv;
  int thread_up;
  /* what the includer wants (main thread writes, sender thread reads; under mu) */
  char want[CAMPUB_URL_MAX];
  int want_gen;
  /* the live connection (sender thread; `connected` is read by the media threads) */
  volatile int connected;
  int fd;
  char url[CAMPUB_URL_MAX];
  long long since_ms;
  /* outgoing packets, framed, in order, in g_pub_q (under mu) */
  size_t q_len;
  uint16_t seq[2];
  CampubClock clk[2];
  unsigned long pkts[2], dropped[2];
  unsigned long long octets[2];
  /* the sound on its way into 20 ms Opus packets (under mu) */
  OpusEncoder *enc;
  int16_t pend[CAMPUB_AUDIO_FRAME];
  int pend_n;
  long long pend_ms; /* when the last buffer came */
} g_pub = {.mu = PTHREAD_MUTEX_INITIALIZER, .cv = PTHREAD_COND_INITIALIZER, .fd = -1};
static uint8_t g_pub_q[CAMPUB_QUEUE_BYTES];

static long long campub_now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int campub_connected(void) { return g_pub.connected; }

/* Queue one RTP packet for `track`. `ts` is already this stream's own timestamp. Under mu. */
static int campub_queue(int track, int marker, uint32_t ts, const uint8_t *payload, size_t len) {
  const size_t n = campub_frame(g_pub_q + g_pub.q_len, sizeof g_pub_q - g_pub.q_len, track * 2,
                                track == CAMPUB_VIDEO ? CAMPUB_VIDEO_PT : CAMPUB_AUDIO_PT, marker,
                                g_pub.seq[track], ts, 0x55524d00u + (uint32_t)track, payload, len);
  /* The sequence number advances even for a packet that is dropped here, so go2rtc sees the hole. */
  g_pub.seq[track]++;
  if (!n) {
    g_pub.dropped[track]++;
    return -1;
  }
  g_pub.q_len += n;
  g_pub.pkts[track]++;
  g_pub.octets[track] += len;
  pthread_cond_signal(&g_pub.cv);
  return 1;
}

/* One of the panel's H.264 RTP payloads, as received, with the panel's timestamp and marker bit.
 * 1 = on its way to the viewer; 0 = nobody is watching (not connected); -1 = dropped, the queue is
 * full (the caller must then resume at a keyframe: h264_gate_lost). Media thread. */
static int campub_video(const uint8_t *payload, size_t len, uint32_t src_ts, int marker, long long now_ms) {
  if (!g_pub.connected) return 0;
  pthread_mutex_lock(&g_pub.mu);
  int r = 0;
  if (g_pub.connected)
    r = campub_queue(CAMPUB_VIDEO, marker, campub_video_ts(&g_pub.clk[CAMPUB_VIDEO], src_ts, now_ms), payload, len);
  pthread_mutex_unlock(&g_pub.mu);
  return r;
}

/* A buffer of decoded sound (16-bit, 8 kHz mono) that just came off the call, any length: it is cut
 * into 20 ms Opus packets. 1 = going to the viewer (possibly with the next buffer), 0 = nobody is
 * watching, -1 = dropped (queue full). Media thread. */
static int campub_audio(const int16_t *pcm, size_t samples, long long now_ms) {
  if (!g_pub.connected || samples == 0) return 0;
  pthread_mutex_lock(&g_pub.mu);
  int r = 0;
  if (g_pub.connected) {
    r = 1;
    if (!g_pub.enc) {
      int err = 0;
      g_pub.enc = opus_encoder_create(CAMPUB_AUDIO_RATE, 1, OPUS_APPLICATION_VOIP, &err);
      if (g_pub.enc) {
        opus_encoder_ctl(g_pub.enc, OPUS_SET_BITRATE(CAMPUB_AUDIO_BITRATE));
        opus_encoder_ctl(g_pub.enc, OPUS_SET_COMPLEXITY(5)); /* light on a small host, fine for speech */
        opus_encoder_ctl(g_pub.enc, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
      }
    } else if (g_pub.pend_ms && now_ms - g_pub.pend_ms > CAMPUB_AUDIO_GAP_MS) {
      /* The sound paused (the audio graph was rebuilt, a call ended and another began): what was
       * waiting for its other half is from before the pause, and so is the encoder's memory. */
      g_pub.pend_n = 0;
      opus_encoder_ctl(g_pub.enc, OPUS_RESET_STATE);
    }
    g_pub.pend_ms = now_ms;
    while (samples && g_pub.enc) {
      size_t take = (size_t)(CAMPUB_AUDIO_FRAME - g_pub.pend_n);
      if (take > samples) take = samples;
      memcpy(g_pub.pend + g_pub.pend_n, pcm, take * sizeof *pcm);
      g_pub.pend_n += (int)take;
      pcm += take;
      samples -= take;
      if (g_pub.pend_n < CAMPUB_AUDIO_FRAME) break;
      g_pub.pend_n = 0;
      uint8_t pkt[400];
      const opus_int32 n = opus_encode(g_pub.enc, g_pub.pend, CAMPUB_AUDIO_FRAME, pkt, sizeof pkt);
      if (n <= 0) continue;
      int talkspurt;
      const uint32_t ts = campub_audio_ts(&g_pub.clk[CAMPUB_AUDIO], now_ms, &talkspurt);
      if (campub_queue(CAMPUB_AUDIO, talkspurt, ts, pkt, (size_t)n) < 0) r = -1;
    }
    if (!g_pub.enc) r = 0;
  }
  pthread_mutex_unlock(&g_pub.mu);
  return r;
}

/* -- sender thread -- */

static int campub_send_all(int fd, const uint8_t *p, size_t n) {
  while (n) {
    const ssize_t w = send(fd, p, n, MSG_NOSIGNAL);
    if (w > 0) {
      p += w;
      n -= (size_t)w;
    } else if (w < 0 && errno == EINTR) {
      continue;
    } else {
      return 0; /* closed, or stuck longer than the send timeout */
    }
  }
  return 1;
}

/* One request, one reply. Returns the status code (0 = no usable reply); copies the Session id when
 * the reply carries one. */
static int campub_rtsp(int fd, int cseq, const char *method, const char *url, const char *headers,
                       const char *body, char *session, size_t sessionsz) {
  char req[1536];
  const size_t blen = body ? strlen(body) : 0;
  int n = snprintf(req, sizeof req, "%s %s RTSP/1.0\r\nCSeq: %d\r\nUser-Agent: urmet-callme\r\n%s", method, url,
                   cseq, headers ? headers : "");
  if (n < 0 || (size_t)n >= sizeof req) return 0;
  if (blen)
    n += snprintf(req + n, sizeof req - (size_t)n, "Content-Type: application/sdp\r\nContent-Length: %zu\r\n", blen);
  n += snprintf(req + n, sizeof req - (size_t)n, "\r\n");
  if ((size_t)n >= sizeof req) return 0;
  if (!campub_send_all(fd, (const uint8_t *)req, (size_t)n)) return 0;
  if (blen && !campub_send_all(fd, (const uint8_t *)body, blen)) return 0;
  char rep[2048];
  size_t got = 0;
  const long long deadline = campub_now_ms() + CAMPUB_IO_TIMEOUT_MS;
  while (got < sizeof rep - 1) {
    struct pollfd pfd = {.fd = fd, .events = POLLIN};
    const long long left = deadline - campub_now_ms();
    if (left <= 0 || poll(&pfd, 1, (int)left) <= 0) return 0;
    const ssize_t r = recv(fd, rep + got, sizeof rep - 1 - got, 0);
    if (r <= 0) return 0;
    got += (size_t)r;
    rep[got] = '\0';
    if (strstr(rep, "\r\n\r\n")) break;
  }
  int code = 0;
  if (sscanf(rep, "RTSP/1.0 %d", &code) != 1) return 0;
  if (session && sessionsz) {
    for (const char *l = rep; (l = strstr(l, "\r\n")) != NULL;) {
      l += 2;
      if (strncasecmp(l, "Session:", 8) == 0) {
        l += 8;
        while (*l == ' ') l++;
        size_t k = 0;
        while (l[k] && l[k] != ';' && l[k] != '\r' && k + 1 < sessionsz) k++;
        memcpy(session, l, k);
        session[k] = '\0';
        break;
      }
    }
  }
  return code;
}

/* Connect and announce. Returns the socket; or -1 with `why` set (worth another try: go2rtc may be a
 * moment behind us); or -2 when the address itself is refused. */
static int campub_open(const char *url, const char **why) {
  int port;
  char path[160];
  if (!campub_parse_url(url, &port, path, sizeof path)) {
    *why = "not an address of go2rtc on this machine";
    return -2;
  }
  const int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) {
    *why = "no socket";
    return -1;
  }
  /* Not for a child process, should a helper start one (recv did, until 1.6.1): a copy of this
   * socket in it would keep the connection open after we closed it. */
  fcntl(fd, F_SETFD, fcntl(fd, F_GETFD) | FD_CLOEXEC);
  int one = 1;
  setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one); /* live media: never wait to fill a segment */
#ifdef SO_NOSIGPIPE
  setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
  struct timeval tv = {.tv_sec = CAMPUB_IO_TIMEOUT_MS / 1000, .tv_usec = (CAMPUB_IO_TIMEOUT_MS % 1000) * 1000};
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
  struct sockaddr_in sa;
  memset(&sa, 0, sizeof sa);
  sa.sin_family = AF_INET;
  sa.sin_port = htons((uint16_t)port);
  sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (connect(fd, (struct sockaddr *)&sa, sizeof sa) != 0) {
    *why = "go2rtc does not answer";
    close(fd);
    return -1;
  }
  char track[CAMPUB_URL_MAX + 16], hdr[160], session[64] = "";
  int ok = campub_rtsp(fd, 1, "ANNOUNCE", url, NULL, campub_sdp, NULL, 0) == 200;
  if (!ok) *why = "go2rtc refused the stream (no viewer is waiting for it)";
  for (int t = 0; ok && t < 2; t++) {
    snprintf(track, sizeof track, "%s/trackID=%d", url, t);
    if (session[0])
      snprintf(hdr, sizeof hdr, "Transport: RTP/AVP/TCP;unicast;interleaved=%d-%d;mode=record\r\nSession: %s\r\n",
               t * 2, t * 2 + 1, session);
    else
      snprintf(hdr, sizeof hdr, "Transport: RTP/AVP/TCP;unicast;interleaved=%d-%d;mode=record\r\n", t * 2, t * 2 + 1);
    ok = campub_rtsp(fd, 2 + t, "SETUP", track, hdr, NULL, session, sizeof session) == 200;
    if (!ok) *why = "go2rtc refused a track";
  }
  if (ok) {
    snprintf(hdr, sizeof hdr, "Session: %s\r\n", session);
    ok = campub_rtsp(fd, 4, "RECORD", url, hdr, NULL, NULL, 0) == 200;
    if (!ok) *why = "go2rtc refused to record";
  }
  if (!ok) {
    close(fd);
    return -1;
  }
  return fd;
}

/* An RTCP sender report for `track`, framed for its control channel. Under mu. */
static size_t campub_sender_report(uint8_t *out, int track, long long now_ms) {
  const CampubClock *c = &g_pub.clk[track];
  const uint32_t rate = track == CAMPUB_VIDEO ? CAMPUB_VIDEO_RATE : CAMPUB_AUDIO_CLOCK;
  const uint32_t ts = c->started ? c->out + (uint32_t)((now_ms - c->at_ms) * (rate / 1000)) : 0;
  struct timespec rt;
  clock_gettime(CLOCK_REALTIME, &rt);
  const uint32_t ntp_s = (uint32_t)rt.tv_sec + 2208988800u;
  const uint32_t ntp_f = (uint32_t)(((unsigned long long)rt.tv_nsec << 32) / 1000000000ull);
  const uint32_t w[7] = {0x80c80006u, 0x55524d00u + (uint32_t)track, ntp_s, ntp_f, ts,
                         (uint32_t)g_pub.pkts[track], (uint32_t)g_pub.octets[track]};
  out[0] = '$';
  out[1] = (uint8_t)(track * 2 + 1);
  out[2] = 0;
  out[3] = 28;
  for (int k = 0; k < 7; k++) {
    out[4 + k * 4] = (uint8_t)(w[k] >> 24);
    out[5 + k * 4] = (uint8_t)(w[k] >> 16);
    out[6 + k * 4] = (uint8_t)(w[k] >> 8);
    out[7 + k * 4] = (uint8_t)w[k];
  }
  return 32;
}

/* Has go2rtc closed the connection? It does the moment its last viewer leaves. Anything it sends is
 * read and ignored. Under mu; never blocks. */
static int campub_peer_closed(void) {
  struct pollfd pfd = {.fd = g_pub.fd, .events = POLLIN};
  while (poll(&pfd, 1, 0) > 0) {
    uint8_t junk[512];
    const ssize_t r = recv(g_pub.fd, junk, sizeof junk, MSG_DONTWAIT);
    if (r == 0) return 1;
    if (r < 0) return errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR;
  }
  return 0;
}

/* Under mu. `by_go2rtc`: it was go2rtc that ended the connection (NULL `why`), not us. */
static void campub_drop_connection(const char *why) {
  const int by_go2rtc = why == NULL;
  if (by_go2rtc) why = "go2rtc ended it (no viewer left)";
  if (g_pub.fd < 0) return;
  close(g_pub.fd);
  g_pub.fd = -1;
  g_pub.connected = 0;
  g_pub.q_len = 0;
  const long long ms = campub_now_ms() - g_pub.since_ms;
  if (by_go2rtc && ms < 1000 && !g_pub.pkts[CAMPUB_VIDEO])
    /* go2rtc takes any announcement and then drops one that no viewer's stream is waiting for. */
    CAMPUB_LOG("[pub] camera stream closed again at once: nobody is waiting for this camera at go2rtc\n");
  else
    CAMPUB_LOG("[pub] camera stream closed: %s. %.1f s, %lu video packets (%llu kB), %lu sound packets; the "
               "panel's video clock restarted %ld times, the sound paused %ld times%s\n",
               why, ms / 1000.0, g_pub.pkts[CAMPUB_VIDEO], g_pub.octets[CAMPUB_VIDEO] / 1024,
               g_pub.pkts[CAMPUB_AUDIO], g_pub.clk[CAMPUB_VIDEO].jumps, g_pub.clk[CAMPUB_AUDIO].jumps,
               g_pub.dropped[0] + g_pub.dropped[1] ? " (some packets were dropped: go2rtc fell behind)" : "");
}

static void *campub_thread(void *arg) {
  (void)arg;
  static uint8_t out[CAMPUB_QUEUE_BYTES];
  int seen_gen = 0;
  long long last_write_ms = 0;
  pthread_mutex_lock(&g_pub.mu);
  for (;;) {
    if (g_pub.want_gen == seen_gen && !(g_pub.connected && g_pub.q_len)) {
      /* Nothing to do: sleep until told otherwise, but look at the socket now and then. */
      struct timespec until;
      clock_gettime(CLOCK_REALTIME, &until);
      until.tv_nsec += 50 * 1000000;
      if (until.tv_nsec >= 1000000000) {
        until.tv_sec++;
        until.tv_nsec -= 1000000000;
      }
      pthread_cond_timedwait(&g_pub.cv, &g_pub.mu, &until);
    }
    if (g_pub.want_gen != seen_gen) {
      seen_gen = g_pub.want_gen;
      char want[CAMPUB_URL_MAX];
      snprintf(want, sizeof want, "%s", g_pub.want);
      /* Already publishing there? Only if go2rtc has not hung up in the meantime: a viewer who left
       * and came straight back is asked for again before the loop below has looked at the socket. */
      if (g_pub.connected && strcmp(want, g_pub.url) == 0 && !campub_peer_closed()) continue;
      if (g_pub.connected && strcmp(want, g_pub.url) == 0) campub_drop_connection(NULL);
      campub_drop_connection(want[0] ? "the camera goes to another stream" : "the camera's media ended");
      if (!want[0]) continue;
      pthread_mutex_unlock(&g_pub.mu);
      const char *why = "";
      int fd = -1;
      for (int t = 0; t < CAMPUB_CONNECT_TRIES && fd == -1; t++) {
        if (t) usleep(200 * 1000);
        fd = campub_open(want, &why);
      }
      pthread_mutex_lock(&g_pub.mu);
      if (fd < 0) {
        CAMPUB_LOG("[pub] camera stream not started: %s\n", why);
        continue;
      }
      if (g_pub.want_gen != seen_gen && strcmp(g_pub.want, want) != 0) {
        close(fd); /* the target changed while we were connecting: start over */
        continue;
      }
      g_pub.fd = fd;
      snprintf(g_pub.url, sizeof g_pub.url, "%s", want);
      g_pub.q_len = 0;
      g_pub.pend_n = 0;
      g_pub.pend_ms = 0;
      if (g_pub.enc) opus_encoder_ctl(g_pub.enc, OPUS_RESET_STATE);
      memset(g_pub.clk, 0, sizeof g_pub.clk);
      memset(g_pub.pkts, 0, sizeof g_pub.pkts);
      memset(g_pub.dropped, 0, sizeof g_pub.dropped);
      memset(g_pub.octets, 0, sizeof g_pub.octets);
      g_pub.since_ms = last_write_ms = campub_now_ms();
      g_pub.connected = 1;
      CAMPUB_LOG("[pub] camera stream open to go2rtc (%s): the panel's H.264 as received, sound as Opus\n", want);
      continue;
    }
    if (!g_pub.connected) continue;
    if (campub_peer_closed()) {
      campub_drop_connection(NULL);
      continue;
    }
    const long long now = campub_now_ms();
    size_t n = g_pub.q_len;
    if (n) {
      memcpy(out, g_pub_q, n);
      g_pub.q_len = 0;
    } else if (now - last_write_ms >= CAMPUB_KEEPALIVE_MS) {
      n = campub_sender_report(out, CAMPUB_VIDEO, now);
      n += campub_sender_report(out + n, CAMPUB_AUDIO, now);
    } else {
      continue;
    }
    const int fd = g_pub.fd;
    pthread_mutex_unlock(&g_pub.mu);
    const int ok = campub_send_all(fd, out, n);
    pthread_mutex_lock(&g_pub.mu);
    last_write_ms = campub_now_ms();
    if (!ok && g_pub.fd == fd) campub_drop_connection(NULL);
  }
  return NULL;
}

/* Publish the camera to `url` (go2rtc's {output} address for the stream being viewed), or stop with
 * "" / NULL. Asking again for the address already being published to is a no-op, unless go2rtc has
 * closed that connection in the meantime: then it is opened again (a viewer came back). Any thread. */
static void campub_set_target(const char *url) {
  pthread_mutex_lock(&g_pub.mu);
  if (!g_pub.thread_up) {
    pthread_t t;
    if (pthread_create(&t, NULL, campub_thread, NULL) == 0) {
      pthread_detach(t);
      g_pub.thread_up = 1;
    } else {
      CAMPUB_LOG("[pub] no sender thread: the camera cannot be published\n");
    }
  }
  snprintf(g_pub.want, sizeof g_pub.want, "%s", url ? url : "");
  g_pub.want_gen++;
  pthread_cond_signal(&g_pub.cv);
  pthread_mutex_unlock(&g_pub.mu);
}

#endif /* URMET_CAMPUB_H */
