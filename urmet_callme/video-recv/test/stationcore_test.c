/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * stationcore_test.c - unit test of stationcore.h: what the 2Voice helper does with its one call,
 * with a stand-in for everything it does it to (the calls, the tones, the picture) and a clock
 * that the test moves. Plain C, no liblinphone:
 *
 *   cc -O2 -Wall -Wno-unused-function -Ivideo-recv video-recv/test/stationcore_test.c -o /tmp/stationcore_test
 *   /tmp/stationcore_test
 *
 * A test says what happens (a command, the call's media, a ring, time passing) and then what the
 * core did about it, as the list of what it did to the station and told the control plane:
 *   place door | place camera | answer | end | tone <digit> | show | publish <address or ->
 *   and the lines RESULT ..., RING ..., CAMERA ...
 * The log lines ("[station] ...") and the housekeeping (keyframe requests and the like) are left
 * out of that list; the tests that are about those look at them by name.
 */
#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include "stationcore.h"

static int g_fail = 0, g_checks = 0;
static const char *g_test = "";

typedef struct Rig {
  Station S;
  StationInputs in;
  long long now;
  char did[4096]; /* what the core did since the last look, "a|b|c" */
  /* what the stand-in for the station answers */
  int place_ok, answer_rc, tone_rc, call_video, ring_video, show_ok;
  /* the housekeeping, counted */
  int keyframes, expects, forgets, stats, muted;
  char last_log[512];
} Rig;

static void did(Rig *R, const char *what) {
  size_t n = strlen(R->did);
  snprintf(R->did + n, sizeof R->did - n, "%s%s", n ? "|" : "", what);
}

static int op_place(void *ctx, int camera) {
  Rig *R = ctx;
  did(R, camera ? "place camera" : "place door");
  return R->place_ok;
}
static int op_answer(void *ctx) {
  Rig *R = ctx;
  did(R, "answer");
  return R->answer_rc;
}
static void op_end(void *ctx) { did(ctx, "end"); }
static int op_tone(void *ctx, char digit) {
  Rig *R = ctx;
  char b[16];
  snprintf(b, sizeof b, "tone %c", digit);
  did(R, b);
  return R->tone_rc;
}
static int op_call_video(void *ctx, int up) { (void)up; return ((Rig *)ctx)->call_video; }
static int op_ring_video(void *ctx) { return ((Rig *)ctx)->ring_video; }
static int op_ring_show(void *ctx) {
  Rig *R = ctx;
  did(R, "show");
  return R->show_ok;
}
static void op_publish(void *ctx, const char *url) {
  char b[STATION_URL_MAX + 16];
  snprintf(b, sizeof b, "publish %s", *url ? url : "-");
  did(ctx, b);
}
static void op_look(void *ctx, StationInputs *in) { *in = ((Rig *)ctx)->in; }
static void op_expect(void *ctx) {
  Rig *R = ctx;
  R->expects++;
  R->in.keyframe_seen = 0; /* as the helper: no keyframe counts as seen from here */
}
static void op_forget(void *ctx) {
  Rig *R = ctx;
  R->forgets++;
  R->in.drained_ms_ago = -1;
}
static void op_keyframe(void *ctx, const char *why) { (void)why; ((Rig *)ctx)->keyframes++; }
static void op_mute(void *ctx, int muted) { ((Rig *)ctx)->muted = muted; }
static void op_stats(void *ctx, const char *when) { (void)when; ((Rig *)ctx)->stats++; }
static void op_say(void *ctx, const char *fmt, ...) {
  Rig *R = ctx;
  char b[1024];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(b, sizeof b, fmt, ap);
  va_end(ap);
  for (char *line = strtok(b, "\n"); line; line = strtok(NULL, "\n")) {
    if (strncmp(line, "[station]", 9) == 0) snprintf(R->last_log, sizeof R->last_log, "%s", line);
    else did(R, line);
  }
}
static const StationOps OPS = {
    .look = op_look, .place = op_place, .answer = op_answer, .end = op_end, .tone = op_tone, .call_video = op_call_video,
    .ring_video = op_ring_video, .ring_show = op_ring_show, .publish = op_publish, .expect_picture = op_expect,
    .forget_viewer = op_forget, .keyframe = op_keyframe, .mic_mute = op_mute, .audio_stats = op_stats, .say = op_say,
};

/* The add-on's defaults, and a cloud-listed station with video on. */
static const StationConfig CFG = {
    .keepalive_ms = 2000, .prewarm_hold_ms = 15000, .setup_ms = 20000, .talk_start_ms = 25000,
    .switch_gap_ms = 1500, .redial_delay_ms = 2500, .swap_pause_ms = 3000, .tone_gap_ms = 300,
    .audio_retry_ms = 1000, .idle_ms = 10000, .keyframe_ms = 12000, .nudge_ms = 1000, .switch_nudge_ms = 5000,
    .mic_wait_ms = 30000, .mic_linger_ms = 5000, .press_wait_ms = 30000, .cam_cycle = 4, .redial_tries = 3,
    .hold_rings = 1, .video = 1, .audio_at_start = 0, .talk_digit = '4',
};

static void rig(Rig *R, const StationConfig *cfg) {
  memset(R, 0, sizeof *R);
  R->now = 1000000;
  R->place_ok = 1;
  R->answer_rc = 1;
  R->show_ok = 1;
  R->ring_video = 1;
  R->call_video = 1;
  R->in.drained_ms_ago = -1;
  station_init(&R->S, cfg, &OPS, R);
}

/* A command, as the control plane writes it. */
static void cmd(Rig *R, char c) { station_command(&R->S, c, NULL, R->now); }
static void view(Rig *R, const char *address) { station_command(&R->S, 'V', address, R->now); }
static void tick(Rig *R) { station_tick(&R->S, R->now); }
/* A command that arrives in the next round: a round's commands come before its tick. */
static void next_round(Rig *R, char c) {
  R->now += 50;
  cmd(R, c);
  tick(R);
}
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
static void media(Rig *R) { station_media_up(&R->S, R->now); }
static void ended(Rig *R) { station_call_ended(&R->S, R->now); }
static int ring(Rig *R) { return station_ring(&R->S); }
static void ring_over(Rig *R) { station_ring_ended(&R->S); }
static void forget(Rig *R) { R->did[0] = '\0'; } /* what was done so far is not what the test is about */
/* How often `what` is in what the core did since the last look. */
static int times(const Rig *R, const char *what) {
  int n = 0;
  for (const char *p = R->did; (p = strstr(p, what)) != NULL; p += strlen(what)) n++;
  return n;
}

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

/* A call that is up, placed for a door press that has gone out. */
static void door_call_up(Rig *R) {
  cmd(R, '1');
  media(R);
  run(R, 50);
  TOOK(R, "place door|tone 1|RESULT 1 ok", "a door call with its tone");
}
/* The camera, live on a call placed for it, with a viewer. */
static void camera_live(Rig *R) {
  view(R, "rtsp://127.0.0.1:8554/cam");
  media(R);
  R->in.keyframe_seen = 1;
  watch(R, 50);
  TOOK(R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok|CAMERA live", "a camera call with its picture");
}
/* ...and with the entrance's sound (the option): its audio is open, and the '4' is out. */
static StationConfig g_sound;
static void camera_live_with_sound(Rig *R) {
  g_sound = CFG;
  g_sound.audio_at_start = 1;
  rig(R, &g_sound);
  view(R, "rtsp://127.0.0.1:8554/cam");
  media(R);
  R->in.keyframe_seen = 1;
  watch(R, 50);
  TOOK(R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok|tone 4|CAMERA live", "the camera call, its audio opened");
  watch(R, 400);
}

/* ---- door and gate ---------------------------------------------------------------------------- */

TEST(door_press) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, '1');
  TOOK(&R, "place door", "the door call is placed");
  run(&R, 400);
  TOOK(&R, "", "no tone before the call's media runs");
  media(&R);
  run(&R, 50);
  TOOK(&R, "tone 1|RESULT 1 ok", "the tone goes out at the media");
  run(&R, CFG.keepalive_ms);
  TOOK(&R, "", "the call is kept for the keep-alive");
  run(&R, 100);
  TOOK(&R, "end", "and ended after it");
  CHECK(R.S.phase == ST_CALL_NONE, "no call is left");
}

/* The first door/gate tone of a call waits first_tone_ms after its media (a 1760/16 has not
 * connected the panel before then), on a door call and on an answered ring alike; later tones on
 * the same call only keep the tone gap. */
static StationConfig g_first;
TEST(first_tone_waits) {
  Rig R;
  g_first = CFG;
  g_first.first_tone_ms = 3000;

  rig(&R, &g_first);
  cmd(&R, '1');
  TOOK(&R, "place door", "the door call is placed");
  media(&R);
  run(&R, 2900);
  TOOK(&R, "", "no tone in the first 3 s of the call's media");
  run(&R, 150);
  TOOK(&R, "tone 1|RESULT 1 ok", "the tone goes out 3 s after the media");
  run(&R, g_first.keepalive_ms + 100);
  TOOK(&R, "end", "the call ends on its keep-alive, counted from the tone");

  rig(&R, &g_first);
  CHECK(ring(&R) == 1, "the ring is held");
  forget(&R);
  cmd(&R, '1');
  TOOK(&R, "answer", "the press answers the ring");
  media(&R);
  run(&R, 2900);
  TOOK(&R, "", "no tone in the first 3 s of the answered ring");
  run(&R, 150);
  TOOK(&R, "tone 1|RESULT 1 ok", "the tone goes out 3 s after the answered ring's media");
  cmd(&R, '2');
  run(&R, g_first.tone_gap_ms + 50);
  TOOK(&R, "tone 2|RESULT 2 ok", "a later press on the same call is not held back again");

  /* the station's first audio brings the first tone forward: tone_after_audio_ms after it */
  g_first.tone_after_audio_ms = 500;
  rig(&R, &g_first);
  CHECK(ring(&R) == 1, "the ring is held");
  forget(&R);
  cmd(&R, '1');
  TOOK(&R, "answer", "the press answers the ring");
  media(&R);
  run(&R, 1200);
  TOOK(&R, "", "no tone while the station sends no audio");
  R.in.audio_recv = 1;
  run(&R, 450);
  TOOK(&R, "", "not at once when its audio starts");
  run(&R, 100);
  TOOK(&R, "tone 1|RESULT 1 ok", "but tone_after_audio_ms after it, well before first_tone_ms");

  /* ...and never past first_tone_ms: audio that starts late does not push the tone later */
  rig(&R, &g_first);
  cmd(&R, '2');
  TOOK(&R, "place door", "a gate press places the call");
  media(&R);
  run(&R, 2800);
  R.in.audio_recv = 1;
  run(&R, 250);
  TOOK(&R, "tone 2|RESULT 2 ok", "the tone goes at first_tone_ms, not tone_after_audio_ms after late audio");

  /* the next call waits for its own audio: what was heard on the last one counts for nothing */
  R.in.audio_recv = 0;
  run(&R, g_first.keepalive_ms + 100);
  TOOK(&R, "end", "the call ends on its keep-alive");
  cmd(&R, '1');
  TOOK(&R, "place door", "a new door call");
  media(&R);
  run(&R, 2900);
  TOOK(&R, "", "no tone before its own audio or first_tone_ms");
  run(&R, 150);
  TOOK(&R, "tone 1|RESULT 1 ok", "and the tone at first_tone_ms");
}

TEST(tones_one_at_a_time) {
  Rig R;
  rig(&R, &CFG);
  door_call_up(&R);
  /* The media library takes 100 ms to send a tone and drops one that comes meanwhile, silently. */
  run(&R, 50);
  cmd(&R, '2');
  TOOK(&R, "", "a press right after another one's tone waits");
  run(&R, 200);
  TOOK(&R, "", "...for the tone gap");
  run(&R, 100);
  TOOK(&R, "tone 2|RESULT 2 ok", "and goes out then");
  /* a press long after the last tone goes out at once */
  run(&R, 400);
  cmd(&R, '1');
  TOOK(&R, "tone 1|RESULT 1 ok", "a press with no tone in the air goes out at once");

  /* the same for presses that waited for the call */
  rig(&R, &CFG);
  cmd(&R, '2');
  cmd(&R, '1');
  cmd(&R, '2');
  TOOK(&R, "place door", "one call for the presses made together");
  media(&R);
  run(&R, 50);
  TOOK(&R, "tone 2|RESULT 2 ok", "the first press that waited");
  run(&R, 250);
  TOOK(&R, "", "the second not yet");
  run(&R, 50);
  TOOK(&R, "tone 1|RESULT 1 ok", "the second after the gap");
  run(&R, 300);
  TOOK(&R, "tone 2|RESULT 2 ok", "the third after another");
  /* and a press that comes while others wait keeps its place behind them */
  rig(&R, &CFG);
  door_call_up(&R);
  cmd(&R, '2');
  run(&R, 300);
  CHECK(strcmp(R.did, "tone 2|RESULT 2 ok") == 0, "the waiting press went out");
  forget(&R);
  cmd(&R, '1');
  cmd(&R, '2');
  run(&R, 350);
  TOOK(&R, "tone 1|RESULT 1 ok", "in the order they were made");
  run(&R, 300);
  TOOK(&R, "tone 2|RESULT 2 ok", "one by one");

  /* ...also one that comes in the very round in which the tone before the waiting one is out */
  rig(&R, &CFG);
  door_call_up(&R);
  cmd(&R, '2');
  run(&R, 250);
  TOOK(&R, "", "the press waits for the tone before it");
  next_round(&R, '1');
  TOOK(&R, "tone 2|RESULT 2 ok", "the press that waited goes first");
  run(&R, 300);
  TOOK(&R, "tone 1|RESULT 1 ok", "the one that came then, after it");

  /* a call's last tone does not hold up the first tone of the next call */
  rig(&R, &CFG);
  door_call_up(&R);
  ended(&R);
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  TOOK(&R, "end|place door|tone 1|RESULT 1 ok", "a new call's first tone goes out at its media");
  run(&R, CFG.switch_gap_ms);
  cmd(&R, 'N');
  ended(&R);
  cmd(&R, '2');
  media(&R);
  run(&R, 50);
  TOOK(&R, "tone 3|RESULT N ok|end|place door|tone 2|RESULT 2 ok", "nor does the pause after a call's last '3'");

  /* more presses than can wait: the one too many is refused, not dropped */
  rig(&R, &CFG);
  for (int i = 0; i < STATION_QUEUE + 1; i++) cmd(&R, '1');
  TOOK(&R, "place door|RESULT 1 fail (too many presses and switches are waiting already)", "the press that finds the queue full fails at once");
  CHECK(R.S.queued == STATION_QUEUE, "the others wait");
}

TEST(press_waits_too_long) {
  Rig R;
  /* a press behind a row of camera switches, three seconds each: given up once it has waited
   * press_wait_ms, before the control plane stops waiting for its answer, and its tone never goes
   * out: a door opens when it was asked to, or not at all */
  rig(&R, &CFG);
  camera_live(&R);
  for (int i = 0; i < 12; i++) cmd(&R, 'N');
  cmd(&R, '1');
  run(&R, CFG.press_wait_ms - 100);
  CHECK(times(&R, "RESULT 1") == 0, "the press waits its turn behind the switches");
  CHECK(times(&R, "RESULT N ok") > 0 && times(&R, "RESULT N ok") < 12, "while they go out, one after the other");
  run(&R, 200);
  CHECK(times(&R, "RESULT 1 fail (it waited too long for its turn)") == 1, "it is given up once it has waited press_wait_ms");
  run(&R, 20000);
  CHECK(times(&R, "RESULT N ok") == 12, "the switches go out all the same");
  CHECK(times(&R, "tone 1") == 0, "and the door's tone never does");
  CHECK(R.S.presses == 0 && R.S.queued == 0, "nothing is left");

  /* two of them are given up in the order they came, as the control plane takes the answers */
  rig(&R, &CFG);
  camera_live(&R);
  for (int i = 0; i < 12; i++) cmd(&R, 'N');
  cmd(&R, '2');
  run(&R, 1000);
  cmd(&R, '1');
  forget(&R);
  run(&R, CFG.press_wait_ms + 1000);
  const char *gate = strstr(R.did, "RESULT 2 fail"), *door = strstr(R.did, "RESULT 1 fail");
  CHECK(gate && door && gate < door, "the gate's press first, then the door's");

  /* a press whose time is up is given up by whatever finds it first: a command, which comes in the
   * round before the tick, would have sent it (a round can be long: the media library holds the
   * loop) */
  rig(&R, &CFG);
  camera_live(&R);
  run(&R, CFG.switch_gap_ms);
  cmd(&R, 'N');
  cmd(&R, '1');
  CHECK(R.S.queued == 1 && R.S.queue[0] == '1', "the press is next, held by the pause after the '3'");
  forget(&R);
  R.now += CFG.press_wait_ms; /* no tick meanwhile */
  cmd(&R, '2');
  TOOK(&R, "RESULT 1 fail (it waited too long for its turn)|tone 2|RESULT 2 ok", "the door's press is given up, the gate's goes");
  CHECK(R.S.presses == 0 && R.S.queued == 0, "nothing is left");

  /* a press dropped with its call leaves no time behind: the next one waits on its own clock */
  rig(&R, &CFG);
  cmd(&R, '1');
  run(&R, CFG.setup_ms + 100);
  TOOK(&R, "place door|RESULT 1 fail (the call never came up)|end", "the call does not come up");
  CHECK(R.S.presses == 0, "no press is left waiting");
  run(&R, CFG.press_wait_ms);
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  TOOK(&R, "place door|tone 1|RESULT 1 ok", "the next press goes out");

  /* what may wait is counted as the control plane counts it, by the presses and switches: the '3's
   * of a call placed again for a switch are part of that switch */
  StationConfig open = CFG;
  open.audio_at_start = 1;
  rig(&R, &open);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  R.in.keyframe_seen = 1;
  watch(&R, 450);
  R.S.pos = 2; /* the call placed again for the switch below starts with two '3's on the way */
  cmd(&R, 'N');
  for (int i = 0; i < STATION_QUEUE - 2; i++) cmd(&R, '1');
  CHECK(R.S.queued == STATION_QUEUE + 1, "two '3's on the way, the switch and the presses");
  forget(&R);
  cmd(&R, '2');
  TOOK(&R, "", "the last one that fits is taken");
  cmd(&R, '1');
  TOOK(&R, "RESULT 1 fail (too many presses and switches are waiting already)", "one more is refused");

  /* and never more than there is room for: the 's's of a call placed again round a long cycle take
   * the room of the presses */
  StationConfig wide = open;
  wide.cam_cycle = 60;
  rig(&R, &wide);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  R.in.keyframe_seen = 1;
  watch(&R, 450);
  R.S.pos = 58; /* the call placed again starts with 58 's' and the '3' */
  cmd(&R, 'N');
  CHECK(R.S.again && R.S.queued == 59, "the switch's way takes 59 places");
  forget(&R);
  for (int i = 0; i < 10; i++) cmd(&R, '1');
  CHECK(times(&R, "RESULT 1 fail (too many presses and switches are waiting already)") == 5, "5 presses fit beside it, 5 do not");
  CHECK(R.S.queued == (int)sizeof R.S.queue && R.S.presses == 5, "the queue is full, and no further");
}

TEST(call_refused) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, '1');
  cmd(&R, '2');
  TOOK(&R, "place door", "the call");
  ended(&R);
  TOOK(&R, "RESULT 1 fail (the station ended the call)|RESULT 2 fail (the station ended the call)|end", "a refused call fails every press that waited for it, and says why");
  run(&R, 30000);
  TOOK(&R, "", "and nothing is tried again: a door is not opened late");
  cmd(&R, '2');
  media(&R);
  run(&R, 1000);
  TOOK(&R, "place door|tone 2|RESULT 2 ok", "the next call sends its own press and none from before");
}

TEST(call_never_up) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, '1');
  run(&R, CFG.setup_ms);
  TOOK(&R, "place door", "the call may take its time");
  run(&R, 100);
  TOOK(&R, "RESULT 1 fail (the call never came up)|end", "a call that does not come up fails the press and is given up");
}

TEST(call_not_placed) {
  Rig R;
  rig(&R, &CFG);
  R.place_ok = 0;
  cmd(&R, '1');
  TOOK(&R, "place door|RESULT 1 fail (the station call could not be placed)", "a call that cannot be placed fails the press at once");
  CHECK(R.S.phase == ST_CALL_NONE, "no call is assumed");
}

TEST(tone_not_sent) {
  Rig R;
  rig(&R, &CFG);
  R.tone_rc = -1;
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  TOOK(&R, "place door|tone 1|RESULT 1 fail (DTMF not sent)", "a tone the call does not take is a failed press");

  /* the open-audio digit the call does not take leaves the audio shut, and is tried again on that
   * call: it never went out, so nothing goes out twice */
  StationConfig c = CFG;
  c.audio_at_start = 1;
  rig(&R, &c);
  R.tone_rc = -1;
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  run(&R, 50);
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok|tone 4", "the camera's '4', which the call does not take");
  CHECK(R.S.audio == ST_AUDIO_CLOSED, "the audio is not counted as open");
  CHECK(strstr(R.last_log, "FAILED; tried again") != NULL, "the log says so");
  run(&R, c.audio_retry_ms - 100);
  TOOK(&R, "", "not before the pause is over");
  run(&R, 100);
  TOOK(&R, "tone 4", "then once more");
  R.tone_rc = 0;
  run(&R, c.audio_retry_ms);
  TOOK(&R, "tone 4", "and again, and this one is taken");
  CHECK(R.S.audio == ST_AUDIO_OPEN, "the audio is open from there");
  run(&R, 5000);
  TOOK(&R, "", "and that is the last");
  /* ...and a '3' on a call whose '4' was not taken goes out as a tone: the station takes it */
  rig(&R, &c);
  R.tone_rc = -1;
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  run(&R, 50);
  forget(&R);
  R.tone_rc = 0;
  cmd(&R, 'N');
  run(&R, c.switch_gap_ms);
  TOOK(&R, "tone 3|RESULT N ok", "the switch is a '3' on this call, not a call placed again");
}

TEST(hang_up) {
  Rig R;
  rig(&R, &CFG);
  door_call_up(&R);
  run(&R, 500);
  cmd(&R, 'H');
  run(&R, 50);
  TOOK(&R, "end", "H ends the call that is up");
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  run(&R, CFG.keepalive_ms - 100);
  TOOK(&R, "place door|tone 1|RESULT 1 ok", "the next call is kept for its keep-alive: the hang-up was the last call's");
  run(&R, 200);
  TOOK(&R, "end", "and ends on it");

  rig(&R, &CFG);
  door_call_up(&R);
  cmd(&R, 'H');
  run(&R, 250);
  TOOK(&R, "", "right after a tone, H waits until the tone is out");
  run(&R, 100);
  TOOK(&R, "end", "and ends the call then");

  rig(&R, &CFG);
  cmd(&R, '1');
  cmd(&R, 'H');
  run(&R, 300);
  TOOK(&R, "place door", "H during the set-up of a call that a press waits for: the press first");
  media(&R);
  run(&R, 50);
  TOOK(&R, "tone 1|RESULT 1 ok", "the press goes out");
  run(&R, 350);
  TOOK(&R, "end", "then the call ends, without the keep-alive");

  /* H on a call whose audio was about to be opened for a clip: no '4' goes out on the way */
  rig(&R, &CFG);
  cmd(&R, 'T');
  media(&R);
  cmd(&R, 'H');
  run(&R, 100);
  TOOK(&R, "place door|end", "an announcement given up before its audio was opened sends no '4'");

  /* ...nor the '4' of the entrance's sound, on a camera call that is hung up before it came up */
  StationConfig snd = CFG;
  snd.audio_at_start = 1;
  rig(&R, &snd);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, '2');
  cmd(&R, 'H');
  media(&R);
  run(&R, 50);
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok|publish -|CAMERA end|tone 2|RESULT 2 ok",
       "the press that waited for the call goes out on it, and nothing else");
  run(&R, snd.tone_gap_ms);
  TOOK(&R, "end", "then it is hung up");

  rig(&R, &CFG);
  cmd(&R, 'H');
  run(&R, 200);
  TOOK(&R, "", "H with no call does nothing");
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  run(&R, 1000);
  TOOK(&R, "place door|tone 1|RESULT 1 ok", "...and does not hang up the next call");
}

/* ---- the pre-warm ----------------------------------------------------------------------------- */

TEST(prewarm) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, 'W');
  TOOK(&R, "place camera", "with video on the pre-warm is the camera call");
  media(&R);
  run(&R, CFG.prewarm_hold_ms - 100);
  TOOK(&R, "", "no tone, and held for the press");
  cmd(&R, 'W');
  TOOK(&R, "", "a second pre-warm places nothing");
  cmd(&R, '1');
  TOOK(&R, "tone 1|RESULT 1 ok", "the press rides it, at once");
  run(&R, CFG.prewarm_hold_ms);
  TOOK(&R, "", "the second pre-warm holds it on");
  run(&R, 200);
  TOOK(&R, "end", "then it ends");

  StationConfig c = CFG;
  c.video = 0;
  rig(&R, &c);
  cmd(&R, 'W');
  TOOK(&R, "place door", "with video off it is the door call");
  media(&R);
  run(&R, CFG.prewarm_hold_ms + 100);
  TOOK(&R, "end", "a pre-warm nobody uses ends after its hold");

  c.audio_at_start = 1;
  c.video = 1;
  rig(&R, &c);
  cmd(&R, 'W');
  media(&R);
  run(&R, 500);
  TOOK(&R, "place camera", "a pre-warm does not open the audio, whatever the option: a '4' would end the '3's");

  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "the ring is held");
  cmd(&R, 'W');
  TOOK(&R, "RING held", "a pre-warm during a ring leaves the ring alone: answering would stop the phones");
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "answer|tone 1|RESULT 1 ok|end|RING gone", "and holds nothing: the ring a press then answers ends on its keep-alive");

  /* the hold is of the call it was asked for */
  rig(&R, &CFG);
  cmd(&R, 'W');
  media(&R);
  run(&R, 1000);
  ended(&R);
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  TOOK(&R, "place camera|end|place door|tone 1|RESULT 1 ok", "the station ended the pre-warmed call; a press places another");
  run(&R, CFG.keepalive_ms);
  TOOK(&R, "", "which is kept for its keep-alive");
  run(&R, 100);
  TOOK(&R, "end", "and not for what was left of the hold of the call before");
}

/* ---- the ring --------------------------------------------------------------------------------- */

TEST(ring_held) {
  Rig R;
  rig(&R, &CFG);
  CHECK(ring(&R) == 1, "a ring is held");
  TOOK(&R, "RING held", "and reported");
  CHECK(ring(&R) == 0, "a second ring is to be declined");
  TOOK(&R, "", "without a word");
  ring_over(&R);
  TOOK(&R, "RING gone", "the ring's end is reported");
  ring_over(&R);
  TOOK(&R, "", "once");

  StationConfig c = CFG;
  c.hold_rings = 0;
  rig(&R, &c);
  CHECK(ring(&R) == 0, "rings are declined when they are not to be held");
}

TEST(ring_answered_by_a_press) {
  Rig R;
  rig(&R, &CFG);
  ring(&R);
  cmd(&R, '1');
  TOOK(&R, "RING held|answer", "a press during a ring answers the ring: the station takes no call while it rings");
  media(&R);
  run(&R, 50);
  TOOK(&R, "tone 1|RESULT 1 ok", "the tone goes out on it");
  cmd(&R, 'T');
  run(&R, 400);
  TOOK(&R, "", "an answered ring has its audio open: no '4' for an announcement on it");
  CHECK(R.S.audio == ST_AUDIO_OPEN, "its audio counts as open");
  ended(&R);
  TOOK(&R, "end|RING gone", "its end is the ring's end");

  rig(&R, &CFG);
  ring(&R);
  R.answer_rc = 0;
  cmd(&R, '1');
  TOOK(&R, "RING held|answer|RING gone|place door", "a ring that cannot be answered is given up, said so, and the call placed instead");
  CHECK(!R.S.ring, "the ring is not held any more");

  rig(&R, &CFG);
  ring(&R);
  R.answer_rc = -1;
  cmd(&R, '2');
  TOOK(&R, "RING held|answer|place door", "a ring that has just ended: the call is placed");
  ring_over(&R);
  TOOK(&R, "RING gone", "and its end reported when it comes");

  rig(&R, &CFG);
  ring(&R);
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "RING held|answer|tone 1|RESULT 1 ok|end|RING gone", "hung up here, the answered ring is reported gone");
}

/* ---- the camera ------------------------------------------------------------------------------- */

TEST(camera_call) {
  Rig R;
  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok", "V places the camera call and says where the picture goes");
  media(&R);
  CHECK(R.expects == 1, "the picture is expected from the call's media on");
  run(&R, 2000);
  TOOK(&R, "", "no picture yet");
  CHECK(R.keyframes >= 2 && R.keyframes <= 3, "a keyframe is asked for about once a second meanwhile");
  R.in.keyframe_seen = 1;
  run(&R, 50);
  TOOK(&R, "CAMERA live", "the first keyframe is reported");
  int asked = R.keyframes;
  watch(&R, 30000);
  TOOK(&R, "", "a watched camera keeps its call");
  CHECK(R.keyframes == asked, "and no more keyframes are asked for");
  unwatched(&R, CFG.idle_ms - 100);
  TOOK(&R, "", "a viewer may be away for a moment");
  unwatched(&R, 100);
  TOOK(&R, "publish -|CAMERA end", "with no viewer for the idle time the picture stops");
  run(&R, CFG.keepalive_ms);
  TOOK(&R, "", "the call stays for the keep-alive (a viewer who comes straight back rides it)");
  run(&R, 100);
  TOOK(&R, "end", "then it ends");
}

TEST(camera_comes_back) {
  Rig R;
  rig(&R, &CFG);
  camera_live(&R);
  unwatched(&R, CFG.idle_ms + 100);
  TOOK(&R, "publish -|CAMERA end", "the viewer left");
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "a viewer who comes back within the keep-alive gets the call that is up");
  CHECK(R.keyframes > 0, "and a keyframe is asked for at once, for its picture");
  R.in.keyframe_seen = 1;
  watch(&R, 50);
  TOOK(&R, "CAMERA live", "which is reported as a new picture");

  /* the station restarts the media of a call that is up: a new picture, on the same panel */
  rig(&R, &CFG);
  camera_live(&R);
  watch(&R, CFG.switch_gap_ms);
  cmd(&R, 'N');
  TOOK(&R, "tone 3|RESULT N ok", "the second panel");
  media(&R);
  CHECK(R.S.pos == 1, "media running again does not put the call back on the first panel");
  CHECK(R.expects == 2, "but its picture is expected anew");
  R.in.keyframe_seen = 1;
  watch(&R, 50);
  TOOK(&R, "CAMERA live", "and reported at its first keyframe");

  /* ...and while that picture has not started, the viewer of the one before has not left */
  rig(&R, &CFG);
  camera_live(&R);
  watch(&R, 500);
  media(&R);
  forget(&R);
  unwatched(&R, CFG.idle_ms + 500);
  TOOK(&R, "", "a picture that starts anew is waited for: nobody is said to have left before it is there");
  R.in.keyframe_seen = 1;
  run(&R, 50);
  TOOK(&R, "CAMERA live", "(it starts)");
  unwatched(&R, CFG.idle_ms - 100);
  TOOK(&R, "", "from its first keyframe the viewer has the idle time");
  unwatched(&R, 100);
  TOOK(&R, "publish -|CAMERA end", "and is taken for gone at its end");
}

TEST(camera_no_keyframe) {
  Rig R;
  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  forget(&R);
  run(&R, CFG.keyframe_ms - 100);
  TOOK(&R, "", "the picture may take its time");
  run(&R, 200);
  TOOK(&R, "end|publish -|CAMERA end", "a camera call without a keyframe is ended: go2rtc starts over");

  /* ...but not under a press that waits for it: then only the camera stops */
  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  run(&R, CFG.keyframe_ms - 1000);
  cmd(&R, 'N');
  cmd(&R, '1');
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok|tone 3|RESULT N ok", "a switch, and a press that waits for its pause");
  run(&R, 1100);
  TOOK(&R, "publish -|CAMERA end", "no picture came: the camera is given up, the call is left to the press");
  run(&R, CFG.swap_pause_ms - 1100);
  TOOK(&R, "tone 1|RESULT 1 ok", "which goes out when the pause is over");
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "end", "then the call ends on its keep-alive");

  /* ...nor on a tone that is still going out */
  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  run(&R, CFG.keyframe_ms - 100);
  cmd(&R, '1');
  forget(&R);
  run(&R, 200);
  TOOK(&R, "publish -|CAMERA end", "a press made as the wait for the picture runs out is not cut off");
  run(&R, CFG.keepalive_ms);
  TOOK(&R, "end", "the call ends on its keep-alive");

  /* ...nor under an announcement, waited for or playing */
  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  run(&R, CFG.keyframe_ms - 1000);
  cmd(&R, 'T');
  run(&R, 2000);
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok|tone 4|publish -|CAMERA end", "the clip is still to come: the call is left to it");
  R.in.talk_active = 1;
  run(&R, 5000);
  TOOK(&R, "", "and while it plays");
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "end", "after it, the keep-alive");

  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  cmd(&R, 'T');
  run(&R, 1000);
  R.in.talk_active = 1;
  forget(&R);
  run(&R, CFG.keyframe_ms);
  TOOK(&R, "publish -|CAMERA end", "a clip that plays as the wait runs out is not cut either");

  /* ...nor while the viewer's voice is heard on it */
  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  cmd(&R, 'M');
  run(&R, 1000);
  R.in.mic_active = 1;
  forget(&R);
  run(&R, CFG.keyframe_ms);
  TOOK(&R, "publish -|CAMERA end", "the voice keeps the call");
  R.in.mic_active = 0;
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "end", "until it has stopped");

  /* on a call that was not placed for the camera, only the camera is given up */
  StationConfig c = CFG;
  c.video = 0;
  rig(&R, &c);
  cmd(&R, 'W');
  media(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "place door|publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "a door call that carries a picture shows it");
  run(&R, c.keyframe_ms + 100);
  TOOK(&R, "publish -|CAMERA end", "with no keyframe the camera stops, and the call is left to what holds it");
  run(&R, c.prewarm_hold_ms - c.keyframe_ms);
  TOOK(&R, "end", "here the pre-warm's hold");

  /* ...and such a call is not held for the picture: it ends on its keep-alive, the picture with it
   * (the viewer's next try then gets a camera call) */
  rig(&R, &CFG);
  door_call_up(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  forget(&R);
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "end|publish -|CAMERA end", "a door call the camera took over ends on its keep-alive when no picture has come");
}

TEST(camera_on_a_sound_only_call) {
  const StationConfig c = CFG;
  Rig R;
  rig(&R, &c);
  R.call_video = 0; /* a phase-B door call carries sound only */
  door_call_up(&R);
  run(&R, 400);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|end|CAMERA ok", "the sound-only call ends for the camera's own");
  CHECK(R.S.phase == ST_CALL_NONE && R.S.again, "which is due");
  run(&R, 1000);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "asked again meanwhile, no call is placed inside the station's pause");
  CHECK(R.S.phase == ST_CALL_NONE && R.S.again, "it is due still");
  run(&R, c.redial_delay_ms - 1100);
  TOOK(&R, "", "the station needs a pause between two calls");
  run(&R, 100);
  TOOK(&R, "place camera", "then the camera call is placed");
  ended(&R);
  TOOK(&R, "end", "declined (the station still letting go of the line): not the camera's end");
  run(&R, 2 * c.redial_delay_ms - 100);
  TOOK(&R, "", "a longer pause");
  run(&R, 100);
  TOOK(&R, "place camera", "and it is placed again");
  media(&R);
  R.in.keyframe_seen = 1;
  watch(&R, 50);
  TOOK(&R, "CAMERA live", "and shows");

  /* a press whose tone is still going out is not cut off: the call ends on its keep-alive */
  rig(&R, &c);
  R.call_video = 0;
  door_call_up(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "right after a press the call is left alone");
  CHECK(R.S.camera == ST_CAM_WAITING, "the camera waits for its call");
  run(&R, c.keepalive_ms);
  TOOK(&R, "", "for its keep-alive");
  run(&R, 100);
  TOOK(&R, "end", "then it ends");
  run(&R, c.redial_delay_ms);
  TOOK(&R, "place camera", "and the camera call follows");

  /* ...nor one that still waits for that call to come up */
  rig(&R, &c);
  R.call_video = 0;
  cmd(&R, '1');
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "place door|publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "the door call is left to come up");
  media(&R);
  run(&R, 50);
  TOOK(&R, "tone 1|RESULT 1 ok", "its press goes out on it");
  run(&R, c.keepalive_ms + 100);
  run(&R, c.redial_delay_ms);
  TOOK(&R, "end|place camera", "then the camera call");

  /* an announcement on the sound-only call finishes first */
  rig(&R, &c);
  R.call_video = 0;
  cmd(&R, 'T');
  media(&R);
  run(&R, 50);
  TOOK(&R, "place door|tone 4", "the announcement's call, its audio opened");
  R.in.talk_active = 1;
  run(&R, 1000);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "the camera is taken, and the call left to the clip");
  run(&R, c.keyframe_ms + 5000);
  TOOK(&R, "", "a camera that waits for its call is not given up for want of a picture");
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  run(&R, c.keepalive_ms + 100);
  TOOK(&R, "end", "after the clip and the keep-alive the call ends");
  run(&R, c.redial_delay_ms);
  TOOK(&R, "place camera", "and the camera call follows");

  /* ...and one that has just finished is no use of the call any more: what the media threads say
   * is looked at when the camera is asked for, not remembered from the round before */
  rig(&R, &c);
  R.call_video = 0;
  cmd(&R, 'T');
  media(&R);
  run(&R, 50);
  R.in.talk_active = 1;
  run(&R, 1000);
  forget(&R);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|end|CAMERA ok", "a clip that has just ended does not hold the call");

  /* ...asked for while that call is still set up: no picture is expected of it */
  rig(&R, &c);
  R.call_video = 0;
  cmd(&R, 'T');
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  run(&R, 50);
  TOOK(&R, "place door|publish rtsp://127.0.0.1:8554/cam|CAMERA ok|tone 4", "the announcement's call comes up under the waiting camera");
  CHECK(R.expects == 0 && R.S.camera == ST_CAM_WAITING, "no picture is expected of the sound-only call");

  /* a switch asked for on the sound-only call, after the clip, is made on the camera call */
  R.in.talk_active = 1;
  run(&R, 1000);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  run(&R, 400);
  cmd(&R, 'N');
  TOOK(&R, "end", "the call ends at once for it");
  run(&R, c.redial_delay_ms);
  media(&R);
  run(&R, c.switch_gap_ms);
  TOOK(&R, "place camera|tone 3|RESULT N ok", "the camera call gets the '3', and the switch its answer");

  /* ...also with that call's audio closed: a '3' on it would change a picture that nobody is shown */
  rig(&R, &c);
  R.call_video = 0;
  door_call_up(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'N');
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "the camera waits behind the press's tone, and the switch with it");
  run(&R, c.tone_gap_ms - 50);
  TOOK(&R, "", "no '3' goes out on the sound-only call");
  run(&R, 50);
  TOOK(&R, "end", "when the tone is out the call ends for the camera's own");
  run(&R, c.redial_delay_ms);
  media(&R);
  run(&R, c.switch_gap_ms);
  TOOK(&R, "place camera|tone 3|RESULT N ok", "on which the switch is made");

  /* ...and one asked for while an announcement has the sound-only call is refused: the call cannot
   * be ended for it */
  rig(&R, &c);
  R.call_video = 0;
  cmd(&R, 'T');
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'N');
  media(&R);
  run(&R, 100);
  TOOK(&R, "place door|publish rtsp://127.0.0.1:8554/cam|CAMERA ok|RESULT N fail (an announcement has this call)|tone 4",
       "the switch fails, and the clip's audio is opened");

  /* the station refuses the sound-only call that a press and the camera wait for: the press fails
   * with its call, and the camera's own follows */
  rig(&R, &c);
  R.call_video = 0;
  cmd(&R, '1');
  view(&R, "rtsp://127.0.0.1:8554/cam");
  forget(&R);
  ended(&R);
  TOOK(&R, "RESULT 1 fail (the station ended the call)|end", "a press is not carried over to a call it was not made for");
  run(&R, c.redial_delay_ms);
  TOOK(&R, "place camera", "the camera's call follows");

  /* the helper is told to stop while the camera waits for its call */
  rig(&R, &c);
  R.call_video = 0;
  door_call_up(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  forget(&R);
  station_stop(&R.S, R.now);
  TOOK(&R, "publish -|CAMERA end|end", "the camera is told, and its call is not due any more");
  CHECK(!R.S.again, "none is");

  /* ...and while the station rings, a phase-B camera cannot be had */
  rig(&R, &c);
  R.call_video = 0;
  door_call_up(&R);
  run(&R, 400);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  forget(&R);
  ring(&R);
  forget(&R);
  run(&R, c.redial_delay_ms + 100);
  TOOK(&R, "publish -|CAMERA fail the station is ringing", "no call is placed into a ring, and the camera answers none: said at once");
  R.ring_video = 0; /* a phase-B station's ring carries sound only */
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|publish -|CAMERA fail no video on the ring call", "asked again, there is no picture to show of it");
  run(&R, 10000);
  TOOK(&R, "", "and nothing is placed while it rings");
}

TEST(camera_on_a_ring) {
  Rig R;
  rig(&R, &CFG);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "RING held|publish rtsp://127.0.0.1:8554/cam|show|CAMERA ok", "the ring is shown without answering it");
  CHECK(R.S.ring && R.S.phase == ST_CALL_NONE, "it still rings");
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "a viewer who comes again gets it without a second early media");
  watch(&R, 3000);
  TOOK(&R, "", "watched, it stays");
  ring_over(&R);
  TOOK(&R, "publish -|CAMERA end|RING gone", "the ring's end is the picture's end");

  rig(&R, &CFG);
  ring(&R);
  R.ring_video = 0;
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "RING held|publish rtsp://127.0.0.1:8554/cam|publish -|CAMERA fail no video on the ring call",
       "a ring that offers no picture is not shown");

  /* a ring held beside a call that is up: the camera is that call's, whatever the ring offers */
  rig(&R, &CFG);
  camera_live(&R);
  CHECK(ring(&R), "(a ring is held while the call is up)");
  TOOK(&R, "RING held", "(said)");
  R.ring_video = 0;
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "a viewer who comes back gets the call's picture, not the ring's none");
  R.ring_video = 1;
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "nor the ring's picture");
  CHECK(R.S.ring && !R.S.ring_early && !R.S.cam_on_ring, "the ring stays held, and untouched");
  rig(&R, &CFG);
  ring(&R);
  R.show_ok = 0;
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "RING held|publish rtsp://127.0.0.1:8554/cam|show|publish -|CAMERA fail early media refused", "nor one that refuses");

  /* shown, then answered by a press: the picture goes on, on the call the ring has become */
  rig(&R, &CFG);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  TOOK(&R, "RING held|publish rtsp://127.0.0.1:8554/cam|show|CAMERA ok|answer|tone 1|RESULT 1 ok", "the ring answered under the camera");
  CHECK(R.S.camera == ST_CAM_ON && R.expects == 1, "the camera stays on and expects the call's picture");

  /* a ring that the camera does not show ends without touching the camera */
  rig(&R, &CFG);
  camera_live(&R);
  ring(&R);
  ring_over(&R);
  TOOK(&R, "RING held|RING gone", "another call's picture is not ended by a ring's end");
  CHECK(R.S.camera == ST_CAM_LIVE, "the camera is live still");

  /* ...nor a camera that is between the two calls of a switch */
  camera_live_with_sound(&R);
  cmd(&R, 'N');
  watch(&R, 50);
  ring(&R);
  ring_over(&R);
  TOOK(&R, "end|RING held|RING gone", "the ring comes and goes while the call is being placed again");
  CHECK(R.S.camera == ST_CAM_LIVE, "the camera waits for that call");
  watch(&R, g_sound.redial_delay_ms);
  TOOK(&R, "place camera", "which is placed when the ring is gone");

  /* ...but a ring that is still there when that call is due is not answered for it: that would stop
   * the phones for a picture, and end the visitor's call for the switch */
  camera_live_with_sound(&R);
  cmd(&R, 'N');
  cmd(&R, '1');
  cmd(&R, 'M');
  watch(&R, 50);
  ring(&R);
  forget(&R);
  watch(&R, g_sound.redial_delay_ms);
  TOOK(&R, "RESULT N fail (the station is ringing)|RESULT 1 fail (the station is ringing)|publish -|CAMERA fail the station is ringing",
       "no call is placed into a ring: the switch, the press that waited and the camera are told");
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|show|CAMERA ok", "the viewer who asks again is shown the ring, unanswered");
  watch(&R, 10000);
  TOOK(&R, "", "and no call is placed while it rings");
  cmd(&R, '1');
  media(&R);
  watch(&R, 1000);
  TOOK(&R, "answer|tone 1|RESULT 1 ok", "a press then answers it, and its audio is not opened anew for the microphone of the call before");

  /* a viewer who comes while both is so is shown the ring at once, and keeps it */
  camera_live_with_sound(&R);
  cmd(&R, 'N');
  watch(&R, 50);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  forget(&R);
  watch(&R, g_sound.redial_delay_ms);
  TOOK(&R, "RESULT N fail (the station is ringing)", "the switch fails when its call is due");
  CHECK(R.S.camera != ST_CAM_OFF && R.S.cam_on_ring, "the camera that shows the ring is left alone");
}

TEST(camera_errors) {
  Rig R;
  /* (not an error:) what was last known of a viewer is of the request before */
  rig(&R, &CFG);
  R.in.drained_ms_ago = 60000;
  view(&R, "rtsp://127.0.0.1:8554/cam");
  run(&R, 1000);
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok", "a camera that is asked for has no viewer who left long ago");

  rig(&R, &CFG);
  view(&R, "");
  TOOK(&R, "publish -|CAMERA fail no stream address given", "V without an address");
  view(&R, NULL);
  TOOK(&R, "publish -|CAMERA fail no stream address given", "V alone");
  R.place_ok = 0;
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|publish -|CAMERA fail the station call could not be placed",
       "a camera call that cannot be placed");
  CHECK(R.S.camera == ST_CAM_OFF, "the camera is off");
}

TEST(camera_call_ends) {
  Rig R;
  rig(&R, &CFG);
  camera_live(&R);
  ended(&R);
  TOOK(&R, "end|publish -|CAMERA end", "the station ending the call ends the picture");
  rig(&R, &CFG);
  camera_live(&R);
  cmd(&R, 'H');
  TOOK(&R, "publish -|CAMERA end", "H stops the camera at once");
  run(&R, 50);
  TOOK(&R, "end", "and ends the call");
}

TEST(lost_packets) {
  Rig R;
  rig(&R, &CFG);
  camera_live(&R);
  int asked = R.keyframes;
  R.in.want_keyframe = 1;
  watch(&R, 3000);
  CHECK(R.keyframes - asked == 3, "while the relay holds the picture back a keyframe is asked for once a second");
  R.in.want_keyframe = 0;
  asked = R.keyframes;
  watch(&R, 3000);
  CHECK(R.keyframes == asked, "and no longer when it has one");
}

/* ---- next camera ------------------------------------------------------------------------------ */

TEST(next_camera_live) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, 'N');
  TOOK(&R, "RESULT N fail (no call up)", "N with no call");
  camera_live(&R);
  cmd(&R, 'N');
  watch(&R, CFG.switch_gap_ms - 100);
  TOOK(&R, "", "a call takes no '3' in its first moments: the switch waits");
  watch(&R, 50);
  TOOK(&R, "tone 3|RESULT N ok", "on a call whose audio is closed a switch is one '3'");
  CHECK(R.S.pos == 1, "the station shows the next panel");
  int asked = R.keyframes;
  watch(&R, 1000);
  CHECK(R.keyframes > asked, "keyframes are asked for after it: the new panel's first frames may not be one");
  /* the app's 3 s after a '3': no door, no gate, no further '3'; and all in the order they were asked for */
  cmd(&R, '1');
  cmd(&R, 'N');
  cmd(&R, '2');
  watch(&R, CFG.swap_pause_ms - 1100);
  TOOK(&R, "", "a press, a further switch and another press inside the pause wait");
  watch(&R, 150);
  TOOK(&R, "tone 1|RESULT 1 ok", "when the pause ends the first press goes out: it was made for the entrance shown then");
  watch(&R, CFG.tone_gap_ms - 100);
  TOOK(&R, "", "the switch after it, one tone at a time");
  watch(&R, 100);
  TOOK(&R, "tone 3|RESULT N ok", "there");
  CHECK(R.S.pos == 2, "two panels on");
  watch(&R, CFG.swap_pause_ms - 100);
  TOOK(&R, "", "the second press waits for that '3''s own pause");
  watch(&R, 100);
  TOOK(&R, "tone 2|RESULT 2 ok", "and goes out then, to the entrance now shown");

  /* with nobody watching, the keep-alive leaves the call to the press that waits for the pause */
  rig(&R, &CFG);
  door_call_up(&R);
  run(&R, CFG.switch_gap_ms);
  cmd(&R, 'N');
  cmd(&R, '2');
  TOOK(&R, "tone 3|RESULT N ok", "a switch on a door call, and a press in its pause");
  run(&R, CFG.keepalive_ms + 500);
  TOOK(&R, "", "the keep-alive is over, the pause is not: the call stays for the press");
  run(&R, CFG.swap_pause_ms - CFG.keepalive_ms - 500);
  TOOK(&R, "tone 2|RESULT 2 ok", "which goes out when the pause ends");
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "end", "then the keep-alive counts");

  /* ...and to a switch that is not done */
  StationConfig k = CFG;
  k.keepalive_ms = 500;
  rig(&R, &k);
  door_call_up(&R);
  cmd(&R, 'N');
  run(&R, k.switch_gap_ms - 100);
  TOOK(&R, "", "a switch that waits for its moment holds the call past the keep-alive");
  run(&R, 50);
  TOOK(&R, "tone 3|RESULT N ok", "and goes out");
  run(&R, k.keepalive_ms + 100);
  TOOK(&R, "end", "the call ends after the switch");

  /* a '3' is a tone like the others: it waits until the one before it is out */
  rig(&R, &CFG);
  door_call_up(&R);
  run(&R, CFG.switch_gap_ms);
  cmd(&R, '2');
  cmd(&R, 'N');
  TOOK(&R, "tone 2|RESULT 2 ok", "a press and a switch in one moment: the press goes out");
  run(&R, CFG.tone_gap_ms - 50);
  TOOK(&R, "", "the '3' waits for its tone to be out");
  run(&R, 50);
  TOOK(&R, "tone 3|RESULT N ok", "and follows it");

  /* a '3' the call does not take is a failed switch */
  rig(&R, &CFG);
  door_call_up(&R);
  run(&R, CFG.switch_gap_ms);
  R.tone_rc = -1;
  cmd(&R, 'N');
  TOOK(&R, "tone 3|RESULT N fail (DTMF not sent)", "a '3' that is not taken");
  CHECK(R.S.pos == 0, "the station shows what it showed");
  R.tone_rc = 0;
  cmd(&R, '1');
  TOOK(&R, "", "a press right after it waits for the time a tone takes");
  run(&R, CFG.tone_gap_ms);
  TOOK(&R, "tone 1|RESULT 1 ok", "and not for the pause after a '3': none went out");
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "end", "nothing of the switch is left in the queue to hold the call");

  /* more switches than can wait */
  rig(&R, &CFG);
  cmd(&R, 'W');
  for (int i = 0; i < STATION_QUEUE + 1; i++) cmd(&R, 'N');
  TOOK(&R, "place camera|RESULT N fail (too many presses and switches are waiting already)", "the switch that finds the queue full fails at once");
}

TEST(next_camera_during_setup) {
  Rig R;
  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'N');
  cmd(&R, 'N');
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok", "switches asked for during the set-up wait for the media");
  media(&R);
  run(&R, CFG.switch_gap_ms - 100);
  TOOK(&R, "", "the first '3' after a gap");
  run(&R, 100);
  TOOK(&R, "tone 3|RESULT N ok", "the first, answered as it goes out");
  run(&R, CFG.swap_pause_ms - 50);
  TOOK(&R, "", "the second waits for the pause of the first");
  run(&R, 50);
  TOOK(&R, "tone 3|RESULT N ok", "and goes out then");
  CHECK(R.S.pos == 2, "two panels on");

  /* a press made while the '3's go out waits for them: it is for the entrance the switch shows */
  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'N');
  media(&R);
  forget(&R);
  run(&R, 200);
  cmd(&R, '1');
  TOOK(&R, "", "the press waits");
  run(&R, CFG.switch_gap_ms);
  TOOK(&R, "tone 3|RESULT N ok", "the '3' first");
  run(&R, CFG.swap_pause_ms - 300);
  TOOK(&R, "", "the press not before the pause that follows a '3' is over");
  run(&R, 100);
  TOOK(&R, "tone 1|RESULT 1 ok", "then it goes out");

  /* ...and one made before the switch goes out before it: it was for the entrance a call starts on */
  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, '2');
  cmd(&R, 'N');
  media(&R);
  forget(&R);
  run(&R, 50);
  TOOK(&R, "tone 2|RESULT 2 ok", "the press at the media");
  run(&R, CFG.switch_gap_ms - 100);
  TOOK(&R, "", "the '3' after the first moments of the call");
  run(&R, 50);
  TOOK(&R, "tone 3|RESULT N ok", "there");

  /* ...and are not left over when the call is hung up or never comes */
  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'N');
  cmd(&R, 'H');
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok|RESULT N fail (hung up)|publish -|CAMERA end",
       "H answers a switch that waits for the call");
  run(&R, 50);
  TOOK(&R, "end", "and ends the call");
  cmd(&R, '1');
  media(&R);
  run(&R, 5000);
  TOOK(&R, "place door|tone 1|RESULT 1 ok|end", "the next call gets no '3' from before");

  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'N');
  forget(&R);
  run(&R, CFG.setup_ms + 100);
  TOOK(&R, "RESULT N fail (the call never came up)|end|publish -|CAMERA end", "a call that does not come up fails the switch that waited for it");
}

TEST(next_camera_redial) {
  Rig R;
  camera_live_with_sound(&R); /* the entrance's sound on every camera call: its audio is open */
  const StationConfig c = g_sound;
  cmd(&R, 'N');
  watch(&R, 50);
  TOOK(&R, "end", "with the audio open the station ignores a '3': the call ends, to be placed again");
  CHECK(R.S.camera == ST_CAM_LIVE, "the camera stays on: the stream to the viewer belongs to no call");
  cmd(&R, '1');
  TOOK(&R, "", "a press meanwhile waits for the call that is coming");
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "a viewer who comes meanwhile gets that call too: none is placed inside the pause");
  watch(&R, c.redial_delay_ms - 100);
  TOOK(&R, "", "the station needs its pause");
  watch(&R, 100);
  TOOK(&R, "place camera", "the call again");
  media(&R);
  watch(&R, c.switch_gap_ms - 100);
  TOOK(&R, "", "its audio stays closed for the '3'");
  watch(&R, 100);
  TOOK(&R, "tone 3|RESULT N ok", "the '3', and the switch's answer");
  R.in.keyframe_seen = 1;
  watch(&R, c.switch_gap_ms - 50);
  TOOK(&R, "CAMERA live", "the new call's picture is a new one");
  watch(&R, 50);
  TOOK(&R, "tone 4", "and only a moment after the '3' the audio is opened again");
  watch(&R, c.swap_pause_ms - c.switch_gap_ms);
  TOOK(&R, "tone 1|RESULT 1 ok", "the press after the '3''s pause");
  CHECK(R.S.pos == 1, "on the second panel");

  /* the next switch needs two '3's on the new call, the fourth none: the station is back on its first panel */
  watch(&R, 400);
  cmd(&R, 'N');
  watch(&R, 50 + c.redial_delay_ms);
  media(&R);
  watch(&R, c.switch_gap_ms + c.swap_pause_ms + c.switch_gap_ms);
  TOOK(&R, "end|place camera|tone 3|tone 3|RESULT N ok|tone 4", "two '3's for the third panel");
  CHECK(R.S.pos == 2, "on the third panel");
  watch(&R, 400);
  cmd(&R, 'N');
  watch(&R, 50 + c.redial_delay_ms);
  media(&R);
  watch(&R, c.switch_gap_ms + 2 * c.swap_pause_ms + c.switch_gap_ms);
  TOOK(&R, "end|place camera|tone 3|tone 3|tone 3|RESULT N ok|tone 4", "three for the fourth");
  watch(&R, 400);
  cmd(&R, 'N');
  watch(&R, 50 + c.redial_delay_ms);
  media(&R);
  watch(&R, 400);
  TOOK(&R, "end|place camera|RESULT N ok|tone 4", "and none for the first: a call starts there");
  CHECK(R.S.pos == 0, "on the first panel");

  /* switches asked for while one is under way are added to it: between the calls, and during the '3's */
  camera_live_with_sound(&R);
  cmd(&R, 'N');
  watch(&R, 50);
  cmd(&R, 'N');
  watch(&R, c.redial_delay_ms);
  media(&R);
  watch(&R, c.switch_gap_ms);
  TOOK(&R, "end|place camera|tone 3|RESULT N ok", "the first of two");
  cmd(&R, 'N');
  watch(&R, 2 * c.swap_pause_ms + c.switch_gap_ms - 50);
  TOOK(&R, "tone 3|RESULT N ok|tone 3|RESULT N ok", "three '3's in all, each answered as it goes out, and the audio closed until the last");
  watch(&R, 50);
  TOOK(&R, "tone 4", "then it is opened");
  CHECK(R.S.pos == 3, "on the fourth panel");

  /* the call is not ended on a tone that is still going out */
  camera_live_with_sound(&R);
  cmd(&R, '1');
  cmd(&R, 'N');
  cmd(&R, '2');
  TOOK(&R, "tone 1|RESULT 1 ok", "a press, a switch and another press in one moment: the first press goes out");
  watch(&R, 250);
  TOOK(&R, "", "the call stays up while its tone goes out");
  watch(&R, 50);
  TOOK(&R, "end", "and ends then");
  watch(&R, c.redial_delay_ms);
  media(&R);
  watch(&R, c.switch_gap_ms);
  watch(&R, c.switch_gap_ms);
  TOOK(&R, "place camera|tone 3|RESULT N ok|tone 4", "the switch on the call placed again");
  watch(&R, c.swap_pause_ms - c.switch_gap_ms);
  TOOK(&R, "tone 2|RESULT 2 ok", "the second press came after the switch: it is for the entrance now shown");

  /* the station ends the call just before that: the switch fails with its call, like all that waits */
  camera_live_with_sound(&R);
  cmd(&R, '1');
  cmd(&R, 'N');
  cmd(&R, '2');
  ended(&R);
  TOOK(&R, "tone 1|RESULT 1 ok|RESULT N fail (the station ended the call)|RESULT 2 fail (the station ended the call)|end|publish -|CAMERA end",
       "the call a switch was about to end is ended by the station");
  watch(&R, 10000);
  TOOK(&R, "", "and none is placed for what waited: go2rtc asks for the camera again");

  /* an announcement's open audio is not the next call's: after the switch the audio is as the option says */
  rig(&R, &CFG);
  camera_live(&R);
  cmd(&R, 'T');
  watch(&R, 50);
  R.in.talk_active = 1;
  watch(&R, 1000);
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  watch(&R, 400);
  TOOK(&R, "tone 4", "an announcement on the camera call opened its audio");
  cmd(&R, 'N');
  watch(&R, 50 + CFG.redial_delay_ms);
  media(&R);
  watch(&R, CFG.switch_gap_ms);
  watch(&R, CFG.switch_gap_ms + 500);
  TOOK(&R, "end|place camera|tone 3|RESULT N ok", "the call placed again is switched, and its audio stays closed");

  /* ...and an announcement asked for between the two calls gets its audio on the second */
  rig(&R, &CFG);
  camera_live(&R);
  cmd(&R, 'M');
  watch(&R, 50);
  cmd(&R, 'Q');
  watch(&R, 400);
  TOOK(&R, "tone 4", "the audio was opened for the microphone, since switched off");
  cmd(&R, 'N');
  watch(&R, 50);
  cmd(&R, 'T');
  watch(&R, CFG.redial_delay_ms);
  media(&R);
  watch(&R, CFG.switch_gap_ms);
  watch(&R, CFG.switch_gap_ms);
  TOOK(&R, "end|place camera|tone 3|RESULT N ok|tone 4", "after the '3' the audio is opened for the clip");
  CHECK(R.S.talk_waiting && R.S.talk_until_ms > R.now + CFG.talk_start_ms - 4000, "and the call held for it to start");

  /* the call placed again is a call like any other: when it ends, none follows */
  camera_live_with_sound(&R);
  cmd(&R, 'N');
  watch(&R, 50 + c.redial_delay_ms);
  media(&R);
  watch(&R, 2 * c.switch_gap_ms);
  TOOK(&R, "end|place camera|tone 3|RESULT N ok|tone 4", "a switch, done");
  ended(&R);
  TOOK(&R, "end|publish -|CAMERA end", "the station ends the call: the picture ends");
  run(&R, 20000);
  TOOK(&R, "", "and no call is placed again");

  /* a '3' on the way that is not taken fails its switch, and the rest of it does not go out */
  rig(&R, &CFG);
  camera_live(&R);
  watch(&R, CFG.switch_gap_ms);
  cmd(&R, 'N');
  watch(&R, CFG.swap_pause_ms);
  cmd(&R, 'N');
  watch(&R, CFG.switch_gap_ms);
  cmd(&R, 'M');
  watch(&R, 400);
  TOOK(&R, "tone 3|RESULT N ok|tone 3|RESULT N ok|tone 4", "on the third panel, with the audio open");
  cmd(&R, 'N');
  cmd(&R, '2');
  watch(&R, 50 + CFG.redial_delay_ms);
  media(&R);
  R.tone_rc = -1;
  watch(&R, CFG.switch_gap_ms);
  TOOK(&R, "end|place camera|tone 3|RESULT N fail (DTMF not sent)", "the first of its three '3's is not taken: the switch fails");
  R.tone_rc = 0;
  watch(&R, 2 * CFG.tone_gap_ms);
  TOOK(&R, "tone 4|tone 2|RESULT 2 ok", "then the audio for the microphone and the press behind it");
  watch(&R, 2 * CFG.swap_pause_ms);
  TOOK(&R, "", "and none of the '3's that were to follow");

  /* a switch that needs more '3's on the new call than there is room for fails, and the call stays */
  StationConfig wide = CFG;
  wide.audio_at_start = 1;
  wide.cam_cycle = 60;
  rig(&R, &wide);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  R.in.keyframe_seen = 1;
  watch(&R, 450);
  forget(&R);
  R.S.pos = 58; /* (set by hand: the 58 switches to get there take three minutes) */
  cmd(&R, '1');
  cmd(&R, 'N');
  for (int i = 0; i < STATION_QUEUE - 1; i++) cmd(&R, '2');
  TOOK(&R, "tone 1|RESULT 1 ok", "a press, a switch and as many presses as can wait");
  watch(&R, wide.tone_gap_ms);
  TOOK(&R, "RESULT N fail (too many presses and switches are waiting already)", "59 '3's do not fit beside them: the switch fails");
  CHECK(R.S.phase == ST_CALL_UP && R.S.queued == STATION_QUEUE - 1, "the call stays, and the presses wait on");
  watch(&R, 50);
  TOOK(&R, "tone 2|RESULT 2 ok", "the first of them goes out");
}

TEST(next_camera_redial_declined) {
  Rig R;
  camera_live_with_sound(&R);
  const StationConfig c = g_sound;
  cmd(&R, 'N');
  watch(&R, 50 + c.redial_delay_ms);
  forget(&R);
  ended(&R);
  TOOK(&R, "end", "the call placed again is declined");
  watch(&R, 2 * c.redial_delay_ms - 100);
  TOOK(&R, "", "a longer pause");
  watch(&R, 100);
  TOOK(&R, "place camera", "the second try");
  ended(&R);
  watch(&R, 3 * c.redial_delay_ms);
  TOOK(&R, "end|place camera", "the third after a longer one still");
  ended(&R);
  TOOK(&R, "RESULT N fail (the station ended the call)|end|publish -|CAMERA end", "and that is the last: the switch fails, the picture ends");
  watch(&R, 20000);
  TOOK(&R, "", "nothing more is placed");

  /* H between the two calls */
  camera_live_with_sound(&R);
  cmd(&R, 'N');
  watch(&R, 50);
  cmd(&R, '1');
  forget(&R);
  cmd(&R, 'H');
  TOOK(&R, "RESULT N fail (hung up)|publish -|CAMERA end|RESULT 1 fail (hung up)", "H gives the switch up, and the press that waited for its call");
  watch(&R, 10000);
  TOOK(&R, "", "no call is placed afterwards");

  /* the call cannot be placed again at all */
  camera_live_with_sound(&R);
  cmd(&R, 'N');
  watch(&R, 50);
  cmd(&R, '1');
  cmd(&R, 'T');
  forget(&R);
  R.place_ok = 0;
  watch(&R, c.redial_delay_ms);
  TOOK(&R, "place camera|RESULT N fail (the station call could not be placed)|RESULT 1 fail (the station call could not be placed)|publish -|"
           "CAMERA fail the station call could not be placed",
       "everything that waited for it is told, the camera too");
  R.place_ok = 1;
  watch(&R, 10000);
  TOOK(&R, "", "and it is not tried again");
  cmd(&R, '2');
  media(&R);
  run(&R, 1000);
  TOOK(&R, "place door|tone 2|RESULT 2 ok", "the next call is nobody's but its press's: no '3', no audio, no clip awaited");
  run(&R, c.keepalive_ms);
  TOOK(&R, "end", "and ends on its keep-alive");

  rig(&R, &CFG);
  camera_live(&R);
  cmd(&R, 'M');
  watch(&R, 450);
  cmd(&R, 'N');
  watch(&R, 50);
  R.place_ok = 0;
  watch(&R, CFG.redial_delay_ms);
  R.place_ok = 1;
  forget(&R);
  cmd(&R, '1');
  media(&R);
  run(&R, 1000);
  TOOK(&R, "place door|tone 1|RESULT 1 ok", "nor is its audio opened for the microphone of the camera that failed");

  /* the call placed again never comes up */
  camera_live_with_sound(&R);
  cmd(&R, 'N');
  cmd(&R, '1');
  watch(&R, 50 + c.redial_delay_ms);
  forget(&R);
  watch(&R, c.setup_ms + 100);
  TOOK(&R, "RESULT N fail (the call never came up)|RESULT 1 fail (the call never came up)|end|publish -|CAMERA end",
       "it is given up like any call that does not, with what waited");
  watch(&R, 20000);
  TOOK(&R, "", "and not placed once more");

  /* while the call is tried again there is nothing a viewer could take: three tries last longer
   * than the idle time, and nobody is said to have left meanwhile. (The switch waits for a press's
   * tone here, so the call ends in a tick, after the viewer was seen in that same tick.) */
  camera_live_with_sound(&R);
  cmd(&R, '1');
  cmd(&R, 'N');
  watch(&R, c.tone_gap_ms);
  CHECK(R.S.phase == ST_CALL_NONE && R.S.again, "(the call has ended for the switch)");
  unwatched(&R, c.redial_delay_ms);
  ended(&R);
  unwatched(&R, 2 * c.redial_delay_ms);
  ended(&R);
  forget(&R);
  unwatched(&R, 3 * c.redial_delay_ms);
  TOOK(&R, "place camera", "the third try is placed, the camera still on");
  CHECK(3 * c.redial_delay_ms + 2 * c.redial_delay_ms + c.redial_delay_ms > c.idle_ms, "(the tries outlast the idle time)");
  media(&R);
  unwatched(&R, c.switch_gap_ms);
  TOOK(&R, "tone 3|RESULT N ok", "and the switch is made on it");
  R.in.keyframe_seen = 1;
  unwatched(&R, c.idle_ms - 100);
  TOOK(&R, "CAMERA live|tone 4", "its picture starts, and the viewer is judged from there");
  unwatched(&R, 200);
  TOOK(&R, "publish -|CAMERA end", "one who is gone then is noticed after the idle time");

  /* ...nor while the call that was placed again takes its time to come up */
  camera_live_with_sound(&R);
  cmd(&R, '1');
  cmd(&R, 'N');
  watch(&R, c.tone_gap_ms);
  unwatched(&R, c.redial_delay_ms);
  forget(&R);
  unwatched(&R, c.idle_ms + 100);
  TOOK(&R, "", "a call that is slow to come up loses no viewer either");

  /* the camera goes off while the call is tried again (it showed a ring that ended), and then the
   * call cannot be placed: a camera that is off is not said to have failed */
  camera_live_with_sound(&R);
  cmd(&R, 'N');
  watch(&R, 500);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  ring_over(&R);
  forget(&R);
  R.place_ok = 0;
  watch(&R, c.redial_delay_ms);
  TOOK(&R, "place camera|RESULT N fail (the station call could not be placed)", "the switch fails, and only the switch");

  /* nothing of a switch whose call could not be placed is left for the next call */
  rig(&R, &CFG);
  camera_live(&R);
  watch(&R, CFG.switch_gap_ms);
  cmd(&R, 'N');
  watch(&R, CFG.switch_gap_ms);
  cmd(&R, 'M');
  watch(&R, 400);
  cmd(&R, 'N');
  watch(&R, 50);
  forget(&R);
  R.place_ok = 0;
  watch(&R, CFG.redial_delay_ms);
  TOOK(&R, "place camera|RESULT N fail (the station call could not be placed)|publish -|CAMERA fail the station call could not be placed",
       "a switch that needed two '3's on a new call fails once");
  R.place_ok = 1;
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  watch(&R, CFG.switch_gap_ms);
  cmd(&R, 'N');
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok|tone 3|RESULT N ok", "the next call's switch is one '3', answered at once");
  CHECK(R.S.pos == 1, "to its second panel");

  /* H while that call is in set-up, with a press waiting for it: the press goes out, and no '3' */
  rig(&R, &CFG);
  camera_live(&R);
  watch(&R, CFG.switch_gap_ms);
  cmd(&R, 'N');
  watch(&R, CFG.switch_gap_ms);
  cmd(&R, 'M');
  watch(&R, 400);
  cmd(&R, 'N');
  cmd(&R, '1');
  watch(&R, 50 + CFG.redial_delay_ms);
  forget(&R);
  cmd(&R, 'H');
  TOOK(&R, "RESULT N fail (hung up)|publish -|CAMERA end", "H gives the switch up, once, and stops the camera");
  media(&R);
  run(&R, 50);
  TOOK(&R, "tone 1|RESULT 1 ok", "the press that waited goes out on the call that came");
  run(&R, CFG.tone_gap_ms);
  TOOK(&R, "end", "then the call is hung up, with no '3' sent on it");
}

TEST(next_camera_refused) {
  Rig R;
  rig(&R, &CFG);
  ring(&R);
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  forget(&R);
  cmd(&R, 'N');
  TOOK(&R, "RESULT N fail (the audio is open on this call and no picture is up)",
       "with the audio open and no camera a switch would place a call for a picture nobody asked for");
  /* on an answered ring that shows the camera it places the call again, also when asked before its media */
  rig(&R, &CFG);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, '1');
  cmd(&R, 'N');
  media(&R);
  forget(&R);
  run(&R, 50);
  TOOK(&R, "tone 1|RESULT 1 ok", "the press that answered the ring goes out first");
  run(&R, CFG.tone_gap_ms - 50);
  TOOK(&R, "", "the call is not ended under its tone, and no '3' is sent into its open audio");
  run(&R, 50);
  TOOK(&R, "end|RING gone", "then it ends, to be placed again for the switch");
  run(&R, CFG.redial_delay_ms);
  media(&R);
  run(&R, 2 * CFG.switch_gap_ms);
  TOOK(&R, "place camera|tone 3|RESULT N ok", "the '3' on the new call, whose audio stays closed: nobody asked for it open");
  rig(&R, &CFG);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'M');
  media(&R);
  forget(&R);
  cmd(&R, 'N');
  TOOK(&R, "end|RING gone", "answered for the microphone: the call ends to be placed again");
  run(&R, CFG.redial_delay_ms);
  media(&R);
  run(&R, 2 * CFG.switch_gap_ms);
  TOOK(&R, "place camera|tone 3|RESULT N ok|tone 4", "the '3' on the new call, then the audio for the microphone");

  rig(&R, &CFG);
  cmd(&R, 'T');
  media(&R);
  run(&R, 50);
  forget(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'N');
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok|RESULT N fail (an announcement has this call)",
       "nor may it cut an announcement that waits for its clip");
  R.in.talk_active = 1;
  run(&R, 1000);
  cmd(&R, 'N');
  TOOK(&R, "RESULT N fail (an announcement has this call)", "or one that plays");
}

/* ---- the audio, announcements, the microphone -------------------------------------------------- */

TEST(announcement) {
  Rig R;
  rig(&R, &CFG);
  cmd(&R, 'T');
  TOOK(&R, "place door", "an announcement places the door call");
  media(&R);
  run(&R, 50);
  TOOK(&R, "tone 4", "its audio is opened with the announcement's digit");
  run(&R, CFG.talk_start_ms - 100);
  TOOK(&R, "", "the call is held for the clip to start");
  R.in.talk_active = 1;
  run(&R, 60000);
  TOOK(&R, "", "and while it plays");
  R.in.talk_active = 0;
  R.in.talk_clips = 1;
  run(&R, CFG.keepalive_ms);
  TOOK(&R, "", "after it the keep-alive counts from its end");
  CHECK(R.stats == 1, "the sound the call carried is logged once");
  run(&R, 100);
  TOOK(&R, "end", "then the call ends");

  rig(&R, &CFG);
  cmd(&R, 'T');
  media(&R);
  run(&R, CFG.talk_start_ms);
  TOOK(&R, "place door|tone 4", "a clip that does not come: the call is held for it to start");
  run(&R, 200);
  TOOK(&R, "end", "and let go when it has not");

  /* a clip whose end has not been counted yet: the keep-alive counts all the same */
  rig(&R, &CFG);
  cmd(&R, 'T');
  media(&R);
  run(&R, 50);
  R.in.talk_active = 1;
  run(&R, 5000);
  R.in.talk_active = 0;
  forget(&R);
  run(&R, CFG.keepalive_ms);
  TOOK(&R, "", "the call is kept from the last moment the clip played");
  run(&R, 100);
  TOOK(&R, "end", "for the keep-alive");

  /* a clip too short to have been seen playing */
  rig(&R, &CFG);
  cmd(&R, 'T');
  media(&R);
  run(&R, 1000);
  forget(&R);
  R.in.talk_clips = 1;
  run(&R, CFG.keepalive_ms);
  TOOK(&R, "", "its end is the announcement's end: the keep-alive counts from it");
  run(&R, 100);
  TOOK(&R, "end", "and the call is not held on for a clip that has been played");

  StationConfig c = CFG;
  c.talk_digit = 0;
  rig(&R, &c);
  cmd(&R, 'T');
  media(&R);
  run(&R, 500);
  TOOK(&R, "place door", "with no digit set up none is sent");
  CHECK(R.S.audio == ST_AUDIO_OPEN_NODIGIT, "the audio counts as open without one");
  cmd(&R, 'M');
  run(&R, 50);
  TOOK(&R, "tone 4", "the microphone always needs the digit, and sends it");

  c.talk_digit = '5';
  rig(&R, &c);
  cmd(&R, 'T');
  media(&R);
  run(&R, 50);
  TOOK(&R, "place door|tone 5", "the digit is the one set up for announcements");

  rig(&R, &CFG);
  door_call_up(&R);
  cmd(&R, 'T');
  run(&R, 250);
  TOOK(&R, "", "on a call where a tone just went out the '4' waits its turn");
  run(&R, 100);
  TOOK(&R, "tone 4", "and follows");
  /* ...also when the clip has started meanwhile */
  rig(&R, &CFG);
  door_call_up(&R);
  cmd(&R, 'T');
  R.in.talk_active = 1;
  run(&R, 250);
  TOOK(&R, "", "a clip that started while the '4' waits for a tone to be out");
  run(&R, 100);
  TOOK(&R, "tone 4", "still gets the call's audio opened");

  /* a call the station ends before the clip came: the next call is not held for that clip */
  rig(&R, &CFG);
  cmd(&R, 'T');
  media(&R);
  run(&R, 1000);
  ended(&R);
  TOOK(&R, "place door|tone 4|end", "the station ends the announcement's call");
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "place door|tone 1|RESULT 1 ok|end", "the next call ends on its own keep-alive");

  /* the moment a call's audio waits after a '3' is that call's */
  rig(&R, &CFG);
  door_call_up(&R);
  run(&R, CFG.switch_gap_ms);
  cmd(&R, 'N');
  ended(&R);
  cmd(&R, 'T');
  media(&R);
  run(&R, 50);
  TOOK(&R, "tone 3|RESULT N ok|end|place door|tone 4", "a new call's audio is opened at its media, whatever the last call sent");

  /* T during a ring answers the ring, whose audio is open */
  rig(&R, &CFG);
  ring(&R);
  cmd(&R, 'T');
  media(&R);
  run(&R, 500);
  TOOK(&R, "RING held|answer", "the ring is answered for the clip, and no '4' sent");

  /* a call that cannot be had: nothing waits */
  rig(&R, &CFG);
  R.place_ok = 0;
  cmd(&R, 'T');
  R.place_ok = 1;
  cmd(&R, '1');
  media(&R);
  run(&R, 500);
  TOOK(&R, "place door|place door|tone 1|RESULT 1 ok", "the next call is not taken for the announcement's");
  run(&R, CFG.keepalive_ms);
  TOOK(&R, "end", "it ends on its keep-alive");
}

TEST(entrance_sound) {
  StationConfig c = CFG;
  c.audio_at_start = 1;
  Rig R;
  rig(&R, &c);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  run(&R, 50);
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok|tone 4", "with the option a camera call's audio is opened");
  run(&R, 5000);
  TOOK(&R, "", "once");

  rig(&R, &c);
  door_call_up(&R);
  run(&R, 400);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  run(&R, 50);
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok|tone 4", "...and that of a call the camera takes over");

  rig(&R, &CFG);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  run(&R, 3000);
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok", "without it a camera call's audio stays closed, as the app's");

  /* a switch that waits keeps the audio closed, also one behind a press: after the '4' its '3' would be ignored */
  rig(&R, &c);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, '1');
  cmd(&R, 'N');
  media(&R);
  run(&R, 50);
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok|tone 1|RESULT 1 ok", "the press at the media, and no '4' yet");
  run(&R, c.switch_gap_ms);
  TOOK(&R, "tone 3|RESULT N ok", "the '3' while the audio is closed");
  run(&R, c.switch_gap_ms);
  TOOK(&R, "tone 4", "then the audio");

  /* an announcement set up to send no digit (announce_open_audio off) does not stand for the
   * camera's '4': asked for before the camera call's media, or on a call the camera then takes over */
  StationConfig quiet = c;
  quiet.talk_digit = 0;
  rig(&R, &quiet);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'T');
  media(&R);
  run(&R, 50);
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|place camera|CAMERA ok|tone 4", "the camera's '4' goes out all the same");
  CHECK(R.S.audio == ST_AUDIO_OPEN, "and the audio is open, for both");
  rig(&R, &quiet);
  cmd(&R, 'T');
  media(&R);
  run(&R, 50);
  TOOK(&R, "place door", "an announcement's call, no digit");
  CHECK(R.S.audio == ST_AUDIO_OPEN_NODIGIT, "(counted as open without one)");
  view(&R, "rtsp://127.0.0.1:8554/cam");
  run(&R, 50);
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok|tone 4", "the camera that takes the call over sends its '4'");
  run(&R, 3000);
  TOOK(&R, "", "once");
}

TEST(microphone) {
  Rig R;
  /* a helper started anew holds the viewer's voice back until an M: one restarted while the switch
   * was on is told nothing of it, and a talk.sh that waited in its open() of the FIFO would reach
   * its first call whose audio is open */
  rig(&R, &CFG);
  CHECK(R.muted == 1, "the voice is held back from the helper's start");
  ring(&R);
  cmd(&R, '1');
  media(&R);
  R.in.mic_active = 1;
  run(&R, 50);
  TOOK(&R, "RING held|answer|tone 1|RESULT 1 ok", "a press answers the ring, its audio open for the tone");
  CHECK(R.muted == 1, "and the voice stays held back on it, with no M");

  rig(&R, &CFG);
  cmd(&R, 'M');
  TOOK(&R, "", "M with no call and no ring is ignored: it must not open some later call");
  CHECK(R.muted == 1, "and it lets nothing through");
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  run(&R, 500);
  TOOK(&R, "place door|tone 1|RESULT 1 ok", "that later call is not opened");

  /* an M whose ring cannot be answered any more is ignored as well, and lets nothing through: the
   * next call whose audio is open (a press that answers the next ring) would carry the voice */
  rig(&R, &CFG);
  ring(&R);
  R.answer_rc = 0;
  cmd(&R, 'M');
  CHECK(R.muted == 1, "an M whose ring could not be answered lets nothing through");
  R.answer_rc = 1;
  ring(&R);
  cmd(&R, '1');
  media(&R);
  R.in.mic_active = 1;
  run(&R, 50);
  CHECK(R.muted == 1, "nor does the next ring a press answers");

  rig(&R, &CFG);
  camera_live(&R);
  cmd(&R, 'M');
  watch(&R, 50);
  TOOK(&R, "tone 4", "M opens the audio of the call that is up");
  CHECK(R.muted == 0, "the voice is passed on");
  R.in.mic_active = 1;
  unwatched(&R, 60000);
  TOOK(&R, "publish -|CAMERA end", "the viewer's picture may stop");
  CHECK(R.S.phase == ST_CALL_UP, "but while the voice arrives the call is in use");
  R.in.mic_active = 0;
  run(&R, CFG.keepalive_ms);
  TOOK(&R, "", "when it stops the keep-alive counts");
  run(&R, 100);
  TOOK(&R, "end", "and the call ends");

  rig(&R, &CFG);
  camera_live(&R);
  cmd(&R, 'M');
  cmd(&R, 'Q');
  watch(&R, 500);
  TOOK(&R, "", "switched off before the audio was opened, it stays closed");
  CHECK(R.muted == 1, "and the voice is discarded");
  cmd(&R, 'M');
  CHECK(R.muted == 0, "switched on again, it is passed on");
  watch(&R, 50);
  TOOK(&R, "tone 4", "and the audio opened");

  /* the wish for open audio is of the call it was made on */
  cmd(&R, 'H');
  watch(&R, 400);
  TOOK(&R, "publish -|CAMERA end|end", "that call is hung up");
  cmd(&R, '1');
  media(&R);
  run(&R, 1000);
  TOOK(&R, "place door|tone 1|RESULT 1 ok", "the next call's audio is not opened for the microphone of the one before");

  /* ...also when the station ends that call */
  rig(&R, &CFG);
  camera_live(&R);
  cmd(&R, 'M');
  watch(&R, 50);
  ended(&R);
  forget(&R);
  cmd(&R, '1');
  media(&R);
  run(&R, 1000);
  TOOK(&R, "place door|tone 1|RESULT 1 ok", "nor for the microphone of a call the station ended");

  /* with only a held ring: the app's answer button */
  rig(&R, &CFG);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'M');
  TOOK(&R, "RING held|publish rtsp://127.0.0.1:8554/cam|show|CAMERA ok|answer", "M on a ring that is shown answers it");

  /* across a switch that places the call again, the audio is opened again for a microphone in use:
   * for as long as the voice arrives, however long ago the M was */
  rig(&R, &CFG);
  camera_live(&R);
  cmd(&R, 'M');
  watch(&R, 50);
  R.in.mic_active = 1;
  watch(&R, CFG.mic_wait_ms + 5000);
  forget(&R);
  cmd(&R, 'N');
  watch(&R, 50 + CFG.redial_delay_ms);
  media(&R);
  watch(&R, CFG.switch_gap_ms);
  watch(&R, CFG.switch_gap_ms);
  TOOK(&R, "end|place camera|tone 3|RESULT N ok|tone 4", "the '3' first, then the audio for the voice");

  /* ...and not for one that is switched off, though its sound still arrives */
  rig(&R, &CFG);
  camera_live(&R);
  cmd(&R, 'M');
  watch(&R, 50);
  R.in.mic_active = 1;
  watch(&R, 1000);
  cmd(&R, 'Q');
  watch(&R, CFG.mic_wait_ms + 5000);
  forget(&R);
  cmd(&R, 'N');
  watch(&R, 50 + CFG.redial_delay_ms);
  media(&R);
  watch(&R, CFG.switch_gap_ms);
  watch(&R, CFG.switch_gap_ms + 500);
  TOOK(&R, "end|place camera|tone 3|RESULT N ok", "the call placed again keeps its audio closed");

  /* the voice goes with its call: held back as soon as the call is over, before the control
   * plane's Q reaches the helper, so a press that answers a ring meanwhile carries none of it */
  rig(&R, &CFG);
  camera_live(&R);
  cmd(&R, 'M');
  watch(&R, 50);
  TOOK(&R, "tone 4", "the audio opened for the microphone");
  CHECK(R.muted == 0, "the voice is passed on");
  ended(&R);
  TOOK(&R, "end|publish -|CAMERA end", "the station ends the call");
  CHECK(R.muted == 1, "the voice is held back at once");
  ring(&R);
  cmd(&R, '1');
  media(&R);
  R.in.mic_active = 1;
  run(&R, 50);
  TOOK(&R, "RING held|answer|tone 1|RESULT 1 ok", "a press answers the next ring");
  CHECK(R.muted == 1, "and carries none of the voice");

  /* ...but not when the call is placed again for a switch: the view goes on, and so does the voice */
  StationConfig open = CFG;
  open.audio_at_start = 1;
  rig(&R, &open);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  media(&R);
  R.in.keyframe_seen = 1;
  watch(&R, 450);
  cmd(&R, 'M');
  CHECK(R.muted == 0, "the voice is passed on");
  cmd(&R, 'N');
  CHECK(R.S.again && R.S.phase == ST_CALL_NONE, "the call is ended, to be placed again for the switch");
  CHECK(R.muted == 0, "and the voice stays passed on for it");
  forget(&R);
  /* ...until that call turns out not to come: the station rings meanwhile, and no call is placed
   * into a ring. A press that answers the ring before the control plane's Q would carry the voice. */
  ring(&R);
  run(&R, open.redial_delay_ms + 50);
  CHECK(!R.S.again && R.S.phase == ST_CALL_NONE, "(the call is not placed)");
  CHECK(R.muted == 1, "the voice is held back then");
  forget(&R);
  cmd(&R, '1');
  media(&R);
  R.in.mic_active = 1;
  run(&R, 50);
  TOOK(&R, "answer|tone 1|RESULT 1 ok", "a press answers the ring");
  CHECK(R.muted == 1, "and carries none of the voice");
}

/* ---- the whole table: a door press in every state --------------------------------------------- */

/* An answered ring is the visitor's call: nothing ends it while the picture its viewer waits for
 * may still come, nor in the moment between its answer and the viewer's voice. */
TEST(answered_ring_kept) {
  Rig R;

  /* the microphone answers a ring that is shown; its media runs and its round's tick follows */
  rig(&R, &CFG);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'M');
  TOOK(&R, "RING held|publish rtsp://127.0.0.1:8554/cam|show|CAMERA ok|answer", "M answers the ring that is shown");
  R.now += 50;
  media(&R);
  tick(&R);
  TOOK(&R, "", "the call is not ended as its media comes up, with its picture still to come");
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "", "nor while that picture may still come");
  R.in.keyframe_seen = 1;
  watch(&R, 20000);
  TOOK(&R, "CAMERA live", "the picture comes, and the call stays while it is watched");
  unwatched(&R, CFG.idle_ms + 100);
  TOOK(&R, "publish -|CAMERA end", "the viewer leaves: the picture stops");
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "end|RING gone", "and the call ends on its keep-alive");

  /* the station restarts the media of the answered ring: its picture is a new one, waited for */
  rig(&R, &CFG);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'M');
  R.now += 50;
  media(&R);
  R.in.keyframe_seen = 1;
  watch(&R, 10000);
  forget(&R);
  media(&R);
  tick(&R);
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "", "a restart of its media does not end it");

  /* a viewer comes back to a ring answered by a door press long ago */
  rig(&R, &CFG);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, '1');
  R.now += 50;
  media(&R);
  R.in.keyframe_seen = 1;
  watch(&R, 10000);
  forget(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  tick(&R);
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|CAMERA ok", "a viewer who comes back is shown the answered ring");
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "", "which is not ended while its picture may still come");
  run(&R, CFG.keyframe_ms - CFG.keepalive_ms);
  TOOK(&R, "publish -|CAMERA end|end|RING gone", "with none in the keyframe window, and nothing else using it, it ends");

  /* the microphone on a ring that is not shown: switched on, it uses the call as a press does */
  rig(&R, &CFG);
  ring(&R);
  cmd(&R, 'M');
  R.now += 50;
  media(&R);
  tick(&R);
  TOOK(&R, "RING held|answer", "M answers the ring, which is not ended at its media");
  run(&R, 1000);
  R.in.mic_active = 1;
  run(&R, 20000);
  TOOK(&R, "", "the voice that arrives keeps it");
  R.in.mic_active = 0;
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "end|RING gone", "and it ends on its keep-alive once the voice has stopped");

  /* the microphone on a ring whose answer is refused: no call is placed for it instead */
  rig(&R, &CFG);
  ring(&R);
  R.answer_rc = 0;
  view(&R, "rtsp://127.0.0.1:8554/cam");
  forget(&R);
  cmd(&R, 'M');
  run(&R, 1000);
  TOOK(&R, "answer|publish -|CAMERA end|RING gone", "the ring is declined, and that is all");
  CHECK(R.S.phase == ST_CALL_NONE && !R.S.again, "no call is on its way");
}

TEST(door_press_in_every_state) {
  Rig R;
  /* no call */
  rig(&R, &CFG);
  cmd(&R, '1');
  TOOK(&R, "place door", "no call: one is placed");
  /* in set-up */
  cmd(&R, '2');
  TOOK(&R, "", "in set-up: it waits for the media, no second call");
  /* up */
  media(&R);
  run(&R, 50);
  run(&R, 300);
  TOOK(&R, "tone 1|RESULT 1 ok|tone 2|RESULT 2 ok", "at the media: in their order");
  run(&R, 300);
  cmd(&R, '1');
  TOOK(&R, "tone 1|RESULT 1 ok", "up: at once");
  /* a ring held, no call */
  rig(&R, &CFG);
  ring(&R);
  cmd(&R, '1');
  TOOK(&R, "RING held|answer", "a ring held: the ring is answered");
  /* between the calls of a switch */
  camera_live_with_sound(&R);
  cmd(&R, 'N');
  watch(&R, 50);
  forget(&R);
  cmd(&R, '1');
  TOOK(&R, "", "between the calls of a switch: it waits, and no door call is placed beside the one coming");
  /* a camera waiting for its call */
  rig(&R, &CFG);
  R.call_video = 0; /* a phase-B station: the door call carries sound only */
  door_call_up(&R);
  run(&R, 400);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  forget(&R);
  cmd(&R, '2');
  TOOK(&R, "", "a camera's call is due: the press waits for it, and no call is placed inside the station's pause");
  run(&R, CFG.redial_delay_ms);
  media(&R);
  run(&R, 50);
  TOOK(&R, "place camera|tone 2|RESULT 2 ok", "its tone goes out on the camera call");

  /* the helper is told to stop: what waits is answered */
  rig(&R, &CFG);
  cmd(&R, '1');
  cmd(&R, 'N');
  station_stop(&R.S, R.now);
  TOOK(&R, "place door|RESULT 1 fail (the helper is stopping)|RESULT N fail (the helper is stopping)|end", "at the helper's end nothing is left unanswered");
}

/* A station that only receives calls: the cloud lists the place so, and the app offers no call to
 * it. No call is placed to it for anything; what it can be had for is the ring it makes itself. */
TEST(receives_only) {
  Rig R;
  StationConfig cfg = CFG;
  cfg.receives_only = 1;

  /* a press with no ring: no call, and the press is answered at once */
  rig(&R, &cfg);
  cmd(&R, '1');
  TOOK(&R, "RESULT 1 fail (the place only receives calls)", "a press is told at once that there is no call for it");
  CHECK(strstr(R.last_log, "no call for the door") != NULL, "the log says what the call was for");
  cmd(&R, '2');
  cmd(&R, '1');
  TOOK(&R, "RESULT 2 fail (the place only receives calls)|RESULT 1 fail (the place only receives calls)", "each press on its own");
  run(&R, 30000);
  TOOK(&R, "", "and nothing is placed for them later");

  /* the camera with no ring */
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "publish rtsp://127.0.0.1:8554/cam|publish -|CAMERA fail the place only receives calls",
       "the camera says why there is no picture, in words fit for its viewer");
  run(&R, 30000);
  TOOK(&R, "", "no camera call follows");

  /* a pre-warm, and the press it was for */
  cmd(&R, 'W');
  TOOK(&R, "", "a pre-warm places nothing");
  CHECK(strstr(R.last_log, "no call for the pre-warm") != NULL, "...and the log says so");
  cmd(&R, '1');
  TOOK(&R, "RESULT 1 fail (the place only receives calls)", "the press after it has no call to ride");

  /* an announcement with no ring is given up, and a ring that comes later is not answered for it */
  cmd(&R, 'T');
  TOOK(&R, "", "an announcement places nothing");
  CHECK(strstr(R.last_log, "announce: FAILED -- the place only receives calls") != NULL, "...and is told why");
  CHECK(ring(&R) == 1, "its ring is held like any station's");
  run(&R, 2000);
  TOOK(&R, "RING held", "the ring is not answered for the announcement that was given up");
  ring_over(&R);
  TOOK(&R, "RING gone", "the ring ends unanswered");

  /* a press during its ring answers the ring, as at any station */
  rig(&R, &cfg);
  ring(&R);
  cmd(&R, '1');
  TOOK(&R, "RING held|answer", "a press during the ring answers it: that is the call it can have");
  media(&R);
  run(&R, 50);
  TOOK(&R, "tone 1|RESULT 1 ok", "its tone goes out on the answered ring");
  cmd(&R, '2');
  run(&R, CFG.tone_gap_ms);
  TOOK(&R, "tone 2|RESULT 2 ok", "a second press rides the same call");
  run(&R, CFG.keepalive_ms + 100);
  TOOK(&R, "end|RING gone", "the answered ring ends on its keep-alive");
  cmd(&R, '1');
  TOOK(&R, "RESULT 1 fail (the place only receives calls)", "after it the station is as unreachable as before");

  /* the camera during its ring shows the ring, and no call takes its place when the ring ends */
  rig(&R, &cfg);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  TOOK(&R, "RING held|publish rtsp://127.0.0.1:8554/cam|show|CAMERA ok", "the ring's picture, unanswered");
  ring_over(&R);
  TOOK(&R, "publish -|CAMERA end|RING gone", "the picture ends with the ring");
  run(&R, 30000);
  TOOK(&R, "", "and no camera call is placed in its place");

  /* an announcement and the microphone during its ring answer it */
  rig(&R, &cfg);
  ring(&R);
  cmd(&R, 'T');
  TOOK(&R, "RING held|answer", "an announcement during the ring answers it");
  rig(&R, &cfg);
  ring(&R);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  cmd(&R, 'M');
  TOOK(&R, "RING held|publish rtsp://127.0.0.1:8554/cam|show|CAMERA ok|answer", "the microphone on the shown ring answers it");

  /* a switch on the answered ring would need the call placed again: it is refused, and the call stays */
  rig(&R, &cfg);
  ring(&R);
  cmd(&R, '1');
  media(&R);
  run(&R, 50);
  view(&R, "rtsp://127.0.0.1:8554/cam");
  forget(&R);
  cmd(&R, 'N');
  TOOK(&R, "RESULT N fail (the call cannot be placed again: the place only receives calls)",
       "a switch that needs a new call is refused: the call the station made is not ended for it");
  cmd(&R, '2');
  run(&R, CFG.tone_gap_ms);
  TOOK(&R, "tone 2|RESULT 2 ok", "the call is still there for a press");

  /* the station hangs up: nothing is placed again */
  ended(&R);
  run(&R, 30000);
  CHECK(strstr(R.did, "place") == NULL, "after the station's hang-up no call is placed");
}

int main(void) {
  RUN(door_press, "a door press: the call, the tone at its media, the keep-alive");
  RUN(first_tone_waits, "the first door/gate tone waits first_tone_ms after the media");
  RUN(tones_one_at_a_time, "tones go out one at a time, in the order of the presses");
  RUN(press_waits_too_long, "a press that waits too long for its turn is given up");
  RUN(call_refused, "a refused call fails the presses and is not tried again");
  RUN(call_never_up, "a call that does not come up");
  RUN(call_not_placed, "a call that cannot be placed");
  RUN(tone_not_sent, "a tone that is not taken");
  RUN(hang_up, "H: at once, after the tone that is going out, after the press that waits");
  RUN(prewarm, "W: the call ahead of a press");
  RUN(ring_held, "a ring is held and its end reported");
  RUN(ring_answered_by_a_press, "a press during a ring answers the ring");
  RUN(camera_call, "V: the camera call, its first picture, its viewer, its end");
  RUN(camera_comes_back, "a viewer who comes back");
  RUN(camera_no_keyframe, "a picture that does not start");
  RUN(camera_on_a_sound_only_call, "the camera of a phase-B station needs its own call");
  RUN(camera_on_a_ring, "the camera on a ring: shown, not answered");
  RUN(camera_errors, "a camera that cannot be had says why");
  RUN(camera_call_ends, "the call's end is the picture's end");
  RUN(lost_packets, "lost video packets: a keyframe is asked for");
  RUN(next_camera_live, "N on a call whose audio is closed: one '3', and the app's pause after it");
  RUN(next_camera_during_setup, "N while the call is set up");
  RUN(next_camera_redial, "N with the audio open: the call again, the '3's, then the audio");
  RUN(next_camera_redial_declined, "N: a call placed again that is declined, and H in the middle");
  RUN(next_camera_refused, "N that would cut an announcement or place a call nobody asked for");
  RUN(announcement, "T: the call held for the clip, its audio, its end");
  RUN(entrance_sound, "the entrance's sound on camera calls");
  RUN(microphone, "M and Q: the viewer's microphone");
  RUN(answered_ring_kept, "an answered ring is kept while its picture may come and the microphone uses it");
  RUN(door_press_in_every_state, "a door press in every state of the call");
  RUN(receives_only, "a place that only receives calls: no call is placed to it, its ring serves as any other");
  printf("%s: %d checks, %d failed\n", g_fail ? "FAILED" : "all passed", g_checks, g_fail);
  return g_fail ? 1 : 0;
}
