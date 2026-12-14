// MA-breakout strategies (long only, max 1 contract, no pyramiding, no
// short). Two variants share the same simulator; only the entry/exit
// thresholds swap:
//   strategy 1: flat + price > MAX(MA5, MA10, MA20) buys 1 contract,
//               holding + price < MIN(MA5, MA10, MA20) closes it.
//   strategy 2: flat buys 1 contract only on an upward CROSS of
//               MIN(MA5, MA10, MA20): the previous tick was below its
//               MIN and this tick is above its MIN. Merely being above
//               MIN does not buy — after an exit inside the MIN..MAX
//               band, price must first dip below MIN and cross back
//               above it before re-entering. Holding closes only on a
//               downward CROSS of MAX: the previous tick was above its
//               MAX and this tick is below its MAX. Merely being below
//               MAX does not close — a position entered inside the
//               MIN..MAX band (or one that drops straight through the
//               band) stays open until price first trades above MAX
//               and then crosses back below it.
// Equality never triggers, and one tick cannot both enter and exit
// (or close and re-enter).
// MA values include the forming bar (its close = current tick price), the
// same calculation the chart's MA indicators use; the strategy runs whether
// or not the MA indicator lines are shown. No trades until MA20 has warmed
// up (19 completed bars in the current segment + the forming bar).
//
// The simulator is fed one tick at a time (backtest replay, and the
// server-side precompute behind live daily mode) or one bar close at a
// time (live intraday timeframes only, labeled 收盤模擬 in the UI), so
// trades appear exactly when their trigger tick / bar is reached —
// never from future data. State is O(1) per tick: only the last 19
// completed closes and their window sums are kept. This module lives
// in server/src so both the client and the precompute action share the
// exact same logic.

import {
  CHOP_THRESHOLD,
  ER_TREND_THRESHOLD,
  OVERLAP_THRESHOLD,
  type Bar,
} from "./indicators";

export type TradeSide = "long" | "short";
/** 1 = enter above MAX / exit below MIN; 2 = upward cross of MIN enters / downward cross of MAX exits. */
export type StrategyVariant = 1 | 2;

export interface Trade {
  id: number;
  entryTs: number;
  /** Trading day the entry tick/bar belongs to (night session = next day). */
  entryDay: string;
  entryPrice: number;
  /** Bar key (s) of the bucket containing the entry, for chart markers. */
  entryBucketS: number;
  /**
   * Entry trigger threshold at the entry tick: strategy 1 =
   * MAX(MA5,MA10,MA20), strategy 2 = MIN(...). Both variants are
   * long only, with or without the ER mask.
   */
  entryThreshold: number;
  /** Position direction. Always "long" (the ER mask never shorts). */
  side: TradeSide;
  /**
   * ER-masked trades only: the previous trading day's daily ER20 in
   * effect on the entry day (always > 0.2, the entry gate); null for
   * the unmasked strategies.
   */
  entryEr: number | null;
  /**
   * Combo-masked （策略二 ER+CHOP+重疊） trades only: the previous
   * trading day's daily CHOP14 (always < 50) and 5-bar overlap rate
   * (always < 0.6) in effect on the entry day; null otherwise.
   */
  entryChop: number | null;
  entryOverlap: number | null;
  exitTs: number | null;
  exitDay: string | null;
  exitPrice: number | null;
  exitBucketS: number | null;
  /**
   * Exit trigger threshold at the exit tick: strategy 1 =
   * MIN(MA5,MA10,MA20), strategy 2 = MAX(...).
   */
  exitThreshold: number | null;
  /** "signal" = MA threshold exit; null while the trade is open. The
   * ER mask never force-closes, so there is no mask exit reason. */
  exitReason: "signal" | null;
}

export interface StrategyState {
  /** Last up-to-19 completed bar closes in the current segment. */
  prevCloses: number[];
  sum4: number;
  sum9: number;
  sum19: number;
  /** Bucket (bar key) currently forming, null before the first tick. */
  bucketS: number | null;
  bucketDay: string;
  bucketClose: number;
  /**
   * Previous evaluated tick's price and MAX/MIN MA, for strategy 2's
   * crossing entries and exits. Null before the first warmed-up tick and cleared
   * whenever MA20 is not warmed up (warm-up / segment gap), so a cross
   * is never judged against a stale pre-gap tick. Updated on every
   * evaluated tick regardless of position or ER gate.
   */
  prevPrice: number | null;
  prevMaxMa: number | null;
  prevMinMa: number | null;
  trades: Trade[];
  open: Trade | null;
  nextId: number;
}

const dayMs = (day: string) =>
  Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));

// Same segment rule as the chart indicators: a gap of more than 16 calendar
// days between trading days (missing/corrupt history) resets warm-up instead
// of averaging across the hole.
const SEGMENT_GAP_MS = 16 * 86400000;

function recomputeSums(s: {
  prevCloses: number[];
  sum4: number;
  sum9: number;
  sum19: number;
}): void {
  const p = s.prevCloses;
  let sum19 = 0;
  let sum9 = 0;
  let sum4 = 0;
  for (let i = 0; i < p.length; i++) {
    const v = p[i] ?? 0;
    sum19 += v;
    if (i >= p.length - 9) sum9 += v;
    if (i >= p.length - 4) sum4 += v;
  }
  s.sum19 = sum19;
  s.sum9 = sum9;
  s.sum4 = sum4;
}

export function createStrategyState(prevCloses: number[] = []): StrategyState {
  const s: StrategyState = {
    prevCloses: prevCloses.slice(-19),
    sum4: 0,
    sum9: 0,
    sum19: 0,
    bucketS: null,
    bucketDay: "",
    bucketClose: 0,
    prevPrice: null,
    prevMaxMa: null,
    prevMinMa: null,
    trades: [],
    open: null,
    nextId: 1,
  };
  recomputeSums(s);
  return s;
}

/**
 * Completed closes to seed the simulator before the first replayed tick:
 * the tail of the last contiguous segment of history bars, or empty when
 * the first replayed day starts a new segment after a >16-day gap.
 */
export function prevClosesFromHistory(
  bars: Pick<Bar, "day" | "c">[],
  firstDay: string,
): number[] {
  if (bars.length === 0) return [];
  const last = bars[bars.length - 1];
  if (!last || dayMs(firstDay) - dayMs(last.day) > SEGMENT_GAP_MS) return [];
  let start = 0;
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1];
    const cur = bars[i];
    if (prev && cur && dayMs(cur.day) - dayMs(prev.day) > SEGMENT_GAP_MS) {
      start = i;
    }
  }
  return bars.slice(start).map((b) => b.c).slice(-19);
}

/**
 * Copy for batched playback: ticks are applied to the clone and only
 * committed when the batch succeeds, so a failed day load mid-batch cannot
 * leave the strategy ahead of the replay position.
 */
export function cloneStrategyState(s: StrategyState): StrategyState {
  const trades = [...s.trades];
  let open: Trade | null = null;
  if (s.open !== null) {
    open = { ...s.open };
    const idx = trades.length - 1;
    if (idx >= 0 && trades[idx] === s.open) trades[idx] = open;
  }
  return { ...s, prevCloses: [...s.prevCloses], trades, open };
}

export interface StrategyTick {
  ts: number;
  /** Trading day this tick belongs to. */
  day: string;
  price: number;
  /** Bar key (s) of the timeframe bucket containing this tick. */
  bucketS: number;
}

export interface MaValues {
  ma5: number;
  ma10: number;
  ma20: number;
}

/**
 * Bucket rollover + MA snapshot for one tick, shared by the plain and
 * the ER-masked simulators. Finalizes the previous forming bar's
 * close into the MA history before evaluating the tick, mirroring the
 * chart. Returns null until MA20 has warmed up (19 completed bars in
 * the current segment + the forming bar).
 */
function advanceBucket(s: StrategyState, tick: StrategyTick): MaValues | null {
  if (s.bucketS === null) {
    s.bucketS = tick.bucketS;
    s.bucketDay = tick.day;
  } else if (tick.bucketS !== s.bucketS) {
    if (dayMs(tick.day) - dayMs(s.bucketDay) > SEGMENT_GAP_MS) {
      s.prevCloses = [];
    } else {
      s.prevCloses.push(s.bucketClose);
      if (s.prevCloses.length > 19) {
        s.prevCloses.splice(0, s.prevCloses.length - 19);
      }
    }
    recomputeSums(s);
    s.bucketS = tick.bucketS;
    s.bucketDay = tick.day;
  }
  s.bucketClose = tick.price;

  if (s.prevCloses.length < 19) return null;
  return {
    ma5: (s.sum4 + tick.price) / 5,
    ma10: (s.sum9 + tick.price) / 10,
    ma20: (s.sum19 + tick.price) / 20,
  };
}

/**
 * Record this tick as the crossing reference for the next one. A null
 * MA snapshot (warm-up / segment gap) clears the reference instead.
 */
function recordPrevTick(
  s: StrategyState,
  tick: StrategyTick,
  mas: MaValues | null,
): void {
  if (!mas) {
    s.prevPrice = null;
    s.prevMaxMa = null;
    s.prevMinMa = null;
    return;
  }
  s.prevPrice = tick.price;
  s.prevMaxMa = Math.max(mas.ma5, mas.ma10, mas.ma20);
  s.prevMinMa = Math.min(mas.ma5, mas.ma10, mas.ma20);
}

function openTrade(
  s: StrategyState,
  tick: StrategyTick,
  side: TradeSide,
  threshold: number,
  gate: GateValues | null,
): Trade {
  const trade: Trade = {
    id: s.nextId++,
    entryTs: tick.ts,
    entryDay: tick.day,
    entryPrice: tick.price,
    entryBucketS: tick.bucketS,
    entryThreshold: threshold,
    side,
    entryEr: gate?.er ?? null,
    entryChop: gate?.chop ?? null,
    entryOverlap: gate?.overlap ?? null,
    exitTs: null,
    exitDay: null,
    exitPrice: null,
    exitBucketS: null,
    exitThreshold: null,
    exitReason: null,
  };
  s.trades.push(trade);
  s.open = trade;
  return trade;
}

function closeOpenTrade(
  s: StrategyState,
  tick: StrategyTick,
  threshold: number | null,
  reason: "signal",
): void {
  if (!s.open) return;
  s.open.exitTs = tick.ts;
  s.open.exitDay = tick.day;
  s.open.exitPrice = tick.price;
  s.open.exitBucketS = tick.bucketS;
  s.open.exitThreshold = threshold;
  s.open.exitReason = reason;
  s.open = null;
}

/**
 * Feed one tick. Returns true when a trade opened or closed on this tick.
 * Bucket rollover finalizes the previous forming bar's close into the MA
 * history before evaluating the tick, mirroring the chart.
 */
export function applyStrategyTick(
  s: StrategyState,
  tick: StrategyTick,
  variant: StrategyVariant = 1,
): boolean {
  const mas = advanceBucket(s, tick);
  // MA20 needs 19 completed closes + the forming bar; before that the
  // strategy does not trade.
  if (!mas) {
    recordPrevTick(s, tick, null);
    return false;
  }
  const maxMa = Math.max(mas.ma5, mas.ma10, mas.ma20);
  const minMa = Math.min(mas.ma5, mas.ma10, mas.ma20);
  // Strategy 1 enters above MAX and exits below MIN (both level
  // triggers). Strategy 2 is crossing-triggered on both sides: entry
  // needs the previous tick below its MIN and this tick above its MIN
  // (being above MIN alone never buys, so an exit inside the band is
  // not immediately re-bought), and exit needs the previous tick above
  // its MAX and this tick below its MAX. The entry tick itself never
  // also exits: only one branch runs per tick.
  let changed = false;
  if (s.open === null) {
    const entryThreshold = variant === 2 ? minMa : maxMa;
    const enter =
      variant === 2
        ? s.prevPrice !== null &&
          s.prevMinMa !== null &&
          s.prevPrice < s.prevMinMa &&
          tick.price > minMa
        : tick.price > maxMa;
    if (enter) {
      openTrade(s, tick, "long", entryThreshold, null);
      changed = true;
    }
  } else if (variant === 2) {
    if (
      s.prevPrice !== null &&
      s.prevMaxMa !== null &&
      s.prevPrice > s.prevMaxMa &&
      tick.price < maxMa
    ) {
      closeOpenTrade(s, tick, maxMa, "signal");
      changed = true;
    }
  } else if (tick.price < minMa) {
    closeOpenTrade(s, tick, minMa, "signal");
    changed = true;
  }
  recordPrevTick(s, tick, mas);
  return changed;
}

/**
 * Bar-close simulation (live intraday only): same logic at each bar's
 * close (entry/exit price = close, time = bar start). Tick-exact results
 * come from backtest replay.
 */
export function simulateBars(bars: Bar[], variant: StrategyVariant = 1): Trade[] {
  const s = createStrategyState();
  for (const bar of bars) {
    applyStrategyTick(
      s,
      { ts: bar.ts, day: bar.day, price: bar.c, bucketS: bar.s },
      variant,
    );
  }
  return s.trades;
}

// ---------------------------------------------------------------------------
// Masked strategies (ER遮罩過濾 / 組合遮罩）: strategy 1 or 2, long only,
// with an entry gate on the PREVIOUS trading day's confirmed daily
// indicators — the entry day itself never contributes, so the gate
// uses no forming-bar / future data and is constant within a trading
// day. Two mask modes:
//   "er"    (default, both variants): previous day's daily ER20
//           strictly above ER_TREND_THRESHOLD (0.2).
//   "combo" （策略二 only, user-selectable): ER20 > 0.2 AND daily
//           CHOP14 < CHOP_THRESHOLD (50) AND daily 5-bar overlap rate
//           < OVERLAP_THRESHOLD (0.6), all as of the previous trading
//           day. This triple was picked as the best of many compared
//           filter combinations, so it carries overfitting risk; the
//           UI labels it as such and the default stays single-ER.
// The gate values use the OFFLINE backtest definitions (see
// makePrevDayGateLookup), which differ from the chart's display
// indicators for overlap: the mask averages the last 5 completed
// daily bars' overlap with their predecessor over each bar's OWN
// range, while the display indicator averages 4 adjacent pairs
// inside the last 5 bars over the SMALLER bar's range. The UI labels
// the display caliber so the two are never confused.
// Once in, the position exits by the plain variant rules (strategy 1:
// tick < MIN closes; strategy 2: downward cross of MAX closes); the
// gate closing while holding does NOT force-close, and there is no
// short side. With the mask off the plain long-only strategies above
// are the comparison. Equality never opens the gate (ER exactly 0.2,
// CHOP exactly 50, or overlap exactly 0.6 all block entry), and a
// blocked strategy-2 upward cross is consumed — only that one cross
// is spent: price must dip below MIN and cross back up, and that new
// upward cross enters whenever the day's gate is open, including a
// later re-cross on the same day after an exit (a strategy-1 level
// entry, by contrast, fires on the first tick
// above MAX once a later day's gate opens). Max 1 contract, no
// pyramiding, one tick cannot both enter and exit — same as the
// plain strategies.

/** Which entry gate a masked simulator uses. */
export type MaskMode = "er" | "combo";

/**
 * Previous trading day's confirmed daily gate indicators for an entry
 * day, offline definitions (see makePrevDayGateLookup). Each value is
 * null when it cannot be computed yet (warm-up or an unknown day);
 * null blocks entry in the mode that reads it, exactly like a
 * failing value.
 */
export interface GateValues {
  /** Daily ER20 as of the previous trading day. */
  er: number | null;
  /** Daily CHOP14 as of the previous trading day (combo mode). */
  chop: number | null;
  /** Daily 5-bar overlap rate as of the previous trading day (combo). */
  overlap: number | null;
}

export type GateForDay = (day: string) => GateValues | null;

/**
 * Build the gate lookup from the full daily history: each trading day
 * maps to the ER20 / CHOP14 / overlap values computed from the
 * completed daily bars BEFORE it (the entry day itself never
 * contributes), using the offline backtest definitions exactly:
 *   ER20    = |close[-1] - close[-21]| / sum of the last 20
 *             |close diffs|, where close[-1] is the previous trading
 *             day's close and close[-21] is 20 trading days before it.
 *   CHOP14  = 100 * log10(sum TR14 / (maxH14 - minL14)) / log10(14)
 *             over the last 14 completed bars, TR against the
 *             previous close (the window's first bar reads the close
 *             before the window; only at the very start of history,
 *             with no previous close at all, does it fall back to
 *             H-L). Not clamped to 0..100, unlike the display index.
 *   overlap = mean over the last 5 completed bars of (overlap length
 *             with the preceding bar / the bar's OWN high-low range)
 *             — 5 bars each against its predecessor, so 6 bars of
 *             history. This is NOT the chart's display overlapRate
 *             (4 pairs inside 5 bars, divided by the smaller range),
 *             which reads systematically higher and blocked far more
 *             entries (gate open ~590 vs ~990 days over 2011-2026).
 * No segment-gap warm-up reset: the offline run rolls straight over
 * the imported daily series (which has no >16-day holes anyway).
 * Safe to build from bars that extend past the replay point — a
 * day's values never read its own or any later bar.
 */
export function makePrevDayGateLookup(
  dailyBars: Pick<Bar, "day" | "h" | "l" | "c">[],
): GateForDay {
  const gateByDay = new Map<string, GateValues>();
  for (let i = 1; i < dailyBars.length; i++) {
    const cur = dailyBars[i];
    if (!cur) continue;
    // Last completed bar before the entry day.
    const last = i - 1;
    let er: number | null = null;
    if (last >= 20) {
      let path = 0;
      for (let j = last - 19; j <= last; j++) {
        path += Math.abs((dailyBars[j]?.c ?? 0) - (dailyBars[j - 1]?.c ?? 0));
      }
      const net = Math.abs(
        (dailyBars[last]?.c ?? 0) - (dailyBars[last - 20]?.c ?? 0),
      );
      er = path > 0 ? net / path : 0;
    }
    let chop: number | null = null;
    if (last >= 13) {
      let sumTr = 0;
      let hh = -Infinity;
      let ll = Infinity;
      for (let j = last - 13; j <= last; j++) {
        const b = dailyBars[j];
        if (!b) continue;
        const prevClose = j > 0 ? dailyBars[j - 1]?.c : undefined;
        sumTr +=
          prevClose === undefined
            ? b.h - b.l
            : Math.max(b.h - b.l, Math.abs(b.h - prevClose), Math.abs(b.l - prevClose));
        if (b.h > hh) hh = b.h;
        if (b.l < ll) ll = b.l;
      }
      const range = hh - ll;
      if (range > 0 && sumTr > 0) {
        chop = (100 * Math.log10(sumTr / range)) / Math.log10(14);
      }
    }
    let overlap: number | null = null;
    if (last >= 5) {
      let sum = 0;
      for (let j = last - 4; j <= last; j++) {
        const a = dailyBars[j - 1];
        const b = dailyBars[j];
        if (!a || !b) continue;
        const shared = Math.max(0, Math.min(a.h, b.h) - Math.max(a.l, b.l));
        const ownRange = b.h - b.l;
        sum +=
          ownRange > 0
            ? shared / ownRange
            : a.h === b.h && a.l === b.l
              ? 1
              : 0;
      }
      overlap = sum / 5;
    }
    gateByDay.set(cur.day, { er, chop, overlap });
  }
  return (day: string): GateValues | null => gateByDay.get(day) ?? null;
}

/** Whether the day's gate values allow an entry under the mask mode. */
export function gateIsOpen(gate: GateValues | null, mode: MaskMode): boolean {
  if (gate === null || gate.er === null || gate.er <= ER_TREND_THRESHOLD) {
    return false;
  }
  if (mode === "er") return true;
  return (
    gate.chop !== null &&
    gate.chop < CHOP_THRESHOLD &&
    gate.overlap !== null &&
    gate.overlap < OVERLAP_THRESHOLD
  );
}

export interface ErMaskedStrategyState {
  /** MA machinery + trades, shared with the plain simulator. */
  base: StrategyState;
  gateForDay: GateForDay;
  /** Which strategy's thresholds trade behind the gate. */
  variant: StrategyVariant;
  /** "er" = single-ER gate; "combo" = ER+CHOP+overlap (策略二 only). */
  mode: MaskMode;
  /** Trading day the cached gate values belong to (null before tick 1). */
  gateDay: string | null;
  /** Previous trading day's gate values for gateDay (null = closed). */
  gate: GateValues | null;
}

export function createErMaskedStrategyState(
  prevCloses: number[] = [],
  gateForDay: GateForDay,
  variant: StrategyVariant = 1,
  mode: MaskMode = "er",
): ErMaskedStrategyState {
  return {
    base: createStrategyState(prevCloses),
    gateForDay,
    variant,
    mode,
    gateDay: null,
    gate: null,
  };
}

/** Copy for batched playback, same contract as cloneStrategyState. */
export function cloneErMaskedStrategyState(
  s: ErMaskedStrategyState,
): ErMaskedStrategyState {
  return { ...s, base: cloneStrategyState(s.base) };
}

/**
 * Feed one tick to the masked strategy. Returns true when a trade
 * opened or closed on this tick. Entries need the day's gate open
 * (previous trading day's daily indicators, per the mask mode) on top
 * of the variant's entry trigger; exits ignore the gate entirely.
 */
export function applyErMaskedStrategyTick(
  s: ErMaskedStrategyState,
  tick: StrategyTick,
): boolean {
  const base = s.base;
  const mas = advanceBucket(base, tick);
  // The gate is per trading day (previous day's confirmed daily
  // indicators), so it is resolved once when the trading day rolls over.
  if (s.gateDay !== tick.day) {
    s.gateDay = tick.day;
    s.gate = s.gateForDay(tick.day);
  }
  if (!mas) {
    recordPrevTick(base, tick, null);
    return false;
  }
  const maxMa = Math.max(mas.ma5, mas.ma10, mas.ma20);
  const minMa = Math.min(mas.ma5, mas.ma10, mas.ma20);
  let changed = false;
  if (base.open === null) {
    const enter =
      s.variant === 2
        ? base.prevPrice !== null &&
          base.prevMinMa !== null &&
          base.prevPrice < base.prevMinMa &&
          tick.price > minMa
        : tick.price > maxMa;
    if (gateIsOpen(s.gate, s.mode) && enter) {
      openTrade(
        base,
        tick,
        "long",
        s.variant === 2 ? minMa : maxMa,
        // Record only the values the mode actually gated on: combo
        // trades carry all three, single-ER trades leave CHOP/overlap
        // null so the list never implies they were checked.
        s.mode === "combo"
          ? s.gate
          : { er: s.gate?.er ?? null, chop: null, overlap: null },
      );
      changed = true;
    }
  } else if (s.variant === 2) {
    // Exit by the plain rule even if the gate has closed since entry:
    // downward cross of MAX only, never a gate forced close.
    if (
      base.prevPrice !== null &&
      base.prevMaxMa !== null &&
      base.prevPrice > base.prevMaxMa &&
      tick.price < maxMa
    ) {
      closeOpenTrade(base, tick, maxMa, "signal");
      changed = true;
    }
  } else if (tick.price < minMa) {
    closeOpenTrade(base, tick, minMa, "signal");
    changed = true;
  }
  recordPrevTick(base, tick, mas);
  return changed;
}

/** Bar-close simulation of the masked strategy (live intraday only). */
export function simulateBarsErMasked(
  bars: Bar[],
  gateForDay: GateForDay,
  variant: StrategyVariant = 1,
  mode: MaskMode = "er",
): Trade[] {
  const s = createErMaskedStrategyState([], gateForDay, variant, mode);
  for (const bar of bars) {
    applyErMaskedStrategyTick(s, {
      ts: bar.ts,
      day: bar.day,
      price: bar.c,
      bucketS: bar.s,
    });
  }
  return s.base.trades;
}

export interface StrategySummary {
  closedCount: number;
  wins: number;
  /** Win rate 0-100 over closed trades, null when none closed yet. */
  winRate: number | null;
  realizedPnl: number;
  /** Open position floating P&L at current price (0 when flat). */
  floatingPnl: number;
  /** Realized + floating, in points. */
  totalPnl: number;
  avgPnl: number | null;
  maxWin: number | null;
  maxLoss: number | null;
  /** Max peak-to-trough drawdown of the closed-trade cumulative curve. */
  maxDrawdown: number;
  openTrade: Trade | null;
}

export function summarizeTrades(
  trades: Trade[],
  currentPrice: number | null,
): StrategySummary {
  let closedCount = 0;
  let wins = 0;
  let realizedPnl = 0;
  let maxWin: number | null = null;
  let maxLoss: number | null = null;
  let cum = 0;
  let peak = 0;
  let maxDrawdown = 0;
  let openTrade: Trade | null = null;
  for (const t of trades) {
    if (t.exitPrice === null) {
      openTrade = t;
      continue;
    }
    const pnl = (t.exitPrice - t.entryPrice) * (t.side === "short" ? -1 : 1);
    closedCount++;
    if (pnl > 0) wins++;
    realizedPnl += pnl;
    if (maxWin === null || pnl > maxWin) maxWin = pnl;
    if (maxLoss === null || pnl < maxLoss) maxLoss = pnl;
    cum += pnl;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDrawdown) maxDrawdown = peak - cum;
  }
  const floatingPnl =
    openTrade !== null && currentPrice !== null
      ? (currentPrice - openTrade.entryPrice) * (openTrade.side === "short" ? -1 : 1)
      : 0;
  return {
    closedCount,
    wins,
    winRate: closedCount > 0 ? (wins / closedCount) * 100 : null,
    realizedPnl,
    floatingPnl,
    totalPnl: realizedPnl + floatingPnl,
    avgPnl: closedCount > 0 ? realizedPnl / closedCount : null,
    maxWin,
    maxLoss,
    maxDrawdown,
    openTrade,
  };
}
