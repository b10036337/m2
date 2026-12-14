// Technical indicators computed client-side from loaded bars (which include
// up to ~1,000 warm-up bars before the display window so EMA-based values
// converge). Exactly the requested set: MA5/10/20, MAX(MA5,MA10,MA20),
// MIN(MA5,MA10,MA20), MAX(MA5,MA10), MIN(MA5,MA10), Bollinger(20,2),
// KD(9,3,3), RSI(14), MACD(12,26,9),
// VuManChu Swing (Range Filter), the user's custom top/bottom
// fractals （頂/底分型）: a temporary-extreme state machine on raw bars
// (no inclusion merging), and the daily-fractal background masks
// （日K分型遮罩 / 日K星號分型遮罩） derived from confirmed daily fractals.

export interface Bar {
  s: number;
  day: string;
  ts: number;
  contract: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export type Series = (number | null)[];

export function sma(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i] ?? 0;
    if (i >= period) sum -= values[i - period] ?? 0;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function ema(values: (number | null)[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  const k = 2 / (period + 1);
  let prev: number | null = null;
  let seedSum = 0;
  let seedCount = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || v === undefined) continue;
    if (prev === null) {
      seedSum += v;
      seedCount++;
      if (seedCount === period) {
        prev = seedSum / period;
        out[i] = prev;
      }
    } else {
      prev = v * k + prev * (1 - k);
      out[i] = prev;
    }
  }
  return out;
}

export interface Bollinger {
  mid: Series;
  upper: Series;
  lower: Series;
}

export function bollinger(closes: number[], period = 20, mult = 2): Bollinger {
  const mid = sma(closes, period);
  const upper: Series = new Array(closes.length).fill(null);
  const lower: Series = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i++) {
    const m = mid[i];
    if (m === null || m === undefined) continue;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const d = (closes[j] ?? 0) - m;
      sq += d * d;
    }
    const sd = Math.sqrt(sq / period); // population stdev (TradingView style)
    upper[i] = m + mult * sd;
    lower[i] = m - mult * sd;
  }
  return { mid, upper, lower };
}

export interface Kd {
  k: Series;
  d: Series;
}

export function kd(bars: Bar[], period = 9): Kd {
  const k: Series = new Array(bars.length).fill(null);
  const d: Series = new Array(bars.length).fill(null);
  let prevK = 50;
  let prevD = 50;
  for (let i = 0; i < bars.length; i++) {
    if (i < period - 1) continue;
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = i - period + 1; j <= i; j++) {
      const b = bars[j];
      if (!b) continue;
      if (b.h > hh) hh = b.h;
      if (b.l < ll) ll = b.l;
    }
    const close = bars[i]?.c ?? 0;
    const rsv = hh === ll ? 50 : ((close - ll) / (hh - ll)) * 100;
    prevK = (2 / 3) * prevK + (1 / 3) * rsv;
    prevD = (2 / 3) * prevD + (1 / 3) * prevK;
    k[i] = prevK;
    d[i] = prevD;
  }
  return { k, d };
}

export function rsi(closes: number[], period = 14): Series {
  const out: Series = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    if (diff > 0) gain += diff;
    else loss -= diff;
  }
  gain /= period;
  loss /= period;
  out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < closes.length; i++) {
    const diff = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    gain = (gain * (period - 1) + Math.max(diff, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-diff, 0)) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

export interface Macd {
  dif: Series;
  dea: Series;
  hist: Series;
}

export function macd(closes: number[], fast = 12, slow = 26, signal = 9): Macd {
  const emaFast = ema(closes, fast);
  const emaSlow = ema(closes, slow);
  const dif: Series = closes.map((_, i) => {
    const f = emaFast[i];
    const s = emaSlow[i];
    return f !== null && f !== undefined && s !== null && s !== undefined ? f - s : null;
  });
  const dea = ema(dif, signal);
  const hist: Series = closes.map((_, i) => {
    const d0 = dif[i];
    const d1 = dea[i];
    return d0 !== null && d0 !== undefined && d1 !== null && d1 !== undefined
      ? (d0 - d1) * 2
      : null;
  });
  return { dif, dea, hist };
}

export interface VuManChu {
  filter: Series;
  upper: Series;
  lower: Series;
  /** 1 = filter rising, -1 = falling, 0 = flat (per bar) */
  direction: number[];
  /** bar indices with Buy / Sell swing labels */
  buys: Set<number>;
  sells: Set<number>;
}

// VuManChu Swing = DonovanWall Range Filter on close:
//   smrng = EMA(EMA(|close - close[1]|, per), 2*per-1) * mult  (per=100, mult=3)
//   filter only moves when price exits filter ± smrng.
// Buy label when close crosses above the filter, Sell when it crosses below.
export function vuManChuSwing(closes: number[], per = 100, mult = 3.0): VuManChu {
  const n = closes.length;
  const absDiff: (number | null)[] = closes.map((c, i) =>
    i === 0 ? null : Math.abs(c - (closes[i - 1] ?? c)),
  );
  const smooth1 = ema(absDiff, per);
  const smooth2 = ema(smooth1, 2 * per - 1);
  const filter: Series = new Array(n).fill(null);
  const upper: Series = new Array(n).fill(null);
  const lower: Series = new Array(n).fill(null);
  const direction: number[] = new Array(n).fill(0);
  const buys = new Set<number>();
  const sells = new Set<number>();
  let filt: number | null = null;
  let prevCloseAbove: boolean | null = null;
  for (let i = 0; i < n; i++) {
    const smrngRaw = smooth2[i];
    const close = closes[i] ?? 0;
    if (smrngRaw === null || smrngRaw === undefined) continue;
    const smrng = smrngRaw * mult;
    const prevFilt = filt;
    if (filt === null) {
      filt = close;
    } else if (close > filt + smrng) {
      filt = close - smrng;
    } else if (close < filt - smrng) {
      filt = close + smrng;
    }
    filter[i] = filt;
    upper[i] = filt + smrng;
    lower[i] = filt - smrng;
    direction[i] =
      prevFilt === null || filt === prevFilt ? 0 : filt > prevFilt ? 1 : -1;
    const above = close > filt;
    const below = close < filt;
    if (prevCloseAbove === false && above) buys.add(i);
    if (prevCloseAbove === true && below) sells.add(i);
    if (above) prevCloseAbove = true;
    else if (below) prevCloseAbove = false;
  }
  return { filter, upper, lower, direction, buys, sells };
}

export interface Fractal {
  kind: "top" | "bottom";
  /** Raw bar index of the retained extreme bar; the marker is drawn
   * centered on this bar. After an overlap merge (see computeFractals)
   * this is the more extreme constituent's bar (bottom: lower low;
   * top: higher high; equal extremes keep the earlier constituent). */
  index: number;
  /** Extreme price: the retained bar's high (top) / low (bottom). */
  price: number;
  /** Raw bar index whose close confirmed the fractal: the first later bar
   * to break the candidate's 前L (top) / 前H (bottom) before the extreme
   * side broke. At formation 前L/前H is the low/high of the bar before
   * the candidate; after an extreme-breaking replacement it is set by
   * the scan-back rule documented on computeFractals (never the
   * candidate's own low/high). After an overlap merge this is the
   * merged range's rightmost bar (the last constituent's confirming
   * bar), so confirmation time is the merged confirmation. */
  confirmIndex: number;
  /** Leftmost bar of the fractal's range: the bar before the extreme
   * bar (index - 1) for a single fractal; the minimum over constituents
   * after an overlap merge. */
  rangeLeftIndex: number;
  /** Rightmost bar of the fractal's range: the confirming bar; the
   * maximum over constituents after an overlap merge. Always equals
   * confirmIndex. */
  rangeRightIndex: number;
  /** How many raw confirmed fractals were merged into this one by the
   * overlap rule (1 = unmerged). */
  mergedCount: number;
  /** 涵蓋量：total volume of bars index..confirmIndex inclusive (from the
   * final temporary-extreme bar through the confirming bar). After an
   * overlap merge it is the sum of the constituents' covered volumes. */
  volume: number;
  /** Number of bars whose volume is summed in `volume`:
   * confirmIndex - index + 1 for a single fractal; the sum of the
   * constituents' bar counts after an overlap merge. */
  barCount: number;
  /** Previous fractal of the same kind in the merged sequence (by
   * merged confirmation order): its retained extreme bar index /
   * extreme price / summed covered volume, or nulls for the first of
   * its kind. */
  prevIndex: number | null;
  prevPrice: number | null;
  prevVolume: number | null;
  /** 量價記號：true when covered volume exceeds the previous same-kind
   * merged fractal's AND the extreme is more extreme (bottom lower /
   * top higher). Equality on either side does not mark; the first of
   * its kind is never marked. */
  marked: boolean;
}

interface TemporaryExtreme {
  index: number;
  /** Extreme threshold: the candidate bar's high (top) / low (bottom).
   * Breaking it replaces the candidate with the breaking bar. */
  extreme: number;
  /** Confirmation threshold: 前L for a top, 前H for a bottom. At
   * formation it is the low/high of the bar before the candidate;
   * after an extreme-breaking replacement it follows the scan-back
   * rule on computeFractals. Breaking it — while the extreme is
   * still unbroken — confirms the fractal. */
  confirmThreshold: number;
}

// User-defined top/bottom fractals （頂/底分型）, a temporary-extreme state
// machine over raw bars (no inclusion merging, no fixed 3-bar window):
//
// Top: a bar with H > previous H and L > previous L becomes the
// temporary top. It remembers two thresholds: its own H (the extreme)
// and 前L — the low of the bar before it (the confirmation threshold).
// Scanning later bars, if some bar's L < 前L before any bar's H breaks
// the temporary top's H, the temporary top is confirmed as a top
// fractal; merely breaking the temporary top's own L does not confirm
// it. If a bar's H > temporary top's H comes first, that bar becomes
// the new temporary top (whether or not it itself satisfies the
// formation condition against its predecessor) and the old candidate
// is discarded unmarked. The new 前L is set as follows: if the new
// temporary top's L >= the previous bar's L, 前L is the previous
// bar's L; but if its L < the previous bar's L (the replacement bar
// already traded below that L, so it cannot serve as the threshold),
// scan backwards from the previous bar for the first bar whose L is
// strictly below the new temporary top's L and use that bar's L as
// 前L. The scan goes back at most to the previous confirmed top
// fractal's confirming bar (inclusive); if no such bar exists down to
// that bar — or down to the start of the data when there is no
// previous top — the new temporary top is abandoned outright: the
// candidate is cleared unmarked and the search for the next temporary
// top resumes with the following bar. Bottom is the exact mirror:
// L < previous L and H < previous H forms a temporary bottom
// remembering its L and 前H (the high of the bar before it); a later
// H > 前H before any L < its L confirms it (breaking its own H alone
// does not), while an L break first replaces it with the breaking
// bar. For the replacement, if its H <= the previous bar's H, 前H is
// the previous bar's H; if its H > the previous bar's H, scan
// backwards for the first bar whose H is strictly above the new
// temporary bottom's H and use that H as 前H, scanning back at most
// to the previous confirmed bottom fractal's confirming bar
// (inclusive, or the data start if none) — finding none abandons the
// candidate the same way. (2024-02-20 daily is the bottom abandon
// case: it replaced the 02-19 temporary bottom with H 18,754 >
// 02-19's H 18,692, and no bar back to the previous bottom's
// confirming bar 2024-02-02 has H > 18,754, so it is not a bottom
// fractal.)
//
// Top and bottom candidates are tracked independently and can coexist.
// All comparisons are strict: equality neither forms a candidate nor
// breaks a threshold, so an equal high/low leaves the candidate in
// place. A later bar that merely satisfies the formation condition
// without breaking the candidate's H (top) / L (bottom) does not replace
// the candidate — only an actual break does.
//
// Same-bar double break (one bar breaking both the extreme and the
// confirmation threshold — e.g. for a bottom, L < temporary bottom's L
// and H > 前H): the extreme break wins — the bar made a new extreme
// beyond the candidate, so it becomes the new temporary top/bottom and
// the old candidate is discarded unconfirmed, whatever the bar's close
// direction. Confirmation requires the 前L/前H break to come strictly
// before the extreme break, which a single bar cannot establish, while
// the update rule ("if H is broken, the breaking bar is the new
// temporary top") applies unconditionally. This also guarantees a
// confirmed top's H is the highest (bottom's L the lowest) of every bar
// from formation through confirmation. (2026-07-09 daily is the bottom
// case: it broke both the 2026-07-08 temporary bottom's L and its 前H,
// so it replaced the candidate instead of confirming 2026-07-08; its
// own 前H then comes from the scan-back rule — 2026-07-07's H 47,500,
// the first H above its H 46,158 scanning back — so it is not
// confirmed by 2026-07-10's H 46,495.)
//
// Only the first `closedCount` bars participate, so in tick replay the
// still-forming bar can neither form nor confirm a candidate — a marker
// appears only once the confirming bar has closed. Unconfirmed
// temporary extremes are not returned (nothing is drawn for them).
// Confirmation clears that side's candidate, and the search for the
// next candidate on that side resumes with the following bar (compared
// against the confirming bar). The opposite side still processes the
// confirming bar independently.
//
// Overlap merge （相鄰同類分型重疊合併， top/bottom mirrored): a fractal's
// range runs from the bar before its extreme bar (leftmost) to its
// confirming bar (rightmost). When two adjacent confirmed fractals of
// the same kind overlap — the earlier one's rightmost bar is at or
// after the later one's leftmost bar (in practice the later extreme
// bar immediately follows the earlier confirming bar, so its leftmost
// bar IS that confirming bar) — they merge into one fractal: the more
// extreme constituent is retained as the fractal (bottom: the lower
// low; top: the higher high; equal extremes keep the earlier one) and
// the weaker one's marker is removed. The merged covered volume is
// the sum of the constituents', the merged range is the union
// (leftmost = smaller left, rightmost = larger right), and the merged
// confirmation is the rightmost bar. Merging chains: the merged result
// is compared against the next same-kind fractal the same way. The
// merge can only happen once the later constituent has confirmed, so
// in tick replay the earlier marker shows normally until then and is
// removed (if weaker) only at the later confirmation — never merged
// early on future knowledge. This is the one way a confirmed marker
// can later disappear or move to the retained constituent's bar.
//
// Each confirmed fractal also carries its covered volume （涵蓋量）: the
// total volume from the final temporary-extreme bar through the
// confirming bar, inclusive (if the candidate was replaced, counting
// starts at the replacement bar, not the discarded candidate); merged
// fractals sum their constituents' covered volumes. The star mark
// （量價記號） compares against the previous fractal of the same kind in
// the MERGED sequence: marked when the (summed) covered volume is
// strictly larger AND the retained extreme is strictly more extreme
// (bottom lower / top higher). The first of its kind is never marked.
interface RawFractal {
  kind: "top" | "bottom";
  index: number;
  price: number;
  confirmIndex: number;
  volume: number;
  barCount: number;
}

// Overlap merge of adjacent same-kind raw fractals (see the rule above
// computeFractals), then prev/marked assignment over the merged
// sequence. Raw fractals arrive in confirmation order (top before
// bottom on a shared confirming bar). A merged fractal's confirmation
// event is its last constituent's, so the result is sorted by
// confirmIndex with that constituent's raw order as the tiebreak —
// the daily mask's same-day top+bottom resolution depends on it.
function mergeOverlappingFractals(raw: RawFractal[]): Fractal[] {
  interface Merged extends Fractal {
    /** Raw order of the last constituent, for confirm-order sorting. */
    seq: number;
  }
  const merged: Merged[] = [];
  const lastByKind: Record<"top" | "bottom", Merged | null> = {
    top: null,
    bottom: null,
  };
  raw.forEach((f, seq) => {
    const rangeLeftIndex = f.index - 1;
    const prev = lastByKind[f.kind];
    if (prev && prev.rangeRightIndex >= rangeLeftIndex) {
      // Overlap: retain the more extreme constituent (equal extremes
      // keep the earlier one), sum the covered volumes, union the
      // range, and confirm at the rightmost bar.
      const retainNew =
        f.kind === "bottom" ? f.price < prev.price : f.price > prev.price;
      if (retainNew) {
        prev.index = f.index;
        prev.price = f.price;
      }
      prev.volume += f.volume;
      prev.barCount += f.barCount;
      prev.mergedCount += 1;
      prev.rangeLeftIndex = Math.min(prev.rangeLeftIndex, rangeLeftIndex);
      prev.rangeRightIndex = Math.max(prev.rangeRightIndex, f.confirmIndex);
      prev.confirmIndex = prev.rangeRightIndex;
      prev.seq = seq;
      return;
    }
    const fractal: Merged = {
      kind: f.kind,
      index: f.index,
      price: f.price,
      confirmIndex: f.confirmIndex,
      rangeLeftIndex,
      rangeRightIndex: f.confirmIndex,
      mergedCount: 1,
      volume: f.volume,
      barCount: f.barCount,
      prevIndex: null,
      prevPrice: null,
      prevVolume: null,
      marked: false,
      seq,
    };
    merged.push(fractal);
    lastByKind[f.kind] = fractal;
  });
  merged.sort((a, b) => a.confirmIndex - b.confirmIndex || a.seq - b.seq);
  const prevByKind: Record<"top" | "bottom", Merged | null> = {
    top: null,
    bottom: null,
  };
  return merged.map(({ seq: _seq, ...fractal }) => {
    const prev = prevByKind[fractal.kind];
    fractal.prevIndex = prev ? prev.index : null;
    fractal.prevPrice = prev ? prev.price : null;
    fractal.prevVolume = prev ? prev.volume : null;
    fractal.marked =
      prev !== null &&
      fractal.volume > prev.volume &&
      (fractal.kind === "top"
        ? fractal.price > prev.price
        : fractal.price < prev.price);
    prevByKind[fractal.kind] = { ...fractal, seq: _seq };
    return fractal;
  });
}

export function computeFractals(bars: Bar[], closedCount = bars.length): Fractal[] {
  const n = Math.max(0, Math.min(closedCount, bars.length));
  const out: RawFractal[] = [];
  let top: TemporaryExtreme | null = null;
  let bottom: TemporaryExtreme | null = null;
  // Volume prefix sums for covered-volume （涵蓋量） lookups.
  const volPrefix: number[] = [0];
  for (let i = 0; i < n; i++) volPrefix.push((volPrefix[i] ?? 0) + (bars[i]?.v ?? 0));
  // Confirming bar of the last raw confirmed fractal per kind: the
  // scan-back bound for replacement thresholds. (Merging does not move
  // it: a merged fractal's rightmost bar is its last constituent's
  // confirming bar.)
  let lastTopConfirm: number | null = null;
  let lastBottomConfirm: number | null = null;
  const confirm = (kind: "top" | "bottom", cand: TemporaryExtreme, i: number): RawFractal => {
    if (kind === "top") lastTopConfirm = i;
    else lastBottomConfirm = i;
    return {
      kind,
      index: cand.index,
      price: cand.extreme,
      confirmIndex: i,
      volume: (volPrefix[i + 1] ?? 0) - (volPrefix[cand.index] ?? 0),
      barCount: i - cand.index + 1,
    };
  };
  // Confirmation threshold for a replacement candidate at bar i, or
  // null when the candidate must be abandoned. Bottom: if the new
  // temporary bottom's H <= the previous bar's H, 前H is the previous
  // bar's H; otherwise scan backwards from the previous bar for the
  // first H strictly above the new bottom's H, down to the previous
  // confirmed bottom's confirming bar inclusive (data start if none).
  // Top mirrors with L. Equality never qualifies a scanned bar.
  const replacementThreshold = (
    kind: "top" | "bottom",
    i: number,
    bar: Bar,
  ): number | null => {
    const prevBar = bars[i - 1];
    if (!prevBar) return null;
    if (kind === "bottom") {
      if (bar.h <= prevBar.h) return prevBar.h;
      const bound = lastBottomConfirm ?? 0;
      for (let j = i - 1; j >= bound; j--) {
        const scanned = bars[j];
        if (scanned && scanned.h > bar.h) return scanned.h;
      }
      return null;
    }
    if (bar.l >= prevBar.l) return prevBar.l;
    const bound = lastTopConfirm ?? 0;
    for (let j = i - 1; j >= bound; j--) {
      const scanned = bars[j];
      if (scanned && scanned.l < bar.l) return scanned.l;
    }
    return null;
  };

  for (let i = 0; i < n; i++) {
    const bar = bars[i];
    if (!bar) continue;
    const prev = i > 0 ? bars[i - 1] : undefined;

    // Top side. The H (extreme) break is checked first, so a same-bar
    // double break updates the temporary top instead of confirming it.
    // On update the new 前L follows the scan-back rule; when no
    // threshold exists the candidate is abandoned (cleared, and this
    // bar does not re-form one — the search resumes next bar).
    if (top) {
      if (bar.h > top.extreme) {
        const threshold = replacementThreshold("top", i, bar);
        top =
          threshold === null
            ? null
            : { index: i, extreme: bar.h, confirmThreshold: threshold };
      } else if (bar.l < top.confirmThreshold) {
        out.push(confirm("top", top, i));
        top = null;
      }
    } else if (prev && bar.h > prev.h && bar.l > prev.l) {
      top = { index: i, extreme: bar.h, confirmThreshold: prev.l };
    }

    // Bottom side (mirror image): the L (extreme) break wins a double
    // break, updating the temporary bottom instead of confirming it;
    // the new 前H follows the scan-back rule, abandoning the
    // candidate when no threshold exists.
    if (bottom) {
      if (bar.l < bottom.extreme) {
        const threshold = replacementThreshold("bottom", i, bar);
        bottom =
          threshold === null
            ? null
            : { index: i, extreme: bar.l, confirmThreshold: threshold };
      } else if (bar.h > bottom.confirmThreshold) {
        out.push(confirm("bottom", bottom, i));
        bottom = null;
      }
    } else if (prev && bar.l < prev.l && bar.h < prev.h) {
      bottom = { index: i, extreme: bar.l, confirmThreshold: prev.h };
    }
  }
  return mergeOverlappingFractals(out);
}

export interface IndicatorSet {
  ma5: Series;
  ma10: Series;
  ma20: Series;
  /** MAX(MA5,MA10,MA20) per bar — the strategy's buy threshold line. */
  maMax: Series;
  /** MIN(MA5,MA10,MA20) per bar — the strategy's exit threshold line. */
  maMin: Series;
  /** MAX(MA5,MA10) per bar — two-MA envelope, null until MA10 warms up. */
  maMax510: Series;
  /** MIN(MA5,MA10) per bar — two-MA envelope, null until MA10 warms up. */
  maMin510: Series;
  boll: Bollinger;
  kd: Kd;
  rsi: Series;
  macd: Macd;
  vmc: VuManChu;
  /** Confirmed top/bottom fractals, from closed bars only. */
  fractals: Fractal[];
}

function computeSegment(bars: Bar[], closedCount: number): IndicatorSet {
  const closes = bars.map((b) => b.c);
  const ma5 = sma(closes, 5);
  const ma10 = sma(closes, 10);
  const ma20 = sma(closes, 20);
  // Envelope of the three MAs, bar by bar. Null until all three have warmed
  // up (i.e. until MA20 exists), matching the strategy, which does not trade
  // before then. The last bar is the forming bar in backtest replay, so its
  // value moves tick by tick with the current price.
  const maMax: Series = new Array(bars.length).fill(null);
  const maMin: Series = new Array(bars.length).fill(null);
  // Two-MA envelope MAX/MIN(MA5,MA10): same bar-by-bar envelope, but only
  // needs MA10 warmed up, so it starts 10 bars earlier than the three-MA
  // version. The forming bar's value likewise moves with the live price.
  const maMax510: Series = new Array(bars.length).fill(null);
  const maMin510: Series = new Array(bars.length).fill(null);
  for (let i = 0; i < bars.length; i++) {
    const a = ma5[i];
    const b = ma10[i];
    const c = ma20[i];
    if (a === null || a === undefined || b === null || b === undefined) {
      continue;
    }
    maMax510[i] = Math.max(a, b);
    maMin510[i] = Math.min(a, b);
    if (c === null || c === undefined) continue;
    maMax[i] = Math.max(a, b, c);
    maMin[i] = Math.min(a, b, c);
  }
  return {
    ma5,
    ma10,
    ma20,
    maMax,
    maMin,
    maMax510,
    maMin510,
    boll: bollinger(closes, 20, 2),
    kd: kd(bars, 9),
    rsi: rsi(closes, 14),
    macd: macd(closes, 12, 26, 9),
    vmc: vuManChuSwing(closes, 100, 3.0),
    fractals: computeFractals(bars, closedCount),
  };
}

const dayMs = (day: string) =>
  Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));

// Indicators are computed per contiguous segment: a gap of more than 16
// calendar days between trading days (not-yet-imported history or a corrupt
// source file) breaks the series instead of averaging across the hole.
// Normal holiday gaps (Lunar New Year etc.) stay within one segment.
// `closedCount` is how many leading bars have closed; only fractals use
// it (the forming bar in tick replay must not create/confirm one), every
// other indicator includes the forming bar's live value as before.
export function computeIndicators(bars: Bar[], closedCount = bars.length): IndicatorSet {
  const breaks: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1];
    const cur = bars[i];
    if (prev && cur && dayMs(cur.day) - dayMs(prev.day) > 16 * 86400000) {
      breaks.push(i);
    }
  }
  if (breaks.length === 0) return computeSegment(bars, closedCount);

  const n = bars.length;
  const empty = (): Series => new Array(n).fill(null);
  const out: IndicatorSet = {
    ma5: empty(),
    ma10: empty(),
    ma20: empty(),
    maMax: empty(),
    maMin: empty(),
    maMax510: empty(),
    maMin510: empty(),
    boll: { mid: empty(), upper: empty(), lower: empty() },
    kd: { k: empty(), d: empty() },
    rsi: empty(),
    macd: { dif: empty(), dea: empty(), hist: empty() },
    vmc: {
      filter: empty(),
      upper: empty(),
      lower: empty(),
      direction: new Array(n).fill(0),
      buys: new Set(),
      sells: new Set(),
    },
    fractals: [],
  };
  const starts = [0, ...breaks];
  for (let sIdx = 0; sIdx < starts.length; sIdx++) {
    const start = starts[sIdx] ?? 0;
    const end = starts[sIdx + 1] ?? n;
    const segClosed = Math.min(Math.max(closedCount - start, 0), end - start);
    const seg = computeSegment(bars.slice(start, end), segClosed);
    const copy = (dst: Series, src: Series) => {
      for (let i = 0; i < src.length; i++) dst[start + i] = src[i] ?? null;
    };
    copy(out.ma5, seg.ma5);
    copy(out.ma10, seg.ma10);
    copy(out.ma20, seg.ma20);
    copy(out.maMax, seg.maMax);
    copy(out.maMin, seg.maMin);
    copy(out.maMax510, seg.maMax510);
    copy(out.maMin510, seg.maMin510);
    copy(out.boll.mid, seg.boll.mid);
    copy(out.boll.upper, seg.boll.upper);
    copy(out.boll.lower, seg.boll.lower);
    copy(out.kd.k, seg.kd.k);
    copy(out.kd.d, seg.kd.d);
    copy(out.rsi, seg.rsi);
    copy(out.macd.dif, seg.macd.dif);
    copy(out.macd.dea, seg.macd.dea);
    copy(out.macd.hist, seg.macd.hist);
    copy(out.vmc.filter, seg.vmc.filter);
    copy(out.vmc.upper, seg.vmc.upper);
    copy(out.vmc.lower, seg.vmc.lower);
    for (let i = 0; i < seg.vmc.direction.length; i++) {
      out.vmc.direction[start + i] = seg.vmc.direction[i] ?? 0;
    }
    for (const i of seg.vmc.buys) out.vmc.buys.add(start + i);
    for (const i of seg.vmc.sells) out.vmc.sells.add(start + i);
    for (const f of seg.fractals) {
      out.fractals.push({
        ...f,
        index: start + f.index,
        confirmIndex: start + f.confirmIndex,
        rangeLeftIndex: start + f.rangeLeftIndex,
        rangeRightIndex: start + f.rangeRightIndex,
        prevIndex: f.prevIndex === null ? null : start + f.prevIndex,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 日K分型遮罩 (daily-fractal background mask) and its 日K星號分型遮罩
// variant (markedOnly: only star-marked daily fractals switch the
// color; unmarked confirmations leave the state untouched, and there
// is no mask before the first marked fractal takes effect).
//
// The mask state is decided ONLY by confirmed top/bottom
// fractals on the DAILY timeframe, computed with the exact same fractal
// logic as the 日K markers (computeIndicators, including its >16-day
// segment breaks, the scan-back confirmation-threshold rule, and the
// adjacent same-kind overlap merge) over the full daily history —
// never by the displayed timeframe's own fractals. From the trading
// day AFTER a bottom fractal's confirming day the mask is pink; from
// the trading day after a top fractal's confirming day it is light
// green. For a merged fractal the confirming day is the merged
// range's rightmost day and the fractal day is the retained extreme's
// day, so the color takes effect the trading day after the merged
// confirmation. The most recently confirmed fractal decides the state:
// consecutive same-kind confirmations keep the same color, and the color
// only flips the day after an opposite-kind confirmation. Before the
// first confirmed daily fractal there is no mask. The confirming day
// itself never changes color.
//
// Tick replay passes `confirmedThroughDay` (the last trading day whose
// daily bar has closed at the replay point) so the mask is computed
// as of that day: fractals confirming later — and merges they would
// cause — play no part yet, so an earlier same-kind fractal's color
// shows normally until the later constituent actually confirms and
// merges it. Without the cutoff the full-history merged sequence
// decides, which is the live/history view.
//
// Segments are keyed by trading day (fromDay = first trading day the
// color applies, i.e. the daily bar right after the confirming bar —
// weekends/holidays are skipped because they have no daily bar), so the
// same segment list colors every timeframe identically: all intraday
// bars (60m/5m/1m) of one trading day share that day's mask color. A
// fractal confirmed on the last daily bar in the data produces no
// segment yet, because its effective day (the next trading day) is not
// in the data. If a top and a bottom both confirm on the same daily bar,
// the later one in confirmation order (the bottom, as computeFractals
// processes the top side first) decides the state from the next day.
export type DailyFractalMaskColor = "pink" | "green";

export interface DailyFractalMaskSegment {
  /** First trading day this color applies (day after confirmation). */
  fromDay: string;
  /** Trading day of the confirming daily bar. */
  confirmDay: string;
  /** Trading day of the fractal's extreme daily bar (the marked bar). */
  fractalDay: string;
  kind: "top" | "bottom";
  /** pink after a bottom fractal, green after a top fractal. */
  color: DailyFractalMaskColor;
  /** Whether the source fractal carries the ★ mark (merged sequence). */
  marked: boolean;
}

export function computeDailyFractalMaskSegments(
  dailyBars: Bar[],
  confirmedThroughDay?: string,
  options?: { markedOnly?: boolean },
): DailyFractalMaskSegment[] {
  // As-of cutoff for tick replay: only daily bars up to the cutoff day
  // participate, so fractals (and overlap merges) confirming after it
  // cannot affect the mask yet. Segment fromDay still resolves against
  // the full list, so a fractal confirmed on the cutoff day takes
  // effect on the next trading day as usual.
  let participating = dailyBars;
  if (confirmedThroughDay !== undefined) {
    let end = dailyBars.length;
    while (end > 0 && (dailyBars[end - 1]?.day ?? "") > confirmedThroughDay) end--;
    participating = dailyBars.slice(0, end);
  }
  const { fractals } = computeIndicators(participating);
  const segments: DailyFractalMaskSegment[] = [];
  for (const f of fractals) {
    // 日K星號分型遮罩：only ★-marked fractals (marked over the merged
    // sequence, as of the cutoff) switch the color.
    if (options?.markedOnly && !f.marked) continue;
    const next = dailyBars[f.confirmIndex + 1];
    const confirmBar = dailyBars[f.confirmIndex];
    const fractalBar = dailyBars[f.index];
    if (!next || !confirmBar || !fractalBar) continue;
    const segment: DailyFractalMaskSegment = {
      fromDay: next.day,
      confirmDay: confirmBar.day,
      fractalDay: fractalBar.day,
      kind: f.kind,
      color: f.kind === "bottom" ? "pink" : "green",
      marked: f.marked,
    };
    const last = segments[segments.length - 1];
    if (last && last.fromDay === segment.fromDay) {
      // Same confirming day (top + bottom): the later confirmation wins.
      segments[segments.length - 1] = segment;
    } else {
      segments.push(segment);
    }
  }
  return segments;
}

/** Mask segment in effect on a trading day, or null before the first. */
export function dailyFractalMaskAt(
  segments: DailyFractalMaskSegment[],
  day: string,
): DailyFractalMaskSegment | null {
  let lo = 0;
  let hi = segments.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((segments[mid]?.fromDay ?? "") <= day) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? (segments[lo - 1] ?? null) : null;
}
