// MA-breakout strategy (long only, max 1 contract, no pyramiding, no short):
//   flat:    first tick with price > MAX(MA5, MA10, MA20) buys 1 contract
//   holding: first tick with price < MIN(MA5, MA10, MA20) closes it
// Equality never triggers, and one tick cannot both close and re-enter.
// MA values include the forming bar (its close = current tick price), the
// same calculation the chart's MA indicators use; the strategy runs whether
// or not the MA indicator lines are shown. No trades until MA20 has warmed
// up (19 completed bars in the current segment + the forming bar).
//
// The simulator is fed one tick at a time (backtest replay) or one bar close
// at a time (live mode), so trades appear exactly when their trigger tick /
// bar is reached — never from future data. State is O(1) per tick: only the
// last 19 completed closes and their window sums are kept.

import type { Bar } from "./indicators";

export type TradeSide = "long" | "short";
/** Daily-fractal mask color in effect on a trade's entry day. */
export type MaskColor = "pink" | "green";

export interface Trade {
  id: number;
  entryTs: number;
  /** Trading day the entry tick/bar belongs to (night session = next day). */
  entryDay: string;
  entryPrice: number;
  /** Bar key (s) of the bucket containing the entry, for chart markers. */
  entryBucketS: number;
  /**
   * Entry trigger threshold at the entry tick: MAX(MA5,MA10,MA20) for a
   * long entry, MIN(MA5,MA10,MA20) for a short entry.
   */
  entryThreshold: number;
  /** Position direction. Strategy 1 unfiltered is always "long". */
  side: TradeSide;
  /**
   * Mask color in effect on the entry day (masked strategy only; null
   * for the unfiltered strategy 1). Pink-zone trades are long, green-
   * zone trades are short.
   */
  maskColor: MaskColor | null;
  exitTs: number | null;
  exitDay: string | null;
  exitPrice: number | null;
  exitBucketS: number | null;
  /**
   * Exit trigger threshold at the exit tick: MIN(MA5,MA10,MA20) for a
   * long exit, MAX(MA5,MA10,MA20) for a short exit; null when the exit
   * was a mask-flip forced close (no MA threshold applies).
   */
  exitThreshold: number | null;
  /** "signal" = MA threshold exit; "maskFlip" = forced close at a mask
   * color change day's open; null while the trade is open. */
  exitReason: "signal" | "maskFlip" | null;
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
 * the mask-filtered simulators. Finalizes the previous forming bar's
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

function openTrade(
  s: StrategyState,
  tick: StrategyTick,
  side: TradeSide,
  threshold: number,
  maskColor: MaskColor | null,
): Trade {
  const trade: Trade = {
    id: s.nextId++,
    entryTs: tick.ts,
    entryDay: tick.day,
    entryPrice: tick.price,
    entryBucketS: tick.bucketS,
    entryThreshold: threshold,
    side,
    maskColor,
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
  reason: "signal" | "maskFlip",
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
export function applyStrategyTick(s: StrategyState, tick: StrategyTick): boolean {
  const mas = advanceBucket(s, tick);
  // MA20 needs 19 completed closes + the forming bar; before that the
  // strategy does not trade.
  if (!mas) return false;
  const { ma5, ma10, ma20 } = mas;

  if (s.open === null) {
    const threshold = Math.max(ma5, ma10, ma20);
    if (tick.price > threshold) {
      openTrade(s, tick, "long", threshold, null);
      return true;
    }
    return false;
  }

  const threshold = Math.min(ma5, ma10, ma20);
  if (tick.price < threshold) {
    closeOpenTrade(s, tick, threshold, "signal");
    return true;
  }
  return false;
}

/**
 * Live-mode simulation: the same logic applied bar by bar at each bar's
 * close (entry/exit price = close, time = bar start). Tick-exact results
 * come from backtest replay.
 */
export function simulateBars(bars: Bar[]): Trade[] {
  const s = createStrategyState();
  for (const bar of bars) {
    applyStrategyTick(s, { ts: bar.ts, day: bar.day, price: bar.c, bucketS: bar.s });
  }
  return s.trades;
}

// ---------------------------------------------------------------------------
// Mask-filtered strategy 1 （遮罩過濾）: strategy 1 gated by the daily-
// fractal mask （日K分型遮罩）. The mask is per trading day and takes
// effect the trading day after its fractal confirms (the caller resolves
// colors with computeDailyFractalMaskSegments / dailyFractalMaskAt, so
// only already-confirmed fractals ever decide a day's color — no future
// data):
//   pink zone (after a bottom fractal): long only — tick > MAX(MA5,
//     MA10, MA20) buys, tick < MIN(...) closes, exactly strategy 1.
//   green zone (after a top fractal): short only — the mirror: tick <
//     MIN(...) shorts, tick > MAX(...) covers.
//   no mask: no trading at all.
// On the first tick of a trading day whose mask no longer allows the
// open position's direction (color flip, or mask gone), the position is
// force-closed at that tick ("maskFlip"); that same tick never opens
// the new direction — the next tick is the earliest possible entry.
// Within one color, entries/exits follow the MA rules above. Max 1
// contract, no pyramiding, equality never triggers, one tick cannot
// both close and re-enter — same as strategy 1.

/** Mask color for a trading day, or null when the day has no mask. */
export type MaskColorForDay = (day: string) => MaskColor | null;

export interface MaskedStrategyState {
  /** MA machinery + trades, shared with the plain simulator. */
  base: StrategyState;
  maskColorForDay: MaskColorForDay;
  /** Trading day the mask was last enforced for (null before tick 1). */
  maskDay: string | null;
  /** Mask color in effect for maskDay. */
  maskColor: MaskColor | null;
}

export function createMaskedStrategyState(
  prevCloses: number[] = [],
  maskColorForDay: MaskColorForDay,
): MaskedStrategyState {
  return {
    base: createStrategyState(prevCloses),
    maskColorForDay,
    maskDay: null,
    maskColor: null,
  };
}

/** Copy for batched playback, same contract as cloneStrategyState. */
export function cloneMaskedStrategyState(s: MaskedStrategyState): MaskedStrategyState {
  return { ...s, base: cloneStrategyState(s.base) };
}

/**
 * Feed one tick to the mask-filtered strategy. Returns true when a
 * trade opened or closed on this tick (including a mask-flip forced
 * close at a day's first tick).
 */
export function applyMaskedStrategyTick(
  s: MaskedStrategyState,
  tick: StrategyTick,
): boolean {
  const base = s.base;
  const mas = advanceBucket(base, tick);
  let changed = false;
  let justForceClosed = false;

  // Mask enforcement at the day's first tick: the mask is a per-day
  // state, so a color change is only ever observed when the trading
  // day rolls over. A position whose direction the new day's mask does
  // not allow is force-closed at this tick's price, and this tick may
  // not open the opposite direction (no same-tick reversal).
  if (s.maskDay !== tick.day) {
    s.maskDay = tick.day;
    s.maskColor = s.maskColorForDay(tick.day);
    if (base.open) {
      const allowed: TradeSide | null =
        s.maskColor === "pink" ? "long" : s.maskColor === "green" ? "short" : null;
      if (base.open.side !== allowed) {
        closeOpenTrade(base, tick, null, "maskFlip");
        changed = true;
        justForceClosed = true;
      }
    }
  }

  if (!mas || justForceClosed) return changed;
  const maxMa = Math.max(mas.ma5, mas.ma10, mas.ma20);
  const minMa = Math.min(mas.ma5, mas.ma10, mas.ma20);

  if (base.open === null) {
    if (s.maskColor === "pink" && tick.price > maxMa) {
      openTrade(base, tick, "long", maxMa, "pink");
      return true;
    }
    if (s.maskColor === "green" && tick.price < minMa) {
      openTrade(base, tick, "short", minMa, "green");
      return true;
    }
    return changed;
  }

  if (base.open.side === "long" && tick.price < minMa) {
    closeOpenTrade(base, tick, minMa, "signal");
    return true;
  }
  if (base.open.side === "short" && tick.price > maxMa) {
    closeOpenTrade(base, tick, maxMa, "signal");
    return true;
  }
  return changed;
}

/** Live-mode bar-close simulation of the mask-filtered strategy. */
export function simulateBarsMasked(
  bars: Bar[],
  maskColorForDay: MaskColorForDay,
): Trade[] {
  const s = createMaskedStrategyState([], maskColorForDay);
  for (const bar of bars) {
    applyMaskedStrategyTick(s, {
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

export interface MaskedSummary {
  /** Pink-zone long trades only. */
  pinkLong: StrategySummary;
  /** Green-zone short trades only. */
  greenShort: StrategySummary;
  /** All masked trades together (chronological drawdown). */
  total: StrategySummary;
}

/**
 * Split summary for the mask-filtered strategy: pink-zone longs and
 * green-zone shorts are summarized separately (each group's drawdown
 * runs over its own cumulative curve), plus the combined total. The
 * three groups partition the trade list, so their closed counts and
 * realized P&Ls add up to the total's.
 */
export function summarizeMaskedTrades(
  trades: Trade[],
  currentPrice: number | null,
): MaskedSummary {
  return {
    pinkLong: summarizeTrades(
      trades.filter((t) => t.maskColor === "pink"),
      currentPrice,
    ),
    greenShort: summarizeTrades(
      trades.filter((t) => t.maskColor === "green"),
      currentPrice,
    ),
    total: summarizeTrades(trades, currentPrice),
  };
}

