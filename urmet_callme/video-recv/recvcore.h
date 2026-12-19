/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * recvcore.h - what the camera receiver does with the call a panel makes to it, apart from how.
 *
 * recv.c talks to liblinphone, to the media threads and to the control plane; what to do next is
 * decided here, from what happened and what time it is, and nothing here knows any of the three:
 * no liblinphone, no clock, no file (stationcore.h is the same split for the 2Voice helper).
 * Everything this code does goes out through RecvOps, and everything it learns comes in through
 * the functions at the end of this file, but for the state of the media threads, which it looks at
 * itself when it is about to act (ops->look). test/recvcore_test.c walks it through a call, a ring
 * or an announcement in a few microseconds.
 *
 * WHAT THERE IS TO KNOW ABOUT AN IPERCOM PANEL, all of it measured on one or read in the official
 * app:
 *   - The panel calls us. The control plane asks the place for a camera, and the panel's call
 *     comes to the camera account, where it is answered. ONE call at a time: a second one is
 *     declined, because answering it would put the first on hold, and a panel with a call on hold
 *     takes no camera request until its session timer runs out (minutes).
 *   - A panel that rings ignores camera requests, so the ring itself is held here, unanswered,
 *     like the phones hold it. It can be shown without answering it (early media, the app's "view
 *     camera" on its incoming-call screen: the phones keep ringing), or answered: for an
 *     announcement, or because the viewer talks (the app's answer button). Answered, it is the
 *     call.
 *   - A picture starts at a keyframe. A panel does not always send one when a call starts, so
 *     one is asked for, once a second, until the relay has passed one on; a call that shows none
 *     in keyframe_ms is given up, so that go2rtc starts over with a new one. Its media starts inside
 *     the answer (recv.c answer_call); a call whose media has not started in setup_ms is ended too,
 *     so that what waits for it is told instead of waiting on a call that never runs.
 *   - The call's audio is opened the way the app opens it, with a re-INVITE. liblinphone refuses
 *     to send one while another request of ours is unanswered on the call, and a keyframe request
 *     is such a request (a SIP INFO): on a real panel the re-INVITE failed that way two times out
 *     of three. So an attempt that could not go out is repeated until it does, and no keyframe is
 *     asked for meanwhile (rc_audio_pending).
 *   - Nobody hangs up for a viewer who just closes the card: go2rtc stops taking the stream, and a
 *     call nobody has taken a packet of for idle_ms is ended here.
 *
 * THE LINES for the control plane (src/helperProtocol.ts) are all said here, in the order things
 * happened: CALL answered, live, hangup <why>, over; RING held <panel>, answered, shown, dark,
 * gone; TALK done <n>. A call is reported from the moment it is taken to its "CALL over", and
 * what this code ends by itself says why first ("CALL hangup"); what the control plane asked to
 * be ended does not.
 *
 * THE STATES:
 *   the call    RC_CALL_NONE, RC_CALL_SETUP (answered, no media yet), RC_CALL_UP
 *   and, beside it: a doorbell ring that is held unanswered (ring), whose picture may be on its
 *   way to the viewer (ring_source); an announcement that is expected (talk_want), and whether the
 *   clip that plays is its own (talk_earlier, talk_begun); the viewer's microphone (mic_want,
 *   mic_muted).
 *
 * Times are milliseconds of a clock that only goes forward and is never 0; a time of 0 means
 * "none". Every function is to be called from one thread, and none from inside an op: what an op
 * brings about (the media of a ring it answered) is reported when the op has returned. recv.c
 * queues what liblinphone reports for that reason.
 */
#ifndef URMET_RECVCORE_H
#define URMET_RECVCORE_H

#include <stdio.h>
#include <string.h>

#define RECV_URL_MAX 256 /* the camera's address at go2rtc (campub.h: CAMPUB_URL_MAX) */

typedef enum { RC_CALL_NONE, RC_CALL_SETUP, RC_CALL_UP } RcCall;
/* What becomes of a panel's call that has just come (recv_call). */
typedef enum { RC_DECLINE, RC_ANSWER, RC_ANSWER_OPEN } RcAnswer;

typedef struct RecvConfig {
  long long setup_ms;           /* a call answered whose media has not started by then is ended */
  long long idle_ms;            /* a call nobody took a packet of for this long is ended */
  long long keyframe_ms;        /* a call's picture may take this long to start */
  long long nudge_ms;           /* between two requests for a keyframe */
  long long talk_call_ms;       /* T with no call up: the panel's call and its media must come by then */
  long long talk_start_ms;      /* ...and the clip must start within this of the audio being opened */
  long long audio_retry_ms;     /* between two attempts to open the call's audio */
  long long audio_retry_log_ms; /* a line this often while they keep failing */
  int audio_at_answer;          /* answer the camera call with its audio open (recv.c: g_audio_at_answer) */
} RecvConfig;

/* What the media threads report, as it stands when it is looked at (ops->look): at the start of
 * every tick, before anything there resets it, and at an announcement's request (T, R) and the
 * word that its clip has begun (P), which need to know whether a clip plays, or has ended, at that
 * moment. */
typedef struct RecvInputs {
  int keyframe_seen;        /* the relay has passed a keyframe on since the last expect_picture */
  long long drained_ms_ago; /* a viewer last took a packet this long ago; -1 = none has, since the
                               viewer was last forgotten */
  int want_keyframe;        /* the relay holds the picture back: packets of it were lost */
  int talk_active;          /* an announcement's clip is playing */
  long talk_clips;          /* clips played to their end so far */
  int mic_active;           /* the viewer's microphone is being heard */
} RecvInputs;

/* What the core has done to the world. "The call" is the one call there is. */
typedef struct RecvOps {
  /* What the media threads report at this moment. */
  void (*look)(void *ctx, RecvInputs *in);
  /* Answer the held ring, as the app answers one (its sound both ways, its picture received).
   * 1 = answered: it is the call from here; 0 = it could not be (it is declined then); -1 = it had
   * ended already. In each case it is no longer the ring, and its end is not reported as one. */
  int (*ring_answer)(void *ctx);
  /* Does the held ring offer a picture? */
  int (*ring_video)(void *ctx);
  /* Take the held ring's picture without answering it (early media). 1 = done. */
  int (*ring_show)(void *ctx);
  /* The call is over when this returns: an in-dialog BYE if it still was up, and let go of. */
  void (*end)(void *ctx);
  /* Is the call's audio open both ways, by what was agreed? */
  int (*audio_is_open)(void *ctx);
  /* The app's "open audio": a re-INVITE with the audio both ways. 1 = it went out; 0 = the call
   * cannot take one now (it is in the middle of a change, or a request of ours is unanswered on it). */
  int (*open_audio)(void *ctx);
  /* Ask the panel for a keyframe. */
  void (*keyframe)(void *ctx);
  /* Where the camera goes from now on; "" = nowhere. */
  void (*publish)(void *ctx, const char *url);
  /* Which media session feeds the viewer: the one whose media is built next, or was built under
   * this number. */
  void (*source)(void *ctx, int n);
  /* Whoever watches from here on has not seen the picture's beginning: video from the next keyframe. */
  void (*fresh_viewer)(void *ctx);
  /* A new picture is expected: no keyframe counts as seen. */
  void (*expect_picture)(void *ctx);
  /* The picture is nobody's any more: no viewer counts as there. */
  void (*forget_viewer)(void *ctx);
  /* The viewer's microphone is discarded (1) or passed on (0). */
  void (*mic_mute)(void *ctx, int muted);
  /* Lines for the control plane (CALL, RING, TALK) and for the log ("[recv] ..."). */
  void (*say)(void *ctx, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
} RecvOps;

typedef struct Recv {
  RecvConfig cfg;
  const RecvOps *ops;
  void *ctx;
  RecvInputs in;

  RcCall phase;
  /* Where the camera goes: go2rtc's address for the stream of the viewer who is waiting, as the
   * last V gave it ("" = nobody watches, e.g. a call placed for an announcement: nothing is
   * relayed). It takes effect when a picture starts, never by itself: a call that is up keeps
   * going where it goes until a K. */
  char viewer[RECV_URL_MAX];

  int ring; /* a doorbell ring is held unanswered */
  /* The ring's early media and a camera call to another panel can run side by side (a viewer who
   * looks at the ringing panel and then opens another camera). Only one of them is what the
   * viewer should get: each has a number of its own, and ops->source says which one feeds the
   * publisher. */
  int source_seq;  /* the last number handed out */
  int ring_source; /* the held ring's, while its picture is taken (it is on view); 0 = it is not */
  int call_source; /* the call's */

  /* an announcement (T, R) */
  int talk_want;           /* a clip is expected: on this call, or on the next one */
  long talk_seq;           /* the T's and R's so far: "TALK done <n>" says which one is over */
  long long talk_until_ms; /* ...and it is given up here */
  long talk_clips;
  /* Whose is the clip that ends. A T replaces the one before, whose clip may still play: the control
   * plane plays announcements in turn, but asks for the next one once the wait for the end of the one
   * before has been given up (the backstops in announce.ts and video.ts), and the two clips can then
   * follow each other in the FIFO or run into one: what plays when an announcement is asked for is an
   * earlier one's (talk_earlier), and its end is not this one's, until this one's own clip is on its
   * way into the FIFO (P: talk_begun). */
  int talk_earlier;
  int talk_begun;

  /* the call's audio */
  int audio_open;             /* found open, or its re-INVITE is out */
  int audio_tries;            /* attempts on this call that could not go out */
  long long audio_retry_ms;   /* the next one */
  long long audio_first_ms;   /* the first one */
  long long audio_logged_ms;  /* when it was last said that they fail */
  int mic_want;               /* M: open this call's audio for the viewer's microphone */
  int mic_muted;

  /* the picture */
  long long setup_until_ms;    /* the media of the call answered is awaited until here (RC_CALL_SETUP) */
  long long keyframe_until_ms; /* the call's first keyframe is awaited until here (only of a call that is up) */
  long long nudged_ms;         /* the last request for one */
  int keyframe_for_viewer;     /* K: one is to be asked for, for the viewer who came */
  long long watch_ms;          /* when someone was last known to be there; 0 = the idle time is not running */
} Recv;

#define RC_SAY(R, ...) ((R)->ops->say((R)->ctx, __VA_ARGS__))

/* ---- small things ---------------------------------------------------------------------------- */

static void rc_mic_mute(Recv *R, int muted) {
  R->mic_muted = muted;
  R->ops->mic_mute(R->ctx, muted);
}

/* Whoever took the picture so far is not the viewer of the call whose media now runs: its idle
 * time is not running. */
static void rc_forget_viewer(Recv *R) {
  R->ops->forget_viewer(R->ctx);
  R->watch_ms = 0;
}

static void rc_nudge(Recv *R, const char *why, long long now) {
  if (R->nudged_ms && now - R->nudged_ms < R->cfg.nudge_ms) return;
  R->nudged_ms = now;
  R->ops->keyframe(R->ctx);
  RC_SAY(R, "[recv] requesting keyframe (VFU + INFO) %s\n", why);
}

/* ---- the announcement ------------------------------------------------------------------------ */

/* The announcement is over (played, given up, or its call ended): the control plane is told. */
static void rc_talk_done(Recv *R, const char *why) {
  if (!R->talk_want) return; /* said once: a clip nobody is waiting for is nobody's */
  R->talk_want = 0;
  R->talk_until_ms = 0;
  R->talk_earlier = 0;
  R->talk_begun = 0;
  RC_SAY(R, "[recv] announce: %s\nTALK done %ld\n", why, R->talk_seq);
}

/* The clip that played when the announcement now expected was asked for has ended: an earlier
 * one's (talk_earlier). This one's clip is still to come, and has talk_start_ms to start, as after
 * its audio was opened. */
static void rc_earlier_clip_over(Recv *R, long long now) {
  if (!R->in.talk_active) R->talk_until_ms = now + R->cfg.talk_start_ms;
  RC_SAY(R, "[recv] announce #%ld: the clip before it has played; waiting for its own\n", R->talk_seq);
}

/* ---- the call's audio ------------------------------------------------------------------------- */

/* Per call: nothing has asked for the audio to be opened yet. */
static void rc_audio_reset(Recv *R) {
  R->audio_open = 0;
  R->audio_tries = 0;
  R->audio_retry_ms = 0;
}

/* The audio of the call is wanted open and its re-INVITE has not gone out yet: no keyframe may be
 * asked for now, the request would keep the dialog busy and the re-INVITE out. */
static int rc_audio_pending(const Recv *R) {
  return (R->talk_want || R->mic_want) && R->phase == RC_CALL_UP && !R->audio_open;
}

/* The app's Ipercom "open audio". `what` = who asked, for the log. 1 = the re-INVITE went out, or
 * the audio is open already; 0 = it could not go out yet, and is tried again at audio_retry_ms. */
static int rc_open_audio(Recv *R, const char *what, long long now) {
  if (R->ops->audio_is_open(R->ctx)) {
    R->audio_open = 1;
    RC_SAY(R, "[recv] %s: the call's audio is already open (sendrecv)\n", what);
    return 1;
  }
  if (!R->audio_tries) R->audio_first_ms = now;
  if (R->ops->open_audio(R->ctx)) {
    R->audio_open = 1;
    if (R->audio_tries)
      RC_SAY(R, "[recv] %s: opening the call's audio (re-INVITE, audio sendrecv) -> sent, on attempt %d, "
                "%lld ms after the first\n", what, R->audio_tries + 1, now - R->audio_first_ms);
    else
      RC_SAY(R, "[recv] %s: opening the call's audio (re-INVITE, audio sendrecv) -> sent\n", what);
    R->audio_tries = 0;
    return 1;
  }
  /* Not sent, so nothing is renegotiating and the call is as it was: again shortly. */
  if (!R->audio_tries || now - R->audio_logged_ms >= R->cfg.audio_retry_log_ms) {
    R->audio_logged_ms = now;
    RC_SAY(R, "[recv] %s: the re-INVITE for the call's audio cannot go out yet (the call is in the middle "
              "of a change, or another request of ours, a keyframe INFO, is still unanswered on it); "
              "attempt %d, retrying every %lld ms\n",
           what, R->audio_tries + 1, R->cfg.audio_retry_ms);
  }
  R->audio_tries++;
  R->audio_retry_ms = now + R->cfg.audio_retry_ms;
  return 0;
}

/* ---- the call --------------------------------------------------------------------------------- */

/* A call is taken: everything that is per call starts clean, BEFORE it is answered, because its
 * media is built inside the answer: the number its session feeds the viewer under, and the picture
 * that is expected of it. The microphone is held back on every call until an M says otherwise,
 * whatever the call before left behind: nobody may open a camera and find the microphone live. */
static void rc_call_begins(Recv *R, int source) {
  R->phase = RC_CALL_SETUP;
  R->setup_until_ms = 0; /* counted from the round that finds it answered (recv_tick) */
  R->call_source = source;
  R->ops->source(R->ctx, source);
  R->ops->expect_picture(R->ctx);
  rc_audio_reset(R);
  rc_mic_mute(R, 1);
}

/* The call is over, ended here or by the panel: what was the call's goes with it, an announcement
 * that was for it too, and the control plane is told. A camera SWITCH waits for this line before
 * it asks for the next call, as the app does (its swap state sends the next request on the call's
 * end). */
static void rc_call_over(Recv *R) {
  R->phase = RC_CALL_NONE;
  R->ops->publish(R->ctx, ""); /* the viewer's stream ends with the call that carried it */
  R->mic_want = 0;             /* per call: the viewer's microphone asks again for the next one */
  rc_mic_mute(R, 1);           /* ...and the voice goes with the call it was switched on for: the
                                  control plane says nothing more to a switch whose call is gone,
                                  and a ring shown next (early media) is no call an M was given for */
  R->keyframe_until_ms = 0;    /* ...its picture is not awaited any more */
  R->keyframe_for_viewer = 0;  /* ...and a keyframe that was still to be asked for was for this one */
  rc_talk_done(R, "the call ended");
  RC_SAY(R, "CALL over\n");
}

/* End the call that is up: the in-dialog BYE the official app sends too. */
static void rc_end(Recv *R) {
  R->ops->end(R->ctx);
  rc_call_over(R);
}

/* Answer the held ring like the app answers one, and make it THE call. `what` = what it is answered
 * for (the log). 1 = answered. */
static int rc_answer_ring(Recv *R, const char *what) {
  if (!R->ring || R->phase != RC_CALL_NONE) {
    /* Said again when the ring went just before the command came: whoever asked for the answer
     * hears that there is none, instead of waiting for it. */
    if (!R->ring) RC_SAY(R, "RING gone\n");
    return 0;
  }
  /* A ring that was on view stays the source it was: answering may or may not rebuild its media.
   * Its stream to the viewer, if any, now ends with the call (or below). */
  const int source = R->ring_source ? R->ring_source : ++R->source_seq;
  R->ring = 0;
  R->ring_source = 0;
  rc_call_begins(R, source);
  const int rc = R->ops->ring_answer(R->ctx);
  if (rc < 0) { /* it is over already: nothing to answer */
    R->phase = RC_CALL_NONE;
    R->ops->publish(R->ctx, "");
    RC_SAY(R, "RING gone\n");
    return 0;
  }
  /* No longer a ring that is held: THE call, from here. */
  RC_SAY(R, "RING answered\n[recv] ring: answering the doorbell call for the %s (%s)\n", what,
         rc ? "ok; the phones stop ringing" : "FAILED, declining it");
  if (!rc) {
    R->phase = RC_CALL_NONE;
    R->ops->publish(R->ctx, "");
    RC_SAY(R, "CALL over\n"); /* what "RING answered" began is over */
    return 0;
  }
  return 1;
}

/* E: show the held ring on the camera without answering it, the app's check and call
 * (LinphoneSipCallActionPerformer.acceptEarlyMedia). The viewer's address came with the V before
 * it. The stream to the viewer belongs to this process, not to the call's media, so it stays up
 * while the ring is answered. Whoever asked hears whether there is a picture, like every other
 * command: RING shown, RING dark, or RING gone. */
static void rc_ring_picture(Recv *R) {
  if (!R->ring) {
    RC_SAY(R, "[recv] ring: camera asked for the ring, but none is held\nRING gone\n");
    return;
  }
  if (R->ring_source) {
    /* Its media is running already (the viewer looked at another camera meanwhile, or left and
     * came back): it is the source again, to the address the viewer is waiting at now. */
    RC_SAY(R, "[recv] ring: its picture is running already -> to the viewer again\n");
    R->ops->source(R->ctx, R->ring_source);
    R->ops->publish(R->ctx, R->viewer);
    R->ops->fresh_viewer(R->ctx);
    RC_SAY(R, "RING shown\n");
    return;
  }
  if (!R->ops->ring_video(R->ctx)) {
    RC_SAY(R, "RING dark\n");
    return;
  }
  const int source = ++R->source_seq; /* the media of this ring is the source now */
  R->ops->source(R->ctx, source);
  R->ops->publish(R->ctx, R->viewer);
  R->ops->expect_picture(R->ctx);
  const int ok = R->ops->ring_show(R->ctx);
  RC_SAY(R, "[recv] ring: showing it on the camera (early media; the phones keep ringing) -> %s\n", ok ? "ok" : "FAILED");
  if (ok) R->ring_source = source;
  else R->ops->publish(R->ctx, "");
  RC_SAY(R, ok ? "RING shown\n" : "RING dark\n");
}

/* ---- what happens: liblinphone's reports ------------------------------------------------------ */

static void recv_init(Recv *R, const RecvConfig *cfg, const RecvOps *ops, void *ctx) {
  memset(R, 0, sizeof *R);
  R->cfg = *cfg;
  R->ops = ops;
  R->ctx = ctx;
  rc_mic_mute(R, 1); /* held back until an M, from the start */
}

/* A doorbell ring has come to one of the places' doorbell accounts. 1 = it is held, unanswered and
 * ringing like the phones; 0 = it is to be declined, for us only (a 486: the registrar keeps
 * ringing the other bindings). ONE is held, and none while a call is up. */
static int recv_ring(Recv *R, const char *panel) {
  if (R->ring || R->phase != RC_CALL_NONE) {
    RC_SAY(R, "[recv] ring: from %s while %s -> leaving it to the phones\n", panel,
           R->ring ? "another ring is held" : "a call is up");
    return 0;
  }
  R->ring = 1;
  RC_SAY(R, "[recv] ring: holding the doorbell call from %s unanswered (an announcement to this panel "
            "answers it)\nRING held %s\n", panel, panel);
  return 1;
}

/* The held ring ended before anyone needed it (answered elsewhere, or the panel gave up). */
static void recv_ring_ended(Recv *R) {
  if (!R->ring) return;
  /* A ring that was on view took its picture with it: that viewer's stream ends. Not when a call
   * is up: then the stream is that call's (a camera call to another panel, answered while this
   * ring was held), and the ring ending is none of its business. */
  if (R->phase == RC_CALL_NONE && R->ring_source) R->ops->publish(R->ctx, "");
  R->ring = 0;
  R->ring_source = 0;
  RC_SAY(R, "RING gone\n");
}

/* A panel's call has come to the camera account: the answer to a request of the control plane.
 * `from` = the panel, as the call names it. What is to be done with it is returned.
 *
 * ONE call at a time. If one is up, the control plane failed to end it before it asked for the
 * next (it waits for "CALL over", so this should not happen). Answering would make liblinphone
 * put the call that is up on hold, and the panel then keeps a call on hold that blocks every
 * camera request until its session timer runs out: declined instead, loudly. A view that failed
 * can be asked for again; that call could not be got rid of. */
static RcAnswer recv_call(Recv *R, const char *from) {
  if (R->phase != RC_CALL_NONE) {
    RC_SAY(R, "[recv] DECLINING inbound INVITE: a call is already up (control plane did not BYE it)\n");
    return RC_DECLINE;
  }
  /* Which panel is calling which of our streams: if a stream ever shows the WRONG panel, the place
   * crossed its routing, and this line says so. */
  RC_SAY(R, "[recv] INVITE FROM %s -> stream %s\n", from, R->viewer[0] ? R->viewer : "(no viewer named)");
  if (R->cfg.audio_at_answer)
    RC_SAY(R, "[recv] incoming call -> answering with the audio open (sendrecv, the microphone held back "
              "until it is switched on), video recvonly; sound and video are relayed to the viewer\n");
  else
    RC_SAY(R, "[recv] incoming call -> answering (audio+video recvonly, both relayed to the viewer)\n");
  rc_call_begins(R, ++R->source_seq); /* this call's media is the source (not a ring on view) */
  /* The control plane hears that the call it asked a panel for has come, before anything that
   * happens to it. */
  RC_SAY(R, "CALL answered\n");
  return R->cfg.audio_at_answer ? RC_ANSWER_OPEN : RC_ANSWER;
}

/* The call's media runs: for the first time, or again after a re-INVITE of ours (open audio). */
static void recv_media_up(Recv *R, long long now) {
  if (R->phase == RC_CALL_NONE) return;
  if (R->phase == RC_CALL_UP) {
    RC_SAY(R, "[recv] streams running again (call updated)\n");
    return;
  }
  R->phase = RC_CALL_UP;
  RC_SAY(R, "[recv] streams running -> relaying the camera to its viewer\n");
  R->ops->publish(R->ctx, R->viewer);
  /* The idle time is not running yet, whatever was watched before this call (the call before it,
   * a ring on view): it starts with the first packet that reaches a viewer, or, for a call nobody
   * watches, when the picture starts (recv_tick). */
  rc_forget_viewer(R);
  R->keyframe_until_ms = now + R->cfg.keyframe_ms;
  R->nudged_ms = 0;
  /* The call has connected: the control plane can tell "streaming" from "the panel never called". */
  RC_SAY(R, "CALL live\n");
}

/* The panel ended the call, or it failed. */
static void recv_call_ended(Recv *R) {
  if (R->phase == RC_CALL_NONE) return;
  rc_call_over(R);
}

/* ---- what happens: the control plane's commands ----------------------------------------------- */

/* One command line: a letter, and for V the address after it (src/helperProtocol.ts). */
static void recv_command(Recv *R, const char *line, long long now) {
  const char c = line[0];
  const char *arg = line + 1;
  while (*arg == ' ') arg++;
  switch (c) {
  case 'V': {
    const size_t n = strlen(arg);
    if (n >= sizeof R->viewer) {
      /* no address of go2rtc is this long (the publisher refuses anything else when it connects) */
      RC_SAY(R, "[recv] the camera's viewer: an address of %zu bytes is not one of go2rtc's -> nobody\n", n);
      R->viewer[0] = '\0';
      break;
    }
    memcpy(R->viewer, arg, n + 1);
    RC_SAY(R, "[recv] the camera's viewer: %s\n", R->viewer[0] ? R->viewer : "nobody (nothing is relayed)");
    break;
  }
  case 'K':
    /* A NEW viewer came to the call that is up (the control plane kept the live call instead of
     * asking for another), or to the ring on view. Their address came with the V before this. The
     * camera goes there, from the next keyframe, and the panel is asked for one so that their
     * picture starts now and not at the panel's next one of its own (recv_tick: the request waits
     * while the audio is being opened). */
    if (R->phase != RC_CALL_NONE || R->ring_source) {
      /* What they came to is what they get: the call, also when the ring was shown meanwhile. */
      R->ops->source(R->ctx, R->phase != RC_CALL_NONE ? R->call_source : R->ring_source);
      R->ops->publish(R->ctx, R->viewer);
      R->ops->fresh_viewer(R->ctx);
      /* Someone is watching again: the time nobody did starts anew, so that a viewer who comes in
       * its last moment is not hung up on before the first packet reaches them. */
      if (R->watch_ms) R->watch_ms = now;
    }
    /* (A call that is still being set up asks for its first keyframe by itself.) */
    R->keyframe_for_viewer = R->phase == RC_CALL_UP;
    break;
  case 'H':
    /* End the call: a camera switch, or the viewer closed it. No "CALL hangup" for it: that line
     * is for a call this code ends by itself, and the control plane asked for this one. */
    if (R->phase != RC_CALL_NONE) {
      RC_SAY(R, "[recv] hang-up asked -> ending the call (in-dialog BYE)\n");
      rc_end(R);
    } else if (R->talk_want) {
      /* An announcement waits here for the call it is to play on, and the control plane has given
       * that call up (the place refused it, none came). Left waiting, it would have the next call
       * that is answered here opened for its clip: another camera's. */
      rc_talk_done(R, "its call is not coming (hang-up asked with no call up)");
    } else {
      RC_SAY(R, "[recv] hang-up asked with no call up -> nothing to end\n");
    }
    break;
  case 'E':
    rc_ring_picture(R);
    break;
  case 'Q':
    /* The microphone switch went off: the viewer's voice is discarded from now on. Nothing is
     * closed, so an M brings it back at once. */
    if (!R->mic_muted) RC_SAY(R, "[recv] microphone: switched off -> discarding its audio\n");
    rc_mic_mute(R, 1);
    break;
  case 'M': {
    /* Two-way audio: the viewer's microphone. Only ever for a call that exists (the control plane
     * sends it for the call being viewed, and asks again for the next one), so a request can never
     * open the audio of some later, unrelated call. */
    int taken = 0;
    if (R->phase != RC_CALL_NONE) {
      /* Answered open (the option, a doorbell ring): there is nothing to send for it. */
      if (R->phase == RC_CALL_UP && R->ops->audio_is_open(R->ctx)) R->audio_open = 1;
      RC_SAY(R, "[recv] microphone: requested -> %s\n",
             R->audio_open ? "the call's audio is open already"
                           : R->phase == RC_CALL_UP ? "opening the audio of the call up"
                                                    : "the audio opens once the call's media runs");
      taken = 1;
    } else if (R->ring) {
      /* The camera shows the ring: talking answers it, as the app's answer button does. */
      taken = rc_answer_ring(R, "microphone");
      if (!taken) RC_SAY(R, "[recv] microphone: the doorbell call could not be answered\n");
    } else {
      RC_SAY(R, "[recv] microphone: requested with no call up -> ignored\n");
    }
    if (taken) {
      R->mic_want = 1;
      if (R->mic_muted) RC_SAY(R, "[recv] microphone: switched on\n");
      rc_mic_mute(R, 0);
    }
    break;
  }
  case 'T':
  case 'R':
    /* An announcement: a clip is expected, on the call that is up, on the next one (T), or on the
     * held ring, which is answered for it (R). It replaces the one before, whose clip may still be
     * to play, and that clip's end is not this one's (talk_earlier): a clip already on its way into
     * the FIFO (P came for it), which nothing may read yet (the panel's warm-up after the audio is
     * opened, talkout.h); a clip the one it replaces was still waiting out, with nothing of its own
     * on the way yet (a third announcement in the warm-up, before the second one's P: the first
     * one's clip is still to play); one that plays now; or one that has just ended and whose end
     * the tick has not taken in yet, as it stands at this moment, not at the last tick. An end taken
     * for an earlier clip's only holds the call longer (until this one's P, or talk_start_ms); taken
     * for this one's, it would end this announcement before its clip played. */
    R->talk_earlier = R->talk_want && (R->talk_begun || R->talk_earlier);
    R->talk_seq++;
    R->talk_want = 1;
    /* Its clip must start within talk_start_ms of the call's audio being opened: from now, on a call
     * whose audio is open already; otherwise the call and its media have talk_call_ms to come first,
     * and recv_tick gives the clip its talk_start_ms once the audio is opened. */
    R->talk_until_ms = now + (R->phase == RC_CALL_UP && R->audio_open ? 0 : R->cfg.talk_call_ms) + R->cfg.talk_start_ms;
    R->ops->look(R->ctx, &R->in);
    R->talk_earlier = R->talk_earlier || R->in.talk_active || R->in.talk_clips != R->talk_clips;
    R->talk_begun = 0;
    if (c == 'R') {
      if (rc_answer_ring(R, "announcement"))
        RC_SAY(R, "[recv] announce #%ld: requested -> on the doorbell call\n", R->talk_seq);
      else
        rc_talk_done(R, "the doorbell call could not be answered (the ring is over, or a call is up)");
    } else {
      RC_SAY(R, "[recv] announce #%ld: requested -> %s\n", R->talk_seq,
             R->phase == RC_CALL_NONE ? "waiting for the panel's call"
             : R->phase == RC_CALL_SETUP ? "the call is being set up"
                                         : "riding the call already up");
    }
    break;
  case 'P':
    /* The clip of the latest announcement is on its way into the talk FIFO (its writer has begun):
     * a clip that ends from here on is its own, also an earlier one that it ran into. An end that
     * came before this word, and that the tick has not taken in yet, is still the earlier clip's. */
    if (R->talk_want && !R->talk_begun) {
      R->ops->look(R->ctx, &R->in);
      if (R->talk_earlier && R->in.talk_clips != R->talk_clips) {
        R->talk_clips = R->in.talk_clips;
        rc_earlier_clip_over(R, now);
      }
      R->talk_begun = 1;
      if (R->talk_earlier) RC_SAY(R, "[recv] announce #%ld: its own clip follows the one before\n", R->talk_seq);
    }
    break;
  default:
    RC_SAY(R, "[recv] a command that is not one of ours was ignored: %.24s\n", line);
  }
}

/* ---- what happens: time passes ----------------------------------------------------------------- */

static void recv_tick(Recv *R, long long now) {
  const RecvConfig *c = &R->cfg;
  R->ops->look(R->ctx, &R->in);

  /* Who is there. A packet that reached a viewer says so; while a clip is expected or plays, or
   * the viewer's voice is heard, the call is in use, viewer or not, and when that is over the idle
   * time counts from there. (What this finds while no call is up is no call's: a call's idle time
   * starts anew at its media, recv_media_up.) */
  const int talking = R->talk_want || R->in.talk_active || R->in.mic_active;
  if (R->in.drained_ms_ago >= 0 && now - R->in.drained_ms_ago > R->watch_ms) R->watch_ms = now - R->in.drained_ms_ago;
  if (talking) R->watch_ms = now;

  /* A call that was answered and whose media has not started: ended once setup_ms is over, as the
   * station's helper ends a call that does not come up. Its media starts inside the answer; left
   * waiting, the call would hold the one slot for good, and a viewer who came back would wait on
   * it again (the control plane reuses a call in hand). Counted from the first round that finds
   * the call answered, at most one round after the answer. */
  if (R->phase == RC_CALL_SETUP) {
    if (!R->setup_until_ms) {
      R->setup_until_ms = now + c->setup_ms;
    } else if (now >= R->setup_until_ms) {
      RC_SAY(R, "[recv] no media within %llds of the answer -> hanging up\nCALL hangup its media did not start\n",
             c->setup_ms / 1000);
      rc_end(R);
    }
  }

  /* An announcement or the microphone: the call's audio is opened once its media runs; again and
   * again until the re-INVITE has gone out (when a call cannot take one, the library says so, and
   * nothing here second-guesses it: the app asks the same way). An announcement then has
   * talk_start_ms for its clip to start. */
  if (rc_audio_pending(R) && now >= R->audio_retry_ms &&
      rc_open_audio(R, R->talk_want ? "announce" : "microphone", now))
    R->talk_until_ms = now + c->talk_start_ms; /* (only an announcement reads it) */

  /* The announcement: once its clip plays, nothing gives it up (talk_until_ms = 0); at the clip's
   * end, or when none has come in time, it is over. */
  if (R->in.talk_active) R->talk_until_ms = 0;
  if (R->in.talk_clips != R->talk_clips) {
    R->talk_clips = R->in.talk_clips;
    if (R->talk_want && R->talk_earlier && !R->talk_begun) rc_earlier_clip_over(R, now);
    else rc_talk_done(R, "clip played");
  }
  if (R->talk_want && R->talk_until_ms && now > R->talk_until_ms)
    rc_talk_done(R, R->phase == RC_CALL_NONE ? "no call came up; giving up" : "no audio arrived in time; giving up");

  /* K: the keyframe for the viewer who came, once the dialog is free for it. */
  if (R->keyframe_for_viewer && !rc_audio_pending(R)) {
    R->keyframe_for_viewer = 0;
    R->ops->keyframe(R->ctx);
    RC_SAY(R, "[recv] keyframe requested for the viewer who came back\n");
  }

  /* The call's picture: a keyframe is asked for until the relay has passed one on. At the first,
   * the idle time starts for a call nobody watches. With none in keyframe_ms the call is given up,
   * so that go2rtc starts over instead of holding a stream without a picture; unless it is in use
   * for an announcement or the viewer's voice, which need none. (While it is, none is asked for
   * either.) */
  if (R->keyframe_until_ms) {
    if (R->in.keyframe_seen) {
      RC_SAY(R, "[recv] keyframe received -> video started\n");
      R->keyframe_until_ms = 0;
      if (!R->watch_ms) R->watch_ms = now;
    } else if (talking) {
      if (now >= R->keyframe_until_ms) {
        RC_SAY(R, "[recv] no keyframe yet; keeping the call, which is in use (an announcement, or the viewer's voice)\n");
        R->keyframe_until_ms = 0;
      }
    } else if (now >= R->keyframe_until_ms) {
      /* said before the hang-up: "CALL over" follows from it */
      RC_SAY(R, "[recv] no keyframe within window -> hanging up (panel busy?)\nCALL hangup no picture came\n");
      rc_end(R);
    } else if (!rc_audio_pending(R)) {
      rc_nudge(R, "-- no IDR yet", now);
    }
  }
  /* Packets of the picture were lost on their way while someone watches: the relay holds it back
   * until a keyframe (h264rtp.h), so one is asked for, as the app's decoder does on a broken
   * picture. Not while the audio is being opened (rc_audio_pending). */
  if (R->phase == RC_CALL_UP && R->in.want_keyframe && !R->keyframe_until_ms && !rc_audio_pending(R))
    rc_nudge(R, "-- video packets were lost", now);

  /* Nothing has reached a viewer for idle_ms: the viewer is gone, not just reconnecting (go2rtc
   * closes the stream when its last one leaves). The call is ended, with the BYE the app sends
   * too, and the control plane is told why its call is about to be over. */
  if (R->phase == RC_CALL_UP && R->watch_ms && now - R->watch_ms >= c->idle_ms) {
    RC_SAY(R, "[recv] no viewer for %llds -> hanging up\nCALL hangup nobody watched it for %lld s\n",
           c->idle_ms / 1000, c->idle_ms / 1000);
    rc_end(R);
  }
}

/* The helper is stopping: a call that is up is hung up first, so that the panel frees its video
 * channel; left alone it stays busy, and rings nobody, until its session timer runs out. */
static void recv_stop(Recv *R) {
  if (R->phase == RC_CALL_NONE) return;
  RC_SAY(R, "[recv] terminating active call (BYE)\n");
  rc_end(R);
}

#endif /* URMET_RECVCORE_H */
