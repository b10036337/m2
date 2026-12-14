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
//   Combo-masked （策略二 only): the gate additionally needs the
//     previous day's daily CHOP14 < 50 and 5-bar overlap < 0.6
//     (equality or unknown blocks); exits unchanged.
// Equality never triggers; no trading before MA20 warm-up (19 completed
// closes + forming bar). Run: bun test server/src/strategy.test.ts
import { describe, expect, test } from "bun:test";
import type { Bar } from "./indicators";
import {
  applyErMaskedStrategyTick,
  applyStrategyTick,
  createErMaskedStrategyState,
  createStrategyState,
  gateIsOpen,
  makePrevDayGateLookup,
  simulateBars,
  simulateBarsErMasked,
  type GateValues,
  type StrategyTick,
} from "./strategy";

// Gate lookup stub: only ER set (single-ER mode reads nothing else).
const erGate =
  (er: number | null) =>
  (_day: string): GateValues | null =>
    er === null ? null : { er, chop: null, overlap: null };
const erGateByDay =
  (ers: Record<string, number>) =>
  (day: string): GateValues | null => {
    const er = ers[day];
    return er === undefined ? null : { er, chop: null, overlap: null };
  };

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
  const lookup = erGate;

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
    const s = createErMaskedStrategyState(BAND_PREV, erGateByDay(ers), 2);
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
    const s = createErMaskedStrategyState(BAND_PREV, erGateByDay(ers), 2);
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
    const open = createErMaskedStrategyState(BAND_PREV, erGate(0.25), 1);
    expect(applyErMaskedStrategyTick(open, tick(101))).toBe(false); // below MAX
    expect(applyErMaskedStrategyTick(open, tick(111))).toBe(true); // > MAX 110.55
    expect(open.base.open?.entryEr).toBeCloseTo(0.25);
    expect(applyErMaskedStrategyTick(open, tick(99))).toBe(true); // < MIN 99.8
    expect(open.base.trades[0]?.exitPrice).toBe(99);

    const closed = createErMaskedStrategyState(BAND_PREV, erGate(0.2), 1);
    expect(applyErMaskedStrategyTick(closed, tick(111))).toBe(false); // ER = 0.2 blocks
    expect(closed.base.trades).toHaveLength(0);
  });

  test("level entry fires on the first tick above MAX once a later day's gate opens", () => {
    const ers: Record<string, number> = {
      "2026-01-05": 0.1,
      "2026-01-06": 0.3,
    };
    const s = createErMaskedStrategyState(BAND_PREV, erGateByDay(ers), 1);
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
    expect(simulateBarsErMasked(bars, erGate(0.3), 1)).toHaveLength(1);
    expect(simulateBarsErMasked(bars, erGate(0.1), 1)).toHaveLength(0);
  });
});

describe("makePrevDayGateLookup (previous trading day's daily ER20/CHOP14/overlap)", () => {
  const daily = (closes: number[], startDay = 1) =>
    closes.map((c, i) => ({
      day: `2026-01-${String(startDay + i).padStart(2, "0")}`,
      h: c + 1,
      l: c - 1,
      c,
    }));

  test("entry day reads ER through the previous day only, never its own close", () => {
    // 21 straight-line closes (+3/day): ER20 at day 21 = 1. Day 22's
    // gate is that 1, whatever day 22 itself does.
    const closes = Array.from({ length: 22 }, (_, i) => 100 + i * 3);
    const lookup = makePrevDayGateLookup(daily(closes));
    expect(lookup("2026-01-22")?.er).toBeCloseTo(1);
    // Day 21's gate needs ER through day 20 (only 20 closes): null ER
    // (CHOP/overlap have shorter warm-ups and already read values).
    expect(lookup("2026-01-21")?.er).toBeNull();
    expect(lookup("2026-01-01")).toBeNull();
    expect(lookup("2026-02-01")).toBeNull(); // unknown day
    // Straight-line +3/day bars with range 2 never overlap, and CHOP
    // reads trending (< 50): the combo gate is open on day 22.
    expect(lookup("2026-01-22")?.overlap).toBeCloseTo(0);
    expect(lookup("2026-01-22")?.chop ?? 100).toBeLessThan(50);
    expect(gateIsOpen(lookup("2026-01-22"), "combo")).toBe(true);
  });

  test("offline overlap: last 5 completed bars vs predecessor over OWN range", () => {
    // Alternating small (105/95) and big (110/90) bars: every adjacent
    // pair overlaps by 10. Offline overlap for the entry day after
    // bar 6 averages the last 5 bars (B,S,B,S,B) each against its
    // predecessor over its own range: (10/20 + 10/10 + 10/20 + 10/10
    // + 10/20) / 5 = 0.7. The chart display caliber (4 pairs inside
    // 5 bars over the smaller range) would read 1.0 instead.
    const bars = [
      { day: "2026-01-01", h: 105, l: 95, c: 100 },
      { day: "2026-01-02", h: 110, l: 90, c: 100 },
      { day: "2026-01-03", h: 105, l: 95, c: 100 },
      { day: "2026-01-04", h: 110, l: 90, c: 100 },
      { day: "2026-01-05", h: 105, l: 95, c: 100 },
      { day: "2026-01-06", h: 110, l: 90, c: 100 },
      { day: "2026-01-07", h: 110, l: 90, c: 100 },
    ];
    const lookup = makePrevDayGateLookup(bars);
    expect(lookup("2026-01-07")?.overlap).toBeCloseTo(0.7);
    // Only 5 completed bars before 01-06: the 5-bar-vs-predecessor
    // average needs 6 bars of history, so it is still null.
    expect(lookup("2026-01-06")?.overlap).toBeNull();
  });

  test("offline CHOP14: TR against previous close, window excludes entry day", () => {
    // 15 bars, closes flat at 100 except a jump before the window:
    // bar 1 closes 130, bars 2-15 are h=101/l=99/c=100. For entry
    // day 16 the CHOP window is bars 2-15; bar 2's TR reads bar 1's
    // close (max(2, |101-130|, |99-130|) = 31), the other 13 read 2.
    // sumTR = 57, range = 2, CHOP = 100*log10(57/2)/log10(14).
    const bars = [
      { day: "2026-01-01", h: 131, l: 129, c: 130 },
      ...Array.from({ length: 14 }, (_, i) => ({
        day: `2026-01-${String(2 + i).padStart(2, "0")}`,
        h: 101,
        l: 99,
        c: 100,
      })),
      { day: "2026-01-16", h: 500, l: 1, c: 250 },
    ];
    const lookup = makePrevDayGateLookup(bars);
    expect(lookup("2026-01-16")?.chop).toBeCloseTo(
      (100 * Math.log10(57 / 2)) / Math.log10(14),
    );
  });

  test("no segment-gap reset: gate rolls over a >16-day hole (offline caliber)", () => {
    const chop = Array.from({ length: 25 }, (_, i) => 100 + (i % 2));
    const lookup = makePrevDayGateLookup(daily(chop));
    expect(lookup("2026-01-25")?.er ?? 1).toBeLessThan(0.2);
    // Trend segment, then a 20-day gap: the first day after the gap
    // still reads the pre-gap completed bars (ER20 = 1), matching the
    // offline run, which has no warm-up reset.
    const trend = Array.from({ length: 22 }, (_, i) => ({
      day: `2026-01-${String(1 + i).padStart(2, "0")}`,
      h: 101 + i * 3,
      l: 99 + i * 3,
      c: 100 + i * 3,
    }));
    const afterGap = [
      ...trend,
      { day: "2026-02-11", h: 201, l: 199, c: 200 },
      { day: "2026-02-12", h: 204, l: 202, c: 203 },
    ];
    const gapLookup = makePrevDayGateLookup(afterGap);
    expect(gapLookup("2026-02-11")?.er).toBeCloseTo(1);
    expect(gateIsOpen(gapLookup("2026-02-11"), "combo")).toBe(true);
  });
});

describe("組合遮罩 (ER+CHOP+重疊) with 策略二", () => {
  const comboGate =
    (gate: GateValues | null) =>
    (_day: string): GateValues | null =>
      gate;
  const PASS: GateValues = { er: 0.35, chop: 42.5, overlap: 0.4 };

  test("all three pass: upward cross enters, gate values recorded", () => {
    const s = createErMaskedStrategyState(BAND_PREV, comboGate(PASS), 2, "combo");
    expect(applyErMaskedStrategyTick(s, tick(99))).toBe(false); // below MIN
    expect(applyErMaskedStrategyTick(s, tick(101))).toBe(true); // upward cross
    expect(s.base.open?.side).toBe("long");
    expect(s.base.open?.entryEr).toBeCloseTo(0.35);
    expect(s.base.open?.entryChop).toBeCloseTo(42.5);
    expect(s.base.open?.entryOverlap).toBeCloseTo(0.4);
    // Plain 策略二 exit still applies.
    expect(applyErMaskedStrategyTick(s, tick(112))).toBe(false); // above MAX
    expect(applyErMaskedStrategyTick(s, tick(110))).toBe(true); // cross down
    expect(s.base.open).toBeNull();
  });

  test("any failing or unknown leg blocks entry and consumes the cross", () => {
    const blocked: (GateValues | null)[] = [
      { er: 0.2, chop: 42.5, overlap: 0.4 }, // ER exactly 0.2
      { er: 0.35, chop: 50, overlap: 0.4 }, // CHOP exactly 50
      { er: 0.35, chop: 58.2, overlap: 0.4 }, // CHOP choppy
      { er: 0.35, chop: 42.5, overlap: 0.6 }, // overlap exactly 0.6
      { er: 0.35, chop: 42.5, overlap: 0.75 }, // overlap high
      { er: 0.35, chop: null, overlap: 0.4 }, // CHOP unknown
      { er: 0.35, chop: 42.5, overlap: null }, // overlap unknown
      { er: null, chop: 42.5, overlap: 0.4 }, // ER unknown
      null,
    ];
    for (const gate of blocked) {
      const s = createErMaskedStrategyState(BAND_PREV, comboGate(gate), 2, "combo");
      expect(applyErMaskedStrategyTick(s, tick(99))).toBe(false); // below MIN
      expect(applyErMaskedStrategyTick(s, tick(101))).toBe(false); // cross blocked
      expect(s.base.trades).toHaveLength(0);
      // Consumed: staying above MIN is not a fresh cross.
      expect(applyErMaskedStrategyTick(s, tick(102))).toBe(false);
      expect(s.base.trades).toHaveLength(0);
    }
  });

  test("single-ER mode ignores CHOP/overlap and does not record them", () => {
    const s = createErMaskedStrategyState(
      BAND_PREV,
      comboGate({ er: 0.35, chop: 90, overlap: 0.95 }),
      2,
      "er",
    );
    applyErMaskedStrategyTick(s, tick(99));
    expect(applyErMaskedStrategyTick(s, tick(101))).toBe(true);
    expect(s.base.open?.entryEr).toBeCloseTo(0.35);
    expect(s.base.open?.entryChop).toBeNull();
    expect(s.base.open?.entryOverlap).toBeNull();
  });

  test("gate closing while holding does not force-close", () => {
    const gates: Record<string, GateValues> = {
      "2026-01-05": PASS,
      "2026-01-06": { er: 0.05, chop: 80, overlap: 0.9 },
    };
    const s = createErMaskedStrategyState(
      BAND_PREV,
      (day) => gates[day] ?? null,
      2,
      "combo",
    );
    applyErMaskedStrategyTick(s, tick(99, "2026-01-05", 1000));
    applyErMaskedStrategyTick(s, tick(101, "2026-01-05", 1000)); // entry
    expect(s.base.open).not.toBeNull();
    expect(applyErMaskedStrategyTick(s, tick(101, "2026-01-06", 2000))).toBe(false);
    expect(s.base.open).not.toBeNull();
    expect(s.base.trades.every((t) => t.side === "long")).toBe(true);
  });

  test("a spent cross does not block a later same-day re-cross when the gate is open", () => {
    const s = createErMaskedStrategyState(BAND_PREV, comboGate(PASS), 2, "combo");
    applyErMaskedStrategyTick(s, tick(99));
    expect(applyErMaskedStrategyTick(s, tick(101))).toBe(true); // entry 1
    applyErMaskedStrategyTick(s, tick(112)); // above MAX
    expect(applyErMaskedStrategyTick(s, tick(110))).toBe(true); // exit
    // Dip below MIN and cross back up the same day: fresh cross,
    // gate still open, so it re-enters.
    applyErMaskedStrategyTick(s, tick(99));
    expect(applyErMaskedStrategyTick(s, tick(101))).toBe(true); // entry 2
    expect(s.base.trades).toHaveLength(2);
    expect(s.base.open?.entryPrice).toBe(101);
  });

  test("gateIsOpen boundary values", () => {
    expect(gateIsOpen(PASS, "combo")).toBe(true);
    expect(gateIsOpen(PASS, "er")).toBe(true);
    expect(gateIsOpen({ er: 0.21, chop: 49.9, overlap: 0.59 }, "combo")).toBe(true);
    expect(gateIsOpen({ er: 0.21, chop: 50, overlap: 0.59 }, "combo")).toBe(false);
    expect(gateIsOpen({ er: 0.21, chop: 49.9, overlap: 0.6 }, "combo")).toBe(false);
    expect(gateIsOpen({ er: 0.2, chop: 10, overlap: 0.1 }, "er")).toBe(false);
    expect(gateIsOpen(null, "er")).toBe(false);
    expect(gateIsOpen(null, "combo")).toBe(false);
  });
});
