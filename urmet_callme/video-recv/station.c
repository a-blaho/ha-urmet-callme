/* SPDX-License-Identifier: GPL-3.0-or-later (links liblinphone, GPLv3) */
/*
 * station.c - the ONE liblinphone helper per 2Voice place. Compiled into the image next to recv (see
 * ../Dockerfile) and spawned once per place by src/twoVoiceStation.ts, which drives it over stdin (one
 * command letter per line) and reads its replies on stdout. The command alphabet is spelled out in
 * src/helperProtocol.ts and in the usage text below.
 *
 * On 2Voice the camera call IS the door call: the station streams its H.264 on the same auto-insertion
 * call that carries the unlock tone, and it serves one such call at a time. So one process owns the
 * single call to the station and does everything on it.
 *
 * WHAT IS WHERE. What to do next (which call, which tone, when) is decided in stationcore.h, which
 * knows no liblinphone and is unit-tested (test/stationcore_test.c). This file is the rest: it
 * turns what liblinphone and the media threads report into the core's inputs, and what the core
 * decides into liblinphone calls (the op_ functions). test/station_check.mjs runs the compiled
 * helper through whole calls against a stand-in for the station.
 *
 * What the one call does:
 *   - door / gate: an in-call DTMF tone ('1' door, '2' gate, in the call's sound: see
 *     lp_create_core in lpcommon.h), on the call that is up or on one placed for it (register once
 *     at startup; each press then pays only the call-setup time). Presses and camera switches go
 *     out in the order they were asked for, one tone at a time
 *   - camera: relay the call's H.264 (h264tap.h) and decoded audio (lpcommon.h) to go2rtc, at the
 *     address the control plane names, as two independent streams (campub.h), on the call that is up
 *     or on one placed for it; keyframe nudges until the first one; the call ends on an idle timeout
 *     when no viewer is left. The stream to go2rtc belongs to this process, not to a call, so it
 *     stays up across the re-dial of a camera switch
 *   - next camera: DTMF '3' on the live call while its audio is still closed; with the audio open the
 *     station ignores it, so the call is re-placed and the '3's sent before the audio is reopened
 *   - open audio: DTMF '4' (announcements, or the entrance sound on every camera call)
 *   - announcements: a clip read from the talk FIFO (talkout.h) goes out as the call's audio
 *   - two-way audio: the viewer's microphone (STATION_MIC_IN, talkout.h MicIn) goes out the same way,
 *     after the open-audio digit, the app's button before you talk; on a held ring it answers the ring
 *   - doorbell ring: held unanswered; a door press / announcement during it answers it (the station
 *     refuses new calls while ringing); the camera shows it with early media, as the app does
 * Before 2026-11 this was two processes (opendoor for the door, recv in outgoing mode for the camera),
 * each registering the channel account, coordinated from Node; the logic is theirs, merged.
 *
 * Headers on the call (the app sends one or the other):
 *   door/warm/announcement: `auto_insertion: true` + audio and video recvonly (a cloud-listed 2Voice
 *     unit is a video door station; some 403 an audio-only offer), or `mac: <MAC>` + audio only for a
 *     phase-B station (STATION_MAC; it answers 486 to auto_insertion)
 *   camera: `mac: <MAC>` for phase-B, NO header for a cloud-listed station (the app's callCCTV), audio
 *     sendrecv + video recvonly
 *
 * Usage: station <in-username> <in-password> <out-sip-uri>
 *   env: STATION_DATA_DIR (writable, unique per place), STATION_UUID (stable +sip.instance id),
 *        STATION_KEEPALIVE_MS, STATION_PREWARM_HOLD_MS, STATION_IDLE_SECONDS, STATION_MAC,
 *        STATION_AUDIO_IN, STATION_MIC_IN, STATION_TALK_DTMF, STATION_TALK_START_MS, STATION_ANSWER_RING,
 *        STATION_OPEN_AUDIO_AT_START, STATION_SWITCH_GAP_MS, STATION_CAM_CYCLE,
 *        STATION_REDIAL_DELAY_MS, STATION_SWAP_DEBOUNCE_MS, STATION_TONE_GAP_MS, STATION_VIDEO,
 *        STATION_RECEIVES_ONLY, STATION_DEBUG, STATION_TRACE, SIP_REALM
 */
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

/* A log line is one line, whatever its arguments carry. Some carry what the far end sent (a call's
 * or a registration's `message`, a refusal's reason phrase), and belle-sip takes a bare line feed
 * in a reason phrase (measured): what followed it was a line of its own on stdout, where the
 * control plane reads the machine lines, and a station's `x\nRESULT 1 ok\ny` answered a press that
 * had failed. Every line break in it is a space; the line ends where the log call ends it (each
 * ends its format with the one line feed), cut short past the buffer. */
static void slog(const char *fmt, ...) {
  char text[4096] = "";
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(text, sizeof text, fmt, ap);
  va_end(ap);
  size_t n = strlen(text);
  if (n && text[n - 1] == '\n') text[--n] = '\0';
  for (size_t i = 0; i < n; i++)
    if (text[i] == '\n' || text[i] == '\r') text[i] = ' ';
  flockfile(stdout); /* several threads log; a line and its flush stay together */
  fputs(text, stdout);
  fputc('\n', stdout);
  fflush(stdout);
  funlockfile(stdout);
}
#define TAP_LOG slog
#include "lpcommon.h"
#include "stationcore.h"

_Static_assert(STATION_URL_MAX <= CAMPUB_URL_MAX, "an address the core takes fits the publisher");

/* ---- what liblinphone holds for the core ------------------------------------------------------ */
static LinphoneCore *g_lc = NULL;
static const char *g_out_uri = NULL;
static LinphoneCall *g_call = NULL; /* the call (the core's ST_CALL_SETUP / ST_CALL_UP) */
static int g_call_over = 0;         /* ...has ended: liblinphone has said so */
static LinphoneCall *g_ring = NULL; /* the doorbell ring the core holds unanswered */
static int g_ring_over = 0;         /* ...has ended */
static volatile sig_atomic_t g_running = 1;
static volatile int g_reg_ok = 0;     /* registration succeeded */
static volatile int g_reg_failed = 0; /* registration failed (bad creds / server) */

static long long env_ms(const char *name, long long dflt) {
  const char *e = getenv(name);
  return (e && *e) ? atoll(e) : dflt;
}

/* Phase-B (1083/58A family) is identified by STATION_MAC. Those stations accept an audio-only INVITE
 * with a `mac` header; cloud-listed 2Voice panels 403 an audio-only offer (observed on a 1760/16) and
 * keep the video graph. */
static const char *phase_b_mac(void) {
  const char *mac = getenv("STATION_MAC");
  return (mac && *mac) ? mac : NULL;
}

static void on_sig(int _s) { (void)_s; g_running = 0; }

/* Announcement diagnostics: the NEGOTIATED audio (codec + direction, ours and the station's). An
 * announcement only reaches the station when our side may send: "sendrecv"/"sendonly" here. A
 * station answering "sendonly" (from its side) puts us on recvonly, and nothing we play gets out. */
static void log_audio_media(LinphoneCall *call, const char *when) {
  const LinphoneCallParams *cp = linphone_call_get_current_params(call);
  const LinphoneCallParams *rp = linphone_call_get_remote_params(call);
  const LinphonePayloadType *pt = cp ? linphone_call_params_get_used_audio_payload_type(cp) : NULL;
  slog("[station] audio (%s): %s/%d, our direction %s, station offered %s\n", when,
       pt ? linphone_payload_type_get_mime_type(pt) : "?",
       pt ? linphone_payload_type_get_clock_rate(pt) : 0,
       cp ? dir_name(linphone_call_params_get_audio_direction(cp)) : "?",
       rp ? dir_name(linphone_call_params_get_audio_direction(rp)) : "?");
}

/* Audio RTP counters for the call so far: "sent" rising while a clip plays = it left for the station;
 * "recv" = the station sends audio back (its microphone is open). */
static void log_audio_rtp(LinphoneCall *call, const char *when) {
  LinphoneCallStats *st = linphone_call_get_audio_stats(call);
  if (!st) return;
  const rtp_stats_t *r = linphone_call_stats_get_rtp_stats(st);
  slog("[station] audio rtp (%s): sent %llu pkts (%llu B), recv %llu pkts, lost %lld\n", when,
       (unsigned long long)r->packet_sent, (unsigned long long)r->sent,
       (unsigned long long)r->packet_recv, (long long)r->cum_packet_loss);
  linphone_call_stats_unref(st);
}

static void on_reg_state(LinphoneCore *lc, LinphoneProxyConfig *cfg,
                         LinphoneRegistrationState state, const char *message) {
  (void)lc; (void)cfg;
  slog("[station] registration: %s (%s)\n",
       linphone_registration_state_to_string(state), message ? message : "");
  if (state == LinphoneRegistrationOk) g_reg_ok = 1;
  else if (state == LinphoneRegistrationFailed) g_reg_failed = 1;
}

/* ---- what liblinphone reports, for the core ---------------------------------------------------
 * liblinphone reports a call's states from inside its own functions: from the round of the main
 * loop, but also from inside what the core has just asked for (a ring's media comes up inside the
 * answer, a call's end inside the hang-up). The core is not to be called from inside its own
 * doing, so a report is queued here and handed over when the core has returned (reports_in),
 * each with the call it is about: by then that may no longer be the call, or the ring.
 *
 * Nothing is dropped: the queue grows as it needs to. What comes from outside is a ring (anyone can
 * call the channel account, a burst of calls too), and the library holds at most max_calls calls at
 * a time (10, its default) and turns away every call past those itself (busy). A ring dropped here
 * once 32 waited was left ringing, out of the core's sight, until its inc_timeout, where the core
 * declines every ring it does not hold; and a call's end dropped with them left the core holding a
 * ring or a call that was gone, which declined every ring after it or kept every press waiting for
 * a call that was over. */
typedef enum { EV_RING, EV_MEDIA, EV_OVER } EvType;
typedef struct { EvType type; LinphoneCall *call; } Ev;
#define EV_FIRST 64 /* reports the queue has room for at first */
static Ev *g_ev = NULL;
static int g_evn = 0, g_evcap = 0;

static void report(EvType type, LinphoneCall *call) {
  if (g_evn == g_evcap) {
    const int cap = g_evcap ? 2 * g_evcap : EV_FIRST;
    Ev *more = realloc(g_ev, (size_t)cap * sizeof *more);
    if (!more) {
      slog("[station] no memory left for a report about the call -> exiting (the add-on starts the helper again)\n");
      exit(1);
    }
    g_ev = more;
    g_evcap = cap;
  }
  g_ev[g_evn].type = type;
  g_ev[g_evn].call = linphone_call_ref(call);
  g_evn++;
}

/* The call has ended (its End, its Error and its Released all say so: once is enough). */
static void call_over(LinphoneCall *call) {
  if (call != g_call || g_call_over) return;
  g_call_over = 1;
  report(EV_OVER, call);
}

static void ring_over(LinphoneCall *call, const char *message) {
  if (g_ring_over) return;
  g_ring_over = 1;
  slog("[station] ring: ended (%s)\n", message ? message : "");
  report(EV_OVER, call);
}

/* A SIP INFO the station sends inside a call (or a ring's early dialog), logged whole. CallMe Five
 * 2.6.1 reads a REFER_FROM header there, a Subject-like JSON whose from.alias it then shows as the
 * caller. A 1760/16 (fw 1.6.0-4) sent none on rings and answered rings; nothing acts on them. */
static void on_info(LinphoneCore *lc, LinphoneCall *call, const LinphoneInfoMessage *msg) {
  (void)lc;
  const char *refer = linphone_info_message_get_header(msg, "REFER_FROM");
  const LinphoneContent *ct = linphone_info_message_get_content(msg);
  const char *type = ct ? linphone_content_get_type(ct) : NULL;
  const char *sub = ct ? linphone_content_get_subtype(ct) : NULL;
  const char *body = ct ? linphone_content_get_utf8_text(ct) : NULL;
  const char *which = call == g_ring ? "ring" : call == g_call ? "call" : "other";
  slog("[station] INFO from the station (%s, state %s): REFER_FROM=%.400s content=%s/%s body=%.400s\n", which,
       call ? linphone_call_state_to_string(linphone_call_get_state(call)) : "-", refer ? refer : "-",
       type ? type : "-", sub ? sub : "-", body ? body : "-");
}

static void on_call_state(LinphoneCore *lc, LinphoneCall *call,
                          LinphoneCallState state, const char *message) {
  (void)lc;
  slog("[station] call state: %s\n", linphone_call_state_to_string(state));
  switch (state) {
  case LinphoneCallIncomingReceived:
    /* A doorbell ring forks here too (we are registered on the channel account). The Node doorbell
     * listener handles the ring itself. The core holds ONE ring unanswered (ringing, like the
     * listener and the phone app) when it is set up to, so that an announcement or a door press
     * during it can answer it (the station refuses new calls while it rings) and the camera can
     * show it (early media); any other is declined (486 is a 4xx, so Flexisip keeps forking to
     * the other bindings; it just drops us from this call). */
    report(EV_RING, call);
    break;
  case LinphoneCallStreamsRunning: {
    if (call != g_call) break;
    const LinphoneCallParams *cur = linphone_call_get_current_params(call);
    const LinphoneCallParams *rp = linphone_call_get_remote_params(call);
    slog("[station] media up: audio%s; negotiated audio %s (remote %s), video %s\n",
         (cur && linphone_call_params_video_enabled(cur)) ? "+video" : " only",
         cur ? dir_name(linphone_call_params_get_audio_direction(cur)) : "?",
         rp ? dir_name(linphone_call_params_get_audio_direction(rp)) : "?",
         cur ? dir_name(linphone_call_params_get_video_direction(cur)) : "?");
    log_audio_media(call, "media up");
    report(EV_MEDIA, call);
    break;
  }
  case LinphoneCallPausedByRemote:
  case LinphoneCallUpdatedByRemote:
    /* The station changed the media mid-call (e.g. put us on hold) -- this can stop an announcement. */
    if (call == g_call) log_audio_media(call, linphone_call_state_to_string(state));
    break;
  case LinphoneCallError: {
    if (call == g_ring) { /* the ring ended before anyone needed it (answered elsewhere / gave up) */
      ring_over(call, message);
      break;
    }
    /* DIAGNOSTIC (58A support): the SIP status the station returned. A `486 Busy Here` here means
     * the station rejected our header (the 58A rejects `auto_insertion`; a cloud-listed station
     * rejects `mac`) -- this is how we tell "wrong header" apart from "no media / timeout". */
    const LinphoneErrorInfo *ei = linphone_call_get_error_info(call);
    slog("[station] call error: %d %s (%s)\n",
         ei ? linphone_error_info_get_protocol_code(ei) : 0,
         (ei && linphone_error_info_get_phrase(ei)) ? linphone_error_info_get_phrase(ei) : "",
         message ? message : "");
    call_over(call);
    break;
  }
  case LinphoneCallEnd:
  case LinphoneCallReleased:
    if (call == g_ring) {
      ring_over(call, message);
      break;
    }
    if (state == LinphoneCallEnd && call == g_call) log_audio_rtp(call, "call ended");
    slog("[station] call finished: %s\n", message ? message : "");
    call_over(call);
    break;
  default:
    break;
  }
}

/* Hand the queued reports to the core, in the order they came. What the core does about one may
 * bring more (they are appended and handed over in the same pass). */
static void reports_in(Station *S, long long now) {
  for (int i = 0; i < g_evn; i++) {
    Ev e = g_ev[i];
    switch (e.type) {
    case EV_RING: {
      /* Still ringing? One that ended between its arrival and now is nobody's. */
      LinphoneCallState st = linphone_call_get_state(e.call);
      if (st != LinphoneCallIncomingReceived && st != LinphoneCallIncomingEarlyMedia) break;
      if (station_ring(S)) {
        g_ring = linphone_call_ref(e.call);
        g_ring_over = 0;
      } else {
        linphone_call_decline(e.call, LinphoneReasonBusy);
      }
      break;
    }
    case EV_MEDIA:
      if (e.call == g_call) station_media_up(S, now);
      break;
    case EV_OVER:
      if (e.call == g_ring) {
        linphone_call_unref(g_ring);
        g_ring = NULL;
        g_ring_over = 0;
        station_ring_ended(S);
      } else if (e.call == g_call) {
        station_call_ended(S, now); /* lets go of it (op_end) */
      }
      break;
    }
    linphone_call_unref(e.call);
  }
  g_evn = 0;
}

/* ---- what the core does, in liblinphone (StationOps) ------------------------------------------ */

/* Place the call to the station.
 *   door (also a pre-warm with video off, an announcement): `auto_insertion: true` + audio and video
 *     recvonly (a cloud-listed 2Voice unit is a video door station; some 403 an audio-only offer),
 *     or `mac: <MAC>` + audio only for a phase-B station (it answers 486 to auto_insertion)
 *   camera: `mac: <MAC>` for phase-B, NO header for a cloud-listed station (the app's callCCTV),
 *     audio sendrecv + video recvonly */
static int op_place(void *ctx, int camera) {
  (void)ctx;
  const char *mac = phase_b_mac();
  LinphoneAddress *to = linphone_factory_create_address(linphone_factory_get(), g_out_uri);
  if (!to) { slog("[station] bad OUT uri %s\n", g_out_uri); return 0; }
  LinphoneCallParams *p = linphone_core_create_call_params(g_lc, NULL);
  linphone_call_params_enable_audio(p, TRUE);
  if (camera) {
    /* Audio SENDRECV, as the app offers it (UCFCallManager.inviteAddress never touches the audio
     * direction). Offering recvonly made the station answer sendonly, which liblinphone reports as
     * PausedByRemote right after Connected, and the station then never sent audio RTP (the "video
     * works, PCM is silence" report). Our capture side is silence, so the station gets silent G.711. */
    linphone_call_params_set_audio_direction(p, LinphoneMediaDirectionSendRecv);
    linphone_call_params_enable_video(p, TRUE);
    linphone_call_params_set_video_direction(p, LinphoneMediaDirectionRecvOnly);
  } else if (mac) {
    /* Explicit: the params inherit the core's video activation policy, so "not enabling" video is
     * not enough to keep the m=video line (and its H.264 graph) out of the offer. */
    linphone_call_params_enable_video(p, FALSE);
  } else {
    /* Offer video recvonly (no camera; the m=video line makes some stations accept auto_insertion). */
    linphone_call_params_enable_video(p, TRUE);
    linphone_call_params_set_video_direction(p, LinphoneMediaDirectionRecvOnly);
  }
  if (linphone_core_media_encryption_supported(g_lc, LinphoneMediaEncryptionSRTP))
    linphone_call_params_set_media_encryption(p, LinphoneMediaEncryptionSRTP);
  /* The headers: phase-B stations want `mac` and reject `auto_insertion` with 486 Busy; a cloud-listed
   * station wants `auto_insertion: true` on the door call and NO header on the camera call (the app's
   * callCCTV). */
  const char *header = "none";
  if (mac) { linphone_call_params_add_custom_header(p, "mac", mac); header = "mac"; }
  else if (!camera) { linphone_call_params_add_custom_header(p, "auto_insertion", "true"); header = "auto_insertion"; }
  slog("[station] outgoing header: %s (%s call)\n", header, camera ? "camera" : "door");
  LinphoneCall *call = linphone_core_invite_address_with_params(g_lc, to, p);
  linphone_call_params_unref(p);
  linphone_address_unref(to);
  if (!call) { slog("[station] invite failed to start\n"); return 0; }
  g_call = linphone_call_ref(call);
  g_call_over = 0;
  slog("[station] call placed, offering %s -> waiting for media\n",
       camera ? "audio+video (camera)" : mac ? "audio only" : "audio+video");
  /* A call that failed inside the invite said so before it was the call here. */
  LinphoneCallState st = linphone_call_get_state(call);
  if (st == LinphoneCallError || st == LinphoneCallEnd || st == LinphoneCallReleased) call_over(call);
  return 1;
}

/* Answer the held ring. The station refuses new calls while it rings (486 Busy), and the held ring
 * has our sound device, so liblinphone would not even place a call of ours. Answering takes the
 * call, so the phone app stops ringing. When it cannot be answered it is declined, which frees
 * the sound device for a call of our own. */
static int op_answer(void *ctx) {
  (void)ctx;
  if (!g_ring || g_ring_over) return -1;
  LinphoneCall *c = g_ring;
  LinphoneCallState st = linphone_call_get_state(c);
  if (st != LinphoneCallIncomingReceived && st != LinphoneCallIncomingEarlyMedia) return -1;
  LinphoneCallParams *p = linphone_core_create_call_params(g_lc, c);
  linphone_call_params_enable_audio(p, TRUE);
  if (phase_b_mac()) {
    linphone_call_params_enable_video(p, FALSE);
  } else {
    linphone_call_params_enable_video(p, TRUE); /* receive only; tapped when the camera is on */
    linphone_call_params_set_video_direction(p, LinphoneMediaDirectionRecvOnly);
  }
  /* It is the call BEFORE it is accepted: the media of an incoming call comes up inside the accept,
   * and that report has to find it as the call (#19: a door tone once waited forever for media
   * that was up already). */
  g_ring = NULL;
  g_call = c; /* keeps the ref taken when the ring arrived */
  g_call_over = 0;
  LinphoneStatus rc = linphone_call_accept_with_params(c, p);
  linphone_call_params_unref(p);
  if (rc != 0) {
    g_call = NULL;
    linphone_call_decline(c, LinphoneReasonBusy);
    linphone_call_unref(c);
    return 0;
  }
  return 1;
}

/* The call is over when this returns: an in-dialog BYE if it was not, with the rounds that send
 * it; then it is let go of. */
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

static int op_tone(void *ctx, char digit) {
  (void)ctx;
  return g_call ? (int)linphone_call_send_dtmf(g_call, digit) : -1;
}

/* Negotiated params once the media runs; before that (a call still in set-up) our own offer, so
 * that an audio-only phase-B door call is not mistaken for one that will carry a picture. */
static int op_call_video(void *ctx, int up) {
  (void)ctx;
  if (!g_call) return 0;
  const LinphoneCallParams *cp = up ? linphone_call_get_current_params(g_call) : linphone_call_get_params(g_call);
  return cp && linphone_call_params_video_enabled(cp) &&
         linphone_call_params_get_video_direction(cp) != LinphoneMediaDirectionInactive;
}

/* The station's own offer, as the app's remoteSendVideo (and its isEarlyMediaAllowed check): our
 * current params are empty before an answer (on an Ipercom panel they read "inactive" on a ring
 * offering sendonly video). */
static int op_ring_video(void *ctx) {
  (void)ctx;
  if (!g_ring) return 0;
  const LinphoneCallParams *rp = linphone_call_get_remote_params(g_ring);
  LinphoneMediaDirection vd =
      rp && linphone_call_params_video_enabled(rp) ? linphone_call_params_get_video_direction(rp)
                                                   : LinphoneMediaDirectionInactive;
  if (vd == LinphoneMediaDirectionSendOnly || vd == LinphoneMediaDirectionSendRecv) return 1;
  slog("[station] camera: the ring call offers no video for us (station sends: %s)\n", dir_name(vd));
  return 0;
}

/* Early media: the station streams while the call keeps ringing, so the phones keep ringing too. */
static int op_ring_show(void *ctx) {
  (void)ctx;
  return g_ring && linphone_call_accept_early_media(g_ring) == 0;
}

static void op_publish(void *ctx, const char *url) {
  (void)ctx;
  campub_set_target(url);
  if (*url) g_tap_gen++; /* a call already up sends its video there from the next keyframe */
}

/* Audio packets the station has sent on the call that is up (0 = none yet, or no call). */
static long audio_recv_now(void) {
  if (!g_call || g_call_over || linphone_call_get_state(g_call) != LinphoneCallStreamsRunning) return 0;
  LinphoneCallStats *st = linphone_call_get_audio_stats(g_call);
  if (!st) return 0;
  const rtp_stats_t *r = linphone_call_stats_get_rtp_stats(st);
  long n = r ? (long)r->packet_recv : 0;
  linphone_call_stats_unref(st);
  return n;
}

/* What the media threads say at this moment (h264tap.h, talkout.h). */
static void op_look(void *ctx, StationInputs *out) {
  (void)ctx;
  time_t drained = g_last_drain;
  long long ago = drained ? (long long)(time(NULL) - drained) * 1000 : -1;
  StationInputs in = {
      .audio_recv = audio_recv_now(),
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

static void op_expect_picture(void *ctx) {
  (void)ctx;
  g_keyframe_seen = 0;
}

static void op_forget_viewer(void *ctx) {
  (void)ctx;
  g_last_drain = 0;
}

static void op_keyframe(void *ctx, const char *why) {
  (void)ctx;
  if (!g_call) return;
  linphone_call_send_vfu_request(g_call);
  send_pfu_info(g_call);
  slog("[station] requesting keyframe (VFU + INFO) %s\n", why);
}

static void op_mic_mute(void *ctx, int muted) {
  (void)ctx;
  g_mic_muted = muted;
}

static void op_audio_stats(void *ctx, const char *when) {
  (void)ctx;
  if (g_call) log_audio_rtp(g_call, when);
}

static void op_say(void *ctx, const char *fmt, ...) {
  (void)ctx;
  va_list ap;
  va_start(ap, fmt);
  flockfile(stdout);
  vprintf(fmt, ap);
  fflush(stdout);
  funlockfile(stdout);
  va_end(ap);
}

static const StationOps g_ops = {
    .look = op_look,
    .place = op_place,
    .answer = op_answer,
    .end = op_end,
    .tone = op_tone,
    .call_video = op_call_video,
    .ring_video = op_ring_video,
    .ring_show = op_ring_show,
    .publish = op_publish,
    .expect_picture = op_expect_picture,
    .forget_viewer = op_forget_viewer,
    .keyframe = op_keyframe,
    .mic_mute = op_mic_mute,
    .audio_stats = op_audio_stats,
    .say = op_say,
};

/* ---- the core's settings and inputs ------------------------------------------------------------ */

#define STREAMS_TIMEOUT_MS 20000 /* after the INVITE, wait this long for media */

static StationConfig config_from_env(long long keepalive_ms) {
  const char *digit = getenv("STATION_TALK_DTMF");
  /* Positions the station's '3' cycles through before it is back on the first panel. A 1760/16U with
   * two cameras cycled four (two of them empty; issue #20), so a re-dial wraps there instead of adding
   * a '3' per press forever. */
  int cycle = (int)env_ms("STATION_CAM_CYCLE", 4);
  StationConfig c = {
      .keepalive_ms = keepalive_ms,
      .prewarm_hold_ms = env_ms("STATION_PREWARM_HOLD_MS", 15000),
      .setup_ms = STREAMS_TIMEOUT_MS,
      .talk_start_ms = env_ms("STATION_TALK_START_MS", 25000),
      /* Gap between the '3's and before the closing '4'. The app's '3' is a button press, so a
       * person's pace; the station needs a moment to swap the picture before the next one. */
      .switch_gap_ms = env_ms("STATION_SWITCH_GAP_MS", 1500),
      /* Pause between a call's end and the next. The station declines a call placed ~100 ms after
       * the previous one ended (it hasn't released the line yet; issue #20, 1.0.18), and declines
       * again if we retry too soon, so each retry waits one more pause. */
      .redial_delay_ms = env_ms("STATION_REDIAL_DELAY_MS", 2500),
      /* The app's swap pause (Uin CallStateSwapCamerasTwoVoice): after each '3' it waits 3 s before it
       * is back on the camera, and meanwhile refuses door/gate (out of context) and hides the slider
       * and the next arrow. Here a door/gate tone or a further '3' asked for inside the window waits
       * until it ends, which puts the same sequence on the wire as a person pressing again once the
       * app allows it. */
      .swap_pause_ms = env_ms("STATION_SWAP_DEBOUNCE_MS", 3000),
      /* From one tone to the next. mediastreamer sends a tone for 100 ms and drops one that comes
       * meanwhile ("MSRtpSend: already sending a dtmf", a warning only), while liblinphone
       * answers 0 for it: until 1.6.1 the second of two presses made in one moment was lost and
       * reported sent. liblinphone leaves 200 ms between the tones of a sequence of its own and
       * calls a tone 250 ms long when it describes one; 300 leaves room on both. */
      .tone_gap_ms = env_ms("STATION_TONE_GAP_MS", 300),
      /* The first door/gate tone of a call goes this long after the station's first audio
       * on it (the panel is connected then), and this long after the call's media at the latest
       * (stationcore.h station_media_up, station_tick). Options door_open_2voice_tone_after_audio
       * and door_open_2voice_tone_max_wait (twoVoiceStation.ts). */
      .first_tone_ms = env_ms("STATION_FIRST_TONE_MS", 3000),
      .tone_after_audio_ms = env_ms("STATION_TONE_AFTER_AUDIO_MS", 500),
      /* The '4' that opens the entrance's sound, when the call did not take it (liblinphone
       * refused the tone: nothing went out), is tried again on that call after this. */
      .audio_retry_ms = 1000,
      .idle_ms = env_ms("STATION_IDLE_SECONDS", 10) * 1000,
      .keyframe_ms = 12000,
      .nudge_ms = 1000,
      .switch_nudge_ms = 5000,
      .mic_wait_ms = 30000,
      .mic_linger_ms = 5000,
      /* A press waits this long for its turn at most: a call's set-up (STREAMS_TIMEOUT_MS) and some
       * camera switches fit in it, and the control plane gives up on its answer later (45 s,
       * twoVoiceStation.ts OPEN_TIMEOUT_MS), so it is told before then whether the door opened. */
      .press_wait_ms = 30000,
      .cam_cycle = cycle > 0 ? cycle : 4,
      .redial_tries = 3,
      .hold_rings = getenv("STATION_ANSWER_RING") != NULL,
      /* The cloud lists the place as one that only receives calls: none is placed to it. */
      .receives_only = getenv("STATION_RECEIVES_ONLY") != NULL,
      /* Video is on for this place: the pre-warm then places the camera call, the call the app's
       * camera screen holds, so "next camera" and the door tones act on it with nobody watching. */
      .video = getenv("STATION_VIDEO") != NULL,
      .audio_at_start = getenv("STATION_OPEN_AUDIO_AT_START") != NULL,
      .talk_digit = (digit && *digit) ? digit[0] : 0,
  };
  return c;
}

/* The rest of a 'V' command line from stdin (the control plane writes it in one go). */
static void read_rest_of_line(char *out, size_t outsz) {
  size_t n = 0;
  for (int spins = 0; spins < 200;) {
    char c;
    ssize_t r = read(STDIN_FILENO, &c, 1);
    if (r == 1) {
      if (c == '\n') break;
      if (n + 1 < outsz) out[n++] = c;
      continue;
    }
    if (r == 0) break;
    usleep(1000);
    spins++;
  }
  out[n] = '\0';
}

/* THE loop (50 ms rounds): liblinphone's round, what it reported, the commands that came, and
 * whatever is due. What a command or the tick brings about in liblinphone is reported in the next
 * round: the core takes a report whenever it comes.
 *
 * The reports are handed over right after the round that brought them, and the pause comes at the
 * end: a report can have the core reset what the media threads go on writing (media that has come
 * up: no keyframe counts as seen from here), and a keyframe that came in a pause before that
 * reset would be taken for none, with "CAMERA live" waiting for the station's next one. */
static void serve(Station *S) {
  while (g_running) {
    linphone_core_iterate(g_lc);
    const long long now = now_ms();
    reports_in(S, now);
    for (;;) {
      char c;
      ssize_t n = read(STDIN_FILENO, &c, 1);
      if (n == 0) { g_running = 0; break; } /* stdin closed -> exit */
      if (n < 0) break;                     /* EAGAIN: nothing more right now */
      if (c == 'V') {
        char line[600];
        read_rest_of_line(line, sizeof line);
        station_command(S, c, line, now);
      } else if (c && strchr("WTQMHN12", c)) {
        station_command(S, c, NULL, now);
      }
    }
    if (!g_running) break;
    station_tick(S, now);
    usleep(50 * 1000);
  }
  station_stop(S, now_ms());
}

int main(int argc, char **argv) {
  lp_log_to_stderr(); /* first: the library's lines go to stderr, never among the machine lines */
  if (argc < 4) {
    fprintf(stderr,
            "usage: %s <in-username> <in-password> <out-sip-uri>\n"
            "  Registers ONCE, then reads commands from stdin, one per line, until stdin closes:\n"
            "    '1' / '2'  open the door / gate: a tone on the station call (placed if none is up);\n"
            "               answered with 'RESULT <d> ok' or 'RESULT <d> fail (<why>)' on stdout. Presses\n"
            "               and switches go out in the order received, one tone at a time,\n"
            "               STATION_TONE_GAP_MS (300) apart\n"
            "    'N'        next camera: '3' on the live call, in its turn (or a re-dial when its audio\n"
            "               is open); answered with 'RESULT N ok|fail (<why>)'. After each '3' the app's swap\n"
            "               pause (STATION_SWAP_DEBOUNCE_MS, 3000) holds door/gate tones and further\n"
            "               '3's; a call takes none in its first STATION_SWITCH_GAP_MS (1500)\n"
            "    'W'        pre-warm: open the call now, no tone (held STATION_PREWARM_HOLD_MS); with\n"
            "               STATION_VIDEO=1 it is the camera call, audio closed, so 'N' can switch it\n"
            "    'H'        release: hang up the call now (and stop the camera)\n"
            "    'T'        announcement: hold a call for a clip read from STATION_AUDIO_IN (s16le 8 kHz\n"
            "               mono PCM); STATION_TALK_DTMF = open-audio digit to send first (empty = none),\n"
            "               STATION_TALK_START_MS = how long the clip may take to start\n"
            "    'M'        microphone (two-way audio): open the audio ('4') of the call that is up for\n"
            "               the viewer's voice arriving on STATION_MIC_IN (G.711 A-law, 8 kHz mono); with\n"
            "               only a held ring, answer it. Never places a call of its own\n"
            "    'Q'        microphone off: discard that voice until the next 'M' (the audio stays open)\n"
            "    'V <address>'  camera: relay the call's video and sound to go2rtc at that address\n"
            "               (rtsp://127.0.0.1:<port>/<name>, its own for this camera's stream), as RTP:\n"
            "               H.264 as received and Opus (on the held ring with early media, on the\n"
            "               call up, or on a camera call placed for it); answered with 'CAMERA ok|fail\n"
            "               <why>', then 'CAMERA live' at the first keyframe and 'CAMERA end' when the\n"
            "               picture stops\n"
            "  STATION_KEEPALIVE_MS: keep the call up this long after the last activity (min 500 ms).\n"
            "  STATION_IDLE_SECONDS: the camera stops when it has had no viewer this long (10).\n"
            "  STATION_ANSWER_RING=1: hold a doorbell ring unanswered ('RING held' / 'RING gone');\n"
            "    an announcement or door press during it answers it.\n"
            "  STATION_RECEIVES_ONLY=1: the station takes no call (the cloud lists the place so): none\n"
            "    is placed; a press, the camera and an announcement get the ring it makes, or fail\n"
            "    at once with 'the place only receives calls'.\n"
            "  STATION_OPEN_AUDIO_AT_START=1: open the audio on every camera call (the entrance sound;\n"
            "    next camera then re-dials). STATION_MAC: phase-B station (dial with a `mac` header).\n"
            "  env: STATION_DATA_DIR=<dir> (unique per place), STATION_UUID, SIP_REALM, STATION_DEBUG=1\n"
            "    (per-second audio level + liblinphone warnings), STATION_TRACE=1 (liblinphone's full trace)\n",
            argv[0]);
    return 2;
  }
  const char *in_user = argv[1];
  const char *in_pass = argv[2];
  g_out_uri = argv[3];
  lp_talk_env = "STATION_AUDIO_IN";
  lp_mic_env = "STATION_MIC_IN";

  signal(SIGINT, on_sig);
  signal(SIGTERM, on_sig);


  LinphoneCoreCbs *cbs = linphone_factory_create_core_cbs(linphone_factory_get());
  linphone_core_cbs_set_call_state_changed(cbs, on_call_state);
  linphone_core_cbs_set_registration_state_changed(cbs, on_reg_state);
  linphone_core_cbs_set_info_received(cbs, on_info);
  LpSetup setup = {
      .tag = "[station]",
      .user = in_user,
      .pass = in_pass,
      .data_dir = getenv("STATION_DATA_DIR"),
      .uuid = getenv("STATION_UUID"),
      /* The graphs are always built: the camera call needs them on every station (the phase-B camera
       * used to be recv's, with video). A phase-B door call is audio only (place_call disables video
       * on it) and a video stream such a station adds by re-INVITE is answered inactive. */
      .want_video = 1,
      .accept_video = phase_b_mac() == NULL,
      .auto_initiate = 1,
      .debug = getenv("STATION_DEBUG") != NULL,
      .trace = getenv("STATION_TRACE") != NULL,
  };
  LinphoneCore *lc = lp_create_core(&setup, cbs);
  g_lc = lc;
  linphone_core_cbs_unref(cbs);
  /* A held ring must outlast the station's own ring (~60 s); liblinphone's default would give up on
   * it after 30 s. */
  linphone_core_set_inc_timeout(lc, 120);

  if (!lp_wait_registered(lc, &g_reg_ok, &g_reg_failed, &g_running, 15000)) {
    slog("[station] not registered -> aborting\n");
    linphone_core_stop(lc);
    linphone_core_unref(lc);
    return 1;
  }

  /* Stay registered and serve commands from stdin -- each press pays only the call-setup time. */
  long long keepalive_ms = env_ms("STATION_KEEPALIVE_MS", 0);
  /* The add-on's `0` means "a fresh call per press"; the call is still held 500 ms after the tone, so
   * that the tone is out before the BYE. */
  if (keepalive_ms < 500) keepalive_ms = 500;
  int fl = fcntl(STDIN_FILENO, F_GETFL, 0);
  fcntl(STDIN_FILENO, F_SETFL, fl | O_NONBLOCK);
  slog("[station] registered (keep-alive %lld ms), waiting for commands on stdin\n", keepalive_ms);
  StationConfig cfg = config_from_env(keepalive_ms);
  Station station;
  station_init(&station, &cfg, &g_ops, NULL);
  serve(&station);

  linphone_core_stop(lc);
  linphone_core_unref(lc);
  return 0;
}
