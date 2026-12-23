/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * stationcore.h - what the 2Voice helper does with its one call to the station, apart from how.
 *
 * station.c talks to liblinphone, to the media threads and to the control plane; what to do next is
 * decided here, from what happened and what time it is, and nothing here knows any of the three:
 * no liblinphone, no clock, no file. Everything this code does goes out through StationOps, and
 * everything it learns comes in through the functions at the end of this file, but for the state
 * of the media threads, which it looks at itself when it is about to act (ops->look). That is what
 * lets test/stationcore_test.c walk it through a ring, a refused call or a camera switch in a few
 * microseconds, and it is the only test this logic has that does not need a station: nobody who
 * works on this add-on owns one.
 *
 * WHAT THERE IS TO KNOW ABOUT A STATION, all of it measured on one or read in the official app:
 *   - One call at a time, and while it rings it refuses every call: so a press, an announcement or
 *     the microphone during a ring answers the ring (st_answer_ring). The camera and a pre-warm
 *     never do: answering stops the phones ringing. The camera shows a ring without answering it.
 *   - A door call and a camera call differ in what they say about themselves (station.c op_place).
 *     A phase-B station's door call carries sound only, so its camera needs a call of its own kind:
 *     the sound-only one ends first (ST_CAM_WAITING).
 *   - Tones: '1' door, '2' gate, '3' next camera, '4' open the audio (the app's digits).
 *   - '3' works only while the call's audio is closed; after the '4' the station ignores it. So a
 *     switch on a call whose audio is open ends the call and places it again (a call starts on the
 *     first panel), sends as many '3's as the next position needs, and only then is the audio
 *     opened again (st_redial).
 *   - After each '3' the app waits 3 s before it takes a door press or another '3'
 *     (swap_pause_ms): one asked for in that time waits here until it is over.
 *   - A call placed right after another ended is declined: redial_delay_ms, longer at each try.
 *   - A place can be one that only receives calls (receives_only: the cloud lists it so, a station
 *     without a power supply of its own, which the app shows as one that cannot be contacted and
 *     offers no call to). No call is placed to such a station, for whatever (st_call): a press,
 *     the camera and an announcement get the ring it makes itself, answered or shown as for any
 *     station, or are told at once that there is no call to be had.
 *
 * THE QUEUE. What is asked for with a tone, a door or gate press or a switch, goes out in the
 * order it was asked for, ONE TONE AT A TIME (st_send_due):
 *   - in order, because a press opens the entrance the station shows: one made before a switch is
 *     for the entrance before it. (Until 1.6.1 a switch overtook the presses that waited.)
 *   - one at a time (tone_gap_ms), because the media library takes 100 ms to send a tone and drops,
 *     without a word, one that comes while the last is still going out, while liblinphone reports
 *     it sent: two presses in one moment (door and gate from one automation, or two that waited
 *     for the call to come up) used to open one of the two and report both.
 * Each gets the call it waits for, or is told that it failed when that call is not coming
 * (st_waiters_fail): none is left over for a later call, where a press would open a door long
 * after it was made. An announcement that waits for its call is treated the same. Only a call
 * that is placed again (a switch's, the camera's after a sound-only one) takes along what waits.
 * And no call is ended here on a tone that is still going out.
 *
 * THE STATES, each a set of flags that excluded each other before they had names:
 *   the call    ST_CALL_NONE, ST_CALL_SETUP (placed or being answered, no media yet), ST_CALL_UP
 *   its kind    ST_KIND_DOOR, ST_KIND_CAMERA (placed with the camera's offer), ST_KIND_RING (a ring
 *               that was answered)
 *   its audio   ST_AUDIO_CLOSED, ST_AUDIO_OPEN ('4' went out, or it is an answered ring),
 *               ST_AUDIO_OPEN_NODIGIT (an announcement set up to send no digit took it as open)
 *   the camera  ST_CAM_OFF, ST_CAM_WAITING (asked for while a sound-only call is up: its own call
 *               follows), ST_CAM_ON (CAMERA ok said), ST_CAM_LIVE (CAMERA live said)
 * and, beside the call: a doorbell ring that is held unanswered (ring), and a call that is due to
 * be placed again (again).
 *
 * Times are milliseconds of a clock that only goes forward and is never 0; a time of 0 means
 * "none". Every function is to be called from one thread, and none from inside an op: what an op
 * brings about (the media of a ring it answered, the end of a call it hung up) is reported when the
 * op has returned. station.c queues what liblinphone reports for that reason.
 */
#ifndef URMET_STATIONCORE_H
#define URMET_STATIONCORE_H

#include <stdio.h>
#include <string.h>

#define STATION_URL_MAX 256 /* the camera's address at go2rtc (campub.h: CAMPUB_URL_MAX) */
#define STATION_QUEUE 32    /* presses and switches that may wait for their turn */

typedef enum { ST_CALL_NONE, ST_CALL_SETUP, ST_CALL_UP } StCallPhase;
typedef enum { ST_KIND_DOOR, ST_KIND_CAMERA, ST_KIND_RING } StCallKind;
typedef enum { ST_AUDIO_CLOSED, ST_AUDIO_OPEN, ST_AUDIO_OPEN_NODIGIT } StAudio;
typedef enum { ST_CAM_OFF, ST_CAM_WAITING, ST_CAM_ON, ST_CAM_LIVE } StCamera;

/* How this place's station is to be treated: the add-on's options and the station's kind. */
typedef struct StationConfig {
  long long keepalive_ms;    /* a call stays up this long after its last use */
  long long prewarm_hold_ms; /* W: ...and this long for the press it was opened for */
  long long setup_ms;        /* a call may take this long to come up */
  long long talk_start_ms;   /* an announcement's clip may take this long to start on a call that is up */
  long long switch_gap_ms;   /* from a call's media to its first '3', and from a '3' to the '4' after it */
  long long redial_delay_ms; /* between a call's end and the next call to the station */
  long long swap_pause_ms;   /* after a '3': no door or gate tone and no further '3' (the app's 3 s) */
  long long tone_gap_ms;     /* from one tone to the next */
  long long first_tone_ms;   /* from a call's media to its first door/gate tone at the latest (0 = at once) */
  long long tone_after_audio_ms; /* ...or this long after the station's first audio, if sooner */
  long long audio_retry_ms;  /* an open-audio digit the call did not take is tried again after this */
  long long idle_ms;         /* the camera stops when no viewer took its picture for this long */
  long long keyframe_ms;     /* a picture that is expected may take this long to start */
  long long nudge_ms;        /* between two requests for a keyframe */
  long long switch_nudge_ms; /* after a switch: keyframes are asked for this long */
  long long mic_wait_ms;     /* M: the viewer's voice must start within this */
  long long mic_linger_ms;   /* ...and counts as there for this long after it was last heard */
  long long press_wait_ms;   /* a press that has waited this long for its turn is given up; 0 = never */
  int cam_cycle;             /* positions the station's '3' goes round */
  int redial_tries;          /* how often a call placed again is tried */
  int hold_rings;            /* hold a doorbell ring unanswered, to answer it or show it */
  int receives_only;         /* the station takes no call: it is reached on a ring of its own only */
  int video;                 /* video is on for this place: W opens the camera call */
  int audio_at_start;        /* open the audio of every camera call (the entrance's sound) */
  char talk_digit;           /* the open-audio digit an announcement sends; 0 = none */
} StationConfig;

/* What the media threads report, as it stands when it is looked at (ops->look): at every command
 * and every tick, and so never from before something this code has reset there. (Handed over once
 * a round instead, a keyframe of the call before was taken for the first of a call whose media had
 * come up in that round: CAMERA live, with no picture.) */
typedef struct StationInputs {
  int keyframe_seen;        /* the relay has passed a keyframe on since the last expect_picture */
  long long drained_ms_ago; /* a viewer last took the picture this long ago; -1 = none has, since
                               the picture was last expected or its viewer forgotten */
  int want_keyframe;        /* the relay holds the picture back: packets of it were lost */
  int talk_active;          /* an announcement's clip is playing */
  long talk_clips;          /* clips played to their end so far */
  int mic_active;           /* the viewer's microphone is being heard */
  long audio_recv;          /* audio packets the station has sent on the call so far */
} StationInputs;

/* What the core has done to the world. A call here is always "the" call: there is one. */
typedef struct StationOps {
  /* What the media threads report at this moment. */
  void (*look)(void *ctx, StationInputs *in);
  /* Place the call to the station, with the door's offer or the camera's. 1 = it is on its way. */
  int (*place)(void *ctx, int camera);
  /* Answer the held ring: it is the call from here. 1 = answered; 0 = it could not be (it is
   * declined then, and gone); -1 = it has ended, which station_ring_ended is about to say. */
  int (*answer)(void *ctx);
  /* The call is over when this returns: hung up if it still was up, and let go of. */
  void (*end)(void *ctx);
  /* One tone on the call. 0 = handed over (which is all that can be known of it). */
  int (*tone)(void *ctx, char digit);
  /* Does the call carry a picture for us? `up`: by what was agreed; else by what we offered. */
  int (*call_video)(void *ctx, int up);
  /* Does the held ring offer a picture? */
  int (*ring_video)(void *ctx);
  /* Take the held ring's picture without answering it (early media). 1 = done. */
  int (*ring_show)(void *ctx);
  /* Where the camera goes from now on; "" = nowhere. */
  void (*publish)(void *ctx, const char *url);
  /* A new picture is expected: no keyframe counts as seen, no viewer as there. */
  void (*expect_picture)(void *ctx);
  /* The picture is nobody's any more: no viewer counts as there. */
  void (*forget_viewer)(void *ctx);
  /* Ask the station for a keyframe. */
  void (*keyframe)(void *ctx, const char *why);
  /* The viewer's microphone is discarded (1) or passed on (0). */
  void (*mic_mute)(void *ctx, int muted);
  /* Log how much sound the call has carried. */
  void (*audio_stats)(void *ctx, const char *when);
  /* Lines for the control plane (RESULT, RING, CAMERA) and for the log ("[station] ..."). */
  void (*say)(void *ctx, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
} StationOps;

typedef struct Station {
  StationConfig cfg;
  const StationOps *ops;
  void *ctx;
  StationInputs in;

  /* the call */
  StCallPhase phase;
  StCallKind kind;
  int ring;                /* a doorbell ring is held unanswered */
  int ring_early;          /* ...and its picture has been taken (early media can be accepted once) */
  long long placed_ms;     /* when the call was placed */
  long long used_ms;       /* its last use: the keep-alive counts from here */
  long long warm_until_ms; /* W holds the call until here */
  int release;             /* H: hang up, once no press waits and the last tone is out */

  /* a call that is placed again: for a switch, which ended the last one, or as the camera's own
   * after a sound-only one */
  int again;          /* one is due, or in set-up */
  int tries;          /* ...and when the station declines it, it is placed this often still */
  long long again_ms; /* ...not before this: the pause a station needs between two calls */

  /* what waits to go out, in the order it was asked for:
   *   '1' door, '2' gate   the tone, and the press is answered
   *   '3' a switch (N)     the tone, and the switch is answered
   * and, in front of a switch that the call was placed again for (st_redial):
   *   's'  a '3' on the way from the new call's first panel to the one asked for: the tone only
   *   'o'  in that switch's place, when the panel asked for is the first, where a call starts:
   *        no tone, and the switch is answered when the call is up */
  char queue[2 * STATION_QUEUE];
  int queued;
  long long press_ms[STATION_QUEUE]; /* when each press in the queue was asked for, the oldest first */
  int presses;                       /* ...as many as there are '1's and '2's in it */
  long long tone_free_ms;  /* no tone before this: the last one is still going out */
  long long swap_until_ms; /* ...and no door, gate or '3' before this: the pause after a '3' */
  long long door_tone_from_ms; /* ...and no door or gate tone before this: the panel is connected by then */
  int door_tone_hears;         /* the station's first audio on this call may still bring it forward */
  long long three_from_ms; /* ...and no '3' before this: a moment after the call's media came up */

  /* the call's audio */
  StAudio audio;
  int audio_want;          /* open it on this call: the camera's, with the option for the entrance's sound */
  long long audio_from_ms; /* ...not before this: a moment after the last '3', or after a digit not taken */
  int audio_failed;        /* the open-audio digit was not taken this often on this call */
  long long mic_until_ms;  /* the viewer's microphone wants it open until here */
  int mic_muted;

  /* the camera */
  StCamera camera;
  int cam_on_ring;                 /* its picture is the held ring's */
  long long keyframe_until_ms;     /* the picture's first keyframe is awaited until here */
  long long nudged_ms;             /* the last request for a keyframe */
  long long switch_nudge_until_ms; /* after a switch: keyframes are asked for until here */
  long long watch_ms;              /* when a viewer was last known to take the picture */

  int pos;                         /* the panel the station shows: '3's sent since the call began */

  /* an announcement */
  int talk_waiting; /* T came and its clip has not started */
  int talk_ready_said;
  long long talk_until_ms; /* the call is held for the clip until here */
  long long talk_asked_ms;
  long talk_clips;
} Station;

#define ST_SAY(S, ...) ((S)->ops->say((S)->ctx, __VA_ARGS__))

/* ---- small things ---------------------------------------------------------------------------- */

/* A call is up, in set-up, or due to be placed again: nothing needs to place one. */
static int st_call_coming(const Station *S) {
  return S->phase != ST_CALL_NONE || S->again;
}

/* The camera has a picture to show, or is waiting for the one of the call that is up or due. */
static int st_showing(const Station *S) {
  return S->camera == ST_CAM_ON || S->camera == ST_CAM_LIVE;
}

/* Why a call that was to be placed is not there. The words reach the log, and a camera's viewer. */
#define ST_RECEIVES_ONLY "the place only receives calls"
static const char *st_no_call(const Station *S) {
  return S->cfg.receives_only ? ST_RECEIVES_ONLY : "the station call could not be placed";
}

static int st_is_switch(char c) { return c == '3' || c == 's' || c == 'o'; }

/* A switch waits for its turn: until it is out, the call's audio stays closed for it. */
static int st_switch_waits(const Station *S) {
  for (int i = 0; i < S->queued; i++)
    if (st_is_switch(S->queue[i])) return 1;
  return 0;
}

/* The earliest moment a door or gate tone or a '3' may go out. */
static long long st_tone_at(const Station *S) {
  return S->swap_until_ms > S->tone_free_ms ? S->swap_until_ms : S->tone_free_ms;
}

/* One tone, and the time it takes. 1 = handed over. */
static int st_tone(Station *S, char digit, long long now) {
  S->tone_free_ms = now + S->cfg.tone_gap_ms;
  return S->ops->tone(S->ctx, digit) == 0;
}

static int st_is_press(char c) { return c == '1' || c == '2'; }

/* The oldest press has left the queue: the presses keep their order in it, whatever else comes and
 * goes around them, so the one that leaves is always the one asked for first. */
static void st_press_out(Station *S) {
  if (S->presses > 0) memmove(S->press_ms, S->press_ms + 1, sizeof S->press_ms[0] * (size_t)--S->presses);
}

static void st_pop(Station *S) {
  if (S->queued <= 0) return;
  if (st_is_press(S->queue[0])) st_press_out(S);
  memmove(S->queue, S->queue + 1, (size_t)--S->queued);
}

/* No more presses and switches can wait: as many as the control plane sends at most (it counts them,
 * and an 's' is part of the switch behind it), or no room left beside the 's's of a call placed again
 * (only with a cycle of more than STATION_QUEUE positions, which no station has). */
static int st_full(const Station *S) {
  int waiting = 0;
  for (int i = 0; i < S->queued; i++) waiting += S->queue[i] != 's';
  return waiting >= STATION_QUEUE || S->queued >= (int)sizeof S->queue;
}

/* One of the queue is told that it is not going out, and why: the control plane puts the line in
 * the log. (An 's' is part of the switch behind it.) */
static void st_say_failed(Station *S, char c, const char *why) {
  if (c != 's') ST_SAY(S, "RESULT %c fail (%s)\n", c == '1' || c == '2' ? c : 'N', why);
}

/* What waits for its turn is not going to get it. */
static void st_fail_queue(Station *S, const char *why) {
  for (int i = 0; i < S->queued; i++) st_say_failed(S, S->queue[i], why);
  S->queued = 0;
  S->presses = 0;
}

/* ...the switches only: the presses still go out. */
static void st_switches_fail(Station *S, const char *why) {
  int kept = 0;
  for (int i = 0; i < S->queued; i++) {
    if (st_is_switch(S->queue[i])) st_say_failed(S, S->queue[i], why);
    else S->queue[kept++] = S->queue[i];
  }
  S->queued = kept;
}

/* What waits for the call is not going to get it: the presses, the switches, the announcement. */
static void st_waiters_fail(Station *S, const char *why) {
  st_fail_queue(S, why);
  if (S->talk_waiting) ST_SAY(S, "[station] announce: FAILED -- %s\n", why);
  S->talk_waiting = 0;
  S->talk_until_ms = 0;
}

/* ---- the camera ------------------------------------------------------------------------------- */

/* Whoever took the picture so far is not the viewer of what comes next. What was looked at before
 * this is void with it: the rest of a tick must not find that viewer again. */
static void st_forget_viewer(Station *S) {
  S->ops->forget_viewer(S->ctx);
  S->in.drained_ms_ago = -1;
  S->watch_ms = 0;
}

static void st_camera_clear(Station *S) {
  S->camera = ST_CAM_OFF;
  S->cam_on_ring = 0;
  S->ops->publish(S->ctx, ""); /* a call that stays up is no longer sent anywhere */
  S->keyframe_until_ms = 0;
  S->switch_nudge_until_ms = 0;
  st_forget_viewer(S);
}

/* The picture stopped (its call ended, its viewer left, no keyframe came): the control plane is
 * told, and the next V starts over. */
static void st_camera_off(Station *S, const char *why) {
  if (S->camera == ST_CAM_OFF) return;
  st_camera_clear(S);
  ST_SAY(S, "[station] camera: %s\nCAMERA end\n", why);
}

/* The camera that was asked for cannot be had. Also said of one that was on, when the call that
 * was to carry it on cannot be placed: the control plane takes either as "ask again". */
static void st_camera_fail(Station *S, const char *why) {
  st_camera_clear(S);
  ST_SAY(S, "[station] camera: %s\nCAMERA fail %s\n", why, why);
}

/* The picture now expected on the call: keyframes are asked for until the relay has one (a station
 * does not always send one at the start of a call), for keyframe_ms. Its first keyframe is
 * reported as a new picture's (CAMERA live), also on a camera that was live before. Until then
 * there is nothing a viewer could take, so whoever took the picture before is not said to have
 * left meanwhile: the viewer's clock starts again with that keyframe. */
static void st_expect_picture(Station *S, long long now) {
  S->ops->expect_picture(S->ctx);
  if (S->camera == ST_CAM_LIVE) S->camera = ST_CAM_ON;
  st_forget_viewer(S);
  S->keyframe_until_ms = now + S->cfg.keyframe_ms;
  S->nudged_ms = 0;
}

static void st_nudge(Station *S, const char *why, long long now) {
  if (S->nudged_ms && now - S->nudged_ms < S->cfg.nudge_ms) return;
  S->nudged_ms = now;
  S->ops->keyframe(S->ctx, why);
}

/* ---- the call --------------------------------------------------------------------------------- */

/* An answered ring that is over is reported as the ring's end, once. */
static void st_ring_call_over(Station *S) {
  if (S->kind != ST_KIND_RING) return;
  S->kind = ST_KIND_DOOR;
  ST_SAY(S, "RING gone\n");
}

/* The viewer's voice is held back until an M for a call to come: the view it was switched on for
 * has ended. The control plane says so too (Q, once the camera's end has reached it), but a press
 * that answers a ring before then would carry the voice that was meant for that view. */
static void st_hold_voice(Station *S, const char *why) {
  if (S->mic_muted) return;
  S->mic_muted = 1;
  S->ops->mic_mute(S->ctx, 1);
  ST_SAY(S, "[station] microphone: %s -> discarding its audio\n", why);
}

/* The call is over: hung up here if it still was up, and let go of. What belonged to it goes with
 * it, and what still waited for it is told `why` it failed. Unless the call is one that is due
 * again already (a switch's, st_redial; a try that was declined): that one takes along what waits,
 * the camera and the microphone's wish for open audio, and may be placed only after the pause a
 * station needs. A camera that waited behind this call gets its own now, and takes nothing along:
 * what waited was for the call that is over. */
static void st_end_call(Station *S, long long now, const char *why) {
  if (!S->again) st_waiters_fail(S, why);
  if (S->camera == ST_CAM_WAITING) { /* the sound-only call it waited behind is over: its own is due */
    S->camera = ST_CAM_ON;
    S->again = 1;
    S->tries = S->cfg.redial_tries;
  }
  if (S->phase != ST_CALL_NONE) {
    S->ops->end(S->ctx);
    S->phase = ST_CALL_NONE;
    st_ring_call_over(S);
  }
  S->audio = ST_AUDIO_CLOSED;
  S->audio_failed = 0;
  S->tone_free_ms = S->swap_until_ms = S->audio_from_ms = 0; /* the next call's tones wait for nothing of this one's */
  S->door_tone_from_ms = 0;
  S->door_tone_hears = 0;
  S->warm_until_ms = 0;
  S->release = 0;
  if (S->again) {
    /* The camera goes on to the call that is placed again. Until that one's picture starts there
     * is nothing a viewer could take, so nobody is said to have left meanwhile (three tries can
     * take longer than idle_ms). */
    st_forget_viewer(S);
    S->again_ms = now + S->cfg.redial_delay_ms;
    return;
  }
  S->mic_until_ms = 0; /* the microphone's wish for open audio ends with its call */
  st_hold_voice(S, "its call ended"); /* ...and so does its voice */
  st_camera_off(S, "the call carrying the picture ended");
}

/* The switch at the head of the queue cannot be made on this call (st_send_due says why): the call
 * ends, and is placed again when the station has released the line. A call starts on the first
 * panel, so on the new one the switch is as many '3's as lead from there to the panel after the one
 * shown now: all but the last go in front of it as 's', and with none to send it becomes an 'o'. */
static void st_redial(Station *S, long long now) {
  const int steps = (S->pos + 1) % S->cfg.cam_cycle;
  if (S->queued + steps - 1 > (int)sizeof S->queue) {
    st_pop(S);
    ST_SAY(S, "RESULT N fail (too many presses and switches are waiting already)\n");
    return;
  }
  if (steps == 0) {
    S->queue[0] = 'o';
  } else {
    memmove(S->queue + steps - 1, S->queue, (size_t)S->queued);
    memset(S->queue, 's', (size_t)(steps - 1));
    S->queued += steps - 1;
  }
  ST_SAY(S, "[station] next camera: not on this call -> placing the call again in %lld ms, to send '3' x%d first\n",
         S->cfg.redial_delay_ms, steps);
  S->again = 1;
  S->tries = S->cfg.redial_tries;
  st_end_call(S, now, NULL);
}

/* The held ring is answered and is the call from here: the station refuses a call while it rings.
 * An answered ring has its audio open, as when the app answers one. 1 = it is the call now. */
static int st_answer_ring(Station *S, const char *what, long long now) {
  if (!S->ring || S->phase != ST_CALL_NONE) return 0;
  int rc = S->ops->answer(S->ctx);
  if (rc < 0) return 0; /* it has ended, and that is about to be reported (station_ring_ended) */
  S->ring = 0;
  S->ring_early = 0;
  ST_SAY(S, "[station] ring: the station is ringing -> answering the ring call for the %s (%s)\n", what,
         rc ? "ok; the phone app stops ringing" : "FAILED, declining it");
  if (!rc) {
    /* Declined, so that the call can be placed instead: no ring is held any more. */
    if (S->cam_on_ring) st_camera_off(S, "the ring call ended, so did its picture");
    ST_SAY(S, "RING gone\n");
    return 0;
  }
  S->cam_on_ring = 0; /* a picture it showed is the call's from here */
  S->phase = ST_CALL_SETUP;
  S->kind = ST_KIND_RING;
  S->audio = ST_AUDIO_OPEN;
  S->audio_want = 0;
  S->placed_ms = now;
  return 1;
}

/* A call for `what`: the held ring answered when there is one, else placed, with the door's offer
 * or the camera's. `what` NULL is a pre-warm, which leaves a ring alone: nothing needs the call
 * yet, and answering would stop the phones ringing. 1 = a call is on its way; 0 = there is none,
 * and st_no_call says why. This is the one place a call is placed from, so it is where a station
 * that only receives calls is left alone. */
static int st_call(Station *S, const char *what, int camera, long long now) {
  if (S->ring) {
    if (!what) {
      ST_SAY(S, "[station] a doorbell ring is in progress; not opening a call now\n");
      return 0;
    }
    if (st_answer_ring(S, what, now)) return 1;
  }
  if (S->cfg.receives_only) {
    ST_SAY(S, "[station] no call for the %s: " ST_RECEIVES_ONLY ", and it is not ringing\n", what ? what : "pre-warm");
    return 0;
  }
  if (!S->ops->place(S->ctx, camera)) return 0;
  S->phase = ST_CALL_SETUP;
  S->kind = camera ? ST_KIND_CAMERA : ST_KIND_DOOR;
  S->audio_want = camera ? S->cfg.audio_at_start : 0;
  S->placed_ms = now;
  return 1;
}

/* The open-audio digit, once per call. `talk`: an announcement asks, and its option names the
 * digit (none = "send none"); everything else asks with the app's '4'. */
static void st_open_audio(Station *S, int talk, long long now) {
  char digit = talk ? S->cfg.talk_digit : '4';
  if (!digit) {
    S->audio = ST_AUDIO_OPEN_NODIGIT; /* the microphone or the camera, which need the digit, may still send it */
    ST_SAY(S, "[station] announce: no open-audio digit configured (sending none)\n");
    return;
  }
  if (now < S->tone_free_ms || now < S->audio_from_ms) return; /* at a later tick */
  if (!st_tone(S, digit, now)) {
    /* Not taken (the library sends no tone on a call without its sound up): the audio is still
     * shut, and the digit is tried again in a while, on this call only. It never went out, so this
     * sends nothing twice. Said once a call: it can keep failing for as long as the call lasts. */
    S->audio_from_ms = now + S->cfg.audio_retry_ms;
    if (!S->audio_failed++)
      ST_SAY(S, "[station] open-audio DTMF '%c' sent -> FAILED; tried again every %lld ms on this call\n", digit,
             S->cfg.audio_retry_ms);
    return;
  }
  S->audio = ST_AUDIO_OPEN;
  ST_SAY(S, "[station] open-audio DTMF '%c' sent -> ok%s\n", digit, S->audio_failed ? " (after failing)" : "");
}

/* ---- the queue -------------------------------------------------------------------------------- */

/* A press that has waited press_wait_ms for its turn is given up, and the control plane is told: a
 * door opens when it was asked to, or not at all. The control plane stops waiting for the answer at
 * a limit of its own, longer than this, and a tone that went out after that would open a door it
 * had been told would stay shut (behind a row of camera switches, three seconds each, a press
 * waited past it). The oldest press goes first, so the presses are still answered in the order they
 * came, as the control plane takes the answers. */
static void st_presses_expire(Station *S, long long now) {
  if (!S->cfg.press_wait_ms) return;
  while (S->presses > 0 && now - S->press_ms[0] >= S->cfg.press_wait_ms) {
    int i = 0;
    while (i < S->queued && !st_is_press(S->queue[i])) i++;
    if (i == S->queued) { /* (none there after all: nothing to give up) */
      S->presses = 0;
      return;
    }
    const char c = S->queue[i];
    const long long waited = now - S->press_ms[0];
    memmove(S->queue + i, S->queue + i + 1, (size_t)(S->queued - i - 1));
    S->queued--;
    st_press_out(S);
    ST_SAY(S, "[station] '%c' waited %lld ms for its turn -> given up\nRESULT %c fail (it waited too long for its turn)\n",
           c, waited, c);
  }
}

/* The head of the queue goes out when it may; the rest waits behind it. */
static void st_send_due(Station *S, long long now) {
  /* What is past its time is given up first, whoever finds it: the tick, or a command that comes
   * in the round before the tick (a round can be long: the media library holds the loop). */
  st_presses_expire(S, now);
  if (S->queued == 0 || S->phase != ST_CALL_UP) return;
  const char head = S->queue[0];
  if (head == '1' || head == '2') { /* a door or gate press */
    if (now < st_tone_at(S) || now < S->door_tone_from_ms) return;
    st_pop(S);
    int ok = st_tone(S, head, now);
    ST_SAY(S, "[station] sent DTMF '%c' (%s)\nRESULT %c %s\n", head, ok ? "ok" : "FAILED", head, ok ? "ok" : "fail (DTMF not sent)");
    S->used_ms = now;
    return;
  }
  if (head == 'o') {
    st_pop(S);
    ST_SAY(S, "[station] next camera: the call placed again starts on the panel asked for\nRESULT N ok\n");
    return;
  }
  if (head == '3' && (S->audio != ST_AUDIO_CLOSED || S->camera == ST_CAM_WAITING)) {
    /* Not on this call: with its audio open the station ignores a '3', and a sound-only call that
     * the camera waits behind is not the one whose picture is to change. The call has to be placed
     * again for it. That would cut an announcement, or place a camera call for a picture nobody
     * asked for. */
    /* Nor at a station that only receives calls: the call it made would end, and none follow. */
    const char *why = S->camera == ST_CAM_OFF ? "the audio is open on this call and no picture is up"
                      : S->in.talk_active || S->talk_waiting ? "an announcement has this call"
                      : S->cfg.receives_only ? "the call cannot be placed again: " ST_RECEIVES_ONLY : NULL;
    if (why) {
      st_pop(S);
      ST_SAY(S, "RESULT N fail (%s)\n", why);
      return;
    }
    if (now < S->tone_free_ms) return; /* the call is not ended on a tone that is still going out */
    st_redial(S, now);
    return;
  }
  /* A '3': the switch itself, or one on the way to it. */
  if (now < st_tone_at(S) || now < S->three_from_ms) return;
  S->used_ms = now;
  st_pop(S);
  if (!st_tone(S, '3', now)) {
    /* Not handed over: the station shows what it showed, and the switch is not made. What was
     * still to follow of it goes too: the rest of its way, and the '3' that would have answered. */
    if (head == 's') {
      while (S->queued > 0 && S->queue[0] == 's') st_pop(S);
      st_pop(S);
    }
    ST_SAY(S, "[station] next-camera DTMF '3' sent -> FAILED\nRESULT N fail (DTMF not sent)\n");
    return;
  }
  S->pos = (S->pos + 1) % S->cfg.cam_cycle;
  S->swap_until_ms = now + S->cfg.swap_pause_ms;
  S->audio_from_ms = now + S->cfg.switch_gap_ms;
  S->switch_nudge_until_ms = now + S->cfg.switch_nudge_ms;
  if (head == 's') ST_SAY(S, "[station] next-camera DTMF '3' sent -> ok (on the way to the panel asked for)\n");
  else ST_SAY(S, "[station] next-camera DTMF '3' sent -> ok\nRESULT N ok\n");
}

/* A press or a switch was asked for: it goes out now if it can, and the log says why if not. */
static void st_asked(Station *S, char c, long long now) {
  st_presses_expire(S, now); /* (before the count: a press given up here is not this one going out) */
  const int before = S->queued;
  st_send_due(S, now);
  if (S->queued < before || S->phase != ST_CALL_UP) return;
  if (S->queued > 1) ST_SAY(S, "[station] '%c' waits its turn (%d before it)\n", c, S->queued - 1);
  else if (now < S->swap_until_ms)
    ST_SAY(S, "[station] '%c' during the pause after a '3' -> sent in %lld ms\n", c, S->swap_until_ms - now);
}

/* ---- what the station and the media report ---------------------------------------------------- */

static void station_init(Station *S, const StationConfig *cfg, const StationOps *ops, void *ctx) {
  memset(S, 0, sizeof *S);
  S->cfg = *cfg;
  S->ops = ops;
  S->ctx = ctx;
  S->in.drained_ms_ago = -1;
  /* The viewer's microphone is held back from the start, until an M. A helper started anew (after
   * a crash, or for a changed account) is told nothing of the switch, which reads off by then, and
   * a talk.sh that waited in its open() of the FIFO would otherwise reach this helper's first call
   * whose audio is open (a press that answers a ring). */
  S->mic_muted = 1;
  S->ops->mic_mute(S->ctx, 1);
}

/* A doorbell ring arrived. 1 = it is held, unanswered, as the phones hold it: a press or an
 * announcement during it can answer it, the camera can show it. 0 = it is to be declined (a second
 * one, or rings are not held); the phones still ring. */
static int station_ring(Station *S) {
  if (S->ring || !S->cfg.hold_rings) return 0;
  S->ring = 1;
  S->ring_early = 0;
  ST_SAY(S, "[station] ring: holding the doorbell call unanswered (an announcement or door press "
            "during the ring answers it; the camera shows it without answering)\nRING held\n");
  return 1;
}

/* The held ring ended (answered elsewhere, or the caller gave up): a camera that showed it has no
 * picture any more. One that shows a call, or waits for its own, is not this ring's. */
static void station_ring_ended(Station *S) {
  if (!S->ring) return;
  S->ring = 0;
  S->ring_early = 0;
  if (S->cam_on_ring && S->phase == ST_CALL_NONE) st_camera_off(S, "the ring call ended, so did its picture");
  S->cam_on_ring = 0;
  ST_SAY(S, "RING gone\n");
}

/* The call's media runs: tones can go out. Reported again when the station restarts the media of
 * a call that is up, which only makes its picture a new one. */
static void station_media_up(Station *S, long long now) {
  if (S->phase == ST_CALL_NONE) return;
  if (S->phase == ST_CALL_SETUP) {
    S->phase = ST_CALL_UP;
    S->again = 0;
    S->pos = 0; /* every call starts on the first panel */
    S->three_from_ms = now + S->cfg.switch_gap_ms;
    /* The station connects the entrance panel to a call some time after the call's media is up:
     * on a 1760/16 (fw 1.6.0-4) 1-2 s, when the station starts sending its own audio, its picture
     * following at 2-3 s. A door or gate tone sent before that is lost (one at +0.05 s opened
     * nothing; at +3 s it opened). In the app the tone comes from a press made while watching the
     * picture, so seconds later. The first door/gate tone therefore waits for the station's first
     * audio (station_tick) plus tone_after_audio_ms, and never longer than first_tone_ms. */
    S->door_tone_from_ms = now + S->cfg.first_tone_ms;
    S->door_tone_hears = S->cfg.first_tone_ms > 0;
  }
  if (st_showing(S)) st_expect_picture(S, now);
}

/* The station ended the call, or refused it. */
static void station_call_ended(Station *S, long long now) {
  if (S->phase == ST_CALL_NONE) return;
  if (S->again && S->tries > 1) { /* (a call that is due again has not come up: its media ends that) */
    /* The call placed again was declined (the station is still busy with the last one): a longer
     * wait, and once more. */
    S->tries--;
    long long wait = S->cfg.redial_delay_ms * (S->cfg.redial_tries - S->tries + 1);
    ST_SAY(S, "[station] the call placed again ended before its media -> once more in %lld ms (%d left)\n", wait, S->tries);
    st_end_call(S, now, NULL);
    S->again_ms = now + wait;
    return;
  }
  if (S->in.talk_active) ST_SAY(S, "[station] announce: the station ended the call mid-clip\n");
  S->again = 0;
  st_end_call(S, now, "the station ended the call");
}

/* ---- the commands ----------------------------------------------------------------------------- */

/* V <address>: the camera. On a call that is up and carries a picture (an answered ring, a camera
 * call, a cloud-listed station's door call): that call's, from its next keyframe, also while a ring
 * is held beside it. Otherwise on the held ring: its picture without answering it, as the app's
 * "view camera", while the phones keep ringing. On a sound-only call (a phase-B door call): that
 * one ends and a camera call follows. With no call: the camera call. Answered CAMERA ok, or CAMERA
 * fail <why>. */
static void st_camera(Station *S, const char *arg, long long now) {
  char url[STATION_URL_MAX] = "";
  if (!arg || sscanf(arg, " %255s", url) < 1) {
    st_camera_fail(S, "no stream address given");
    return;
  }
  S->ops->publish(S->ctx, url); /* connects now: the viewer's tracks are there before the picture */
  st_forget_viewer(S);          /* ...and whoever takes it from here on is this request's viewer */
  S->camera = ST_CAM_ON;
  S->cam_on_ring = 0;
  /* The call that is up shows the station's camera, which is what was asked for: it is shown
   * before a ring that is held beside it, which nothing takes up while that call lasts (nor does a
   * press: st_answer_ring). Looked at the other way round, a ring that offers no picture failed a
   * viewer that call had a picture for. */
  const int up = S->phase == ST_CALL_UP;
  if (S->phase != ST_CALL_NONE &&
      (S->kind == ST_KIND_RING || S->kind == ST_KIND_CAMERA || S->ops->call_video(S->ctx, up))) {
    ST_SAY(S, "[station] camera: showing the call already up (%s%s)\n",
           S->kind == ST_KIND_RING ? "answered ring" : S->kind == ST_KIND_CAMERA ? "camera call" : "door call with video",
           up ? "" : ", media not up yet");
    if (up) {
      st_expect_picture(S, now);
      S->nudged_ms = now;
      S->ops->keyframe(S->ctx, "for the camera joining a live call");
    }
    /* The entrance sound option is the camera's, whether its call was placed for it or taken over. */
    if (S->cfg.audio_at_start) S->audio_want = 1;
    ST_SAY(S, "CAMERA ok\n");
    return;
  }
  if (S->ring) {
    if (!S->ops->ring_video(S->ctx)) {
      st_camera_fail(S, "no video on the ring call");
      return;
    }
    S->cam_on_ring = 1;
    if (S->ring_early) {
      /* Shown already (a viewer who left and came back while it still rings): early media can be
       * accepted only once, and where to send it was just renewed above. */
      ST_SAY(S, "[station] camera: the ringing call's picture is running already -> to the viewer again\n"
                "CAMERA ok\n");
      return;
    }
    int ok = S->ops->ring_show(S->ctx);
    ST_SAY(S, "[station] camera: showing the ringing call (early media, as the app's \"view camera\"; "
              "the phones keep ringing) -> %s\n", ok ? "ok" : "FAILED");
    if (!ok) {
      st_camera_fail(S, "early media refused");
      return;
    }
    S->ring_early = 1;
    ST_SAY(S, "CAMERA ok\n");
    return;
  }
  if (S->phase != ST_CALL_NONE) { /* a sound-only call */
    S->camera = ST_CAM_WAITING; /* keeps the camera and where it goes through the call's end */
    if (S->in.talk_active || S->talk_waiting || S->queued > 0 || now < S->tone_free_ms) {
      /* The sound-only call is in use: an announcement rides it (ending the call would cut the
       * clip and break its writer), a press waits for it, or its tone is still going out. That
       * finishes first; the keep-alive then ends the call, the camera call follows, and the
       * viewer waits for it. */
      ST_SAY(S, "[station] camera: the call up is audio only and in use -> the camera call follows it\n"
                "CAMERA ok\n");
      return;
    }
    ST_SAY(S, "[station] camera: the call up is audio only -> ending it and placing a camera call\n");
    st_end_call(S, now, "the call ended for the camera's own");
    ST_SAY(S, "CAMERA ok\n");
    return;
  }
  if (S->again) {
    /* Its call is due already: the one after a sound-only call, or a switch's. One placed now
     * would come inside the pause the station needs, and be declined. */
    ST_SAY(S, "[station] camera: its call is about to be placed\nCAMERA ok\n");
    return;
  }
  if (!st_call(S, "camera", 1, now)) {
    st_camera_fail(S, st_no_call(S));
    return;
  }
  ST_SAY(S, "CAMERA ok\n");
}

/* One command of the control plane (src/helperProtocol.ts): its letter, and for V its address. */
static void station_command(Station *S, char c, const char *arg, long long now) {
  S->ops->look(S->ctx, &S->in);
  switch (c) {
  case 'W':
    /* Pre-warm (a doorbell ring was announced): the call now, no tone, so that the press moments
     * later rides a call that is up. With video on it is the camera call, as the app opens its
     * camera screen before its slider and its next arrow can be used: "next camera" then switches
     * it with nobody watching. Its audio stays closed (a '4' would make the station ignore the
     * '3'). Held for prewarm_hold_ms; with no press the keep-alive lets it go. */
    if (st_call_coming(S)) {
      ST_SAY(S, "[station] pre-warm: a call is already up\n");
    } else if (st_call(S, NULL, S->cfg.video, now)) {
      S->audio_want = 0;
      ST_SAY(S, "[station] pre-warm: opening %s (hold %llds)\n", S->cfg.video ? "the camera call" : "call",
             S->cfg.prewarm_hold_ms / 1000);
    } else break;
    S->warm_until_ms = now + S->cfg.prewarm_hold_ms;
    break;
  case 'T':
    /* Announcement: a call for the clip, which arrives on the talk FIFO (talkout.h). Its audio is
     * opened when the call's media runs (the tick), and the call held until the clip must have
     * started. */
    if (S->phase == ST_CALL_UP) ST_SAY(S, "[station] announce: requested -> riding the call already up\n");
    else if (st_call_coming(S)) ST_SAY(S, "[station] announce: requested -> a call is on its way already\n");
    else if (!S->cfg.receives_only) ST_SAY(S, "[station] announce: requested -> placing a call to the station\n");
    if (!st_call_coming(S) && !st_call(S, "announcement", 0, now)) {
      ST_SAY(S, "[station] announce: FAILED -- %s\n", st_no_call(S));
      break;
    }
    S->talk_asked_ms = now;
    S->talk_waiting = 1;
    S->talk_ready_said = 0;
    break;
  case 'Q':
    /* The microphone switch went off: the viewer's voice is discarded from now on, and the audio
     * is no longer wanted open for it (a call placed again must not reopen it). Nothing is closed
     * on the call that is up, so an M brings the voice back at once. */
    if (!S->mic_muted) ST_SAY(S, "[station] microphone: switched off -> discarding its audio\n");
    S->mic_muted = 1;
    S->ops->mic_mute(S->ctx, 1);
    S->mic_until_ms = 0;
    break;
  case 'M':
    /* Two-way audio: the viewer is about to talk. The audio of the call that is up is opened, as
     * by the app's open-audio button; with only a held ring (the camera shows it), the ring is
     * answered, as by the app's answer button. With neither it is ignored: the control plane sends
     * this for a camera being viewed, so a call is up or being placed again, and a request must
     * not open the audio of some later call. Ignored, it lets nothing through either: the voice
     * would reach the next call whose audio is open (a press that answers a ring) with no M for it. */
    if (!st_call_coming(S)) {
      if (!S->ring) {
        ST_SAY(S, "[station] microphone: requested with no call up -> ignored\n");
        break;
      }
      /* The app's answer button, and nothing else: a ring that cannot be answered any more (it
       * ended, or the station refused the answer) leaves nobody to talk to, and no call is placed
       * for the microphone instead. */
      if (!st_answer_ring(S, "microphone", now)) {
        ST_SAY(S, "[station] microphone: the ring could not be answered -> ignored\n");
        break;
      }
    }
    if (S->mic_muted) ST_SAY(S, "[station] microphone: switched on -> passing its audio on\n");
    S->mic_muted = 0;
    S->ops->mic_mute(S->ctx, 0);
    S->mic_until_ms = now + S->cfg.mic_wait_ms;
    S->used_ms = now; /* switched on, it uses the call as a press does: the voice has the keep-alive to come */
    ST_SAY(S, "[station] microphone: requested -> %s\n",
           S->audio == ST_AUDIO_OPEN ? "the call's audio is open already"
           : S->phase == ST_CALL_UP && !st_switch_waits(S) ? "opening the audio of the call up"
                                                           : "the audio opens once the call's media runs");
    break;
  case 'V':
    st_camera(S, arg, now);
    break;
  case 'H':
    /* Hang up. A press that waits for this call still goes out first (the tick), and nothing
     * else: the switches that wait are given up, the announcement too, the camera stops, and the
     * audio is not opened any more for anything. */
    if (S->in.talk_active) ST_SAY(S, "[station] announce: hang-up requested while a clip plays -> cutting it short\n");
    S->talk_waiting = 0;
    S->talk_until_ms = 0;
    S->audio_want = 0;
    S->mic_until_ms = 0;
    st_switches_fail(S, "hung up");
    st_camera_off(S, "hung up");
    S->again = 0; /* a call that was to be placed again is not, nor is one tried again */
    if (S->phase == ST_CALL_NONE) st_end_call(S, now, "hung up"); /* none is coming now: what waited for it fails */
    else S->release = 1;
    break;
  case 'N':
    /* The next camera: a '3', in its turn. On a call whose audio is open the call is placed again
     * for it (st_send_due says when and why). */
    if (!st_call_coming(S)) {
      ST_SAY(S, "RESULT N fail (no call up)\n");
      break;
    }
    if (st_full(S)) {
      /* (Answered ahead of the ones that wait, while the control plane takes the answers of a kind
       * in the order of its commands: it sends no more than this many, so this is for whoever else
       * writes the commands.) */
      ST_SAY(S, "RESULT N fail (too many presses and switches are waiting already)\n");
      break;
    }
    S->queue[S->queued++] = '3';
    st_asked(S, 'N', now);
    break;
  case '1':
  case '2':
    /* A door or gate press: on the call that is up, in its turn; with no call coming, one is
     * placed for it (or the held ring answered). */
    if (st_full(S)) {
      ST_SAY(S, "RESULT %c fail (too many presses and switches are waiting already)\n", c);
      break;
    }
    S->queue[S->queued++] = c;
    S->press_ms[S->presses++] = now;
    if (!st_call_coming(S) && !st_call(S, c == '1' ? "door" : "gate", 0, now)) {
      st_fail_queue(S, st_no_call(S));
      break;
    }
    st_asked(S, c, now);
    break;
  default:
    break;
  }
}

/* ---- time passing ----------------------------------------------------------------------------- */

/* Everything that is due at `now`. Called every 50 ms or so, after what the round brought. */
static void station_tick(Station *S, long long now) {
  const StationConfig *c = &S->cfg;
  S->ops->look(S->ctx, &S->in);

  /* The station's first audio on the call: the panel is connected, and the first door or
   * gate tone goes tone_after_audio_ms after it, if that is sooner than first_tone_ms. */
  if (S->door_tone_hears && S->phase == ST_CALL_UP && S->in.audio_recv > 0) {
    S->door_tone_hears = 0;
    const long long at = now + c->tone_after_audio_ms;
    if (at < S->door_tone_from_ms) S->door_tone_from_ms = at;
    ST_SAY(S, "[station] station audio heard: door/gate tones from %lld ms on\n",
           S->door_tone_from_ms > now ? S->door_tone_from_ms - now : 0);
  }

  /* A call that is due to be placed again: once the station has released the line. Not while it
   * rings: it takes no call then, and the ring is not answered for this one, which would stop the
   * phones for a picture and then end the visitor's call for the switch. What waited is told, and
   * a viewer who asks again is shown the ring (st_camera). */
  if (S->phase == ST_CALL_NONE && S->again && now >= S->again_ms) {
    const char *why = S->ring ? "the station is ringing" : st_call(S, "camera", 1, now) ? NULL : st_no_call(S);
    if (why) {
      S->again = 0;
      st_waiters_fail(S, why);
      /* The microphone's wish for open audio was for the call that is not coming, and so was its
       * voice: the end of the call before kept it for this one (st_end_call), and a press that
       * answers the ring would carry it to the visitor. */
      S->mic_until_ms = 0;
      st_hold_voice(S, "the call it was kept for is not coming");
      if (S->camera != ST_CAM_OFF && !S->cam_on_ring) st_camera_fail(S, why);
    }
  }

  /* Two-way audio: while the viewer's voice arrives the call is in use and, unless the microphone
   * is switched off, its audio stays wanted. */
  if (S->in.mic_active) {
    if (!S->mic_muted) S->mic_until_ms = now + c->mic_linger_ms;
    S->used_ms = now;
  }
  /* The call's audio: opened for the entrance's sound, an announcement or the microphone, but not
   * while a switch waits for its turn (after the '4' the station would ignore its '3'). */
  const int mic_wanted = now < S->mic_until_ms;
  const int talk = S->talk_waiting || S->in.talk_active;
  if (S->phase == ST_CALL_UP && !st_switch_waits(S)) {
    /* The microphone and the entrance's sound for the camera always need the app's '4': an
     * announcement set up to send no digit (announce_open_audio off) does not stand for it. */
    const int needs_four = mic_wanted || S->audio_want;
    if (needs_four && S->audio == ST_AUDIO_OPEN_NODIGIT) S->audio = ST_AUDIO_CLOSED;
    if ((needs_four || talk) && S->audio == ST_AUDIO_CLOSED) st_open_audio(S, talk && !needs_four, now);
  }
  /* The presses and switches that wait: one, and the next when that one is out. */
  st_send_due(S, now);

  /* The announcement: the call is held for the clip until it must have started; while it plays
   * the call is in use; after it the keep-alive counts from its end. */
  if (S->talk_waiting && S->phase == ST_CALL_UP && !S->talk_ready_said) {
    S->talk_ready_said = 1;
    ST_SAY(S, "[station] announce: call ready %lld ms after the request; waiting for the clip\n", now - S->talk_asked_ms);
    S->talk_until_ms = now + c->talk_start_ms;
  }
  if (S->in.talk_active) {
    S->talk_waiting = 0;
    S->talk_until_ms = 0;
    S->used_ms = now;
  }
  if (S->in.talk_clips != S->talk_clips) { /* also a clip too short to have been seen playing */
    S->talk_clips = S->in.talk_clips;
    S->talk_waiting = 0;
    S->talk_until_ms = 0;
    S->used_ms = now;
    if (S->phase != ST_CALL_NONE) S->ops->audio_stats(S->ctx, "after the clip");
    ST_SAY(S, "[station] announce: done; holding the call %llds for a follow-up\n", c->keepalive_ms / 1000);
  }
  if (S->talk_waiting && S->talk_until_ms && now > S->talk_until_ms) {
    ST_SAY(S, "[station] announce: no audio arrived within %llds of the call coming up; releasing the hold\n",
           c->talk_start_ms / 1000);
    S->talk_waiting = 0;
    S->talk_until_ms = 0;
  }

  /* H: now, once no press waits for this call and the last tone is out. */
  if (S->release && S->queued == 0 && now >= S->tone_free_ms) {
    ST_SAY(S, "[station] release requested -> hanging up\n");
    st_end_call(S, now, "hung up");
  }

  /* A call that does not come up. */
  if (S->phase == ST_CALL_SETUP && now - S->placed_ms > c->setup_ms) {
    ST_SAY(S, "[station] no media within %llds (station busy / rejected?)\n", c->setup_ms / 1000);
    S->again = 0;
    st_end_call(S, now, "the call never came up");
  }

  /* After a switch the new panel's first frames may belong to a picture we hold no keyframe of:
   * keyframes are asked for a while. The call is fine either way. */
  if (S->phase == ST_CALL_UP && st_showing(S) && S->switch_nudge_until_ms) {
    if (now >= S->switch_nudge_until_ms) S->switch_nudge_until_ms = 0;
    else st_nudge(S, "after the camera switch", now);
  }
  /* The picture that is expected: at its first keyframe the viewer's clock starts and the control
   * plane is told; with none in time it is given up, so that go2rtc starts over instead of
   * holding a stream without a picture. */
  if (S->phase == ST_CALL_UP && st_showing(S) && S->keyframe_until_ms) {
    if (S->in.keyframe_seen) {
      S->keyframe_until_ms = 0;
      if (!S->watch_ms) S->watch_ms = now;
      if (S->camera != ST_CAM_LIVE) {
        S->camera = ST_CAM_LIVE;
        ST_SAY(S, "[station] keyframe received -> video started\nCAMERA live\n");
      }
    } else if (now >= S->keyframe_until_ms) {
      /* No picture came. The camera's own call is given up for that, so that go2rtc starts over
       * with a new one. Unless something else uses the call: a press or a switch that waits, a tone
       * that is going out, an announcement, the viewer's voice. Then only the camera stops, and the
       * call ends on its keep-alive when that is done. */
      const int used = S->queued > 0 || now < S->tone_free_ms || S->talk_waiting || S->in.talk_active || S->in.mic_active;
      S->keyframe_until_ms = 0;
      if (S->kind == ST_KIND_CAMERA && !used) {
        ST_SAY(S, "[station] no keyframe within window -> hanging up (panel busy?)\n");
        st_end_call(S, now, "no picture came");
      } else st_camera_off(S, "no keyframe within the window on this call");
    } else st_nudge(S, "-- no IDR yet", now);
  }
  /* Packets of the picture were lost on their way while someone watches: the relay holds it back
   * until a keyframe (h264rtp.h), so one is asked for, as the app's decoder does. */
  if (S->phase == ST_CALL_UP && st_showing(S) && S->in.want_keyframe && !S->keyframe_until_ms && !S->switch_nudge_until_ms)
    st_nudge(S, "-- video packets were lost", now);

  /* Nobody took the picture for idle_ms: the viewer is gone, not just reconnecting. The picture
   * stops; a camera call then ends after the keep-alive (a viewer who comes straight back rides
   * it). A camera that still waits for its own call is not being watched yet, and one whose call
   * is being placed again is judged anew from that call's picture (st_end_call). */
  if (S->in.drained_ms_ago >= 0 && st_showing(S)) S->watch_ms = now - S->in.drained_ms_ago;
  const int watched = st_showing(S) && S->watch_ms && now - S->watch_ms < c->idle_ms;
  if (st_showing(S) && S->watch_ms && !watched) {
    st_camera_off(S, "no viewer for a while");
    S->used_ms = now;
  }

  /* Nothing uses the call any more: the line is the station's again. A press or a switch that
   * waits, a pre-warm, an announcement that is expected, a camera that is watched or waits for
   * the picture of its call keep it; the microphone switched on, a clip that plays and a voice that
   * arrives are uses of it (used_ms). The picture is waited for, for its keyframe window, on a
   * camera call and on an answered ring, whose picture is expected anew once its media runs and
   * again for a viewer who comes back: until it comes nobody can be watching, and the ring is the
   * visitor's call, which a camera call placed for the next try would not be. A door call is not
   * held for one: it ends on its keep-alive, and the viewer's next try gets a camera call. */
  const int awaiting_picture = S->camera == ST_CAM_ON && S->keyframe_until_ms != 0 && S->kind != ST_KIND_DOOR;
  if (S->phase == ST_CALL_UP && S->queued == 0 && !watched && !awaiting_picture &&
      now - S->used_ms > c->keepalive_ms && now > S->warm_until_ms && now > S->talk_until_ms) {
    ST_SAY(S, "[station] keep-alive idle -> hanging up\n");
    st_end_call(S, now, "the call ended");
  }
}

/* The helper ends: so does its call, and what waits is told. */
static void station_stop(Station *S, long long now) {
  S->again = 0;
  st_camera_off(S, "the helper is stopping"); /* also one that waits for its own call: none follows */
  st_end_call(S, now, "the helper is stopping");
}

#endif /* URMET_STATIONCORE_H */
