/*
 * talkout.h - announcement ("talk-out") audio input, shared by opendoor.c and recv.c.
 *
 * The control plane (src/announce.ts) plays a clip into a per-place FIFO as raw s16le PCM at the
 * call's rate (8 kHz mono: G.711 is forced in both helpers). Whichever helper holds the call to the
 * station feeds it to the station from its capture filter, in place of the silence it would send:
 * a short read is zero-filled, so RTP keeps flowing at the same pace whether or not a clip is
 * playing (opendoor relies on that steady RTP for its fast DTMF cut-through).
 *
 * The FIFO is opened O_RDWR|O_NONBLOCK when the call's audio graph starts (we also hold a write end,
 * so a writer coming and going never reads as EOF) and closed when it stops. A writer still feeding
 * a call that ended then gets EPIPE, so nothing stale is left over to play on the next call.
 *
 * Diagnostics: the reader splits what it receives into clips (audio after >= TALK_GAP_MS of none)
 * and logs each one: when it started relative to the call audio, a level line per second while it
 * plays, and a summary at the end (audio sent, peak level, clipping, dropouts -- gaps where the
 * writer fed the FIFO slower than real time). That tells "the station got nothing" apart from "the
 * station got a clip, but quiet / clipped / choppy". All of it runs on the mediastreamer ticker
 * thread; g_talk_active / g_talk_last_ms let the helper's main loop follow along.
 *
 * The second input, at the end of this file, is the LIVE MICROPHONE of two-way audio (MicIn): the
 * viewer's voice instead of a clip, from its own FIFO, with its own rules (nothing may queue up).
 *
 * Header-only on purpose: each helper is a single-file build (see ../Dockerfile and CI).
 */
#ifndef TALKOUT_H
#define TALKOUT_H

#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

#define TALK_GAP_MS 1000   /* no audio this long = the clip ended (shorter gaps are dropouts) */
#define TALK_REPORT_MS 1000 /* level line cadence while a clip plays */

typedef void (*talk_log_fn)(const char *fmt, ...);

/* Warm-up: after the call's audio graph starts, send silence this long before reading the FIFO
 * (the writer waits meanwhile, nothing is lost). Some panels switch their speaker on only seconds
 * after the audio is opened: an Ipercom 4NP plays nothing for ~4-5 s (issue #24). 0 = read at once
 * (the 2Voice station). Set by the includer before the call. */
static long long g_talk_warmup_ms = 0;

/* For the helper's main loop: a clip is playing / monotonic ms of its last audio block. */
static volatile int g_talk_active = 0;
static volatile long long g_talk_last_ms = 0;
static volatile long g_talk_clips = 0; /* clips finished so far (the main loop logs RTP per clip) */

static long long talk_now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

typedef struct {
  int fd;
  int has_carry; /* odd byte left over from the last read (keeps samples aligned) */
  uint8_t carry;
  const char *tag;
  talk_log_fn log;
  char path[256];
  long long opened_at; /* graph start (FIFO opened) */
  long long hold_until; /* warm-up: no reading before this (monotonic ms; 0 = none) */
  /* current clip */
  int active;
  long long clip_start, last_audio, last_report;
  long long bytes;   /* audio bytes this clip */
  long blocks;       /* blocks carrying audio */
  long short_blocks; /* blocks only partly filled (writer briefly behind) */
  long gaps;         /* dropouts: runs of empty blocks inside the clip */
  long long gap_start, longest_gap;
  long clipped;      /* samples at full scale */
  int peak;          /* |sample| max this clip */
  long skipped_ms;   /* ticker stalls the caller skipped over while the clip played */
  /* per-report window */
  int win_peak;
  double win_sumabs;
  long win_samp, win_short, win_gaps;
} TalkIn;

static void talkin_init(TalkIn *t, const char *tag, talk_log_fn log) {
  memset(t, 0, sizeof *t);
  t->fd = -1;
  t->tag = tag;
  t->log = log;
}

/* Open the FIFO named by env var `env` (unset/empty = no announcements: plain silence). */
static void talkin_open(TalkIn *t, const char *env, int rate, int nch) {
  const char *p = getenv(env);
  t->opened_at = talk_now_ms();
  if (!p || !*p) return;
  snprintf(t->path, sizeof t->path, "%s", p);
  t->fd = open(t->path, O_RDWR | O_NONBLOCK);
  if (t->fd >= 0) {
    t->log("[%s] talk-out: listening on %s (%d Hz, %d ch, s16le)\n", t->tag, t->path, rate, nch);
    if (g_talk_warmup_ms > 0) {
      t->hold_until = t->opened_at + g_talk_warmup_ms;
      t->log("[%s] talk-out: holding the clip %lld ms for the panel's speaker to switch on\n", t->tag,
             g_talk_warmup_ms);
    }
  }
  else
    t->log("[%s] talk-out: cannot open %s (%s) -- announcements will not play on this call\n",
           t->tag, t->path, strerror(errno));
  fflush(stdout);
}

static int talk_pct(int v) { return (int)((long)v * 100 / 32768); }

static void talkin_end_clip(TalkIn *t, int rate, int nch, const char *why) {
  if (!t->active) return;
  const long audio_ms = (long)(t->bytes * 1000 / (2LL * rate * nch));
  const long wall_ms = (long)(t->last_audio - t->clip_start) + 20;
  t->log("[%s] talk-out: clip ended (%s): %ld ms of audio over %ld ms, %lld B in %ld blocks; "
         "peak %d%% of full scale, %ld clipped samples; %ld dropouts (longest %lld ms), "
         "%ld short blocks, %ld ms skipped on ticker stalls\n",
         t->tag, why, audio_ms, wall_ms, t->bytes, t->blocks, talk_pct(t->peak), t->clipped,
         t->gaps, t->longest_gap, t->short_blocks, t->skipped_ms);
  if (t->peak < 1638) /* < 5% */
    t->log("[%s] talk-out: the clip is very quiet (peak under 5%%); the station may be inaudible\n",
           t->tag);
  if (t->clipped > 0)
    t->log("[%s] talk-out: the clip clips (%ld samples at full scale); expect distortion\n",
           t->tag, t->clipped);
  if (t->gaps > 0)
    t->log("[%s] talk-out: the source fed the FIFO slower than real time %ld time(s); "
           "the station heard silence in between\n", t->tag, t->gaps);
  fflush(stdout);
  t->active = 0;
  g_talk_active = 0;
  g_talk_clips++;
}

/* Fill buf (bytes, a whole number of frames) from the FIFO, zero-filling what is missing, and keep
 * the clip diagnostics. Returns the bytes of real audio. */
static size_t talkin_fill(TalkIn *t, uint8_t *buf, size_t bytes, int rate, int nch) {
  memset(buf, 0, bytes);
  if (t->fd < 0) return 0;
  if (t->hold_until && talk_now_ms() < t->hold_until) return 0; /* warm-up: silence, FIFO untouched */
  size_t got = 0;
  if (t->has_carry) { buf[got++] = t->carry; t->has_carry = 0; }
  ssize_t n = read(t->fd, buf + got, bytes - got);
  if (n > 0) got += (size_t)n;
  if (got & 1) { t->carry = buf[--got]; t->has_carry = 1; buf[got] = 0; }
  const long long now = talk_now_ms();

  if (got == 0) {
    if (!t->active) return 0;
    if (now - t->last_audio >= TALK_GAP_MS) {
      t->gap_start = 0; /* the trailing silence is the end, not a dropout */
      talkin_end_clip(t, rate, nch, "source finished");
      return 0;
    }
    if (!t->gap_start) t->gap_start = now; /* a dropout only if audio resumes (counted below) */
    return 0;
  }

  if (!t->active) {
    memset(&t->bytes, 0, sizeof *t - offsetof(TalkIn, bytes)); /* reset clip + window stats */
    t->active = 1;
    t->clip_start = t->last_report = now;
    g_talk_active = 1;
    t->log("[%s] talk-out: clip started, %lld ms after this call's audio began\n", t->tag,
           now - t->opened_at);
    fflush(stdout);
  } else if (t->gap_start) {
    const long long g = now - t->gap_start;
    if (g > t->longest_gap) t->longest_gap = g;
    t->gap_start = 0;
    t->gaps++;
    t->win_gaps++;
  }
  t->last_audio = now;
  g_talk_last_ms = now;
  t->bytes += (long long)got;
  t->blocks++;
  if (got < bytes) { t->short_blocks++; t->win_short++; }
  const int16_t *s = (const int16_t *)buf;
  for (size_t i = 0; i < got / 2; i++) {
    int v = s[i] < 0 ? -(int)s[i] : s[i];
    if (v >= 32767) t->clipped++;
    if (v > t->peak) t->peak = v;
    if (v > t->win_peak) t->win_peak = v;
    t->win_sumabs += v;
  }
  t->win_samp += (long)(got / 2);

  if (now - t->last_report >= TALK_REPORT_MS) {
    t->log("[%s] talk-out: +%.1fs playing: %ld ms this second, peak %d%%, avg %d%%, "
           "%ld short blocks, %ld dropouts\n",
           t->tag, (now - t->clip_start) / 1000.0, (long)(t->win_samp * 1000 / (rate * nch)),
           talk_pct(t->win_peak),
           t->win_samp ? talk_pct((int)(t->win_sumabs / t->win_samp)) : 0, t->win_short,
           t->win_gaps);
    fflush(stdout);
    t->last_report = now;
    t->win_peak = 0;
    t->win_sumabs = 0;
    t->win_samp = t->win_short = t->win_gaps = 0;
  }
  return got;
}

/* The caller skipped `ms` of frames on a ticker stall (it does not burst to catch up). */
static void talkin_note_skip(TalkIn *t, long ms) {
  if (!t->active) return;
  t->skipped_ms += ms;
  t->log("[%s] talk-out: ticker stalled, skipped %ld ms of the clip\n", t->tag, ms);
  fflush(stdout);
}

/* The call's audio graph stopped: close the FIFO (a writer still going gets EPIPE). */
static void talkin_close(TalkIn *t, int rate, int nch) {
  talkin_end_clip(t, rate, nch, "cut short: the call's audio stopped");
  if (t->fd >= 0) {
    close(t->fd);
    t->fd = -1;
    t->log("[%s] talk-out: stopped listening on %s\n", t->tag, t->path);
    fflush(stdout);
  }
}

/* ---- Live microphone (two-way audio) ----
 * The viewer's microphone, for talking to the visitor the way the app does after its "open audio"
 * button. go2rtc hands the browser's audio to ../talk.sh as raw G.711 A-law (8 kHz mono, one byte per
 * sample: a codec every browser offers, and the one the call itself uses), and talk.sh copies it
 * into the FIFO named here.
 *
 * Unlike a clip this is LIVE: whatever queues up is heard late for the rest of the call. A clip's
 * writer is paced by the full pipe; a microphone is not, and audio piles up whenever the reader is
 * not reading (the call's audio not open yet, a ticker stall, a network burst). So the reader keeps a
 * small cushion against network jitter and DROPS the oldest audio beyond it. The cushion starts small
 * and grows a step each time the queue runs dry, up to a limit: a steady LAN connection keeps the
 * delay minimal, a jittery one trades a little delay for fewer gaps. A clip from the talk FIFO wins
 * while it plays: the microphone is dropped meanwhile, not delayed.
 *
 * Opened and closed with the call's audio graph, like the talk FIFO: talk.sh blocks in its open()
 * until the graph is up, and gets EPIPE once the call is over, so go2rtc starts it again for the next
 * call. g_mic_active lets the helper's main loop see that the call is in use. */
#define MIC_PREBUF_MS 60      /* the cushion a session starts with: after running dry, this much */
                              /* queues up before playing again */
#define MIC_PREBUF_STEP_MS 20 /* each time the queue runs dry mid-session the cushion grows by this */
#define MIC_PREBUF_MAX_MS 160 /* ...up to this */
#define MIC_SLACK_MS 180      /* queued beyond cushion + this is latency: drop down to the cushion */
#define MIC_IDLE_MS 2000      /* no microphone audio this long = the session is over */
#define MIC_REPORT_MS 10000 /* level line cadence while a session is on */
#define MIC_RATE 8000       /* G.711: samples (= A-law bytes) per second */

static volatile int g_mic_active = 0; /* microphone audio is arriving on this call */
/* The microphone switch is off ('Q' on the helper's stdin, cleared by 'M'): what arrives is thrown
 * away instead of played, like the app's mute button after its open-audio one. The viewer's stream
 * and the call's audio stay as they are, so switching back on is instant. Set by the main loop. */
static volatile int g_mic_muted = 0;

/* G.711 A-law -> 16-bit linear (ITU-T G.711; the classic table-free expansion). */
static int16_t mic_alaw_to_s16(uint8_t a) {
  a ^= 0x55;
  int t = (a & 0x0F) << 4;
  const int seg = (a & 0x70) >> 4;
  if (seg == 0) t += 8;
  else t = (t + 0x108) << (seg - 1);
  return (int16_t)((a & 0x80) ? t : -t);
}


typedef struct {
  int fd;
  const char *tag;
  talk_log_fn log;
  char path[256];
  long long opened_at; /* graph start (FIFO opened) */
  int active;          /* a session is on (audio arrived within MIC_IDLE_MS) */
  int playing;         /* the cushion is filled: reading. 0 = waiting for it to queue up */
  int prebuf_ms;       /* the cushion now (MIC_PREBUF_MS .. MIC_PREBUF_MAX_MS) */
  long long start, last_audio, last_report;
  long long samples;   /* played this session */
  long long dropped;   /* dropped as backlog */
  long long muted;     /* dropped while a clip played, or while switched off */
  long underruns;      /* times the queue ran dry mid-session */
  int peak;            /* |sample| max this session */
  /* Format check. Nothing in the bytes says which G.711 law they are; the reader trusts that go2rtc
   * got the A-law it asked the browser for. Read with the wrong law, sound stays intelligible but
   * harsh, which is easy to mistake for "the intercom sounds like that". The laws can be told apart
   * by the level that occurs most: in any microphone session with a quiet moment it is the lowest
   * one, and the lowest mu-law codes are, read as A-law, a narrow band around 2.6% of full scale
   * (magnitude codes 0x28-0x2F) where no real signal has its peak. A histogram of the A-law magnitude
   * codes is kept per session, and one whose most common code sits in that band says so in the log. */
  long level_hist[128];
  int law_warned;
  int win_peak;        /* per-report window */
  double win_sumabs;
  long win_samp;
} MicIn;

static void micin_init(MicIn *m, const char *tag, talk_log_fn log) {
  memset(m, 0, sizeof *m);
  m->fd = -1;
  m->tag = tag;
  m->log = log;
  m->prebuf_ms = MIC_PREBUF_MS;
}

/* Read and throw away up to n bytes; returns how many went. */
static size_t micin_discard(int fd, size_t n) {
  uint8_t junk[1024];
  size_t done = 0;
  while (done < n) {
    const size_t ask = n - done < sizeof junk ? n - done : sizeof junk;
    const ssize_t r = read(fd, junk, ask);
    if (r <= 0) break;
    done += (size_t)r;
  }
  return done;
}

/* Open the FIFO named by env var `env` (NULL/unset/empty = no two-way audio). */
static void micin_open(MicIn *m, const char *env, int rate, int nch) {
  const char *p = env ? getenv(env) : NULL;
  m->opened_at = talk_now_ms();
  if (!p || !*p) return;
  snprintf(m->path, sizeof m->path, "%s", p);
  if (rate != MIC_RATE || nch != 1) {
    m->log("[%s] microphone: this call's audio is %d Hz, %d ch, not G.711's 8 kHz mono -- "
           "two-way audio is off on it\n", m->tag, rate, nch);
    fflush(stdout);
    return;
  }
  m->fd = open(m->path, O_RDWR | O_NONBLOCK);
  if (m->fd < 0) {
    m->log("[%s] microphone: cannot open %s (%s) -- two-way audio is off on this call\n", m->tag,
           m->path, strerror(errno));
    fflush(stdout);
    return;
  }
  micin_discard(m->fd, 1 << 20); /* nothing written before this call's audio existed may play on it */
  m->log("[%s] microphone: listening on %s (G.711 A-law, 8 kHz mono)\n", m->tag, m->path);
  fflush(stdout);
}

/* The format check (see MicIn.level_hist): the session's most common A-law magnitude code. */
static int micin_common_level(const MicIn *m) {
  int best = 0;
  for (int c = 1; c < 128; c++)
    if (m->level_hist[c] > m->level_hist[best]) best = c;
  return best;
}

/* ...and what it says: "A-law" (the quietest levels lead, as they should), "mu-law" (the band the
 * quietest mu-law codes land in leads), or "" (neither: a session with no quiet moment in it). */
static const char *micin_law_seen(const MicIn *m) {
  const int c = micin_common_level(m);
  return c < 0x08 ? "A-law" : (c >= 0x28 && c <= 0x2F) ? "mu-law" : "";
}

/* Warn once per session when the audio is plainly mu-law. */
static void micin_check_law(MicIn *m) {
  if (m->law_warned || m->samples < MIC_RATE || strcmp(micin_law_seen(m), "mu-law") != 0) return;
  m->law_warned = 1;
  m->log("[%s] microphone: FORMAT MISMATCH -- the most common level in this audio is A-law code "
         "0x%02X, which is where SILENCE lands when mu-law is read as A-law: the browser is sending "
         "the other G.711 law than go2rtc was asked for, and the panel plays it distorted. Please "
         "report this line.\n", m->tag, micin_common_level(m));
  fflush(stdout);
}

static void micin_end(MicIn *m, const char *why) {
  if (!m->active) return;
  micin_check_law(m);
  m->log("[%s] microphone: session over (%s): %lld ms of audio in %lld ms; peak %d%% of full scale; "
         "%ld underruns (jitter cushion ended at %d ms), %lld ms dropped as backlog, %lld ms muted "
         "(switched off, or an announcement playing)\n",
         m->tag, why, m->samples * 1000 / MIC_RATE, m->last_audio - m->start + 20, talk_pct(m->peak),
         m->underruns, m->prebuf_ms, m->dropped * 1000 / MIC_RATE, m->muted * 1000 / MIC_RATE);
  if (m->samples > 0) {
    const char *law = micin_law_seen(m);
    m->log("[%s] microphone: format check: most common level code 0x%02X -> %s\n", m->tag,
           micin_common_level(m),
           m->law_warned ? "mu-law, MISMATCH (see above)"
           : !strcmp(law, "A-law") ? "A-law, as asked for"
           : !strcmp(law, "mu-law") ? "looks like mu-law, too little audio to be sure"
                                    : "cannot tell (no quiet moment in this session)");
  }
  if (m->samples > MIC_RATE && m->peak < 656) /* over a second of it, peak < 2% */
    m->log("[%s] microphone: only silence arrived (peak under 2%%) -- is the browser's microphone "
           "muted, or the wrong input selected?\n", m->tag);
  fflush(stdout);
  m->active = 0;
  m->playing = 0;
  g_mic_active = 0;
}

/* Overlay this block (s16le, already zero-filled or holding a clip) with microphone audio, if a
 * session is on. `clip_playing`: an announcement has the call; the microphone is dropped meanwhile,
 * as it is while switched off (g_mic_muted). */
static void micin_fill(MicIn *m, uint8_t *buf, size_t bytes, int clip_playing) {
  if (m->fd < 0) return;
  if (g_mic_muted) clip_playing = 1; /* same handling: drop it, leave the block alone */
  const long long now = talk_now_ms();
  const size_t want = bytes / 2; /* samples in this block = A-law bytes to read */
  int q = 0;
  if (ioctl(m->fd, FIONREAD, &q) < 0 || q < 0) q = 0;
  size_t queued = (size_t)q;
  size_t taken = 0; /* bytes that left the FIFO in this block: the sign that audio is arriving */

  const size_t cushion = (size_t)m->prebuf_ms * MIC_RATE / 1000;
  size_t drop = 0;
  if (clip_playing) drop = queued;
  else if (queued > cushion + (size_t)MIC_SLACK_MS * MIC_RATE / 1000) drop = queued - cushion;
  if (drop) {
    const size_t d = micin_discard(m->fd, drop);
    queued -= d;
    taken += d;
    if (clip_playing) m->muted += (long long)d;
    else m->dropped += (long long)d;
  }

  uint8_t a[1024];
  size_t got = 0;
  if (clip_playing) m->playing = 0; /* start from a fresh cushion when the clip is over */
  else if (want > 0 && want <= sizeof a) {
    if (!m->playing && queued >= cushion && queued >= want) m->playing = 1;
    if (m->playing) {
      if (queued >= want) {
        const ssize_t n = read(m->fd, a, want);
        if (n > 0) got = (size_t)n;
      } else {
        m->playing = 0; /* ran dry: silence until the cushion is back, a bigger one from now on */
        if (m->active) {
          m->underruns++;
          if (m->prebuf_ms < MIC_PREBUF_MAX_MS) m->prebuf_ms += MIC_PREBUF_STEP_MS;
        }
      }
    }
  }
  taken += got;

  if (taken > 0) {
    if (!m->active) {
      m->active = 1;
      m->start = m->last_report = now;
      m->samples = m->dropped = m->muted = 0;
      m->underruns = 0;
      m->prebuf_ms = MIC_PREBUF_MS;
      memset(m->level_hist, 0, sizeof m->level_hist);
      m->law_warned = 0;
      m->peak = m->win_peak = 0;
      m->win_sumabs = 0;
      m->win_samp = 0;
      if (clip_playing) m->muted = (long long)taken;
      else m->dropped = (long long)(taken - got);
      g_mic_active = 1;
      m->log("[%s] microphone: audio arriving, %lld ms after this call's audio began\n", m->tag,
             now - m->opened_at);
      fflush(stdout);
    }
    m->last_audio = now;
  } else if (m->active && now - m->last_audio >= MIC_IDLE_MS) {
    micin_end(m, "no more audio from the browser");
    return;
  }
  if (!got) return;

  int16_t *out = (int16_t *)buf;
  for (size_t i = 0; i < got; i++) {
    const int16_t s = mic_alaw_to_s16(a[i]);
    out[i] = s;
    m->level_hist[(a[i] ^ 0x55) & 0x7F]++;
    const int v = s < 0 ? -(int)s : s;
    if (v > m->peak) m->peak = v;
    if (v > m->win_peak) m->win_peak = v;
    m->win_sumabs += v;
  }
  m->samples += (long long)got;
  m->win_samp += (long)got;
  if (now - m->last_report >= MIC_REPORT_MS) {
    micin_check_law(m);
    m->log("[%s] microphone: +%llds talking: peak %d%%, avg %d%%; so far %ld underruns, %lld ms "
           "dropped as backlog\n",
           m->tag, (now - m->start) / 1000, talk_pct(m->win_peak),
           m->win_samp ? talk_pct((int)(m->win_sumabs / m->win_samp)) : 0, m->underruns,
           m->dropped * 1000 / MIC_RATE);
    fflush(stdout);
    m->last_report = now;
    m->win_peak = 0;
    m->win_sumabs = 0;
    m->win_samp = 0;
  }
}

/* The call's audio graph stopped: close the FIFO (talk.sh, still writing, gets EPIPE). */
static void micin_close(MicIn *m) {
  micin_end(m, "the call's audio stopped");
  if (m->fd >= 0) {
    close(m->fd);
    m->fd = -1;
    m->log("[%s] microphone: stopped listening on %s\n", m->tag, m->path);
    fflush(stdout);
  }
}

#endif /* TALKOUT_H */
