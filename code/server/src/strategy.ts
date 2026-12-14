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

import { ER_TREND_THRESHOLD, efficiencyRatio, type Bar } from "./indicators";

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
  entryEr: number | null,
): Trade {
  const trade: Trade = {
    id: s.nextId++,
    entryTs: tick.ts,
    entryDay: tick.day,
    entryPrice: tick.price,
    entryBucketS: tick.bucketS,
    entryThreshold: threshold,
    side,
    entryEr,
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
// ER-masked strategies (ER遮罩過濾): strategy 1 or 2, long only, with an
// entry gate on the daily Kaufman efficiency ratio ER20. An entry tick
// is allowed only when the PREVIOUS trading day's confirmed daily ER20
// is strictly above ER_TREND_THRESHOLD (0.2) — the entry day itself
// never contributes, so the gate uses no forming-bar / future data and
// is constant within a trading day. Once in, the position exits by the
// plain variant rules (strategy 1: tick < MIN closes; strategy 2:
// downward cross of MAX closes); ER falling back to <= 0.2 while
// holding does NOT force-close, and there is no short side. With the
// gate off the plain long-only strategies above are the comparison.
// Equality never triggers: ER exactly 0.2 blocks entry, and a blocked
// strategy-2 upward cross is consumed — price must dip below MIN and
// cross back on a day whose gate is open before it can enter (a
// strategy-1 level entry, by contrast, fires on the first tick above
// MAX once a later day's gate opens). Max 1 contract, no pyramiding,
// one tick cannot both enter and exit — same as the plain strategies.

/**
 * Previous trading day's confirmed daily ER20 for an entry day, or
 * null when it cannot be computed yet (fewer than 21 daily closes up
 * to the previous day, a >16-day segment gap, or an unknown day).
 * Null blocks entry, exactly like ER <= 0.2.
 */
export type ErForDay = (day: string) => number | null;

/**
 * Build the ER gate lookup from the full daily history: each trading
 * day maps to the ER20 of the previous trading day (computed from
 * daily closes through that previous day only, segment gaps > 16
 * calendar days reset the warm-up like the chart indicators). Safe to
 * build from bars that extend past the replay point — a day's value
 * never reads its own or any later close.
 */
export function makePrevDayErLookup(
  dailyBars: Pick<Bar, "day" | "c">[],
): ErForDay {
  // ER20 as of each daily bar, computed once per contiguous segment
  // (a >16-day gap resets warm-up, like the chart indicators).
  const erAt: (number | null)[] = new Array(dailyBars.length).fill(null);
  let segmentStart = 0;
  const flushSegment = (endExclusive: number) => {
    const closes = dailyBars.slice(segmentStart, endExclusive).map((b) => b.c);
    const er = efficiencyRatio(closes, 20);
    for (let j = 0; j < er.length; j++) {
      erAt[segmentStart + j] = er[j] ?? null;
    }
  };
  for (let i = 1; i < dailyBars.length; i++) {
    const prev = dailyBars[i - 1];
    const cur = dailyBars[i];
    if (prev && cur && dayMs(cur.day) - dayMs(prev.day) > SEGMENT_GAP_MS) {
      flushSegment(i);
      segmentStart = i;
    }
  }
  flushSegment(dailyBars.length);
  const erByDay = new Map<string, number | null>();
  for (let i = 1; i < dailyBars.length; i++) {
    const prev = dailyBars[i - 1];
    const cur = dailyBars[i];
    if (!prev || !cur) continue;
    // A segment gap before the entry day closes the gate (the MA
    // warm-up resets there too), even if the pre-gap ER was > 0.2.
    const gap = dayMs(cur.day) - dayMs(prev.day) > SEGMENT_GAP_MS;
    erByDay.set(cur.day, gap ? null : (erAt[i - 1] ?? null));
  }
  return (day: string): number | null => erByDay.get(day) ?? null;
}

export interface ErMaskedStrategyState {
  /** MA machinery + trades, shared with the plain simulator. */
  base: StrategyState;
  erForDay: ErForDay;
  /** Which strategy's thresholds trade behind the ER gate. */
  variant: StrategyVariant;
  /** Trading day the cached gate value belongs to (null before tick 1). */
  erDay: string | null;
  /** Previous trading day's daily ER20 for erDay (null = gate closed). */
  entryEr: number | null;
}

export function createErMaskedStrategyState(
  prevCloses: number[] = [],
  erForDay: ErForDay,
  variant: StrategyVariant = 1,
): ErMaskedStrategyState {
  return {
    base: createStrategyState(prevCloses),
    erForDay,
    variant,
    erDay: null,
    entryEr: null,
  };
}

/** Copy for batched playback, same contract as cloneStrategyState. */
export function cloneErMaskedStrategyState(
  s: ErMaskedStrategyState,
): ErMaskedStrategyState {
  return { ...s, base: cloneStrategyState(s.base) };
}

/**
 * Feed one tick to the ER-masked strategy. Returns true when a trade
 * opened or closed on this tick. Entries need the day's ER gate open
 * (previous trading day's daily ER20 > 0.2) on top of the variant's
 * entry trigger; exits ignore ER entirely.
 */
export function applyErMaskedStrategyTick(
  s: ErMaskedStrategyState,
  tick: StrategyTick,
): boolean {
  const base = s.base;
  const mas = advanceBucket(base, tick);
  // The gate is per trading day (previous day's confirmed ER20), so it
  // is resolved once when the trading day rolls over.
  if (s.erDay !== tick.day) {
    s.erDay = tick.day;
    s.entryEr = s.erForDay(tick.day);
  }
  if (!mas) {
    recordPrevTick(base, tick, null);
    return false;
  }
  const maxMa = Math.max(mas.ma5, mas.ma10, mas.ma20);
  const minMa = Math.min(mas.ma5, mas.ma10, mas.ma20);
  let changed = false;
  if (base.open === null) {
    const gateOpen = s.entryEr !== null && s.entryEr > ER_TREND_THRESHOLD;
    const enter =
      s.variant === 2
        ? base.prevPrice !== null &&
          base.prevMinMa !== null &&
          base.prevPrice < base.prevMinMa &&
          tick.price > minMa
        : tick.price > maxMa;
    if (gateOpen && enter) {
      openTrade(
        base,
        tick,
        "long",
        s.variant === 2 ? minMa : maxMa,
        s.entryEr,
      );
      changed = true;
    }
  } else if (s.variant === 2) {
    // Exit by the plain rule even if ER has fallen to <= 0.2 since
    // entry: downward cross of MAX only, never an ER forced close.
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

/** Bar-close simulation of the ER-masked strategy (live intraday only). */
export function simulateBarsErMasked(
  bars: Bar[],
  erForDay: ErForDay,
  variant: StrategyVariant = 1,
): Trade[] {
  const s = createErMaskedStrategyState([], erForDay, variant);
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
