/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * h264rtp_test.c - unit test of h264rtp.h: what a packet carries, and when the gate lets the panel's
 * video through. Plain C:
 *
 *   cc -O2 -Wall -Wno-unused-function -Ivideo-recv video-recv/test/h264rtp_test.c -o /tmp/h264rtp_test
 *   /tmp/h264rtp_test
 */
#include <stdio.h>

#include "h264rtp.h"

static int g_fail = 0;
#define CHECK(cond, what)                                                                          \
  do {                                                                                             \
    if (cond) printf("  ok    %s\n", what);                                                        \
    else { printf("  FAIL  %s  (%s:%d)\n", what, __FILE__, __LINE__); g_fail++; }                  \
  } while (0)

/* RTP payloads. A slice's first byte after the NAL header has its top bit set when it is the first
 * slice of its picture. */
static const uint8_t SPS[] = {0x67, 0x42, 0x80, 0x1f};
static const uint8_t PPS[] = {0x68, 0xce, 0x3c, 0x80};
static const uint8_t IDR[] = {0x65, 0x88, 0x84, 0x00};
static const uint8_t IDR_SLICE2[] = {0x65, 0x23, 0x10};
static const uint8_t P[] = {0x41, 0x9a, 0x02};
static const uint8_t SEI[] = {0x06, 0x05, 0x04};
/* STAP-A: SPS + PPS, and SPS + PPS + IDR */
static const uint8_t STAP_PARAMS[] = {0x78, 0, 4, 0x67, 0x42, 0x80, 0x1f, 0, 4, 0x68, 0xce, 0x3c, 0x80};
static const uint8_t STAP_KEY[] = {0x78, 0, 2, 0x67, 0x42, 0, 2, 0x68, 0xce, 0, 3, 0x65, 0x88, 0x84};
static const uint8_t STAP_P[] = {0x78, 0, 3, 0x41, 0x9a, 0x02};
static const uint8_t STAP_BAD[] = {0x78, 0, 200, 0x67, 0x42};
/* FU-A: [indicator 0x7c = nri 3, type 28][S E R type][bytes after the NAL header] */
static const uint8_t FU_IDR_START[] = {0x7c, 0x85, 0x88, 0x84};
static const uint8_t FU_IDR_START_2ND[] = {0x7c, 0x85, 0x23, 0x10};
static const uint8_t FU_IDR_MID[] = {0x7c, 0x05, 0xaa, 0xbb};
static const uint8_t FU_IDR_END[] = {0x7c, 0x45, 0xcc};
static const uint8_t FU_P_START[] = {0x5c, 0x81, 0x9a, 0x02};
static const uint8_t FU_P_END[] = {0x5c, 0x41, 0x33};

#define PEEK(x) h264_rtp_peek(x, sizeof x)

int main(void) {
  printf("what a packet carries\n");
  CHECK(PEEK(SPS) == (H264_PKT_PARAMS | H264_PKT_KEY_START | H264_PKT_SPS), "an SPS begins a keyframe");
  CHECK(PEEK(PPS) == H264_PKT_PARAMS, "a PPS is a parameter set, not a start");
  CHECK(PEEK(IDR) == (H264_PKT_VCL | H264_PKT_IDR | H264_PKT_KEY_START), "the first slice of a keyframe");
  CHECK(PEEK(IDR_SLICE2) == (H264_PKT_VCL | H264_PKT_IDR), "a later slice of a keyframe is no start");
  CHECK(PEEK(P) == H264_PKT_VCL, "an ordinary frame");
  CHECK(PEEK(SEI) == 0, "SEI tells nothing");
  CHECK(PEEK(STAP_PARAMS) == (H264_PKT_PARAMS | H264_PKT_KEY_START | H264_PKT_SPS), "aggregated SPS + PPS");
  CHECK(PEEK(STAP_KEY) == (H264_PKT_PARAMS | H264_PKT_KEY_START | H264_PKT_SPS | H264_PKT_VCL | H264_PKT_IDR),
        "aggregated SPS + PPS + keyframe");
  CHECK(PEEK(STAP_P) == H264_PKT_VCL, "an aggregate with a frame only");
  CHECK(PEEK(STAP_BAD) == 0, "a truncated aggregate is not read past its end");
  CHECK(PEEK(FU_IDR_START) == (H264_PKT_VCL | H264_PKT_IDR | H264_PKT_KEY_START), "first fragment of a keyframe");
  CHECK(PEEK(FU_IDR_START_2ND) == (H264_PKT_VCL | H264_PKT_IDR), "first fragment of a keyframe's later slice");
  CHECK(PEEK(FU_IDR_MID) == (H264_PKT_VCL | H264_PKT_IDR) && PEEK(FU_IDR_END) == (H264_PKT_VCL | H264_PKT_IDR),
        "middle and last fragments of a keyframe are no start");
  CHECK(PEEK(FU_P_START) == H264_PKT_VCL && PEEK(FU_P_END) == H264_PKT_VCL, "fragments of an ordinary frame");
  CHECK(h264_rtp_peek(SPS, 0) == 0 && h264_rtp_peek(FU_IDR_START, 1) == 0, "empty and cut-off packets");

  printf("the gate opens where a keyframe begins\n");
  H264Gate g;
  memset(&g, 0, sizeof g);
  uint16_t seq = 1000;
  uint32_t ts = 90000;
  CHECK(!h264_gate(&g, PEEK(P), ts, seq++), "a frame before any keyframe is held back");
  CHECK(!h264_gate(&g, PEEK(FU_P_START), ts += 7200, seq++) && !h264_gate(&g, PEEK(FU_P_END), ts, seq++),
        "so are its fragments");
  CHECK(!g.want_keyframe && !g.synced && g.held == 3, "waiting for the first keyframe is not a loss");
  ts += 7200;
  CHECK(h264_gate(&g, PEEK(SPS), ts, seq++) && g.synced, "the SPS that begins a keyframe opens it");
  CHECK(h264_gate(&g, PEEK(PPS), ts, seq++) && h264_gate(&g, PEEK(FU_IDR_START), ts, seq++) &&
        h264_gate(&g, PEEK(FU_IDR_MID), ts, seq++) && h264_gate(&g, PEEK(FU_IDR_END), ts, seq++),
        "and the rest of the keyframe follows");
  CHECK(h264_gate(&g, PEEK(P), ts += 7200, seq++) && h264_gate(&g, PEEK(SEI), ts += 7200, seq++),
        "then everything passes");

  printf("whatever the panel puts in front of the SPS\n");
  {
    static const uint8_t AUD[] = {0x09, 0xf0};
    H264Gate a;
    memset(&a, 0, sizeof a);
    CHECK(!h264_gate(&a, PEEK(AUD), 500, 1) && h264_gate(&a, PEEK(SPS), 500, 2) && h264_gate(&a, PEEK(PPS), 500, 3) &&
          h264_gate(&a, PEEK(IDR), 500, 4), "an access unit delimiter in a packet of its own");
    memset(&a, 0, sizeof a);
    CHECK(!h264_gate(&a, PEEK(SEI), 500, 1) && h264_gate(&a, PEEK(SPS), 500, 2), "an SEI in front");
    memset(&a, 0, sizeof a);
    CHECK(!h264_gate(&a, PEEK(P), 400, 1) && h264_gate(&a, PEEK(SPS), 400, 2) && h264_gate(&a, PEEK(PPS), 400, 3) &&
          h264_gate(&a, PEEK(IDR), 500, 4) && a.synced,
          "parameter sets stamped like the picture before them: they go out with their keyframe");
  }

  printf("the picture has started only once a keyframe's beginning was seen\n");
  {
    H264Gate a;
    memset(&a, 0, sizeof a);
    CHECK(!h264_gate(&a, PEEK(FU_IDR_MID), 500, 1) && !h264_gate(&a, PEEK(FU_IDR_END), 500, 2) && !a.synced,
          "the tail of a keyframe whose start was before the call is not a picture");
    CHECK(!h264_gate(&a, PEEK(P), 600, 3) && !a.synced && !a.want_keyframe, "nor are the frames built on it");
    CHECK(h264_gate(&a, PEEK(STAP_KEY), 700, 4) && a.synced, "the next whole keyframe is");
  }

  printf("a loss closes it until the next keyframe\n");
  seq += 2; /* two packets never came */
  ts += 7200;
  CHECK(!h264_gate(&g, PEEK(FU_P_END), ts, seq++) && g.want_keyframe && !g.synced && g.lost == 1,
        "the packet after a hole is held back and a keyframe is wanted");
  CHECK(!h264_gate(&g, PEEK(P), ts += 7200, seq++), "frames that build on the broken one are held back");
  ts += 7200;
  seq++; /* this keyframe's SPS is lost */
  CHECK(!h264_gate(&g, PEEK(PPS), ts, seq++) && !h264_gate(&g, PEEK(IDR), ts, seq++) && g.lost == 2,
        "a keyframe with a hole among its own packets does not open it: its SPS may be what is missing");
  CHECK(!h264_gate(&g, PEEK(P), ts += 7200, seq++), "nor do the frames after it");
  ts += 7200;
  CHECK(h264_gate(&g, PEEK(STAP_KEY), ts, seq++) && !g.want_keyframe && g.synced, "a whole keyframe does");
  seq++;
  ts += 7200;
  CHECK(h264_gate(&g, PEEK(SPS), ts, seq++) && g.lost == 3 && !g.want_keyframe && g.synced,
        "a hole right before an SPS costs nothing: it reopens at once");

  printf("a keyframe without parameter sets in front\n");
  memset(&g, 0, sizeof g);
  CHECK(h264_gate(&g, PEEK(IDR), 1, 1), "opens it at its first slice");
  CHECK(h264_gate(&g, PEEK(IDR_SLICE2), 1, 2), "and its further slices follow");

  printf("reset: a new viewer starts at a keyframe\n");
  h264_gate_reset(&g);
  CHECK(!h264_gate(&g, PEEK(P), 2, 3) && !g.want_keyframe && g.synced,
        "held back, the gate itself asks for nothing, and the stream is still fine");
  CHECK(h264_gate(&g, PEEK(SPS), 3, 4), "until the next keyframe");
  h264_gate_lost(&g);
  CHECK(!h264_gate(&g, PEEK(P), 4, 5) && g.want_keyframe && g.synced && g.lost == 0,
        "an overflow reported by the sender holds this viewer back too, without counting as a loss on the line");

  printf("sequence numbers wrap\n");
  memset(&g, 0, sizeof g);
  CHECK(h264_gate(&g, PEEK(SPS), 10, 65535) && h264_gate(&g, PEEK(IDR), 10, 0) && h264_gate(&g, PEEK(P), 11, 1) &&
        g.lost == 0, "65535 -> 0 is no hole");

  if (g_fail) {
    printf("\n%d CHECK(S) FAILED\n", g_fail);
    return 1;
  }
  printf("\nALL CHECKS PASSED\n");
  return 0;
}
