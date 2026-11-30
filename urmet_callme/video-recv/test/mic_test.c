/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * mic_test.c - unit test for the live microphone reader of two-way audio (../talkout.h MicIn).
 * No liblinphone: it drives micin_fill the way the capture filter does (20 ms blocks) against a real
 * FIFO fed the way go2rtc feeds talk.sh. LINUX ONLY: it relies on Linux FIFO semantics (FIONREAD on
 * a FIFO opened O_RDWR), as the helpers do; macOS reports an empty queue there.
 *
 *   cc -O2 -Wall -Wno-unused-function -Ivideo-recv video-recv/test/mic_test.c -lm -o /tmp/mic_test
 *   /tmp/mic_test        (exit 0 = all checks passed; takes ~2 s, one of them waits out MIC_IDLE_MS)
 */
#include <math.h>
#include <signal.h>
#include <stdarg.h>
#include <sys/stat.h>
#include "talkout.h"

static void tlog(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  vprintf(fmt, ap);
  va_end(ap);
}

static int fails = 0;
#define CHECK(c, ...)                                 \
  do {                                                \
    if (!(c)) {                                       \
      fails++;                                        \
      printf("FAIL %s:%d: ", __FILE__, __LINE__);     \
      printf(__VA_ARGS__);                            \
      printf("\n");                                   \
    }                                                 \
  } while (0)

/* Reference G.711 A-law ENCODER (the classic Sun g711.c linear2alaw), to check the decoder against. */
static uint8_t lin2alaw(int pcm) {
  static const int seg_end[8] = {0xFF, 0x1FF, 0x3FF, 0x7FF, 0xFFF, 0x1FFF, 0x3FFF, 0x7FFF};
  int mask, seg;
  if (pcm >= 0) mask = 0xD5;
  else {
    mask = 0x55;
    pcm = -pcm - 8;
    if (pcm < 0) pcm = 0;
  }
  for (seg = 0; seg < 8; seg++)
    if (pcm <= seg_end[seg]) break;
  if (seg >= 8) return (uint8_t)(0x7F ^ mask);
  uint8_t aval = (uint8_t)(seg << 4);
  aval |= (seg < 2) ? (pcm >> 4) & 0x0F : (pcm >> (seg + 3)) & 0x0F;
  return (uint8_t)(aval ^ mask);
}

/* Reference G.711 mu-law ENCODER (the classic Sun g711.c linear2ulaw). */
static uint8_t lin2ulaw(int pcm) {
  static const int seg_end[8] = {0xFF, 0x1FF, 0x3FF, 0x7FF, 0xFFF, 0x1FFF, 0x3FFF, 0x7FFF};
  int mask, seg;
  if (pcm < 0) {
    pcm = 0x84 - pcm;
    mask = 0x7F;
  } else {
    pcm += 0x84;
    mask = 0xFF;
  }
  for (seg = 0; seg < 8; seg++)
    if (pcm <= seg_end[seg]) break;
  if (seg >= 8) return (uint8_t)(0x7F ^ mask);
  return (uint8_t)(((seg << 4) | ((pcm >> (seg + 3)) & 0x0F)) ^ mask);
}

#define BLOCK 160 /* samples in 20 ms at 8 kHz = A-law bytes per RTP packet */
static uint8_t tone[BLOCK]; /* 1 kHz at ~37% of full scale, A-law */
static uint8_t blk[BLOCK * 2];
static int16_t *const pcm = (int16_t *)blk;

static void feed(int fd, int packets) {
  for (int i = 0; i < packets; i++) (void)!write(fd, tone, BLOCK);
}
/* One capture block; returns its peak (0 = silence). */
static int pull(MicIn *m, int clip_playing) {
  if (!clip_playing) memset(blk, 0, sizeof blk);
  micin_fill(m, blk, sizeof blk, clip_playing);
  int pk = 0;
  for (int i = 0; i < BLOCK; i++)
    if (abs(pcm[i]) > pk) pk = abs(pcm[i]);
  return pk;
}
static int queued(MicIn *m) {
  int q = -1;
  ioctl(m->fd, FIONREAD, &q);
  return q;
}

int main(void) {
  /* 1. The decoder against the reference encoder: every value round-trips within its step. */
  int worst = 0;
  for (int v = -32768; v <= 32767; v += 7) {
    const int d = mic_alaw_to_s16(lin2alaw(v));
    const int err = abs(d - v);
    const int step = abs(v) < 512 ? 16 : abs(v) / 16 + 16;
    if (err > worst) worst = err;
    CHECK(err <= step, "A-law round trip %d -> %d (error %d > %d)", v, d, err, step);
    CHECK((v >= 0) == (d >= 0) || abs(v) < 16, "sign flipped at %d -> %d", v, d);
  }
  CHECK(mic_alaw_to_s16(0xD5) == 8 && mic_alaw_to_s16(0x55) == -8, "the silence codes");
  CHECK(mic_alaw_to_s16(0xAA) == 32256 && mic_alaw_to_s16(0x2A) == -32256, "full scale");
  printf("decoder: worst round-trip error %d\n", worst);

  /* 2. The FIFO path. */
  const char *path = "/tmp/urmet_mic_unittest.alaw";
  unlink(path);
  if (mkfifo(path, 0600) != 0) {
    perror("mkfifo");
    return 2;
  }
  setenv("MIC_TEST_FIFO", path, 1);
  for (int i = 0; i < BLOCK; i++) tone[i] = lin2alaw((int)(12000 * sin(2 * M_PI * 1000 * i / 8000.0)));
  const int w = open(path, O_RDWR | O_NONBLOCK); /* the writer (talk.sh), there before the call */
  feed(w, 20);                                   /* 400 ms written before the call's audio existed */

  MicIn m;
  micin_init(&m, "test", tlog);
  micin_open(&m, "MIC_TEST_FIFO", 8000, 1);
  CHECK(m.fd >= 0, "open failed");
  CHECK(queued(&m) == 0, "audio from before the call survived the open: %d bytes", queued(&m));

  /* Nothing arriving: the silence block is left alone and no session starts. */
  CHECK(pull(&m, 0) == 0, "silence block touched");
  CHECK(!m.active && !g_mic_active, "a session without audio");

  /* A backlog (talk.sh waited 3 s for the call's audio) is DROPPED, not played late. */
  feed(w, 150);
  int pk = pull(&m, 0);
  CHECK(m.active && g_mic_active, "the backlog did not start a session");
  CHECK(queued(&m) <= MIC_PREBUF_MS * 8, "backlog left queued: %d ms", queued(&m) / 8);
  CHECK(m.dropped >= (3000 - MIC_PREBUF_MS - 20) * 8, "dropped only %lld samples", m.dropped);
  CHECK(pk > 10000 && pk < 13000, "the tone was not decoded into the block: peak %d", pk);

  /* A steady real-time feed, 2 s: every block carries audio, nothing dropped, the queue stays small. */
  const long long dropped0 = m.dropped;
  const long under0 = m.underruns;
  int maxq = 0, played = 0;
  for (int t = 0; t < 100; t++) {
    feed(w, 1);
    if (pull(&m, 0) > 10000) played++;
    if (queued(&m) > maxq) maxq = queued(&m);
  }
  CHECK(played == 100, "only %d of 100 blocks carried audio", played);
  CHECK(m.dropped == dropped0, "dropped during a steady feed: %lld", m.dropped - dropped0);
  CHECK(m.underruns == under0, "underruns during a steady feed: %ld", m.underruns - under0);
  CHECK(maxq <= (MIC_PREBUF_MS + MIC_SLACK_MS) * 8, "the queue grew to %d ms", maxq / 8);
  printf("steady feed: queue max %d ms\n", maxq / 8);

  /* Jitter: nothing for 100 ms, then its 5 packets at once. One underrun, silence meanwhile, playing
   * again once the cushion is back, and the cushion one step bigger from then on. */
  int silent = 0;
  for (int t = 0; t < 5; t++)
    if (pull(&m, 0) < 100) silent++;
  CHECK(m.underruns == under0 + 1, "underruns after a gap: %ld", m.underruns - under0);
  CHECK(silent >= 2, "the gap was not silence (%d silent blocks)", silent);
  feed(w, 5);
  CHECK(pull(&m, 0) > 10000, "did not resume after the burst");
  CHECK(m.active, "a 100 ms gap ended the session");
  CHECK(m.prebuf_ms == MIC_PREBUF_MS + MIC_PREBUF_STEP_MS, "cushion after one underrun: %d ms", m.prebuf_ms);
  /* ...and never past its limit, however often the queue runs dry. */
  for (int k = 0; k < 20; k++) {
    feed(w, 12);
    for (int t = 0; t < 16; t++) pull(&m, 0);
  }
  CHECK(m.prebuf_ms == MIC_PREBUF_MAX_MS, "cushion limit: %d ms", m.prebuf_ms);
  CHECK(m.active, "a bursty feed ended the session");

  /* An announcement plays: the microphone is dropped (not delayed) and the clip's samples stay. */
  feed(w, 10);
  for (int i = 0; i < BLOCK; i++) pcm[i] = 1234;
  const long long muted0 = m.muted;
  pull(&m, 1);
  CHECK(queued(&m) == 0, "microphone queued behind a clip: %d bytes", queued(&m));
  CHECK(m.muted > muted0, "muted audio not counted");
  for (int i = 0; i < BLOCK; i++) CHECK(pcm[i] == 1234, "a clip sample was overwritten by the microphone");
  CHECK(m.active, "the clip ended the microphone session");

  /* Switched off: the microphone is dropped exactly like that (nothing played, nothing queued), the
   * session stays on, and switching on again plays at once, with no backlog from the off time. */
  g_mic_muted = 1;
  const long long muted1 = m.muted;
  for (int t = 0; t < 50; t++) { /* a second of talking into a switched-off microphone */
    feed(w, 1);
    CHECK(pull(&m, 0) == 0, "audio played while switched off");
  }
  CHECK(queued(&m) == 0, "microphone queued while switched off: %d bytes", queued(&m));
  CHECK(m.muted - muted1 == 50 * BLOCK, "muted while off: %lld samples", m.muted - muted1);
  CHECK(m.active && g_mic_active, "switching off ended the session");
  g_mic_muted = 0;
  int back = 0;
  for (int t = 0; t < 20 && !back; t++) { /* the cushion refills (it is at its limit by now), then it plays */
    feed(w, 1);
    if (pull(&m, 0) > 10000) back = t + 1;
  }
  CHECK(back > 0 && back <= MIC_PREBUF_MAX_MS / 20 + 1, "did not come back once the cushion was full (block %d)", back);

  /* The browser leaves: what is still queued plays out, and after MIC_IDLE_MS without audio the
   * session is over. */
  for (int t = 0; t < 20; t++) pull(&m, 0);
  CHECK(m.active, "the session ended while its last audio played out");
  usleep((MIC_IDLE_MS + 100) * 1000);
  pull(&m, 0);
  CHECK(!m.active && !g_mic_active, "the session did not end on idle");

  /* The call ends: once our end is closed the writer gets EPIPE (cat dies, go2rtc restarts talk.sh). */
  const int w2 = open(path, O_WRONLY | O_NONBLOCK);
  close(w);
  micin_close(&m);
  signal(SIGPIPE, SIG_IGN);
  errno = 0;
  const ssize_t n = write(w2, tone, BLOCK);
  CHECK(n < 0 && errno == EPIPE, "a write after the close: n=%zd errno=%d", n, errno);
  close(w2);

  /* The format check, on what a microphone sends: words with quiet between them, here a noisy
   * 300 Hz "voice" at changing loudness alternating with a faint noise floor. Sent as A-law it is
   * recognised and raises nothing; the very same sound sent as mu-law (the browser not sending what
   * go2rtc asked for) is flagged; a session with no quiet moment in it is left undecided. */
  for (int law = 0; law < 3; law++) { /* 0 = A-law, 1 = mu-law, 2 = A-law with no quiet moment */
    const int wl = open(path, O_RDWR | O_NONBLOCK);
    MicIn ml;
    micin_init(&ml, "test", tlog);
    micin_open(&ml, "MIC_TEST_FIFO", 8000, 1);
    unsigned seed = 12345;
    long n = 0;
    for (int t = 0; t < 250; t++) { /* 5 s */
      const int talking = law == 2 || (t / 25) % 2 == 0; /* half-second words and pauses */
      const double amp = 3000.0 + 9000.0 * ((t / 25) % 5) / 4.0;
      uint8_t pkt[BLOCK];
      for (int i = 0; i < BLOCK; i++, n++) {
        seed = seed * 1103515245u + 12345u;
        const int noise = (int)((seed >> 16) & 0x7F) - 64; /* +-64: a faint floor */
        const int v = talking ? (int)(amp * sin(2 * M_PI * 300 * n / 8000.0)) + noise * 8 : noise;
        pkt[i] = law == 1 ? lin2ulaw(v) : lin2alaw(v);
      }
      (void)!write(wl, pkt, BLOCK);
      memset(blk, 0, sizeof blk);
      micin_fill(&ml, blk, sizeof blk, 0);
    }
    const char *seen = micin_law_seen(&ml);
    micin_end(&ml, "test");
    if (law == 0) CHECK(!ml.law_warned && !strcmp(seen, "A-law"), "A-law speech read as '%s', warned %d", seen, ml.law_warned);
    if (law == 1) CHECK(ml.law_warned && !strcmp(seen, "mu-law"), "mu-law speech read as '%s', warned %d", seen, ml.law_warned);
    if (law == 2) CHECK(!ml.law_warned && !strcmp(seen, ""), "no quiet moment read as '%s', warned %d", seen, ml.law_warned);
    micin_close(&ml);
    close(wl);
  }

  /* Not G.711's format, or no FIFO named: never opened, and harmless to use. */
  MicIn m2;
  micin_init(&m2, "test", tlog);
  micin_open(&m2, "MIC_TEST_FIFO", 16000, 1);
  CHECK(m2.fd < 0, "opened on a 16 kHz graph");
  MicIn m3;
  micin_init(&m3, "test", tlog);
  micin_open(&m3, NULL, 8000, 1);
  CHECK(m3.fd < 0, "opened with no FIFO named");
  pull(&m3, 0);
  micin_close(&m3);

  unlink(path);
  printf(fails ? "FAILED: %d check(s)\n" : "ALL CHECKS PASSED\n", fails);
  return fails ? 1 : 0;
}
