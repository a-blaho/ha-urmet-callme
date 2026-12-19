/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * recvcore_test.c - unit test of recvcore.h: what the camera receiver does with the call a panel
 * makes to it, with a stand-in for everything it does it to (the call, the ring, the picture) and
 * a clock that the test moves. Plain C, no liblinphone:
 *
 *   cc -O2 -Wall -Wno-unused-function -Ivideo-recv video-recv/test/recvcore_test.c -o /tmp/recvcore_test
 *   /tmp/recvcore_test
 *
 * A test says what happens (a command, a panel's call, a ring, the call's media, time passing) and
 * then what the core did about it, as the list of what it did to the call and told the control
 * plane:
 *   answer ring | show | end | reinvite | publish <address or -> | source <n> | fresh
 *   and the lines CALL ..., RING ..., TALK ...
 * The log lines ("[recv] ...") and the housekeeping (keyframe requests and the like) are left out
 * of that list; the tests that are about those look at them by name.
 */
#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include "recvcore.h"

static int g_fail = 0, g_checks = 0;
static const char *g_test = "";

typedef struct Rig {
  Recv S;
  RecvInputs in;
  long long now;
  char did[4096]; /* what the core did since the last look, "a|b|c" */
  /* what the stand-in answers */
  int ring_answer_rc, ring_video, show_ok, audio_is_open, reinvite_ok;
  /* the housekeeping, counted */
  int keyframes, expects, forgets, muted, reinvites;
  char log[8192]; /* the log lines since the test last hushed it */
} Rig;

static void did(Rig *R, const char *what) {
  size_t n = strlen(R->did);
  snprintf(R->did + n, sizeof R->did - n, "%s%s", n ? "|" : "", what);
}

static void op_look(void *ctx, RecvInputs *in) { *in = ((Rig *)ctx)->in; }
static int op_ring_answer(void *ctx) {
  Rig *R = ctx;
  did(R, "answer ring");
  return R->ring_answer_rc;
}
static int op_ring_video(void *ctx) { return ((Rig *)ctx)->ring_video; }
static int op_ring_show(void *ctx) {
  Rig *R = ctx;
  did(R, "show");
  return R->show_ok;
}
static void op_end(void *ctx) { did(ctx, "end"); }
static int op_audio_is_open(void *ctx) { return ((Rig *)ctx)->audio_is_open; }
static int op_open_audio(void *ctx) {
  Rig *R = ctx;
  R->reinvites++;
  if (R->reinvite_ok) did(R, "reinvite");
  return R->reinvite_ok;
}
static void op_keyframe(void *ctx) { ((Rig *)ctx)->keyframes++; }
static void op_publish(void *ctx, const char *url) {
  char b[RECV_URL_MAX + 16];
  snprintf(b, sizeof b, "publish %s", *url ? url : "-");
  did(ctx, b);
}
static void op_source(void *ctx, int n) {
  char b[32];
  snprintf(b, sizeof b, "source %d", n);
  did(ctx, b);
}
static void op_fresh(void *ctx) { did(ctx, "fresh"); }
static void op_expect(void *ctx) {
  Rig *R = ctx;
  R->expects++;
  R->in.keyframe_seen = 0; /* as the helper: no keyframe counts as seen */
}
static void op_forget(void *ctx) {
  Rig *R = ctx;
  R->forgets++;
  R->in.drained_ms_ago = -1; /* ...and no viewer as there */
}
static void op_mute(void *ctx, int muted) { ((Rig *)ctx)->muted = muted; }
static void op_say(void *ctx, const char *fmt, ...) {
  Rig *R = ctx;
  char b[1024];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(b, sizeof b, fmt, ap);
  va_end(ap);
  for (char *line = strtok(b, "\n"); line; line = strtok(NULL, "\n")) {
    if (strncmp(line, "[recv]", 6) == 0) {
      size_t n = strlen(R->log);
      if (n + strlen(line) + 2 > sizeof R->log) { /* full: its older half goes */
        memmove(R->log, R->log + n / 2, n - n / 2 + 1);
        n = strlen(R->log);
      }
      snprintf(R->log + n, sizeof R->log - n, "%s\n", line);
    } else did(R, line);
  }
}
static const RecvOps OPS = {
    .look = op_look, .ring_answer = op_ring_answer, .ring_video = op_ring_video, .ring_show = op_ring_show,
    .end = op_end, .audio_is_open = op_audio_is_open, .open_audio = op_open_audio,
    .keyframe = op_keyframe, .publish = op_publish, .source = op_source, .fresh_viewer = op_fresh,
    .expect_picture = op_expect, .forget_viewer = op_forget, .mic_mute = op_mute, .say = op_say,
};

/* The add-on's defaults: a call answered listen-only, as the app answers it. */
static const RecvConfig CFG = {
    .setup_ms = 20000, .idle_ms = 10000, .keyframe_ms = 12000, .nudge_ms = 1000, .talk_call_ms = 20000, .talk_start_ms = 25000,
    .audio_retry_ms = 300, .audio_retry_log_ms = 10000, .audio_at_answer = 0,
};
#define CAM "rtsp://127.0.0.1:8554/cam"
#define CAM2 "rtsp://127.0.0.1:8554/cam2"
#define PANEL "01010101__00"

static void rig(Rig *R, const RecvConfig *cfg) {
  memset(R, 0, sizeof *R);
  R->now = 1000000;
  R->ring_answer_rc = 1;
  R->ring_video = 1;
  R->show_ok = 1;
  R->reinvite_ok = 1;
  R->in.drained_ms_ago = -1;
  recv_init(&R->S, cfg, &OPS, R);
}

/* A command line, as the control plane writes it. */
static void cmd(Rig *R, const char *line) { recv_command(&R->S, line, R->now); }
static void tick(Rig *R) { recv_tick(&R->S, R->now); }
/* Time passes, in the helper's rounds of 50 ms. */
static void run(Rig *R, long long ms) {
  for (long long t = 0; t < ms; t += 50) {
    R->now += 50;
    tick(R);
  }
}
/* ...with a viewer taking the picture all the while, or with the last one gone. */
static void watch(Rig *R, long long ms) {
  for (long long t = 0; t < ms; t += 50) {
    R->in.drained_ms_ago = 0;
    run(R, 50);
  }
}
static void unwatched(Rig *R, long long ms) {
  for (long long t = 0; t < ms; t += 50) {
    if (R->in.drained_ms_ago >= 0) R->in.drained_ms_ago += 50;
    run(R, 50);
  }
}
static RcAnswer call(Rig *R) { return recv_call(&R->S, PANEL); }
static void media(Rig *R) { recv_media_up(&R->S, R->now); }
static void ended(Rig *R) { recv_call_ended(&R->S); }
static int ring(Rig *R) { return recv_ring(&R->S, PANEL); }
static void ring_over(Rig *R) { recv_ring_ended(&R->S); }
static void hush(Rig *R) { R->log[0] = '\0'; }
static void forget(Rig *R) { /* what was done so far is not what the test is about */
  R->did[0] = '\0';
  hush(R);
}
static int logged(const Rig *R, const char *what) { return strstr(R->log, what) != NULL; }

/* What the core did since the last look is exactly `want` ("" = nothing). */
static void took_at(Rig *R, const char *want, const char *what, int line) {
  g_checks++;
  if (strcmp(R->did, want) != 0) {
    printf("  FAIL  %s: %s  (line %d)\n        did:    %s\n        wanted: %s\n", g_test, what, line,
           *R->did ? R->did : "(nothing)", *want ? want : "(nothing)");
    g_fail++;
  }
  R->did[0] = '\0';
}
#define TOOK(R, want, what) took_at(R, want, what, __LINE__)
#define CHECK(cond, what)                                                                          \
  do {                                                                                             \
    g_checks++;                                                                                    \
    if (!(cond)) { printf("  FAIL  %s: %s  (line %d)\n", g_test, what, __LINE__); g_fail++; }      \
  } while (0)
#define TEST(name) static void name(void)
#define RUN(fn, title)                                                                             \
  do {                                                                                             \
    int before = g_fail;                                                                           \
    g_test = title;                                                                                \
    fn();                                                                                          \
    printf("%s %s\n", g_fail == before ? "ok   " : "FAIL ", title);                                \
  } while (0)

/* A camera call that is up, for a viewer who was named. */
static void call_up(Rig *R) {
  cmd(R, "V " CAM);
  CHECK(call(R) == RC_ANSWER, "(the call is answered)");
  media(R);
  TOOK(R, "source 1|CALL answered|publish " CAM "|CALL live", "a camera call, answered and up");
}
/* ...with its picture started and a viewer taking it. */
static void call_watched(Rig *R) {
  call_up(R);
  R->in.keyframe_seen = 1;
  watch(R, 100);
  TOOK(R, "", "(its picture has started)");
}

/* ---- the camera call --------------------------------------------------------------------------- */

TEST(no_media) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, "V " CAM);
  CHECK(call(&R) == RC_ANSWER, "(the panel's call is answered)");
  TOOK(&R, "source 1|CALL answered", "(and reported)");
  run(&R, CFG.setup_ms);
  TOOK(&R, "", "its media may take its time");
  run(&R, 100);
  TOOK(&R, "CALL hangup its media did not start|end|publish -|CALL over",
       "a call whose media does not start is ended, and says why first");
  CHECK(R.S.phase == RC_CALL_NONE, "the slot is free");

  /* the next call has a wait of its own, and one whose media comes in time is kept */
  CHECK(call(&R) == RC_ANSWER, "(the next call)");
  run(&R, CFG.setup_ms - 1000);
  media(&R);
  run(&R, 2000);
  TOOK(&R, "source 2|CALL answered|publish " CAM "|CALL live", "a call whose media starts in time is kept");

  /* an announcement that waits on such a call is told */
  rig(&R, &CFG);
  cmd(&R, "T");
  CHECK(call(&R) == RC_ANSWER, "(a call for an announcement)");
  forget(&R);
  run(&R, CFG.setup_ms + 100);
  TOOK(&R, "CALL hangup its media did not start|end|publish -|TALK done 1|CALL over",
       "the announcement waiting on it is over with it");
}

TEST(camera_call) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, "V " CAM);
  TOOK(&R, "", "naming the viewer does nothing by itself");
  CHECK(call(&R) == RC_ANSWER, "the panel's call is answered, listen-only like the app's");
  TOOK(&R, "source 1|CALL answered", "the call is reported from the moment it is taken");
  CHECK(R.S.phase == RC_CALL_SETUP, "answered, its media still to come");
  CHECK(R.expects == 1, "its picture is expected before it is answered: its media is built inside the answer");
  run(&R, 200);
  TOOK(&R, "", "nothing more until its media runs");
  CHECK(R.keyframes == 0, "no keyframe is asked of a call without media");
  media(&R);
  TOOK(&R, "publish " CAM "|CALL live", "at its media the camera goes to the viewer who was named, and the call is live");
  CHECK(R.S.phase == RC_CALL_UP, "the call is up");
  CHECK(R.expects == 1, "the picture is not expected anew at the media: a keyframe that came with it counts");

  /* a keyframe is asked for until the picture starts */
  run(&R, 50);
  CHECK(R.keyframes == 1, "a keyframe is asked for at once");
  run(&R, 900);
  CHECK(R.keyframes == 1, "...and not again within a second");
  run(&R, 100);
  CHECK(R.keyframes == 2, "...then again");
  R.in.keyframe_seen = 1;
  run(&R, 2000);
  CHECK(R.keyframes == 2, "none is asked for once the picture has started");
  CHECK(logged(&R, "keyframe received -> video started"), "the log says the picture started");
  TOOK(&R, "", "the picture's start is no news for the control plane");

  /* the media running again is not a second start */
  media(&R);
  TOOK(&R, "", "media that runs again (a call that was updated) changes nothing");
  CHECK(R.S.keyframe_until_ms == 0, "...and expects no picture anew");

  /* the panel ends the call */
  ended(&R);
  TOOK(&R, "publish -|CALL over", "the panel ends the call: the viewer's stream ends with it, and the control plane is told");
  CHECK(R.S.phase == RC_CALL_NONE, "no call is left");
  ended(&R);
  TOOK(&R, "", "its end is said once");

  /* a viewer nobody named: the call is answered all the same, and nothing is relayed */
  rig(&R, &CFG);
  CHECK(call(&R) == RC_ANSWER, "a call is answered with no viewer named");
  media(&R);
  TOOK(&R, "source 1|CALL answered|publish -|CALL live", "and goes nowhere");
}

TEST(one_call_at_a_time) {
  Rig R;
  rig(&R, &CFG);
  call_up(&R);
  CHECK(call(&R) == RC_DECLINE, "a second call is declined: answering it would put the first on hold");
  TOOK(&R, "", "and nothing of the call that is up changes");
  CHECK(logged(&R, "DECLINING"), "loudly");
  CHECK(R.S.phase == RC_CALL_UP && R.S.call_source == 1, "the call is as it was");

  /* also while the first is still being set up */
  rig(&R, &CFG);
  CHECK(call(&R) == RC_ANSWER, "(a call)");
  CHECK(call(&R) == RC_DECLINE, "a second call is declined while the first is set up, too");
  TOOK(&R, "source 1|CALL answered", "one call was answered");

  /* each call has a number of its own */
  ended(&R);
  CHECK(call(&R) == RC_ANSWER, "the next call after its end is answered");
  TOOK(&R, "publish -|CALL over|source 2|CALL answered", "under a number of its own");
}

TEST(answered_open) {
  RecvConfig c = CFG;
  c.audio_at_answer = 1;
  Rig R;
  rig(&R, &c);
  R.S.mic_muted = R.muted = 0; /* as a call before left it */
  cmd(&R, "V " CAM);
  CHECK(call(&R) == RC_ANSWER_OPEN, "with the option, the call is answered with its audio open");
  CHECK(R.muted == 1, "and the microphone is held back until it is switched on");

  /* ...as on every call, whatever the one before left behind */
  rig(&R, &CFG);
  R.S.mic_muted = R.muted = 0;
  CHECK(call(&R) == RC_ANSWER, "(a call answered listen-only)");
  CHECK(R.muted == 1, "every call starts with the microphone held back");
}

TEST(viewer_changes) {
  Rig R;
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "V " CAM2);
  watch(&R, 500);
  TOOK(&R, "", "a V during a call moves nothing");
  const int asked = R.keyframes;
  cmd(&R, "K");
  TOOK(&R, "source 1|publish " CAM2 "|fresh", "K sends the camera to the viewer who came, from the next keyframe");
  CHECK(R.keyframes == asked, "(the keyframe for them is asked for in the round, not in the command)");
  run(&R, 50);
  CHECK(R.keyframes == asked + 1, "and asks the panel for a keyframe");
  CHECK(logged(&R, "keyframe requested for the viewer who came back"), "the log says who it is for");
  run(&R, 2000);
  CHECK(R.keyframes == asked + 1, "once");

  /* with no call up a K is nothing */
  rig(&R, &CFG);
  cmd(&R, "V " CAM);
  cmd(&R, "K");
  run(&R, 100);
  TOOK(&R, "", "K with no call up does nothing");
  CHECK(R.keyframes == 0, "and asks for nothing");
  CHECK(call(&R) == RC_ANSWER, "(a call)");
  media(&R);
  R.in.keyframe_seen = 1;
  run(&R, 100);
  CHECK(R.keyframes == 0, "a K from before the call asks nothing of that call");

  /* a call that is still being set up: the camera goes there at its media anyway */
  rig(&R, &CFG);
  cmd(&R, "V " CAM);
  CHECK(call(&R) == RC_ANSWER, "(a call)");
  forget(&R);
  cmd(&R, "V " CAM2);
  cmd(&R, "K");
  TOOK(&R, "source 1|publish " CAM2 "|fresh", "K on a call that is being set up names where its picture will go");
  media(&R);
  TOOK(&R, "publish " CAM2 "|CALL live", "and it goes there");

  /* an address that cannot be one of go2rtc's is nobody */
  rig(&R, &CFG);
  char longv[RECV_URL_MAX + 8];
  memset(longv, 'x', sizeof longv);
  longv[0] = 'V';
  longv[1] = ' ';
  longv[sizeof longv - 1] = '\0';
  cmd(&R, "V " CAM);
  cmd(&R, longv);
  CHECK(R.S.viewer[0] == '\0', "an address too long to be go2rtc's names nobody");
  CHECK(logged(&R, "is not one of go2rtc's"), "and says so");
  cmd(&R, "V");
  CHECK(R.S.viewer[0] == '\0' && logged(&R, "nobody (nothing is relayed)"), "V alone: nobody watches");
  char max[RECV_URL_MAX + 2] = "V ";
  memset(max + 2, 'y', RECV_URL_MAX - 1);
  max[RECV_URL_MAX + 1] = '\0';
  cmd(&R, max);
  CHECK(strlen(R.S.viewer) == RECV_URL_MAX - 1, "the longest address that fits is taken whole");
  char over[RECV_URL_MAX + 3] = "V ";
  memset(over + 2, 'z', RECV_URL_MAX);
  over[RECV_URL_MAX + 2] = '\0';
  hush(&R);
  cmd(&R, over);
  CHECK(R.S.viewer[0] == '\0' && logged(&R, "is not one of go2rtc's"), "one byte more does not fit, and names nobody");
}

TEST(hang_up) {
  Rig R;
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "H");
  TOOK(&R, "end|publish -|CALL over", "H ends the call: the BYE, then CALL over, and no CALL hangup (it was asked for)");
  CHECK(R.S.phase == RC_CALL_NONE, "no call is left");
  cmd(&R, "H");
  TOOK(&R, "", "H with no call up: nothing happens, and nothing is reported");
  CHECK(logged(&R, "hang-up asked with no call up"), "the log says so");

  /* a call that is being set up is ended too */
  rig(&R, &CFG);
  CHECK(call(&R) == RC_ANSWER, "(a call)");
  forget(&R);
  cmd(&R, "H");
  TOOK(&R, "end|publish -|CALL over", "H ends a call that is still being set up");
  media(&R);
  run(&R, 200);
  TOOK(&R, "", "what is still reported of it is of no call");
  CHECK(R.keyframes == 0, "(no keyframe is asked of it)");
}

TEST(nobody_watches) {
  Rig R;
  rig(&R, &CFG);
  call_watched(&R);
  watch(&R, 30000);
  TOOK(&R, "", "a call that is watched stays up");
  unwatched(&R, CFG.idle_ms - 100);
  TOOK(&R, "", "a viewer who is gone may be reconnecting");
  unwatched(&R, 100);
  TOOK(&R, "CALL hangup nobody watched it for 10 s|end|publish -|CALL over",
       "after the idle time the call is ended, and the control plane is told why first");
  CHECK(R.S.phase == RC_CALL_NONE, "no call is left");

  /* a call nobody ever watched: the idle time starts when its picture does */
  rig(&R, &CFG);
  CHECK(call(&R) == RC_ANSWER, "(a call, nobody named)");
  media(&R);
  forget(&R);
  run(&R, 3000);
  R.in.keyframe_seen = 1;
  run(&R, CFG.idle_ms);
  TOOK(&R, "", "the idle time counts from the first keyframe");
  run(&R, 100);
  TOOK(&R, "CALL hangup nobody watched it for 10 s|end|publish -|CALL over", "and ends the call nobody came to");

  /* a packet that reaches a viewer before the picture starts counts too (the call's sound) */
  rig(&R, &CFG);
  call_up(&R);
  watch(&R, 2000);
  R.in.keyframe_seen = 1;
  unwatched(&R, CFG.idle_ms - 100);
  TOOK(&R, "", "the idle time runs from the last packet a viewer took");
  unwatched(&R, 100);
  TOOK(&R, "CALL hangup nobody watched it for 10 s|end|publish -|CALL over", "also when that was before the picture");

  /* K: someone is there again */
  rig(&R, &CFG);
  call_watched(&R);
  unwatched(&R, CFG.idle_ms - 200);
  cmd(&R, "K");
  forget(&R);
  unwatched(&R, CFG.idle_ms - 100);
  TOOK(&R, "", "a viewer who comes in the idle time's last moment gets the whole of it anew");
  unwatched(&R, 150);
  TOOK(&R, "CALL hangup nobody watched it for 10 s|end|publish -|CALL over", "and no more");

  /* the idle time of the call before is not this call's */
  rig(&R, &CFG);
  call_watched(&R);
  unwatched(&R, CFG.idle_ms - 100);
  ended(&R);
  CHECK(call(&R) == RC_ANSWER, "(the next call)");
  media(&R);
  forget(&R);
  unwatched(&R, 3000);
  TOOK(&R, "", "a new call starts with nobody gone");
  CHECK(R.S.watch_ms == 0, "its idle time is not running before its picture or a viewer");

  /* a call that is being set up is not judged by what was watched before it */
  rig(&R, &CFG);
  CHECK(ring(&R), "(a ring)");
  cmd(&R, "V " CAM);
  cmd(&R, "E");
  watch(&R, 500);
  unwatched(&R, CFG.idle_ms + 1000);
  TOOK(&R, "RING held " PANEL "|source 1|publish " CAM "|show|RING shown", "a ring on view is not hung up on: it is no call");
  cmd(&R, "M"); /* (the viewer talks: the ring is answered, and nothing but a viewer keeps the call) */
  unwatched(&R, 500);
  TOOK(&R, "source 1|answer ring|RING answered", "answered, with its media still to come, it is not ended for the viewer who left the ring");
}

TEST(no_picture) {
  Rig R;
  rig(&R, &CFG);
  call_up(&R);
  run(&R, CFG.keyframe_ms - 100);
  TOOK(&R, "", "the picture may take its time");
  CHECK(R.keyframes == 12, "a keyframe is asked for once a second meanwhile");
  run(&R, 100);
  TOOK(&R, "CALL hangup no picture came|end|publish -|CALL over", "a call without a picture is given up, and says why first");
  const int asked = R.keyframes;
  run(&R, 3000);
  CHECK(R.keyframes == asked, "nothing is asked of a call that is over");

  /* the call's sound reaching the viewer does not make it a picture */
  rig(&R, &CFG);
  call_up(&R);
  watch(&R, CFG.keyframe_ms);
  TOOK(&R, "CALL hangup no picture came|end|publish -|CALL over", "sound alone does not keep a camera call");

  /* an announcement needs no picture */
  rig(&R, &CFG);
  cmd(&R, "T");
  CHECK(call(&R) == RC_ANSWER, "(a call for an announcement)");
  media(&R);
  forget(&R);
  R.in.want_keyframe = 1; /* packets of a picture nobody has seen yet were lost, too */
  run(&R, CFG.keyframe_ms - 100);
  CHECK(R.keyframes == 0, "no keyframe is asked for while the announcement is expected, for lost packets neither");
  run(&R, 1100);
  TOOK(&R, "reinvite", "a call that an announcement is expected on is kept without a picture");
  CHECK(R.S.keyframe_until_ms == 0, "the wait for the picture is over");
  CHECK(logged(&R, "keeping the call, which is in use"), "and the log says why the call is kept");
  CHECK(R.keyframes > 0, "from there lost packets ask as on any call");

  /* ...but one that is over before the wait for the picture is leaves that wait as it was */
  rig(&R, &CFG);
  cmd(&R, "T");
  CHECK(call(&R) == RC_ANSWER, "(a call for an announcement)");
  media(&R);
  R.in.talk_active = 1;
  run(&R, 5000);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  run(&R, 50);
  forget(&R);
  run(&R, CFG.keyframe_ms - 5050 - 100);
  TOOK(&R, "", "an announcement that is over early leaves the call its time for a picture");
  run(&R, 100);
  TOOK(&R, "CALL hangup no picture came|end|publish -|CALL over", "and no more than that");

  /* a call that ended while its picture was awaited: nothing is awaited of no call */
  rig(&R, &CFG);
  call_up(&R);
  run(&R, 2000);
  cmd(&R, "H");
  forget(&R);
  const int asked_of_it = R.keyframes;
  run(&R, CFG.keyframe_ms + 1000);
  TOOK(&R, "", "the wait for a picture ends with its call");
  CHECK(R.keyframes == asked_of_it, "(and nothing is asked of no call)");

  /* a call's first request does not wait for the last request of the call before */
  rig(&R, &CFG);
  call_up(&R);
  run(&R, 50);
  CHECK(R.keyframes == 1, "(asked of the first call)");
  cmd(&R, "H");
  CHECK(call(&R) == RC_ANSWER, "(the next call, right behind it)");
  media(&R);
  run(&R, 50);
  CHECK(R.keyframes == 2, "a call's first keyframe is asked for at once, however recently the call before asked for one");

  /* K before the picture has started starts no idle time: the wait for the picture rules */
  rig(&R, &CFG);
  call_up(&R);
  run(&R, 1000);
  cmd(&R, "K");
  forget(&R);
  run(&R, CFG.idle_ms + 500);
  TOOK(&R, "", "a viewer who comes before the picture has started is not taken for gone before it has");
  run(&R, CFG.keyframe_ms - CFG.idle_ms - 1500);
  TOOK(&R, "CALL hangup no picture came|end|publish -|CALL over", "the wait for the picture ends the call, at its time");

  /* nor does the viewer's voice */
  rig(&R, &CFG);
  call_up(&R);
  R.in.mic_active = 1;
  run(&R, CFG.keyframe_ms + 1000);
  TOOK(&R, "", "a call the viewer's voice is heard on is kept without a picture");
}

TEST(lost_packets) {
  Rig R;
  rig(&R, &CFG);
  call_watched(&R);
  const int asked = R.keyframes;
  R.in.want_keyframe = 1;
  watch(&R, 50);
  CHECK(R.keyframes == asked + 1, "lost packets: a keyframe is asked for");
  CHECK(logged(&R, "video packets were lost"), "and the log says why");
  watch(&R, 900);
  CHECK(R.keyframes == asked + 1, "not more than once a second");
  watch(&R, 150);
  CHECK(R.keyframes == asked + 2, "again while the relay still wants one");
  R.in.want_keyframe = 0;
  watch(&R, 3000);
  CHECK(R.keyframes == asked + 2, "and no more when it has one");

  /* while the first picture is awaited, that wait asks */
  rig(&R, &CFG);
  call_up(&R);
  R.in.want_keyframe = 1;
  run(&R, 50);
  CHECK(R.keyframes == 1, "one request, not two, while the first picture is awaited");
  TOOK(&R, "", "(nothing else)");

  /* with no call there is nobody to ask */
  rig(&R, &CFG);
  R.in.want_keyframe = 1;
  run(&R, 2000);
  CHECK(R.keyframes == 0, "lost packets of no call ask nobody");
}

/* ---- the doorbell ring ------------------------------------------------------------------------ */

TEST(ring_held) {
  Rig R;
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "a ring is held");
  TOOK(&R, "RING held " PANEL, "and reported, with the panel it is from");
  CHECK(ring(&R) == 0, "a second ring is left to the phones");
  TOOK(&R, "", "without a word to the control plane");
  CHECK(logged(&R, "another ring is held"), "the log says why");
  run(&R, 30000);
  TOOK(&R, "", "a ring that is held is not answered by itself, nor given up");
  ring_over(&R);
  TOOK(&R, "RING gone", "its end is reported");
  ring_over(&R);
  TOOK(&R, "", "once");
  CHECK(ring(&R) == 1, "the next ring is held");
  TOOK(&R, "RING held " PANEL, "and reported");

  /* none while a call is up */
  rig(&R, &CFG);
  call_up(&R);
  CHECK(ring(&R) == 0, "a ring while a call is up is left to the phones");
  TOOK(&R, "", "without a word");
  CHECK(logged(&R, "a call is up"), "the log says why");

  /* a camera call that comes while a ring is held is answered: it is another panel's */
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "(a ring)");
  CHECK(call(&R) == RC_ANSWER, "a camera call is answered while a ring is held");
  media(&R);
  TOOK(&R, "RING held " PANEL "|source 1|CALL answered|publish -|CALL live", "beside the ring");
  ring_over(&R);
  TOOK(&R, "RING gone", "the ring's end changes nothing of the call");
  CHECK(R.S.phase == RC_CALL_UP, "which stays up");
}

TEST(ring_shown) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, "E");
  TOOK(&R, "RING gone", "E with no ring held: said, so that a viewer is not left waiting");

  CHECK(ring(&R) == 1, "(a ring)");
  forget(&R);
  cmd(&R, "V " CAM);
  cmd(&R, "E");
  TOOK(&R, "source 1|publish " CAM "|show|RING shown", "E shows the ring without answering it: its media is the source, to the viewer named");
  CHECK(R.expects == 1, "its picture is expected before it is taken");
  CHECK(R.S.ring && R.S.phase == RC_CALL_NONE, "the ring is still a ring: the phones keep ringing");
  cmd(&R, "V " CAM2);
  cmd(&R, "E");
  TOOK(&R, "source 1|publish " CAM2 "|fresh|RING shown", "a viewer who comes again to the ring on view gets it from its next keyframe, and is told the same");
  cmd(&R, "K");
  TOOK(&R, "source 1|publish " CAM2 "|fresh", "K with the ring on view sends it to the viewer who came");
  run(&R, 100);
  CHECK(R.keyframes == 0, "but asks nothing of a call that is not answered");
  ring_over(&R);
  TOOK(&R, "publish -|RING gone", "the ring's end is the end of its picture");
  cmd(&R, "E");
  TOOK(&R, "RING gone", "and nothing is held any more");
  cmd(&R, "K");
  TOOK(&R, "", "nor on view: a K then goes nowhere");
  CHECK(ring(&R) == 1, "(the next ring)");
  cmd(&R, "E");
  TOOK(&R, "RING held " PANEL "|source 2|publish " CAM2 "|show|RING shown", "the next ring is taken anew when it is shown, under a number of its own");

  /* a ring without a picture */
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "(a ring)");
  forget(&R);
  R.ring_video = 0;
  cmd(&R, "E");
  TOOK(&R, "RING dark", "a ring that offers no picture cannot be shown");
  CHECK(R.S.ring, "and stays held");
  ring_over(&R);
  TOOK(&R, "RING gone", "its end takes no stream with it");

  /* a picture that cannot be taken */
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "(a ring)");
  forget(&R);
  R.show_ok = 0;
  cmd(&R, "V " CAM);
  cmd(&R, "E");
  TOOK(&R, "source 1|publish " CAM "|show|publish -|RING dark", "early media that is refused: nothing is published, and the viewer is told");
  CHECK(R.S.ring && !R.S.ring_source, "the ring stays held, not on view");
  R.show_ok = 1;
  cmd(&R, "E");
  TOOK(&R, "source 2|publish " CAM "|show|RING shown", "it can be asked for again");

  /* a ring on view and a camera call to another panel, side by side */
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "(a ring)");
  cmd(&R, "V " CAM);
  cmd(&R, "E");
  forget(&R);
  cmd(&R, "V " CAM2);
  CHECK(call(&R) == RC_ANSWER, "a camera call to another panel is answered while the ring is on view");
  media(&R);
  TOOK(&R, "source 2|CALL answered|publish " CAM2 "|CALL live", "its media is the source now");
  cmd(&R, "V " CAM);
  cmd(&R, "E");
  TOOK(&R, "source 1|publish " CAM "|fresh|RING shown", "back at the ring: its media is the source again");
  cmd(&R, "V " CAM2);
  cmd(&R, "K");
  TOOK(&R, "source 2|publish " CAM2 "|fresh", "back at the call: K makes the call the source again");
  ring_over(&R);
  TOOK(&R, "RING gone", "the ring ends: the stream is the call's, and stays");
  CHECK(R.S.phase == RC_CALL_UP, "the call is up");
}

TEST(ring_answered) {
  Rig R;
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "(a ring)");
  forget(&R);
  cmd(&R, "V");
  cmd(&R, "R");
  TOOK(&R, "source 1|answer ring|RING answered", "R answers the held ring: it is THE call from here");
  CHECK(R.S.phase == RC_CALL_SETUP && !R.S.ring, "a call, and no ring any more");
  CHECK(R.muted == 1, "the microphone is held back on it, like on every call");
  R.audio_is_open = 1; /* a ring is answered with its sound both ways */
  media(&R);
  TOOK(&R, "publish -|CALL live", "its media is the call's");
  ring_over(&R);
  TOOK(&R, "", "an answered ring is not reported gone");
  R.in.talk_active = 1;
  run(&R, 1000);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  run(&R, 50);
  TOOK(&R, "TALK done 1", "the announcement it was answered for is reported at its end");
  CHECK(R.reinvites == 0, "with nothing to open: its audio was answered open");
  cmd(&R, "H");
  TOOK(&R, "end|publish -|CALL over", "and it is hung up like any call");

  /* with no ring to answer, whoever asked hears that, and the announcement is over at once */
  cmd(&R, "R");
  TOOK(&R, "RING gone|TALK done 2", "R with no ring held");
  CHECK(R.S.talk_want == 0, "nothing is left waiting for a call");

  /* a ring that was on view keeps its number and its stream */
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "(a ring)");
  cmd(&R, "V " CAM);
  cmd(&R, "E");
  forget(&R);
  cmd(&R, "R");
  TOOK(&R, "source 1|answer ring|RING answered", "a ring on view is answered under the number it is shown under");
  media(&R);
  TOOK(&R, "publish " CAM "|CALL live", "and goes on to its viewer");

  /* the ring went just before the command came */
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "(a ring)");
  cmd(&R, "V " CAM);
  cmd(&R, "E");
  forget(&R);
  R.ring_answer_rc = -1;
  cmd(&R, "R");
  TOOK(&R, "source 1|answer ring|publish -|RING gone|TALK done 1", "a ring that had ended cannot be answered: said, and the announcement is over");
  CHECK(R.S.phase == RC_CALL_NONE && !R.S.ring && !R.S.ring_source, "no call, no ring");
  ring_over(&R);
  TOOK(&R, "", "its end is not said a second time");
  CHECK(call(&R) == RC_ANSWER, "a camera call can be answered after it");
  forget(&R);

  /* the answer fails */
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "(a ring)");
  forget(&R);
  R.ring_answer_rc = 0;
  cmd(&R, "R");
  TOOK(&R, "source 1|answer ring|RING answered|publish -|CALL over|TALK done 1",
       "a ring that cannot be answered: what RING answered began is over, and so is the announcement");
  CHECK(R.S.phase == RC_CALL_NONE && !R.S.ring, "no call, no ring");

  /* a ring is not answered beside a call */
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "(a ring)");
  CHECK(call(&R) == RC_ANSWER, "(a camera call beside it)");
  media(&R);
  forget(&R);
  cmd(&R, "R");
  TOOK(&R, "TALK done 1", "R while a call is up answers nothing, and the announcement is over");
  CHECK(R.S.ring, "the ring stays held");
}

/* ---- announcements ---------------------------------------------------------------------------- */

TEST(announcement) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, "V");
  cmd(&R, "T");
  TOOK(&R, "", "T with no call up waits for the panel's call");
  CHECK(logged(&R, "announce #1: requested -> waiting for the panel's call"), "the log says so");
  run(&R, 5000);
  CHECK(call(&R) == RC_ANSWER, "the call comes");
  TOOK(&R, "source 1|CALL answered", "and is answered like any call");
  run(&R, 500);
  TOOK(&R, "", "its audio is not opened before its media runs");
  media(&R);
  TOOK(&R, "publish -|CALL live", "the call is up");
  run(&R, 50);
  TOOK(&R, "reinvite", "its audio is opened the way the app opens it");
  CHECK(R.S.audio_open, "and counts as open from there");
  run(&R, 5000);
  TOOK(&R, "", "once");
  CHECK(R.reinvites == 1, "(one re-INVITE)");

  /* the clip */
  run(&R, CFG.talk_start_ms - 5200);
  TOOK(&R, "", "the clip may take its time to start");
  R.in.talk_active = 1;
  run(&R, 60000);
  TOOK(&R, "", "a clip that plays is not given up, however long");
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  run(&R, 50);
  TOOK(&R, "TALK done 1", "at its end the control plane is told which announcement is over");
  /* nobody watches: the idle time counts from the clip's end, though no picture ever came */
  run(&R, CFG.idle_ms - 100);
  TOOK(&R, "", "the call is kept for the idle time after the clip");
  run(&R, 100);
  TOOK(&R, "CALL hangup nobody watched it for 10 s|end|publish -|CALL over", "and ended then");

  /* the clip does not start */
  rig(&R, &CFG);
  call_up(&R);
  R.in.keyframe_seen = 1;
  cmd(&R, "T");
  CHECK(logged(&R, "announce #1: requested -> riding the call already up"), "T on a call that is up rides it");
  run(&R, 50);
  TOOK(&R, "reinvite", "its audio is opened");
  run(&R, CFG.talk_start_ms);
  TOOK(&R, "", "the clip has its time");
  run(&R, 100);
  TOOK(&R, "TALK done 1", "a clip that does not start is given up");
  CHECK(logged(&R, "no audio arrived in time"), "and the log says what was missing");
  run(&R, CFG.idle_ms - 100);
  TOOK(&R, "", "the call it waited on is kept for the idle time");
  run(&R, 100);
  TOOK(&R, "CALL hangup nobody watched it for 10 s|end|publish -|CALL over", "then ended");

  /* a clip that starts after its announcement was given up has the call while it plays */
  rig(&R, &CFG);
  call_up(&R);
  R.in.keyframe_seen = 1;
  cmd(&R, "T");
  run(&R, 50 + CFG.talk_start_ms + 100);
  TOOK(&R, "reinvite|TALK done 1", "(given up: no clip came in time)");
  R.in.talk_active = 1;
  run(&R, CFG.idle_ms + 5000);
  TOOK(&R, "", "a clip that plays after all keeps the call while it does, viewer or not");
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  run(&R, 50);
  TOOK(&R, "", "its end is nobody's: the announcement was reported over already");
  run(&R, CFG.idle_ms - 100);
  TOOK(&R, "", "and the idle time counts from there");
  run(&R, 100);
  TOOK(&R, "CALL hangup nobody watched it for 10 s|end|publish -|CALL over", "(then the call ends)");

  /* the call does not come */
  rig(&R, &CFG);
  cmd(&R, "T");
  run(&R, CFG.talk_call_ms + CFG.talk_start_ms);
  TOOK(&R, "", "the panel's call has its time to come");
  run(&R, 100);
  TOOK(&R, "TALK done 1", "an announcement whose call does not come is given up");
  CHECK(logged(&R, "no call came up"), "and the log says what was missing");
  CHECK(call(&R) == RC_ANSWER, "(a call that comes after)");
  media(&R);
  forget(&R);
  run(&R, 1000);
  TOOK(&R, "", "is not opened for it");

  /* the call is being set up */
  rig(&R, &CFG);
  CHECK(call(&R) == RC_ANSWER, "(a call)");
  cmd(&R, "T");
  CHECK(logged(&R, "announce #1: requested -> the call is being set up"), "T on a call that is being set up");
  media(&R);
  run(&R, 50);
  TOOK(&R, "source 1|CALL answered|publish -|CALL live|reinvite", "its audio is opened at its media");

  /* the call ends under it */
  rig(&R, &CFG);
  cmd(&R, "T");
  CHECK(call(&R) == RC_ANSWER, "(a call)");
  media(&R);
  run(&R, 50);
  forget(&R);
  ended(&R);
  TOOK(&R, "publish -|TALK done 1|CALL over", "the call ends: its announcement is over, said before the call's end");
  CHECK(call(&R) == RC_ANSWER, "(the next call)");
  media(&R);
  forget(&R);
  run(&R, 1000);
  TOOK(&R, "", "is not opened for an announcement that is over");

  /* ...also in the middle of the clip, with nothing waiting any more */
  rig(&R, &CFG);
  cmd(&R, "T");
  CHECK(call(&R) == RC_ANSWER, "(a call)");
  media(&R);
  R.in.talk_active = 1;
  run(&R, 500);
  forget(&R);
  cmd(&R, "H");
  TOOK(&R, "end|publish -|TALK done 1|CALL over", "H in the middle of a clip: the announcement is over with the call");

  /* each announcement has its number */
  rig(&R, &CFG);
  call_up(&R);
  R.in.keyframe_seen = 1;
  cmd(&R, "T");
  run(&R, 50);
  R.in.talk_clips = 1;
  run(&R, 50);
  TOOK(&R, "reinvite|TALK done 1", "the first");
  cmd(&R, "T");
  run(&R, 50);
  TOOK(&R, "", "the second waits for a clip of its own: the first one's end is not its end");
  CHECK(R.reinvites == 1, "the second finds the audio open");
  R.in.talk_clips = 2;
  run(&R, 50);
  TOOK(&R, "TALK done 2", "the second");
  R.in.talk_clips = 3;
  run(&R, 50);
  TOOK(&R, "", "a clip nobody announced is nobody's");
}

/* An announcement asked for while the one before still plays (announce.ts: the newer one replaces
 * it): the clip that plays is the earlier one's, and its end is not this one's, until P says this
 * one's own clip is on its way into the FIFO. */
TEST(announcement_after_one_that_plays) {
  Rig R;

  /* the earlier clip ends before this one's has begun: this one still waits for its own */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  TOOK(&R, "reinvite", "the first one opens the audio");
  R.in.talk_active = 1;
  watch(&R, 500);
  cmd(&R, "T");
  watch(&R, 50);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  watch(&R, 50);
  TOOK(&R, "", "the end of the clip that played when it was asked for is not its end");
  CHECK(logged(&R, "the clip before it has played; waiting for its own"), "(and the log says so)");
  watch(&R, 3000);
  R.in.talk_active = 1;
  cmd(&R, "P");
  watch(&R, 2000);
  TOOK(&R, "", "its own clip plays");
  R.in.talk_active = 0;
  R.in.talk_clips = 2;
  watch(&R, 50);
  TOOK(&R, "TALK done 2", "and its end is");

  /* this one's clip runs into the earlier one in the FIFO: one clip, whose end is this one's */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  R.in.talk_active = 1;
  watch(&R, 500);
  cmd(&R, "T");
  watch(&R, 300);
  cmd(&R, "P");
  watch(&R, 2000);
  forget(&R);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  watch(&R, 50);
  TOOK(&R, "TALK done 2", "the clip it ran into ends with its own: it is over");

  /* an earlier clip that ends twice (its source paused for a second) is still not this one's */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  R.in.talk_active = 1;
  watch(&R, 500);
  cmd(&R, "T");
  watch(&R, 50);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  watch(&R, 50);
  R.in.talk_active = 1;
  watch(&R, 500);
  R.in.talk_active = 0;
  R.in.talk_clips = 2;
  watch(&R, 50);
  forget(&R);
  R.in.talk_active = 1;
  cmd(&R, "P");
  watch(&R, 500);
  R.in.talk_active = 0;
  R.in.talk_clips = 3;
  watch(&R, 50);
  TOOK(&R, "TALK done 2", "only the clip after its P is its own");

  /* the earlier clip had just ended, and the tick had not taken that in, when it was asked for */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  R.in.talk_active = 1;
  watch(&R, 500);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  forget(&R);
  cmd(&R, "T");
  watch(&R, 50);
  TOOK(&R, "", "an end that came just before it is not its end either");

  /* the earlier clip ended, and this one's began, just before its P: the tick had not taken either
   * in. That end is still the earlier clip's */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  R.in.talk_active = 1;
  watch(&R, 500);
  cmd(&R, "T");
  watch(&R, 50);
  forget(&R);
  R.in.talk_clips = 1;
  R.in.talk_active = 1;
  cmd(&R, "P");
  watch(&R, 500);
  TOOK(&R, "", "an end that came before its P is not its end");
  R.in.talk_active = 0;
  R.in.talk_clips = 2;
  watch(&R, 50);
  TOOK(&R, "TALK done 2", "its own clip's end is");

  /* asked for during the warm-up after the audio was opened (talkout.h reads nothing then): the
   * earlier clip is in the FIFO already (its P came) and plays only afterwards. Its end is not this
   * one's, though nothing played when this one was asked for */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  cmd(&R, "P");
  watch(&R, 2000);
  forget(&R);
  cmd(&R, "T");
  watch(&R, 3000);
  R.in.talk_active = 1;
  watch(&R, 2400);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  watch(&R, 50);
  TOOK(&R, "", "the end of the clip on its way when it was asked for is not its end");
  cmd(&R, "P");
  R.in.talk_active = 1;
  watch(&R, 3000);
  R.in.talk_active = 0;
  R.in.talk_clips = 2;
  watch(&R, 50);
  TOOK(&R, "TALK done 2", "its own clip's end is");

  /* a third one asked for in the warm-up, before the second one's P (the control plane sends P for
   * the latest announcement only, so two asked for close together leave the second without one):
   * the first one's clip is still on its way, and its end is not the third one's either */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  cmd(&R, "P");
  watch(&R, 1000);
  cmd(&R, "T");
  watch(&R, 100);
  forget(&R);
  cmd(&R, "T");
  watch(&R, 3000);
  R.in.talk_active = 1;
  watch(&R, 3000);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  watch(&R, 50);
  TOOK(&R, "", "the end of the first one's clip is not the third one's end");
  cmd(&R, "P");
  R.in.talk_active = 1;
  watch(&R, 2000);
  R.in.talk_active = 0;
  R.in.talk_clips = 2;
  watch(&R, 50);
  TOOK(&R, "TALK done 3", "its own clip's end is");

  /* the earlier clip never plays (its writer was stopped before it wrote): this one's own clip,
   * after its P, ends it all the same */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  cmd(&R, "P");
  watch(&R, 500);
  forget(&R);
  cmd(&R, "T");
  watch(&R, 500);
  cmd(&R, "P");
  R.in.talk_active = 1;
  watch(&R, 3000);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  watch(&R, 50);
  TOOK(&R, "TALK done 2", "its own clip's end is its end");

  /* an announcement that is over leaves nothing for the next: one asked for after it is alone */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  cmd(&R, "P");
  R.in.talk_active = 1;
  watch(&R, 2000);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  watch(&R, 50);
  TOOK(&R, "reinvite|TALK done 1", "the first one is over at its clip's end");
  cmd(&R, "T");
  watch(&R, 500);
  R.in.talk_active = 1;
  watch(&R, 2000);
  R.in.talk_active = 0;
  R.in.talk_clips = 2;
  watch(&R, 50);
  TOOK(&R, "TALK done 2", "the next one's clip ends it, with no P");

  /* its own clip never comes: given up after talk_start_ms, as any */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  R.in.talk_active = 1;
  watch(&R, 500);
  cmd(&R, "T");
  watch(&R, 50);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  watch(&R, 50);
  forget(&R);
  watch(&R, CFG.talk_start_ms - 100);
  TOOK(&R, "", "it waits for its own clip for talk_start_ms");
  watch(&R, 200);
  TOOK(&R, "TALK done 2", "and gives up then");

  /* the next one on a call whose audio is open already: its clip has talk_start_ms from its request,
   * as one whose audio was just opened (talk_call_ms is for a call that is still to come) */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  R.in.talk_clips = 1;
  watch(&R, 50);
  TOOK(&R, "reinvite|TALK done 1", "(the first one plays)");
  cmd(&R, "T");
  watch(&R, CFG.talk_start_ms - 100);
  TOOK(&R, "", "the next one waits for its clip for talk_start_ms");
  watch(&R, 200);
  TOOK(&R, "TALK done 2", "and gives up then, not talk_call_ms later");

  /* ...and one that replaces another whose clip never came */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 2000);
  TOOK(&R, "reinvite", "(the first one opens the audio)");
  cmd(&R, "T");
  watch(&R, CFG.talk_start_ms - 100);
  TOOK(&R, "", "the one that replaced it waits for talk_start_ms");
  watch(&R, 200);
  TOOK(&R, "TALK done 2", "and gives up then");

  /* one announcement alone: its clip's end is its end, with or without P */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "T");
  watch(&R, 50);
  R.in.talk_active = 1;
  cmd(&R, "P");
  watch(&R, 500);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  watch(&R, 50);
  TOOK(&R, "reinvite|TALK done 1", "the clip of an announcement alone is its own");
  cmd(&R, "P");
  watch(&R, 50);
  TOOK(&R, "", "a P with no announcement expected changes nothing");
}

TEST(announcement_given_up) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, "V");
  cmd(&R, "T");
  cmd(&R, "H");
  TOOK(&R, "TALK done 1", "H with no call up gives up the announcement that waits for one");
  CHECK(logged(&R, "its call is not coming"), "and the log says why");
  /* The call that comes next is some other camera's: it is answered like any call, and left as it is. */
  CHECK(call(&R) == RC_ANSWER, "(another camera's call)");
  media(&R);
  forget(&R);
  run(&R, 3000);
  TOOK(&R, "", "the next call is not opened for it");
  CHECK(R.reinvites == 0, "(no re-INVITE)");
  cmd(&R, "H");
  TOOK(&R, "end|publish -|CALL over", "and an H then is that call's");
}

/* ---- the call's audio ------------------------------------------------------------------------- */

TEST(microphone) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, "M");
  TOOK(&R, "", "M with no call and no ring is ignored");
  CHECK(logged(&R, "microphone: requested with no call up -> ignored"), "and says so");
  CHECK(R.muted == 1 && !R.S.mic_want, "nothing is let through, and nothing waits for a later call");
  CHECK(call(&R) == RC_ANSWER, "(a call that comes after)");
  media(&R);
  forget(&R);
  run(&R, 1000);
  TOOK(&R, "", "is not opened for it");

  /* on a call that is up */
  rig(&R, &CFG);
  call_watched(&R);
  CHECK(R.muted == 1, "(held back from the start)");
  cmd(&R, "M");
  CHECK(R.muted == 0, "M lets the viewer's microphone through");
  CHECK(logged(&R, "opening the audio of the call up") && logged(&R, "microphone: switched on"), "the log says what happens");
  run(&R, 50);
  TOOK(&R, "reinvite", "and opens the call's audio, the way the app does before you talk");
  CHECK(logged(&R, "microphone: opening the call's audio (re-INVITE, audio sendrecv) -> sent"), "the log says so");
  watch(&R, 5000);
  TOOK(&R, "", "once");
  hush(&R);
  cmd(&R, "M");
  CHECK(!logged(&R, "switched on"), "an M that changes nothing does not say it switched anything");
  cmd(&R, "Q");
  CHECK(R.muted == 1, "Q holds it back");
  CHECK(logged(&R, "switched off"), "and says so");
  hush(&R);
  cmd(&R, "Q");
  CHECK(!logged(&R, "switched off"), "a Q that changes nothing says nothing");
  watch(&R, 1000);
  TOOK(&R, "", "nothing is closed for it");
  cmd(&R, "M");
  CHECK(R.muted == 0, "M brings it back at once");
  CHECK(logged(&R, "microphone: switched on"), "(and says so)");
  watch(&R, 1000);
  CHECK(R.reinvites == 1, "with no second re-INVITE");
  TOOK(&R, "", "(nothing else)");

  /* the voice keeps the call */
  R.in.mic_active = 1;
  unwatched(&R, CFG.idle_ms + 5000);
  TOOK(&R, "", "a call the viewer's voice is heard on is in use, viewer or not");
  R.in.mic_active = 0;
  unwatched(&R, CFG.idle_ms - 100);
  TOOK(&R, "", "the idle time counts from the voice's end");
  unwatched(&R, 150);
  TOOK(&R, "CALL hangup nobody watched it for 10 s|end|publish -|CALL over", "and ends the call");

  /* per call: the next one is not opened for it */
  CHECK(call(&R) == RC_ANSWER, "(the next call)");
  CHECK(R.muted == 1, "the next call starts with the microphone held back");
  media(&R);
  forget(&R);
  run(&R, 1000);
  CHECK(R.reinvites == 1, "and its audio is not opened for the call before");

  /* a call that is being set up */
  rig(&R, &CFG);
  CHECK(call(&R) == RC_ANSWER, "(a call)");
  cmd(&R, "M");
  CHECK(logged(&R, "the audio opens once the call's media runs"), "M on a call that is being set up waits for its media");
  run(&R, 500);
  CHECK(R.reinvites == 0, "no re-INVITE before the media");
  media(&R);
  run(&R, 50);
  TOOK(&R, "source 1|CALL answered|publish -|CALL live|reinvite", "then its audio is opened");

  /* ...whatever the call says about its audio before its media runs */
  rig(&R, &CFG);
  CHECK(call(&R) == RC_ANSWER, "(a call)");
  R.audio_is_open = 1; /* what was offered, not yet what was agreed */
  cmd(&R, "M");
  R.audio_is_open = 0;
  media(&R);
  forget(&R);
  run(&R, 50);
  TOOK(&R, "reinvite", "what a call says about its audio before its media runs does not count: it is opened at the media");

  /* answered open: nothing to send */
  RecvConfig open = CFG;
  open.audio_at_answer = 1;
  rig(&R, &open);
  cmd(&R, "V " CAM);
  CHECK(call(&R) == RC_ANSWER_OPEN, "(a call answered open)");
  media(&R);
  R.audio_is_open = 1;
  R.in.keyframe_seen = 1;
  forget(&R);
  cmd(&R, "M");
  CHECK(logged(&R, "the call's audio is open already"), "M on a call answered open has nothing to open");
  CHECK(R.muted == 0, "it lets the microphone through");
  watch(&R, 2000);
  TOOK(&R, "", "with no re-INVITE: no pause in the picture");
  CHECK(R.reinvites == 0, "(none was tried)");
  cmd(&R, "Q");
  CHECK(R.muted == 1, "and Q holds it back again");

  /* ...also when it is found open only at the attempt (M came before the media) */
  rig(&R, &open);
  CHECK(call(&R) == RC_ANSWER_OPEN, "(a call answered open)");
  cmd(&R, "M");
  media(&R);
  R.audio_is_open = 1;
  forget(&R);
  run(&R, 1000);
  TOOK(&R, "", "an audio that is open already is not opened again");
  CHECK(R.reinvites == 0 && R.S.audio_open, "(no re-INVITE; it counts as open)");

  /* the ring on view: talking answers it */
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "(a ring)");
  cmd(&R, "V " CAM);
  cmd(&R, "E");
  forget(&R);
  cmd(&R, "M");
  TOOK(&R, "source 1|answer ring|RING answered", "M with a ring held and no call up answers it, like the app's answer button");
  CHECK(R.muted == 0, "and the microphone is through on the call it becomes");
  media(&R);
  R.audio_is_open = 1; /* a ring is answered with its sound both ways */
  run(&R, 500);
  TOOK(&R, "publish " CAM "|CALL live", "with nothing to open");
  CHECK(R.reinvites == 0, "(no re-INVITE)");

  /* ...and when it cannot be answered, nothing is let through */
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "(a ring)");
  forget(&R);
  R.ring_answer_rc = -1;
  cmd(&R, "M");
  TOOK(&R, "source 1|answer ring|publish -|RING gone", "a ring that had ended cannot be answered for the microphone");
  CHECK(R.muted == 1 && !R.S.mic_want, "and the microphone stays held back");
  CHECK(logged(&R, "the doorbell call could not be answered"), "the log says so");

  /* the voice goes with the call it was switched on for: held back at its end, and on a ring shown
   * next with early media (no call an M was given for; the control plane says nothing more to a
   * switch whose call is gone) */
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "M");
  CHECK(R.muted == 0, "(M lets the voice through on the call)");
  ended(&R);
  CHECK(R.muted == 1, "the call's end holds the voice back");
  CHECK(ring(&R) == 1, "(a ring)");
  cmd(&R, "V " CAM);
  cmd(&R, "E");
  CHECK(R.muted == 1, "and it stays held back on the ring shown next");
}

TEST(audio_retry) {
  Rig R;
  rig(&R, &CFG);
  call_watched(&R);
  const int asked = R.keyframes;
  /* a keyframe request of ours is unanswered on the call: the re-INVITE cannot go out */
  R.reinvite_ok = 0;
  R.in.want_keyframe = 1;
  cmd(&R, "M");
  cmd(&R, "K");
  forget(&R);
  watch(&R, 50);
  CHECK(R.reinvites == 1, "the audio is tried at once");
  CHECK(logged(&R, "cannot go out yet"), "and the log says what is in its way");
  hush(&R);
  watch(&R, 250);
  CHECK(R.reinvites == 1, "not again before its time");
  watch(&R, 50);
  CHECK(R.reinvites == 2, "then again");
  watch(&R, 1500);
  CHECK(R.reinvites == 7, "and again, every 300 ms");
  CHECK(R.keyframes == asked, "no keyframe is asked for meanwhile: not for the viewer who came, not for lost packets");
  TOOK(&R, "", "(nothing else happened)");
  CHECK(!logged(&R, "cannot go out yet"), "the log is not told at every attempt");
  watch(&R, CFG.audio_retry_log_ms);
  CHECK(logged(&R, "cannot go out yet"), "but every ten seconds");
  forget(&R);
  R.reinvite_ok = 1;
  watch(&R, 300);
  TOOK(&R, "reinvite", "when the dialog is free the re-INVITE goes out");
  CHECK(logged(&R, "on attempt"), "and the log says after how many attempts");
  CHECK(R.keyframes == asked + 2, "then the keyframes are asked for: the viewer's, and the one for the lost packets");

  /* the same for an announcement: its clip's time counts from the re-INVITE */
  rig(&R, &CFG);
  call_watched(&R);
  R.reinvite_ok = 0;
  cmd(&R, "T");
  watch(&R, 3000);
  R.reinvite_ok = 1;
  watch(&R, 300);
  TOOK(&R, "reinvite", "(the audio opens late)");
  watch(&R, CFG.talk_start_ms - 400);
  TOOK(&R, "", "the clip has its whole time from there");
  watch(&R, 500);
  TOOK(&R, "TALK done 1", "and is given up after it");

  /* per call: the attempts of the call before are not this call's */
  rig(&R, &CFG);
  call_watched(&R);
  R.reinvite_ok = 0;
  cmd(&R, "M");
  watch(&R, 1000);
  /* ...a new call's audio is tried at once, and as a first attempt */
  ended(&R);
  CHECK(call(&R) == RC_ANSWER, "(the next call, right behind it)");
  media(&R);
  R.in.keyframe_seen = 1;
  cmd(&R, "M");
  forget(&R);
  const int tried = R.reinvites;
  R.reinvite_ok = 1;
  watch(&R, 50);
  CHECK(R.reinvites == tried + 1, "the next call's audio is tried at once, whatever the call before was waiting for");
  CHECK(logged(&R, "-> sent\n") && !logged(&R, "on attempt"), "as the first attempt it is");
  TOOK(&R, "reinvite", "(the re-INVITE)");

  /* ...and is opened anew, though the call before had its audio open */
  ended(&R);
  CHECK(call(&R) == RC_ANSWER, "(a third call)");
  media(&R);
  cmd(&R, "T");
  forget(&R);
  run(&R, 50);
  TOOK(&R, "reinvite", "an audio that was open on the call before is opened again on this one");

  /* ...and one that cannot go out is said, however recently the last call's were */
  rig(&R, &CFG);
  call_watched(&R);
  R.reinvite_ok = 0;
  cmd(&R, "M");
  watch(&R, 1000);
  ended(&R);
  CHECK(call(&R) == RC_ANSWER, "(the next call)");
  media(&R);
  cmd(&R, "M");
  hush(&R);
  watch(&R, 50);
  CHECK(logged(&R, "cannot go out yet") && logged(&R, "attempt 1,"), "a call's first attempt that cannot go out is said, however recently the last call's were");

  /* the call's first keyframe waits like any other while the audio is being opened */
  rig(&R, &CFG);
  call_up(&R);
  R.reinvite_ok = 0;
  cmd(&R, "M");
  run(&R, 3000);
  CHECK(R.keyframes == 0, "no keyframe is asked for while the re-INVITE waits to go out, the call's first neither");
  R.reinvite_ok = 1;
  run(&R, 350);
  CHECK(R.keyframes == 1, "then it is");

  /* an audio that cannot be opened at all: the announcement is given up when its time is up */
  rig(&R, &CFG);
  call_watched(&R);
  R.reinvite_ok = 0;
  cmd(&R, "T");
  forget(&R);
  watch(&R, CFG.talk_call_ms + CFG.talk_start_ms);
  TOOK(&R, "", "an announcement whose call's audio cannot be opened has the time it was given");
  watch(&R, 100);
  TOOK(&R, "TALK done 1", "and no more: attempts that fail renew nothing");

  /* a keyframe that was still to be asked for is not asked of the next call */
  rig(&R, &CFG);
  call_watched(&R);
  R.reinvite_ok = 0;
  cmd(&R, "M");
  watch(&R, 100);
  cmd(&R, "K");
  ended(&R);
  CHECK(call(&R) == RC_ANSWER, "(the next call, in the same round)");
  const int asked2 = R.keyframes;
  run(&R, 50);
  CHECK(R.keyframes == asked2, "a keyframe that waited on a call that ended is not asked of the next");
}

/* ---- the rest --------------------------------------------------------------------------------- */

TEST(not_a_command) {
  Rig R;
  rig(&R, &CFG);
  call_watched(&R);
  cmd(&R, "Z");
  TOOK(&R, "", "what is not a command is ignored");
  CHECK(logged(&R, "a command that is not one of ours was ignored: Z"), "and says so");
  cmd(&R, "1");
  TOOK(&R, "", "a door tone is no command of this helper's");
  CHECK(R.S.phase == RC_CALL_UP, "and none of it cost the call");
}

TEST(stop) {
  Rig R;
  rig(&R, &CFG);
  recv_stop(&R.S);
  TOOK(&R, "", "stopping with no call up does nothing");
  call_watched(&R);
  recv_stop(&R.S);
  TOOK(&R, "end|publish -|CALL over", "told to stop, the helper hangs up first");

  rig(&R, &CFG);
  cmd(&R, "T");
  CHECK(call(&R) == RC_ANSWER, "(a call for an announcement)");
  forget(&R);
  recv_stop(&R.S);
  TOOK(&R, "end|publish -|TALK done 1|CALL over", "and what waited on that call is told");
}

int main(void) {
  RUN(camera_call, "a camera call: answered, live, its picture, its end");
  RUN(no_media, "a call whose media does not start is ended");
  RUN(one_call_at_a_time, "one call at a time");
  RUN(answered_open, "the microphone is held back at every call's start");
  RUN(viewer_changes, "V and K: where the camera goes");
  RUN(hang_up, "H: the call ends, and it is not this helper's own doing");
  RUN(nobody_watches, "a call nobody watches is ended");
  RUN(no_picture, "a picture that does not start");
  RUN(lost_packets, "lost video packets: a keyframe is asked for");
  RUN(ring_held, "a ring is held, one at a time, and its end reported");
  RUN(ring_shown, "E: the ring on the camera, without answering it");
  RUN(ring_answered, "R: the ring answered for an announcement");
  RUN(announcement, "T: the call's audio opened for a clip, its end, its giving up");
  RUN(announcement_after_one_that_plays, "T while a clip plays: the earlier clip's end is not its end, until P");
  RUN(announcement_given_up, "H with no call up gives up the announcement that waits");
  RUN(microphone, "M and Q: the viewer's microphone");
  RUN(audio_retry, "the audio is opened when the dialog is free, and no keyframe is asked for meanwhile");
  RUN(not_a_command, "what is not a command");
  RUN(stop, "the helper's end");
  printf("%s: %d checks, %d failed\n", g_fail ? "FAILED" : "all passed", g_checks, g_fail);
  return g_fail ? 1 : 0;
}
