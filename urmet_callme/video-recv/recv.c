/* SPDX-License-Identifier: GPL-3.0-or-later (links liblinphone, GPLv3) */
/*
 * recv.c - the embedded liblinphone receiver for IPERCOM cameras. Compiled into the add-on image (see
 * ../Dockerfile) and spawned ONCE by src/video.ts (the VideoService): a single receiver serves every
 * camera, one call at a time. (2Voice cameras are served by station.c, which places its own calls.)
 *
 * liblinphone (mediastreamer2) is the ONLY stack that made the Urmet relay actually stream the panel's
 * H.264 - pure-Node and baresip both got 0 media. So the media leg embeds real liblinphone here, driven
 * by the Node/TS control plane. This program registers the shared dedicated SIP account B, answers
 * the panel's INVITE, and RELAYS the received media to go2rtc the way the official app plays it: as
 * two independent streams (campub.h):
 *   - H.264: a custom mediastreamer "decoder" filter passes every RTP packet on as the panel sent it
 *     (h264tap.h)
 *   - audio: a custom mediastreamer sound card passes the decoded sound on, as Opus (lpcommon.h); a
 *     single G.711 codec is forced on the call so it is 8 kHz mono
 * to the address the control plane names ('V' on stdin), go2rtc's own for the camera being viewed -> HA.
 *
 * WHAT IS WHERE. What to do with a call, a ring, an announcement or a viewer, and when, is decided
 * in recvcore.h, which knows no liblinphone and is unit-tested (test/recvcore_test.c); its header
 * says what there is to know about a panel. This file is the rest: it turns what liblinphone and
 * the media threads report into the core's inputs, and what the core decides into liblinphone calls
 * (the op_ functions). test/recv_check.mjs runs the compiled helper through whole calls against a
 * stand-in for Urmet's server and a panel.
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
 * With RECV_AUDIO_OPEN the camera call is answered with its audio open already (config() has the
 * why), and the 'M' and 'Q' only let the microphone through and hold it back.
 *
 * Doorbell rings (issue #24): a panel that is ringing ignores camera calls, so an announcement during
 * a ring has to go out on the ring itself. recv therefore also registers the places' doorbell (channel)
 * accounts (RECV_RING_ACCOUNTS; the registrar forks the ring here and to the Node doorbell listener and
 * the phones), holds the ring unanswered ("RING held <panel>" on stdout) and answers it on an 'R'
 * on stdin, the way the app answers (audio SendRecv, video RecvOnly). Answering takes the call, so the
 * phones stop ringing. An 'E' instead shows the ring on the camera without answering it: early media,
 * as the app's "view camera" on its incoming-call screen, so the phones keep ringing.
 *
 * Only the call takes the sound: the two FIFOs are one each for the process, and a ring on view and a
 * camera call to another panel can have their media running side by side. Every call captures
 * silence from a card that opens neither FIFO (the quiet card, lpcommon.h), and the call that is
 * answered is given the one that reads them (lp_give_sound, before its answer): a ring shown with
 * early media takes no clip and none of the viewer's voice, which would be heard at a panel nobody
 * answered, and the end of a clip it took was counted for the announcement all the same.
 *
 * The call is placed by the control plane (src/ipercom.ts, from account A) via call_device_req with
 * uri_to_call/response_uri pointed at account B, so the gateway routes the panel INVITE here, and
 * sends its own answer to that request here too: a text message, handed on to the control plane as
 * it came ("MESSAGE <text>" on stdout). This program only registers + answers + taps; teardown is an
 * in-dialog BYE, on an 'H' from the control plane (a camera switch or the "hang up" button) or after
 * an idle timeout (no viewer for RECV_IDLE_SECONDS: go2rtc closes the stream when its last one
 * leaves). It stays registered for the next call.
 *
 * ONE CHANNEL EACH WAY with the control plane: its commands come as lines on stdin, and what happens
 * here goes back as machine lines on stdout, among the log lines and in the order it happened
 * (src/helperProtocol.ts spells both out; main()'s usage text repeats them). Until 1.6.1 there were
 * five: two signals, a file holding the viewer's address, the letters on stdin, and a curl started
 * for each of four events, whose requests reached the control plane in no particular order.
 *
 * Usage: recv <B-username> <B-password>   (see the env vars documented at main()).
 */
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>

/* Timestamped log line. The control plane stamps every line and liblinphone stamps its own, so without
 * a stamp here the order of "audio started", "first keyframe" and "viewer attached" could not be told
 * from a user's log. Every line of the helper's own goes to STDOUT ([atap]/[tap]/[pub] included), so
 * lines stay in order; liblinphone's go to stderr (lpcommon.h lp_log_line). Several threads log (the
 * main loop, the media tickers, the publisher's sender), and the control plane reads machine lines
 * (tell(), below) from the same stream: the stamp and the text go out under stdout's lock, so no
 * other thread's line can land between them.
 *
 * A log line is one line, whatever its arguments carry. Some carry what the far end sent (a call's
 * or a registration's `message`, a refusal's reason phrase), and belle-sip takes a bare line feed
 * in a reason phrase (measured): what followed it was a line of its own on stdout, where the
 * control plane reads the machine lines, and a station's `x\nRESULT 1 ok\ny` answered a press that
 * had failed. Every line break in it is a space; the line ends where the log call ends it (each
 * ends its format with the one line feed), cut short past the buffer. */
static void rlog(const char *fmt, ...) {
  char text[4096] = "";
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(text, sizeof text, fmt, ap);
  va_end(ap);
  size_t n = strlen(text);
  if (n && text[n - 1] == '\n') text[--n] = '\0';
  for (size_t i = 0; i < n; i++)
    if (text[i] == '\n' || text[i] == '\r') text[i] = ' ';
  struct timeval tv;
  gettimeofday(&tv, NULL);
  struct tm tm;
  gmtime_r(&tv.tv_sec, &tm);
  char when[24];
  strftime(when, sizeof when, "%Y-%m-%dT%H:%M:%S", &tm);
  flockfile(stdout);
  printf("%s.%03dZ %s\n", when, (int)(tv.tv_usec / 1000), text);
  fflush(stdout);
  funlockfile(stdout);
}

/* A machine line for the control plane: what happened here, in the words src/helperProtocol.ts
 * lists. No stamp, alone on its line, and written under the same lock as the log lines. */
static void tell(const char *fmt, ...) {
  flockfile(stdout);
  va_list ap;
  va_start(ap, fmt);
  vprintf(fmt, ap);
  va_end(ap);
  fputc('\n', stdout);
  fflush(stdout);
  funlockfile(stdout);
}
#define TAP_LOG rlog
#include "lpcommon.h"
#include "recvcore.h"
#include <fcntl.h>

_Static_assert(RECV_URL_MAX <= CAMPUB_URL_MAX, "an address the core takes fits the publisher");

/* ---- what liblinphone holds for the core ------------------------------------------------------ */
static LinphoneCore *g_lc = NULL;
static LinphoneCall *g_call = NULL; /* the call (the core's RC_CALL_SETUP / RC_CALL_UP) */
static int g_call_over = 0;         /* ...has ended: liblinphone has said so */
static LinphoneCall *g_ring = NULL; /* the doorbell ring the core holds unanswered */
static int g_ring_over = 0;         /* ...has ended */
static volatile sig_atomic_t g_running = 1;

/* The doorbell accounts (RECV_RING_ACCOUNTS): a call to one of them is a ring, a call to the camera
 * account is a camera call. */
#define MAX_RING_ACCOUNTS 8
static const char *g_ring_users[MAX_RING_ACCOUNTS];
static int g_n_ring_users = 0;

static int is_ring_account(const char *user) {
  for (int i = 0; user && i < g_n_ring_users; i++)
    if (strcmp(g_ring_users[i], user) == 0) return 1;
  return 0;
}

static void on_sigint(int _sig) { (void)_sig; g_running = 0; }

static void on_reg_state(LinphoneCore *lc, LinphoneProxyConfig *cfg,
                         LinphoneRegistrationState state, const char *message) {
  (void)lc; (void)cfg;
  rlog("[recv] registration: %s (%s)\n",
       linphone_registration_state_to_string(state), message ? message : "");
}

static void on_global_state(LinphoneCore *lc, LinphoneGlobalState state, const char *message) {
  (void)lc;
  rlog("[recv] global state: %s (%s)\n",
       linphone_global_state_to_string(state), message ? message : "");
}

/* ---- what liblinphone reports, for the core ---------------------------------------------------
 * liblinphone reports a call's states from inside its own functions: from the round of the main
 * loop, but also from inside what the core has just asked for (a call's media comes up inside the
 * answer, its end inside the hang-up). The core is not to be called from inside its own doing, so a
 * report is queued here and handed over when the core has returned (reports_in), each with the
 * call it is about: by then that may no longer be the call, or the ring. A text message is a report
 * like the others, so that its line stands where it came among theirs.
 *
 * A message (anyone can send an account a burst of them) is dropped once EV_MAX reports wait. A ring
 * or a panel's call never is: the library holds at most max_calls calls at a time (10, its default)
 * and turns away every call past those itself (busy), so they cannot pile up, and one dropped here
 * was left ringing, out of the core's sight, until its inc_timeout, where the core is what answers
 * or declines a call. Nor is what is said of the call in hand and of the held ring (its media, its
 * end): when that was dropped, a lost end left the core holding a ring or a call that was gone,
 * which declined every ring or camera call after it, and a lost media report left a call answered
 * that never went live. The queue grows for all of these. */
typedef enum { EV_RING, EV_CALL, EV_MEDIA, EV_OVER, EV_MESSAGE } EvType;
typedef struct { EvType type; LinphoneCall *call; char *text; } Ev;
#define EV_MAX 32
static Ev *g_ev = NULL;
static int g_evn = 0, g_evcap = 0;

static void report(EvType type, LinphoneCall *call, char *text) {
  if (type == EV_MESSAGE && g_evn >= EV_MAX) {
    rlog("[recv] %d reports are waiting: a message is dropped\n", EV_MAX);
    free(text);
    return;
  }
  if (g_evn == g_evcap) {
    const int cap = g_evcap ? 2 * g_evcap : 2 * EV_MAX;
    Ev *more = realloc(g_ev, (size_t)cap * sizeof *more);
    if (!more) {
      rlog("[recv] no memory left for a report about the call -> exiting (the add-on starts the helper again)\n");
      exit(1);
    }
    g_ev = more;
    g_evcap = cap;
  }
  g_ev[g_evn].type = type;
  g_ev[g_evn].call = call ? linphone_call_ref(call) : NULL;
  g_ev[g_evn].text = text;
  g_evn++;
}

/* The call in hand has ended. Its End, its Error and its Released all say so and once is enough:
 * whoever calls this has seen that it is the call in hand, and that this is the first time. */
static void call_over(LinphoneCall *call) {
  g_call_over = 1;
  report(EV_OVER, call, NULL);
}

static void ring_over(LinphoneCall *call, const char *message) {
  if (g_ring_over) return;
  g_ring_over = 1;
  rlog("[recv] ring: ended (%s)\n", message ? message : "");
  report(EV_OVER, call, NULL);
}

static void on_call_state(LinphoneCore *lc, LinphoneCall *call,
                          LinphoneCallState state, const char *message) {
  (void)lc;
  rlog("[recv] call state: %s\n", linphone_call_state_to_string(state));
  switch (state) {
  case LinphoneCallIncomingReceived: {
    /* A doorbell ring comes to a channel account, a camera call to account B. */
    const LinphoneAddress *to = linphone_call_get_to_address(call);
    report(to && is_ring_account(linphone_address_get_username(to)) ? EV_RING : EV_CALL, call, NULL);
    break;
  }
  case LinphoneCallStreamsRunning: {
    const LinphoneCallParams *cp = linphone_call_get_current_params(call);
    const LinphoneCallParams *rp = linphone_call_get_remote_params(call);
    rlog("[recv] negotiated audio direction: %s (remote %s), video %s\n",
         cp ? dir_name(linphone_call_params_get_audio_direction(cp)) : "?",
         rp ? dir_name(linphone_call_params_get_audio_direction(rp)) : "?",
         cp ? dir_name(linphone_call_params_get_video_direction(cp)) : "?");
    report(EV_MEDIA, call, NULL);
    break;
  }
  case LinphoneCallEnd:
  case LinphoneCallError:
  case LinphoneCallReleased:
    /* The held ring ended before anyone needed it (answered elsewhere, or the panel gave up). */
    if (call == g_ring) {
      ring_over(call, message);
      break;
    }
    if (call != g_call) { /* a ring or a call that was declined here: nothing of the call that is up changes */
      if (state != LinphoneCallReleased) rlog("[recv] other call ended: %s\n", message ? message : "");
      break;
    }
    if (g_call_over) break;
    rlog("[recv] call ended: %s\n", message ? message : "");
    {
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
    }
    call_over(call);
    break;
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

/* A text message to one of the accounts registered here. The gateway answers the control plane's
 * camera request with one (call_device_resp: accepted, or busy, unreachable, refused...), and sends
 * it to the camera account, which only this process holds. It is handed on as it came, like the app
 * takes it (LinphoneMessageReceiverSipClient.onMessageReceived: the message's text, nothing else);
 * what it says is the control plane's to read. On one line: a line break inside it becomes a space,
 * which is the same to JSON. */
#define MESSAGE_MAX 8192
static void on_message(LinphoneCore *lc, LinphoneChatRoom *room, LinphoneChatMessage *msg) {
  (void)lc; (void)room;
  const char *text = linphone_chat_message_get_utf8_text(msg);
  if (!text || !*text) return;
  const size_t n = strlen(text);
  if (n >= MESSAGE_MAX) {
    rlog("[recv] a message of %zu bytes is too long to pass on; dropped\n", n);
    return;
  }
  char *line = malloc(n + 1);
  if (!line) return;
  for (size_t i = 0; i <= n; i++) line[i] = (text[i] == '\r' || text[i] == '\n') ? ' ' : text[i];
  report(EV_MESSAGE, NULL, line);
}

/* Who a call is from, as the call names it: the panel's code. It goes into a line the control plane
 * reads ("RING held <panel>") and into the log, so it is one word of what such a code is made of,
 * whatever the call says: a name with a line break in it would be a line of its own. */
static const char *caller(LinphoneCall *call, char *out, size_t outsz) {
  const LinphoneAddress *a = linphone_call_get_remote_address(call);
  const char *u = a ? linphone_address_get_username(a) : NULL;
  size_t n = 0;
  for (; u && u[n] && n + 1 < outsz; n++) {
    const char c = u[n];
    const int plain = (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
                      c == '_' || c == '#' || c == '.' || c == '-' || c == '+';
    out[n] = plain ? c : '?';
  }
  if (n == 0) out[n++] = '?';
  out[n] = '\0';
  return out;
}

static int still_ringing(LinphoneCall *call) {
  const LinphoneCallState st = linphone_call_get_state(call);
  return st == LinphoneCallIncomingReceived || st == LinphoneCallIncomingEarlyMedia;
}

/* Answer the panel's camera call: video received only, audio received only as the app answers it,
 * or open both ways (RecvConfig.audio_at_answer). It is the call BEFORE it is accepted: the
 * library reports on it from inside the accept (its media is up when the accept returns), and an
 * end that came from in there would otherwise be taken for some other call's and never reach the
 * core, which would then hold on to a call that is gone and decline every next one. */
static void answer_call(LinphoneCall *call, int audio_open) {
  LinphoneCallParams *p = linphone_core_create_call_params(g_lc, call);
  linphone_call_params_enable_audio(p, TRUE);
  linphone_call_params_set_audio_direction(p, audio_open ? LinphoneMediaDirectionSendRecv : LinphoneMediaDirectionRecvOnly);
  linphone_call_params_enable_video(p, TRUE);
  linphone_call_params_set_video_direction(p, LinphoneMediaDirectionRecvOnly);
  g_call = linphone_call_ref(call);
  g_call_over = 0;
  lp_give_sound(g_lc, call, "[recv]"); /* the call: its announcements and the viewer's voice */
  const LinphoneStatus rc = linphone_call_accept_with_params(call, p);
  linphone_call_params_unref(p);
  if (rc != 0) {
    /* Not answered, and not left ringing either: declined, and its end is the call's end. */
    rlog("[recv] the call could not be answered -> declining it\n");
    linphone_call_decline(call, LinphoneReasonBusy);
    if (!g_call_over) call_over(call); /* (the decline itself may have reported its end already) */
  }
}

/* Hand the queued reports to the core, in the order they came. What the core does about one may
 * bring more (they are appended and handed over in the same pass). */
static void reports_in(Recv *R, long long now) {
  for (int i = 0; i < g_evn; i++) {
    Ev e = g_ev[i];
    char who[64];
    switch (e.type) {
    case EV_RING:
      /* Still ringing? One that ended between its arrival and now is nobody's. */
      if (!still_ringing(e.call)) break;
      if (recv_ring(R, caller(e.call, who, sizeof who))) {
        g_ring = linphone_call_ref(e.call);
        g_ring_over = 0;
      } else {
        linphone_call_decline(e.call, LinphoneReasonBusy);
      }
      break;
    case EV_CALL: {
      if (!still_ringing(e.call)) break; /* given up before it was looked at: there is nothing to answer */
      const LinphoneCallParams *rp = linphone_call_get_remote_params(e.call);
      rlog("[recv] panel's audio offer: %s\n", rp ? dir_name(linphone_call_params_get_audio_direction(rp)) : "?");
      const RcAnswer what = recv_call(R, caller(e.call, who, sizeof who));
      if (what == RC_DECLINE) linphone_call_decline(e.call, LinphoneReasonBusy);
      else answer_call(e.call, what == RC_ANSWER_OPEN);
      break;
    }
    case EV_MEDIA:
      if (e.call == g_call) recv_media_up(R, now);
      break;
    case EV_OVER:
      if (e.call == g_ring) {
        linphone_call_unref(g_ring);
        g_ring = NULL;
        g_ring_over = 0;
        recv_ring_ended(R);
      } else if (e.call == g_call) {
        linphone_call_unref(g_call);
        g_call = NULL;
        g_call_over = 0;
        recv_call_ended(R);
      }
      break;
    case EV_MESSAGE:
      tell("MESSAGE %s", e.text);
      free(e.text);
      break;
    }
    if (e.call) linphone_call_unref(e.call);
  }
  g_evn = 0;
}

/* ---- what the core does, in liblinphone (RecvOps) --------------------------------------------- */

/* What the media threads say at this moment (h264tap.h, talkout.h). */
static void op_look(void *ctx, RecvInputs *out) {
  (void)ctx;
  time_t drained = g_last_drain;
  long long ago = drained ? (long long)(time(NULL) - drained) * 1000 : -1;
  RecvInputs in = {
      .keyframe_seen = g_keyframe_seen,
      .drained_ms_ago = drained ? (ago < 0 ? 0 : ago) : -1,
      .want_keyframe = g_tap_want_keyframe && g_call && !g_call_over &&
                       linphone_call_get_state(g_call) == LinphoneCallStreamsRunning,
      .talk_active = g_talk_active,
      .talk_clips = g_talk_clips,
      .mic_active = g_mic_active,
  };
  *out = in;
}

/* Answer the held ring like the app answers one (LinphoneSipCallActionPerformer.accept: audio
 * SendRecv, video RecvOnly). Answering takes the call, so the phones stop ringing. */
static int op_ring_answer(void *ctx) {
  (void)ctx;
  if (!g_ring || g_ring_over || !still_ringing(g_ring)) return -1; /* its end is about to be handed over */
  LinphoneCall *c = g_ring;
  LinphoneCallParams *p = linphone_core_create_call_params(g_lc, c);
  linphone_call_params_enable_audio(p, TRUE);
  linphone_call_params_set_audio_direction(p, LinphoneMediaDirectionSendRecv);
  linphone_call_params_enable_video(p, TRUE);
  linphone_call_params_set_video_direction(p, LinphoneMediaDirectionRecvOnly);
  /* It is the call BEFORE it is accepted, as a camera call is (answer_call). Shown with early media,
   * it has captured silence so far: its capture is swapped for the sound card's here. */
  g_ring = NULL;
  g_call = c; /* keeps the ref taken when the ring arrived */
  g_call_over = 0;
  lp_give_sound(g_lc, c, "[recv]");
  const LinphoneStatus rc = linphone_call_accept_with_params(c, p);
  linphone_call_params_unref(p);
  if (rc != 0) {
    g_call = NULL;
    linphone_call_decline(c, LinphoneReasonBusy);
    linphone_call_unref(c);
    return 0;
  }
  return 1;
}

/* The panel's own offer, as the app's remoteSendVideo: our current params are empty before an answer. */
static int op_ring_video(void *ctx) {
  (void)ctx;
  if (!g_ring) return 0;
  const LinphoneCallParams *rp = linphone_call_get_remote_params(g_ring);
  LinphoneMediaDirection vd = rp && linphone_call_params_video_enabled(rp)
                                  ? linphone_call_params_get_video_direction(rp)
                                  : LinphoneMediaDirectionInactive;
  if (vd == LinphoneMediaDirectionSendOnly || vd == LinphoneMediaDirectionSendRecv) return 1;
  rlog("[recv] ring: the panel sends no video on this ring (%s)\n", dir_name(vd));
  return 0;
}

/* Early media: the panel streams while the call keeps ringing, so the phones keep ringing too. Its
 * capture is the quiet card's (silence): an announcement or the viewer's voice is the call's. */
static int op_ring_show(void *ctx) {
  (void)ctx;
  return g_ring && !g_ring_over && linphone_call_accept_early_media(g_ring) == 0;
}

/* The call is over when this returns: an in-dialog BYE if it was not, the one the official app
 * sends too (liblinphone takes the call for ended inside the hang-up, with the BYE out and its
 * answer still to come; the rounds are for a library that does not); then it is let go of. */
static void op_end(void *ctx) {
  (void)ctx;
  if (!g_call) return;
  LinphoneCall *c = g_call;
  if (!g_call_over) linphone_call_terminate(c);
  for (int i = 0; i < 40 && !g_call_over; i++) {
    linphone_core_iterate(g_lc);
    usleep(25 * 1000);
  }
  g_call = NULL; /* whatever is still reported of it is of no call */
  g_call_over = 0;
  linphone_call_unref(c);
}

static int op_audio_is_open(void *ctx) {
  (void)ctx;
  const LinphoneCallParams *cp = g_call ? linphone_call_get_current_params(g_call) : NULL;
  return cp && linphone_call_params_get_audio_direction(cp) == LinphoneMediaDirectionSendRecv;
}

/* The app's Ipercom "open audio": re-INVITE the call with audio SendRecv, everything else as is.
 * liblinphone knows when a call cannot take one and says so here, and the core tries again: in
 * the middle of another change of the call (its own gate, by the call's state), and while another
 * request of ours is still unanswered on it (belle-sip: "cannot create [INVITE] request ... while
 * pending [INFO] transaction"). Until 1.6.0 a list of call states was kept here to wait out as
 * well; it said nothing the library does not say itself, and held an announcement back for as
 * long as a panel kept the call on hold. */
static int op_open_audio(void *ctx) {
  (void)ctx;
  if (!g_call) return 0;
  LinphoneCallParams *p = linphone_core_create_call_params(g_lc, g_call);
  linphone_call_params_set_audio_direction(p, LinphoneMediaDirectionSendRecv);
  const LinphoneStatus st = linphone_call_update(g_call, p);
  linphone_call_params_unref(p);
  return st == 0;
}

static void op_keyframe(void *ctx) {
  (void)ctx;
  if (!g_call) return;
  linphone_call_send_vfu_request(g_call); /* liblinphone's RTCP path */
  send_pfu_info(g_call);                  /* explicit SIP INFO media_control+xml (what lands) */
}

/* campub.h connects to go2rtc there, and the taps' packets go out from the next keyframe. */
static void op_publish(void *ctx, const char *url) {
  (void)ctx;
  campub_set_target(url);
}

static void op_source(void *ctx, int n) {
  (void)ctx;
  g_tap_source = n;
}

static void op_fresh_viewer(void *ctx) {
  (void)ctx;
  g_tap_gen++;
}

static void op_expect_picture(void *ctx) {
  (void)ctx;
  g_keyframe_seen = 0;
}

static void op_forget_viewer(void *ctx) {
  (void)ctx;
  g_last_drain = 0;
}

static void op_mic_mute(void *ctx, int muted) {
  (void)ctx;
  g_mic_muted = muted;
}

/* The core's lines, one or several at a time: a "[recv] ..." line goes to the log with its stamp, any
 * other is a machine line for the control plane. */
static void op_say(void *ctx, const char *fmt, ...) {
  (void)ctx;
  char text[2048];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(text, sizeof text, fmt, ap);
  va_end(ap);
  for (char *line = text; *line;) {
    char *end = strchr(line, '\n');
    if (end) *end = '\0';
    if (strncmp(line, "[recv]", 6) == 0) rlog("%s\n", line);
    else if (*line) tell("%s", line);
    if (!end) break;
    line = end + 1;
  }
}

static const RecvOps g_ops = {
    .look = op_look,
    .ring_answer = op_ring_answer,
    .ring_video = op_ring_video,
    .ring_show = op_ring_show,
    .end = op_end,
    .audio_is_open = op_audio_is_open,
    .open_audio = op_open_audio,
    .keyframe = op_keyframe,
    .publish = op_publish,
    .source = op_source,
    .fresh_viewer = op_fresh_viewer,
    .expect_picture = op_expect_picture,
    .forget_viewer = op_forget_viewer,
    .mic_mute = op_mic_mute,
    .say = op_say,
};

/* ---- the core's settings ----------------------------------------------------------------------- */

static RecvConfig config(void) {
  const char *idle = getenv("RECV_IDLE_SECONDS");
  const char *start = getenv("RECV_TALK_START_MS");
  RecvConfig c = {
      /* A call's media starts inside its answer (answer_call); this is for one whose does not. As
       * long as the 2Voice helper gives a call it placed (STREAMS_TIMEOUT_MS). */
      .setup_ms = 20000,
      .idle_ms = (idle && atoll(idle) > 0 ? atoll(idle) : 10) * 1000,
      /* A keyframe is asked for about once a second until the tap has passed one on (needed when
       * two cameras stream at once: the panel does not reliably send a start-of-call IDR to each);
       * with none in this window the call is given up, so that go2rtc starts over from a clean
       * state instead of holding a black channel. */
      .keyframe_ms = 12000,
      .nudge_ms = 1000,
      .talk_call_ms = 20000,
      .talk_start_ms = start && atoll(start) > 0 ? atoll(start) : 25000,
      .audio_retry_ms = 300,
      .audio_retry_log_ms = 10000,
      /* RECV_AUDIO_OPEN (the two_way_audio_open_at_start option): answer the camera call with audio
       * SendRecv instead of the app's RecvOnly, the microphone held back until an 'M'.
       *
       * Why it exists: the app opens the audio in the middle of the view, with a re-INVITE. The
       * panels measured so far run liblinphone 3.x (2017; "belle-sip/1.6.1" in their User-Agent),
       * where a stream whose direction changes is a changed codec, and a changed codec stops and
       * restarts EVERY stream of the call, the camera included (3.11 sal.c
       * sal_stream_description_equals, callbacks.c linphone_core_update_streams). Measured on a 4NP
       * panel, with a re-INVITE that changed nothing but the audio direction: the panel sent no
       * sound for 1.4 s and no video for 2.4 s, without a packet lost. That is the panel's own
       * doing, whoever asks, and no wording of the request avoids it. (A re-INVITE that changed
       * nothing at all still cost 1.1 s there, with packets lost: Urmet runs two SIP proxies, each
       * with its own media relay, and when we and the panel are registered at different ones the
       * relay that carries the call is the one of whoever sent the last offer, so our offer moves
       * the media to the other relay.) An audio that is open from the answer is never renegotiated,
       * so switching the microphone on costs nothing; the price is that the panel's speaker path is
       * live (playing silence) for the whole of every view. */
      .audio_at_answer = getenv("RECV_AUDIO_OPEN") != NULL,
  };
  return c;
}

/* With RECV_DEBUG, the audio RTP/RTCP counters every 5 s: packet_recv rising = the panel's audio
 * arrives (a silent tap is then a decode problem); rtcp in with a non-zero RTT = the panel's stack
 * sees our stream. */
static void debug_stats(void) {
  static time_t last_stats = 0;
  time_t now = time(NULL);
  if (!g_call || g_call_over || now - last_stats < 5) return;
  last_stats = now;
  LinphoneCallStats *st = linphone_call_get_audio_stats(g_call);
  if (!st) return;
  const rtp_stats_t *r = linphone_call_stats_get_rtp_stats(st);
  rlog("[recv] audio rtp: sent %llu pkts, recv %llu pkts, rtcp in %llu, rtt %.0f ms, sender loss %.1f%%\n",
       (unsigned long long)r->packet_sent, (unsigned long long)r->packet_recv,
       (unsigned long long)r->recv_rtcp_packets, linphone_call_stats_get_round_trip_delay(st) * 1000.0,
       linphone_call_stats_get_sender_loss_rate(st));
  linphone_call_stats_unref(st);
}

/* THE loop (50 ms rounds): liblinphone's round, the commands that came, what liblinphone reported,
 * and whatever is due. What the tick brings about in liblinphone is reported in the next round: the
 * core takes a report whenever it comes.
 *
 * The commands are read BEFORE the round's reports are handed over. The two have no order in
 * common, but the control plane names the viewer ('V') and only then asks the place for the call,
 * so a call that comes in the same round as its 'V' must find the name: handed over first, it was
 * answered for nobody and its picture went nowhere. The other way round nothing is lost: a command
 * that finds the call as it was a moment ago (an 'H' for a call the panel has just ended) ends in
 * the same place. The pause comes at the end, as in station.c. */
static void serve(Recv *R) {
  int stdin_open = 1;
  {
    int fl = fcntl(STDIN_FILENO, F_GETFL, 0);
    if (fl < 0 || fcntl(STDIN_FILENO, F_SETFL, fl | O_NONBLOCK) < 0) stdin_open = 0;
  }
  char cmd[CAMPUB_URL_MAX + 16]; /* the command line being read: a letter, and for V an address */
  size_t cmd_len = 0;
  int cmd_long = 0;
  const int debug = getenv("RECV_DEBUG") != NULL;
  while (g_running) {
    linphone_core_iterate(g_lc);
    const long long now = now_ms();
    /* Commands from the control plane (src/video.ts), a line each. */
    while (stdin_open) {
      char buf[256];
      ssize_t got = read(STDIN_FILENO, buf, sizeof buf);
      if (got == 0) { stdin_open = 0; break; } /* no control plane on stdin (run by hand): ignore */
      if (got < 0) break;                      /* EAGAIN: nothing more right now */
      for (ssize_t i = 0; i < got; i++) {
        if (buf[i] == '\n') {
          cmd[cmd_len] = '\0';
          if (cmd_long) rlog("[recv] a command line longer than %zu bytes was dropped\n", sizeof cmd - 1);
          else if (cmd_len) recv_command(R, cmd, now);
          cmd_len = 0;
          cmd_long = 0;
        } else if (buf[i] == '\r') {
          /* not ours, but harmless */
        } else if (cmd_len + 1 < sizeof cmd) {
          cmd[cmd_len++] = buf[i];
        } else {
          cmd_long = 1;
        }
      }
    }
    reports_in(R, now);
    recv_tick(R, now);
    if (debug) debug_stats();
    usleep(50 * 1000);
  }
  /* Hang up cleanly (BYE) so the door station frees the video channel; otherwise it stays "busy"
   * and won't ring again until its session timer expires. */
  recv_stop(R);
}

int main(int argc, char **argv) {
  lp_log_to_stderr(); /* first: the library's lines go to stderr, never among the machine lines */
  if (argc < 3) {
    fprintf(stderr,
            "usage: %s <B-username> <B-password>\n"
            "  env (set by src/video.ts): RECV_DATA_DIR=<dir> (per-recv, MUST be unique), "
            "RECV_UUID=<uuid> (stable +sip.instance id so a restart replaces our binding), "
            "RECV_IDLE_SECONDS=<n> (default 10), RECV_AUDIO_IN=<fifo> (announcement PCM, s16le 8k "
            "mono), RECV_TALK_WARMUP_MS=<ms> (silence before the clip once the audio is open: the panel's "
            "speaker comes on late; default 0), RECV_TALK_START_MS=<ms> (how long a clip may take to "
            "start once the call's audio is open, before its announcement is given up; default 25000), "
            "RECV_MIC_IN=<fifo> (two-way audio: the viewer's microphone, G.711 A-law 8k mono), "
            "RECV_AUDIO_OPEN=1 (answer the camera call with its audio open, the microphone held back "
            "until an M: no renegotiation, so no pause, when it is switched on), "
            "RECV_RING_ACCOUNTS=<user pass, a line each> (doorbell accounts: hold their rings), "
            "RECV_RING_SECONDS=<n> (how long a ring nobody answers is held; default 60, the app's), "
            "SIP_REALM, RECV_DEBUG=1 (per-second audio level, "
            "RTP counters, liblinphone warnings), RECV_TRACE=1 (liblinphone's full trace)\n"
            "  stdin, a command per line (src/helperProtocol.ts):\n"
            "    V <address>  where the camera goes: go2rtc's address for the stream of the viewer who "
            "waits (rtsp://127.0.0.1:<port>/<name>); V alone = nobody watches. The call's video and "
            "sound are published there as RTP, H.264 as received and Opus, from the next picture "
            "that starts: a call answered, a ring shown (E), or K\n"
            "    K  a viewer came to the call that is up (or to the ring on view): publish to the "
            "address of the last V and ask the panel for a keyframe\n"
            "    H  hang up the call that is up (in-dialog BYE); with none up, give up the announcement "
            "that waits for one (TALK done); stay registered\n"
            "    T  announcement: open the audio of the call that is up (or of the next one) and hold "
            "it until the clip from RECV_AUDIO_IN has played\n"
            "    R  the same on the held doorbell ring, answering it\n"
            "    P  the clip of the latest announcement is on its way into RECV_AUDIO_IN (its writer has "
            "begun): a clip that ends from here is its own. One that played when it was asked for is "
            "an earlier announcement's, and its end is not this one's\n"
            "    E  show the held ring on the camera without answering it (early media)\n"
            "    M  microphone: open the audio of the call that is up for the audio arriving on "
            "RECV_MIC_IN (with no call but a held ring: answer the ring)\n"
            "    Q  microphone off: discard that audio until the next M (the call's audio stays open)\n"
            "  stdin closing is ignored.\n"
            "  stdout machine lines, among the log lines:\n"
            "    CALL answered        a panel's call to the camera account is being answered: THE call, "
            "from here to its CALL over\n"
            "    CALL live            the call's media runs\n"
            "    CALL hangup <why>    this process is ending the call itself: nobody watched it for "
            "RECV_IDLE_SECONDS, or no picture came\n"
            "    CALL over            the call is over: hung up here (the BYE is out), or by the panel\n"
            "    RING held <panel>    a doorbell ring is held unanswered\n"
            "    RING answered        it is answered (R, or M with no call up): THE call, from here to its "
            "CALL over\n"
            "    RING shown           the held ring's picture goes to the viewer (E)\n"
            "    RING dark            it has none to show (E): the panel sends no video with it\n"
            "    RING gone            no ring is held: it ended, or there was none to show (E) or to answer\n"
            "    TALK done <n>        the n-th announcement (T or R) is over: played, or given up\n"
            "    MESSAGE <text>       a text message to one of the accounts, as it came (the gateway's "
            "answer to the control plane's camera request)\n",
            argv[0]);
    return 2;
  }
  const char *user = argv[1];
  const char *pass = argv[2];
  lp_talk_env = "RECV_AUDIO_IN"; /* the capture side plays announcements from this FIFO */
  lp_mic_env = "RECV_MIC_IN";    /* ...and the viewer's microphone from this one (two-way audio) */
  if (getenv("RECV_TALK_WARMUP_MS")) g_talk_warmup_ms = atoll(getenv("RECV_TALK_WARMUP_MS"));

  signal(SIGINT, on_sigint);
  signal(SIGTERM, on_sigint);

  LinphoneCoreCbs *cbs = linphone_factory_create_core_cbs(linphone_factory_get());
  linphone_core_cbs_set_call_state_changed(cbs, on_call_state);
  linphone_core_cbs_set_registration_state_changed(cbs, on_reg_state);
  linphone_core_cbs_set_global_state_changed(cbs, on_global_state);
  linphone_core_cbs_set_message_received(cbs, on_message);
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
      /* A ring shown with early media and a camera call to another panel can run side by side: only
       * the call takes an announcement's clip and the viewer's voice (answer_call, op_ring_answer). */
      .quiet_capture = 1,
  };
  LinphoneCore *lc = lp_create_core(&setup, cbs);
  g_lc = lc;
  linphone_core_cbs_unref(cbs);
  /* A ring is held for as long as the app lets one ring (its inc_timeout, 60 s:
   * LinphoneCoreConfigurator.configure); liblinphone's own default gives it up after 30. */
  const char *ring_s = getenv("RECV_RING_SECONDS");
  linphone_core_set_inc_timeout(lc, ring_s && atoi(ring_s) > 0 ? atoi(ring_s) : 60);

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

  RecvConfig cfg = config();
  Recv core;
  recv_init(&core, &cfg, &g_ops, NULL);
  serve(&core);

  if (g_ring) linphone_call_unref(g_ring);
  rlog("[recv] shutting down\n");
  linphone_core_stop(lc);
  linphone_core_unref(lc);
  return 0;
}
