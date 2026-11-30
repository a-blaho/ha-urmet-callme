/* SPDX-License-Identifier: GPL-3.0-or-later (links liblinphone, GPLv3) */
/*
 * h264tap.h - the camera's video on its way through the helper, shared by recv.c (Ipercom) and
 * station.c (2Voice). Header-only (one includer per binary), like talkout.h.
 *
 * The includer defines TAP_LOG(fmt, ...) (its own log function) before including, names the viewer's
 * side with campub_set_target() and bumps g_tap_gen whenever a viewer (re)attaches.
 *
 * The tap is registered as liblinphone's H.264 "decoder", so the call negotiates H.264 recvonly and
 * the received RTP is routed here. It does not decode: every packet goes on to go2rtc exactly as the
 * panel sent it, with the panel's timestamp (campub.h has the why). What it does decide is WHICH
 * packets go on (h264rtp.h): a viewer starts at a keyframe, and after a loss nothing goes on until
 * the next one, for which the main loop asks the panel, as the app's decoder would.
 */
#ifndef URMET_H264TAP_H
#define URMET_H264TAP_H

#include <mediastreamer2/msfilter.h>
#include <mediastreamer2/msqueue.h>
#include <ortp/str_utils.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifndef TAP_LOG
#error "define TAP_LOG before including h264tap.h"
#endif
#define CAMPUB_LOG TAP_LOG
#include "campub.h"
#include "h264rtp.h"

/* Bumped by the includer when the viewer's side starts anew on a call that is already running (a
 * viewer came back to a call still up, the camera was asked for on a door call): the tap then holds
 * the video back until the next keyframe, because whoever watches now has not seen this picture's
 * beginning. Written by the main thread, read by the media thread. */
static volatile int g_tap_gen = 0;

/* Which media session feeds the viewer. The publisher is one per process, but a helper can have two
 * sessions with running media at once (recv: a doorbell ring shown with early media, and a camera
 * call to another panel answered meanwhile). Every tap takes the value current when its graph is
 * built and relays only while it is still the current one, so the includer switches the source by
 * giving each session a number of its own and setting this to the one that should be seen. A helper
 * with one session at a time never touches it. */
static volatile int g_tap_source = 0;

/* Wall-clock of the last packet (video or sound) that went out to a viewer. The main loop uses it for
 * its idle timeout: go2rtc closes the stream the moment its last viewer leaves, from then on nothing
 * goes out, and the call is ended once that has lasted the idle time (a viewer who comes straight
 * back rides the call still up). 0 = not started. Set by the media threads, read by the main thread. */
static volatile time_t g_last_drain = 0;

/* Set by the tap when a keyframe arrives that it saw from its beginning, i.e. the panel's picture has
 * started and can be decoded (the tail of a keyframe that began before the call does not count).
 * The main loop uses it to stop nudging for one, to start the idle clock for a call nobody watches,
 * and to give up if none arrives within the window (see g_video_deadline). */
static volatile int g_keyframe_seen = 0;

/* Set by the tap while a viewer is watching and packets were lost on the way from the panel: the
 * picture is held back until a keyframe, so the main loop asks the panel for one. Cleared when it
 * arrives. */
static volatile int g_tap_want_keyframe = 0;
/* The includer's debug switch (lpcommon.h sets it): the per-second video line. */
static int g_tap_debug = 0;

/* Monotonic milliseconds. */
static long long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

typedef struct {
  H264Gate gate;
  int gen;      /* the g_tap_gen the gate belongs to */
  int source;   /* the g_tap_source this tap's session was given */
  long packets; /* received from the panel on this call */
  long relayed;
  long long last_ms; /* when the last one came */
  /* the per-second line (debug) */
  long long win_ms;
  long win_packets, win_pictures, win_keyframes, win_relayed, win_bytes;
  long long win_gap_ms;
} TapState;

static void tap_init(MSFilter *f) {
  TapState *s = ms_new0(TapState, 1);
  s->gen = g_tap_gen;
  s->source = g_tap_source;
  f->data = s;
  TAP_LOG("[tap] video relay ready: the panel's H.264 goes to the viewer as received, from its next keyframe\n");
}

static const char *tap_kind(int flags) {
  if ((flags & H264_PKT_PARAMS) && (flags & H264_PKT_IDR)) return "parameter sets + keyframe";
  if (flags & H264_PKT_PARAMS) return "parameter sets";
  if (flags & H264_PKT_KEY_START) return "keyframe, first packet";
  if (flags & H264_PKT_IDR) return "keyframe, further packet";
  if (flags & H264_PKT_VCL) return "frame";
  return "other";
}

static void tap_process(MSFilter *f) {
  TapState *s = (TapState *)f->data;
  if (s->source != g_tap_source) {
    /* Another session is the one being shown: this one's video is not for the viewer, and its
     * keyframes say nothing about that picture. */
    ms_queue_flush(f->inputs[0]);
    return;
  }
  if (s->gen != g_tap_gen) {
    s->gen = g_tap_gen;
    h264_gate_reset(&s->gate);
    TAP_LOG("[tap] a viewer attached to the running call: video from the next keyframe\n");
  }
  mblk_t *im;
  while ((im = ms_queue_get(f->inputs[0])) != NULL) {
    const size_t n = msgdsize(im);
    msgpullup(im, n); /* linearize: the payload is one block from here on */
    const uint8_t *p = im->b_rptr;
    const uint32_t ts = mblk_get_timestamp_info(im);
    const uint16_t seq = mblk_get_cseq(im);
    const int marker = mblk_get_marker_info(im);
    const int flags = h264_rtp_peek(p, n);
    const long long now = now_ms();
    if (s->packets < 12) /* diagnostic: how this call's video starts */
      TAP_LOG("[tap] RTP #%ld %s, %zu bytes, timestamp %u%s\n", s->packets, tap_kind(flags), n, ts,
              marker ? ", end of picture" : "");
    const long long gap = s->last_ms ? now - s->last_ms : 0;
    if (gap >= 1000)
      TAP_LOG("[tap] the panel sent no video for %lld ms; the sound is a stream of its own and went on\n", gap);
    if (gap > s->win_gap_ms) s->win_gap_ms = gap;
    s->last_ms = now;
    s->packets++;
    s->win_packets++;
    s->win_bytes += (long)n;
    if (marker) s->win_pictures++;
    if (flags & H264_PKT_KEY_START) s->win_keyframes++;

    const long lost = s->gate.lost;
    const int pass = h264_gate(&s->gate, flags, ts, seq);
    if ((flags & H264_PKT_IDR) && s->gate.synced) g_keyframe_seen = 1; /* a decodable picture is on the wire */
    if (pass) {
      const int r = campub_video(p, n, ts, marker, now);
      if (r > 0) {
        g_last_drain = time(NULL);
        s->relayed++;
        s->win_relayed++;
      } else if (r < 0) {
        h264_gate_lost(&s->gate); /* our own queue is full: resume at a keyframe, like after a loss */
      } else {
        h264_gate_reset(&s->gate); /* nobody is watching: whoever comes starts at a keyframe */
      }
    }
    if (s->gate.lost != lost)
      TAP_LOG("[tap] video packets were lost before #%u: holding the picture until the next keyframe\n", seq);
    freemsg(im);
  }
  /* Only a viewer needs the keyframe: with nobody watching, the panel's own next one will do. */
  const int want = s->gate.want_keyframe && campub_connected();
  if (g_tap_want_keyframe != want) g_tap_want_keyframe = want;
  if (g_tap_debug && s->win_packets) {
    const long long now = now_ms();
    if (!s->win_ms) s->win_ms = now;
    if (now - s->win_ms >= 1000) {
      TAP_LOG("[tap] video ~1s: %ld pictures (%ld keyframes) in %ld packets, %ld kB, %ld relayed, longest gap %lld ms\n",
              s->win_pictures, s->win_keyframes, s->win_packets, s->win_bytes / 1024, s->win_relayed, s->win_gap_ms);
      s->win_ms = now;
      s->win_packets = s->win_pictures = s->win_keyframes = s->win_relayed = s->win_bytes = 0;
      s->win_gap_ms = 0;
    }
  }
}

static void tap_uninit(MSFilter *f) {
  TapState *s = (TapState *)f->data;
  g_tap_want_keyframe = 0;
  ms_message("[tap] uninit (%ld of %ld packets relayed)", s->relayed, s->packets);
  ms_free(s);
}

static MSFilterMethod tap_methods[] = {{0, NULL}};
static MSFilterDesc tap_desc = {
    .id = MS_FILTER_PLUGIN_ID,
    .name = "H264TapDecoder",
    .text = "Relays received H264 RTP to the viewer instead of decoding it",
    .category = MS_FILTER_DECODER,
    .enc_fmt = "H264",
    .ninputs = 1,
    .noutputs = 1,
    .init = tap_init,
    .preprocess = NULL,
    .process = tap_process,
    .postprocess = NULL,
    .uninit = tap_uninit,
    .methods = tap_methods,
    .flags = 0,
};

#endif /* URMET_H264TAP_H */
