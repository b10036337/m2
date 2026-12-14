// Unit tests for 策略一 / 策略二 (MA5/MA10/MA20 threshold strategies)
// and their ER-masked (ER遮罩過濾) forms.
//   策略一: flat + tick > MAX(MA5,MA10,MA20) buys, holding + tick <
//     MIN(...) closes.
//   策略二: flat buys only on an upward cross of MIN(...) (previous
//     tick below its MIN, this tick above its MIN) — merely being
//     above MIN does not buy, so an exit inside the band is not
//     immediately re-bought; holding closes only on a downward cross
//     of MAX (previous tick above its MAX, this tick below its MAX) —
//     merely being below MAX does not close, so an in-band entry
//     (MIN < price < MAX) holds until price first trades above MAX
//     and crosses back below. The entry tick never exits.
//   ER-masked: long only, entries gated on the previous trading
//     day's daily ER20 > 0.2 (ER exactly 0.2 or unknown blocks entry;
//     a blocked 策略二 cross is consumed), exits by the plain variant
//     rules even after ER falls back to <= 0.2 (never force-closed,
//     never short).
// Equality never triggers; no trading before MA20 warm-up (19 completed
// closes + forming bar). Run: bun test server/src/strategy.test.ts
import { describe, expect, test } from "bun:test";
import type { Bar } from "./indicators";
import {
  applyErMaskedStrategyTick,
  applyStrategyTick,
  createErMaskedStrategyState,
  createStrategyState,
  makePrevDayErLookup,
  simulateBars,
  simulateBarsErMasked,
  type StrategyTick,
} from "./strategy";

// 19 completed closes: ten 120s then nine 100s. At tick price 101 the
// MAs are MA5 100.2 / MA10 100.1 / MA20 110.05, so MIN = 100.1 and
// MAX = 110.05 — price 101 sits inside the band (above MIN, below MAX).
// At tick price 99, MIN = 99.8, so 99 is below MIN: a 99 -> 101 tick
// pair is an upward cross of MIN (策略二 entry), while a lone 101 with
// no below-MIN previous tick never enters.
const BAND_PREV = [...Array(10).fill(120), ...Array(9).fill(100)] as number[];
const FLAT_PREV = Array(19).fill(100) as number[];

function tick(price: number, day = "2026-01-05", bucketS = 1000): StrategyTick {
  return { ts: bucketS * 1000, day, price, bucketS };
}

describe("策略二 (upward cross of MIN enters, downward cross of MAX exits)", () => {
  test("above MIN without a cross does not enter; upward cross enters in-band and holds below MAX", () => {
    const s = createStrategyState(BAND_PREV);
    // 101 > MIN 100.1 but there is no previous tick below MIN: no buy.
    expect(applyStrategyTick(s, tick(101), 2)).toBe(false);
    expect(s.trades).toHaveLength(0);
    // Dip below MIN (99 < 99.8), then cross back above: entry.
    expect(applyStrategyTick(s, tick(99), 2)).toBe(false);
    expect(applyStrategyTick(s, tick(101), 2)).toBe(true);
    expect(s.open?.entryPrice).toBe(101);
    expect(s.open?.entryThreshold).toBeCloseTo(100.1); // MIN MA
    expect(s.open?.exitPrice).toBeNull();
    // Still below MAX (110.05) but no cross: previous tick was never
    // above MAX, so the position stays open.
    expect(applyStrategyTick(s, tick(101), 2)).toBe(false);
    expect(s.open).not.toBeNull();
    // Even dropping straight through the band below MIN does not exit.
    expect(applyStrategyTick(s, tick(90), 2)).toBe(false);
    expect(s.open).not.toBeNull();
    // Trade above MAX (112 > 110.6), then cross back below: exit.
    expect(applyStrategyTick(s, tick(112), 2)).toBe(false);
    expect(applyStrategyTick(s, tick(110), 2)).toBe(true); // < MAX 110.5
    expect(s.open).toBeNull();
    expect(s.trades).toHaveLength(1);
    expect(s.trades[0]?.exitPrice).toBe(110);
    expect(s.trades[0]?.exitThreshold).toBeCloseTo(110.5); // MAX MA
    expect(s.trades[0]?.side).toBe("long");
  });

  test("price above MAX after entry stays in until it falls below MAX", () => {
    const s = createStrategyState(BAND_PREV);
    applyStrategyTick(s, tick(99), 2); // below MIN: arms the cross
    applyStrategyTick(s, tick(111), 2); // upward cross of MIN: entry (also > MAX 110.55)
    expect(s.open?.entryPrice).toBe(111);
    expect(applyStrategyTick(s, tick(112), 2)).toBe(false); // still > MAX
    expect(s.open).not.toBeNull();
    expect(applyStrategyTick(s, tick(110), 2)).toBe(true); // < MAX 110.5
    expect(s.trades[0]?.exitPrice).toBe(110);
  });

  test("exit inside the band is not re-bought until price dips below MIN and crosses back", () => {
    const s = createStrategyState(BAND_PREV);
    applyStrategyTick(s, tick(99), 2); // below MIN
    applyStrategyTick(s, tick(101), 2); // upward cross: entry
    applyStrategyTick(s, tick(112), 2); // above MAX
    expect(applyStrategyTick(s, tick(110), 2)).toBe(true); // downward cross: exit
    expect(s.open).toBeNull();
    // Still above MIN (111 > 101.1) but the previous tick was never
    // below MIN: no immediate re-entry (the 2026-01-22 case).
    expect(applyStrategyTick(s, tick(111), 2)).toBe(false);
    expect(s.open).toBeNull();
    expect(s.trades).toHaveLength(1);
    // Only a fresh dip below MIN and cross back above re-enters.
    expect(applyStrategyTick(s, tick(99), 2)).toBe(false);
    expect(applyStrategyTick(s, tick(101), 2)).toBe(true);
    expect(s.open?.entryPrice).toBe(101);
    expect(s.trades).toHaveLength(2);
  });

  test("equality with MIN does not enter; equality with MAX does not exit", () => {
    const flat = createStrategyState(FLAT_PREV);
    expect(applyStrategyTick(flat, tick(100), 2)).toBe(false); // = MIN = MAX
    // Previous tick equal to MIN is not below it: 101 is not a cross.
    expect(applyStrategyTick(flat, tick(101), 2)).toBe(false);
    expect(flat.trades).toHaveLength(0);

    const s = createStrategyState(BAND_PREV);
    applyStrategyTick(s, tick(99), 2); // below MIN
    applyStrategyTick(s, tick(101), 2); // upward cross: entry
    // p with (2100 + p) / 20 = p makes MA20 (= MAX here) exactly p:
    // touching MAX is not above it, so dropping below next tick is
    // not a cross either.
    const p = 2100 / 19;
    expect(applyStrategyTick(s, tick(p), 2)).toBe(false);
    expect(applyStrategyTick(s, tick(110), 2)).toBe(false);
    expect(s.open).not.toBeNull();
    // A tick strictly above MAX arms the cross.
    expect(applyStrategyTick(s, tick(112), 2)).toBe(false);
    expect(applyStrategyTick(s, tick(110), 2)).toBe(true);
    expect(s.open).toBeNull();
  });

  test("no trading before MA20 warm-up", () => {
    const s = createStrategyState(Array(18).fill(100) as number[]);
    expect(applyStrategyTick(s, tick(1000), 2)).toBe(false);
    expect(s.trades).toHaveLength(0);
  });

  test("bar-close simulation: cross judged close-to-close", () => {
    const mkBars = (closes: number[]): Bar[] =>
      closes.map((c, i) => ({
        s: 1000 + i,
        day: `2026-01-${String(5 + i).padStart(2, "0")}`,
        ts: (1000 + i) * 86400000,
        contract: "202601",
        o: c,
        h: c,
        l: c,
        c,
        v: 1,
      }));
    // Closes above MIN with no previous close below MIN never enter.
    expect(simulateBars(mkBars([...BAND_PREV, 101, 101]), 2)).toHaveLength(0);
    // Close below MIN (99), then in-band close 101 crosses up and
    // enters; the next close 101 is below MAX but the previous close
    // was never above MAX, so no exit yet.
    const held = simulateBars(mkBars([...BAND_PREV, 99, 101, 101]), 2);
    expect(held).toHaveLength(1);
    expect(held[0]?.entryPrice).toBe(101);
    expect(held[0]?.exitPrice).toBeNull();
    // Close above MAX (112), then close back below it (106): exit.
    // The following close 108 is still above MIN but the previous
    // close was never below MIN, so no immediate re-entry.
    const trades = simulateBars(mkBars([...BAND_PREV, 99, 101, 101, 112, 106, 108]), 2);
    expect(trades).toHaveLength(1);
    expect(trades[0]?.entryPrice).toBe(101);
    expect(trades[0]?.exitPrice).toBe(106);
    // 策略一 on the held bars never enters (101 below MAX throughout).
    expect(simulateBars(mkBars([...BAND_PREV, 99, 101, 101]), 1)).toHaveLength(0);
  });
});

describe("策略一 regression (enter > MAX, exit < MIN)", () => {
  test("in-band price does not enter; breakout enters, breakdown exits", () => {
    const s = createStrategyState(BAND_PREV);
    expect(applyStrategyTick(s, tick(101), 1)).toBe(false); // below MAX
    expect(applyStrategyTick(s, tick(111), 1)).toBe(true); // > MAX 110.55
    expect(s.open?.entryThreshold).toBeCloseTo(110.55);
    expect(applyStrategyTick(s, tick(101), 1)).toBe(false); // above MIN
    expect(applyStrategyTick(s, tick(99), 1)).toBe(true); // < MIN 99.8
    expect(s.trades[0]?.exitPrice).toBe(99);
    expect(s.trades[0]?.exitThreshold).toBeCloseTo(99.8);
  });
});

describe("ER遮罩 with 策略二", () => {
  const lookup =
    (er: number | null) =>
    (_day: string): number | null =>
      er;

  test("gate open (prev-day ER20 > 0.2): longs with 策略二 rules, entryEr recorded", () => {
    const s = createErMaskedStrategyState(BAND_PREV, lookup(0.35), 2);
    // Above MIN without a previous tick below MIN: no entry.
    expect(applyErMaskedStrategyTick(s, tick(101))).toBe(false);
    expect(applyErMaskedStrategyTick(s, tick(99))).toBe(false); // below MIN
    expect(applyErMaskedStrategyTick(s, tick(101))).toBe(true); // upward cross
    expect(s.base.open?.side).toBe("long");
    expect(s.base.open?.entryEr).toBeCloseTo(0.35);
    expect(s.base.open?.entryThreshold).toBeCloseTo(100.1); // MIN MA
    // Below MAX without a cross: holds.
    expect(applyErMaskedStrategyTick(s, tick(101))).toBe(false);
    expect(s.base.open).not.toBeNull();
    expect(applyErMaskedStrategyTick(s, tick(112))).toBe(false); // above MAX
    expect(applyErMaskedStrategyTick(s, tick(110))).toBe(true); // cross down
    expect(s.base.trades[0]?.exitThreshold).toBeCloseTo(110.5); // MAX MA
    expect(s.base.trades[0]?.exitReason).toBe("signal");
  });

  test("gate closed (ER <= 0.2, exactly 0.2, or unknown): cross does not enter and is consumed", () => {
    for (const er of [0.1, 0.2, null] as const) {
      const s = createErMaskedStrategyState(BAND_PREV, lookup(er), 2);
      expect(applyErMaskedStrategyTick(s, tick(99))).toBe(false); // below MIN
      expect(applyErMaskedStrategyTick(s, tick(101))).toBe(false); // upward cross, blocked
      expect(s.base.trades).toHaveLength(0);
      // The blocked cross is consumed: still above MIN next tick is
      // not a fresh cross, so no entry even though price > MIN.
      expect(applyErMaskedStrategyTick(s, tick(102))).toBe(false);
      expect(s.base.trades).toHaveLength(0);
    }
  });

  test("ER falling back to <= 0.2 while holding does not force-close; plain exit still applies", () => {
    const ers: Record<string, number> = {
      "2026-01-05": 0.4,
      "2026-01-06": 0.05,
      "2026-01-07": 0.05,
    };
    const s = createErMaskedStrategyState(BAND_PREV, (day) => ers[day] ?? null, 2);
    applyErMaskedStrategyTick(s, tick(99, "2026-01-05", 1000)); // below MIN
    applyErMaskedStrategyTick(s, tick(101, "2026-01-05", 1000)); // cross: entry
    expect(s.base.open?.side).toBe("long");
    // Next day ER is 0.05: first tick does not force-close, and the
    // position rides through the chop days.
    expect(applyErMaskedStrategyTick(s, tick(101, "2026-01-06", 2000))).toBe(false);
    expect(s.base.open).not.toBeNull();
    expect(applyErMaskedStrategyTick(s, tick(90, "2026-01-07", 3000))).toBe(false);
    expect(s.base.open).not.toBeNull();
    // Plain 策略二 exit: above MAX (~108.7 after two day rollovers),
    // then downward cross below it.
    expect(applyErMaskedStrategyTick(s, tick(112, "2026-01-07", 3000))).toBe(false);
    expect(applyErMaskedStrategyTick(s, tick(108, "2026-01-07", 3000))).toBe(true);
    expect(s.base.open).toBeNull();
    expect(s.base.trades[0]?.exitReason).toBe("signal");
    // No short was ever opened on the ER<=0.2 days.
    expect(s.base.trades.every((t) => t.side === "long")).toBe(true);
  });

  test("gate reopens on a later day: fresh dip + cross enters", () => {
    const ers: Record<string, number> = {
      "2026-01-05": 0.1,
      "2026-01-06": 0.3,
    };
    const s = createErMaskedStrategyState(BAND_PREV, (day) => ers[day] ?? null, 2);
    applyErMaskedStrategyTick(s, tick(99, "2026-01-05", 1000));
    expect(applyErMaskedStrategyTick(s, tick(101, "2026-01-05", 1000))).toBe(false);
    // New day, gate open, but price already above MIN with no fresh
    // cross inside the day: the previous tick was above its MIN, so
    // still no entry until a dip below MIN and cross back.
    expect(applyErMaskedStrategyTick(s, tick(102, "2026-01-06", 2000))).toBe(false);
    expect(applyErMaskedStrategyTick(s, tick(99, "2026-01-06", 2000))).toBe(false);
    expect(applyErMaskedStrategyTick(s, tick(101, "2026-01-06", 2000))).toBe(true);
    expect(s.base.open?.entryEr).toBeCloseTo(0.3);
  });
});

describe("ER遮罩 with 策略一", () => {
  test("gate open: tick > MAX buys, tick < MIN closes; gate closed blocks the level entry", () => {
    const open = createErMaskedStrategyState(BAND_PREV, () => 0.25, 1);
    expect(applyErMaskedStrategyTick(open, tick(101))).toBe(false); // below MAX
    expect(applyErMaskedStrategyTick(open, tick(111))).toBe(true); // > MAX 110.55
    expect(open.base.open?.entryEr).toBeCloseTo(0.25);
    expect(applyErMaskedStrategyTick(open, tick(99))).toBe(true); // < MIN 99.8
    expect(open.base.trades[0]?.exitPrice).toBe(99);

    const closed = createErMaskedStrategyState(BAND_PREV, () => 0.2, 1);
    expect(applyErMaskedStrategyTick(closed, tick(111))).toBe(false); // ER = 0.2 blocks
    expect(closed.base.trades).toHaveLength(0);
  });

  test("level entry fires on the first tick above MAX once a later day's gate opens", () => {
    const ers: Record<string, number> = {
      "2026-01-05": 0.1,
      "2026-01-06": 0.3,
    };
    const s = createErMaskedStrategyState(BAND_PREV, (day) => ers[day] ?? null, 1);
    expect(applyErMaskedStrategyTick(s, tick(111, "2026-01-05", 1000))).toBe(false);
    expect(applyErMaskedStrategyTick(s, tick(111, "2026-01-06", 2000))).toBe(true);
    expect(s.base.open?.entryDay).toBe("2026-01-06");
  });

  test("bar-close simulation: same gate close-to-close", () => {
    const mkBars = (closes: number[]): Bar[] =>
      closes.map((c, i) => ({
        s: 1000 + i,
        day: `2026-01-${String(5 + i).padStart(2, "0")}`,
        ts: (1000 + i) * 86400000,
        contract: "202601",
        o: c,
        h: c,
        l: c,
        c,
        v: 1,
      }));
    const bars = mkBars([...BAND_PREV, 111, 99]);
    expect(simulateBarsErMasked(bars, () => 0.3, 1)).toHaveLength(1);
    expect(simulateBarsErMasked(bars, () => 0.1, 1)).toHaveLength(0);
  });
});

describe("makePrevDayErLookup (previous trading day's daily ER20)", () => {
  const daily = (closes: number[], startDay = 1) =>
    closes.map((c, i) => ({
      day: `2026-01-${String(startDay + i).padStart(2, "0")}`,
      c,
    }));

  test("entry day reads ER through the previous day only, never its own close", () => {
    // 21 straight-line closes (+3/day): ER20 at day 21 = 1. Day 22's
    // gate is that 1, whatever day 22 itself does.
    const closes = Array.from({ length: 22 }, (_, i) => 100 + i * 3);
    const lookup = makePrevDayErLookup(daily(closes));
    expect(lookup("2026-01-22")).toBeCloseTo(1);
    // Day 21's gate needs ER through day 20 (only 20 closes): null.
    expect(lookup("2026-01-21")).toBeNull();
    expect(lookup("2026-01-01")).toBeNull();
    expect(lookup("2026-02-01")).toBeNull(); // unknown day
  });

  test("chop reads near 0; a >16-day segment gap closes the gate and resets warm-up", () => {
    const chop = Array.from({ length: 25 }, (_, i) => 100 + (i % 2));
    const lookup = makePrevDayErLookup(daily(chop));
    expect(lookup("2026-01-25") ?? 1).toBeLessThan(0.2);
    // Trend segment, then a 20-day gap: first day after the gap is
    // gated null even though pre-gap ER was 1.
    const trend = Array.from({ length: 22 }, (_, i) => ({
      day: `2026-01-${String(1 + i).padStart(2, "0")}`,
      c: 100 + i * 3,
    }));
    const afterGap = [
      ...trend,
      { day: "2026-02-11", c: 200 },
      { day: "2026-02-12", c: 203 },
    ];
    const gapLookup = makePrevDayErLookup(afterGap);
    expect(gapLookup("2026-02-11")).toBeNull();
    expect(gapLookup("2026-02-12")).toBeNull(); // warm-up restarted
  });
});
