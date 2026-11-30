/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * campub_test.c - unit test of the camera publisher (campub.h): the address check, the two clocks,
 * the packet framing, the sound's way into Opus packets, and the connection itself against a
 * stand-in for go2rtc's RTSP server on a loopback port. Plain C + pthreads + libopus, no liblinphone:
 *
 *   cc -O2 -Wall -Wno-unused-function -Ivideo-recv video-recv/test/campub_test.c -lopus -lpthread -o /tmp/campub_test
 *   /tmp/campub_test
 */
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>

static char g_log[8192];
static void test_log(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  const size_t n = strlen(g_log);
  vsnprintf(g_log + n, sizeof g_log - n, fmt, ap);
  va_end(ap);
}
#define CAMPUB_LOG test_log
#define CAMPUB_KEEPALIVE_MS 300
#define CAMPUB_IO_TIMEOUT_MS 500
#include "campub.h"

static int g_fail = 0;
#define CHECK(cond, what)                                                                          \
  do {                                                                                             \
    if (cond) printf("  ok    %s\n", what);                                                        \
    else { printf("  FAIL  %s  (%s:%d)\n", what, __FILE__, __LINE__); g_fail++; }                  \
  } while (0)

/* ---- a stand-in for go2rtc's RTSP server ---- */
static struct {
  int lfd, port;
  pthread_mutex_t mu;
  int accepts;      /* connections taken */
  int cfd;          /* the current one (-1 = none) */
  int refuse;       /* answer ANNOUNCE with 404 */
  int stall;        /* stop reading after the handshake */
  char requests[8192];
  uint8_t data[1 << 20]; /* interleaved bytes received after RECORD */
  size_t data_len;
  int closed_by_peer;
} srv = {.mu = PTHREAD_MUTEX_INITIALIZER, .cfd = -1};

static void *server(void *arg) {
  (void)arg;
  for (;;) {
    const int c = accept(srv.lfd, NULL, NULL);
    if (c < 0) return NULL;
    pthread_mutex_lock(&srv.mu);
    srv.accepts++;
    srv.cfd = c;
    srv.data_len = 0;
    srv.closed_by_peer = 0;
    pthread_mutex_unlock(&srv.mu);
    char buf[4096];
    size_t got = 0;
    int recording = 0;
    for (;;) {
      if (recording && srv.stall) {
        usleep(20 * 1000);
        pthread_mutex_lock(&srv.mu);
        const int gone = srv.cfd != c;
        pthread_mutex_unlock(&srv.mu);
        if (gone) break;
        continue;
      }
      const ssize_t r = recv(c, buf + got, sizeof buf - got, 0);
      if (r <= 0) {
        pthread_mutex_lock(&srv.mu);
        if (srv.cfd == c) srv.closed_by_peer = 1;
        pthread_mutex_unlock(&srv.mu);
        break;
      }
      got += (size_t)r;
      if (recording) {
        pthread_mutex_lock(&srv.mu);
        if (srv.data_len + got <= sizeof srv.data) {
          memcpy(srv.data + srv.data_len, buf, got);
          srv.data_len += got;
        }
        pthread_mutex_unlock(&srv.mu);
        got = 0;
        continue;
      }
      for (;;) { /* whole requests in the buffer */
        buf[got] = '\0';
        char *end = strstr(buf, "\r\n\r\n");
        if (!end) break;
        size_t head = (size_t)(end - buf) + 4, body = 0;
        const char *cl = strstr(buf, "Content-Length:");
        if (cl && cl < end) body = (size_t)atoi(cl + 15);
        if (got < head + body) break;
        pthread_mutex_lock(&srv.mu);
        const size_t n = strlen(srv.requests);
        snprintf(srv.requests + n, sizeof srv.requests - n, "%.*s", (int)(head + body), buf);
        pthread_mutex_unlock(&srv.mu);
        int cseq = 0;
        const char *cs = strstr(buf, "CSeq:");
        if (cs) cseq = atoi(cs + 5);
        char rep[256];
        if (strncmp(buf, "ANNOUNCE", 8) == 0 && srv.refuse)
          snprintf(rep, sizeof rep, "RTSP/1.0 404 Not Found\r\nCSeq: %d\r\n\r\n", cseq);
        else if (strncmp(buf, "SETUP", 5) == 0)
          snprintf(rep, sizeof rep, "RTSP/1.0 200 OK\r\nCSeq: %d\r\nSession: abc123;timeout=60\r\n\r\n", cseq);
        else
          snprintf(rep, sizeof rep, "RTSP/1.0 200 OK\r\nCSeq: %d\r\n\r\n", cseq);
        if (strncmp(buf, "RECORD", 6) == 0) recording = 1;
        send(c, rep, strlen(rep), MSG_NOSIGNAL);
        memmove(buf, buf + head + body, got - head - body);
        got -= head + body;
      }
    }
    pthread_mutex_lock(&srv.mu);
    if (srv.cfd == c) srv.cfd = -1;
    pthread_mutex_unlock(&srv.mu);
    close(c);
  }
}

static void server_hangup(void) { /* what go2rtc does when the last viewer leaves */
  pthread_mutex_lock(&srv.mu);
  if (srv.cfd >= 0) shutdown(srv.cfd, SHUT_RDWR);
  srv.cfd = -1;
  pthread_mutex_unlock(&srv.mu);
}

static int wait_for(int (*cond)(void), int ms) {
  for (int t = 0; t < ms; t += 5) {
    if (cond()) return 1;
    usleep(5000);
  }
  return cond();
}
static int is_connected(void) { return campub_connected(); }
static int is_disconnected(void) { return !campub_connected(); }
static size_t data_len(void) {
  pthread_mutex_lock(&srv.mu);
  const size_t n = srv.data_len;
  pthread_mutex_unlock(&srv.mu);
  return n;
}
static size_t g_want_bytes;
static int has_bytes(void) { return data_len() >= g_want_bytes; }
static int g_want_frames;
static int has_frames(void);
static int g_want_accepts;
static int has_accepts(void) {
  pthread_mutex_lock(&srv.mu);
  const int n = srv.accepts;
  pthread_mutex_unlock(&srv.mu);
  return n >= g_want_accepts && campub_connected();
}
static int peer_closed(void) {
  pthread_mutex_lock(&srv.mu);
  const int c = srv.closed_by_peer;
  pthread_mutex_unlock(&srv.mu);
  return c;
}

/* The k-th interleaved frame the server got: channel, RTP fields, payload. 0 when there is none. */
typedef struct { int ch, pt, marker; unsigned seq; uint32_t ts; const uint8_t *payload; size_t len; } Frame;
static int frame_at(int k, Frame *f) {
  size_t off = 0;
  const size_t n = data_len();
  for (int i = 0;; i++) {
    if (off + 4 > n || srv.data[off] != '$') return 0;
    const size_t len = ((size_t)srv.data[off + 2] << 8) | srv.data[off + 3];
    if (off + 4 + len > n) return 0;
    if (i == k) {
      const uint8_t *p = srv.data + off + 4;
      f->ch = srv.data[off + 1];
      f->pt = p[1] & 0x7F;
      f->marker = p[1] >> 7;
      f->seq = ((unsigned)p[2] << 8) | p[3];
      f->ts = ((uint32_t)p[4] << 24) | ((uint32_t)p[5] << 16) | ((uint32_t)p[6] << 8) | p[7];
      f->payload = p + 12;
      f->len = len - 12;
      return 1;
    }
    off += 4 + len;
  }
}

static int has_frames(void) {
  Frame f;
  return frame_at(g_want_frames - 1, &f);
}

/* Is this a valid Opus packet of one 20 ms frame at 8 kHz, and how loud is what it decodes to? */
static int opus_peak(const uint8_t *p, size_t n) {
  static OpusDecoder *dec;
  int err;
  if (!dec) dec = opus_decoder_create(8000, 1, &err);
  int16_t pcm[960];
  const int got = opus_decode(dec, p, (opus_int32)n, pcm, 960, 0);
  if (got != CAMPUB_AUDIO_FRAME) return -1;
  int peak = 0;
  for (int k = 0; k < got; k++) {
    const int a = pcm[k] < 0 ? -pcm[k] : pcm[k];
    if (a > peak) peak = a;
  }
  return peak;
}

int main(void) {
  int port;
  char path[160];

  printf("only go2rtc on this machine is a valid target\n");
  CHECK(campub_parse_url("rtsp://127.0.0.1:8554/4ab109becbff2eb7ec8c9d9fefe8fdaa", &port, path, sizeof path) &&
        port == 8554 && strcmp(path, "4ab109becbff2eb7ec8c9d9fefe8fdaa") == 0, "go2rtc's {output} address");
  CHECK(!campub_parse_url("rtsp://192.168.1.20:8554/abc", &port, path, sizeof path), "another host");
  CHECK(!campub_parse_url("rtsp://127.0.0.1.example.com:8554/abc", &port, path, sizeof path), "a look-alike host");
  CHECK(!campub_parse_url("rtsp://localhost:8554/abc", &port, path, sizeof path), "a name instead of the address");
  CHECK(!campub_parse_url("rtsp://127.0.0.1/abc", &port, path, sizeof path), "no port");
  CHECK(!campub_parse_url("rtsp://127.0.0.1:0/abc", &port, path, sizeof path) &&
        !campub_parse_url("rtsp://127.0.0.1:70000/abc", &port, path, sizeof path), "an impossible port");
  CHECK(!campub_parse_url("rtsp://127.0.0.1:8554/", &port, path, sizeof path), "no path");
  CHECK(!campub_parse_url("rtsp://127.0.0.1:8554/a/b", &port, path, sizeof path) &&
        !campub_parse_url("rtsp://127.0.0.1:8554/a?b=c", &port, path, sizeof path) &&
        !campub_parse_url("rtsp://127.0.0.1:8554/a b", &port, path, sizeof path), "anything but a plain name as the path");
  CHECK(!campub_parse_url("http://127.0.0.1:8554/abc", &port, path, sizeof path) &&
        !campub_parse_url("", &port, path, sizeof path) && !campub_parse_url(NULL, &port, path, sizeof path),
        "another scheme, nothing at all");

  printf("the video clock follows the panel's timestamps\n");
  {
    CampubClock c;
    memset(&c, 0, sizeof c);
    const uint32_t t0 = campub_video_ts(&c, 5000000u, 1000);
    CHECK(campub_video_ts(&c, 5000000u, 1004) == t0, "all packets of a picture share its timestamp");
    CHECK(campub_video_ts(&c, 5007200u, 1080) == t0 + 7200 && campub_video_ts(&c, 5014400u, 1165) == t0 + 14400,
          "the spacing between pictures is the panel's (80 ms = 7200), not the arrival's");
    CHECK(campub_video_ts(&c, 5021600u, 4160) == t0 + 21600 && c.jumps == 0,
          "a picture that arrives 3 s late keeps its place: it was captured back then");
    CHECK(campub_video_ts(&c, 5021600u + 225000u, 6660) == t0 + 21600 + 225000 && c.jumps == 0,
          "a 2.5 s pause on a clock that kept running passes as it is");
    const uint32_t before = c.out;
    CHECK(campub_video_ts(&c, 1234u, 6760) == before + 9000 && c.jumps == 1,
          "a clock that restarted (timestamp went back) continues by the 100 ms that really passed");
    CHECK(campub_video_ts(&c, 1234u + 90000u * 3600u, 6840) == before + 9000 + 7200 && c.jumps == 2,
          "so does one that leapt an hour ahead");
    CHECK(campub_video_ts(&c, 1234u + 90000u * 3600u + 7200u, 6920) == before + 9000 + 14400, "and then follows the new clock");
    memset(&c, 0, sizeof c);
    const uint32_t w0 = campub_video_ts(&c, 0xFFFFF000u, 50);
    CHECK(campub_video_ts(&c, 0x00000C20u, 130) == w0 + 7200 && c.jumps == 0, "the 32-bit wrap is an ordinary step");
  }

  printf("the sound clock counts 20 ms packets and skips a pause\n");
  {
    CampubClock c;
    memset(&c, 0, sizeof c);
    int m;
    const uint32_t t0 = campub_audio_ts(&c, 1000, &m);
    CHECK(m == 1, "the first packet is marked as the start of sound");
    CHECK(campub_audio_ts(&c, 1020, &m) == t0 + 960 && m == 0 && campub_audio_ts(&c, 1040, &m) == t0 + 1920,
          "steady packets follow one another, 960 apart (20 ms on Opus's 48 kHz clock)");
    CHECK(campub_audio_ts(&c, 1075, &m) == t0 + 2880 && campub_audio_ts(&c, 1076, &m) == t0 + 3840 &&
          campub_audio_ts(&c, 1100, &m) == t0 + 4800 && m == 0 && c.jumps == 0,
          "a late tick and the catch-up after it change nothing");
    const uint32_t before = c.out;
    CHECK(campub_audio_ts(&c, 1100 + 1620, &m) == before + 960 + 1600 * 48 && m == 1 && c.jumps == 1,
          "after 1.6 s without sound the timestamp skips 1.6 s and the packet is marked");
    CHECK(campub_audio_ts(&c, 1100 + 1640, &m) == before + 960 + 1600 * 48 + 960 && m == 0, "then it counts on");
  }

  printf("a packet on the wire\n");
  {
    uint8_t f[64];
    static const uint8_t pay[] = {1, 2, 3};
    const size_t n = campub_frame(f, sizeof f, 2, 97, 1, 0x1234, 0xA1B2C3D4u, 0x55524d01u, pay, sizeof pay);
    static const uint8_t want[] = {'$', 2, 0, 15, 0x80, 0xE1, 0x12, 0x34, 0xA1, 0xB2, 0xC3, 0xD4, 0x55, 0x52, 0x4d, 0x01, 1, 2, 3};
    CHECK(n == sizeof want && memcmp(f, want, n) == 0, "channel, length, RTP header, payload");
    CHECK(campub_frame(f, 18, 2, 97, 0, 0, 0, 0, pay, sizeof pay) == 0, "one that does not fit is not written");
  }

  /* ---- the connection ---- */
  signal(SIGPIPE, SIG_IGN);
  srv.lfd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in sa;
  memset(&sa, 0, sizeof sa);
  sa.sin_family = AF_INET;
  sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  socklen_t sl = sizeof sa;
  if (bind(srv.lfd, (struct sockaddr *)&sa, sizeof sa) != 0 || listen(srv.lfd, 4) != 0 ||
      getsockname(srv.lfd, (struct sockaddr *)&sa, &sl) != 0) {
    printf("cannot listen on loopback\n");
    return 1;
  }
  srv.port = ntohs(sa.sin_port);
  pthread_t st;
  pthread_create(&st, NULL, server, NULL);
  char url[128];
  snprintf(url, sizeof url, "rtsp://127.0.0.1:%d/4ab109becbff2eb7", srv.port);
  static const uint8_t nal[] = {0x67, 0x42, 0x80, 0x1f};
  static int16_t tone[160], quiet[160];
  for (int k = 0; k < 160; k++) tone[k] = (int16_t)(k % 8 < 4 ? 12000 : -12000); /* a 1 kHz square */

  printf("nothing goes anywhere before a target is named\n");
  CHECK(campub_video(nal, sizeof nal, 1, 0, campub_now_ms()) == 0 && campub_audio(tone, 160, campub_now_ms()) == 0,
        "video and sound report that nobody is watching");

  printf("announcing both tracks to go2rtc\n");
  campub_set_target(url);
  CHECK(wait_for(is_connected, 2000), "connected");
  pthread_mutex_lock(&srv.mu);
  const char *rq = srv.requests;
  const char *announce = strstr(rq, "ANNOUNCE rtsp://127.0.0.1:"), *sdp = strstr(rq, "application/sdp");
  CHECK(announce && sdp && strstr(rq, "m=video 0 RTP/AVP 96") && strstr(rq, "a=rtpmap:96 H264/90000") &&
        strstr(rq, "packetization-mode=1") && strstr(rq, "m=audio 0 RTP/AVP 97") && strstr(rq, "a=rtpmap:97 opus/48000/2"),
        "ANNOUNCE describes H.264 and Opus");
  const char *s0 = strstr(rq, "/trackID=0 RTSP/1.0"), *s1 = strstr(rq, "/trackID=1 RTSP/1.0");
  CHECK(s0 && s1 && s0 < s1 && strstr(rq, "interleaved=0-1;mode=record") && strstr(rq, "interleaved=2-3;mode=record"),
        "SETUP of both tracks, video on channel 0, sound on 2");
  const char *rec = strstr(rq, "RECORD rtsp://127.0.0.1:");
  CHECK(rec && strstr(rec, "Session: abc123\r\n"), "RECORD with the session go2rtc gave (without its ;timeout)");
  pthread_mutex_unlock(&srv.mu);
  CHECK(strstr(g_log, "camera stream open to go2rtc") != NULL, "and says so in the log");

  printf("media goes out as it comes in\n");
  long long now = campub_now_ms();
  CHECK(campub_video(nal, sizeof nal, 777000u, 0, now) == 1 && campub_video(nal, sizeof nal, 777000u, 1, now) == 1 &&
        campub_audio(tone, 160, now) == 1 && campub_video(nal, sizeof nal, 784200u, 1, now + 80) == 1 &&
        campub_audio(quiet, 80, now + 10) == 1 && campub_audio(quiet, 80, now + 20) == 1, "queued");
  g_want_frames = 5;
  CHECK(wait_for(has_frames, 2000), "and received");
  Frame f0, f1, f2, f3, f4, none;
  CHECK(frame_at(0, &f0) && frame_at(1, &f1) && frame_at(2, &f2) && frame_at(3, &f3) && frame_at(4, &f4) &&
        !frame_at(5, &none), "five packets, in order");
  CHECK(f0.ch == 0 && f0.pt == 96 && !f0.marker && f1.marker && f1.seq == f0.seq + 1 && f1.ts == f0.ts &&
        f0.len == sizeof nal && memcmp(f0.payload, nal, sizeof nal) == 0,
        "video: the payload untouched, one timestamp per picture, the panel's marker bit");
  CHECK(f3.ch == 0 && f3.seq == f1.seq + 1 && f3.ts == f0.ts + 7200, "the next picture 7200 later, as the panel stamped it");
  CHECK(f2.ch == 2 && f2.pt == 97 && f2.marker && opus_peak(f2.payload, f2.len) > 3000,
        "sound: one Opus packet per 20 ms on channel 2, the first one marked, and it decodes to the tone");
  CHECK(f4.ch == 2 && !f4.marker && f4.seq == f2.seq + 1 && f4.ts == f2.ts + 960 && opus_peak(f4.payload, f4.len) >= 0,
        "two 10 ms buffers make the next packet, 960 later");

  printf("a pause in the sound\n");
  now = campub_now_ms();
  CHECK(campub_audio(quiet, 80, now + 40) == 1, "half a packet is held for its other half");
  CHECK(campub_audio(tone, 160, now + 40 + 1500) == 1, "sound again after 1.5 s");
  g_want_frames = 6;
  Frame f5;
  CHECK(wait_for(has_frames, 2000) && frame_at(5, &f5) && !frame_at(6, &none), "gives ONE packet: the stale half is dropped");
  CHECK(f5.marker && f5.ts - f4.ts > 48000 && f5.ts - f4.ts < 96000, "marked, its timestamp ahead by the pause");

  printf("a quiet connection is kept alive\n");
  g_want_bytes = data_len() + 64;
  CHECK(wait_for(has_bytes, 2000), "sender reports arrive when there is no media");
  Frame r;
  CHECK(frame_at(6, &r) && r.ch == 1 && frame_at(7, &r) && r.ch == 3, "one per track, on the control channels");
  CHECK(campub_connected(), "and the stream stays up");

  printf("go2rtc hangs up when its last viewer leaves\n");
  server_hangup();
  CHECK(wait_for(is_disconnected, 2000), "noticed within moments");
  CHECK(campub_video(nal, sizeof nal, 1, 0, campub_now_ms()) == 0 && campub_audio(tone, 160, campub_now_ms()) == 0,
        "from then on: nobody is watching");
  CHECK(strstr(g_log, "go2rtc ended it") != NULL, "and the log says who ended it");

  printf("a viewer comes back: the same target again\n");
  const int accepts = srv.accepts;
  campub_set_target(url);
  CHECK(wait_for(is_connected, 2000) && srv.accepts == accepts + 1, "a new connection");
  campub_set_target(url);
  usleep(150 * 1000);
  CHECK(campub_connected() && srv.accepts == accepts + 1, "naming it again while it is up changes nothing");
  now = campub_now_ms();
  campub_audio(tone, 160, now);
  g_want_frames = 1;
  Frame a0;
  CHECK(wait_for(has_frames, 2000) && frame_at(0, &a0) && a0.marker, "its clocks start afresh");

  printf("a viewer who left and came straight back\n");
  g_want_accepts = srv.accepts + 1;
  server_hangup();
  campub_set_target(url); /* asked for again before the close was even noticed */
  CHECK(wait_for(has_accepts, 2000), "is connected anew, not mistaken for the connection that just died");

  printf("the camera's media ends\n");
  campub_set_target("");
  CHECK(wait_for(is_disconnected, 2000) && wait_for(peer_closed, 2000), "the connection is closed from our side");

  printf("go2rtc has no viewer waiting, or the address is wrong\n");
  srv.refuse = 1;
  g_log[0] = '\0';
  campub_set_target(url);
  usleep(1200 * 1000);
  CHECK(!campub_connected() && strstr(g_log, "not started") != NULL, "a refused announcement is given up, with a line in the log");
  srv.refuse = 0;
  g_log[0] = '\0';
  campub_set_target("rtsp://192.168.1.20:8554/abc");
  usleep(200 * 1000);
  CHECK(!campub_connected() && strstr(g_log, "not an address of go2rtc") != NULL, "another host is never connected to");

  printf("a go2rtc that stops reading\n");
  srv.stall = 1;
  campub_set_target(url);
  CHECK(wait_for(is_connected, 2000), "connected");
  {
    static uint8_t big[1400];
    int dropped = 0, queued = 0;
    /* Keep sending, as a live call would, until the socket's buffers and then the queue are full. */
    const long long until = campub_now_ms() + 8000;
    for (uint32_t k = 0; campub_connected() && campub_now_ms() < until; k++) {
      const int rr = campub_video(big, sizeof big, 90000u + k, 0, campub_now_ms());
      if (rr < 0) dropped++;
      if (rr > 0) queued++;
      if (rr < 0) usleep(1000);
    }
    CHECK(dropped > 0 && queued > 0, "once the queue is full, packets are refused instead of piling up");
    CHECK(!campub_connected(), "and the stuck connection is given up after the send timeout");
  }
  server_hangup();

  if (g_fail) {
    printf("\n%d CHECK(S) FAILED\n", g_fail);
    return 1;
  }
  printf("\nALL CHECKS PASSED\n");
  return 0;
}
