// Regression tests for the X-axis date shift (-1): a bar's ts is its
// actual calendar start, which for daily bars (and intraday night
// session) is the previous evening's 15:00. Axis/crosshair labels must
// take the date from the trading day (`day`), keeping only the
// time-of-day from ts. Run: bun test client/src/chart.test.ts
import { describe, expect, test } from "bun:test";
import {
  applyIndicatorToggle,
  buildEquityModel,
  fmtBarDateTime,
  fmtBarLabel,
  type Toggles,
} from "./chart";
import type { Bar } from "../../server/src/indicators";

// Epoch ms of a Taipei wall-clock time.
function taipei(y: number, mo: number, d: number, hh: number, mi: number): number {
  return Date.UTC(y, mo - 1, d, hh - 8, mi);
}

describe("fmtBarLabel: date from trading day, not ts", () => {
  test("daily bottom-fractal bar 2024-02-20 (ts = 02-19 15:00 night open)", () => {
    const bar = { day: "2024-02-20", ts: taipei(2024, 2, 19, 15, 0) };
    expect(fmtBarLabel(bar, "1d")).toBe("2024/02/20");
  });

  test("daily top-fractal bar 2024-02-27 (ts = 02-26 15:00 night open)", () => {
    const bar = { day: "2024-02-27", ts: taipei(2024, 2, 26, 15, 0) };
    expect(fmtBarLabel(bar, "1d")).toBe("2024/02/27");
  });

  test("latest daily bar 2026-12-11 (ts = 12-10 15:00), not 12-10", () => {
    const bar = { day: "2026-12-11", ts: taipei(2026, 12, 10, 15, 0) };
    expect(fmtBarLabel(bar, "1d")).toBe("2026/12/11");
    expect(fmtBarDateTime(bar, "1d")).toBe("2026/12/11");
  });

  test("intraday night session: trading-day date, actual evening time", () => {
    const bar = { day: "2026-12-11", ts: taipei(2026, 12, 10, 15, 0) };
    expect(fmtBarLabel(bar, "60m")).toBe("12/11 15:00");
    expect(fmtBarLabel(bar, "5m")).toBe("12/11 15:00");
    expect(fmtBarDateTime(bar, "1m")).toBe("2026/12/11 15:00");
  });

  test("intraday after midnight and day session keep their times", () => {
    expect(fmtBarLabel({ day: "2026-12-11", ts: taipei(2026, 12, 11, 0, 30) }, "5m")).toBe(
      "12/11 00:30",
    );
    expect(fmtBarLabel({ day: "2026-12-11", ts: taipei(2026, 12, 11, 8, 45) }, "60m")).toBe(
      "12/11 08:45",
    );
  });
});

// 日K分型遮罩 and 日K星號分型遮罩 are mutually exclusive: turning either
// on turns the other off so their background colors never stack.
describe("applyIndicatorToggle: mask mutual exclusion", () => {
  const base: Toggles = {
    ma5: false,
    ma10: false,
    ma20: false,
    maMax: false,
    maMin: false,
    maMax510: false,
    maMin510: false,
    maRatio: false,
    slope: false,
    er: false,
    erMask: true,
    chop: false,
    volDry: false,
    ttm: false,
    overlap: false,
    vwap: false,
    boll: false,
    vmc: false,
    fractal: false,
    dailyMask: false,
    dailyStarMask: false,
    kd: false,
    rsi: false,
    macd: false,
  };

  test("turning on the star mask turns off the plain mask, and vice versa", () => {
    const plain = applyIndicatorToggle(base, "dailyMask", true);
    expect(plain.dailyMask).toBe(true);
    expect(plain.dailyStarMask).toBe(false);

    const star = applyIndicatorToggle(plain, "dailyStarMask", true);
    expect(star.dailyStarMask).toBe(true);
    expect(star.dailyMask).toBe(false);

    const plainAgain = applyIndicatorToggle(star, "dailyMask", true);
    expect(plainAgain.dailyMask).toBe(true);
    expect(plainAgain.dailyStarMask).toBe(false);
  });

  test("turning a mask off does not turn the other on; other toggles are unaffected", () => {
    const star = applyIndicatorToggle(base, "dailyStarMask", true);
    const off = applyIndicatorToggle(star, "dailyStarMask", false);
    expect(off.dailyStarMask).toBe(false);
    expect(off.dailyMask).toBe(false);

    const withMa = applyIndicatorToggle(star, "ma5", true);
    expect(withMa.ma5).toBe(true);
    expect(withMa.dailyStarMask).toBe(true);
    expect(withMa.dailyMask).toBe(false);
  });
});


// Equity (盯市) alignment: the model is indexed by the same bar array
// as the main chart; a trade's entry/exit bucketS selects exactly the
// bar whose close marks it, holding shading spans entry..exit bars
// inclusive, and the exit bar's value is the realized cumulative.
describe("buildEquityModel: per-bar alignment with candles", () => {
  const bar = (i: number, c: number): Bar => ({
    s: 1000 + i * 1140,
    day: `2026-01-${String(5 + i).padStart(2, "0")}`,
    ts: i * 86400000,
    contract: "202601",
    o: c,
    h: c,
    l: c,
    c,
    v: 1,
  });
  const bars = [100, 110, 120, 90, 95, 130].map((c, i) => bar(i, c));

  test("entry bar marks at its own close, holding bars follow closes, exit bar is realized", () => {
    // Enter bar 1 @105, exit bar 3 @92 (realized -13).
    const model = buildEquityModel(
      bars,
      [{ entryBucketS: bars[1]!.s, entryPrice: 105, exitBucketS: bars[3]!.s, exitPrice: 92 }],
      null,
    );
    expect(model.mtm).toEqual([0, 5, 15, -13, -13, -13]);
    expect(model.holding).toEqual([false, true, true, true, false, false]);
    expect(model.intervals).toEqual([{ start: 1, end: 3, open: false }]);
    expect(model.total).toBe(-13);
  });

  test("same-bar entry+exit and same-bar re-entry stay on that bar", () => {
    const model = buildEquityModel(
      bars,
      [
        { entryBucketS: bars[2]!.s, entryPrice: 115, exitBucketS: bars[2]!.s, exitPrice: 118 },
        { entryBucketS: bars[2]!.s, entryPrice: 119, exitBucketS: null, exitPrice: null },
      ],
      130,
    );
    // Bar 2 is valued off the re-entry (close 120 - 119 + realized 3),
    // the open tail at the current price (130 - 119 + 3).
    expect(model.mtm[2]).toBe(4);
    expect(model.mtm[5]).toBe(14);
    expect(model.holding[2]).toBe(true);
    expect(model.intervals).toEqual([{ start: 2, end: 5, open: true }]);
    expect(model.total).toBe(14);
  });

  test("trimmed history: baseline and an entry before the first loaded bar", () => {
    const model = buildEquityModel(
      bars.slice(3),
      [
        { entryBucketS: bars[0]!.s, entryPrice: 100, exitBucketS: bars[1]!.s, exitPrice: 108 },
        { entryBucketS: bars[2]!.s, entryPrice: 115, exitBucketS: null, exitPrice: null },
      ],
      130,
    );
    expect(model.baseline).toBe(8);
    // First loaded bar (close 90): 8 + (90 - 115) = -17, still holding.
    expect(model.mtm[0]).toBe(-17);
    expect(model.holding).toEqual([true, true, true]);
    expect(model.intervals).toEqual([{ start: 0, end: 2, open: true }]);
  });
});
