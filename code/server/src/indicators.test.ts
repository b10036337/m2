// Unit tests for the user-defined top/bottom fractal （頂/底分型）
// indicator: a temporary-extreme state machine on raw bars (no inclusion
// merging). Confirmation uses 前L/前H (not the candidate's own L/H):
// at formation the low/high of the bar before the candidate; after an
// extreme-breaking replacement, the previous bar's low/high when the
// replacement did not already trade past it, otherwise the first
// strictly-beyond low/high found scanning backwards (at most to the
// previous same-kind fractal's confirming bar) — finding none abandons
// the candidate. Adjacent same-kind confirmed fractals whose ranges
// overlap (earlier rightmost/confirming bar >= later leftmost bar,
// i.e. the bar before its extreme bar) then merge: the more extreme
// constituent is retained, covered volumes sum, and the star mark
// compares over the merged sequence. Run: bun test
// server/src/indicators.test.ts
import { describe, expect, test } from "bun:test";
import {
  choppinessIndex,
  overlapRate,
  OVERLAP_THRESHOLD,
  ttmSqueeze,
  volumeDryUpRatio,
  VOL_DRYUP_THRESHOLD,
  CHOP_THRESHOLD,
  CHOP_CHOPPY_LEVEL,
  CHOP_TRENDING_LEVEL,
  computeDailyFractalMaskSegments,
  computeDailyMaskColors,
  computeIndicators,
  efficiencyRatio,
  MA_SLOPE_PERIOD,
  seriesSlope,
  ER_TREND_THRESHOLD,
  computeFractals as computeFractalsFull,
  dailyFractalMaskAt,
  type Bar,
} from "./indicators";

// Existing shape tests assert kind/index/price/confirmIndex only; the
// covered-volume fields are asserted in their own describe block below
// via computeFractalsFull.
function computeFractals(barsIn: Bar[], closedCount?: number) {
  return computeFractalsFull(barsIn, closedCount).map(
    ({ kind, index, price, confirmIndex }) => ({ kind, index, price, confirmIndex }),
  );
}

// Bars from [high, low] pairs, optionally [high, low, open, close] when a
// test needs a specific close direction (same-bar double breaks, where
// the close direction must NOT matter). Default open = low, close = high
// (an up bar). Only h/l matter for fractals.
function bars(pairs: [number, number, number?, number?][]): Bar[] {
  return pairs.map(([h, l, o, c], i) => ({
    s: i,
    day: "2026-01-05",
    ts: i * 60000,
    contract: "202601",
    o: o ?? l,
    h,
    l,
    c: c ?? h,
    v: 1,
  }));
}

describe("temporary top: confirmation threshold is 前L, not its own L", () => {
  test("H > prev H and L > prev L forms a temporary top; breaking its own L does not confirm, breaking 前L does", () => {
    const seq = bars([
      [10, 5],
      [12, 7], // temporary top: extreme H 12, 前L = 5
      [11, 6], // L 6 < own L 7 but > 前L 5: no confirmation
      [11, 4], // L 4 < 前L 5, H still unbroken: confirms
    ]);
    expect(computeFractals(seq, 3)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 1, price: 12, confirmIndex: 3 },
    ]);
  });

  test("an H break first replaces the temporary top; the new 前L is the low of the bar before the breaking bar", () => {
    const seq = bars([
      [10, 5],
      [12, 7], // temporary top (H 12, 前L 5)
      [13, 8], // H 13 > 12: new temporary top, 前L = previous bar's L = 7
      //         (not its own L 8)
      [12, 8], // L 8 > 前L 7: no confirmation
      [12, 7], // L 7 only equals 前L 7: no confirmation
      [12, 6], // L 6 < 前L 7: confirms the replacement, not the original
    ]);
    expect(computeFractals(seq, 5)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 2, price: 13, confirmIndex: 5 },
    ]);
  });

  test("the H-breaking bar becomes the candidate even if it does not itself form one vs its predecessor", () => {
    const f = computeFractals(
      bars([
        [10, 5],
        [12, 7], // temporary top (H 12, 前L 5)
        [11, 8], // neither break (H < 12, L > 5): candidate waits
        [13, 7], // H 13 > 12 breaks; vs predecessor L fell, so no formation,
        //         but it still becomes the new temporary top. Its L 7 <
        //         predecessor's L 8, so 前L scans back: 8, 7 (equal, skip),
        //         5 -> 前L = 5 (not predecessor's L 8, not its own L 7)
        [12, 8], // L 8 > 前L 5: no confirmation
        [12, 7], // L 7 > 前L 5: still no confirmation
        [12, 4], // L 4 < 前L 5 confirms it
      ]),
    );
    expect(f).toEqual([{ kind: "top", index: 3, price: 13, confirmIndex: 6 }]);
  });

  test("candidate waits through bars that break neither threshold; a formation-like bar without an H break does not replace it", () => {
    const seq = bars([
      [10, 5],
      [14, 9], // temporary top (H 14, 前L 5)
      [12, 10], // neither break
      [13, 11], // H/L both above predecessor, but H 13 < 14: no replacement
      [13, 8], // L 8 < own L 9 but > 前L 5: still no confirmation
      [13, 4], // L 4 < 前L 5 confirms the original candidate
    ]);
    expect(computeFractals(seq, 5)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 1, price: 14, confirmIndex: 5 },
    ]);
  });

  test("an unconfirmed temporary top at the end is not reported", () => {
    expect(
      computeFractals(
        bars([
          [10, 5],
          [12, 7],
        ]),
      ),
    ).toEqual([]);
  });

  test("monotonic up bars keep replacing the candidate and never confirm", () => {
    expect(
      computeFractals(
        bars([
          [10, 5],
          [11, 6],
          [12, 7],
          [13, 8],
        ]),
      ),
    ).toEqual([]);
  });
});

describe("temporary bottom (mirror): confirmation threshold is 前H, not its own H", () => {
  test("L < prev L and H < prev H forms a temporary bottom; breaking its own H does not confirm, breaking 前H does", () => {
    const seq = bars([
      [12, 7],
      [10, 5], // temporary bottom: extreme L 5, 前H = 12
      [11, 6], // H 11 > own H 10 but < 前H 12: no confirmation
      [13, 6], // H 13 > 前H 12, L still unbroken: confirms
    ]);
    expect(computeFractals(seq, 3)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 1, price: 5, confirmIndex: 3 },
    ]);
  });

  test("an L break first replaces the temporary bottom; the new 前H is the high of the bar before the breaking bar", () => {
    const seq = bars([
      [12, 7],
      [10, 5], // temporary bottom (L 5, 前H 12)
      [9, 4], // L 4 < 5: new temporary bottom, 前H = previous bar's H = 10
      //        (not its own H 9)
      [9, 6], // H 9 < 前H 10: no confirmation
      [10, 6], // H 10 only equals 前H 10: no confirmation
      [11, 6], // H 11 > 前H 10: confirms the replacement
    ]);
    expect(computeFractals(seq, 5)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 2, price: 4, confirmIndex: 5 },
    ]);
  });

  test("the L-breaking bar becomes the candidate even if it does not itself form one vs its predecessor", () => {
    const g = computeFractals(
      bars([
        [12, 7],
        [10, 5], // temporary bottom (L 5, 前H 12)
        [9, 6], // neither break (L > 5, H < 12): candidate waits
        [10, 4], // L 4 < 5 breaks; vs predecessor H rose, so no formation,
        //         but it still becomes the new temporary bottom. Its
        //         H 10 > predecessor's H 9, so 前H scans back: 9, 10
        //         (equal, skip), 12 -> 前H = 12 (not predecessor's H 9,
        //         not its own H 10)
        [9, 6], // H 9 < 前H 12: no confirmation
        [10, 6], // H 10 < 前H 12: still no confirmation
        [13, 6], // H 13 > 前H 12 confirms it
      ]),
    );
    expect(g).toEqual([{ kind: "bottom", index: 3, price: 4, confirmIndex: 6 }]);
  });

  test("candidate waits through bars that break neither threshold; a formation-like bar without an L break does not replace it", () => {
    const seq = bars([
      [19, 14],
      [15, 10], // temporary bottom (L 10, 前H 19)
      [17, 12], // neither break
      [16, 11], // H/L both below predecessor, but L 11 > 10: no replacement
      [16, 12], // H 16 > own H 15 but < 前H 19: still no confirmation
      [20, 12], // H 20 > 前H 19 confirms the original candidate
    ]);
    expect(computeFractals(seq, 5)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 1, price: 10, confirmIndex: 5 },
    ]);
  });

  test("an unconfirmed temporary bottom at the end is not reported; monotonic down bars never confirm", () => {
    expect(
      computeFractals(
        bars([
          [12, 7],
          [10, 5],
        ]),
      ),
    ).toEqual([]);
    expect(
      computeFractals(
        bars([
          [13, 8],
          [12, 7],
          [11, 6],
          [10, 5],
        ]),
      ),
    ).toEqual([]);
  });
});

describe("equality never forms or breaks (strict > and <)", () => {
  test("equal L or equal H does not form a temporary top", () => {
    // L equal to predecessor: no candidate, so the next L drop confirms nothing.
    expect(
      computeFractals(
        bars([
          [10, 5],
          [12, 5],
          [11, 4],
        ]),
      ),
    ).toEqual([]);
    // H equal to predecessor: no candidate either.
    expect(
      computeFractals(
        bars([
          [10, 5],
          [10, 7],
          [9, 6],
        ]),
      ),
    ).toEqual([]);
  });

  test("equal H or equal L does not form a temporary bottom", () => {
    expect(
      computeFractals(
        bars([
          [12, 7],
          [10, 7],
          [11, 8],
        ]),
      ),
    ).toEqual([]);
    expect(
      computeFractals(
        bars([
          [12, 7],
          [12, 5],
          [13, 6],
        ]),
      ),
    ).toEqual([]);
  });

  test("L exactly equal to 前L does not confirm a temporary top; a later strict break confirms the original", () => {
    const seq = bars([
      [10, 5],
      [12, 7], // temporary top (H 12, 前L 5)
      [12, 7], // identical bar: equality is not a break
      [12, 5], // H equal (no replacement), L equal to 前L: no confirmation
      [12, 4], // L 4 < 前L 5 confirms the original
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 1, price: 12, confirmIndex: 4 },
    ]);
  });

  test("an H break with L exactly equal still replaces the temporary top", () => {
    const f = computeFractals(
      bars([
        [10, 5],
        [12, 7], // temporary top (H 12, 前L 5)
        [13, 7], // H breaks, L equal: replacement candidate (H 13, 前L = prev L 7)
        [12, 6], // L 6 < 前L 7 confirms the replacement
      ]),
    );
    expect(f).toEqual([{ kind: "top", index: 2, price: 13, confirmIndex: 3 }]);
  });

  test("H exactly equal to 前H does not confirm a temporary bottom; a later strict break confirms the original", () => {
    const seq = bars([
      [12, 7],
      [10, 5], // temporary bottom (L 5, 前H 12)
      [10, 5], // identical bar: equality is not a break
      [12, 5], // L equal (no replacement), H equal to 前H: no confirmation
      [13, 5], // H 13 > 前H 12 confirms the original
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 1, price: 5, confirmIndex: 4 },
    ]);
  });

  test("an L break with H exactly equal still replaces the temporary bottom", () => {
    const f = computeFractals(
      bars([
        [12, 7],
        [10, 5], // temporary bottom (L 5, 前H 12)
        [10, 4], // L breaks, H equal: replacement candidate (L 4, 前H = prev H 10)
        [11, 6], // H 11 > 前H 10 confirms the replacement
      ]),
    );
    expect(f).toEqual([{ kind: "bottom", index: 2, price: 4, confirmIndex: 3 }]);
  });
});

describe("same-bar double break: the extreme break wins, old candidate is not confirmed", () => {
  // One bar breaks both thresholds (top: H > candidate H and L < 前L;
  // bottom: L < candidate L and H > 前H). The bar made a new extreme
  // beyond the candidate, so it becomes the new temporary top/bottom and
  // the old candidate is discarded — regardless of the close direction.
  // Confirmation requires the 前L/前H break to come strictly before the
  // extreme break, which a single bar cannot establish. The outer bar
  // also traded past the previous bar's L/H, so its own 前L/前H comes
  // from the scan-back rule; each sequence starts with an anchor bar
  // (very low L / very high H) for the scan to find. Without such a
  // bar the replacement is abandoned instead (see scan-back describe).
  test("top candidate, outer up bar: candidate updates and confirms later", () => {
    const seq = bars([
      [14, 2], // anchor: scan-back target L 2
      [10, 5],
      [12, 7], // temporary top (H 12, 前L 5)
      [13, 4], // double break, up (open 4, close 13): new temporary top;
      //         L 4 < prev L 7, so 前L scans back 7, 5, 2 -> 2;
      //         original NOT confirmed
      [12, 1], // L 1 < 前L 2 confirms the replacement
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 3, price: 13, confirmIndex: 4 },
    ]);
  });

  test("top candidate, outer flat bar (close = open): candidate updates", () => {
    const seq = bars([
      [14, 2],
      [10, 5],
      [12, 7],
      [13, 4, 10, 10], // double break, flat: new temporary top, 前L scans to 2
      [12, 1], // L 1 < 前L 2 confirms the replacement
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 3, price: 13, confirmIndex: 4 },
    ]);
  });

  test("top candidate, outer down bar: H was still broken, so candidate updates, original does not confirm", () => {
    const seq = bars([
      [14, 2],
      [10, 5],
      [12, 7], // temporary top (H 12, 前L 5)
      [13, 4, 13, 4], // double break, down: H 13 > 12 broke, so it becomes
      //               the new temporary top with 前L scanned back to 2
      [12, 1], // L 1 < 前L 2 confirms the replacement
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 3, price: 13, confirmIndex: 4 },
    ]);
  });

  test("bottom candidate, outer down bar: candidate updates and confirms later", () => {
    const seq = bars([
      [16, 11], // anchor: scan-back target H 16
      [12, 7], // temporary bottom (L 7, 前H 16)
      [10, 5], // L break: new temporary bottom (L 5, 前H = prev H 12)
      [13, 4, 13, 4], // double break, down: new temporary bottom;
      //               H 13 > prev H 10, so 前H scans back 10, 12, 16
      //               -> 16; original NOT confirmed
      [17, 6], // H 17 > 前H 16 confirms the replacement
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 3, price: 4, confirmIndex: 4 },
    ]);
  });

  test("bottom candidate, outer up bar: L was still broken, so candidate updates, original does not confirm", () => {
    const seq = bars([
      [16, 11],
      [12, 7],
      [10, 5], // temporary bottom (L 5, 前H 12)
      [13, 4], // double break, up (open 4, close 13): L 4 < 5 broke, so it
      //         becomes the new temporary bottom with 前H scanned
      //         back to 16 (the 2026-07-08/07-09 daily shape)
      [17, 6], // H 17 > 前H 16 confirms the replacement
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 3, price: 4, confirmIndex: 4 },
    ]);
  });

  test("bottom candidate, outer flat bar (close = open): candidate updates", () => {
    const seq = bars([
      [16, 11],
      [12, 7],
      [10, 5],
      [13, 4, 8, 8], // double break, flat: new temporary bottom, 前H scans to 16
      [17, 6], // H 17 > 前H 16 confirms the replacement
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 3, price: 4, confirmIndex: 4 },
    ]);
  });
});

describe("independent top/bottom tracking", () => {
  test("a temporary top and temporary bottom coexist and confirm on different bars", () => {
    const f = computeFractals(
      bars([
        [20, 10],
        [28, 18], // temporary top (H 28, 前L 10)
        [24, 20], // neither top threshold broken
        [22, 19], // H/L below predecessor: temporary bottom (L 19, 前H 24);
        //          top still unbroken (L 19 > 前L 10)
        [25, 20], // H 25 > 前H 24 confirms the bottom; top still waits
        [26, 9], // L 9 < 前L 10 confirms the top
      ]),
    );
    expect(f).toEqual([
      { kind: "bottom", index: 3, price: 19, confirmIndex: 4 },
      { kind: "top", index: 1, price: 28, confirmIndex: 5 },
    ]);
  });

  test("alternating confirmations: each side restarts its search after confirming; overlapping tops merge", () => {
    const f = computeFractals(
      bars([
        [10, 5],
        [12, 7], // temporary top (H 12, 前L 5)
        [11, 4], // L 4 < 前L 5 confirms top 1; also forms temporary
        //         bottom (L 4, 前H 12)
        [13, 8], // H 13 > 前H 12 confirms bottom 2; forms temporary
        //         top (H 13, 前L 4)
        [12, 3], // L 3 < 前L 4 confirms top 3
      ]),
    );
    // Top 3's leftmost bar (index 2, the bar before its extreme) is
    // top 1's confirming bar, so the ranges overlap and the tops merge,
    // retaining the higher top 3. The merged top confirms at index 4,
    // after the bottom, so it sorts after it.
    expect(f).toEqual([
      { kind: "bottom", index: 2, price: 4, confirmIndex: 3 },
      { kind: "top", index: 3, price: 13, confirmIndex: 4 },
    ]);
  });
});

describe("confirmation timing / no repaint (except the overlap merge)", () => {
  test("forming (unclosed) confirming bar produces no fractal until it closes", () => {
    const topSeq = bars([
      [10, 5],
      [12, 7], // temporary top (H 12, 前L 5)
      [11, 4], // L 4 < 前L 5 would confirm once closed
    ]);
    expect(computeFractals(topSeq, 2)).toEqual([]);
    expect(computeFractals(topSeq, 3)).toEqual([
      { kind: "top", index: 1, price: 12, confirmIndex: 2 },
    ]);

    const bottomSeq = bars([
      [12, 7],
      [10, 5], // temporary bottom (L 5, 前H 12)
      [13, 6], // H 13 > 前H 12 would confirm once closed
    ]);
    expect(computeFractals(bottomSeq, 2)).toEqual([]);
    expect(computeFractals(bottomSeq, 3)).toEqual([
      { kind: "bottom", index: 1, price: 5, confirmIndex: 2 },
    ]);
  });

  test("a confirmed fractal does not move when later bars make a higher high (non-overlapping ranges)", () => {
    const seq = bars([
      [10, 5],
      [12, 7], // temporary top (H 12, 前L 5)
      [11, 4], // confirms top 1; forms temporary bottom (L 4, 前H 12)
      [11, 6], // neither bottom threshold broken; no new top (H equal)
      [15, 10], // confirms bottom 2; forms a new temporary top
      //          (H 15, 前L 6; leftmost bar index 3 > top 1's
      //          confirming bar index 2, so no overlap merge)
      [14, 3], // L 3 < 前L 6 confirms top 3
    ]);
    const atConfirm = computeFractals(seq, 3);
    expect(atConfirm).toEqual([
      { kind: "top", index: 1, price: 12, confirmIndex: 2 },
    ]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 1, price: 12, confirmIndex: 2 },
      { kind: "bottom", index: 2, price: 4, confirmIndex: 4 },
      { kind: "top", index: 4, price: 15, confirmIndex: 5 },
    ]);
  });
});

describe("regression: real TX daily bars 2026-06-24..2026-07-14, 前H/前L scan-back definition", () => {
  // Stored daily bars (o/h/l/c) around the segment the user flagged
  // (2026-07-06..07-09), hand-computed under the user's rule: 前H/前L
  // is the high/low of the bar before the candidate at formation, and
  // after a replacement follows the scan-back rule (see 07-09 below).
  // Starting from no candidate on 2026-06-24 matches full history: the
  // preceding temporary top (2026-06-23, H 49,240, 前L = 2026-06-22
  // L 46,729) was confirmed on 2026-06-24 (L 45,898 < 46,729), and the
  // temporary bottom formed 2026-06-24 (L 45,898, 前H 49,240) was
  // replaced on 2026-06-25 with 前H = 06-24 H 47,072 — the same state
  // this segment reaches by forming the bottom on 06-25.
  //
  // Hand computation (candidate: extreme / confirmation threshold):
  //   06-25 bottom forms (L 45,063 / 前H 47,072)
  //   06-26 L break: bottom moves (44,264 / 前H = 06-25 H 46,997)
  //   06-29 L break: bottom moves (44,135 / 前H = 06-26 H 46,884)
  //   06-30 H 46,883 < 前H 46,884 by 1: no confirmation yet;
  //         top forms (46,883 / 前L 44,135)
  //   07-01 H 47,695 > 前H 46,884 confirms 06-29 bottom;
  //         top H break: top moves (47,695 / 前L = 06-30 L 45,038)
  //   07-02..07-07 lows 45,780/45,271/46,531/45,599 all > 前L 45,038:
  //         top waits (07-06 is NOT a top);
  //         bottom forms 07-02 (45,780 / 前H 47,695), L break 07-03
  //         moves it (45,271 / 前H = 07-02 H 47,548)
  //   07-06 H 47,547 < 前H 47,548 by 1: 07-03 is NOT a bottom
  //   07-08 L 44,904 < 前L 45,038 confirms 07-01 top;
  //         bottom L break: bottom moves (44,904 / 前H = 07-07 H 47,500)
  //   07-09 L 44,575 breaks again: bottom moves; its H 46,158 >
  //         07-08 H 46,003, so 前H scans back (07-08 46,003 no,
  //         07-07 47,500 first above 46,158) -> 前H 47,500.
  //         07-08 must NOT be marked
  //   07-10 H 46,495 < 前H 47,500: 07-09 bottom NOT confirmed;
  //         top forms (46,495 / 前L 44,575)
  //   07-13 H equal (no move), L 45,251 breaks top's own L 45,701 but
  //         not 前L 44,575: no confirmation
  //   07-14 L 43,852 < 前L 44,575 confirms 07-10 top;
  //         bottom L break moves it (43,852 / H 45,888 <= 07-13
  //         H 46,495, so 前H = 46,495), unconfirmed — the 07-09
  //         candidate is discarded unmarked
  const rows: [string, number, number, number, number][] = [
    // day, open, high, low, close
    ["2026-06-24", 46940, 47072, 45898, 46387],
    ["2026-06-25", 46361, 46997, 45063, 46544],
    ["2026-06-26", 46430, 46884, 44264, 44373],
    ["2026-06-29", 44900, 45637, 44135, 45550],
    ["2026-06-30", 45580, 46883, 45038, 46730],
    ["2026-07-01", 46684, 47695, 46365, 47231],
    ["2026-07-02", 47170, 47548, 45780, 46599],
    ["2026-07-03", 46300, 47223, 45271, 46966],
    ["2026-07-06", 47030, 47547, 46531, 46886],
    ["2026-07-07", 47000, 47500, 45599, 45775],
    ["2026-07-08", 45965, 46003, 44904, 45564],
    ["2026-07-09", 45458, 46158, 44575, 45678],
    ["2026-07-10", 45800, 46495, 45701, 46281],
    ["2026-07-13", 45800, 46495, 45251, 45617],
    ["2026-07-14", 45534, 45888, 43852, 44815],
  ];
  const seq: Bar[] = rows.map(([day, o, h, l, c], i) => ({
    s: i,
    day,
    ts: i * 86400000,
    contract: "202607",
    o,
    h,
    l,
    c,
    v: 1,
  }));

  test("頂 marks 07-01 (H 47,695, confirmed 07-08); 07-09 temporary bottom's 前H scans back to 47,500 so 07-10 does not confirm it; 07-06 is not a top and 07-03 is not a bottom", () => {
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 3, price: 44135, confirmIndex: 5 }, // 06-29, confirmed 07-01
      { kind: "top", index: 5, price: 47695, confirmIndex: 10 }, // 07-01, confirmed 07-08
      { kind: "top", index: 12, price: 46495, confirmIndex: 14 }, // 07-10, confirmed 07-14
    ]);
  });
});

describe("replacement scan-back threshold （往回找前H/前L） and abandonment", () => {
  test("bottom: replacement H above previous H scans back to first strictly higher H as 前H", () => {
    const seq = bars([
      [20, 15],
      [18, 10], // temporary bottom (L 10, 前H 20)
      [19, 9], // L break: new temporary bottom; H 19 > prev H 18, so
      //         前H scans back: 18 no, 20 yes -> 前H 20
      [19, 11], // H 19 > prev H 18 but < 前H 20: no confirmation
      [21, 11], // H 21 > 前H 20 confirms the replacement
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 2, price: 9, confirmIndex: 4 },
    ]);
  });

  test("bottom: scan reaching the previous bottom's confirming bar without a higher H abandons the candidate; search restarts next bar", () => {
    const seq = bars([
      [12, 7],
      [10, 5], // temporary bottom 1 (L 5, 前H 12)
      [13, 6], // H 13 > 前H 12 confirms bottom 1; temporary top (H 13, 前L 5)
      [11, 4], // L 4 < 前L 5 confirms the top; temporary bottom (L 4, 前H 13)
      [14, 3], // L break: new temporary bottom, but H 14 > prev H 11 and
      //         scanning back to bottom 1's confirming bar (index 2)
      //         finds only H 11, 13 — none > 14: candidate abandoned
      [13, 5], // no formation vs predecessor; abandoned candidate
      //         cannot confirm here either
      [12, 2], // fresh temporary bottom (L 2, 前H 13)
      [14, 4], // H 14 > 前H 13 confirms it
    ]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 1, price: 5, confirmIndex: 2 },
      { kind: "top", index: 2, price: 13, confirmIndex: 3 },
      { kind: "bottom", index: 6, price: 2, confirmIndex: 7 },
    ]);
  });

  test("bottom: the previous confirming bar itself is included in the scan", () => {
    const seq = bars([
      [12, 7],
      [10, 5], // temporary bottom 1 (L 5, 前H 12)
      [15, 6], // confirms bottom 1 (confirming bar H 15);
      //         temporary top (H 15, 前L 5)
      [11, 4], // L 4 < 前L 5 confirms that top;
      //         temporary bottom (L 4, 前H 15)
      [14, 3], // L break; H 14 > prev H 11, scan back: 11 no, then the
      //         confirming bar's H 15 > 14 -> 前H 15, candidate kept
      [14, 5], // H 14 < 前H 15: no confirmation
      [16, 5], // H 16 > 前H 15 confirms
    ]);
    expect(computeFractals(seq, 6)).toEqual([
      { kind: "bottom", index: 1, price: 5, confirmIndex: 2 },
      { kind: "top", index: 2, price: 15, confirmIndex: 3 },
    ]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 1, price: 5, confirmIndex: 2 },
      { kind: "top", index: 2, price: 15, confirmIndex: 3 },
      { kind: "bottom", index: 4, price: 3, confirmIndex: 6 },
    ]);
  });

  test("bottom: no previous bottom — scan to data start finding nothing abandons the candidate", () => {
    const seq = bars([
      [12, 7],
      [10, 5], // temporary bottom (L 5, 前H 12)
      [13, 4], // L break; H 13 > prev H 10, scan back 10, 12: none > 13,
      //         candidate abandoned (2024-02-20 daily shape)
      [11, 6], // no formation; nothing confirms
      [10, 3], // fresh temporary bottom (L 3, 前H 11)
      [12, 5], // H 12 > 前H 11 confirms it
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 4, price: 3, confirmIndex: 5 },
    ]);
  });

  test("bottom: a scanned bar with H exactly equal to the new bottom's H does not qualify; H equal to 前H does not confirm", () => {
    const seq = bars([
      [23, 18],
      [21, 13], // temporary bottom (L 13, 前H 23)
      [20, 11], // L break, H 20 <= prev H 21: 前H = 21
      [21, 10], // L break; H 21 > prev H 20, scan back: 20 no,
      //          21 equal (skip), 23 yes -> 前H 23
      [23, 12], // H 23 only equals 前H 23: no confirmation
      [24, 12], // H 24 > 前H 23 confirms
    ]);
    expect(computeFractals(seq, 5)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "bottom", index: 3, price: 10, confirmIndex: 5 },
    ]);
  });

  test("top (mirror): replacement L below previous L scans back to first strictly lower L as 前L", () => {
    const seq = bars([
      [15, 10],
      [20, 12], // temporary top (H 20, 前L 10)
      [21, 11], // H break: new temporary top; L 11 < prev L 12, so
      //          前L scans back: 12 no, 10 yes -> 前L 10
      [19, 11], // L 11 < prev L 12 but > 前L 10: no confirmation
      [19, 9], // L 9 < 前L 10 confirms the replacement
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 2, price: 21, confirmIndex: 4 },
    ]);
  });

  test("top (mirror): scan reaching the previous top's confirming bar without a lower L abandons the candidate; search restarts next bar", () => {
    const seq = bars([
      [23, 18],
      [25, 20], // temporary top 1 (H 25, 前L 18)
      [24, 17], // L 17 < 前L 18 confirms top 1; temporary bottom (L 17, 前H 25)
      [26, 19], // H 26 > 前H 25 confirms the bottom; temporary top (H 26, 前L 17)
      [27, 16], // H break: new temporary top, but L 16 < prev L 19 and
      //          scanning back to top 1's confirming bar (index 2)
      //          finds only L 19, 17 — none < 16: candidate abandoned
      [25, 17], // no formation vs predecessor; nothing confirms
      [28, 18], // fresh temporary top (H 28, 前L 17)
      [26, 16], // L 16 < 前L 17 confirms it
    ]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 1, price: 25, confirmIndex: 2 },
      { kind: "bottom", index: 2, price: 17, confirmIndex: 3 },
      { kind: "top", index: 6, price: 28, confirmIndex: 7 },
    ]);
  });

  test("top (mirror): no previous top — scan to data start finding nothing abandons the candidate", () => {
    const seq = bars([
      [23, 18],
      [25, 20], // temporary top (H 25, 前L 18)
      [26, 17], // H break; L 17 < prev L 20, scan back 20, 18: none < 17,
      //          candidate abandoned
      [24, 19], // no formation; nothing confirms
      [27, 20], // fresh temporary top (H 27, 前L 19)
      [25, 18], // L 18 < 前L 19 confirms it
    ]);
    expect(computeFractals(seq, 4)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 4, price: 27, confirmIndex: 5 },
    ]);
  });

  test("top (mirror): a scanned bar with L exactly equal to the new top's L does not qualify; L equal to 前L does not confirm", () => {
    const seq = bars([
      [12, 7],
      [17, 9], // temporary top (H 17, 前L 7)
      [19, 10], // H break, L 10 >= prev L 9: 前L = 9
      [20, 9], // H break; L 9 < prev L 10, scan back: 10 no,
      //         9 equal (skip), 7 yes -> 前L 7
      [18, 7], // L 7 only equals 前L 7: no confirmation
      [18, 6], // L 6 < 前L 7 confirms
    ]);
    expect(computeFractals(seq, 5)).toEqual([]);
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 3, price: 20, confirmIndex: 5 },
    ]);
  });
});

describe("regression: real TX daily bars 2024-01-29..2024-03-01, scan-back abandonment", () => {
  // Stored daily bars (h/l) for the segment the user flagged. From no
  // candidate on 2024-01-29: bottom 2024-02-01 (L 17,882) confirms
  // 02-02; temporary bottom forms 02-19 (L 18,618, 前H 18,727) and
  // 02-20 breaks its L (18,596) with H 18,754 > 02-19 H 18,692, so
  // 前H scans back to the previous bottom's confirming bar 02-02 —
  // H values 18,692 / 18,727 / 18,696 / 18,102 / 18,105, none above
  // 18,754 — and the candidate is abandoned: 02-20 is NOT a bottom.
  // Mirror on top: 02-27 (H 19,020) replaces the temporary top with
  // L 18,750 < 02-26 L 18,853, so 前L scans back to 02-22 L 18,670;
  // 02-29 L 18,805 does not break it, so 02-27 is not confirmed
  // there either.
  const rows: [string, number, number][] = [
    ["2024-01-29", 18135, 17960],
    ["2024-01-30", 18152, 18058],
    ["2024-01-31", 18066, 17904],
    ["2024-02-01", 18044, 17882],
    ["2024-02-02", 18105, 17951],
    ["2024-02-05", 18102, 17958],
    ["2024-02-15", 18696, 18026],
    ["2024-02-16", 18727, 18633],
    ["2024-02-19", 18692, 18618],
    ["2024-02-20", 18754, 18596],
    ["2024-02-21", 18817, 18659],
    ["2024-02-22", 18890, 18670],
    ["2024-02-23", 19004, 18888],
    ["2024-02-26", 18996, 18853],
    ["2024-02-27", 19020, 18750],
    ["2024-02-29", 18997, 18805],
    ["2024-03-01", 19017, 18891],
  ];
  const seq: Bar[] = rows.map(([day, h, l], i) => ({
    s: i,
    day,
    ts: i * 86400000,
    contract: "202402",
    o: l,
    h,
    l,
    c: h,
    v: 1,
  }));

  test("2024-02-20 bottom candidate is abandoned and 2024-02-27 top is not confirmed on 02-29", () => {
    expect(computeFractals(seq)).toEqual([
      { kind: "top", index: 1, price: 18152, confirmIndex: 2 }, // 01-30, confirmed 01-31
      { kind: "bottom", index: 3, price: 17882, confirmIndex: 4 }, // 02-01, confirmed 02-02
    ]);
  });
});

describe("covered volume （涵蓋量） and volume/extreme mark （量價記號）", () => {
  // Bars from [high, low, volume] triples. Sequences comparing two
  // same-kind fractals space them with a neutral bar (volume 999, never
  // counted) so their ranges do not overlap and merge — merging has its
  // own describe block below.

  function barsV(triples: [number, number, number][]): Bar[] {
    return triples.map(([h, l, v], i) => ({
      s: i,
      day: "2026-01-05",
      ts: i * 60000,
      contract: "202601",
      o: l,
      h,
      l,
      c: h,
      v,
    }));
  }
  const bottoms = (seq: Bar[]) =>
    computeFractalsFull(seq).filter((f) => f.kind === "bottom");
  const tops = (seq: Bar[]) => computeFractalsFull(seq).filter((f) => f.kind === "top");

  test("covered volume sums extreme bar through confirming bar inclusive; replacement resets the start; first of its kind is never marked", () => {
    const seq = barsV([
      [12, 7, 100],
      [10, 5, 10], // temporary bottom (L 5, 前H 12)
      [9, 4, 20], // L break: replacement temporary bottom (L 4, 前H = prev H 10)
      [11, 6, 30], // H 11 > 前H 10 confirms
    ]);
    expect(bottoms(seq)).toEqual([
      {
        kind: "bottom",
        index: 2,
        price: 4,
        confirmIndex: 3,
        rangeLeftIndex: 1, // bar before the extreme bar
        rangeRightIndex: 3, // confirming bar
        mergedCount: 1,
        volume: 50, // 20 + 30, from the replacement bar — not 10+20+30
        barCount: 2,
        prevIndex: null,
        prevPrice: null,
        prevVolume: null,
        marked: false,
      },
    ]);
  });

  test("bottom: larger covered volume AND lower low than previous bottom -> marked", () => {
    const seq = barsV([
      [12, 7, 1],
      [10, 5, 10], // temporary bottom 1 (L 5, 前H 12)
      [13, 6, 10], // confirms bottom 1: volume 20, price 5
      [14, 7, 999], // neutral spacing bar (replaces the temporary top)
      [11, 4, 15], // temporary bottom 2 (L 4 < 5, 前H 14; leftmost
      //             bar index 3 > bottom 1's confirming bar index 2)
      [15, 6, 15], // H 15 > 前H 14 confirms: volume 30 > 20 and 4 < 5
    ]);
    const [b1, b2] = bottoms(seq);
    expect(b1?.marked).toBe(false);
    expect(b2).toMatchObject({
      index: 4,
      price: 4,
      confirmIndex: 5,
      volume: 30,
      barCount: 2,
      prevIndex: 1,
      prevPrice: 5,
      prevVolume: 20,
      marked: true,
    });
  });

  test("bottom: larger volume but not lower (higher or equal low) -> not marked", () => {
    const higher = barsV([
      [12, 7, 1],
      [10, 5, 10],
      [13, 8, 10], // bottom 1: volume 20, price 5
      [14, 9, 999], // neutral spacing bar
      [12, 7, 15], // temporary bottom 2 (L 7, 前H 14)
      [15, 8, 15], // confirms: volume 30 > 20 but 7 > 5
    ]);
    expect(bottoms(higher)[1]).toMatchObject({ price: 7, volume: 30, marked: false });

    const equal = barsV([
      [12, 7, 1],
      [10, 5, 10],
      [13, 6, 10], // bottom 1: volume 20, price 5
      [14, 7, 999], // neutral spacing bar
      [11, 5, 15], // temporary bottom 2 (L 5, equal to previous price)
      [15, 6, 15], // confirms: volume 30 > 20 but low only equal
    ]);
    expect(bottoms(equal)[1]).toMatchObject({ price: 5, volume: 30, marked: false });
  });

  test("bottom: lower low but volume not larger (equal or smaller) -> not marked", () => {
    const equalVol = barsV([
      [12, 7, 1],
      [10, 5, 10],
      [13, 6, 10], // bottom 1: volume 20, price 5
      [14, 7, 999], // neutral spacing bar
      [11, 4, 10], // temporary bottom 2 (L 4 < 5)
      [15, 6, 10], // confirms: volume 20, only equal
    ]);
    expect(bottoms(equalVol)[1]).toMatchObject({ price: 4, volume: 20, marked: false });

    const smallerVol = barsV([
      [12, 7, 1],
      [10, 5, 10],
      [13, 6, 10],
      [14, 7, 999], // neutral spacing bar
      [11, 4, 5],
      [15, 6, 5], // confirms: volume 10 < 20
    ]);
    expect(bottoms(smallerVol)[1]).toMatchObject({ price: 4, volume: 10, marked: false });
  });

  test("top (mirror): larger covered volume AND higher high -> marked; higher but volume only equal -> not marked", () => {
    const markedSeq = barsV([
      [10, 5, 1],
      [12, 7, 10], // temporary top 1 (H 12, 前L 5)
      [11, 4, 10], // L 4 < 前L 5 confirms top 1: volume 20, price 12
      [9, 3, 999], // neutral spacing bar (replaces the temporary bottom)
      [14, 6, 15], // temporary top 2 (H 14 > 12, 前L 3; leftmost bar
      //             index 3 > top 1's confirming bar index 2)
      [13, 2, 15], // L 2 < 前L 3 confirms: volume 30 > 20 and 14 > 12
    ]);
    const [t1, t2] = tops(markedSeq);
    expect(t1?.marked).toBe(false);
    expect(t2).toMatchObject({
      index: 4,
      price: 14,
      volume: 30,
      prevPrice: 12,
      prevVolume: 20,
      marked: true,
    });

    const equalVol = barsV([
      [10, 5, 1],
      [12, 7, 10],
      [11, 4, 10],
      [9, 3, 999], // neutral spacing bar
      [14, 6, 10],
      [13, 2, 10], // volume 20, only equal
    ]);
    expect(tops(equalVol)[1]).toMatchObject({ price: 14, volume: 20, marked: false });
  });

  test("top: larger volume but not higher -> not marked", () => {
    const seq = barsV([
      [10, 5, 1],
      [16, 11, 10], // temporary top 1 (H 16, 前L 5)
      [15, 4, 10], // L 4 < 前L 5 confirms top 1: volume 20, price 16
      [12, 6, 15],
      [13, 7, 15], // temporary top 2 (H 13 < 16, 前L 6)
      [12, 5, 15], // L 5 < 前L 6 confirms: volume 30 > 20 but 13 < 16
    ]);
    expect(tops(seq)[1]).toMatchObject({ price: 13, volume: 30, marked: false });
  });

  test("comparison is same-kind only: a bottom is compared with the previous bottom, not an intervening top", () => {
    const seq = barsV([
      [12, 7, 1],
      [10, 5, 10],
      [13, 6, 10], // bottom 1 (volume 20, price 5); temporary top (H 13, 前L 5)
      [14, 7, 999], // neutral spacing bar; temporary top replaced (H 14, 前L 6)
      [11, 4, 15], // confirms that top (L 4 < 前L 6);
      //             temporary bottom 2 (L 4, 前H 14)
      [15, 6, 15], // confirms bottom 2: volume 30 vs previous BOTTOM 20
    ]);
    const b2 = bottoms(seq)[1];
    expect(b2).toMatchObject({ prevPrice: 5, prevVolume: 20, marked: true });
  });
});

describe("adjacent same-kind overlap merge （相鄰同類分型重疊合併）", () => {
  // A fractal's range: leftmost = bar before the extreme bar, rightmost
  // = confirming bar. Adjacent same-kind fractals overlap when the
  // earlier rightmost >= the later leftmost. The more extreme
  // constituent is retained, covered volumes sum, the merged range is
  // the union, and confirmation is the rightmost bar.
  function barsV(triples: [number, number, number][]): Bar[] {
    return triples.map(([h, l, v], i) => ({
      s: i,
      day: "2026-01-05",
      ts: i * 60000,
      contract: "202601",
      o: l,
      h,
      l,
      c: h,
      v,
    }));
  }
  const bottoms = (seq: Bar[], closedCount?: number) =>
    computeFractalsFull(seq, closedCount).filter((f) => f.kind === "bottom");
  const tops = (seq: Bar[]) => computeFractalsFull(seq).filter((f) => f.kind === "top");

  test("bottom: overlapping pair retains the lower low, sums volume, confirms at the rightmost bar", () => {
    const seq = barsV([
      [12, 7, 1],
      [10, 5, 10], // bottom 1 (L 5, 前H 12)
      [13, 6, 10], // confirms bottom 1 (range 0..2, volume 20)
      [11, 4, 15], // bottom 2 (L 4 < 5, 前H 13; leftmost bar index 2
      //             = bottom 1's confirming bar -> overlap)
      [14, 6, 15], // confirms bottom 2 (range 2..4, volume 30)
    ]);
    expect(bottoms(seq)).toEqual([
      {
        kind: "bottom",
        index: 3, // retained: the lower low
        price: 4,
        confirmIndex: 4, // merged rightmost bar
        rangeLeftIndex: 0, // union of 0..2 and 2..4
        rangeRightIndex: 4,
        mergedCount: 2,
        volume: 50, // 20 + 30
        barCount: 4, // 2 + 2
        prevIndex: null,
        prevPrice: null,
        prevVolume: null,
        marked: false,
      },
    ]);
  });

  test("bottom: overlapping pair retains the FIRST bottom when its low is lower; equal lows keep the earlier", () => {
    const firstLower = barsV([
      [12, 7, 1],
      [10, 4, 10], // bottom 1 (L 4, 前H 12)
      [13, 6, 10], // confirms bottom 1 (volume 20)
      [11, 5, 15], // bottom 2 (L 5 > 4; leftmost = index 2 -> overlap)
      [14, 7, 15], // confirms bottom 2 (volume 30)
    ]);
    expect(bottoms(firstLower)).toMatchObject([
      {
        index: 1, // retained: the first, lower low
        price: 4,
        confirmIndex: 4,
        rangeLeftIndex: 0,
        rangeRightIndex: 4,
        mergedCount: 2,
        volume: 50,
      },
    ]);

    const equalLows = barsV([
      [12, 7, 1],
      [10, 5, 10], // bottom 1 (L 5)
      [13, 6, 10], // confirms bottom 1
      [11, 5, 15], // bottom 2 (L 5, equal; overlapping range)
      [14, 7, 15], // confirms bottom 2
    ]);
    expect(bottoms(equalLows)).toMatchObject([
      { index: 1, price: 5, confirmIndex: 4, mergedCount: 2, volume: 50 },
    ]);
  });

  test("top (mirror): overlapping pair retains the higher high, whether it is the later or the earlier top", () => {
    const laterHigher = barsV([
      [10, 5, 1],
      [12, 7, 10], // top 1 (H 12, 前L 5)
      [11, 4, 10], // confirms top 1 (range 0..2, volume 20)
      [14, 6, 15], // top 2 (H 14 > 12; leftmost index 2 -> overlap)
      [13, 3, 15], // confirms top 2 (range 2..4, volume 30)
    ]);
    expect(tops(laterHigher)).toMatchObject([
      {
        index: 3,
        price: 14,
        confirmIndex: 4,
        rangeLeftIndex: 0,
        rangeRightIndex: 4,
        mergedCount: 2,
        volume: 50,
        barCount: 4,
      },
    ]);

    const firstHigher = barsV([
      [10, 5, 1],
      [14, 7, 10], // top 1 (H 14, 前L 5)
      [11, 4, 10], // confirms top 1 (volume 20)
      [13, 6, 15], // top 2 (H 13 < 14; overlapping range)
      [12, 3, 15], // confirms top 2 (volume 30)
    ]);
    expect(tops(firstHigher)).toMatchObject([
      { index: 1, price: 14, confirmIndex: 4, mergedCount: 2, volume: 50 },
    ]);
  });

  test("non-overlapping adjacent bottoms do not merge (later leftmost after earlier confirming bar)", () => {
    const seq = barsV([
      [12, 7, 1],
      [10, 5, 10], // bottom 1 (L 5)
      [13, 6, 10], // confirms bottom 1 (rightmost index 2)
      [14, 7, 999], // neutral spacing bar
      [11, 4, 15], // bottom 2 (leftmost index 3 > 2: no overlap)
      [15, 6, 15], // confirms bottom 2
    ]);
    const bs = bottoms(seq);
    expect(bs).toHaveLength(2);
    expect(bs.map((f) => f.mergedCount)).toEqual([1, 1]);
    expect(bs[1]).toMatchObject({ index: 4, prevIndex: 1, prevVolume: 20 });
  });

  test("chain merge: three overlapping bottoms merge into one, retaining the lowest, summing all volumes", () => {
    const seq = barsV([
      [12, 7, 1],
      [10, 5, 10], // bottom 1 (L 5, range 0..2, volume 20)
      [13, 6, 10], // confirms bottom 1
      [11, 4, 10], // bottom 2 (L 4, range 2..4, volume 20)
      [14, 6, 10], // confirms bottom 2
      [12, 5, 10], // bottom 3 (L 5, range 4..6, volume 20; leftmost
      //             index 4 = merged rightmost -> chains)
      [15, 7, 10], // confirms bottom 3
    ]);
    expect(bottoms(seq)).toMatchObject([
      {
        index: 3, // the lowest low (bottom 2)
        price: 4,
        confirmIndex: 6,
        rangeLeftIndex: 0,
        rangeRightIndex: 6,
        mergedCount: 3,
        volume: 60,
        barCount: 6,
      },
    ]);
  });

  test("merge happens only at the later confirmation: before it, the earlier marker shows unmerged (no lookahead)", () => {
    const seq = barsV([
      [12, 7, 1],
      [10, 5, 10], // bottom 1 (L 5)
      [13, 6, 10], // confirms bottom 1
      [11, 4, 15], // bottom 2 forms (unconfirmed)
      [14, 6, 15], // confirms bottom 2 -> merge
    ]);
    // Bottom 1 confirmed, bottom 2 not yet formed/confirmed.
    expect(bottoms(seq, 3)).toMatchObject([
      { index: 1, price: 5, confirmIndex: 2, mergedCount: 1, volume: 20 },
    ]);
    // Bottom 2 formed but its confirming bar still forming: still the
    // unmerged bottom 1 (the merge must not happen early).
    expect(bottoms(seq, 4)).toMatchObject([
      { index: 1, price: 5, confirmIndex: 2, mergedCount: 1, volume: 20 },
    ]);
    // Confirming bar closed: merged, weaker bottom 1 removed.
    expect(bottoms(seq, 5)).toMatchObject([
      { index: 3, price: 4, confirmIndex: 4, mergedCount: 2, volume: 50 },
    ]);
  });

  test("star mark compares over the merged sequence: summed volume and retained extreme vs previous merged fractal", () => {
    const seq = barsV([
      [14, 9, 1],
      [12, 6, 20], // bottom 0 (L 6, 前H 14)
      [15, 8, 20], // confirms bottom 0: volume 40, price 6
      [16, 10, 999], // neutral spacing bar
      [13, 7, 10], // bottom 1 (L 7, 前H 16; no overlap with bottom 0)
      [17, 9, 15], // confirms bottom 1: volume 25, price 7
      [14, 5, 10], // bottom 2 (L 5; leftmost index 5 = bottom 1's
      //             confirming bar -> merges with bottom 1)
      [18, 8, 15], // confirms bottom 2: volume 25; merged volume
      //             25 + 25 = 50 > 40 and retained low 5 < 6 -> marked
      //             (neither constituent alone would mark)
      [19, 10, 999], // neutral spacing bar
      [16, 6, 30], // bottom 3 (L 6; no overlap with the merged bottom)
      [20, 8, 30], // confirms bottom 3: volume 60 > merged 50 but
      //             low 6 not below retained 5 -> not marked; its
      //             previous is the merged bottom, not a constituent
    ]);
    const bs = bottoms(seq);
    expect(bs).toHaveLength(3);
    expect(bs[1]).toMatchObject({
      index: 6,
      price: 5,
      confirmIndex: 7,
      mergedCount: 2,
      volume: 50,
      prevIndex: 1,
      prevPrice: 6,
      prevVolume: 40,
      marked: true,
    });
    expect(bs[2]).toMatchObject({
      index: 9,
      price: 6,
      volume: 60,
      prevIndex: 6,
      prevPrice: 5,
      prevVolume: 50,
      marked: false,
    });
  });
});

// ---------------------------------------------------------------------------
// 日K分型遮罩：pink from the trading day after a confirmed daily bottom
// fractal, light green from the trading day after a confirmed daily top
// fractal, over the merged daily-fractal sequence (a merged fractal's
// confirming day is its range's rightmost day); the confirming day
// itself keeps the previous color, replay computes the mask as of the
// last closed trading day (no lookahead), and the state is keyed by
// trading day so every timeframe shows the identical mask.
function dailyBars(
  pairs: [number, number][],
  days?: string[],
): Bar[] {
  return pairs.map(([h, l], i) => {
    const day =
      days?.[i] ??
      new Date(Date.UTC(2026, 0, 5 + i)).toISOString().slice(0, 10);
    return {
      s: i * 1140,
      day,
      ts: i * 86400000,
      contract: "202601",
      o: l,
      h,
      l,
      c: h,
      v: 1,
    };
  });
}

describe("daily fractal mask （日K分型遮罩）", () => {
  // Alternating confirmations, spaced so same-kind ranges never overlap
  // (no merging in this sequence):
  //   idx1 bottom (L13, 前H20) confirmed idx2 (H21) -> pink from idx3
  //   idx3 top    (H22, 前L13) confirmed idx4 (L12) -> green from idx5
  //   idx4 bottom (L12, 前H22) confirmed idx5 (H23) -> pink from idx6
  //   idx6 top    (H24, 前L12) confirmed idx7 (L11) -> green from idx8
  //   idx7 bottom (L11, 前H24) confirmed idx8 (H25) -> pink from idx9
  const alternating = dailyBars([
    [20, 15], // 2026-01-05
    [18, 13], // 2026-01-06 temporary bottom
    [21, 13], // 2026-01-07 confirms bottom (L equal: no temporary top)
    [22, 15], // 2026-01-08 temporary top
    [20, 12], // 2026-01-09 confirms top; temporary bottom
    [23, 12], // 2026-01-10 confirms bottom (L equal: no temporary top)
    [24, 14], // 2026-01-11 temporary top
    [22, 11], // 2026-01-12 confirms top; temporary bottom
    [25, 11], // 2026-01-13 confirms bottom
    [24, 12], // 2026-01-14
  ]);

  test("color flips the trading day AFTER confirmation, never on the confirming day", () => {
    const segments = computeDailyFractalMaskSegments(alternating);
    expect(
      segments.map(({ fromDay, confirmDay, fractalDay, kind, color }) => ({
        fromDay,
        confirmDay,
        fractalDay,
        kind,
        color,
      })),
    ).toEqual([
      {
        fromDay: "2026-01-08",
        confirmDay: "2026-01-07",
        fractalDay: "2026-01-06",
        kind: "bottom",
        color: "pink",
      },
      {
        fromDay: "2026-01-10",
        confirmDay: "2026-01-09",
        fractalDay: "2026-01-08",
        kind: "top",
        color: "green",
      },
      {
        fromDay: "2026-01-11",
        confirmDay: "2026-01-10",
        fractalDay: "2026-01-09",
        kind: "bottom",
        color: "pink",
      },
      {
        fromDay: "2026-01-13",
        confirmDay: "2026-01-12",
        fractalDay: "2026-01-11",
        kind: "top",
        color: "green",
      },
      {
        fromDay: "2026-01-14",
        confirmDay: "2026-01-13",
        fractalDay: "2026-01-12",
        kind: "bottom",
        color: "pink",
      },
    ]);
    // Before the first confirmation takes effect: no mask, including on
    // the confirming day itself; each confirming day keeps the color
    // already in effect.
    expect(dailyFractalMaskAt(segments, "2026-01-05")).toBeNull();
    expect(dailyFractalMaskAt(segments, "2026-01-07")).toBeNull();
    expect(dailyFractalMaskAt(segments, "2026-01-08")?.color).toBe("pink");
    expect(dailyFractalMaskAt(segments, "2026-01-09")?.color).toBe("pink");
    expect(dailyFractalMaskAt(segments, "2026-01-10")?.color).toBe("green");
    expect(dailyFractalMaskAt(segments, "2026-01-11")?.color).toBe("pink");
    expect(dailyFractalMaskAt(segments, "2026-01-13")?.color).toBe("green");
    expect(dailyFractalMaskAt(segments, "2026-01-14")?.color).toBe("pink");
    // State persists past the last segment until an opposite confirmation.
    expect(dailyFractalMaskAt(segments, "2026-02-01")?.color).toBe("pink");
  });

  test("same trading day = same color on every timeframe (lookup is by day only)", () => {
    const segments = computeDailyFractalMaskSegments(alternating);
    // 60m / 5m / 1m bars of 2026-01-08 all carry day "2026-01-08".
    for (const _tf of ["1d", "60m", "5m", "1m"]) {
      expect(dailyFractalMaskAt(segments, "2026-01-08")?.color).toBe("pink");
      expect(dailyFractalMaskAt(segments, "2026-01-10")?.color).toBe("green");
    }
  });

  test("consecutive same-kind confirmations keep the same color", () => {
    // Two non-overlapping bottoms confirm (idx2, idx5) with no top
    // confirmation between: the top candidate (H31, 前L8) is only
    // replaced (H32 at idx5), never confirmed, so the mask stays pink.
    const seq = dailyBars([
      [30, 10], // 2026-01-05
      [28, 8], //  temporary bottom (L8, 前H30)
      [31, 9], //  confirms bottom 1 (H31 > 前H30); temporary top (H31, 前L8)
      [30, 10], // neutral spacing bar; top waits
      [29, 8], //  temporary bottom 2 (L8 < 10, H29 < 30; 前H30);
      //          leftmost idx3 > bottom 1's confirming idx2, no merge;
      //          top waits (L8 = 前L8)
      [32, 9], //  confirms bottom 2 (H32 > 前H30); replaces temporary top
      [31, 10], // 2026-01-11
    ]);
    const segments = computeDailyFractalMaskSegments(seq);
    expect(segments.map((s) => [s.fromDay, s.color])).toEqual([
      ["2026-01-08", "pink"],
      ["2026-01-11", "pink"],
    ]);
    expect(dailyFractalMaskAt(segments, "2026-01-08")?.color).toBe("pink");
    expect(dailyFractalMaskAt(segments, "2026-01-09")?.color).toBe("pink");
    expect(dailyFractalMaskAt(segments, "2026-01-10")?.color).toBe("pink");
    expect(dailyFractalMaskAt(segments, "2026-01-11")?.color).toBe("pink");
  });

  test("merged daily fractals decide the mask: color from the day after the merged rightmost confirming day", () => {
    // Raw bottoms idx1 (confirm idx2) and idx3 (confirm idx4) overlap
    // and merge, retaining idx3; raw tops idx2 (confirm idx3) and idx4
    // (confirm idx5) overlap and merge, retaining idx4. The mask uses
    // the merged sequence: pink only from the day after the merged
    // bottom's confirming day (idx4), green from the day after the
    // merged top's confirming day (idx5) — the first constituents'
    // earlier confirmations produce no segments of their own.
    const seq = dailyBars([
      [20, 15], // 2026-01-05
      [18, 13], // bottom 1 (L13, 前H20)
      [21, 14], // confirms bottom 1; top 1 (H21, 前L13)
      [20, 12], // confirms top 1; bottom 2 (L12, 前H21) — overlaps bottom 1
      [22, 13], // confirms bottom 2; top 2 (H22, 前L12) — overlaps top 1
      [21, 11], // confirms top 2; bottom 3 forms, unconfirmed
      [20, 12], // 2026-01-11
    ]);
    const segments = computeDailyFractalMaskSegments(seq);
    expect(
      segments.map(({ fromDay, confirmDay, fractalDay, kind, color }) => ({
        fromDay,
        confirmDay,
        fractalDay,
        kind,
        color,
      })),
    ).toEqual([
      {
        fromDay: "2026-01-10",
        confirmDay: "2026-01-09", // merged bottom rightmost day
        fractalDay: "2026-01-08", // retained lower bottom
        kind: "bottom",
        color: "pink",
      },
      {
        fromDay: "2026-01-11",
        confirmDay: "2026-01-10", // merged top rightmost day
        fractalDay: "2026-01-09", // retained higher top
        kind: "top",
        color: "green",
      },
    ]);
    expect(dailyFractalMaskAt(segments, "2026-01-08")).toBeNull();
    expect(dailyFractalMaskAt(segments, "2026-01-09")).toBeNull();
    expect(dailyFractalMaskAt(segments, "2026-01-10")?.color).toBe("pink");
    expect(dailyFractalMaskAt(segments, "2026-01-11")?.color).toBe("green");
  });

  test("as-of cutoff (tick replay): a later merge does not change earlier colors before it confirms", () => {
    const seq = dailyBars([
      [20, 15], // 2026-01-05
      [18, 13], // bottom 1 (L13, 前H20)
      [21, 14], // confirms bottom 1; top 1 (H21, 前L13)
      [20, 12], // confirms top 1; bottom 2 (L12, 前H21)
      [22, 13], // confirms bottom 2 (merges with bottom 1); top 2
      [21, 11], // confirms top 2 (merges with top 1)
      [20, 12], // 2026-01-11
    ]);
    // Replay during 2026-01-08: last closed day is 01-07, only bottom 1
    // has confirmed, so pink applies from 01-08 — the future merge
    // with bottom 2 must not suppress it early.
    const during0108 = computeDailyFractalMaskSegments(seq, "2026-01-07");
    expect(during0108.map((s) => [s.fromDay, s.color])).toEqual([
      ["2026-01-08", "pink"],
    ]);
    // Replay during 2026-01-09: bottom 1 and top 1 confirmed, bottom 2
    // not yet, so pink then green, still unmerged.
    const during0109 = computeDailyFractalMaskSegments(seq, "2026-01-08");
    expect(during0109.map((s) => [s.fromDay, s.color])).toEqual([
      ["2026-01-08", "pink"],
      ["2026-01-09", "green"],
    ]);
    // After 01-09 closes, bottom 2 confirms and merges: the merged
    // bottom's segment replaces bottom 1's (pink from 01-10), and the
    // still-unmerged top 1 segment remains.
    const after0109 = computeDailyFractalMaskSegments(seq, "2026-01-09");
    expect(after0109.map((s) => [s.fromDay, s.color, s.fractalDay])).toEqual([
      ["2026-01-09", "green", "2026-01-07"],
      ["2026-01-10", "pink", "2026-01-08"],
    ]);
  });

  test("a fractal confirmed on the last daily bar has no segment yet (next trading day not in data)", () => {
    const seq = alternating.slice(0, 3); // bottom confirms on the last bar
    expect(computeDailyFractalMaskSegments(seq)).toEqual([]);
  });

  test("effective day is the next TRADING day, skipping weekends", () => {
    const seq = dailyBars(
      [
        [20, 15],
        [18, 13], // temporary bottom
        [21, 14], // confirms bottom on Friday
        [20, 12], // Monday: first pink day
      ],
      ["2026-01-07", "2026-01-08", "2026-01-09", "2026-01-12"],
    );
    const segments = computeDailyFractalMaskSegments(seq);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.confirmDay).toBe("2026-01-09");
    expect(segments[0]?.fromDay).toBe("2026-01-12");
    expect(dailyFractalMaskAt(segments, "2026-01-09")).toBeNull();
    expect(dailyFractalMaskAt(segments, "2026-01-12")?.color).toBe("pink");
  });

  test("no confirmed daily fractal -> no mask at all", () => {
    const seq = dailyBars([
      [10, 5],
      [11, 6],
      [12, 7],
      [13, 8],
    ]);
    expect(computeDailyFractalMaskSegments(seq)).toEqual([]);
    expect(dailyFractalMaskAt([], "2026-01-08")).toBeNull();
  });
});

// 日K星號分型遮罩：identical to 日K分型遮罩 except only ★-marked daily
// fractals (marked over the merged sequence: covered volume larger
// than the previous same-kind fractal AND extreme more extreme) switch
// the color. Unmarked confirmations never change the state, there is
// no mask before the first marked fractal takes effect, and replay
// as-of cutoff applies the same way.
describe("daily star fractal mask （日K星號分型遮罩）", () => {
  // Same alternating sequence as the plain mask tests, with volumes
  // chosen so exactly two fractals are marked:
  //   B1 idx1 confirm idx2, vol 2,  first bottom -> unmarked
  //   T1 idx3 confirm idx4, vol 11, first top -> unmarked
  //   B2 idx4 confirm idx5, vol 20 > 2,  low 12 < 13 -> ★ marked
  //   T2 idx6 confirm idx7, vol 20 > 11, high 24 > 22 -> ★ marked
  //   B3 idx7 confirm idx8, vol 11 < 20, low 11 < 12 -> unmarked
  const volumes = [1, 1, 1, 1, 10, 10, 10, 10, 1, 1];
  const seq = dailyBars([
    [20, 15], // 2026-01-05
    [18, 13],
    [21, 13],
    [22, 15],
    [20, 12],
    [23, 12],
    [24, 14],
    [22, 11],
    [25, 11],
    [24, 12], // 2026-01-14
  ]).map((bar, i) => ({ ...bar, v: volumes[i] ?? 1 }));

  test("only marked fractals switch color; unmarked ones never do", () => {
    const segments = computeDailyFractalMaskSegments(seq, undefined, {
      markedOnly: true,
    });
    expect(
      segments.map(({ fromDay, confirmDay, fractalDay, kind, color, marked }) => ({
        fromDay,
        confirmDay,
        fractalDay,
        kind,
        color,
        marked,
      })),
    ).toEqual([
      {
        fromDay: "2026-01-11",
        confirmDay: "2026-01-10",
        fractalDay: "2026-01-09",
        kind: "bottom",
        color: "pink",
        marked: true,
      },
      {
        fromDay: "2026-01-13",
        confirmDay: "2026-01-12",
        fractalDay: "2026-01-11",
        kind: "top",
        color: "green",
        marked: true,
      },
    ]);
    // The plain mask over the same bars has five segments; the star
    // mask ignores the unmarked B1/T1 entirely (no mask before the
    // first marked fractal takes effect, including its confirming day).
    expect(computeDailyFractalMaskSegments(seq)).toHaveLength(5);
    expect(dailyFractalMaskAt(segments, "2026-01-08")).toBeNull();
    expect(dailyFractalMaskAt(segments, "2026-01-10")).toBeNull();
    // Marked bottom: pink from the day after its confirming day.
    expect(dailyFractalMaskAt(segments, "2026-01-11")?.color).toBe("pink");
    // Marked top's confirming day keeps pink; green the next day.
    expect(dailyFractalMaskAt(segments, "2026-01-12")?.color).toBe("pink");
    expect(dailyFractalMaskAt(segments, "2026-01-13")?.color).toBe("green");
    // Unmarked B3 confirms 2026-01-13 but must NOT flip back to pink.
    expect(dailyFractalMaskAt(segments, "2026-01-14")?.color).toBe("green");
    expect(dailyFractalMaskAt(segments, "2026-02-01")?.color).toBe("green");
  });

  test("no marked fractal -> no mask at all", () => {
    // Uniform volume: no fractal's covered volume beats its predecessor.
    const flat = seq.map((bar) => ({ ...bar, v: 1 }));
    expect(
      computeDailyFractalMaskSegments(flat, undefined, { markedOnly: true }),
    ).toEqual([]);
  });

  test("as-of cutoff (tick replay): marked fractals count only once confirmed", () => {
    const star = (cutoff: string) =>
      computeDailyFractalMaskSegments(seq, cutoff, { markedOnly: true }).map(
        (s) => [s.fromDay, s.color],
      );
    // Through 01-09 only unmarked B1/T1 have confirmed: no mask, and
    // the future marked B2 must not leak in early.
    expect(star("2026-01-09")).toEqual([]);
    // B2 confirms on 01-10: pink takes effect 01-11, not on 01-10.
    expect(star("2026-01-10")).toEqual([["2026-01-11", "pink"]]);
    // During 01-12 (last closed day 01-11) T2 is unconfirmed: still pink.
    expect(star("2026-01-11")).toEqual([["2026-01-11", "pink"]]);
    // T2 confirms on 01-12: green from 01-13.
    expect(star("2026-01-12")).toEqual([
      ["2026-01-11", "pink"],
      ["2026-01-13", "green"],
    ]);
  });
});

// MAX(MA5,MA10) / MIN(MA5,MA10): two-MA envelope, bar by bar. Null until
// MA10 warms up (index 9), then exactly max/min of the two MAs; the last
// (forming) bar moves with its live close, like the three-MA envelope.
describe("MAX/MIN(MA5,MA10) envelope", () => {
  const closes = [10, 12, 11, 13, 15, 14, 16, 18, 17, 19, 21, 20, 18, 16, 14, 12];
  const seq = bars(closes.map((c): [number, number] => [c, c]));

  test("null before MA10 warm-up, then per-bar max/min(MA5,MA10)", () => {
    const ind = computeIndicators(seq);
    for (let i = 0; i < seq.length; i++) {
      const a = ind.ma5[i];
      const b = ind.ma10[i];
      if (i < 9) {
        expect(ind.maMax510[i]).toBeNull();
        expect(ind.maMin510[i]).toBeNull();
      } else {
        expect(a).not.toBeNull();
        expect(b).not.toBeNull();
        expect(ind.maMax510[i]).toBe(Math.max(a as number, b as number));
        expect(ind.maMin510[i]).toBe(Math.min(a as number, b as number));
      }
    }
    // Starts 10 bars before the three-MA envelope (which needs MA20).
    expect(ind.maMax[9]).toBeNull();
    expect(ind.maMax510[9]).not.toBeNull();
  });

  test("forming bar updates live with its close", () => {
    const before = computeIndicators(seq);
    const moved = seq.map((bar, i) =>
      i === seq.length - 1 ? { ...bar, o: 30, h: 30, l: 30, c: 30 } : bar,
    );
    const after = computeIndicators(moved);
    const last = seq.length - 1;
    expect(after.maMax510[last]).not.toBe(before.maMax510[last]);
    expect(after.maMax510[last]).toBe(
      Math.max(after.ma5[last] as number, after.ma10[last] as number),
    );
    expect(after.maMin510[last]).toBe(
      Math.min(after.ma5[last] as number, after.ma10[last] as number),
    );
  });

  test("warm-up restarts after a >16-day segment break", () => {
    const gapped = seq.map((bar, i) =>
      i >= 12 ? { ...bar, day: "2026-03-02" } : bar,
    );
    const ind = computeIndicators(gapped);
    // New segment starts at index 12: MA10 (and the envelope) need 10
    // bars of the new segment, so the remaining 4 bars stay null.
    for (let i = 12; i < seq.length; i++) {
      expect(ind.maMax510[i]).toBeNull();
      expect(ind.maMin510[i]).toBeNull();
    }
    expect(ind.maMax510[11]).not.toBeNull();
  });
});

// computeDailyMaskColors (single causal pass over raw confirmation
// events) must reproduce the as-of segment lookup the tick precompute
// used before, day by day — including overlap merges that only happen
// later (an earlier same-kind fractal's color shows until the later
// constituent confirms) and >16-day segment breaks.
describe("computeDailyMaskColors equals per-day as-of mask lookup", () => {
  const dayStr = (base: number, i: number) =>
    new Date(base + i * 86400000).toISOString().slice(0, 10);
  // Deterministic pseudo-random walk with wide/narrow bars so tops,
  // bottoms, replacements, abandonments and merges all occur.
  const makeSeries = (n: number, gapAfter = -1): Bar[] => {
    let seed = 123456789;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    let price = 10000;
    const base = Date.UTC(2020, 0, 1);
    return Array.from({ length: n }, (_, i) => {
      const drift = Math.sin(i / 17) * 60 + (rand() - 0.5) * 220;
      const open = price;
      price = Math.max(1000, price + drift);
      const h = Math.max(open, price) + rand() * 90;
      const l = Math.min(open, price) - rand() * 90;
      return {
        s: i,
        day: dayStr(base, i + (gapAfter >= 0 && i > gapAfter ? 40 : 0)),
        ts: i * 86400000,
        contract: "202001",
        o: open,
        h,
        l,
        c: price,
        v: 1000 + Math.floor(rand() * 5000),
      };
    });
  };
  const asOfColors = (seq: Bar[]) =>
    seq.map((bar, i) => {
      const prevDay = i > 0 ? (seq[i - 1]?.day ?? "") : "";
      const segments = computeDailyFractalMaskSegments(seq, prevDay);
      return dailyFractalMaskAt(segments, bar.day)?.color ?? null;
    });

  test("600-bar random walk: identical colors every day, both colors occur", () => {
    const seq = makeSeries(600);
    const colors = computeDailyMaskColors(seq);
    expect(colors).toEqual(asOfColors(seq));
    expect(colors).toContain("pink");
    expect(colors).toContain("green");
    expect(colors[0]).toBeNull();
  });

  test(">16-day segment break resets fractal tracking identically", () => {
    const seq = makeSeries(300, 150);
    expect(computeDailyMaskColors(seq)).toEqual(asOfColors(seq));
  });

  test("empty and single-bar inputs", () => {
    expect(computeDailyMaskColors([])).toEqual([]);
    expect(computeDailyMaskColors(makeSeries(1))).toEqual([null]);
  });
});

// MAXMA/MINMA-1 and session VWAP.
describe("MAXMA/MINMA-1 and VWAP", () => {
  const mkBar = (i: number, day: string, h: number, l: number, c: number, v: number): Bar => ({
    s: i, day, ts: i * 60000, contract: "202601", o: c, h, l, c, v,
  });

  test("ratio-1 null until MA20 warm-up, then MAX/MIN-1 and >= 0", () => {
    const closes = Array.from({ length: 40 }, (_, i) => 100 + i * 2 + (i % 3));
    const seq = closes.map((c, i) => mkBar(i, "2026-01-05", c, c, c, 10));
    const ind = computeIndicators(seq);
    for (let i = 0; i < 19; i++) expect(ind.maRatioMinus1[i]).toBeNull();
    for (let i = 19; i < 40; i++) {
      const hi = ind.maMax[i] as number;
      const lo = ind.maMin[i] as number;
      expect(ind.maRatioMinus1[i]).toBeCloseTo(hi / lo - 1, 10);
      expect(ind.maRatioMinus1[i] as number).toBeGreaterThan(0);
    }
    // Flat closes: all MAs equal, ratio-1 exactly 0 （盤整）.
    const flat = computeIndicators(
      Array.from({ length: 25 }, (_, i) => mkBar(i, "2026-01-05", 100, 100, 100, 10)),
    );
    expect(flat.maRatioMinus1[24]).toBe(0);
  });

  test("VWAP accumulates typical price x volume within a trading day and resets next day", () => {
    const seq = [
      mkBar(0, "2026-01-05", 110, 100, 105, 10), // typical 105
      mkBar(1, "2026-01-05", 120, 110, 115, 30), // typical 115
      mkBar(2, "2026-01-06", 90, 80, 85, 5), // new day: typical 85 only
      mkBar(3, "2026-01-06", 95, 85, 90, 5), // typical 90
    ];
    const ind = computeIndicators(seq);
    expect(ind.vwap[0]).toBeCloseTo(105, 10);
    expect(ind.vwap[1]).toBeCloseTo((105 * 10 + 115 * 30) / 40, 10);
    expect(ind.vwap[2]).toBeCloseTo(85, 10);
    expect(ind.vwap[3]).toBeCloseTo((85 * 5 + 90 * 5) / 10, 10);
  });

  test("forming bar updates VWAP and ratio live (tick replay tail)", () => {
    const seq = Array.from({ length: 25 }, (_, i) =>
      mkBar(i, "2026-01-05", 100 + i, 100 + i, 100 + i, 10),
    );
    const before = computeIndicators(seq);
    const moved = seq.map((b, i) =>
      i === 24 ? { ...b, h: 200, l: 124, c: 200, v: 1000 } : b,
    );
    const after = computeIndicators(moved);
    expect(after.vwap[24]).not.toBe(before.vwap[24]);
    expect(after.maRatioMinus1[24]).not.toBe(before.maRatioMinus1[24]);
    // Earlier bars unchanged: no lookahead into the forming bar.
    expect(after.vwap[23]).toBe(before.vwap[23]);
    expect(after.maRatioMinus1[23]).toBe(before.maRatioMinus1[23]);
  });
});

// MAXMA/MINMA slope(5) （斜率）: ((value - value 5 bars ago) / value 5
// bars ago) / 5 per bar for both envelope lines; both > 0 = 上彎.
describe("MAXMA/MINMA slope(5)", () => {
  const mkBar = (i: number, day: string, c: number): Bar => ({
    s: i, day, ts: i * 60000, contract: "202601", o: c, h: c, l: c, c, v: 10,
  });

  test("seriesSlope formula, null endpoints and non-positive base", () => {
    expect(MA_SLOPE_PERIOD).toBe(5);
    const slope = seriesSlope([100, 100, 100, 100, 100, 110, null, 90]);
    for (let i = 0; i < 5; i++) expect(slope[i]).toBeNull();
    expect(slope[5]).toBeCloseTo(0.02, 12); // +10% over 5 bars = +2%/根
    expect(slope[6]).toBeNull();
    expect(slope[7]).toBeCloseTo(-0.02, 12);
    expect(seriesSlope([0, 0, 0, 0, 0, 10])[5]).toBeNull();
  });

  test("null until MA20 warm-up + 5 bars (index 24), then envelope formula", () => {
    const closes = Array.from({ length: 40 }, (_, i) => 100 + i * 2 + (i % 3));
    const seq = closes.map((c, i) => mkBar(i, "2026-01-05", c));
    const ind = computeIndicators(seq);
    for (let i = 0; i < 24; i++) {
      expect(ind.maMaxSlope[i]).toBeNull();
      expect(ind.maMinSlope[i]).toBeNull();
    }
    for (let i = 24; i < 40; i++) {
      const hi = ind.maMax[i] as number;
      const hiPrev = ind.maMax[i - 5] as number;
      const lo = ind.maMin[i] as number;
      const loPrev = ind.maMin[i - 5] as number;
      expect(ind.maMaxSlope[i]).toBeCloseTo((hi - hiPrev) / hiPrev / 5, 12);
      expect(ind.maMinSlope[i]).toBeCloseTo((lo - loPrev) / loPrev / 5, 12);
      // Steady rise: both envelope lines rising （上彎）.
      expect(ind.maMaxSlope[i] as number).toBeGreaterThan(0);
      expect(ind.maMinSlope[i] as number).toBeGreaterThan(0);
    }
    // Flat closes: both slopes exactly 0 (not 上彎）.
    const flat = computeIndicators(
      Array.from({ length: 30 }, (_, i) => mkBar(i, "2026-01-05", 100)),
    );
    expect(flat.maMaxSlope[29]).toBe(0);
    expect(flat.maMinSlope[29]).toBe(0);
    // Steady fall: both slopes negative （下彎）.
    const down = computeIndicators(
      Array.from({ length: 40 }, (_, i) => mkBar(i, "2026-01-05", 200 - i * 2)),
    );
    expect(down.maMaxSlope[39] as number).toBeLessThan(0);
    expect(down.maMinSlope[39] as number).toBeLessThan(0);
  });

  test("forming bar updates slope live; earlier bars unchanged", () => {
    const seq = Array.from({ length: 30 }, (_, i) =>
      mkBar(i, "2026-01-05", 100 + i),
    );
    const before = computeIndicators(seq);
    const moved = seq.map((b, i) =>
      i === 29 ? { ...b, h: 200, l: 129, c: 200 } : b,
    );
    const after = computeIndicators(moved);
    expect(after.maMaxSlope[29]).not.toBe(before.maMaxSlope[29]);
    expect(after.maMinSlope[29]).not.toBe(before.maMinSlope[29]);
    expect(after.maMaxSlope[28]).toBe(before.maMaxSlope[28]);
    expect(after.maMinSlope[28]).toBe(before.maMinSlope[28]);
  });

  test(">16-day segment break resets slope warm-up", () => {
    const seg1 = Array.from({ length: 30 }, (_, i) =>
      mkBar(i, "2026-01-05", 100 + i),
    );
    const seg2 = Array.from({ length: 30 }, (_, i) =>
      mkBar(30 + i, "2026-02-10", 200 + i),
    );
    const ind = computeIndicators([...seg1, ...seg2]);
    expect(ind.maMaxSlope[29]).not.toBeNull();
    // Second segment: null until its own index 24 (global 54).
    for (let i = 30; i < 54; i++) {
      expect(ind.maMaxSlope[i]).toBeNull();
      expect(ind.maMinSlope[i]).toBeNull();
    }
    expect(ind.maMaxSlope[54]).not.toBeNull();
    expect(ind.maMinSlope[54]).not.toBeNull();
  });
});

// Kaufman efficiency ratio ER20 + the 0.2 threshold (gray chop mask at/below).
describe("ER20 efficiency ratio", () => {
  const mkBar = (i: number, day: string, c: number): Bar => ({
    s: i, day, ts: i * 60000, contract: "202601", o: c, h: c, l: c, c, v: 10,
  });

  test("formula: |close - close 20 bars ago| / sum of 20 one-bar moves; null until 21 closes", () => {
    // Deterministic wiggle so net displacement and path length differ.
    const closes = Array.from({ length: 45 }, (_, i) => 100 + i + (i % 4 === 3 ? -6 : 0));
    const er = efficiencyRatio(closes, 20);
    for (let i = 0; i < 20; i++) expect(er[i]).toBeNull();
    for (let i = 20; i < closes.length; i++) {
      let path = 0;
      for (let j = i - 19; j <= i; j++) {
        path += Math.abs((closes[j] ?? 0) - (closes[j - 1] ?? 0));
      }
      const expected = Math.abs((closes[i] ?? 0) - (closes[i - 20] ?? 0)) / path;
      expect(er[i]).toBeCloseTo(expected, 12);
      expect(er[i] as number).toBeGreaterThanOrEqual(0);
      expect(er[i] as number).toBeLessThanOrEqual(1);
    }
  });

  test("straight-line trend reads 1 (> 0.2, unshaded), pure chop and flat read 0 (gray mask)", () => {
    const trend = efficiencyRatio(Array.from({ length: 30 }, (_, i) => 100 + i * 3), 20);
    expect(trend[20]).toBe(1);
    expect(trend[29]).toBe(1);
    expect((trend[29] as number) > ER_TREND_THRESHOLD).toBe(true);
    // Alternating closes: net displacement over 20 bars is 0.
    const chop = efficiencyRatio(
      Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 100 : 110)),
      20,
    );
    expect(chop[20]).toBe(0);
    expect((chop[20] as number) > ER_TREND_THRESHOLD).toBe(false);
    // Flat window: zero path length reads 0, never NaN.
    const flat = efficiencyRatio(new Array(30).fill(100), 20);
    expect(flat[29]).toBe(0);
  });

  test("threshold is strict: ER exactly 0.2 is chop (gray mask)", () => {
    expect(ER_TREND_THRESHOLD).toBe(0.2);
    // Net +20 over a path of 100: 10 up-moves of +6 and 10 down-moves
    // of -4 interleaved give net 20, path 100 => ER exactly 0.2.
    const closes = [0];
    for (let k = 0; k < 10; k++) {
      closes.push((closes[closes.length - 1] ?? 0) + 6);
      closes.push((closes[closes.length - 1] ?? 0) - 4);
    }
    const er = efficiencyRatio(closes, 20);
    expect(er[20]).toBeCloseTo(0.2, 12);
    expect((er[20] as number) > ER_TREND_THRESHOLD).toBe(false);
    expect((er[20] as number) <= ER_TREND_THRESHOLD).toBe(true);
  });

  test("forming bar updates ER live from confirmed bars + forming close only", () => {
    const seq = Array.from({ length: 25 }, (_, i) => mkBar(i, "2026-01-05", 100 + (i % 2)));
    const before = computeIndicators(seq);
    expect(before.er20[24]).toBe(0);
    // Tick moves the forming bar's close far away: ER tail jumps, the
    // previous (confirmed) bar's ER is untouched — no future data.
    const moved = seq.map((b, i) => (i === 24 ? { ...b, h: 200, c: 200 } : b));
    const after = computeIndicators(moved);
    expect(after.er20[24] as number).toBeGreaterThan(ER_TREND_THRESHOLD);
    expect(after.er20[23]).toBe(before.er20[23]);
  });

  test(">16-day segment gap resets ER warm-up like the other indicators", () => {
    const first = Array.from({ length: 25 }, (_, i) => mkBar(i, "2026-01-05", 100 + i));
    const second = Array.from({ length: 25 }, (_, i) =>
      mkBar(25 + i, "2026-03-02", 200 + i),
    );
    const ind = computeIndicators([...first, ...second]);
    expect(ind.er20[24]).toBe(1);
    // New segment: 20 warm-up nulls, first value at its 21st bar.
    for (let i = 25; i < 45; i++) expect(ind.er20[i]).toBeNull();
    expect(ind.er20[45]).toBe(1);
  });
});

// Choppiness Index CHOP(14): 100*log10(sum TR14 / (HH14-LL14))/log10(14).
describe("CHOP(14) choppiness index", () => {
  const mkBar = (i: number, day: string, o: number, h: number, l: number, c: number): Bar => ({
    s: i, day, ts: i * 60000, contract: "202601", o, h, l, c, v: 10,
  });

  test("formula vs brute force; null until 14 bars", () => {
    const seq = Array.from({ length: 40 }, (_, i) => {
      const c = 100 + i + (i % 4 === 3 ? -6 : 0);
      return mkBar(i, "2026-01-05", c, c + 2, c - 3, c);
    });
    const chop = choppinessIndex(seq, 14);
    for (let i = 0; i < 13; i++) expect(chop[i]).toBeNull();
    for (let i = 13; i < seq.length; i++) {
      let sumTr = 0;
      let hh = -Infinity;
      let ll = Infinity;
      for (let j = i - 13; j <= i; j++) {
        const b = seq[j] as Bar;
        const prevC = j > 0 ? (seq[j - 1] as Bar).c : undefined;
        sumTr +=
          prevC === undefined
            ? b.h - b.l
            : Math.max(b.h - b.l, Math.abs(b.h - prevC), Math.abs(b.l - prevC));
        hh = Math.max(hh, b.h);
        ll = Math.min(ll, b.l);
      }
      const expected = Math.min(
        100,
        Math.max(0, (100 * Math.log10(sumTr / (hh - ll))) / Math.log10(14)),
      );
      expect(chop[i]).toBeCloseTo(expected, 10);
    }
  });

  test("straight-line trend reads low (<38.2), sideways churn reads high (>61.8), flat reads null", () => {
    // Each bar travels +3 with a 3-point range: sum TR = range, CHOP = 0.
    const trend = Array.from({ length: 20 }, (_, i) =>
      mkBar(i, "2026-01-05", 100 + i * 3, 103 + i * 3, 100 + i * 3, 103 + i * 3),
    );
    const trendChop = choppinessIndex(trend, 14);
    expect(trendChop[13]).toBeCloseTo(0, 10);
    expect((trendChop[19] as number) < CHOP_TRENDING_LEVEL).toBe(true);
    // User verdict threshold: CHOP < 50 trending, >= 50 choppy.
    expect(CHOP_THRESHOLD).toBe(50);
    expect((trendChop[19] as number) < CHOP_THRESHOLD).toBe(true);
    // Alternating 100<->110 bars inside a fixed 10-point range: every
    // true range is 10, sum = 140, range = 10 => CHOP = 100.
    const sideways = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0
        ? mkBar(i, "2026-01-05", 100, 110, 100, 110)
        : mkBar(i, "2026-01-05", 110, 110, 100, 100),
    );
    const sideChop = choppinessIndex(sideways, 14);
    expect(sideChop[13]).toBeCloseTo(100, 10);
    expect((sideChop[19] as number) > CHOP_CHOPPY_LEVEL).toBe(true);
    expect((sideChop[19] as number) >= CHOP_THRESHOLD).toBe(true);
    // Perfectly flat: zero range, undefined => null, never NaN.
    const flat = Array.from({ length: 20 }, (_, i) =>
      mkBar(i, "2026-01-05", 100, 100, 100, 100),
    );
    expect(choppinessIndex(flat, 14)[19]).toBeNull();
  });

  test("forming bar updates CHOP live; confirmed bars untouched; segment gap resets warm-up", () => {
    const seq = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0
        ? mkBar(i, "2026-01-05", 100, 110, 100, 110)
        : mkBar(i, "2026-01-05", 110, 110, 100, 100),
    );
    const before = computeIndicators(seq);
    expect(before.chop14[19]).toBeCloseTo(100, 10);
    // Tick breaks the forming bar far out of the range: CHOP tail
    // drops, the previous bar's value is unchanged (no future data).
    const moved = seq.map((b, i) =>
      i === 19 ? { ...b, h: 200, c: 200 } : b,
    );
    const after = computeIndicators(moved);
    expect(after.chop14[19] as number).toBeLessThan(before.chop14[19] as number);
    expect(after.chop14[18]).toBe(before.chop14[18]);
    // >16-day gap: new segment needs its own 14 bars.
    const second = Array.from({ length: 20 }, (_, i) =>
      mkBar(20 + i, "2026-03-02", 200, 210, 200, 210),
    );
    const ind = computeIndicators([...seq, ...second]);
    for (let i = 20; i < 33; i++) expect(ind.chop14[i]).toBeNull();
    expect(ind.chop14[33]).not.toBeNull();
  });
});

// Volume Dry-up / TTM Squeeze / overlap rate (display-only indicators).
describe("Volume Dry-up ratio", () => {
  const mkBar = (i: number, day: string, v: number): Bar => ({
    s: i, day, ts: i * 60000, contract: "202601",
    o: 100, h: 101, l: 99, c: 100, v,
  });

  test("current volume / previous-20 average; <0.7 is dry-up; null in warm-up", () => {
    const seq = Array.from({ length: 25 }, (_, i) => mkBar(i, "2026-01-05", 100));
    seq[20] = mkBar(20, "2026-01-05", 50); // ratio 0.5 < 0.7
    seq[21] = mkBar(21, "2026-01-05", 70); // prev avg (19*100+50)/20=97.5
    const ratio = volumeDryUpRatio(seq, 20);
    for (let i = 0; i < 20; i++) expect(ratio[i]).toBeNull();
    expect(ratio[20]).toBeCloseTo(0.5, 12);
    expect((ratio[20] as number) < VOL_DRYUP_THRESHOLD).toBe(true);
    expect(ratio[21]).toBeCloseTo(70 / 97.5, 12);
    // Exactly 0.7 is not dry-up.
    const exact = Array.from({ length: 21 }, (_, i) =>
      mkBar(i, "2026-01-05", i === 20 ? 70 : 100),
    );
    expect(volumeDryUpRatio(exact, 20)[20]).toBeCloseTo(0.7, 12);
    // Zero previous volume reads null, never Infinity/NaN.
    const zero = Array.from({ length: 21 }, (_, i) => mkBar(i, "2026-01-05", i === 20 ? 10 : 0));
    expect(volumeDryUpRatio(zero, 20)[20]).toBeNull();
  });

  test("forming bar volume updates live; segment gap resets warm-up", () => {
    const seq = Array.from({ length: 25 }, (_, i) => mkBar(i, "2026-01-05", 100));
    const before = computeIndicators(seq);
    expect(before.volRatio[24]).toBeCloseTo(1, 12);
    const moved = seq.map((b, i) => (i === 24 ? { ...b, v: 30 } : b));
    const after = computeIndicators(moved);
    expect(after.volRatio[24]).toBeCloseTo(0.3, 12);
    expect(after.volRatio[23]).toBe(before.volRatio[23]);
    const second = Array.from({ length: 25 }, (_, i) => mkBar(25 + i, "2026-03-02", 100));
    const ind = computeIndicators([...seq, ...second]);
    for (let i = 25; i < 45; i++) expect(ind.volRatio[i]).toBeNull();
    expect(ind.volRatio[45]).toBeCloseTo(1, 12);
  });
});

describe("TTM Squeeze", () => {
  const mkBar = (i: number, day: string, o: number, h: number, l: number, c: number): Bar => ({
    s: i, day, ts: i * 60000, contract: "202601", o, h, l, c, v: 10,
  });

  test("compressed sideways bars squeeze ON; wide-range trend releases OFF; warm-up null", () => {
    // Tight 100±1 bars: BB width ~0 (closes constant) inside KC
    // (EMA ± 1.5*TR~2) => squeeze on from bar 19.
    const tight = Array.from({ length: 45 }, (_, i) =>
      mkBar(i, "2026-01-05", 100, 101, 99, 100),
    );
    const t = ttmSqueeze(tight, 20);
    for (let i = 0; i < 19; i++) expect(t.squeeze[i]).toBeNull();
    expect(t.squeeze[19]).toBe("on");
    expect(t.squeeze[44]).toBe("on");
    expect(t.momentum[44]).toBeCloseTo(0, 10);
    // Steady linear trend: closes spread wide over the window (BB
    // half-width ~23) while each true range stays ~3 (KC half-width
    // ~4.5), so BB sits fully outside KC => off. (Violent alternating
    // jumps would inflate ATR/KC too and stay squeezed on.)
    const wild = Array.from({ length: 45 }, (_, i) => {
      const c = 100 + i * 2;
      return mkBar(i, "2026-01-05", c, c + 1, c - 1, c);
    });
    const w = ttmSqueeze(wild, 20);
    expect(w.squeeze[44]).toBe("off");
  });

  test("momentum sign follows trend; forming bar moves tail only; segment gap resets", () => {
    const up = Array.from({ length: 45 }, (_, i) => {
      const c = 100 + i * 2;
      return mkBar(i, "2026-01-05", c, c + 1, c - 1, c);
    });
    const ind = computeIndicators(up);
    expect(ind.ttm.momentum[44] as number).toBeGreaterThan(0);
    const moved = up.map((b, i) => (i === 44 ? { ...b, h: 300, c: 300 } : b));
    const after = computeIndicators(moved);
    expect(after.ttm.momentum[44]).not.toBe(ind.ttm.momentum[44]);
    expect(after.ttm.momentum[43]).toBe(ind.ttm.momentum[43]);
    expect(after.ttm.squeeze[43]).toBe(ind.ttm.squeeze[43]);
    const second = Array.from({ length: 45 }, (_, i) => {
      const c = 200 + i * 2;
      return mkBar(45 + i, "2026-03-02", c, c + 1, c - 1, c);
    });
    const seg = computeIndicators([...up, ...second]);
    for (let i = 45; i < 64; i++) expect(seg.ttm.squeeze[i]).toBeNull();
    expect(seg.ttm.squeeze[64]).not.toBeNull();
  });
});

describe("overlap rate (5 bars)", () => {
  const mkBar = (i: number, day: string, h: number, l: number): Bar => ({
    s: i, day, ts: i * 60000, contract: "202601",
    o: l, h, l, c: h, v: 10,
  });

  test("identical bars read 1 (>=0.6 chop), disjoint trend bars read 0, partial overlap exact", () => {
    const same = Array.from({ length: 10 }, (_, i) => mkBar(i, "2026-01-05", 110, 100));
    const sameRate = overlapRate(same, 5);
    for (let i = 0; i < 4; i++) expect(sameRate[i]).toBeNull();
    expect(sameRate[4]).toBeCloseTo(1, 12);
    expect((sameRate[9] as number) >= OVERLAP_THRESHOLD).toBe(true);
    // Each bar fully above the previous: no overlap.
    const trend = Array.from({ length: 10 }, (_, i) =>
      mkBar(i, "2026-01-05", 110 + i * 10, 100 + i * 10),
    );
    expect(overlapRate(trend, 5)[9]).toBeCloseTo(0, 12);
    // Half-overlapping bars: overlap 5 / min range 10 = 0.5 per pair.
    const half = Array.from({ length: 10 }, (_, i) =>
      mkBar(i, "2026-01-05", 110 + i * 5, 100 + i * 5),
    );
    expect(overlapRate(half, 5)[9]).toBeCloseTo(0.5, 12);
    expect((overlapRate(half, 5)[9] as number) >= OVERLAP_THRESHOLD).toBe(false);
  });

  test("forming bar updates live; segment gap resets warm-up", () => {
    const seq = Array.from({ length: 10 }, (_, i) => mkBar(i, "2026-01-05", 110, 100));
    const before = computeIndicators(seq);
    expect(before.overlap5[9]).toBeCloseTo(1, 12);
    const moved = seq.map((b, i) => (i === 9 ? { ...b, h: 210, l: 200, o: 200, c: 210 } : b));
    const after = computeIndicators(moved);
    expect(after.overlap5[9] as number).toBeLessThan(1);
    expect(after.overlap5[8]).toBe(before.overlap5[8]);
    const second = Array.from({ length: 10 }, (_, i) => mkBar(10 + i, "2026-03-02", 210, 200));
    const ind = computeIndicators([...seq, ...second]);
    for (let i = 10; i < 14; i++) expect(ind.overlap5[i]).toBeNull();
    expect(ind.overlap5[14]).toBeCloseTo(1, 12);
  });
});
