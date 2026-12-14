import { useEffect, useMemo, useRef } from "react";
import {
  CHOP_CHOPPY_LEVEL,
  CHOP_THRESHOLD,
  CHOP_TRENDING_LEVEL,
  OVERLAP_THRESHOLD,
  VOL_DRYUP_THRESHOLD,
  dailyFractalMaskAt,
  ER_TREND_THRESHOLD,
  type Bar,
  type DailyFractalMaskSegment,
  type IndicatorSet,
  type Series,
} from "../../server/src/indicators";

export interface Toggles {
  ma5: boolean;
  ma10: boolean;
  ma20: boolean;
  maMax: boolean;
  maMin: boolean;
  maMax510: boolean;
  maMin510: boolean;
  /** MAXMA/MINMA-1 sub-pane （盤整 vs 趨勢）. */
  maRatio: boolean;
  /**
   * MAXMA/MINMA slope(5) sub-pane （斜率）: ((value - value 5 bars ago) /
   * value 5 bars ago) / 5 for both envelope lines, %/根, zero axis;
   * both slopes > 0 = 上彎.
   */
  slope: boolean;
  /** Session VWAP main-chart line, reset per trading day. */
  vwap: boolean;
  /** Kaufman ER20 efficiency-ratio sub-pane with the 0.2 threshold line. */
  er: boolean;
  /**
   * ER盤整遮罩（灰）: ER <= 0.2 chop mask on the main chart (gray bands;
   * ER > 0.2 trend bars stay unshaded). Sub-toggle of `er`: defaults on
   * so the mask comes with the ER indicator, can be unchecked to keep
   * only the sub-pane; has no effect while `er` is off.
   */
  erMask: boolean;
  /** Choppiness Index CHOP(14) sub-pane, 0-100, threshold 50 (61.8/38.2 faint refs). */
  chop: boolean;
  /** Volume Dry-up ratio sub-pane (this bar / previous-20 avg, <0.7 量縮）. */
  volDry: boolean;
  /** TTM Squeeze sub-pane: momentum histogram + squeeze dots. */
  ttm: boolean;
  /** 5-bar average overlap-rate sub-pane, >= 0.6 盤整. */
  overlap: boolean;
  boll: boolean;
  vmc: boolean;
  fractal: boolean;
  /** 日K分型遮罩：daily-fractal background mask (all timeframes). */
  dailyMask: boolean;
  /** 日K星號分型遮罩：same mask, but only ★-marked daily fractals switch color. */
  dailyStarMask: boolean;
  kd: boolean;
  rsi: boolean;
  macd: boolean;
}

/**
 * Apply one indicator toggle. The two daily-fractal masks （日K分型遮罩 /
 * 日K星號分型遮罩） are mutually exclusive — turning either on turns the
 * other off so their background colors never stack.
 */
export function applyIndicatorToggle(
  toggles: Toggles,
  key: keyof Toggles,
  checked: boolean,
): Toggles {
  const next = { ...toggles, [key]: checked };
  if (checked && key === "dailyMask") next.dailyStarMask = false;
  if (checked && key === "dailyStarMask") next.dailyMask = false;
  return next;
}

export interface View {
  /** float index (into bars) of the rightmost visible bar slot */
  right: number;
  /** number of bar slots visible */
  count: number;
}

export type Tf = "1d" | "60m" | "5m" | "1m";

/** Strategy entry/exit marker, anchored to a bar by its key s. */
export interface TradeMarker {
  bucketS: number;
  kind: "buy" | "sell";
  price: number;
  /** Marker text: "B" for buy, "S" for sell. */
  label: string;
  /** Marker color. */
  color: string;
}

interface Props {
  bars: Bar[];
  indicators: IndicatorSet;
  toggles: Toggles;
  /**
   * Daily-fractal mask segments （日K分型遮罩 or 日K星號分型遮罩， whichever
   * toggle is on) already in effect by the last revealed bar
   * (undefined = both toggles off). Keyed by trading day, so every
   * timeframe shows the identical daily mask; the caller filters out
   * segments effective after the current replay day so backtest never
   * looks ahead.
   */
  dailyMaskSegments?: DailyFractalMaskSegment[];
  markers?: TradeMarker[];
  view: View;
  onViewChange: (view: View) => void;
  crosshair: number | null;
  onCrosshair: (index: number | null) => void;
  upColor: string;
  downColor: string;
  tf: Tf;
  onNeedOlder: () => void;
  onNeedNewer: () => void;
}

const COLORS = {
  bg: "#0d1117",
  grid: "#1e2632",
  axisText: "#7d8aa0",
  ma5: "#f5c542",
  ma10: "#42a5f5",
  ma20: "#ab7df8",
  // MAX/MIN envelope: vivid orange / cyan, drawn dashed so they read as
  // thresholds rather than another MA.
  maMax: "#ff7a1a",
  maMin: "#22d3ee",
  // Two-MA envelope MAX/MIN(MA5,MA10): magenta / lime, drawn dotted so it
  // never reads as the three-MA orange/cyan dashed envelope.
  maMax510: "#ff2ea6",
  maMin510: "#a3e635",
  boll: "#5b8def",
  // Fractals: red top / green bottom, fixed regardless of the red-up toggle.
  fractalTop: "#f23645",
  fractalBottom: "#089981",
  // 量價記號 (covered volume up + more extreme vs previous same-kind
  // fractal): gold star, distinct from the plain red/green marker.
  fractalMarked: "#f5c542",
  // 日K分型遮罩：translucent pink after a confirmed daily bottom fractal,
  // translucent light green after a confirmed daily top fractal. Light
  // enough that candle up/down colors stay readable on the dark bg.
  maskPink: "rgba(255,92,138,0.16)",
  maskGreen: "rgba(61,220,151,0.14)",
  // VWAP: near-white solid line, distinct from every MA color.
  vwap: "#e8edf5",
  // MAXMA/MINMA-1 sub-pane.
  maRatio: "#38bdf8",
  // Slope sub-pane: same orange/cyan as the MAX/MIN envelope lines so
  // each slope line reads as its envelope line's direction.
  slopeMax: "#ff7a1a",
  slopeMin: "#22d3ee",
  // ER20 efficiency ratio: amber line + bright translucent gray chop
  // mask (ER <= 0.2 盤整； ER > 0.2 trend bars unshaded), distinct from
  // the fractal mask's pink/green so both masks can show at once (the
  // gray tint stacks over pink/green). Brightened per user request so
  // the chop bands read clearly on the dark background; candles and
  // lines are drawn after the mask, so they stay fully visible.
  er: "#fbbf24",
  erMask: "rgba(203,213,225,0.34)",
  // CHOP(14): teal line, distinct from ER amber and RSI purple.
  chop: "#2dd4bf",
  // Volume Dry-up ratio / overlap rate sub-pane lines.
  volDry: "#e879f9",
  overlap: "#fb7185",
  kdK: "#f5c542",
  kdD: "#42a5f5",
  rsi: "#ab7df8",
  macdDif: "#42a5f5",
  macdDea: "#f59e0b",
  crosshair: "#54657d",
};

export function fmtDay(day: string): string {
  return day.replaceAll("-", "/");
}

/** Slope readout: signed percent per bar, e.g. +0.123%/根 / -0.045%/根. */
export function fmtSlopePct(v: number): string {
  return `${v >= 0 ? "+" : ""}${(v * 100).toFixed(3)}%/根`;
}

/** Taipei wall-clock time of day (HH:MM) for an epoch-ms instant. */
export function fmtTimeTaipei(ts: number): string {
  const d = new Date(ts + 8 * 3600_000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mi}`;
}

/**
 * X-axis / crosshair label for a bar. The date always comes from the
 * bar's trading day (`day`), never from `ts`: a daily bar's ts is the
 * previous calendar evening's 15:00 night-session open, and intraday
 * night-session bars likewise start the evening before their trading
 * day, so formatting the date from ts shifts every label one day back
 * (-1). The intraday time-of-day still comes from ts (the bar's actual
 * Taipei wall-clock start).
 */
export function fmtBarLabel(bar: { day: string; ts: number }, tf: Tf): string {
  if (tf === "1d") return fmtDay(bar.day);
  return `${bar.day.slice(5).replace("-", "/")} ${fmtTimeTaipei(bar.ts)}`;
}

/** Full trading-day date (+ intraday time) for readouts and ranges. */
export function fmtBarDateTime(bar: { day: string; ts: number }, tf: Tf): string {
  if (tf === "1d") return fmtDay(bar.day);
  return `${fmtDay(bar.day)} ${fmtTimeTaipei(bar.ts)}`;
}

function niceStep(range: number, targetTicks: number): number {
  const raw = range / targetTicks;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (mag * m >= raw) return mag * m;
  }
  return mag * 10;
}

export function Chart(props: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const dragRef = useRef<{ lastX: number; moved: boolean } | null>(null);
  const pinchRef = useRef<{ dist: number; count: number; centerIdx: number } | null>(null);

  // Draw whenever inputs change or the container resizes.
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const draw = () => drawChart(canvas, wrap, propsRef.current);
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [props]);

  // Wheel zoom (non-passive so the page doesn't scroll).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = propsRef.current;
      const rect = canvas.getBoundingClientRect();
      const axisW = 68;
      const plotW = rect.width - axisW;
      const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / plotW));
      const left = p.view.right - p.view.count + 1;
      const anchorIdx = left + frac * p.view.count;
      const factor = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      const count = clampCount(p.view.count * factor, p.bars.length);
      const newLeft = anchorIdx - frac * count;
      p.onViewChange({ right: newLeft + count - 1, count });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  const indexAtX = (clientX: number): number => {
    const canvas = canvasRef.current;
    const p = propsRef.current;
    if (!canvas) return 0;
    const rect = canvas.getBoundingClientRect();
    const plotW = rect.width - 68;
    const left = p.view.right - p.view.count + 1;
    const idx = Math.floor(left + ((clientX - rect.left) / plotW) * p.view.count);
    return Math.min(p.bars.length - 1, Math.max(0, idx));
  };

  const onPointerDown = (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) {
      dragRef.current = { lastX: e.clientX, moved: false };
      propsRef.current.onCrosshair(indexAtX(e.clientX));
    } else if (pointers.current.size === 2) {
      const pts = [...pointers.current.values()];
      const a = pts[0];
      const b = pts[1];
      if (a && b) {
        pinchRef.current = {
          dist: Math.hypot(a.x - b.x, a.y - b.y),
          count: propsRef.current.view.count,
          centerIdx: indexAtX((a.x + b.x) / 2),
        };
      }
      dragRef.current = null;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const p = propsRef.current;
    if (!pointers.current.has(e.pointerId)) {
      // Hover crosshair (mouse only).
      if (e.pointerType === "mouse") p.onCrosshair(indexAtX(e.clientX));
      return;
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2 && pinchRef.current) {
      const pts = [...pointers.current.values()];
      const a = pts[0];
      const b = pts[1];
      const canvas = canvasRef.current;
      if (!a || !b || !canvas) return;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist <= 0) return;
      const count = clampCount(
        (pinchRef.current.count * pinchRef.current.dist) / dist,
        p.bars.length,
      );
      const rect = canvas.getBoundingClientRect();
      const plotW = rect.width - 68;
      const frac = Math.min(
        1,
        Math.max(0, ((a.x + b.x) / 2 - rect.left) / plotW),
      );
      const newLeft = pinchRef.current.centerIdx - frac * count;
      p.onViewChange({ right: newLeft + count - 1, count });
      return;
    }
    const drag = dragRef.current;
    const canvas = canvasRef.current;
    if (!drag || !canvas) return;
    const dx = e.clientX - drag.lastX;
    if (Math.abs(dx) > 2) drag.moved = true;
    drag.lastX = e.clientX;
    const plotW = canvas.getBoundingClientRect().width - 68;
    const barsShift = (dx / plotW) * p.view.count;
    if (barsShift !== 0) {
      p.onViewChange({ right: p.view.right - barsShift, count: p.view.count });
    }
    p.onCrosshair(indexAtX(e.clientX));
  };

  const endPointer = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinchRef.current = null;
    if (pointers.current.size === 0) dragRef.current = null;
  };

  return (
    <div ref={wrapRef} className="relative h-full w-full overflow-hidden">
      <canvas
        ref={canvasRef}
        className="block h-full w-full touch-none"
        role="img"
        aria-label="台指期K線圖"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onPointerLeave={() => {
          if (pointers.current.size === 0) propsRef.current.onCrosshair(null);
        }}
      />
    </div>
  );
}

function clampCount(count: number, totalBars: number): number {
  return Math.min(Math.max(count, 10), Math.max(20, totalBars + 40));
}

function drawChart(canvas: HTMLCanvasElement, wrap: HTMLDivElement, p: Props) {
  const width = wrap.clientWidth;
  const height = wrap.clientHeight;
  if (width === 0 || height === 0) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, width, height);

  const bars = p.bars;
  if (bars.length === 0) return;
  const axisW = 68;
  const timeH = 20;
  const plotW = width - axisW;
  const plotH = height - timeH;
  const subPanes: (
    | "kd" | "rsi" | "macd" | "maRatio" | "slope" | "er" | "chop"
    | "volDry" | "ttm" | "overlap"
  )[] = [];
  if (p.toggles.kd) subPanes.push("kd");
  if (p.toggles.rsi) subPanes.push("rsi");
  if (p.toggles.macd) subPanes.push("macd");
  if (p.toggles.maRatio) subPanes.push("maRatio");
  if (p.toggles.slope) subPanes.push("slope");
  if (p.toggles.er) subPanes.push("er");
  if (p.toggles.chop) subPanes.push("chop");
  if (p.toggles.volDry) subPanes.push("volDry");
  if (p.toggles.ttm) subPanes.push("ttm");
  if (p.toggles.overlap) subPanes.push("overlap");
  // Sub-panes grow with the taller chart but are capped so the price pane
  // keeps most of the extra height.
  const subH =
    subPanes.length > 0 ? Math.min(110, Math.max(64, plotH * 0.14)) : 0;
  const mainH = plotH - subH * subPanes.length;

  const { right, count } = p.view;
  const left = right - count + 1;
  const bw = plotW / count;
  const x = (i: number) => (i - left + 0.5) * bw;
  const iStart = Math.max(0, Math.floor(left));
  const iEnd = Math.min(bars.length - 1, Math.ceil(right));

  // Edge loading hints.
  if (iStart < 120) p.onNeedOlder();
  if (iEnd > bars.length - 30) p.onNeedNewer();

  // Daily-fractal mask background bands (main price pane only), under
  // the grid, candles, indicator lines and labels. The two mask toggles
  // are mutually exclusive; segments carry whichever mask is active.
  if (p.toggles.dailyMask || p.toggles.dailyStarMask) {
    drawDailyFractalMask(ctx, bars, p.dailyMaskSegments, iStart, iEnd, x, bw, plotW, mainH);
  }

  // ER <= 0.2 chop mask (main price pane only, gray), drawn after the
  // fractal mask so the gray tint stacks over pink/green when both are on.
  // Per-bar from this timeframe's ER20; warm-up bars (null) never shade,
  // and only revealed bar slots are painted, so tick replay's forming
  // bar shades by its live ER and no future bar can leak in.
  if (p.toggles.er && p.toggles.erMask) {
    drawErMask(ctx, p.indicators.er20, iStart, iEnd, x, bw, plotW, mainH);
  }

  // Price range.
  let pMin = Infinity;
  let pMax = -Infinity;
  let vMax = 0;
  const consider = (v: number | null | undefined) => {
    if (v === null || v === undefined || !Number.isFinite(v)) return;
    if (v < pMin) pMin = v;
    if (v > pMax) pMax = v;
  };
  for (let i = iStart; i <= iEnd; i++) {
    const b = bars[i];
    if (!b) continue;
    consider(b.h);
    consider(b.l);
    if (b.v > vMax) vMax = b.v;
    if (p.toggles.ma5) consider(p.indicators.ma5[i]);
    if (p.toggles.ma10) consider(p.indicators.ma10[i]);
    if (p.toggles.ma20) consider(p.indicators.ma20[i]);
    if (p.toggles.maMax) consider(p.indicators.maMax[i]);
    if (p.toggles.maMin) consider(p.indicators.maMin[i]);
    if (p.toggles.maMax510) consider(p.indicators.maMax510[i]);
    if (p.toggles.maMin510) consider(p.indicators.maMin510[i]);
    if (p.toggles.vwap) consider(p.indicators.vwap[i]);
    if (p.toggles.boll) {
      consider(p.indicators.boll.upper[i]);
      consider(p.indicators.boll.lower[i]);
    }
    if (p.toggles.vmc) {
      consider(p.indicators.vmc.upper[i]);
      consider(p.indicators.vmc.lower[i]);
    }
  }
  if (!Number.isFinite(pMin) || !Number.isFinite(pMax)) return;
  if (pMax === pMin) {
    pMax += 10;
    pMin -= 10;
  }
  const pad = (pMax - pMin) * 0.06;
  pMax += pad;
  pMin -= pad;
  const y = (price: number) => ((pMax - price) / (pMax - pMin)) * mainH;

  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textBaseline = "middle";

  // Grid + price axis.
  const step = niceStep(pMax - pMin, 6);
  ctx.strokeStyle = COLORS.grid;
  ctx.fillStyle = COLORS.axisText;
  ctx.lineWidth = 1;
  for (let price = Math.ceil(pMin / step) * step; price <= pMax; price += step) {
    const yy = Math.round(y(price)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, yy);
    ctx.lineTo(plotW, yy);
    ctx.stroke();
    ctx.fillText(String(Math.round(price)), plotW + 6, yy);
  }

  // Day / month separators.
  ctx.strokeStyle = "#26303f";
  let lastSepLabelX = -Infinity;
  for (let i = Math.max(1, iStart); i <= iEnd; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    if (!cur || !prev) continue;
    const boundary =
      p.tf === "1d" ? cur.day.slice(0, 7) !== prev.day.slice(0, 7) : cur.day !== prev.day;
    if (boundary) {
      const xx = Math.round(x(i) - bw / 2) + 0.5;
      ctx.beginPath();
      ctx.moveTo(xx, 0);
      ctx.lineTo(xx, plotH);
      ctx.stroke();
      if (xx - lastSepLabelX > 64) {
        lastSepLabelX = xx;
        ctx.fillStyle = "#54657d";
        ctx.fillText(p.tf === "1d" ? cur.day.slice(0, 7) : cur.day.slice(5), xx + 3, 9);
        ctx.fillStyle = COLORS.axisText;
      }
    }
  }

  // Volume (bottom strip of main pane).
  if (vMax > 0) {
    const volH = Math.min(80, mainH * 0.14);
    for (let i = iStart; i <= iEnd; i++) {
      const b = bars[i];
      if (!b) continue;
      const h = (b.v / vMax) * volH;
      ctx.fillStyle = b.c >= b.o ? hexA(p.upColor, 0.45) : hexA(p.downColor, 0.45);
      const w = Math.max(1, bw * 0.7);
      ctx.fillRect(x(i) - w / 2, mainH - h, w, h);
    }
  }

  // Bollinger fill + lines.
  if (p.toggles.boll) {
    fillBetween(ctx, p.indicators.boll.upper, p.indicators.boll.lower, iStart, iEnd, x, y, hexA(COLORS.boll, 0.08));
    drawLine(ctx, p.indicators.boll.upper, iStart, iEnd, x, y, hexA(COLORS.boll, 0.8));
    drawLine(ctx, p.indicators.boll.mid, iStart, iEnd, x, y, hexA(COLORS.boll, 0.55));
    drawLine(ctx, p.indicators.boll.lower, iStart, iEnd, x, y, hexA(COLORS.boll, 0.8));
  }
  // VuManChu bands + filter.
  if (p.toggles.vmc) {
    fillBetween(ctx, p.indicators.vmc.upper, p.indicators.vmc.lower, iStart, iEnd, x, y, "rgba(125,138,160,0.07)");
    drawLine(ctx, p.indicators.vmc.upper, iStart, iEnd, x, y, "rgba(125,138,160,0.45)");
    drawLine(ctx, p.indicators.vmc.lower, iStart, iEnd, x, y, "rgba(125,138,160,0.45)");
    const filt = p.indicators.vmc.filter;
    ctx.lineWidth = 1.6;
    for (let i = Math.max(1, iStart); i <= iEnd; i++) {
      const a = filt[i - 1];
      const b = filt[i];
      if (a === null || a === undefined || b === null || b === undefined) continue;
      const dir = p.indicators.vmc.direction[i] ?? 0;
      ctx.strokeStyle = dir > 0 ? p.upColor : dir < 0 ? p.downColor : "#7d8aa0";
      ctx.beginPath();
      ctx.moveTo(x(i - 1), y(a));
      ctx.lineTo(x(i), y(b));
      ctx.stroke();
    }
    ctx.lineWidth = 1;
  }

  // Candles.
  const bodyW = Math.max(1, Math.min(14, bw * 0.7));
  for (let i = iStart; i <= iEnd; i++) {
    const b = bars[i];
    if (!b) continue;
    const color = b.c >= b.o ? p.upColor : p.downColor;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    const cx = x(i);
    ctx.beginPath();
    ctx.moveTo(cx, y(b.h));
    ctx.lineTo(cx, y(b.l));
    ctx.stroke();
    const top = y(Math.max(b.o, b.c));
    const bottom = y(Math.min(b.o, b.c));
    ctx.fillRect(cx - bodyW / 2, top, bodyW, Math.max(1, bottom - top));
  }

  // MA lines above candles.
  if (p.toggles.ma5) drawLine(ctx, p.indicators.ma5, iStart, iEnd, x, y, COLORS.ma5);
  if (p.toggles.ma10) drawLine(ctx, p.indicators.ma10, iStart, iEnd, x, y, COLORS.ma10);
  if (p.toggles.ma20) drawLine(ctx, p.indicators.ma20, iStart, iEnd, x, y, COLORS.ma20);
  // MAX/MIN(MA5,MA10,MA20) envelope above the MAs: dashed, slightly thicker.
  if (p.toggles.maMax) {
    drawLine(ctx, p.indicators.maMax, iStart, iEnd, x, y, COLORS.maMax, {
      dash: [6, 4],
      width: 1.6,
    });
  }
  if (p.toggles.maMin) {
    drawLine(ctx, p.indicators.maMin, iStart, iEnd, x, y, COLORS.maMin, {
      dash: [6, 4],
      width: 1.6,
    });
  }
  // MAX/MIN(MA5,MA10) two-MA envelope: dotted magenta/lime, distinct from
  // the three-MA dashed envelope above.
  if (p.toggles.maMax510) {
    drawLine(ctx, p.indicators.maMax510, iStart, iEnd, x, y, COLORS.maMax510, {
      dash: [2, 3],
      width: 1.8,
    });
  }
  if (p.toggles.maMin510) {
    drawLine(ctx, p.indicators.maMin510, iStart, iEnd, x, y, COLORS.maMin510, {
      dash: [2, 3],
      width: 1.8,
    });
  }
  // Session VWAP: intraday line breaks at each trading-day reset
  // (night + day session accumulate together); on daily bars each bar
  // is its own session, so draw that day's VWAP as a dot joined by a
  // line. The forming bar's value moves with played ticks in replay.
  if (p.toggles.vwap) {
    ctx.strokeStyle = COLORS.vwap;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let started = false;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.vwap[i];
      const bar = bars[i];
      if (v === null || v === undefined || !bar) {
        started = false;
        continue;
      }
      if (started && p.tf !== "1d" && bars[i - 1]?.day !== bar.day) {
        started = false;
      }
      if (!started) {
        ctx.moveTo(x(i), y(v));
        started = true;
      } else {
        ctx.lineTo(x(i), y(v));
      }
    }
    ctx.stroke();
    ctx.lineWidth = 1;
    if (p.tf === "1d") {
      ctx.fillStyle = COLORS.vwap;
      for (let i = iStart; i <= iEnd; i++) {
        const v = p.indicators.vwap[i];
        if (v === null || v === undefined) continue;
        ctx.beginPath();
        ctx.arc(x(i), y(v), 2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // VuManChu Buy/Sell labels.
  if (p.toggles.vmc && bw > 2.5) {
    ctx.font = "bold 10px system-ui, sans-serif";
    ctx.textAlign = "center";
    for (let i = iStart; i <= iEnd; i++) {
      const b = bars[i];
      if (!b) continue;
      if (p.indicators.vmc.buys.has(i)) {
        ctx.fillStyle = p.upColor;
        ctx.fillText("Buy", x(i), y(b.l) + 12);
        triangle(ctx, x(i), y(b.l) + 4, true);
      } else if (p.indicators.vmc.sells.has(i)) {
        ctx.fillStyle = p.downColor;
        ctx.fillText("Sell", x(i), y(b.h) - 12);
        triangle(ctx, x(i), y(b.h) - 4, false);
      }
    }
    ctx.textAlign = "left";
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  }

  // Top/bottom fractals （頂/底分型）: red down-triangle + 「頂」 above the
  // retained extreme bar's high, green up-triangle + 「底」 below its low,
  // centered exactly on that bar's center x (same vertical line as its
  // wick). Only confirmed fractals are in the list (closed bars only);
  // during tick replay a marker appears at its confirming bar's close,
  // and the only later change is the overlap merge: when an adjacent
  // same-kind fractal confirms and their ranges overlap, the weaker
  // constituent's marker is removed at that confirmation. When a
  // same-side B/S trade marker (or a VuManChu Buy/Sell label) sits on
  // the same bar, the fractal marker steps further out so the two never
  // cover each other. A marked fractal （量價記號： summed covered volume
  // larger than the previous same-kind merged fractal and retained
  // extreme more extreme) gets a larger triangle plus a gold star
  // beyond the label, still centered on the extreme bar.
  if (p.toggles.fractal && p.indicators.fractals.length > 0) {
    const occupiedAbove = new Set<number>();
    const occupiedBelow = new Set<number>();
    if (p.markers) {
      const indexByS = new Map<number, number>();
      for (let i = iStart; i <= iEnd; i++) {
        const b = bars[i];
        if (b) indexByS.set(b.s, i);
      }
      for (const marker of p.markers) {
        const i = indexByS.get(marker.bucketS);
        if (i === undefined) continue;
        if (marker.kind === "sell") occupiedAbove.add(i);
        else occupiedBelow.add(i);
      }
    }
    if (p.toggles.vmc) {
      for (const i of p.indicators.vmc.sells) occupiedAbove.add(i);
      for (const i of p.indicators.vmc.buys) occupiedBelow.add(i);
    }
    ctx.font = "bold 10px system-ui, sans-serif";
    ctx.textAlign = "center";
    for (const f of p.indicators.fractals) {
      if (f.index < iStart || f.index > iEnd) continue;
      const b = bars[f.index];
      if (!b) continue;
      const cx = x(f.index);
      if (f.kind === "top") {
        const dy = occupiedAbove.has(f.index) ? 22 : 0;
        ctx.fillStyle = COLORS.fractalTop;
        triangle(ctx, cx, y(b.h) - 7 - dy, false, f.marked ? 1.5 : 1);
        if (bw >= 3) ctx.fillText("頂", cx, y(b.h) - 18 - dy);
        if (f.marked) {
          ctx.fillStyle = COLORS.fractalMarked;
          star(ctx, cx, y(b.h) - (bw >= 3 ? 29 : 18) - dy, 5);
        }
      } else {
        const dy = occupiedBelow.has(f.index) ? 22 : 0;
        ctx.fillStyle = COLORS.fractalBottom;
        triangle(ctx, cx, y(b.l) + 7 + dy, true, f.marked ? 1.5 : 1);
        if (bw >= 3) ctx.fillText("底", cx, y(b.l) + 18 + dy);
        if (f.marked) {
          ctx.fillStyle = COLORS.fractalMarked;
          star(ctx, cx, y(b.l) + (bw >= 3 ? 29 : 18) + dy, 5);
        }
      }
    }
    ctx.textAlign = "left";
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  }

  // Strategy trade markers: B below the entry bar, S above the exit bar.
  // The marker's horizontal center is
  // exactly the bar's center x(i) — the same vertical line as the candle
  // body and wick — with the label text centered on it; never the tick's
  // position within the bar and never offset sideways. Several markers
  // on the same bar and side stack vertically instead, keeping that
  // shared center x.
  if (p.markers && p.markers.length > 0) {
    const indexByS = new Map<number, number>();
    for (let i = iStart; i <= iEnd; i++) {
      const b = bars[i];
      if (b) indexByS.set(b.s, i);
    }
    ctx.font = "bold 10px system-ui, sans-serif";
    ctx.textAlign = "center";
    const stackCount = new Map<string, number>();
    const stackStep = bw >= 6 ? 22 : 9;
    for (const marker of p.markers) {
      const i = indexByS.get(marker.bucketS);
      if (i === undefined) continue;
      const b = bars[i];
      if (!b) continue;
      const cx = x(i);
      const stackKey = `${marker.bucketS}:${marker.kind}`;
      const stack = stackCount.get(stackKey) ?? 0;
      stackCount.set(stackKey, stack + 1);
      const dy = stack * stackStep;
      ctx.fillStyle = marker.color;
      if (marker.kind === "buy") {
        triangle(ctx, cx, y(b.l) + 7 + dy, true);
        if (bw >= 6) ctx.fillText(marker.label, cx, y(b.l) + 18 + dy);
      } else {
        triangle(ctx, cx, y(b.h) - 7 - dy, false);
        if (bw >= 6) ctx.fillText(marker.label, cx, y(b.h) - 18 - dy);
      }
    }
    ctx.textAlign = "left";
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  }

  // Last price line + tag.
  const lastBar = bars[bars.length - 1];
  if (lastBar) {
    const yy = y(lastBar.c);
    if (yy >= 0 && yy <= mainH) {
      const color = lastBar.c >= lastBar.o ? p.upColor : p.downColor;
      ctx.strokeStyle = hexA(color, 0.7);
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(plotW, yy);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.fillRect(plotW + 1, yy - 9, axisW - 2, 18);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(String(lastBar.c), plotW + 6, yy);
    }
  }

  // Sub-panes.
  let paneTop = mainH;
  for (const pane of subPanes) {
    drawSubPane(ctx, p, pane, paneTop, subH, plotW, iStart, iEnd, x, bw);
    paneTop += subH;
  }

  // Time axis labels.
  ctx.fillStyle = COLORS.axisText;
  const maxLabels = Math.max(2, Math.floor(plotW / 88));
  const labelEvery = Math.max(1, Math.ceil(count / maxLabels));
  ctx.textAlign = "center";
  for (let i = iStart; i <= iEnd; i++) {
    if ((i - iStart) % labelEvery !== 0) continue;
    const b = bars[i];
    if (!b) continue;
    ctx.fillText(fmtBarLabel(b, p.tf), x(i), plotH + timeH / 2);
  }
  ctx.textAlign = "left";

  // Crosshair.
  if (p.crosshair !== null && p.crosshair >= iStart && p.crosshair <= iEnd) {
    const b = bars[p.crosshair];
    if (b) {
      const cx = x(p.crosshair);
      ctx.strokeStyle = COLORS.crosshair;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, 0);
      ctx.lineTo(cx, plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = "#2a3444";
      const label = fmtBarLabel(b, p.tf);
      const w = ctx.measureText(label).width + 10;
      ctx.fillRect(Math.min(plotW - w, Math.max(0, cx - w / 2)), plotH + 1, w, timeH - 2);
      ctx.fillStyle = "#d6deeb";
      ctx.textAlign = "center";
      ctx.fillText(label, Math.min(plotW - w / 2, Math.max(w / 2, cx)), plotH + timeH / 2);
      ctx.textAlign = "left";
    }
  }
}

function drawSubPane(
  ctx: CanvasRenderingContext2D,
  p: Props,
  pane:
    | "kd" | "rsi" | "macd" | "maRatio" | "slope" | "er" | "chop"
    | "volDry" | "ttm" | "overlap",
  top: number,
  height: number,
  plotW: number,
  iStart: number,
  iEnd: number,
  x: (i: number) => number,
  bw: number,
) {
  ctx.strokeStyle = COLORS.grid;
  ctx.beginPath();
  ctx.moveTo(0, top + 0.5);
  ctx.lineTo(plotW, top + 0.5);
  ctx.stroke();

  const legendIdx = p.crosshair ?? p.bars.length - 1;
  const fmt = (v: number | null | undefined) =>
    v === null || v === undefined ? "—" : v.toFixed(1);
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";

  if (pane === "kd" || pane === "rsi") {
    const y = (v: number) => top + ((100 - v) / 100) * height;
    ctx.strokeStyle = "#232c3a";
    for (const level of pane === "kd" ? [20, 80] : [30, 70]) {
      ctx.beginPath();
      ctx.moveTo(0, y(level));
      ctx.lineTo(plotW, y(level));
      ctx.stroke();
      ctx.fillStyle = COLORS.axisText;
      ctx.fillText(String(level), plotW + 6, y(level));
    }
    if (pane === "kd") {
      drawLine(ctx, p.indicators.kd.k, iStart, iEnd, x, y, COLORS.kdK);
      drawLine(ctx, p.indicators.kd.d, iStart, iEnd, x, y, COLORS.kdD);
      ctx.fillStyle = COLORS.kdK;
      ctx.fillText(`KD(9,3,3) K ${fmt(p.indicators.kd.k[legendIdx])}`, 6, top + 10);
      ctx.fillStyle = COLORS.kdD;
      ctx.fillText(`D ${fmt(p.indicators.kd.d[legendIdx])}`, 150, top + 10);
    } else {
      drawLine(ctx, p.indicators.rsi, iStart, iEnd, x, y, COLORS.rsi);
      ctx.fillStyle = COLORS.rsi;
      ctx.fillText(`RSI(14) ${fmt(p.indicators.rsi[legendIdx])}`, 6, top + 10);
    }
    return;
  }

  if (pane === "chop") {
    // Choppiness Index CHOP(14), fixed 0-100 scale. The user's
    // verdict threshold is 50: CHOP < 50 trending （趨勢）, >= 50
    // choppy/sideways （盤整） — drawn as the main dashed line with a
    // faint chop-zone tint above it. 61.8 / 38.2 stay as faint
    // reference lines.
    const y = (v: number) => top + ((100 - v) / 100) * height;
    ctx.fillStyle = "rgba(203,213,225,0.10)";
    ctx.fillRect(0, y(100), plotW, y(CHOP_THRESHOLD) - y(100));
    // Axis labels are offset (61.8 above its line, 50 centered, 38.2
    // below) so the three close levels never overprint in a short pane.
    for (const level of [CHOP_CHOPPY_LEVEL, CHOP_TRENDING_LEVEL]) {
      ctx.strokeStyle = hexA(COLORS.chop, 0.28);
      ctx.setLineDash([2, 4]);
      ctx.beginPath();
      ctx.moveTo(0, y(level));
      ctx.lineTo(plotW, y(level));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = COLORS.axisText;
      ctx.font = "9px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillText(
        level.toFixed(1),
        plotW + 6,
        y(level) + (level > CHOP_THRESHOLD ? -2 : 9),
      );
      ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    }
    ctx.strokeStyle = hexA(COLORS.chop, 0.9);
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y(CHOP_THRESHOLD));
    ctx.lineTo(plotW, y(CHOP_THRESHOLD));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = COLORS.chop;
    ctx.fillText(String(CHOP_THRESHOLD), plotW + 6, y(CHOP_THRESHOLD) + 3);
    drawLine(ctx, p.indicators.chop14, iStart, iEnd, x, y, COLORS.chop, {
      width: 1.5,
    });
    const lv = p.indicators.chop14[legendIdx];
    ctx.fillStyle = COLORS.chop;
    ctx.fillText(
      lv === null || lv === undefined
        ? "CHOP(14) —（暖身不足，需14根K）"
        : `CHOP(14) ${lv.toFixed(1)}（${
            lv >= CHOP_THRESHOLD ? "≥50 盤整" : "<50 趨勢"
          }）`,
      6,
      top + 10,
    );
    return;
  }

  if (pane === "volDry") {
    // Volume Dry-up ratio: this bar's volume / previous-20 average.
    // Dashed 0.7 line; bars below it （量縮） get a dot on the line.
    let maxV = 1.4;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.volRatio[i];
      if (v !== null && v !== undefined && v > maxV) maxV = v;
    }
    const topV = maxV * 1.1;
    const y = (v: number) => top + height - 4 - (v / topV) * (height - 14);
    ctx.strokeStyle = hexA(COLORS.volDry, 0.8);
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y(VOL_DRYUP_THRESHOLD));
    ctx.lineTo(plotW, y(VOL_DRYUP_THRESHOLD));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = COLORS.axisText;
    ctx.fillText(VOL_DRYUP_THRESHOLD.toFixed(1), plotW + 6, y(VOL_DRYUP_THRESHOLD) + 3);
    ctx.fillText("1.0", plotW + 6, y(1) + 3);
    drawLine(ctx, p.indicators.volRatio, iStart, iEnd, x, y, COLORS.volDry, {
      width: 1.5,
    });
    ctx.fillStyle = "#fbbf24";
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.volRatio[i];
      if (v === null || v === undefined || v >= VOL_DRYUP_THRESHOLD) continue;
      ctx.beginPath();
      ctx.arc(x(i), y(v), 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    const lv = p.indicators.volRatio[legendIdx];
    ctx.fillStyle = COLORS.volDry;
    ctx.fillText(
      lv === null || lv === undefined
        ? "量比(20) —（暖身不足，需21根K）"
        : `量比(20) ${lv.toFixed(2)}（${lv < VOL_DRYUP_THRESHOLD ? "<0.7 量縮" : "≥0.7 正常"}）`,
      6,
      top + 10,
    );
    return;
  }

  if (pane === "ttm") {
    // TTM Squeeze: momentum histogram (LazyBear colors: rising above
    // zero lime, falling above zero green, falling below zero red,
    // rising below zero maroon) with squeeze dots on the zero line —
    // amber = squeeze ON (BB inside KC), gray = OFF (BB outside KC),
    // blue = in between.
    let maxAbs = 0;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.ttm.momentum[i];
      if (v !== null && v !== undefined && Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
    }
    if (maxAbs === 0) maxAbs = 1;
    const y = (v: number) =>
      top + height / 2 - (v / maxAbs) * (height / 2 - 6);
    ctx.strokeStyle = "#232c3a";
    ctx.beginPath();
    ctx.moveTo(0, y(0));
    ctx.lineTo(plotW, y(0));
    ctx.stroke();
    const barW = Math.max(1, Math.min(bw * 0.7, 8));
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.ttm.momentum[i];
      if (v === null || v === undefined) continue;
      const prev = i > 0 ? p.indicators.ttm.momentum[i - 1] : null;
      const rising = prev === null || prev === undefined || v >= prev;
      ctx.fillStyle =
        v >= 0 ? (rising ? "#a3e635" : "#089981") : rising ? "#7f1d2d" : "#f23645";
      const y0 = y(0);
      const y1 = y(v);
      ctx.fillRect(x(i) - barW / 2, Math.min(y0, y1), barW, Math.max(1, Math.abs(y1 - y0)));
    }
    for (let i = iStart; i <= iEnd; i++) {
      const state = p.indicators.ttm.squeeze[i];
      if (!state) continue;
      ctx.fillStyle =
        state === "on" ? "#fbbf24" : state === "off" ? "#7d8aa0" : "#38bdf8";
      ctx.beginPath();
      ctx.arc(x(i), y(0), 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    const lv = p.indicators.ttm.momentum[legendIdx];
    const state = p.indicators.ttm.squeeze[legendIdx];
    ctx.fillStyle = "#d6deeb";
    ctx.fillText(
      state
        ? `TTM Squeeze ${state === "on" ? "ON（壓縮）" : state === "off" ? "OFF（釋放）" : "無"} · 動量 ${
            lv === null || lv === undefined ? "—" : lv.toFixed(0)
          }`
        : "TTM Squeeze —（暖身不足，需20根K）",
      6,
      top + 10,
    );
    return;
  }

  if (pane === "overlap") {
    // 5-bar average overlap rate, fixed 0-1 scale: >= 0.6 bars mostly
    // cover each other （盤整）, shaded above the dashed threshold.
    const y = (v: number) => top + height - 4 - v * (height - 14);
    ctx.fillStyle = "rgba(251,113,133,0.12)";
    ctx.fillRect(0, y(1), plotW, y(OVERLAP_THRESHOLD) - y(1));
    ctx.strokeStyle = hexA(COLORS.overlap, 0.85);
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y(OVERLAP_THRESHOLD));
    ctx.lineTo(plotW, y(OVERLAP_THRESHOLD));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = COLORS.axisText;
    ctx.fillText(OVERLAP_THRESHOLD.toFixed(1), plotW + 6, y(OVERLAP_THRESHOLD) + 3);
    drawLine(ctx, p.indicators.overlap5, iStart, iEnd, x, y, COLORS.overlap, {
      width: 1.5,
    });
    const lv = p.indicators.overlap5[legendIdx];
    ctx.fillStyle = COLORS.overlap;
    ctx.fillText(
      lv === null || lv === undefined
        ? "重疊率(5) —（暖身不足，需5根K）"
        : `重疊率(5) ${lv.toFixed(2)}（${lv >= OVERLAP_THRESHOLD ? "≥0.6 盤整" : "<0.6 非盤整"}）`,
      6,
      top + 10,
    );
    return;
  }

  if (pane === "maRatio") {
    // MAXMA/MINMA-1 (ratio 1.038 shows as 0.038): always >= 0,
    // autoscaled to the visible window with a zero baseline (near
    // zero = MAs bunched / 盤整， rising = spreading / 趨勢）.
    let maxV = 0;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.maRatioMinus1[i];
      if (v !== null && v !== undefined && v > maxV) maxV = v;
    }
    const topV = Math.max(0.005, maxV * 1.15);
    const y = (v: number) => top + height - 4 - (v / topV) * (height - 14);
    const step = niceStep(topV, 3);
    // Decimal places so every tick label is exact (0.01 -> 2, 0.005 -> 3).
    let decimals = 2;
    while (decimals < 5 && Math.abs(step * 10 ** decimals - Math.round(step * 10 ** decimals)) > 1e-9)
      decimals++;
    ctx.strokeStyle = "#232c3a";
    ctx.fillStyle = COLORS.axisText;
    for (let v = 0; v <= topV + 1e-12; v += step) {
      ctx.beginPath();
      ctx.moveTo(0, y(v));
      ctx.lineTo(plotW, y(v));
      ctx.stroke();
      ctx.fillText(v.toFixed(decimals), plotW + 6, y(v));
    }
    // Area fill toward zero, then the line.
    ctx.beginPath();
    let started = false;
    let firstX = 0;
    let lastX = 0;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.maRatioMinus1[i];
      if (v === null || v === undefined) continue;
      if (!started) {
        ctx.moveTo(x(i), y(v));
        firstX = x(i);
        started = true;
      } else {
        ctx.lineTo(x(i), y(v));
      }
      lastX = x(i);
    }
    if (started) {
      ctx.lineTo(lastX, y(0));
      ctx.lineTo(firstX, y(0));
      ctx.closePath();
      ctx.fillStyle = hexA(COLORS.maRatio, 0.14);
      ctx.fill();
    }
    drawLine(ctx, p.indicators.maRatioMinus1, iStart, iEnd, x, y, COLORS.maRatio, {
      width: 1.5,
    });
    const lv = p.indicators.maRatioMinus1[legendIdx];
    ctx.fillStyle = COLORS.maRatio;
    ctx.fillText(
      lv === null || lv === undefined
        ? "MAXMA/MINMA-1 —（MA 暖身不足）"
        : `MAXMA/MINMA-1 ${lv.toFixed(4)}`,
      6,
      top + 10,
    );
    return;
  }

  if (pane === "slope") {
    // MAXMA/MINMA slope(5) （斜率）: ((value - value 5 bars ago) / value
    // 5 bars ago) / 5 for both envelope lines, %/根. Symmetric autoscale
    // around the zero axis (dashed); both lines above zero = both
    // envelope lines rising （上彎）, both below = 下彎. Warm-up bars
    // (null, before MA20 + 5 bars) never draw.
    let maxAbs = 0;
    for (let i = iStart; i <= iEnd; i++) {
      for (const s of [p.indicators.maMaxSlope, p.indicators.maMinSlope]) {
        const v = s[i];
        if (v !== null && v !== undefined && Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
      }
    }
    // Floor so a flat stretch still shows a readable % scale.
    const topV = Math.max(0.001, maxAbs * 1.15);
    const y = (v: number) => top + height / 2 - (v / topV) * (height / 2 - 8);
    const step = niceStep(topV, 2);
    // Percent axis labels: decimals so each tick label is exact.
    const stepPct = step * 100;
    let decimals = 1;
    while (
      decimals < 4 &&
      Math.abs(stepPct * 10 ** decimals - Math.round(stepPct * 10 ** decimals)) > 1e-9
    )
      decimals++;
    ctx.strokeStyle = "#232c3a";
    ctx.fillStyle = COLORS.axisText;
    for (let v = step; v <= topV + 1e-12; v += step) {
      for (const vv of [v, -v]) {
        ctx.beginPath();
        ctx.moveTo(0, y(vv));
        ctx.lineTo(plotW, y(vv));
        ctx.stroke();
        ctx.fillText(`${(vv * 100).toFixed(decimals)}%`, plotW + 6, y(vv) + 3);
      }
    }
    // Zero axis: dashed, brighter than the gridlines.
    ctx.strokeStyle = hexA("#d6deeb", 0.55);
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y(0));
    ctx.lineTo(plotW, y(0));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = COLORS.axisText;
    ctx.fillText("0%", plotW + 6, y(0) + 3);
    drawLine(ctx, p.indicators.maMaxSlope, iStart, iEnd, x, y, COLORS.slopeMax, {
      width: 1.5,
    });
    drawLine(ctx, p.indicators.maMinSlope, iStart, iEnd, x, y, COLORS.slopeMin, {
      width: 1.5,
    });
    const lvMax = p.indicators.maMaxSlope[legendIdx];
    const lvMin = p.indicators.maMinSlope[legendIdx];
    if (
      lvMax === null || lvMax === undefined ||
      lvMin === null || lvMin === undefined
    ) {
      ctx.fillStyle = COLORS.slopeMax;
      ctx.fillText("斜率(5) —（暖身不足，需25根K）", 6, top + 10);
    } else {
      const verdict =
        lvMax > 0 && lvMin > 0
          ? "（兩線>0 上彎）"
          : lvMax < 0 && lvMin < 0
            ? "（兩線<0 下彎）"
            : "（未同步上彎）";
      let lx = 6;
      const seg = (text: string, color: string) => {
        ctx.fillStyle = color;
        ctx.fillText(text, lx, top + 10);
        lx += ctx.measureText(text).width;
      };
      seg(`斜率(5) MAXMA ${fmtSlopePct(lvMax)} `, COLORS.slopeMax);
      seg(`MINMA ${fmtSlopePct(lvMin)} `, COLORS.slopeMin);
      seg(verdict, lvMax > 0 && lvMin > 0 ? "#f23645" : COLORS.axisText);
    }
    return;
  }

  if (pane === "er") {
    // Kaufman ER20 (0..1): autoscaled to the visible window but always
    // showing the 0.2 trend threshold; gridlines every 0.2. The chop
    // region at/below the threshold is faintly shaded gray (same tint
    // as the main-chart ER盤整遮罩） and the threshold itself is a
    // dashed amber line.
    let maxV = 0;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.er20[i];
      if (v !== null && v !== undefined && v > maxV) maxV = v;
    }
    const topV = Math.min(1, Math.max(0.4, maxV * 1.15));
    const y = (v: number) => top + height - 4 - (v / topV) * (height - 14);
    // Chop-zone shading at/below the threshold (gray, matching the
    // main-chart mask); the trend region above stays unshaded.
    ctx.fillStyle = COLORS.erMask;
    ctx.fillRect(0, y(ER_TREND_THRESHOLD), plotW, y(0) - y(ER_TREND_THRESHOLD));
    ctx.strokeStyle = "#232c3a";
    ctx.fillStyle = COLORS.axisText;
    for (let v = 0; v <= topV + 1e-9; v += 0.2) {
      if (Math.abs(v - ER_TREND_THRESHOLD) < 1e-9) continue;
      ctx.beginPath();
      ctx.moveTo(0, y(v));
      ctx.lineTo(plotW, y(v));
      ctx.stroke();
      ctx.fillText(v.toFixed(1), plotW + 6, y(v));
    }
    // 0.2 threshold: dashed amber line + axis label.
    ctx.strokeStyle = hexA(COLORS.er, 0.85);
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y(ER_TREND_THRESHOLD));
    ctx.lineTo(plotW, y(ER_TREND_THRESHOLD));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = COLORS.er;
    ctx.fillText(ER_TREND_THRESHOLD.toFixed(1), plotW + 6, y(ER_TREND_THRESHOLD));
    // Area fill toward zero, then the ER line (breaks at warm-up nulls).
    ctx.beginPath();
    let started = false;
    let firstX = 0;
    let lastX = 0;
    for (let i = iStart; i <= iEnd; i++) {
      const v = p.indicators.er20[i];
      if (v === null || v === undefined) continue;
      if (!started) {
        ctx.moveTo(x(i), y(v));
        firstX = x(i);
        started = true;
      } else {
        ctx.lineTo(x(i), y(v));
      }
      lastX = x(i);
    }
    if (started) {
      ctx.lineTo(lastX, y(0));
      ctx.lineTo(firstX, y(0));
      ctx.closePath();
      ctx.fillStyle = hexA(COLORS.er, 0.14);
      ctx.fill();
    }
    drawLine(ctx, p.indicators.er20, iStart, iEnd, x, y, COLORS.er, { width: 1.5 });
    const lv = p.indicators.er20[legendIdx];
    ctx.fillStyle = COLORS.er;
    ctx.fillText(
      lv === null || lv === undefined
        ? "ER20 —（暖身不足，需21根K）"
        : `ER20 ${lv.toFixed(3)}（${lv > ER_TREND_THRESHOLD ? ">0.2 趨勢" : "≤0.2 盤整"}）`,
      6,
      top + 10,
    );
    return;
  }

  // MACD
  let maxAbs = 0;
  for (let i = iStart; i <= iEnd; i++) {
    for (const s of [p.indicators.macd.dif, p.indicators.macd.dea, p.indicators.macd.hist]) {
      const v = s[i];
      if (v !== null && v !== undefined && Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
    }
  }
  if (maxAbs === 0) maxAbs = 1;
  const y = (v: number) => top + height / 2 - (v / maxAbs) * (height / 2 - 4);
  ctx.strokeStyle = "#232c3a";
  ctx.beginPath();
  ctx.moveTo(0, y(0));
  ctx.lineTo(plotW, y(0));
  ctx.stroke();
  const bodyW = Math.max(1, Math.min(10, bw * 0.6));
  for (let i = iStart; i <= iEnd; i++) {
    const v = p.indicators.macd.hist[i];
    if (v === null || v === undefined) continue;
    ctx.fillStyle = hexA(v >= 0 ? p.upColor : p.downColor, 0.65);
    ctx.fillRect(x(i) - bodyW / 2, Math.min(y(0), y(v)), bodyW, Math.abs(y(v) - y(0)));
  }
  drawLine(ctx, p.indicators.macd.dif, iStart, iEnd, x, y, COLORS.macdDif);
  drawLine(ctx, p.indicators.macd.dea, iStart, iEnd, x, y, COLORS.macdDea);
  ctx.fillStyle = COLORS.macdDif;
  ctx.fillText(`MACD(12,26,9) DIF ${fmt(p.indicators.macd.dif[legendIdx])}`, 6, top + 10);
  ctx.fillStyle = COLORS.macdDea;
  ctx.fillText(`DEA ${fmt(p.indicators.macd.dea[legendIdx])}`, 210, top + 10);
}

/**
 * 日K分型遮罩：one translucent background band per run of bars sharing a
 * mask color. The color comes from each bar's trading day, so intraday
 * bars of the same day are one continuous band and the daily / 60m / 5m /
 * 1m charts all show the identical daily mask. Only revealed bar slots
 * are painted (never the empty slots right of the last bar), so tick
 * replay cannot reveal a future color change.
 */
function drawDailyFractalMask(
  ctx: CanvasRenderingContext2D,
  bars: Bar[],
  segments: DailyFractalMaskSegment[] | undefined,
  iStart: number,
  iEnd: number,
  x: (i: number) => number,
  bw: number,
  plotW: number,
  height: number,
) {
  if (!segments || segments.length === 0) return;
  let runStart: number | null = null;
  let runColor: string | null = null;
  const flush = (end: number) => {
    if (runStart === null || runColor === null) return;
    const x0 = Math.max(0, x(runStart) - bw / 2);
    const x1 = Math.min(plotW, x(end) + bw / 2);
    if (x1 > x0) {
      ctx.fillStyle = runColor;
      ctx.fillRect(x0, 0, x1 - x0, height);
    }
  };
  for (let i = iStart; i <= iEnd; i++) {
    const bar = bars[i];
    const seg = bar ? dailyFractalMaskAt(segments, bar.day) : null;
    const color = seg ? (seg.color === "pink" ? COLORS.maskPink : COLORS.maskGreen) : null;
    if (color !== runColor) {
      flush(i - 1);
      runStart = color === null ? null : i;
      runColor = color;
    }
  }
  flush(iEnd);
}

/**
 * ER盤整遮罩（灰）: one translucent gray band per run of bars whose ER20
 * (this timeframe's closes, forming bar included) is at or below the
 * 0.2 threshold （盤整）. Warm-up bars (null ER) and trend bars
 * (ER > 0.2) stay unshaded. Stacks over the daily-fractal pink/green
 * mask when both are on; only revealed bar slots are painted.
 */
function drawErMask(
  ctx: CanvasRenderingContext2D,
  er20: Series,
  iStart: number,
  iEnd: number,
  x: (i: number) => number,
  bw: number,
  plotW: number,
  height: number,
) {
  let runStart: number | null = null;
  const flush = (end: number) => {
    if (runStart === null) return;
    const x0 = Math.max(0, x(runStart) - bw / 2);
    const x1 = Math.min(plotW, x(end) + bw / 2);
    if (x1 > x0) {
      ctx.fillStyle = COLORS.erMask;
      ctx.fillRect(x0, 0, x1 - x0, height);
    }
    runStart = null;
  };
  for (let i = iStart; i <= iEnd; i++) {
    const v = er20[i];
    const chop = v !== null && v !== undefined && v <= ER_TREND_THRESHOLD;
    if (chop && runStart === null) runStart = i;
    if (!chop && runStart !== null) flush(i - 1);
  }
  flush(iEnd);
}

function drawLine(
  ctx: CanvasRenderingContext2D,
  series: Series,
  iStart: number,
  iEnd: number,
  x: (i: number) => number,
  y: (v: number) => number,
  color: string,
  opts?: { dash?: number[]; width?: number },
) {
  ctx.strokeStyle = color;
  ctx.lineWidth = opts?.width ?? 1.2;
  ctx.setLineDash(opts?.dash ?? []);
  ctx.beginPath();
  let started = false;
  for (let i = iStart; i <= iEnd; i++) {
    const v = series[i];
    if (v === null || v === undefined || !Number.isFinite(v)) {
      started = false;
      continue;
    }
    if (!started) {
      ctx.moveTo(x(i), y(v));
      started = true;
    } else {
      ctx.lineTo(x(i), y(v));
    }
  }
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineWidth = 1;
}

function fillBetween(
  ctx: CanvasRenderingContext2D,
  upper: Series,
  lower: Series,
  iStart: number,
  iEnd: number,
  x: (i: number) => number,
  y: (v: number) => number,
  color: string,
) {
  ctx.fillStyle = color;
  let segmentStart: number | null = null;
  const flush = (end: number) => {
    if (segmentStart === null || end - segmentStart < 1) return;
    ctx.beginPath();
    for (let i = segmentStart; i <= end; i++) {
      const v = upper[i];
      if (v === null || v === undefined) continue;
      if (i === segmentStart) ctx.moveTo(x(i), y(v));
      else ctx.lineTo(x(i), y(v));
    }
    for (let i = end; i >= segmentStart; i--) {
      const v = lower[i];
      if (v === null || v === undefined) continue;
      ctx.lineTo(x(i), y(v));
    }
    ctx.closePath();
    ctx.fill();
  };
  for (let i = iStart; i <= iEnd; i++) {
    const ok =
      upper[i] !== null && upper[i] !== undefined && lower[i] !== null && lower[i] !== undefined;
    if (ok && segmentStart === null) segmentStart = i;
    if (!ok && segmentStart !== null) {
      flush(i - 1);
      segmentStart = null;
    }
  }
  if (segmentStart !== null) flush(iEnd);
}

function triangle(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  up: boolean,
  scale = 1,
) {
  ctx.beginPath();
  if (up) {
    ctx.moveTo(cx, cy - 4 * scale);
    ctx.lineTo(cx - 4 * scale, cy + 3 * scale);
    ctx.lineTo(cx + 4 * scale, cy + 3 * scale);
  } else {
    ctx.moveTo(cx, cy + 4 * scale);
    ctx.lineTo(cx - 4 * scale, cy - 3 * scale);
    ctx.lineTo(cx + 4 * scale, cy - 3 * scale);
  }
  ctx.closePath();
  ctx.fill();
}

/** Five-pointed star centered at (cx, cy), for marked fractals. */
function star(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rad = i % 2 === 0 ? r : r * 0.45;
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    const px = cx + rad * Math.cos(angle);
    const py = cy + rad * Math.sin(angle);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
}

function hexA(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m || !m[1]) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

// ---------------------------------------------------------------------------
// Cumulative equity pane (累積績效), directly below the main chart.
//
// It shares the main chart's exact view (right/count in bar-index space),
// axis width (68px) and crosshair index, so pan/zoom/timeframe/history
// loading stay perfectly time-aligned between the two panes, and moving the
// crosshair in either pane shows the same vertical line in both.
//
// The curve is derived from the very same trades array that feeds the trade
// list and the performance summary, so its tail value always equals the
// list's cumulative P&L and the summary total:
//   - main line is mark-to-market （盯市）: while holding, each bar's value is
//     realized cumulative before entry + (bar close - entry price), so the
//     curve moves with price through every historical holding, not only
//     the still-open one; while flat it is the realized cumulative (flat
//     segments therefore mean "no position", shaded/labelled as such).
//     At the exit bar the value is the realized cumulative after exit, so
//     the curve joins the realized level exactly with no jump. The open
//     tail uses the current tick price and is drawn dashed.
//   - realized cumulative P&L stays as a faint dashed auxiliary step line.
// The strategy draws its curve in its color (legend in the header),
// shown/hidden by the strategy toggle; holding shading is tinted with
// the strategy color and the value axis auto-scales to the curve.
//   - the value axis auto-scales to the visible window only (zero is drawn
//     only when it falls inside that window), so zooming into an early
//     segment is not flattened by later cumulative extremes.
// In backtest replay the trades only ever contain exits up to the current
// tick, so the curve can never show future performance.
export interface EquityTrade {
  entryBucketS: number;
  entryPrice: number;
  exitBucketS: number | null;
  exitPrice: number | null;
  /** Position direction; absent = long. Shorts value P&L entry − price. */
  side?: "long" | "short";
}

/** The strategy's equity curve (shown/hidden by its toggle). */
export interface EquitySeries {
  id: string;
  /** Legend label, e.g. 策略一. */
  label: string;
  color: string;
  trades: EquityTrade[];
}

interface EquityProps {
  bars: Bar[];
  series: EquitySeries[];
  /**
   * Daily-fractal mask segments (same list as the main chart, whichever
   * mask toggle is on; undefined = both off). The equity pane shares
   * the main chart's time axis, so it shows the same daily mask
   * background under its holding shading.
   */
  dailyMaskSegments?: DailyFractalMaskSegment[];
  /** Current tick price (backtest) or last close (live); tail floating P&L. */
  currentPrice: number | null;
  view: View;
  onViewChange: (view: View) => void;
  crosshair: number | null;
  onCrosshair: (index: number | null) => void;
  upColor: string;
  downColor: string;
  tf: Tf;
  /** Strategy trades are being recomputed (seek / TF switch): curve redraws after. */
  computing?: boolean;
  /**
   * Partial tick-precompute cap: bars after this bucket keep the capped
   * value (realized + floating at the cap day's close, passed as
   * currentPrice) instead of marking across the uncomputed period.
   */
  capBucketS?: number | null;
}

// TX 每點 NT$200, 1 口 (same as the trade list; before fees/tax).
const EQUITY_POINT_VALUE = 200;

function fmtEquitySigned(value: number): string {
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${Math.abs(Math.round(value)).toLocaleString()}`;
}

function fmtEquityMoney(points: number): string {
  const amount = Math.round(points) * EQUITY_POINT_VALUE;
  return `${amount < 0 ? "-" : ""}NT$${Math.abs(amount).toLocaleString()}`;
}

interface EquityModel {
  /** Realized cumulative P&L at each bar (exits in buckets <= bar.s). */
  realized: number[];
  /**
   * Mark-to-market cumulative P&L at each bar: while holding, realized
   * before entry + (bar close - entry price); while flat, realized.
   * The last bar uses the current tick price while a position is open.
   */
  mtm: number[];
  /** True when a position was held during that bar (entry..exit inclusive). */
  holding: boolean[];
  /** Holding spans in bar-index space, for background shading. */
  intervals: { start: number; end: number; open: boolean }[];
  /** Realized cumulative before the first loaded bar (trimmed history). */
  baseline: number;
  realizedTotal: number;
  open: EquityTrade | null;
  /** First bar index of the open holding span, -1 when not in loaded bars. */
  openStartIdx: number;
  /** Realized total + floating P&L at currentPrice. */
  total: number;
}

export function buildEquityModel(
  bars: Bar[],
  trades: EquityTrade[],
  currentPrice: number | null,
  capBucketS: number | null = null,
): EquityModel {
  const exits: { bucketS: number; pnl: number }[] = [];
  // Realized cumulative before each trade (trades are chronological and
  // never overlap: at most one position, no re-entry on the exit tick).
  const cumBefore: number[] = [];
  let open: EquityTrade | null = null;
  let realizedTotal = 0;
  for (const t of trades) {
    cumBefore.push(realizedTotal);
    if (t.exitBucketS !== null && t.exitPrice !== null) {
      const pnl = (t.exitPrice - t.entryPrice) * (t.side === "short" ? -1 : 1);
      exits.push({ bucketS: t.exitBucketS, pnl });
      realizedTotal += pnl;
    } else {
      open = t;
    }
  }
  exits.sort((a, b) => a.bucketS - b.bucketS);
  const realized = new Array<number>(bars.length);
  let baseline = 0;
  let cum = 0;
  let p = 0;
  const firstS = bars[0]?.s;
  if (firstS !== undefined) {
    while (p < exits.length && (exits[p]?.bucketS ?? Infinity) < firstS) {
      cum += exits[p]?.pnl ?? 0;
      p++;
    }
    baseline = cum;
  }
  for (let i = 0; i < bars.length; i++) {
    const s = bars[i]?.s ?? 0;
    while (p < exits.length && (exits[p]?.bucketS ?? Infinity) <= s) {
      cum += exits[p]?.pnl ?? 0;
      p++;
    }
    realized[i] = cum;
  }

  // Mark-to-market per bar. The candidate trade for a bar is the last one
  // entered at or before it: still holding (exit after this bar, or open)
  // values the bar at cumBefore + close - entry; exited in this bar (or
  // earlier) values it at the realized cumulative, which already includes
  // that exit, so the curve joins the realized level at the exit bar.
  // A re-entry in the same bucket as the previous exit becomes the
  // candidate instead, valued off its own entry.
  const mtm = new Array<number>(bars.length);
  const holding = new Array<boolean>(bars.length).fill(false);
  const lastIdx = bars.length - 1;
  let ti = -1;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (!bar) continue;
    while (ti + 1 < trades.length && (trades[ti + 1]?.entryBucketS ?? Infinity) <= bar.s) {
      ti++;
    }
    const t = ti >= 0 ? trades[ti] : undefined;
    if (t && (t.exitBucketS === null || t.exitBucketS > bar.s)) {
      const price =
        i === lastIdx && t.exitBucketS === null && currentPrice !== null
          ? currentPrice
          : bar.c;
      mtm[i] =
        (cumBefore[ti] ?? 0) + (price - t.entryPrice) * (t.side === "short" ? -1 : 1);
      holding[i] = true;
    } else {
      mtm[i] = realized[i] ?? baseline;
      // The exit bar itself was held during the bar, even though its
      // end-of-bar value is already realized.
      holding[i] = t !== undefined && t.exitBucketS === bar.s;
    }
  }

  // Partial-precompute cap: beyond the cap bucket the curve stays at
  // the capped total (realized + floating at the cap close) and no
  // holding shading extends into the uncomputed period.
  if (capBucketS !== null) {
    const capFloating =
      open !== null && currentPrice !== null
        ? (currentPrice - open.entryPrice) * (open.side === "short" ? -1 : 1)
        : 0;
    const capValue = realizedTotal + capFloating;
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      if (bar && bar.s > capBucketS) {
        mtm[i] = capValue;
        holding[i] = false;
      }
    }
  }

  // Holding spans in bar-index space for shading (entry..exit inclusive;
  // the open span runs to the last revealed bar, never into the future).
  const lowerBound = (bucketS: number): number => {
    let lo = 0;
    let hi = bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((bars[mid]?.s ?? Infinity) < bucketS) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const upperBound = (bucketS: number): number => lowerBound(bucketS + 1) - 1;
  const intervals: EquityModel["intervals"] = [];
  let openStartIdx = -1;
  for (const t of trades) {
    const isOpen = t.exitBucketS === null;
    const start = lowerBound(t.entryBucketS);
    const end = isOpen
      ? capBucketS !== null
        ? Math.min(lastIdx, upperBound(capBucketS))
        : lastIdx
      : upperBound(t.exitBucketS ?? t.entryBucketS);
    if (start > lastIdx || end < 0 || end < start) continue;
    const clippedStart = Math.max(0, start);
    const clippedEnd = Math.min(lastIdx, end);
    if (isOpen) openStartIdx = clippedStart;
    const prev = intervals[intervals.length - 1];
    if (prev && clippedStart <= prev.end) {
      // Exit and re-entry share a bar: one span, no double shading.
      prev.end = Math.max(prev.end, clippedEnd);
      prev.open = prev.open || isOpen;
    } else {
      intervals.push({ start: clippedStart, end: clippedEnd, open: isOpen });
    }
  }

  const floating =
    open !== null && currentPrice !== null
      ? (currentPrice - open.entryPrice) * (open.side === "short" ? -1 : 1)
      : 0;
  return {
    realized,
    mtm,
    holding,
    intervals,
    baseline,
    realizedTotal,
    open,
    openStartIdx,
    total: realizedTotal + floating,
  };
}

/** Mark-to-market equity value at a bar (realized while flat). */
function equityValueAt(model: EquityModel, i: number): number {
  return model.mtm[i] ?? model.baseline;
}

export function EquityChart(props: EquityProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const dragRef = useRef<{ lastX: number } | null>(null);
  const pinchRef = useRef<{ dist: number; count: number; centerIdx: number } | null>(null);

  // One mark-to-market model per visible strategy, each derived from the
  // same trades array that feeds that strategy's list and summary.
  const models = useMemo(
    () =>
      props.series.map((s) => ({
        series: s,
        model: buildEquityModel(props.bars, s.trades, props.currentPrice, props.capBucketS ?? null),
      })),
    [props.bars, props.series, props.currentPrice, props.capBucketS],
  );
  const modelsRef = useRef(models);
  modelsRef.current = models;

  // Visible-range extremes across the shown curves (header + markers).
  const stats = useMemo(() => {
    const { bars, view } = props;
    if (bars.length === 0 || models.length === 0) return null;
    const left = view.right - view.count + 1;
    const iStart = Math.max(0, Math.floor(left));
    const iEnd = Math.min(bars.length - 1, Math.ceil(view.right));
    let hi = -Infinity;
    let lo = Infinity;
    for (const { model } of models) {
      for (let i = iStart; i <= iEnd; i++) {
        const v = equityValueAt(model, i);
        if (v > hi) hi = v;
        if (v < lo) lo = v;
      }
    }
    if (!Number.isFinite(hi)) {
      hi = 0;
      lo = 0;
    }
    return { hi, lo };
  }, [props, models]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const draw = () => drawEquity(canvas, wrap, propsRef.current, modelsRef.current);
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [props, models]);

  // Wheel zoom anchored at the cursor, same math as the main chart.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = propsRef.current;
      const rect = canvas.getBoundingClientRect();
      const plotW = rect.width - 68;
      const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / plotW));
      const left = p.view.right - p.view.count + 1;
      const anchorIdx = left + frac * p.view.count;
      const factor = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      const count = clampCount(p.view.count * factor, p.bars.length);
      const newLeft = anchorIdx - frac * count;
      p.onViewChange({ right: newLeft + count - 1, count });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  const indexAtX = (clientX: number): number => {
    const canvas = canvasRef.current;
    const p = propsRef.current;
    if (!canvas || p.bars.length === 0) return 0;
    const rect = canvas.getBoundingClientRect();
    const plotW = rect.width - 68;
    const left = p.view.right - p.view.count + 1;
    const idx = Math.floor(left + ((clientX - rect.left) / plotW) * p.view.count);
    return Math.min(p.bars.length - 1, Math.max(0, idx));
  };

  const onPointerDown = (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) {
      dragRef.current = { lastX: e.clientX };
      propsRef.current.onCrosshair(indexAtX(e.clientX));
    } else if (pointers.current.size === 2) {
      const pts = [...pointers.current.values()];
      const a = pts[0];
      const b = pts[1];
      if (a && b) {
        pinchRef.current = {
          dist: Math.hypot(a.x - b.x, a.y - b.y),
          count: propsRef.current.view.count,
          centerIdx: indexAtX((a.x + b.x) / 2),
        };
      }
      dragRef.current = null;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const p = propsRef.current;
    if (!pointers.current.has(e.pointerId)) {
      if (e.pointerType === "mouse") p.onCrosshair(indexAtX(e.clientX));
      return;
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2 && pinchRef.current) {
      const pts = [...pointers.current.values()];
      const a = pts[0];
      const b = pts[1];
      const canvas = canvasRef.current;
      if (!a || !b || !canvas) return;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist <= 0) return;
      const count = clampCount(
        (pinchRef.current.count * pinchRef.current.dist) / dist,
        p.bars.length,
      );
      const rect = canvas.getBoundingClientRect();
      const plotW = rect.width - 68;
      const frac = Math.min(1, Math.max(0, ((a.x + b.x) / 2 - rect.left) / plotW));
      const newLeft = pinchRef.current.centerIdx - frac * count;
      p.onViewChange({ right: newLeft + count - 1, count });
      return;
    }
    const drag = dragRef.current;
    const canvas = canvasRef.current;
    if (!drag || !canvas) return;
    const dx = e.clientX - drag.lastX;
    drag.lastX = e.clientX;
    const plotW = canvas.getBoundingClientRect().width - 68;
    const barsShift = (dx / plotW) * p.view.count;
    if (barsShift !== 0) {
      p.onViewChange({ right: p.view.right - barsShift, count: p.view.count });
    }
    p.onCrosshair(indexAtX(e.clientX));
  };

  const endPointer = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinchRef.current = null;
    if (pointers.current.size === 0) dragRef.current = null;
  };

  const crossIdx =
    props.crosshair !== null && props.crosshair < props.bars.length
      ? props.crosshair
      : null;
  const crossBar = crossIdx !== null ? props.bars[crossIdx] : undefined;
  const anyTrades = props.series.some((s) => s.trades.length > 0);
  const ariaTotals = models
    .map(({ series, model }) => `${series.label} ${fmtEquitySigned(model.total)} 點`)
    .join("，");

  return (
    <section
      aria-label="累積績效"
      className="shrink-0 border-t border-[#232a36] bg-[#0d1117]"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 pt-1.5 font-mono text-xs text-[#aeb9cc]">
        <h2 className="font-sans text-sm font-semibold text-[#d6deeb]">累積績效（盯市）</h2>
        {models.map(({ series, model }) => (
          <span key={series.id} className="inline-flex items-baseline gap-1.5">
            <span
              className="inline-block h-[3px] w-4 self-center rounded"
              style={{ backgroundColor: series.color }}
            />
            <span style={{ color: series.color }}>{series.label}</span>
            <span
              className="text-sm font-semibold"
              style={{
                color:
                  model.total > 0
                    ? props.upColor
                    : model.total < 0
                      ? props.downColor
                      : "#d6deeb",
              }}
            >
              {fmtEquitySigned(model.total)} 點
            </span>
            <span>({fmtEquityMoney(model.total)})</span>
            {model.open !== null ? (
              <span className="text-[#f5c542]">持倉中（含浮動）</span>
            ) : (
              <span className="text-[#7d8aa0]">空手</span>
            )}
          </span>
        ))}
        <span className="text-[#7d8aa0]">底紋＝持倉 · 淡虛線＝已實現</span>
        {props.dailyMaskSegments !== undefined && (
          <span className="inline-flex items-center gap-1 text-[#7d8aa0]">
            <span
              className="inline-block h-3 w-3 self-center rounded-sm"
              style={{ backgroundColor: COLORS.maskPink }}
            />
            粉紅＝日K底分型後
            <span
              className="ml-1 inline-block h-3 w-3 self-center rounded-sm"
              style={{ backgroundColor: COLORS.maskGreen }}
            />
            粉綠＝日K頂分型後
          </span>
        )}
        {stats && (
          <>
            <span>
              區間最高{" "}
              <span style={{ color: stats.hi > 0 ? props.upColor : "#aeb9cc" }}>
                {fmtEquitySigned(stats.hi)}
              </span>
            </span>
            <span>
              區間最低{" "}
              <span style={{ color: stats.lo < 0 ? props.downColor : "#aeb9cc" }}>
                {fmtEquitySigned(stats.lo)}
              </span>
            </span>
          </>
        )}
        {crossBar && crossIdx !== null && (
          <span className="text-[#d6deeb]">
            游標 {fmtDay(crossBar.day)}
            {props.tf !== "1d" ? ` ${fmtTimeTaipei(crossBar.ts)}` : ""}{" "}
            {models.map(({ series, model }) => {
              const value = equityValueAt(model, crossIdx);
              const holding = model.holding[crossIdx] ?? false;
              return (
                <span key={series.id} className="mr-2">
                  <span style={{ color: series.color }}>{series.label}</span>{" "}
                  <span
                    style={{
                      color:
                        value > 0
                          ? props.upColor
                          : value < 0
                            ? props.downColor
                            : "#d6deeb",
                    }}
                  >
                    {fmtEquitySigned(value)} 點 ({fmtEquityMoney(value)})
                  </span>{" "}
                  <span className={holding ? "text-[#f5c542]" : "text-[#7d8aa0]"}>
                    {holding ? "持倉" : "空手"}
                  </span>
                </span>
              );
            })}
          </span>
        )}
        {props.computing && <span className="text-[#f5c542]">策略重新計算中…</span>}
        {!anyTrades && !props.computing && (
          <span className="text-[#7d8aa0]">尚無交易，曲線為 0</span>
        )}
      </div>
      <div ref={wrapRef} className="relative h-[104px] w-full overflow-hidden sm:h-[124px]">
        <canvas
          ref={canvasRef}
          className="block h-full w-full touch-none"
          role="img"
          aria-label={`策略累積績效曲線，目前 ${ariaTotals}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onPointerLeave={() => {
            if (pointers.current.size === 0) propsRef.current.onCrosshair(null);
          }}
        />
      </div>
    </section>
  );
}

function drawEquity(
  canvas: HTMLCanvasElement,
  wrap: HTMLDivElement,
  p: EquityProps,
  models: { series: EquitySeries; model: EquityModel }[],
) {
  const width = wrap.clientWidth;
  const height = wrap.clientHeight;
  if (width === 0 || height === 0) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, width, height);

  const bars = p.bars;
  const axisW = 68; // identical to the main chart: plot areas align exactly
  const plotW = width - axisW;
  const plotH = height;
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textBaseline = "middle";

  if (bars.length === 0 || models.length === 0) {
    ctx.fillStyle = COLORS.axisText;
    ctx.fillText("尚無資料", 6, plotH / 2);
    return;
  }

  const { right, count } = p.view;
  const left = right - count + 1;
  const bw = plotW / count;
  const x = (i: number) => (i - left + 0.5) * bw;
  const iStart = Math.max(0, Math.floor(left));
  const iEnd = Math.min(bars.length - 1, Math.ceil(right));
  const lastIdx = bars.length - 1;

  // 日K分型遮罩 background, identical to the main chart's and under the
  // holding shading / curve drawn below.
  drawDailyFractalMask(ctx, bars, p.dailyMaskSegments, iStart, iEnd, x, bw, plotW, plotH);

  // Value range from the visible window's mark-to-market values across all
  // shown curves. Zero is NOT forced into the range, and the realized
  // auxiliary lines are excluded from scaling (they may clip).
  let vMin = Infinity;
  let vMax = -Infinity;
  let hiVal = -Infinity;
  let loVal = Infinity;
  let hiIdx = iStart;
  let loIdx = iStart;
  let hiColor = "#aeb9cc";
  let loColor = "#aeb9cc";
  for (const { series, model } of models) {
    for (let i = iStart; i <= iEnd; i++) {
      const v = equityValueAt(model, i);
      if (v > vMax) vMax = v;
      if (v < vMin) vMin = v;
      if (v > hiVal) {
        hiVal = v;
        hiIdx = i;
        hiColor = series.color;
      }
      if (v < loVal) {
        loVal = v;
        loIdx = i;
        loColor = series.color;
      }
    }
  }
  if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
    vMin = -10;
    vMax = 10;
    hiVal = 0;
    loVal = 0;
  }
  if (vMax - vMin < 20) {
    const mid = (vMax + vMin) / 2;
    vMax = mid + 10;
    vMin = mid - 10;
  }
  const pad = (vMax - vMin) * 0.12;
  vMax += pad;
  vMin -= pad;
  const y = (v: number) => ((vMax - v) / (vMax - vMin)) * plotH;

  // Holding background shading per strategy, tinted with its curve color
  // (flat = no shading), under everything else. Overlaps stack alpha.
  for (const { series, model } of models) {
    for (const span of model.intervals) {
      if (span.end < iStart || span.start > iEnd) continue;
      const s0 = Math.max(iStart, span.start);
      const s1 = Math.min(iEnd, span.end);
      const x0 = Math.max(0, x(s0) - bw / 2);
      const x1 = Math.min(plotW, x(s1) + bw / 2);
      ctx.fillStyle = hexA(series.color, 0.07);
      ctx.fillRect(x0, 0, Math.max(0, x1 - x0), plotH);
      ctx.fillStyle = hexA(series.color, 0.25);
      if (x0 > 0) ctx.fillRect(x0, 0, 1, plotH);
      if (x1 < plotW) ctx.fillRect(x1 - 1, 0, 1, plotH);
    }
  }

  // Grid + right axis (signed points). Zero gets the emphasized gridline
  // only when it falls inside the visible value range.
  const step = niceStep(vMax - vMin, 4);
  ctx.lineWidth = 1;
  for (let v = Math.ceil(vMin / step) * step; v <= vMax; v += step) {
    const yy = Math.round(y(v)) + 0.5;
    ctx.strokeStyle = Math.abs(v) < 1e-9 ? "#3a465c" : COLORS.grid;
    ctx.beginPath();
    ctx.moveTo(0, yy);
    ctx.lineTo(plotW, yy);
    ctx.stroke();
    ctx.fillStyle = COLORS.axisText;
    ctx.fillText(fmtEquitySigned(Math.abs(v) < 1e-9 ? 0 : v), plotW + 6, yy);
  }

  // Day / month separators, same positions as the main chart.
  ctx.strokeStyle = "#26303f";
  for (let i = Math.max(1, iStart); i <= iEnd; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    if (!cur || !prev) continue;
    const boundary =
      p.tf === "1d" ? cur.day.slice(0, 7) !== prev.day.slice(0, 7) : cur.day !== prev.day;
    if (boundary) {
      const xx = Math.round(x(i) - bw / 2) + 0.5;
      ctx.beginPath();
      ctx.moveTo(xx, 0);
      ctx.lineTo(xx, plotH);
      ctx.stroke();
    }
  }

  // Holding / flat span labels where a span is wide enough.
  ctx.font = "10px ui-sans-serif, system-ui, sans-serif";
  models.forEach(({ series, model }) => {
    const labelY = 9;
    const visibleSpans: { start: number; end: number; holding: boolean }[] = [];
    let spanCursor = iStart;
    for (const span of model.intervals) {
      if (span.end < iStart || span.start > iEnd) continue;
      const s0 = Math.max(iStart, span.start);
      const s1 = Math.min(iEnd, span.end);
      if (s0 > spanCursor) {
        visibleSpans.push({ start: spanCursor, end: s0 - 1, holding: false });
      }
      visibleSpans.push({ start: s0, end: s1, holding: true });
      spanCursor = Math.max(spanCursor, s1 + 1);
    }
    if (spanCursor <= iEnd) {
      visibleSpans.push({ start: spanCursor, end: iEnd, holding: false });
    }
    for (const span of visibleSpans) {
      const x0 = Math.max(0, x(span.start) - bw / 2);
      const x1 = Math.min(plotW, x(span.end) + bw / 2);
      if (x1 - x0 < 64) continue;
      if (span.holding) {
        ctx.fillStyle = hexA(series.color, 0.9);
        ctx.fillText("持倉", x0 + 4, labelY);
      } else {
        ctx.fillStyle = "rgba(125,138,160,0.8)";
        ctx.fillText("空手", x0 + 4, labelY);
      }
    }
  });
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";

  const zeroY = Math.min(plotH, Math.max(0, y(0)));

  for (const { series, model } of models) {
    // Realized cumulative: faint dashed auxiliary step line in the
    // strategy's color (jumps at each exit bar).
    // Per-bar step: horizontal across the bar's exact slot (same slot
    // as the candle above), vertical jump at the slot boundary, so an
    // exit's realized jump lands on the exit bar's slot, never half a
    // bar early/late.
    const rpts: { x: number; v: number }[] = [];
    for (let i = iStart; i <= iEnd; i++) {
      const v = model.realized[i] ?? model.baseline;
      rpts.push({ x: x(i) - bw / 2, v });
      rpts.push({ x: x(i) + bw / 2, v });
    }
    ctx.strokeStyle = hexA(series.color, 0.4);
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    rpts.forEach((pt, idx) => {
      if (idx === 0) ctx.moveTo(pt.x, y(pt.v));
      else ctx.lineTo(pt.x, y(pt.v));
    });
    ctx.stroke();
    ctx.setLineDash([]);

    // Mark-to-market main line as a per-bar step: each bar's value
    // (holding = that bar's close, exit bar = realized) is drawn
    // horizontally across the bar's exact slot — the same slot the
    // candle occupies in the main chart — and jumps vertically at
    // slot boundaries. The entry bar's slot therefore starts exactly
    // under the entry candle/marker and the exit bar's slot exactly
    // under the exit candle/marker; no diagonal interpolation can
    // shift a peak/trough half a bar away from its candle. Point i is
    // the bar index so the still-open segment can be drawn dashed.
    const pts: { x: number; v: number; i: number }[] = [];
    for (let i = iStart; i <= iEnd; i++) {
      const v = equityValueAt(model, i);
      pts.push({ x: x(i) - bw / 2, v, i });
      pts.push({ x: x(i) + bw / 2, v, i });
    }

    // Area fill toward the zero line, clamped to the plot edge when zero
    // is outside the visible range, in the strategy's color.
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1];
      const b = pts[k];
      if (!a || !b || a.x === b.x) continue;
      ctx.fillStyle = hexA(series.color, 0.07);
      ctx.beginPath();
      ctx.moveTo(a.x, zeroY);
      ctx.lineTo(a.x, y(a.v));
      ctx.lineTo(b.x, y(b.v));
      ctx.lineTo(b.x, zeroY);
      ctx.closePath();
      ctx.fill();
    }

    // Main line in the strategy's color; the still-open holding segment
    // (entry bar to the current tick tail) is dashed.
    const openStart = model.open !== null ? model.openStartIdx : -1;
    ctx.lineWidth = 1.8;
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1];
      const b = pts[k];
      if (!a || !b) continue;
      const dashed = openStart >= 0 && b.i > openStart;
      ctx.strokeStyle = series.color;
      ctx.setLineDash(dashed ? [5, 4] : []);
      ctx.beginPath();
      ctx.moveTo(a.x, y(a.v));
      ctx.lineTo(b.x, y(b.v));
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.lineWidth = 1;

    if (iEnd === lastIdx) {
      ctx.fillStyle = series.color;
      ctx.beginPath();
      ctx.arc(x(lastIdx), y(model.total), 3, 0, Math.PI * 2);
      ctx.fill();
      if (model.open !== null) {
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
      }
    }
  }

  // Visible high / low markers (across shown curves, colored by owner).
  const markExtreme = (idx: number, value: number, isHi: boolean, color: string) => {
    const cx = x(idx);
    const cy = y(value);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(cx, cy, 2.5, 0, Math.PI * 2);
    ctx.fill();
    const label = fmtEquitySigned(value);
    const w = ctx.measureText(label).width;
    const lx = Math.min(plotW - w - 2, Math.max(2, cx - w / 2));
    const ly = isHi ? Math.max(8, cy - 10) : Math.min(plotH - 8, cy + 10);
    ctx.fillText(label, lx, ly);
  };
  if (hiVal !== loVal) {
    markExtreme(hiIdx, hiVal, true, hiColor);
    markExtreme(loIdx, loVal, false, loColor);
  }

  // Current cumulative value tags on the right axis, one per shown curve
  // in its color, only when inside the visible value range (the header
  // always shows them); nudged apart when they would overlap.
  const tags = models
    .filter(({ model }) => model.total >= vMin && model.total <= vMax)
    .map(({ series, model }) => ({
      color: series.color,
      total: model.total,
      tagY: Math.min(plotH - 9, Math.max(9, y(model.total))),
    }))
    .sort((a, b) => a.tagY - b.tagY);
  for (let i = 1; i < tags.length; i++) {
    const prev = tags[i - 1];
    const cur = tags[i];
    if (prev && cur && cur.tagY - prev.tagY < 19) {
      cur.tagY = Math.min(plotH - 9, prev.tagY + 19);
    }
  }
  for (const tag of tags) {
    ctx.fillStyle = tag.color;
    ctx.fillRect(plotW + 1, tag.tagY - 9, axisW - 2, 18);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(fmtEquitySigned(tag.total), plotW + 6, tag.tagY);
  }

  // Crosshair: same bar index as the main chart, one dot per curve.
  if (p.crosshair !== null && p.crosshair >= iStart && p.crosshair <= iEnd) {
    const cx = x(p.crosshair);
    ctx.strokeStyle = COLORS.crosshair;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    for (const { series, model } of models) {
      const value = equityValueAt(model, p.crosshair);
      ctx.fillStyle = series.color;
      ctx.beginPath();
      ctx.arc(cx, y(value), 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#0d1117";
      ctx.stroke();
    }
  }
}
