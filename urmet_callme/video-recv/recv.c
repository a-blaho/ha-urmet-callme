/* SPDX-License-Identifier: GPL-3.0-or-later (links liblinphone, GPLv3) */
/*
 * recv.c - the embedded liblinphone receiver for IPERCOM cameras. Compiled into the add-on image (see
 * ../Dockerfile) and spawned ONCE by src/video.ts (the VideoService): a single receiver serves every
 * camera, one call at a time. (2Voice cameras are served by station.c, which places its own calls.)
 *
 * liblinphone (mediastreamer2) is the ONLY stack that made the Urmet relay actually stream the panel's
 * H.264 - pure-Node and baresip both got 0 media. So the media leg embeds real liblinphone here, driven
 * by the Node/TS control plane. This program registers the shared dedicated SIP account B, auto-answers
 * the panel's INVITE, and RELAYS the received media to go2rtc the way the official app plays it: as
 * two independent streams (campub.h):
 *   - H.264: a custom mediastreamer "decoder" filter passes every RTP packet on as the panel sent it
 *     (h264tap.h)
 *   - audio: a custom mediastreamer sound card passes the decoded sound on, as Opus (lpcommon.h); a
 *     single G.711 codec is forced on the call so it is 8 kHz mono
 * to the address in RECV_TARGET_FILE, go2rtc's own for the camera being viewed -> HA.
 *
 * Announcements (issue #24): a 'T' on stdin opens the call's audio the way the official app's
 * "open audio" does on Ipercom -- a re-INVITE with audio SendRecv (LinphoneSipCallActionPerformer
 * .openAudio) -- on the call that is up, or on the next one once its media runs. The capture side
 * then plays the clip the control plane writes into RECV_AUDIO_IN (talkout.h), in place of silence.
 *
 * Two-way audio: an 'M' on stdin is the viewer's microphone. It opens the audio of the call that is up
 * the same way (the app's "open audio" before you talk), and the capture side then plays what go2rtc
 * writes into RECV_MIC_IN (the browser's microphone as G.711 A-law, via talk.sh; talkout.h MicIn).
 * When the camera is showing a held doorbell ring, the 'M' answers it, as the app's answer button.
 * With RECV_AUDIO_OPEN the camera call is answered with its audio open already (g_audio_at_answer has
 * the why), and the 'M' and 'Q' only let the microphone through and hold it back.
 *
 * Doorbell rings (issue #24): a panel that is ringing ignores camera calls, so an announcement during
 * a ring has to go out on the ring itself. recv therefore also registers the places' doorbell (channel)
 * accounts (RECV_RING_ACCOUNTS; the registrar forks the ring here and to the Node doorbell listener and
 * the phones), holds the ring unanswered ("RECV RING held <panel>" on stdout) and answers it on an 'R'
 * on stdin, the way the app answers (audio SendRecv, video RecvOnly). Answering takes the call, so the
 * phones stop ringing. An 'E' instead shows the ring on the camera without answering it: early media,
 * as the app's "view camera" on its incoming-call screen, so the phones keep ringing.
 *
 * The call is placed by the control plane (src/callme.ts, from account A) via call_device_req with
 * uri_to_call/response_uri pointed at account B, so the gateway routes the panel INVITE here. This
 * program only registers + answers + taps; teardown is an in-dialog BYE, on SIGUSR1 from the control
 * plane (a camera switch or the "hang up" button) or after an idle timeout (no viewer for
 * RECV_IDLE_SECONDS: go2rtc closes the stream when its last one leaves). It stays registered for the
 * next call.
 *
 * Usage: recv <B-username> <B-password>   (see the env vars documented at main()).
 */
#include <stdarg.h>
#include <stdio.h>
#include <sys/time.h>
#include <time.h>

/* Timestamped log line. The control plane stamps every line and liblinphone stamps its own, so without
 * a stamp here the order of "audio started", "first keyframe" and "viewer attached" could not be told
 * from a user's log. Everything goes to STDOUT ([atap]/[tap]/[pub] included), so lines stay in order.
 * Several threads log (the main loop, the media tickers, the publisher's sender), and the control
 * plane reads machine lines ("RECV RING ...") from the same stream: the stamp and the text go out
 * under stdout's lock, so no other thread's line can land between them. */
static void rlog(const char *fmt, ...) {
  struct timeval tv;
  gettimeofday(&tv, NULL);
  struct tm tm;
  gmtime_r(&tv.tv_sec, &tm);
  char when[24];
  strftime(when, sizeof when, "%Y-%m-%dT%H:%M:%S", &tm);
  flockfile(stdout);
  printf("%s.%03dZ ", when, (int)(tv.tv_usec / 1000));
  va_list ap;
  va_start(ap, fmt);
  vprintf(fmt, ap);
  va_end(ap);
  fflush(stdout);
  funlockfile(stdout);
}
#define TAP_LOG rlog
#include "lpcommon.h"
#include <fcntl.h>

/* Where the camera being viewed goes: go2rtc's address for that camera's stream, the first line of
 * RECV_TARGET_FILE. The control plane writes the file before it places a call (one recv serves
 * whichever camera is asked for) and again when a viewer comes back to a call still up. Empty when
 * the file is absent or names nothing. */
static void camera_target(char *out, size_t outsz) {
  out[0] = '\0';
  const char *tf = getenv("RECV_TARGET_FILE");
  if (!tf || !*tf) return;
  FILE *fp = fopen(tf, "r");
  if (!fp) return;
  if (fgets(out, (int)outsz, fp)) out[strcspn(out, "\r\n")] = '\0';
  else out[0] = '\0';
  fclose(fp);
}

/* Start (or re-start) sending the camera to its viewer: campub.h connects to go2rtc and the taps'
 * packets go out from the next keyframe. Called when the media that carries the picture comes up, and
 * when a viewer comes back to a call that is still up. With no viewer (a call placed for an
 * announcement) the target is empty and nothing is sent. */
static void publish_camera(void) {
  char url[CAMPUB_URL_MAX];
  camera_target(url, sizeof url);
  campub_set_target(url);
}

/* Fire-and-forget an HTTP GET to the URL in env var `name` (if set), backgrounded (`&`) so it never
 * blocks the media loop. Used to ping the control plane: call connected / over / please hang up. */
static void fire_url(const char *name) {
  const char *url = getenv(name);
  if (!url || !*url) return;
  char cmd[512];
  snprintf(cmd, sizeof cmd, "curl -fsS -m 5 '%s' >/dev/null 2>&1 &", url);
  (void)!system(cmd);
}

static LinphoneCall *g_call = NULL; /* the active call, if any */
static volatile sig_atomic_t g_running = 1;
static volatile int g_reg_ok = 0;
static volatile int g_reg_failed = 0;
static int g_idle_seconds = 10;     /* RECV_IDLE_SECONDS: hang up if no reader drains this long */
static time_t g_video_deadline = 0; /* nudge for a keyframe until this time; give up if none (0=off) */
static time_t g_last_vfu = 0;       /* last keyframe nudge, to rate-limit to ~1/s */
/* SIGUSR1: end the CURRENT call now (in-dialog BYE) but keep the process registered for the next one.
 * This is how the control plane (src/video.ts) switches/closes cameras: a clean in-dialog BYE from
 * account B to the door station (a BYE only -- no gateway cancel_call_req). */
static volatile sig_atomic_t g_hangup_req = 0;
/* SIGUSR2: a NEW viewer came to a call that is already up (the control plane reused the live call
 * instead of re-calling -- the instant flip-back). Its address is in RECV_TARGET_FILE again. Ask the
 * panel for a keyframe so the viewer gets its picture now rather than at the panel's next periodic
 * one. */
static volatile sig_atomic_t g_vfu_req = 0;
static volatile sig_atomic_t g_attach_req = 0; /* ...and send that viewer the camera (publish_camera) */

/* Announcement state (stdin 'T'). g_talk_want: a clip is expected on this call (or the next one):
 * open its audio once media runs and keep the call up until the clip has played. g_talk_seq counts
 * the 'T's received; RECV_TALK_DONE_URL carries it so the control plane can tell this announcement's
 * end from a stale one. */
static int g_talk_want = 0;
static long g_talk_seq = 0;
static long long g_talk_deadline = 0; /* give up waiting for the clip at this monotonic ms */
static int g_audio_opening = 0;       /* this call's audio was found open, or its re-INVITE (SendRecv) is out */
/* ...or not yet: liblinphone refuses a re-INVITE while another request of ours is still unanswered on
 * the call (belle-sip: "cannot create [INVITE] request ... while pending [INFO] transaction"). Our
 * keyframe requests are SIP INFOs, and one goes out whenever a viewer (re)attaches, which is exactly
 * when a microphone connects: on a real panel the re-INVITE failed that way two times out of three,
 * and with no second attempt the visitor heard nothing. So an attempt that could not go out is
 * repeated until it does, and no further keyframe INFO is sent meanwhile. */
static int g_audio_tries = 0;          /* attempts on this call that could not go out */
static long long g_audio_retry_at = 0; /* the next attempt, monotonic ms */
static long long g_audio_first_try = 0;
#define AUDIO_RETRY_MS 300
#define AUDIO_RETRY_LOG_MS 10000 /* a line this often while it keeps failing */
static int g_mic_want = 0;            /* 'M': open this call's audio for the viewer's microphone */
/* RECV_AUDIO_OPEN (the two_way_audio_open_at_start option): answer the camera call with audio
 * SendRecv instead of the app's RecvOnly, the microphone held back until an 'M'.
 *
 * Why it exists: the app opens the audio in the middle of the view, with a re-INVITE. The panels
 * measured so far run liblinphone 3.x (2017; "belle-sip/1.6.1" in their User-Agent), where a stream
 * whose direction changes is a changed codec, and a changed codec stops and restarts EVERY stream of
 * the call, the camera included (3.11 sal.c sal_stream_description_equals, callbacks.c
 * linphone_core_update_streams). Measured on a 4NP panel, with a re-INVITE that changed nothing but
 * the audio direction: the panel sent no sound for 1.4 s and no video for 2.4 s, without a packet
 * lost. That is the panel's own doing, whoever asks, and no wording of the request avoids it. (A
 * re-INVITE that changed nothing at all still cost 1.1 s there, with packets lost: Urmet runs two SIP
 * proxies, each with its own media relay, and when we and the panel are registered at different ones
 * the relay that carries the call is the one of whoever sent the last offer, so our offer moves the
 * media to the other relay.) An audio that is open from the answer is never renegotiated, so
 * switching the microphone on costs nothing; the price is that the panel's speaker path is live
 * (playing silence) for the whole of every view. */
static int g_audio_at_answer = 0;
static int g_streams_seen = 0;        /* first StreamsRunning of this call happened */
#define TALK_CALL_WAIT_MS 20000       /* 'T' with no call: the panel's INVITE + media must come by then */
#define TALK_START_MS 25000           /* after the audio is open, the clip must start within this */

/* The announcement is over (played, given up, or its call ended): tell the control plane. */
static void talk_done(const char *why) {
  if (!g_talk_want && !g_talk_active) return;
  rlog("[recv] announce: %s\n", why);
  g_talk_want = 0;
  g_talk_deadline = 0;
  const char *url = getenv("RECV_TALK_DONE_URL");
  if (url && *url) {
    char cmd[512];
    snprintf(cmd, sizeof cmd, "curl -fsS -m 5 '%s?seq=%ld' >/dev/null 2>&1 &", url, g_talk_seq);
    (void)!system(cmd);
  }
}

/* Per call: nothing asked for the audio to be opened yet. */
static void audio_open_reset(void) {
  g_audio_opening = 0;
  g_audio_tries = 0;
  g_audio_retry_at = 0;
  g_audio_first_try = 0;
}

/* The app's Ipercom "open audio": re-INVITE the call with audio SendRecv, everything else as is.
 * `what` = who asked, for the log: "announce" or "microphone". Returns 1 when the re-INVITE went out
 * (or the audio is open already), 0 when it could not go out yet: the caller tries again at
 * g_audio_retry_at (see g_audio_tries). */
static int open_audio(LinphoneCore *lc, LinphoneCall *call, const char *what) {
  const LinphoneCallParams *cp = linphone_call_get_current_params(call);
  if (cp && linphone_call_params_get_audio_direction(cp) == LinphoneMediaDirectionSendRecv) {
    g_audio_opening = 1;
    rlog("[recv] %s: the call's audio is already open (sendrecv)\n", what);
    return 1;
  }
  const long long now = talk_now_ms();
  if (!g_audio_tries) g_audio_first_try = now;
  LinphoneCallParams *p = linphone_core_create_call_params(lc, call);
  linphone_call_params_set_audio_direction(p, LinphoneMediaDirectionSendRecv);
  LinphoneStatus st = linphone_call_update(call, p);
  linphone_call_params_unref(p);
  if (st == 0) {
    g_audio_opening = 1;
    if (g_audio_tries)
      rlog("[recv] %s: opening the call's audio (re-INVITE, audio sendrecv) -> sent, on attempt %d, "
           "%lld ms after the first\n", what, g_audio_tries + 1, now - g_audio_first_try);
    else
      rlog("[recv] %s: opening the call's audio (re-INVITE, audio sendrecv) -> sent\n", what);
    g_audio_tries = 0;
    return 1;
  }
  /* Not sent, so nothing is renegotiating and the call is as it was: try again shortly. */
  static long long logged_at = 0;
  if (!g_audio_tries || now - logged_at >= AUDIO_RETRY_LOG_MS) {
    logged_at = now;
    rlog("[recv] %s: the re-INVITE for the call's audio cannot go out yet (another request of ours, "
         "a keyframe INFO, is still unanswered on this call); attempt %d, retrying every %d ms\n",
         what, g_audio_tries + 1, AUDIO_RETRY_MS);
  }
  g_audio_tries++;
  g_audio_retry_at = now + AUDIO_RETRY_MS;
  return 0;
}

/* An audio-open is wanted on this call and its re-INVITE has not gone out yet: no keyframe INFO may
 * be sent now, it would keep the dialog busy and the re-INVITE out (see g_audio_tries). */
static int audio_open_pending(void) {
  return (g_talk_want || g_mic_want) && g_call && g_streams_seen && !g_audio_opening;
}

/* The doorbell accounts (RECV_RING_ACCOUNTS) and the ring held unanswered on one of them, if any. */
#define MAX_RING_ACCOUNTS 8
static const char *g_ring_users[MAX_RING_ACCOUNTS];
static int g_n_ring_users = 0;
static LinphoneCall *g_ring = NULL;
static int g_ring_early = 0; /* the held ring is streaming early media to the camera's viewer */
/* The ring's early media and a camera call to another panel can run side by side (a viewer who looks
 * at the ringing panel and then opens another camera; the ring keeps ringing). Only one of them is
 * what the viewer should get: each has its own number, and g_tap_source (h264tap.h) says which
 * session's taps feed the publisher. */
static int g_source_seq = 0;  /* the last number handed out */
static int g_ring_source = 0; /* the held ring's, once it was shown */
static int g_call_source = 0; /* the call's */

static int is_ring_account(const char *user) {
  for (int i = 0; user && i < g_n_ring_users; i++)
    if (strcmp(g_ring_users[i], user) == 0) return 1;
  return 0;
}

/* Show the held ring on the camera without answering it, the app's check and call
 * (LinphoneSipCallActionPerformer.acceptEarlyMedia). The viewer's address comes from
 * RECV_TARGET_FILE, which the control plane wrote first. The stream to the viewer belongs to this
 * process, not to the call's media graphs, so it stays up while the ring is answered and the graphs
 * are rebuilt. */
static void ring_picture(void) {
  if (!g_ring) {
    rlog("[recv] ring: camera asked for the ring, but none is held\n");
    printf("RECV RING gone\n");
    fflush(stdout);
    return;
  }
  if (g_ring_early) {
    /* Its media is running already (the viewer looked at another camera meanwhile, or left and came
     * back): make it the source again and send it to the address the viewer is waiting at now. */
    rlog("[recv] ring: its picture is running already -> to the viewer again\n");
    g_tap_source = g_ring_source;
    publish_camera();
    g_tap_gen++;
    return;
  }
  /* The panel's own offer, as the app's remoteSendVideo: our current params are empty before an answer. */
  const LinphoneCallParams *rp = linphone_call_get_remote_params(g_ring);
  LinphoneMediaDirection vd = rp && linphone_call_params_video_enabled(rp)
                                  ? linphone_call_params_get_video_direction(rp)
                                  : LinphoneMediaDirectionInactive;
  if (vd != LinphoneMediaDirectionSendOnly && vd != LinphoneMediaDirectionSendRecv) {
    rlog("[recv] ring: the panel sends no video on this ring (%s)\n", dir_name(vd));
    return;
  }
  g_tap_source = g_ring_source = ++g_source_seq; /* the taps of this ring's media are the source now */
  publish_camera();
  g_keyframe_seen = 0;
  LinphoneStatus st = linphone_call_accept_early_media(g_ring);
  g_ring_early = st == 0;
  rlog("[recv] ring: showing it on the camera (early media; the phones keep ringing) -> %s\n",
       st == 0 ? "ok" : "FAILED");
  if (st != 0) campub_set_target("");
}

/* Answer the held ring like the app answers a ring (LinphoneSipCallActionPerformer.accept: audio
 * SendRecv, video RecvOnly) and make it THE call. `what` = what it is answered for (the log).
 * 1 = answered. */
static int answer_ring(LinphoneCore *lc, const char *what) {
  if (!g_ring || g_call) return 0;
  LinphoneCall *c = g_ring;
  g_ring = NULL;
  g_ring_early = 0; /* its stream to the viewer, if any, now ends with the call (or below, on a failure) */
  printf("RECV RING gone\n"); /* no longer held, whatever happens below */
  fflush(stdout);
  LinphoneCallState st = linphone_call_get_state(c);
  if (st != LinphoneCallIncomingReceived && st != LinphoneCallIncomingEarlyMedia) {
    campub_set_target("");
    linphone_call_unref(c);
    return 0;
  }
  LinphoneCallParams *p = linphone_core_create_call_params(lc, c);
  linphone_call_params_enable_audio(p, TRUE);
  linphone_call_params_set_audio_direction(p, LinphoneMediaDirectionSendRecv);
  linphone_call_params_enable_video(p, TRUE);
  linphone_call_params_set_video_direction(p, LinphoneMediaDirectionRecvOnly);
  /* Per-call state BEFORE accepting: the media comes up inside the accept (see the camera answer). A
   * ring that was on view stays the source it was (answering may or may not rebuild its graphs). */
  g_call = c;
  if (g_ring_source) g_call_source = g_ring_source;
  else g_call_source = ++g_source_seq;
  g_ring_source = 0;
  g_tap_source = g_call_source;
  g_keyframe_seen = 0;
  g_streams_seen = 0;
  audio_open_reset();
  LinphoneStatus rc = linphone_call_accept_with_params(c, p);
  linphone_call_params_unref(p);
  rlog("[recv] ring: answering the doorbell call for the %s (%s)\n", what,
       rc == 0 ? "ok; the phones stop ringing" : "FAILED, declining it");
  if (rc != 0) {
    g_call = NULL;
    campub_set_target("");
    linphone_call_decline(c, LinphoneReasonBusy);
  }
  linphone_call_unref(c); /* the core keeps a live call; g_call is a plain pointer, as for a camera call */
  return rc == 0;
}

static void on_sigint(int _sig) { (void)_sig; g_running = 0; }
static void on_sigusr1(int _sig) { (void)_sig; g_hangup_req = 1; }
static void on_sigusr2(int _sig) { (void)_sig; g_vfu_req = 1; g_attach_req = 1; }

static void on_reg_state(LinphoneCore *lc, LinphoneProxyConfig *cfg,
                         LinphoneRegistrationState state, const char *message) {
  (void)lc; (void)cfg;
  rlog("[recv] registration: %s (%s)\n",
       linphone_registration_state_to_string(state), message ? message : "");
  if (state == LinphoneRegistrationOk) g_reg_ok = 1;
  else if (state == LinphoneRegistrationFailed) g_reg_failed = 1;
}

static void on_global_state(LinphoneCore *lc, LinphoneGlobalState state, const char *message) {
  (void)lc;
  rlog("[recv] global state: %s (%s)\n",
       linphone_global_state_to_string(state), message ? message : "");
}

static void on_call_state(LinphoneCore *lc, LinphoneCall *call,
                          LinphoneCallState state, const char *message) {
  rlog("[recv] call state: %s\n", linphone_call_state_to_string(state));
  /* The held ring ended before anyone needed it (answered elsewhere, or the panel gave up). */
  if (call == g_ring &&
      (state == LinphoneCallEnd || state == LinphoneCallError || state == LinphoneCallReleased)) {
    rlog("[recv] ring: ended (%s)\n", message ? message : "");
    linphone_call_unref(g_ring);
    g_ring = NULL;
    /* A ring that was on view took its picture with it: that viewer's stream ends. Not when a call
     * is up: then the stream and the idle clock are that call's (a camera call to another panel,
     * placed while this ring was held), and the ring ending is none of its business. */
    if (!g_call) {
      if (g_ring_early) campub_set_target("");
      g_last_drain = 0;
    }
    g_ring_early = 0;
    g_ring_source = 0;
    printf("RECV RING gone\n");
    fflush(stdout);
    return;
  }
  switch (state) {
  case LinphoneCallIncomingReceived: {
    /* A doorbell ring on a channel account (the camera calls come to account B). Hold ONE, ringing
     * like the phones and the Node listener; otherwise decline it for us only (486 is a 4xx, so the
     * registrar keeps forking to the other bindings). */
    const LinphoneAddress *to = linphone_call_get_to_address(call);
    if (to && is_ring_account(linphone_address_get_username(to))) {
      const LinphoneAddress *rf = linphone_call_get_remote_address(call);
      const char *panel = rf ? linphone_address_get_username(rf) : NULL;
      if (!g_ring && !g_call) {
        g_ring = linphone_call_ref(call);
        rlog("[recv] ring: holding the doorbell call from %s unanswered (an announcement to this "
             "panel answers it)\n", panel ? panel : "?");
        printf("RECV RING held %s\n", panel ? panel : "?");
        fflush(stdout);
      } else {
        rlog("[recv] ring: from %s while %s -> leaving it to the phones\n", panel ? panel : "?",
             g_ring ? "another ring is held" : "a call is up");
        linphone_call_decline(call, LinphoneReasonBusy);
      }
      break;
    }
    /* ONE call at a time. If a call is still up, the control plane failed to end it before placing
     * the next one (it waits for our RECV_ENDED_URL ping, so this should not happen). Accepting
     * would make liblinphone PAUSE the live call: the panel then holds a zombie on-hold call that
     * blocks every later camera request until its session timer expires (minutes). Decline
     * instead, loudly -- a failed view is recoverable, a zombie call is not. */
    if (g_call) {
      rlog("[recv] DECLINING inbound INVITE: a call is already up (control plane did not BYE it)\n");
      linphone_call_decline(call, LinphoneReasonBusy);
      break;
    }
    /* Diagnostic: which physical panel (INVITE From = its topological code) is calling which of
     * our streams (identified by its go2rtc address). If a stream ever answers an INVITE From the
     * WRONG panel, the gateway/panel crossed the split-account routing (the feed-swap bug). */
    const LinphoneAddress *from = linphone_call_get_remote_address(call);
    const char *fromu = from ? linphone_address_get_username(from) : NULL;
    char target[CAMPUB_URL_MAX];
    camera_target(target, sizeof target);
    rlog("[recv] INVITE FROM %s -> stream %s\n", fromu ? fromu : "?", target[0] ? target : "(no viewer named)");
    {
      const LinphoneCallParams *rp = linphone_call_get_remote_params(call);
      rlog("[recv] panel's audio offer: %s\n",
           rp ? dir_name(linphone_call_params_get_audio_direction(rp)) : "?");
    }
    if (g_audio_at_answer)
      rlog("[recv] incoming call -> answering with the audio open (sendrecv, the microphone held back "
           "until it is switched on), video recvonly; sound and video are relayed to the viewer\n");
    else
      rlog("[recv] incoming call -> answering (audio+video recvonly, both relayed to the viewer)\n");
    /* Per-call state is set BEFORE accepting: accept_with_params runs the Connected and
     * StreamsRunning callbacks synchronously, nested in this one, and they use it. */
    g_call = call;
    g_tap_source = g_call_source = ++g_source_seq; /* this call's taps are the source (not a ring on view) */
    g_keyframe_seen = 0; /* reset per call: its picture starts at its first keyframe */
    g_streams_seen = 0;
    audio_open_reset();
    /* Open is not on: nothing of the viewer's goes out before the control plane says 'M' for this
     * call (it follows the microphone switch), whatever a call before this one left behind. */
    if (g_audio_at_answer) g_mic_muted = 1;
    LinphoneCallParams *p = linphone_core_create_call_params(lc, call);
    linphone_call_params_enable_audio(p, TRUE);
    linphone_call_params_set_audio_direction(
        p, g_audio_at_answer ? LinphoneMediaDirectionSendRecv : LinphoneMediaDirectionRecvOnly);
    linphone_call_params_enable_video(p, TRUE);
    linphone_call_params_set_video_direction(p, LinphoneMediaDirectionRecvOnly);
    linphone_call_accept_with_params(call, p);
    linphone_call_params_unref(p);
    break;
  }
  case LinphoneCallStreamsRunning: {
    {
      const LinphoneCallParams *cp = linphone_call_get_current_params(call);
      const LinphoneCallParams *rp = linphone_call_get_remote_params(call);
      rlog("[recv] negotiated audio direction: %s (remote %s), video %s\n",
           cp ? dir_name(linphone_call_params_get_audio_direction(cp)) : "?",
           rp ? dir_name(linphone_call_params_get_audio_direction(rp)) : "?",
           cp ? dir_name(linphone_call_params_get_video_direction(cp)) : "?");
    }
    /* A re-INVITE we sent (open audio) lands here again: the call was already set up, so none of
     * the per-call start below applies. */
    if (g_streams_seen) {
      rlog("[recv] streams running again (call updated)\n");
      break;
    }
    g_streams_seen = 1;
    rlog("[recv] streams running -> relaying the camera to its viewer\n");
    publish_camera();
    /* The idle clock is not running yet: it starts with the first packet that reaches a viewer, or,
     * for a call nobody watches, when the picture starts (g_keyframe_seen in the main loop). */
    g_last_drain = 0;
    /* Open the keyframe-nudge window: the main loop sends VFU + picture_fast_update ~1/s until the
     * tap sees an IDR (needed when two cameras stream at once -- the panel doesn't reliably emit a
     * start-of-call IDR to each), or this deadline closes and we give up so go2rtc retries from a
     * clean state instead of holding a black channel. */
    g_video_deadline = time(NULL) + 12;
    g_last_vfu = 0;
    /* Tell the control plane the call actually connected, so it can tell "streaming" apart from
     * "panel never sent an INVITE" (busy / monitor not remote). */
    fire_url("RECV_CONNECTED_URL");
    break;
  }
  case LinphoneCallEnd:
  case LinphoneCallError: {
    /* Not THE call (a ring we declined): nothing of the call that is up may change. */
    if (call != g_call) {
      rlog("[recv] other call ended: %s\n", message ? message : "");
      break;
    }
    rlog("[recv] call ended: %s\n", message ? message : "");
    /* One line of audio RTP accounting per call: "recv 0 pkts" = the panel never sent audio
     * (SIP/direction problem); packets in but a silent tap = a decode/routing problem. */
    LinphoneCallStats *st = linphone_call_get_audio_stats(call);
    if (st) {
      const rtp_stats_t *r = linphone_call_stats_get_rtp_stats(st);
      rlog("[recv] audio rtp totals: recv %llu pkts (%llu B), sent %llu pkts\n",
           (unsigned long long)r->packet_recv, (unsigned long long)r->recv,
           (unsigned long long)r->packet_sent);
      linphone_call_stats_unref(st);
    }
    if (g_call == call) {
      g_call = NULL;
      campub_set_target(""); /* the viewer's stream ends with the call that carried it */
      g_streams_seen = 0;
      audio_open_reset();
      g_mic_want = 0; /* per call: talk.sh asks again for the next one */
      talk_done("the call ended");
    }
    g_last_drain = 0;
    g_video_deadline = 0;
    /* Tell the control plane the dialog is really over (our BYE was answered, or the panel hung
     * up). A camera SWITCH waits for this before placing the next call, like the app does (BYE ->
     * 200 OK -> next call_device_req), instead of racing the BYE with the new request. */
    fire_url("RECV_ENDED_URL");
    break;
  }
  case LinphoneCallPausedByRemote:
  case LinphoneCallUpdatedByRemote:
  case LinphoneCallPaused:
  case LinphoneCallResuming:
  case LinphoneCallUpdating: {
    const LinphoneCallParams *rp = linphone_call_get_remote_params(call);
    rlog("[recv]   remote now offers audio %s, video %s\n",
         rp ? dir_name(linphone_call_params_get_audio_direction(rp)) : "?",
         rp ? dir_name(linphone_call_params_get_video_direction(rp)) : "?");
    break;
  }
  default:
    break;
  }
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr,
            "usage: %s <B-username> <B-password>\n"
            "  env (set by src/video.ts): RECV_TARGET_FILE=<file> (its first line: go2rtc's address for "
            "the camera being viewed, rtsp://127.0.0.1:<port>/<name>; the call's video and sound are "
            "published there as RTP, H.264 as received and Opus), RECV_DATA_DIR=<dir> (per-recv, "
            "MUST be unique), "
            "RECV_UUID=<uuid> (stable +sip.instance id so a restart replaces our binding), "
            "RECV_HANGUP_URL=<url> (pinged on the idle hang-up), "
            "RECV_CONNECTED_URL=<url> (pinged at StreamsRunning), "
            "RECV_ENDED_URL=<url> (pinged when the call is over), "
            "RECV_IDLE_SECONDS=<n> (default 10), RECV_AUDIO_IN=<fifo> (announcement PCM, s16le 8k "
            "mono), RECV_TALK_WARMUP_MS=<ms> (silence before the clip once the audio is open: the panel's "
            "speaker comes on late; default 0), "
            "RECV_TALK_DONE_URL=<url> (pinged with ?seq=<n> when an announcement is over), "
            "RECV_MIC_IN=<fifo> (two-way audio: the viewer's microphone, G.711 A-law 8k mono), "
            "RECV_AUDIO_OPEN=1 (answer the camera call with its audio open, the microphone held back "
            "until an M: no renegotiation, so no pause, when it is switched on), "
            "RECV_RING_ACCOUNTS=<user pass, a line each> (doorbell accounts: hold their rings), "
            "SIP_REALM, RECV_DEBUG=1 (per-second audio level, "
            "RTP counters, liblinphone warnings), RECV_TRACE=1 (liblinphone's full trace)\n"
            "  SIGUSR1 ends the current call (in-dialog BYE) and stays registered; SIGUSR2 = a viewer "
            "came back to the live call: publish to the address in RECV_TARGET_FILE again and ask the "
            "panel for a keyframe.\n"
            "  stdin, one letter per line: T = announcement: open the audio of the call that is up "
            "(or of the next one) and hold it until the clip from RECV_AUDIO_IN has played; R = the "
            "same on the held doorbell ring, answering it; E = show the held ring on the camera without "
            "answering it (early media); M = microphone: open the audio of the call that is up for the "
            "audio arriving on RECV_MIC_IN (with no call but a held ring: answer the ring); Q = "
            "microphone off: discard that audio until the next M (the call's audio stays open). stdin "
            "closing is ignored.\n"
            "  stdout machine lines: RECV RING held <panel> | RECV RING gone.\n",
            argv[0]);
    return 2;
  }
  const char *user = argv[1];
  const char *pass = argv[2];
  if (getenv("RECV_IDLE_SECONDS")) g_idle_seconds = atoi(getenv("RECV_IDLE_SECONDS"));
  lp_talk_env = "RECV_AUDIO_IN"; /* the capture side plays announcements from this FIFO */
  lp_mic_env = "RECV_MIC_IN";    /* ...and the viewer's microphone from this one (two-way audio) */
  if (getenv("RECV_TALK_WARMUP_MS")) g_talk_warmup_ms = atoll(getenv("RECV_TALK_WARMUP_MS"));
  g_audio_at_answer = getenv("RECV_AUDIO_OPEN") != NULL;
  int stdin_open = 1;
  {
    int fl = fcntl(STDIN_FILENO, F_GETFL, 0);
    if (fl < 0 || fcntl(STDIN_FILENO, F_SETFL, fl | O_NONBLOCK) < 0) stdin_open = 0;
  }
  long talk_clips = g_talk_clips;

  signal(SIGINT, on_sigint);
  signal(SIGTERM, on_sigint);
  signal(SIGUSR1, on_sigusr1); /* control plane: hang up the current call, stay registered */
  signal(SIGUSR2, on_sigusr2); /* control plane: new viewer on the live call -> publish + keyframe */

  LinphoneCoreCbs *cbs = linphone_factory_create_core_cbs(linphone_factory_get());
  linphone_core_cbs_set_call_state_changed(cbs, on_call_state);
  linphone_core_cbs_set_registration_state_changed(cbs, on_reg_state);
  linphone_core_cbs_set_global_state_changed(cbs, on_global_state);
  LpSetup setup = {
      .tag = "[recv]",
      .user = user,
      .pass = pass,
      .data_dir = getenv("RECV_DATA_DIR"),
      .uuid = getenv("RECV_UUID"),
      .want_video = 1,
      .accept_video = 1,
      .auto_initiate = 0, /* inbound only: accept the panel's video, never offer */
      .debug = getenv("RECV_DEBUG") != NULL,
      .trace = getenv("RECV_TRACE") != NULL,
  };
  LinphoneCore *lc = lp_create_core(&setup, cbs);
  linphone_core_cbs_unref(cbs);

  /* The doorbell accounts, next to our own (never the default: we place no calls). */
  if (getenv("RECV_RING_ACCOUNTS")) {
    char *list = strdup(getenv("RECV_RING_ACCOUNTS")); /* kept: g_ring_users points into it */
    for (char *line = strtok(list, "\n"); line && g_n_ring_users < MAX_RING_ACCOUNTS;
         line = strtok(NULL, "\n")) {
      char *sp = strchr(line, ' ');
      if (!sp) continue;
      *sp = '\0';
      g_ring_users[g_n_ring_users++] = line;
      lp_add_account(lc, "[recv]", line, sp + 1, 0);
    }
  }

  while (g_running) {
    linphone_core_iterate(lc);
    usleep(50 * 1000);
    /* Commands from the control plane (src/video.ts). */
    while (stdin_open) {
      char c;
      ssize_t n = read(STDIN_FILENO, &c, 1);
      if (n == 0) { stdin_open = 0; break; } /* no control plane on stdin (run by hand): ignore */
      if (n < 0) break;                      /* EAGAIN: nothing more right now */
      if (c == 'E') {
        ring_picture();
        continue;
      }
      if (c == 'Q') {
        /* The microphone switch went off: discard the viewer's voice from now on. Nothing is closed,
         * so an 'M' brings it back at once. */
        if (!g_mic_muted) rlog("[recv] microphone: switched off -> discarding its audio\n");
        g_mic_muted = 1;
        continue;
      }
      if (c == 'M') {
        /* Two-way audio: the viewer's microphone. Only ever for a call that exists (the control plane
         * sends it for the call being viewed, and talk.sh asks again for the next one), so a request
         * can never open the audio of some later, unrelated call. */
        if (g_mic_muted) rlog("[recv] microphone: switched on again\n");
        g_mic_muted = 0;
        if (g_call) {
          /* Answered open (RECV_AUDIO_OPEN, a doorbell ring): there is nothing to send for it. */
          const LinphoneCallParams *cp = g_streams_seen ? linphone_call_get_current_params(g_call) : NULL;
          if (cp && linphone_call_params_get_audio_direction(cp) == LinphoneMediaDirectionSendRecv) g_audio_opening = 1;
          g_mic_want = 1;
          rlog("[recv] microphone: requested -> %s\n",
               g_audio_opening ? "the call's audio is open already"
                               : g_streams_seen ? "opening the audio of the call up"
                                                : "the audio opens once the call's media runs");
        } else if (g_ring) {
          /* The camera shows the ring: talking answers it, as the app's answer button does. */
          if (answer_ring(lc, "microphone")) g_mic_want = 1;
          else rlog("[recv] microphone: the doorbell call could not be answered\n");
        } else {
          rlog("[recv] microphone: requested with no call up -> ignored\n");
        }
        continue;
      }
      if (c != 'T' && c != 'R') continue;
      g_talk_seq++;
      g_talk_want = 1;
      g_talk_deadline = talk_now_ms() + TALK_CALL_WAIT_MS + TALK_START_MS;
      if (c == 'R') {
        if (answer_ring(lc, "announcement"))
          rlog("[recv] announce #%ld: requested -> on the doorbell call\n", g_talk_seq);
        else
          talk_done("the doorbell call could not be answered (the ring is over, or a call is up)");
      } else if (!g_call)
        rlog("[recv] announce #%ld: requested -> waiting for the panel's call\n", g_talk_seq);
      else if (!g_streams_seen)
        rlog("[recv] announce #%ld: requested -> the call is being set up\n", g_talk_seq);
      else
        rlog("[recv] announce #%ld: requested -> riding the call already up\n", g_talk_seq);
    }
    /* Announcement or microphone: open the audio once the call's media runs (not mid-update), again
     * and again until the re-INVITE has gone out (see g_audio_tries). An announcement then holds the
     * call until the clip has played. */
    if (audio_open_pending() && talk_now_ms() >= g_audio_retry_at) {
      const char *what = g_talk_want ? "announce" : "microphone";
      /* Any settled state will do; only a renegotiation or teardown in progress must be waited out
       * (the state reported after StreamsRunning is not always StreamsRunning itself). */
      const LinphoneCallState cs = linphone_call_get_state(g_call);
      const int busy = cs == LinphoneCallUpdating || cs == LinphoneCallUpdatedByRemote ||
                       cs == LinphoneCallPausing || cs == LinphoneCallResuming ||
                       cs == LinphoneCallPaused || cs == LinphoneCallPausedByRemote ||
                       cs == LinphoneCallEnd || cs == LinphoneCallError || cs == LinphoneCallReleased;
      static LinphoneCallState logged = LinphoneCallIdle;
      if (!busy) {
        if (!g_audio_tries)
          rlog("[recv] %s: call state %s -> opening its audio\n", what, linphone_call_state_to_string(cs));
        /* the clip must start within this from the moment the re-INVITE is out */
        if (open_audio(lc, g_call, what) && g_talk_want) g_talk_deadline = talk_now_ms() + TALK_START_MS;
        logged = LinphoneCallIdle;
      } else if (cs != logged) {
        logged = cs;
        rlog("[recv] %s: waiting for the call to settle (state %s)\n", what,
             linphone_call_state_to_string(cs));
      }
    }
    if (g_talk_active) g_talk_deadline = 0; /* playing: no deadline until it ends */
    if (g_talk_clips != talk_clips) {
      talk_clips = g_talk_clips;
      talk_done("clip played");
      /* With no viewer, the idle hang-up counts from the clip's end (also when no keyframe ever came,
       * which left the idle clock unstarted). */
      if (g_call) g_last_drain = time(NULL);
    }
    if (g_talk_want && !g_talk_active && g_talk_deadline && talk_now_ms() > g_talk_deadline) {
      talk_done(g_call ? "no audio arrived in time; giving up" : "no call came up; giving up");
      if (g_call) g_last_drain = time(NULL);
    }
    /* While a clip is wanted or playing, or the microphone is live, the call is in use, viewer or
     * not. */
    const int talking = g_talk_want || g_talk_active || g_mic_active;
    if (talking && g_call && g_last_drain) g_last_drain = time(NULL);
    /* Control plane asked us to end the current call (camera switch / viewer closed). Terminate
     * the dialog -- liblinphone sends the in-dialog BYE to the door station -- and stay registered.
     * Do NOT fire RECV_HANGUP_URL here: the control plane initiated this, and pinging it back would
     * loop. The natural reader-idle timeout still covers the case where the viewer just vanishes. */
    if (g_hangup_req) {
      g_hangup_req = 0;
      if (g_call) {
        rlog("[recv] SIGUSR1 -> terminating current call (in-dialog BYE)\n");
        linphone_call_terminate(g_call);
        g_last_drain = 0;
        g_video_deadline = 0;
      } else {
        rlog("[recv] SIGUSR1 with no call up -> nothing to end\n");
      }
    }
    /* A viewer came back to the live call (flip-back): send it the camera again, and one keyframe
     * nudge so its picture starts at once. The nudge waits while an audio-open is on its way out:
     * the re-INVITE needs the dialog free. */
    if (g_attach_req) {
      g_attach_req = 0;
      if (g_call || g_ring_early) {
        publish_camera();
        g_tap_gen++; /* this viewer has not seen the picture's beginning: video from the next keyframe */
      }
    }
    if (g_vfu_req && !audio_open_pending()) {
      g_vfu_req = 0;
      if (g_call) {
        linphone_call_send_vfu_request(g_call);
        send_pfu_info(g_call);
        rlog("[recv] SIGUSR2 -> keyframe requested for the viewer who came back\n");
      }
    }
    /* Nudge for a keyframe until the tap reports one. On it, start the idle clock for a call nobody
     * watches. If none arrives within the window, give up so go2rtc retries from a clean state
     * instead of holding a stream without a picture. */
    if (g_call && g_video_deadline) {
      time_t now = time(NULL);
      if (g_keyframe_seen) {
        rlog("[recv] keyframe received -> video started\n");
        g_video_deadline = 0;
        if (!g_last_drain) g_last_drain = now;
      } else if (talking) {
        /* An announcement holds this call: no picture is no reason to drop it. */
        if (now >= g_video_deadline) {
          rlog("[recv] no keyframe yet; keeping the call for the announcement\n");
          g_video_deadline = 0;
        }
      } else if (now >= g_video_deadline) {
        rlog("[recv] no keyframe within window -> hanging up (panel busy?)\n");
        g_video_deadline = 0;
        linphone_call_terminate(g_call);
        fire_url("RECV_HANGUP_URL");
      } else if (now != g_last_vfu && !audio_open_pending()) { /* rate-limit to ~1/s */
        g_last_vfu = now;
        linphone_call_send_vfu_request(g_call); /* liblinphone's RTCP path */
        send_pfu_info(g_call);                  /* explicit SIP INFO media_control+xml (what lands) */
        rlog("[recv] requesting keyframe (VFU + INFO) -- no IDR yet\n");
      }
    }
    /* Video packets were lost on the way from the panel while someone watches: the tap holds the
     * picture until a keyframe (h264rtp.h), so ask for one, ~1/s, as the app's decoder does on a
     * broken picture, instead of waiting for the panel's own next one. Not while the call is being
     * updated or a request of ours is still open on it (see audio_open_pending). */
    if (g_call && g_tap_want_keyframe && !g_video_deadline) {
      time_t now = time(NULL);
      if (now != g_last_vfu && !audio_open_pending() &&
          linphone_call_get_state(g_call) == LinphoneCallStreamsRunning) {
        g_last_vfu = now;
        linphone_call_send_vfu_request(g_call);
        send_pfu_info(g_call);
        rlog("[recv] requesting keyframe (VFU + INFO) -- video packets were lost\n");
      }
    }
    /* End the call (stay registered for the next one) only when nothing has reached a viewer for
     * g_idle_seconds -- i.e. the viewer is really gone, not just a go2rtc probe / WebRTC reconnect
     * blip. The in-dialog BYE is the teardown the official app uses and it does free the station;
     * RECV_HANGUP_URL only tells the control plane to drop its slot bookkeeping (and, for a call that
     * never connected, to cancel the ringing request at the gateway). */
    if (g_call && g_last_drain && time(NULL) - g_last_drain >= g_idle_seconds) {
      rlog("[recv] no viewer for %ds -> hanging up\n", g_idle_seconds);
      linphone_call_terminate(g_call);
      g_last_drain = 0;
      fire_url("RECV_HANGUP_URL");
    }
    /* With RECV_DEBUG, the audio RTP/RTCP counters every 5 s: packet_recv rising = the panel's
     * audio arrives (a silent tap is then a decode problem); rtcp in with a non-zero RTT = the
     * panel's stack sees our stream. */
    if (g_call && getenv("RECV_DEBUG")) {
      static time_t last_stats = 0;
      time_t now = time(NULL);
      if (now - last_stats >= 5) {
        last_stats = now;
        LinphoneCallStats *st = linphone_call_get_audio_stats(g_call);
        if (st) {
          const rtp_stats_t *r = linphone_call_stats_get_rtp_stats(st);
          rlog("[recv] audio rtp: sent %llu pkts, recv %llu pkts, rtcp in %llu, rtt %.0f ms, "
               "sender loss %.1f%%\n",
               (unsigned long long)r->packet_sent, (unsigned long long)r->packet_recv,
               (unsigned long long)r->recv_rtcp_packets,
               linphone_call_stats_get_round_trip_delay(st) * 1000.0,
               linphone_call_stats_get_sender_loss_rate(st));
          linphone_call_stats_unref(st);
        }
      }
    }
  }

  if (g_ring) linphone_call_unref(g_ring);
  /* Hang up cleanly (BYE) so the door station frees the video channel; otherwise it stays "busy"
   * and won't ring again until its session timer expires. */
  if (g_call) {
    rlog("[recv] terminating active call (BYE)\n");
    linphone_call_terminate(g_call);
    for (int i = 0; i < 40 && g_call; i++) { /* pump iterate so the BYE actually goes out */
      linphone_core_iterate(lc);
      usleep(25 * 1000);
    }
  }
  rlog("[recv] shutting down\n");
  linphone_core_stop(lc);
  linphone_core_unref(lc);
  return 0;
}
