/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * h264rtp.h - what an H.264 RTP packet carries (RFC 6184), and the gate that decides which of the
 * panel's packets go on to the viewer.
 *
 * The camera's video is relayed as the panel sent it: the helper never decodes or repacks it
 * (campub.h). It only needs to know two things about a packet, which this header answers without
 * touching the picture data:
 *   - does a keyframe begin here? A viewer can only start watching on one, so nothing is forwarded
 *     before the first, and after a loss nothing is forwarded until the next;
 *   - was anything lost before it? The helper's "decoder" is this relay, so it does what the official
 *     app's decoder does on a broken picture: it asks the panel for a new keyframe (the includer does
 *     that when `want_keyframe` is set).
 *
 * Assumption, true of every panel seen so far: the parameter sets (SPS, PPS) travel in the stream
 * with every keyframe. The stream is announced to go2rtc without them, so a source that sent them
 * only once per call would leave a viewer who joins later without a picture; it would need them
 * kept and repeated here.
 *
 * Plain C with no dependencies, unit-tested in test/h264rtp_test.c.
 */
#ifndef URMET_H264RTP_H
#define URMET_H264RTP_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

/* What h264_rtp_peek found in a packet. */
enum {
  H264_PKT_PARAMS = 1,    /* carries an SPS or PPS */
  H264_PKT_VCL = 2,       /* carries picture data (a slice, or a fragment of one) */
  H264_PKT_IDR = 4,       /* ...of a keyframe (IDR) */
  H264_PKT_KEY_START = 8, /* a keyframe can start at this packet: an SPS, or the first slice of an
                           * IDR picture */
  H264_PKT_SPS = 16,      /* ...and it is the SPS: an access unit certainly begins here */
};

/* The first slice of a picture has first_mb_in_slice = 0, which is the single bit 1 (ue(v)) right
 * after the NAL header. */
static int h264_nal_flags(const uint8_t *nal, size_t n) {
  if (n == 0) return 0;
  switch (nal[0] & 0x1F) {
  case 7: return H264_PKT_PARAMS | H264_PKT_KEY_START | H264_PKT_SPS;
  case 8: return H264_PKT_PARAMS;
  case 5: return H264_PKT_VCL | H264_PKT_IDR | ((n >= 2 && (nal[1] & 0x80)) ? H264_PKT_KEY_START : 0);
  case 1: case 2: case 3: case 4: return H264_PKT_VCL;
  default: return 0; /* SEI, delimiters, ... */
  }
}

/* `p` is the RTP payload: a single NAL unit (types 1-23), an aggregate of several (STAP-A, 24) or a
 * fragment of one (FU-A, 28). Other packetizations are not ones a packetization-mode 1 stream uses;
 * they are forwarded like anything else but tell us nothing (0). */
static int h264_rtp_peek(const uint8_t *p, size_t n) {
  if (n == 0) return 0;
  const int type = p[0] & 0x1F;
  if (type >= 1 && type <= 23) return h264_nal_flags(p, n);
  if (type == 24) { /* STAP-A: [hdr] then {16-bit size, NAL} ... */
    int flags = 0;
    size_t off = 1;
    while (off + 2 <= n) {
      const size_t len = ((size_t)p[off] << 8) | p[off + 1];
      off += 2;
      if (len == 0 || off + len > n) break;
      flags |= h264_nal_flags(p + off, len);
      off += len;
    }
    return flags;
  }
  if (type == 28 && n >= 2) { /* FU-A: [indicator][S|E|R|type] then the NAL's bytes after its header */
    const int start = p[1] & 0x80;
    const int nal_type = p[1] & 0x1F;
    if (nal_type == 5) {
      int flags = H264_PKT_VCL | H264_PKT_IDR;
      if (start && n >= 3 && (p[2] & 0x80)) flags |= H264_PKT_KEY_START;
      return flags;
    }
    if (nal_type >= 1 && nal_type <= 4) return H264_PKT_VCL;
    if (nal_type == 7) return H264_PKT_PARAMS | (start ? H264_PKT_KEY_START | H264_PKT_SPS : 0);
    if (nal_type == 8) return H264_PKT_PARAMS;
  }
  return 0;
}

/* The gate. Two things are tracked, both lost with a hole in the sequence numbers the jitter buffer
 * hands us and both regained only where a keyframe begins:
 *   - `synced`: the STREAM is decodable from here (a keyframe's beginning was seen and nothing was
 *     lost since). This is what "the picture has started" means, viewer or not;
 *   - `open`: the VIEWER has been given such a beginning. Closed when the includer resets it (a new
 *     viewer, who has seen none of it), it opens at the next keyframe.
 * Where a keyframe begins: at an SPS, always (it starts an access unit and brings the parameters,
 * whatever came before it and whatever timestamp it carries); or at the first slice of an IDR picture
 * that comes without one, unless a hole was seen in that picture's own packets, in which case its
 * parameter sets may be what was lost. */
typedef struct {
  int open, synced;
  int have_seq;
  uint16_t seq;      /* the last packet seen */
  int tainted;       /* a hole was seen among the packets with timestamp `taint_ts` */
  uint32_t taint_ts;
  int want_keyframe; /* held back since a loss: the includer should ask the panel for a keyframe */
  long lost;         /* holes seen */
  long held;         /* packets held back while closed */
} H264Gate;

/* Start over for a new viewer: nothing goes out until the next keyframe begins. Not a loss, so no
 * keyframe is asked for here (the includer has its own reasons and timing for that when it resets). */
static void h264_gate_reset(H264Gate *g) {
  g->open = 0;
  g->want_keyframe = 0;
}

/* What was forwarded did not reach the viewer after all (our own queue overflowed): the stream is
 * intact but this viewer needs a fresh beginning, like after a loss. */
static void h264_gate_lost(H264Gate *g) {
  g->open = 0;
  g->want_keyframe = 1;
}

/* Every packet, in the order the jitter buffer delivers them. `flags` = h264_rtp_peek of it, `ts`
 * and `seq` its RTP timestamp and sequence number. Returns 1 when the packet goes on to the viewer. */
static int h264_gate(H264Gate *g, int flags, uint32_t ts, uint16_t seq) {
  if (g->have_seq && seq != (uint16_t)(g->seq + 1)) {
    g->lost++;
    g->synced = 0;
    g->open = 0;
    g->want_keyframe = 1;
    g->tainted = 1;
    g->taint_ts = ts;
  } else if (g->tainted && ts != g->taint_ts) {
    g->tainted = 0;
  }
  g->have_seq = 1;
  g->seq = seq;
  int begins = 0;
  if (flags & H264_PKT_SPS) {
    g->tainted = 0;
    begins = 1;
  } else if ((flags & H264_PKT_KEY_START) && !g->tainted) {
    begins = 1;
  }
  if (begins) {
    g->synced = 1;
    g->open = 1;
    g->want_keyframe = 0;
  }
  if (!g->open) g->held++;
  return g->open;
}

#endif /* URMET_H264RTP_H */
