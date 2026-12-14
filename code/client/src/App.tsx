import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import {
  applyIndicatorToggle,
  Chart,
  EquityChart,
  fmtBarDateTime,
  fmtBarLabel,
  fmtDay,
  fmtTimeTaipei,
  type EquitySeries,
  type Tf,
  type Toggles,
  type TradeMarker,
  type View,
} from "./chart";
import {
  computeDailyFractalMaskSegments,
  computeIndicators,
  dailyFractalMaskAt,
  type Bar,
  type DailyFractalMaskSegment,
  type Fractal,
} from "./indicators";
import {
  applyMaskedStrategyTick,
  applyStrategyTick,
  cloneMaskedStrategyState,
  cloneStrategyState,
  createMaskedStrategyState,
  createStrategyState,
  prevClosesFromHistory,
  simulateBars,
  simulateBarsMasked,
  summarizeMaskedTrades,
  summarizeTrades,
  type MaskColor,
  type MaskColorForDay,
  type MaskedStrategyState,
  type StrategyState,
  type StrategySummary,
  type Trade,
} from "./strategy";

type Status = ApiResponse<typeof api, "getStatus">;
type DayTicksResponse = ApiResponse<typeof api, "getDayTicks">;
type Mode = "live" | "backtest";

const TF_OPTIONS: { tf: Tf; label: string }[] = [
  { tf: "1d", label: "日K" },
  { tf: "60m", label: "60分" },
  { tf: "5m", label: "5分" },
  { tf: "1m", label: "1分" },
];

const INDICATOR_OPTIONS: { key: keyof Toggles; label: string }[] = [
  { key: "ma5", label: "MA5" },
  { key: "ma10", label: "MA10" },
  { key: "ma20", label: "MA20" },
  { key: "maMax", label: "MAX(MA5,MA10,MA20)" },
  { key: "maMin", label: "MIN(MA5,MA10,MA20)" },
  { key: "maMax510", label: "MAX(MA5,MA10)" },
  { key: "maMin510", label: "MIN(MA5,MA10)" },
  { key: "boll", label: "布林(20,2)" },
  { key: "vmc", label: "VuManChu Swing" },
  { key: "fractal", label: "分型（頂/底）" },
  { key: "dailyMask", label: "日K分型遮罩（底粉紅／頂粉綠）" },
  { key: "dailyStarMask", label: "日K星號分型遮罩（★底粉紅／★頂粉綠）" },
  { key: "kd", label: "KD(9,3,3)" },
  { key: "rsi", label: "RSI(14)" },
  { key: "macd", label: "MACD(12,26,9)" },
];

// Readout comparison text for a fractal's covered volume （涵蓋量， summed
// over merged constituents) vs the previous same-kind merged fractal:
// marked （★) only when volume is larger AND the retained extreme is
// more extreme (bottom lower / top higher).
function fractalCompareText(f: Fractal): string {
  const kindLabel = f.kind === "top" ? "頂" : "底";
  if (f.prevPrice === null || f.prevVolume === null) {
    return `無前一個${kindLabel}分型可比`;
  }
  const volUp = f.volume > f.prevVolume;
  const moreExtreme = f.kind === "top" ? f.price > f.prevPrice : f.price < f.prevPrice;
  const extremeWord = f.kind === "top" ? "更高" : "更低";
  const verdict = f.marked
    ? `量大且${extremeWord} ★記號`
    : volUp
      ? `量大但未${extremeWord}，不記號`
      : moreExtreme
        ? `${extremeWord}但量未放大，不記號`
        : `量未放大且未${extremeWord}，不記號`;
  return `vs 前${kindLabel} ${f.prevPrice.toLocaleString()}／涵蓋量 ${f.prevVolume.toLocaleString()}：${verdict}`;
}

// Backtest replay speed in ticks per second.
const SPEEDS = [1, 5, 20, 100, 500, 2000];

function defaultCount(tf: Tf): number {
  const w = typeof window !== "undefined" ? window.innerWidth : 900;
  const base = Math.round(w / (tf === "1d" ? 5 : 7));
  return Math.min(240, Math.max(55, base));
}

function lastSegmentLength(bars: Bar[]): number {
  let len = bars.length;
  for (let i = bars.length - 1; i > 0; i--) {
    const cur = bars[i];
    const prev = bars[i - 1];
    if (!cur || !prev) break;
    const gap =
      Date.parse(`${cur.day}T00:00:00Z`) - Date.parse(`${prev.day}T00:00:00Z`);
    if (gap > 16 * 86400000) {
      len = bars.length - i;
      break;
    }
  }
  return len;
}

// --- tick replay helpers ----------------------------------------------------
// Bar key s = epochDay(tradingDay) * 1140 + session minute offset, matching
// the server aggregation (night 15:00-05:00 = offset 0-839, day 08:45-13:45
// = offset 840-1139; closing ticks at 05:00:00 / 13:45 fold into the prior
// minute). A tick's bucket for a timeframe is floor(offset / bucketMinutes).

const SESSION_MINUTES = 1140;

function bucketMinutes(tf: Tf): number {
  switch (tf) {
    case "1d":
      return SESSION_MINUTES;
    case "60m":
      return 60;
    case "5m":
      return 5;
    case "1m":
      return 1;
  }
}

function epochDayOf(day: string): number {
  return Math.floor(
    Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) /
      86400000,
  );
}

/** Session minute offset of a tick, or -1 outside trading sessions. */
function offsetFromTs(ts: number): number {
  const taipeiMs = ts + 8 * 3600_000;
  const mins = Math.floor(taipeiMs / 60000) % 1440;
  const secs = Math.floor(ts / 1000) % 60;
  if (mins >= 900) return mins - 900; // night 15:00-23:59
  if (mins < 300) return 540 + mins; // night 00:00-04:59
  if (mins === 300 && secs === 0) return 839; // 05:00:00 close -> 04:59 bar
  if (mins >= 525 && mins < 825) return 840 + mins - 525; // day 08:45-13:44
  if (mins === 825) return SESSION_MINUTES - 1; // 13:45 close -> 13:44 bar
  return -1;
}

function bucketSOf(epochDay: number, ts: number, tf: Tf): number {
  const offset = Math.max(0, offsetFromTs(ts));
  const bucket = bucketMinutes(tf);
  return epochDay * SESSION_MINUTES + Math.floor(offset / bucket) * bucket;
}

/** Epoch ms of the start of the bucket containing this tick. */
function barTsOf(ts: number, tf: Tf): number {
  const offset = Math.max(0, offsetFromTs(ts));
  const bucket = bucketMinutes(tf);
  const taipeiMs = ts + 8 * 3600_000;
  const mins = Math.floor(taipeiMs / 60000) % 1440;
  const secs = Math.floor(ts / 1000) % 60;
  const fold = mins === 825 || (mins === 300 && secs === 0) ? 60000 : 0;
  return Math.floor(ts / 60000) * 60000 - (offset % bucket) * 60000 - fold;
}

/**
 * Tick/bar timestamp for display: the date is the trading day the tick
 * belongs to, the time is its actual Taipei wall-clock time
 * (centiseconds shown when the source has them). Night-session ticks
 * before midnight fall on the previous calendar evening, so taking the
 * date from ts alone would shift it one day back (-1) versus the
 * trading day shown everywhere else on the chart.
 */
function fmtTickTime(ts: number, tradingDay: string): string {
  const d = new Date(ts + 8 * 3600_000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  const ms = ts % 1000;
  const frac = ms !== 0 ? `.${String(Math.floor(ms / 10)).padStart(2, "0")}` : "";
  return `${fmtDay(tradingDay)} ${hh}:${mi}:${ss}${frac}`;
}

interface DayTicks {
  date: string;
  contract: string;
  epochDay: number;
  ts: number[];
  p: number[];
  q: number[];
  cumVol: number[];
  volume: number;
}

function decodeDayTicks(res: DayTicksResponse): DayTicks | null {
  if (res.fake || res.count === 0) return null;
  const ts = new Array<number>(res.dt.length);
  let cur = res.t0;
  for (let i = 0; i < res.dt.length; i++) {
    if (i > 0) cur += res.dt[i] ?? 0;
    ts[i] = cur;
  }
  const cumVol = new Array<number>(res.q.length);
  let vol = 0;
  for (let i = 0; i < res.q.length; i++) {
    vol += res.q[i] ?? 0;
    cumVol[i] = vol;
  }
  return {
    date: res.date,
    contract: res.contract ?? "",
    epochDay: epochDayOf(res.date),
    ts,
    p: res.p,
    q: res.q,
    cumVol,
    volume: res.volume,
  };
}

interface TickInfo {
  date: string;
  contract: string;
  dayIdx: number;
  tickIdx: number;
  dayTotal: number;
  ts: number;
  p: number;
  q: number;
  cumVol: number;
}

function makeTickInfo(day: DayTicks, dayIdx: number, tickIdx: number): TickInfo {
  return {
    date: day.date,
    contract: day.contract,
    dayIdx,
    tickIdx,
    dayTotal: day.ts.length,
    ts: day.ts[tickIdx] ?? 0,
    p: day.p[tickIdx] ?? 0,
    q: day.q[tickIdx] ?? 0,
    cumVol: day.cumVol[tickIdx] ?? 0,
  };
}

// --- strategy trade list helpers -------------------------------------------
// TX 每點 NT$200, 1 口. Amounts exclude 手續費與期交稅.
const POINT_VALUE = 200;
const MAX_RENDERED_TRADES = 1000;

function fmtSigned(value: number, digits = 0): string {
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${Math.abs(value).toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

function fmtMoney(points: number): string {
  const amount = points * POINT_VALUE;
  return `${amount < 0 ? "-" : ""}NT$${Math.abs(amount).toLocaleString()}`;
}

function fmtHolding(ms: number): string {
  if (ms < 0) return "—";
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}天 ${hours}時 ${mins}分`;
  if (hours > 0) return `${hours}時 ${mins}分 ${secs}秒`;
  if (mins > 0) return `${mins}分 ${secs}秒`;
  return `${secs}秒`;
}

interface TradeRowProps {
  id: number;
  entryTime: string;
  entryPrice: number;
  entryThreshold: number;
  entryThresholdLabel: string;
  exitTime: string;
  exitPrice: number | null;
  exitThreshold: number | null;
  exitThresholdLabel: string;
  holding: string;
  pnl: number;
  cumPnl: number;
  isOpen: boolean;
  upColor: string;
  downColor: string;
  /** Masked strategy only: direction + mask zone, e.g. 做多 · 粉紅區. */
  sideText?: string;
  /** Hex color for sideText (mask pink / green). */
  sideColor?: string;
  /** Exit annotation, e.g. 遮罩換色平倉 for a mask-flip forced close. */
  exitNote?: string;
}

const TradeRow = memo(function TradeRow(props: TradeRowProps) {
  const pnlColor = props.pnl > 0 ? props.upColor : props.pnl < 0 ? props.downColor : "#aeb9cc";
  const cumColor =
    props.cumPnl > 0 ? props.upColor : props.cumPnl < 0 ? props.downColor : "#aeb9cc";
  return (
    <tr className={`border-b border-[#1c2431] ${props.isOpen ? "bg-[#1a2436]" : ""}`}>
      <td className="px-2 py-1.5 text-[#7d8aa0]">{props.id}</td>
      <td className="whitespace-nowrap px-2 py-1.5">
        {props.entryTime}
        {props.sideText && (
          <span className="block text-[10px]" style={{ color: props.sideColor }}>
            {props.sideText}
          </span>
        )}
      </td>
      <td className="whitespace-nowrap px-2 py-1.5 text-right">
        {props.entryPrice.toLocaleString()}
        <span className="block text-[10px] text-[#7d8aa0]">
          {props.entryThresholdLabel} {props.entryThreshold.toFixed(1)}
        </span>
      </td>
      <td className="whitespace-nowrap px-2 py-1.5">
        {props.isOpen ? <span className="text-[#f5c542]">持倉中</span> : props.exitTime}
        {!props.isOpen && props.exitNote && (
          <span className="block text-[10px] text-[#f5c542]">{props.exitNote}</span>
        )}
      </td>
      <td className="whitespace-nowrap px-2 py-1.5 text-right">
        {props.exitPrice !== null ? props.exitPrice.toLocaleString() : "—"}
        {props.isOpen && <span className="block text-[10px] text-[#7d8aa0]">目前價</span>}
        {!props.isOpen && props.exitThreshold !== null && (
          <span className="block text-[10px] text-[#7d8aa0]">
            {props.exitThresholdLabel} {props.exitThreshold.toFixed(1)}
          </span>
        )}
      </td>
      <td className="whitespace-nowrap px-2 py-1.5">{props.holding}</td>
      <td className="whitespace-nowrap px-2 py-1.5 text-right" style={{ color: pnlColor }}>
        {fmtSigned(props.pnl)}
        {props.isOpen && <span className="text-[10px] text-[#7d8aa0]"> 浮動</span>}
      </td>
      <td className="whitespace-nowrap px-2 py-1.5 text-right" style={{ color: cumColor }}>
        {fmtSigned(props.cumPnl)}
      </td>
    </tr>
  );
});

// Strategy color, shared by the equity curve, chart markers and panel.
const STRATEGY_COLOR = "#38bdf8";

interface PanelRow {
  trade: Trade;
  pnl: number;
  cumPnl: number;
  isOpen: boolean;
}

// Chronological rows with cumulative P&L (open trade counts floating),
// rendered newest-first so each new trade appears at the top. Short
// trades (mask-filtered strategy in a green zone) value P&L in reverse.
function makeTradeRows(trades: Trade[], currentPrice: number | null): PanelRow[] {
  let cum = 0;
  const rows = trades.map((t) => {
    const isOpen = t.exitPrice === null;
    const dir = t.side === "short" ? -1 : 1;
    const pnl = isOpen
      ? currentPrice !== null
        ? (currentPrice - t.entryPrice) * dir
        : 0
      : ((t.exitPrice ?? t.entryPrice) - t.entryPrice) * dir;
    cum += pnl;
    return { trade: t, pnl, cumPnl: cum, isOpen };
  });
  return rows.reverse().slice(0, MAX_RENDERED_TRADES);
}

// --- daily-fractal mask lookup for the strategy filter ----------------------
// Resolves the 日K分型遮罩 color of one trading day from daily bars.
// Live mode uses the full merged daily-fractal sequence (the same list
// the chart mask displays). Backtest (asOf) recomputes the segments as
// of the last trading day BEFORE the asked day — a day's color is set
// by fractals confirmed through the previous trading day (the mask
// takes effect the day after confirmation), so a later overlap merge
// cannot change a day's color before it actually confirms. Results are
// cached per day inside the returned closure.
function makeMaskColorLookup(dailyBars: Bar[], asOf: boolean): MaskColorForDay {
  const cache = new Map<string, MaskColor | null>();
  const fullSegments = asOf ? null : computeDailyFractalMaskSegments(dailyBars);
  return (day: string): MaskColor | null => {
    const hit = cache.get(day);
    if (hit !== undefined) return hit;
    let color: MaskColor | null = null;
    if (fullSegments) {
      color = dailyFractalMaskAt(fullSegments, day)?.color ?? null;
    } else {
      let prevDay = "";
      for (let i = dailyBars.length - 1; i >= 0; i--) {
        const d = dailyBars[i]?.day ?? "";
        if (d < day) {
          prevDay = d;
          break;
        }
      }
      const segments = computeDailyFractalMaskSegments(dailyBars, prevDay);
      color = dailyFractalMaskAt(segments, day)?.color ?? null;
    }
    cache.set(day, color);
    return color;
  };
}

interface StrategyPanelProps {
  ariaLabel: string;
  title: string;
  subtitle: string;
  color: string;
  toggleLabel: string;
  on: boolean;
  onToggle: (on: boolean) => void;
  summary: StrategySummary;
  rows: PanelRow[];
  totalTrades: number;
  currentPrice: number | null;
  mode: Mode;
  tf: Tf;
  /** Epoch ms "now" for the open trade's holding time. */
  nowTs: number | null;
  /** Trading day "now" (live daily holding time is counted in calendar days). */
  nowDay: string | null;
  upColor: string;
  downColor: string;
  /** Actual range the strategy numbers were computed over. */
  rangeLabel: string;
  note: string;
  emptyText: string;
  computing: boolean;
  progress: string | null;
  error: string | null;
  onRetry: () => void;
  retryLabel: string;
  entryThresholdLabel: string;
  exitThresholdLabel: string;
  /** Mask-filter （遮罩過濾） switch shown next to the strategy toggle. */
  maskFilterOn?: boolean;
  onMaskFilterToggle?: (on: boolean) => void;
  /** Per-zone summaries shown while the mask filter is on. */
  maskBreakdown?: { pink: StrategySummary; green: StrategySummary } | null;
}

// One zone's stats line in the mask breakdown: 筆數/勝率/總點數/NT$/平均/最大回撤.
function MaskSummaryLine(props: {
  label: string;
  color: string;
  summary: StrategySummary;
  upColor: string;
  downColor: string;
}) {
  const s = props.summary;
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-3">
      <span className="font-semibold" style={{ color: props.color }}>
        {props.label}
      </span>
      <span>已平倉 {s.closedCount.toLocaleString()} 筆</span>
      <span>勝率 {s.winRate !== null ? `${s.winRate.toFixed(1)}%` : "—"}</span>
      <span>
        總損益{" "}
        <span
          className="font-semibold"
          style={{
            color: s.totalPnl > 0 ? props.upColor : s.totalPnl < 0 ? props.downColor : "#d6deeb",
          }}
        >
          {fmtSigned(s.totalPnl)} 點
        </span>{" "}
        ({fmtMoney(s.totalPnl)})
      </span>
      <span>平均 {s.avgPnl !== null ? `${fmtSigned(s.avgPnl, 1)} 點` : "—"}</span>
      <span>最大回撤 {s.maxDrawdown.toLocaleString()} 點</span>
      {s.openTrade && <span className="text-[#f5c542]">持倉中</span>}
    </span>
  );
}

// Strategy performance summary + trade list with its toggle; updates
// tick-by-tick in backtest replay.
function StrategyPanel(props: StrategyPanelProps) {
  const summary = props.summary;
  return (
    <section
      aria-label={props.ariaLabel}
      className="flex shrink-0 flex-col border-t border-[#232a36] bg-[#0f141d]"
      style={props.on ? { height: "min(330px, 42dvh)" } : undefined}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
        <span
          className="inline-block h-[3px] w-4 rounded"
          style={{ backgroundColor: props.color }}
        />
        <h2 className="text-sm font-semibold">{props.title}</h2>
        <span className="text-xs text-[#7d8aa0]">{props.subtitle}</span>
        <span className="ml-auto flex items-center gap-3">
          {props.onMaskFilterToggle && (
            <label className="flex min-h-8 cursor-pointer items-center gap-1.5 text-sm text-[#aeb9cc]">
              <input
                type="checkbox"
                aria-label="遮罩過濾開關"
                checked={props.maskFilterOn ?? false}
                onChange={(e) => props.onMaskFilterToggle?.(e.target.checked)}
                className="h-4 w-4 accent-[#2a4a7f]"
              />
              遮罩過濾
            </label>
          )}
          <label className="flex min-h-8 cursor-pointer items-center gap-1.5 text-sm text-[#aeb9cc]">
            <input
              type="checkbox"
              aria-label={props.toggleLabel}
              checked={props.on}
              onChange={(e) => props.onToggle(e.target.checked)}
              className="h-4 w-4 accent-[#2a4a7f]"
            />
            {props.toggleLabel}
          </label>
        </span>
      </div>
      {props.on && (
        <>
          <div className="flex flex-wrap gap-x-4 gap-y-1 px-3 pb-1.5 font-mono text-xs text-[#aeb9cc]">
            <span>
              總損益{" "}
              <span
                className="text-sm font-semibold"
                style={{
                  color:
                    summary.totalPnl > 0
                      ? props.upColor
                      : summary.totalPnl < 0
                        ? props.downColor
                        : "#d6deeb",
                }}
              >
                {fmtSigned(summary.totalPnl)} 點
              </span>{" "}
              ({fmtMoney(summary.totalPnl)})
            </span>
            <span>已平倉 {summary.closedCount.toLocaleString()} 次</span>
            <span>
              勝率{" "}
              {summary.winRate !== null ? `${summary.winRate.toFixed(1)}%` : "—"}
            </span>
            <span>
              平均每筆{" "}
              {summary.avgPnl !== null ? `${fmtSigned(summary.avgPnl, 1)} 點` : "—"}
            </span>
            <span>
              最大獲利{" "}
              {summary.maxWin !== null ? `${fmtSigned(summary.maxWin)} 點` : "—"}
            </span>
            <span>
              最大虧損{" "}
              {summary.maxLoss !== null ? `${fmtSigned(summary.maxLoss)} 點` : "—"}
            </span>
            <span>最大回撤 {summary.maxDrawdown.toLocaleString()} 點</span>
            <span>
              {summary.openTrade
                ? `持倉中 1 口 @ ${summary.openTrade.entryPrice.toLocaleString()}（浮動 ${fmtSigned(summary.floatingPnl)} 點）`
                : "空手"}
            </span>
          </div>
          {props.maskBreakdown && (
            <div className="flex flex-col gap-y-0.5 px-3 pb-1.5 font-mono text-xs text-[#aeb9cc]">
              <MaskSummaryLine
                label="粉紅區多單"
                color="#ff8fab"
                summary={props.maskBreakdown.pink}
                upColor={props.upColor}
                downColor={props.downColor}
              />
              <MaskSummaryLine
                label="粉綠區空單"
                color="#3ddc97"
                summary={props.maskBreakdown.green}
                upColor={props.upColor}
                downColor={props.downColor}
              />
            </div>
          )}
          <p className="px-3 pb-1 font-mono text-xs text-[#aeb9cc]">
            {props.rangeLabel}
          </p>
          <p className="px-3 pb-1.5 text-xs text-[#7d8aa0]">
            {props.note} TX 每點 NT$200，未扣手續費與期交稅。
            {props.totalTrades > MAX_RENDERED_TRADES &&
              ` 清單顯示最新 ${MAX_RENDERED_TRADES.toLocaleString()} 筆，共 ${props.totalTrades.toLocaleString()} 筆。`}
          </p>
          {props.progress && (
            <p className="px-3 pb-1.5 text-xs text-[#f5c542]">{props.progress}</p>
          )}
          {props.error && (
            <p className="px-3 pb-1.5 text-xs text-[#ff8a94]">
              {props.error}
              <button
                type="button"
                aria-label={props.retryLabel}
                onClick={props.onRetry}
                className="ml-2 min-h-8 rounded border border-[#2a3444] px-2 text-[#d6deeb]"
              >
                重新計算策略
              </button>
            </p>
          )}
          <div className="min-h-0 flex-1 overflow-auto px-1 pb-1">
            {props.rows.length > 0 ? (
              <table className="w-full min-w-[720px] border-collapse font-mono text-xs text-[#d6deeb]">
                <thead className="sticky top-0 bg-[#151a23] text-left text-[#7d8aa0]">
                  <tr>
                    <th className="px-2 py-1.5 font-medium">#</th>
                    <th className="px-2 py-1.5 font-medium">進場時間</th>
                    <th className="px-2 py-1.5 text-right font-medium">進場價</th>
                    <th className="px-2 py-1.5 font-medium">出場時間</th>
                    <th className="px-2 py-1.5 text-right font-medium">出場價</th>
                    <th className="px-2 py-1.5 font-medium">持有時間</th>
                    <th className="px-2 py-1.5 text-right font-medium">損益（點）</th>
                    <th className="px-2 py-1.5 text-right font-medium">累計損益（點）</th>
                  </tr>
                </thead>
                <tbody>
                  {props.rows.map(({ trade, pnl, cumPnl, isOpen }) => (
                    <TradeRow
                      key={trade.id}
                      id={trade.id}
                      entryTime={
                        props.mode === "live" && props.tf === "1d"
                          ? fmtDay(trade.entryDay)
                          : fmtTickTime(trade.entryTs, trade.entryDay)
                      }
                      entryPrice={trade.entryPrice}
                      entryThreshold={trade.entryThreshold}
                      entryThresholdLabel={
                        props.maskBreakdown
                          ? trade.side === "long"
                            ? "MAX MA"
                            : "MIN MA"
                          : props.entryThresholdLabel
                      }
                      sideText={
                        props.maskBreakdown
                          ? trade.side === "long"
                            ? "做多 · 粉紅區"
                            : "做空 · 粉綠區"
                          : undefined
                      }
                      sideColor={trade.maskColor === "green" ? "#3ddc97" : "#ff8fab"}
                      exitNote={
                        trade.exitReason === "maskFlip" ? "遮罩換色平倉" : undefined
                      }
                      exitTime={
                        trade.exitTs !== null
                          ? props.mode === "live" && props.tf === "1d" && trade.exitDay
                            ? fmtDay(trade.exitDay)
                            : fmtTickTime(trade.exitTs, trade.exitDay ?? trade.entryDay)
                          : ""
                      }
                      exitPrice={isOpen ? props.currentPrice : trade.exitPrice}
                      exitThreshold={trade.exitThreshold}
                      exitThresholdLabel={
                        props.maskBreakdown
                          ? trade.side === "long"
                            ? "MIN MA"
                            : "MAX MA"
                          : props.exitThresholdLabel
                      }
                      holding={fmtHolding(
                        props.mode === "live" && props.tf === "1d"
                          ? // Daily bars start at the previous evening's
                            // night open (and a holiday-shortened day can
                            // share its start with the next trading day),
                            // so count holding time in calendar days
                            // between trading days instead of bar starts.
                            Date.parse(
                              `${trade.exitDay ?? props.nowDay ?? trade.entryDay}T00:00:00Z`,
                            ) - Date.parse(`${trade.entryDay}T00:00:00Z`)
                          : (trade.exitTs ?? props.nowTs ?? trade.entryTs) -
                            trade.entryTs,
                      )}
                      pnl={pnl}
                      cumPnl={cumPnl}
                      isOpen={isOpen}
                      upColor={props.upColor}
                      downColor={props.downColor}
                    />
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="px-2 py-3 text-sm text-[#7d8aa0]">
                {props.computing ? "策略計算中…" : props.emptyText}
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const statusQuery = useQuery({
    queryKey: ["status"],
    queryFn: () => api.getStatus({}),
    refetchInterval: 60000,
  });
  const status: Status | undefined = statusQuery.data;
  const coverage = status?.coverage;
  const catalog = status?.catalog;

  const [mode, setMode] = useState<Mode>("live");
  const [tf, setTf] = useState<Tf>("1d");
  // Every indicator has its own independent switch and defaults to off:
  // first load / reload shows only candles + volume until the user opts in.
  // State lives here (not per-mode/per-TF), so it survives timeframe and
  // live/backtest switches and tick playback.
  const [toggles, setToggles] = useState<Toggles>({
    ma5: false,
    ma10: false,
    ma20: false,
    maMax: false,
    maMin: false,
    maMax510: false,
    maMin510: false,
    boll: false,
    vmc: false,
    fractal: false,
    dailyMask: false,
    dailyStarMask: false,
    kd: false,
    rsi: false,
    macd: false,
  });
  const [showIndicators, setShowIndicators] = useState(false);
  const [redUp, setRedUp] = useState(true);
  // 日K分型遮罩 / 日K星號分型遮罩 (mutually exclusive, sharing this data):
  // daily bars for the FULL daily history (fetched only while either
  // toggle is on, then cached across timeframe/mode switches;
  // refetched when the daily coverage changes). The mask state at any
  // visible bar depends on the last daily fractal confirmed before it,
  // which can predate the loaded intraday window, hence the
  // full-history fetch rather than reusing the displayed bars. The bars
  // themselves are kept (not just the segments) so backtest replay can
  // recompute the mask as of the replay day — an overlap merge that
  // only confirms later must not change earlier colors early.
  const [dailyMaskBars, setDailyMaskBars] = useState<Bar[]>([]);
  const [dailyMaskLoading, setDailyMaskLoading] = useState(false);
  const [dailyMaskError, setDailyMaskError] = useState<string | null>(null);
  // Coverage key (maxDay:dailyBarCount) the cached daily bars were built
  // from; null forces a (re)fetch while the toggle is on.
  const [dailyMaskForKey, setDailyMaskForKey] = useState<string | null>(null);
  const dailyMaskGenRef = useRef(0);
  // Main chart height: null = tall CSS default (~50% taller than the old
  // flex-fill layout); dragging the divider below the chart sets an
  // explicit pixel height. Double-clicking the divider resets to default.
  const [chartH, setChartH] = useState<number | null>(null);
  const chartMainRef = useRef<HTMLElement | null>(null);
  const chartDragRef = useRef<{ startY: number; startH: number } | null>(null);
  const clampChartH = (h: number) => Math.min(1600, Math.max(240, Math.round(h)));
  const upColor = redUp ? "#f23645" : "#089981";
  const downColor = redUp ? "#089981" : "#f23645";

  // Live mode bars (completed bars from the DB).
  const [bars, setBars] = useState<Bar[]>([]);
  const [cursor, setCursor] = useState(-1);
  const [view, setView] = useState<View>({ right: 0, count: 120 });
  const [crosshair, setCrosshair] = useState<number | null>(null);
  const [hasMoreBefore, setHasMoreBefore] = useState(false);
  const [hasMoreAfter, setHasMoreAfter] = useState(false);
  const [loadingBars, setLoadingBars] = useState(false);
  const [chartError, setChartError] = useState<string | null>(null);

  // Backtest tick replay state: completed history bars + the forming bar
  // built tick-by-tick from the current trading day's ticks. Nothing after
  // the current tick is ever in these arrays.
  const [btHistory, setBtHistory] = useState<Bar[]>([]);
  const [btForming, setBtForming] = useState<Bar | null>(null);
  const [btTickInfo, setBtTickInfo] = useState<TickInfo | null>(null);
  const [btInfo, setBtInfo] = useState<{ totalTicks: number; days: number } | null>(null);
  const [appliedTicks, setAppliedTicks] = useState(0);
  const [btNotice, setBtNotice] = useState<string | null>(null);
  const [btLoadingDay, setBtLoadingDay] = useState(false);
  const [seekDrag, setSeekDrag] = useState<number | null>(null);

  const [btFrom, setBtFrom] = useState("");
  const [btTo, setBtTo] = useState("");
  const [btApplied, setBtApplied] = useState<{ from: string; to: string } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(100);

  // Strategy: TICK > MAX(MA5,MA10,MA20) buy 1, TICK < MIN(...) close.
  // Uses the current timeframe's MA, default on, independent of the MA
  // indicator display toggles. Backtest trades accumulate tick-by-tick;
  // live trades simulate from loaded bar closes.
  const [strategyOn, setStrategyOn] = useState(true);
  // 遮罩過濾 (mask filter): strategy 1 gated by the 日K分型遮罩 — pink
  // zone long only, green zone short only, no mask no trading. Default
  // on per the user's request; turning it off restores plain strategy 1
  // for comparison. Needs the full daily bars (dailyMaskBars), which are
  // fetched while the filter is on just like for the chart mask.
  const [maskFilterOn, setMaskFilterOn] = useState(true);
  const [btTrades, setBtTrades] = useState<Trade[]>([]);
  const [strategyComputing, setStrategyComputing] = useState(false);
  const [strategyProgress, setStrategyProgress] = useState<string | null>(null);
  const [strategyError, setStrategyError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const barsRef = useRef<Bar[]>([]);
  const cursorRef = useRef(-1);
  const viewRef = useRef(view);
  const tfRef = useRef(tf);
  const modeRef = useRef(mode);
  const speedRef = useRef(speed);
  const hasMoreBeforeRef = useRef(false);
  const hasMoreAfterRef = useRef(false);
  const genRef = useRef(0);
  const loadingOlderRef = useRef(false);
  const loadingNewerRef = useRef(false);
  const importLoopRef = useRef(false);
  const datesTouchedRef = useRef(false);
  // Backtest refs (playback loop reads these, not stale state).
  const btDaysRef = useRef<string[]>([]);
  const btCountsRef = useRef<number[]>([]);
  const btCumBeforeRef = useRef<number[]>([]);
  const btDayIdxRef = useRef(0);
  const btTickIdxRef = useRef(-1);
  const btHistoryRef = useRef<Bar[]>([]);
  const btFormingRef = useRef<Bar | null>(null);
  const dayTicksCacheRef = useRef(new Map<string, DayTicks>());
  const badDaysRef = useRef(new Set<string>());
  const advancingRef = useRef(false);
  const strategyOnRef = useRef(true);
  const maskFilterOnRef = useRef(true);
  const strategyStateRef = useRef<StrategyState | null>(null);
  const maskedStateRef = useRef<MaskedStrategyState | null>(null);
  const dailyMaskBarsRef = useRef<Bar[]>([]);
  dailyMaskBarsRef.current = dailyMaskBars;
  // True only when the strategy state exactly matches the current replay
  // tick; advance() evaluates ticks only then (seek/TF/range recompute).
  const strategySyncedRef = useRef(false);
  const strategyComputingRef = useRef(false);
  const strategyGenRef = useRef(0);
  barsRef.current = bars;
  cursorRef.current = cursor;
  viewRef.current = view;
  tfRef.current = tf;
  modeRef.current = mode;
  speedRef.current = speed;
  hasMoreBeforeRef.current = hasMoreBefore;
  hasMoreAfterRef.current = hasMoreAfter;

  const revealedBars = useMemo(
    () =>
      mode === "live"
        ? cursor >= 0
          ? bars.slice(0, cursor + 1)
          : []
        : btForming
          ? [...btHistory, btForming]
          : btHistory,
    [mode, bars, cursor, btHistory, btForming],
  );
  // Fractals are judged on closed bars only: in backtest replay the
  // forming bar is excluded until it closes (the next bucket's first tick
  // finalizes it into history; at a trading day's last tick it can receive
  // no more ticks, so it already counts as closed). Live bars are all
  // completed. Other indicators keep using the forming bar's live value.
  const closedBarCount =
    mode === "backtest" &&
    btForming &&
    !(btTickInfo && btTickInfo.tickIdx >= btTickInfo.dayTotal - 1)
      ? revealedBars.length - 1
      : revealedBars.length;
  const indicators = useMemo(
    () => computeIndicators(revealedBars, closedBarCount),
    [revealedBars, closedBarCount],
  );
  const lastBar = revealedBars[revealedBars.length - 1];
  const readoutIdx =
    crosshair !== null && crosshair < revealedBars.length
      ? crosshair
      : revealedBars.length - 1;
  const readoutBar = readoutIdx >= 0 ? revealedBars[readoutIdx] : undefined;
  const prevBar = readoutIdx > 0 ? revealedBars[readoutIdx - 1] : undefined;
  const readoutFractals = toggles.fractal
    ? indicators.fractals.filter((f) => f.index === readoutIdx)
    : [];
  // Daily-fractal mask segments handed to the charts (日K分型遮罩, or
  // 日K星號分型遮罩 when that toggle is on — only ★-marked daily
  // fractals switch its color): only those already in effect by the
  // last revealed bar's trading day. Live/history view uses the full
  // merged daily-fractal sequence. Backtest replay is
  // as-of: only daily fractals confirmed through the last CLOSED
  // trading day participate (the previous trading day while the
  // current day is still forming; the current day once its last tick
  // has closed it), so a later overlap merge cannot suppress or move
  // an earlier color before the later constituent actually confirms —
  // the merge (and its mask repaint) happens at that confirmation.
  const lastRevealedDay = revealedBars[revealedBars.length - 1]?.day;
  const btDayClosed =
    btTickInfo !== null && btTickInfo.tickIdx >= btTickInfo.dayTotal - 1;
  const maskOn = toggles.dailyMask || toggles.dailyStarMask;
  // The mask background also shows while the strategy mask filter is on
  // (even when neither chart mask toggle is), so the zones the filter
  // trades in stay visible; the segments are the plain 日K分型遮罩 ones
  // unless the star-mask toggle is explicitly on.
  const maskShown = maskOn || (strategyOn && maskFilterOn);
  const visibleMaskSegments = useMemo<DailyFractalMaskSegment[] | undefined>(() => {
    if (!maskShown) return undefined;
    if (!lastRevealedDay) return [];
    let confirmedThroughDay: string | undefined;
    if (mode === "backtest") {
      if (btDayClosed) {
        confirmedThroughDay = lastRevealedDay;
      } else {
        // Last trading day before the replay day ("" = none yet).
        confirmedThroughDay = "";
        for (let i = dailyMaskBars.length - 1; i >= 0; i--) {
          const day = dailyMaskBars[i]?.day ?? "";
          if (day < lastRevealedDay) {
            confirmedThroughDay = day;
            break;
          }
        }
      }
    }
    return computeDailyFractalMaskSegments(dailyMaskBars, confirmedThroughDay, {
      markedOnly: toggles.dailyStarMask,
    }).filter((s) => s.fromDay <= lastRevealedDay);
  }, [maskShown, toggles.dailyStarMask, dailyMaskBars, mode, lastRevealedDay, btDayClosed]);
  const readoutMask =
    maskShown && readoutBar && visibleMaskSegments
      ? dailyFractalMaskAt(visibleMaskSegments, readoutBar.day)
      : null;
  const maskLabel = toggles.dailyStarMask ? "日K星號分型遮罩" : "日K分型遮罩";

  // Live mode simulates the strategy on loaded bar closes; backtest
  // trades come from tick-by-tick replay state. Neither ever includes
  // future data, and both follow the current timeframe.
  const liveTrades = useMemo(() => {
    if (mode !== "live" || !strategyOn) return [];
    if (maskFilterOn) {
      // Mask colors come from the full daily history (a bar's zone can
      // be set by a fractal confirmed long before the loaded window);
      // until those bars arrive there are no masked trades to show.
      if (dailyMaskBars.length === 0) return [];
      return simulateBarsMasked(
        revealedBars,
        makeMaskColorLookup(dailyMaskBars, false),
      );
    }
    return simulateBars(revealedBars);
  }, [mode, strategyOn, maskFilterOn, dailyMaskBars, revealedBars]);
  const displayTrades = mode === "live" ? liveTrades : btTrades;
  const currentPrice =
    mode === "backtest" ? (btTickInfo?.p ?? lastBar?.c ?? null) : (lastBar?.c ?? null);
  const maskedSummary = useMemo(
    () => (maskFilterOn ? summarizeMaskedTrades(displayTrades, currentPrice) : null),
    [maskFilterOn, displayTrades, currentPrice],
  );
  const strategySummary = useMemo(
    () => maskedSummary?.total ?? summarizeTrades(displayTrades, currentPrice),
    [maskedSummary, displayTrades, currentPrice],
  );
  // The exact range behind the strategy numbers, shown in the panel:
  // live mode simulates over the currently loaded (revealed)
  // bars only — not all history — so the label tracks the first/last
  // participating bar and the bar count as timeframe switches and
  // older-bar loading change them; backtest shows the applied date
  // range and the current tick.
  const calcRangeLabel = useMemo(() => {
    if (mode === "backtest") {
      if (!btApplied) return "計算範圍：回測尚未套用日期範圍";
      return `計算範圍：回測 ${fmtDay(btApplied.from)} ～ ${fmtDay(btApplied.to)} · 目前 tick ${
        btTickInfo ? fmtTickTime(btTickInfo.ts, btTickInfo.date) : "—"
      }（逐筆 tick 模擬）`;
    }
    const first = revealedBars[0];
    const last = revealedBars[revealedBars.length - 1];
    if (!first || !last) return "計算範圍：尚無K棒";
    return `計算範圍：${fmtBarDateTime(first, tf)} ～ ${fmtBarDateTime(last, tf)}（目前載入的 ${revealedBars.length.toLocaleString()} 根K棒，一般模式以收盤價模擬）`;
  }, [mode, btApplied, btTickInfo, revealedBars, tf]);
  const tradeMarkers = useMemo<TradeMarker[]>(() => {
    if (!strategyOn) return [];
    const markers: TradeMarker[] = [];
    for (const t of displayTrades) {
      // Masked trades are colored by their zone (pink long / green
      // short); a short entry marks as a sell, its cover as a buy.
      const color =
        maskFilterOn && t.maskColor
          ? t.maskColor === "pink"
            ? "#ff8fab"
            : "#3ddc97"
          : STRATEGY_COLOR;
      markers.push({
        bucketS: t.entryBucketS,
        kind: t.side === "short" ? "sell" : "buy",
        price: t.entryPrice,
        label: t.side === "short" ? "S" : "B",
        color,
      });
      if (t.exitBucketS !== null && t.exitPrice !== null) {
        markers.push({
          bucketS: t.exitBucketS,
          kind: t.side === "short" ? "buy" : "sell",
          price: t.exitPrice,
          label: t.side === "short" ? "B" : "S",
          color,
        });
      }
    }
    return markers;
  }, [displayTrades, strategyOn, maskFilterOn]);
  const equitySeries = useMemo<EquitySeries[]>(
    () =>
      strategyOn
        ? [
            {
              id: "s1",
              label: "策略一",
              color: STRATEGY_COLOR,
              trades: displayTrades,
            },
          ]
        : [],
    [displayTrades, strategyOn],
  );
  const tradeRows = useMemo(
    () => makeTradeRows(displayTrades, currentPrice),
    [displayTrades, currentPrice],
  );

  // --- live data loading ----------------------------------------------------
  const loadLive = useCallback(async (nextTf: Tf) => {
    const gen = ++genRef.current;
    strategyGenRef.current++;
    strategySyncedRef.current = false;
    strategyComputingRef.current = false;
    setStrategyComputing(false);
    setStrategyProgress(null);
    setLoadingBars(true);
    setChartError(null);
    setPlaying(false);
    try {
      const res = await api.getBars({ tf: nextTf, endS: null, limit: 1800 });
      if (gen !== genRef.current) return;
      setBars(res.bars);
      setCursor(res.bars.length - 1);
      setHasMoreBefore(res.hasMoreBefore);
      setHasMoreAfter(false);
      setCrosshair(null);
      setView({
        right: res.bars.length - 1 + 3,
        count: Math.min(defaultCount(nextTf), Math.max(15, lastSegmentLength(res.bars) + 5)),
      });
    } catch (err) {
      if (gen === genRef.current) {
        setChartError(err instanceof Error ? err.message : "載入K線失敗");
      }
    } finally {
      if (gen === genRef.current) setLoadingBars(false);
    }
  }, []);

  const fetchOlder = useCallback(async () => {
    if (loadingOlderRef.current || !hasMoreBeforeRef.current) return;
    const first =
      modeRef.current === "backtest"
        ? (btHistoryRef.current[0] ?? btFormingRef.current ?? undefined)
        : barsRef.current[0];
    if (!first) return;
    loadingOlderRef.current = true;
    const gen = genRef.current;
    try {
      const res = await api.getBars({ tf: tfRef.current, endS: first.s - 1, limit: 1000 });
      if (gen !== genRef.current || res.bars.length === 0) {
        if (gen === genRef.current) setHasMoreBefore(res.hasMoreBefore);
        return;
      }
      const added = res.bars.length;
      if (modeRef.current === "backtest") {
        const next = [...res.bars, ...btHistoryRef.current];
        btHistoryRef.current = next;
        setBtHistory(next);
      } else {
        setBars((prev) => [...res.bars, ...prev]);
        setCursor((c) => c + added);
      }
      setView((v) => ({ right: v.right + added, count: v.count }));
      setCrosshair((c) => (c === null ? null : c + added));
      setHasMoreBefore(res.hasMoreBefore);
    } catch {
      // Keep current bars; next pan retries.
    } finally {
      loadingOlderRef.current = false;
    }
  }, []);

  const fetchNewer = useCallback(async (limit = 800): Promise<number> => {
    if (loadingNewerRef.current || !hasMoreAfterRef.current) return 0;
    const last = barsRef.current[barsRef.current.length - 1];
    if (!last) return 0;
    loadingNewerRef.current = true;
    const gen = genRef.current;
    try {
      const res = await api.getBarsAfter({
        tf: tfRef.current,
        afterS: last.s,
        upToS: null,
        limit,
      });
      if (gen !== genRef.current) return 0;
      if (res.bars.length > 0) {
        setBars((prev) => {
          const seen = new Set(prev.map((b) => b.s));
          return [...prev, ...res.bars.filter((b) => !seen.has(b.s))];
        });
      }
      setHasMoreAfter(res.hasMoreAfter);
      return res.bars.length;
    } catch {
      return 0;
    } finally {
      loadingNewerRef.current = false;
    }
  }, []);

  // --- backtest tick loading --------------------------------------------------
  const fetchDayTicks = useCallback(async (date: string): Promise<DayTicks | null> => {
    const cached = dayTicksCacheRef.current.get(date);
    if (cached) {
      dayTicksCacheRef.current.delete(date);
      dayTicksCacheRef.current.set(date, cached);
      return cached;
    }
    const res = await api.getDayTicks({ date });
    const decoded = decodeDayTicks(res);
    if (decoded) {
      const cache = dayTicksCacheRef.current;
      cache.set(date, decoded);
      while (cache.size > 6) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined || oldest === date) break;
        cache.delete(oldest);
      }
    }
    return decoded;
  }, []);

  const preloadDay = useCallback(
    (dayIdx: number) => {
      const date = btDaysRef.current[dayIdx];
      if (!date || dayTicksCacheRef.current.has(date) || badDaysRef.current.has(date)) return;
      void fetchDayTicks(date).catch(() => undefined);
    },
    [fetchDayTicks],
  );

  // Load the first loadable trading day at or after dayIdx, skipping
  // non-trading fake files and corrupt source files with a visible notice.
  const loadDayAtOrAfter = useCallback(
    async (dayIdx: number): Promise<{ dayIdx: number; ticks: DayTicks } | null> => {
      let idx = dayIdx;
      while (idx < btDaysRef.current.length) {
        const date = btDaysRef.current[idx];
        if (!date) return null;
        if (badDaysRef.current.has(date)) {
          idx++;
          continue;
        }
        try {
          const ticks = await fetchDayTicks(date);
          if (ticks) return { dayIdx: idx, ticks };
          badDaysRef.current.add(date);
          setBtNotice(`${fmtDay(date)} 為非交易日（無 tick 資料），已跳過。`);
        } catch (err) {
          const message = err instanceof Error ? err.message : "來源檔案損壞";
          // Only permanently skip days whose source file is actually
          // corrupt/missing. Transient failures (timeout while the
          // background import saturates Drive bandwidth, network errors)
          // surface for retry instead of silently skipping trading days.
          const corrupt =
            message.startsWith("zip:") ||
            message.includes("no TX") ||
            message.includes("資料目錄中沒有");
          if (!corrupt) throw err;
          badDaysRef.current.add(date);
          setBtNotice(`${fmtDay(date)} tick 資料無法載入（${message}），已跳過該日。`);
        }
        idx++;
      }
      return null;
    },
    [fetchDayTicks],
  );

  // Snapshot for React: copy the array and the last (possibly open) trade,
  // which is the only one that can still change.
  const snapshotTrades = useCallback((state: { trades: Trade[] }): Trade[] => {
    const arr = [...state.trades];
    const last = arr[arr.length - 1];
    if (last) arr[arr.length - 1] = { ...last };
    return arr;
  }, []);

  // Recompute backtest strategy trades from the first tick of the applied
  // range up to the target tick (inclusive) with the given timeframe's MA.
  // MA warm-up comes from history bars before the range, so the list
  // always matches the current replay position and never contains future
  // trades. Days are prefetched a few ahead while simulating.
  const recomputeStrategy = useCallback(
    async (targetDayIdx: number, targetTickIdx: number, useTf: Tf) => {
      const gen = ++strategyGenRef.current;
      strategySyncedRef.current = false;
      strategyComputingRef.current = true;
      setStrategyComputing(true);
      setStrategyError(null);
      setStrategyProgress("策略重新計算中…");
      setBtTrades([]);
      try {
        // The active simulator follows the mask-filter toggle: masked
        // trades resolve each day's mask color as-of (only fractals
        // confirmed through the previous trading day), plain trades use
        // the original long-only state. Both share the snapshot shape.
        const useMask = maskFilterOnRef.current;
        let masked: MaskedStrategyState | null = null;
        let plain: StrategyState | null = null;
        const initStates = (seed: number[]) => {
          masked = useMask
            ? createMaskedStrategyState(
                seed,
                makeMaskColorLookup(dailyMaskBarsRef.current, true),
              )
            : null;
          plain = useMask ? null : createStrategyState(seed);
          maskedStateRef.current = masked;
          strategyStateRef.current = plain;
        };
        const activeTrades = (): Trade[] =>
          masked ? masked.base.trades : (plain?.trades ?? []);
        const applyTick = (tick: {
          ts: number;
          day: string;
          price: number;
          bucketS: number;
        }) => {
          if (masked) applyMaskedStrategyTick(masked, tick);
          else if (plain) applyStrategyTick(plain, tick);
        };
        const firstLoaded = await loadDayAtOrAfter(0);
        if (gen !== strategyGenRef.current) return;
        if (!firstLoaded) {
          initStates([]);
          strategySyncedRef.current = true;
          return;
        }
        const firstDay = firstLoaded.ticks;
        const firstBucket = bucketSOf(firstDay.epochDay, firstDay.ts[0] ?? 0, useTf);
        const hist = await api.getBars({ tf: useTf, endS: firstBucket - 1, limit: 80 });
        if (gen !== strategyGenRef.current) return;
        initStates(prevClosesFromHistory(hist.bars, firstDay.date));
        let dayIdx = 0;
        while (dayIdx <= targetDayIdx) {
          preloadDay(dayIdx + 1);
          preloadDay(dayIdx + 2);
          preloadDay(dayIdx + 3);
          const loaded = await loadDayAtOrAfter(dayIdx);
          if (gen !== strategyGenRef.current) return;
          if (!loaded || loaded.dayIdx > targetDayIdx) break;
          const day = loaded.ticks;
          const lastTick =
            loaded.dayIdx === targetDayIdx
              ? Math.min(targetTickIdx, day.ts.length - 1)
              : day.ts.length - 1;
          for (let i = 0; i <= lastTick; i++) {
            applyTick({
              ts: day.ts[i] ?? 0,
              day: day.date,
              price: day.p[i] ?? 0,
              bucketS: bucketSOf(day.epochDay, day.ts[i] ?? 0, useTf),
            });
          }
          setBtTrades(snapshotTrades({ trades: activeTrades() }));
          if (targetDayIdx > 0) {
            setStrategyProgress(
              `策略重新計算中… ${loaded.dayIdx + 1}/${targetDayIdx + 1} 日`,
            );
          }
          dayIdx = loaded.dayIdx + 1;
          if (dayIdx <= targetDayIdx) {
            await new Promise((r) => setTimeout(r, 0));
            if (gen !== strategyGenRef.current) return;
          }
        }
        strategySyncedRef.current = true;
        setBtTrades(snapshotTrades({ trades: activeTrades() }));
      } catch (err) {
        if (gen === strategyGenRef.current) {
          const message = err instanceof Error ? err.message : "網路錯誤";
          setStrategyError(
            `策略重新計算失敗（${message}），交易清單可能不完整；可按「重新計算策略」重試。`,
          );
          const fallback = maskFilterOnRef.current
            ? maskedStateRef.current?.base
            : strategyStateRef.current;
          if (fallback) {
            setBtTrades(snapshotTrades(fallback));
          }
        }
      } finally {
        if (gen === strategyGenRef.current) {
          strategyComputingRef.current = false;
          setStrategyComputing(false);
          setStrategyProgress(null);
        }
      }
    },
    [loadDayAtOrAfter, preloadDay, snapshotTrades],
  );

  // Position replay at an exact tick: completed history bars come from the
  // DB (strictly before the forming bucket, so no future data), the forming
  // bar is re-aggregated from that day's ticks up to the target tick. Used
  // for start, seek, restart and timeframe switches (keeps the tick point).
  const positionAt = useCallback(
    async (
      dayIdx: number,
      tickIdx: number,
      useTf: Tf,
      keepCount: boolean,
      genArg?: number,
    ): Promise<boolean> => {
      const gen = genArg ?? ++genRef.current;
      // Cancel any in-flight strategy recompute and clear the list so
      // trades from the old position, possibly future relative to the
      // new one, are never shown; recomputeStrategy rebuilds up to the
      // new tick below.
      strategyGenRef.current++;
      strategySyncedRef.current = false;
      if (strategyOnRef.current) setBtTrades([]);
      setLoadingBars(true);
      setChartError(null);
      try {
        const loaded = await loadDayAtOrAfter(dayIdx);
        if (gen !== genRef.current) return false;
        if (!loaded) {
          setPlaying(false);
          if (btTickIdxRef.current < 0) {
            setChartError("所選範圍內的交易日 tick 皆無法載入。");
          } else {
            setBtNotice("之後的交易日 tick 皆無法載入，已停在目前位置。");
          }
          return false;
        }
        const day = loaded.ticks;
        const idx = Math.min(Math.max(0, tickIdx), day.ts.length - 1);
        const tickTs = day.ts[idx] ?? 0;
        const bucketS = bucketSOf(day.epochDay, tickTs, useTf);
        const hist = await api.getBars({ tf: useTf, endS: bucketS - 1, limit: 1400 });
        if (gen !== genRef.current) return false;
        // Aggregate the forming bar from this bucket's ticks up to idx.
        let start = idx;
        while (
          start > 0 &&
          bucketSOf(day.epochDay, day.ts[start - 1] ?? 0, useTf) === bucketS
        ) {
          start--;
        }
        let h = -Infinity;
        let l = Infinity;
        for (let i = start; i <= idx; i++) {
          const price = day.p[i] ?? 0;
          if (price > h) h = price;
          if (price < l) l = price;
        }
        const forming: Bar = {
          s: bucketS,
          day: day.date,
          ts: barTsOf(day.ts[start] ?? tickTs, useTf),
          contract: day.contract,
          o: day.p[start] ?? 0,
          h,
          l,
          c: day.p[idx] ?? 0,
          v: (day.cumVol[idx] ?? 0) - (start > 0 ? (day.cumVol[start - 1] ?? 0) : 0),
        };
        btDayIdxRef.current = loaded.dayIdx;
        btTickIdxRef.current = idx;
        btHistoryRef.current = hist.bars;
        btFormingRef.current = forming;
        setBtHistory(hist.bars);
        setBtForming(forming);
        setBtTickInfo(makeTickInfo(day, loaded.dayIdx, idx));
        setAppliedTicks((btCumBeforeRef.current[loaded.dayIdx] ?? 0) + idx + 1);
        setHasMoreBefore(hist.hasMoreBefore);
        setCrosshair(null);
        setView((v) => ({
          right: hist.bars.length + 3,
          count: keepCount
            ? v.count
            : Math.min(
                defaultCount(useTf),
                Math.max(15, lastSegmentLength([...hist.bars, forming]) + 5),
              ),
        }));
        preloadDay(loaded.dayIdx + 1);
        // Strategy trades from the range start up to this tick.
        if (strategyOnRef.current) {
          await recomputeStrategy(loaded.dayIdx, idx, useTf);
        }
        return gen === genRef.current;
      } catch (err) {
        if (gen === genRef.current) {
          const message = err instanceof Error ? err.message : "載入回測 tick 失敗";
          setChartError(
            `載入回測 tick 失敗：${message}。背景匯入占用 Drive 頻寬時可能較慢，請稍後按「套用範圍」重試。`,
          );
        }
        return false;
      } finally {
        if (gen === genRef.current) setLoadingBars(false);
      }
    },
    [loadDayAtOrAfter, preloadDay, recomputeStrategy],
  );

  const loadBacktest = useCallback(
    async (nextTf: Tf, from: string, to: string) => {
      const gen = ++genRef.current;
      setLoadingBars(true);
      setChartError(null);
      setPlaying(false);
      setBtNotice(null);
      setSeekDrag(null);
      badDaysRef.current.clear();
      try {
        const info = await api.getBacktestInfo({ fromDay: from, toDay: to });
        if (gen !== genRef.current) return;
        if (info.days.length === 0) {
          setChartError("所選日期範圍內沒有已匯入的交易日資料（可能尚未匯入該期間）。");
          btDaysRef.current = [];
          btHistoryRef.current = [];
          btFormingRef.current = null;
          btTickIdxRef.current = -1;
          setBtHistory([]);
          setBtForming(null);
          setBtTickInfo(null);
          setBtInfo(null);
          setAppliedTicks(0);
          strategyStateRef.current = null;
          strategySyncedRef.current = false;
          setBtTrades([]);
          return;
        }
        btDaysRef.current = info.days;
        btCountsRef.current = info.tickCounts;
        const cumBefore: number[] = [];
        let acc = 0;
        for (const n of info.tickCounts) {
          cumBefore.push(acc);
          acc += n;
        }
        btCumBeforeRef.current = cumBefore;
        btTickIdxRef.current = -1;
        setBtInfo({ totalTicks: info.totalTicks, days: info.days.length });
        setBtApplied({ from, to });
        // Start at the very first tick of the range.
        await positionAt(0, 0, nextTf, false, gen);
      } catch (err) {
        if (gen === genRef.current) {
          setChartError(err instanceof Error ? err.message : "載入回測資料失敗");
        }
      } finally {
        if (gen === genRef.current) setLoadingBars(false);
      }
    },
    [positionAt],
  );

  // Advance replay by n ticks, updating the forming bar (and finalizing
  // buckets into history as they complete). Batched: one state commit per
  // call, driven by requestAnimationFrame during playback.
  const advance = useCallback(
    async (n: number) => {
      if (advancingRef.current || n <= 0) return;
      // While strategy trades are being recomputed for a seek/TF switch,
      // hold replay still so ticks are never applied to a stale state.
      if (strategyComputingRef.current) return;
      const startDate = btDaysRef.current[btDayIdxRef.current];
      if (!startDate) return;
      advancingRef.current = true;
      const gen = genRef.current;
      try {
        let remaining = n;
        let dayIdx = btDayIdxRef.current;
        let tickIdx = btTickIdxRef.current;
        let history = btHistoryRef.current;
        let historyCopied = false;
        let forming = btFormingRef.current ? { ...btFormingRef.current } : null;
        const useTf = tfRef.current;
        let day = dayTicksCacheRef.current.get(startDate);
        if (!day) return;
        const lastIdxBefore = history.length + (forming ? 1 : 0) - 1;
        let moved = false;
        // The strategy is evaluated on every tick in the batch (no missed
        // or duplicate trades at high speed), applied to a clone that is
        // only committed with the batch below.
        const strategyState =
          !maskFilterOnRef.current &&
          strategyOnRef.current &&
          strategySyncedRef.current &&
          strategyStateRef.current
            ? cloneStrategyState(strategyStateRef.current)
            : null;
        const maskedState =
          maskFilterOnRef.current &&
          strategyOnRef.current &&
          strategySyncedRef.current &&
          maskedStateRef.current
            ? cloneMaskedStrategyState(maskedStateRef.current)
            : null;
        let tradesChanged = false;
        while (remaining > 0) {
          if (tickIdx + 1 >= day.ts.length) {
            if (dayIdx + 1 >= btDaysRef.current.length) {
              setPlaying(false);
              break;
            }
            setBtLoadingDay(true);
            let next: Awaited<ReturnType<typeof loadDayAtOrAfter>>;
            try {
              next = await loadDayAtOrAfter(dayIdx + 1);
            } catch (err) {
              setBtLoadingDay(false);
              setPlaying(false);
              setBtNotice(
                `載入下一交易日 tick 失敗（${err instanceof Error ? err.message : "網路錯誤"}），已暫停；按播放可重試。`,
              );
              return;
            }
            setBtLoadingDay(false);
            if (gen !== genRef.current) return;
            if (!next) {
              setPlaying(false);
              break;
            }
            dayIdx = next.dayIdx;
            day = next.ticks;
            tickIdx = -1;
            continue;
          }
          tickIdx++;
          remaining--;
          moved = true;
          const ts = day.ts[tickIdx] ?? 0;
          const price = day.p[tickIdx] ?? 0;
          const qty = day.q[tickIdx] ?? 0;
          const bucketS = bucketSOf(day.epochDay, ts, useTf);
          if (!forming || forming.s !== bucketS) {
            if (forming) {
              if (!historyCopied) {
                history = [...history];
                historyCopied = true;
              }
              history.push(forming);
            }
            forming = {
              s: bucketS,
              day: day.date,
              ts: barTsOf(ts, useTf),
              contract: day.contract,
              o: price,
              h: price,
              l: price,
              c: price,
              v: qty,
            };
          } else {
            if (price > forming.h) forming.h = price;
            if (price < forming.l) forming.l = price;
            forming.c = price;
            forming.v += qty;
          }
          if (
            strategyState &&
            applyStrategyTick(strategyState, { ts, day: day.date, price, bucketS })
          ) {
            tradesChanged = true;
          }
          if (
            maskedState &&
            applyMaskedStrategyTick(maskedState, { ts, day: day.date, price, bucketS })
          ) {
            tradesChanged = true;
          }
        }
        if (!moved) return;
        // Bound memory on long replays; 3,000 bars is ample indicator warm-up.
        let trim = 0;
        if (history.length > 3600) {
          trim = history.length - 3000;
          history = history.slice(trim);
        }
        btDayIdxRef.current = dayIdx;
        btTickIdxRef.current = tickIdx;
        btHistoryRef.current = history;
        btFormingRef.current = forming;
        if (strategyState) {
          strategyStateRef.current = strategyState;
          if (tradesChanged) setBtTrades(snapshotTrades(strategyState));
        }
        if (maskedState) {
          maskedStateRef.current = maskedState;
          if (tradesChanged) setBtTrades(snapshotTrades(maskedState.base));
        }
        setBtHistory(history);
        setBtForming(forming);
        setBtTickInfo(makeTickInfo(day, dayIdx, tickIdx));
        setAppliedTicks((btCumBeforeRef.current[dayIdx] ?? 0) + tickIdx + 1);
        const lastIdx = history.length + (forming ? 1 : 0) - 1;
        const following = viewRef.current.right >= lastIdxBefore - 5;
        if (following || trim > 0) {
          setView((v) => ({
            right: following ? lastIdx + 3 : v.right - trim,
            count: v.count,
          }));
        }
        if (trim > 0) {
          setCrosshair((c) => (c === null ? null : Math.max(0, c - trim)));
        }
        if (dayIdx >= btDaysRef.current.length - 1 && tickIdx >= day.ts.length - 1) {
          setPlaying(false);
        }
        if (tickIdx > day.ts.length * 0.5) preloadDay(dayIdx + 1);
      } finally {
        advancingRef.current = false;
        setBtLoadingDay(false);
      }
    },
    [loadDayAtOrAfter, preloadDay, snapshotTrades],
  );
  const advanceRef = useRef(advance);
  advanceRef.current = advance;

  const seekTo = useCallback(
    async (value: number) => {
      const days = btDaysRef.current;
      if (days.length === 0) return;
      const target = Math.max(1, value);
      let dayIdx = 0;
      for (let i = 0; i < days.length; i++) {
        const before = btCumBeforeRef.current[i] ?? 0;
        const count = btCountsRef.current[i] ?? 0;
        if (target - 1 >= before && target - 1 < before + Math.max(count, 1)) {
          dayIdx = i;
          break;
        }
        dayIdx = i;
      }
      const tickIdx = target - 1 - (btCumBeforeRef.current[dayIdx] ?? 0);
      await positionAt(dayIdx, tickIdx, tfRef.current, true);
    },
    [positionAt],
  );

  // Initial chart load once coverage exists.
  const initialLoadRef = useRef(false);
  useEffect(() => {
    if (!coverage?.maxDay || initialLoadRef.current) return;
    initialLoadRef.current = true;
    void loadLive(tfRef.current);
  }, [coverage?.maxDay, loadLive]);

  // Daily-fractal mask data (shared by both mask toggles): fetch the
  // full daily history (getBars pages of 3,000, newest first); mask
  // segments are computed from these bars (full merged sequence live,
  // as-of cutoff in backtest). Runs only while either toggle is on;
  // the result is cached in
  // state keyed by daily coverage, so timeframe/mode switches and
  // toggling off/on reuse it, while a new trading day (or backfilled
  // history changing the daily bar count) triggers one refetch.
  const loadDailyMask = useCallback(async (key: string) => {
    const gen = ++dailyMaskGenRef.current;
    setDailyMaskForKey(key);
    setDailyMaskLoading(true);
    setDailyMaskError(null);
    try {
      let all: Bar[] = [];
      let endS: number | null = null;
      for (;;) {
        const res = await api.getBars({ tf: "1d", endS, limit: 3000 });
        if (gen !== dailyMaskGenRef.current) return;
        all = [...res.bars, ...all];
        const first = res.bars[0];
        if (!res.hasMoreBefore || !first) break;
        endS = first.s - 1;
      }
      const byS = new Map<number, Bar>();
      for (const bar of all) byS.set(bar.s, bar);
      const dailyBars = [...byS.values()].sort((a, b) => a.s - b.s);
      setDailyMaskBars(dailyBars);
    } catch (err) {
      if (gen === dailyMaskGenRef.current) {
        setDailyMaskError(err instanceof Error ? err.message : "載入日K失敗");
      }
    } finally {
      if (gen === dailyMaskGenRef.current) setDailyMaskLoading(false);
    }
  }, []);

  // Daily bars are needed by the chart masks AND by the strategy mask
  // filter (which resolves zones from the full daily history).
  const dailyBarsNeeded = maskOn || (strategyOn && maskFilterOn);
  useEffect(() => {
    if (!dailyBarsNeeded || !coverage?.maxDay) return;
    const key = `${coverage.maxDay}:${coverage.bars1d}`;
    if (key !== dailyMaskForKey) void loadDailyMask(key);
  }, [dailyBarsNeeded, coverage?.maxDay, coverage?.bars1d, dailyMaskForKey, loadDailyMask]);

  // Backtest: when the daily bars the mask filter depends on arrive (or
  // are refreshed), rebuild the masked trades up to the current tick —
  // a recompute that ran before they loaded could only see "no mask".
  useEffect(() => {
    if (dailyMaskBars.length === 0) return;
    if (modeRef.current !== "backtest") return;
    if (!strategyOnRef.current || !maskFilterOnRef.current) return;
    if (btTickIdxRef.current < 0 || btDaysRef.current.length === 0) return;
    if (strategyComputingRef.current) return;
    void recomputeStrategy(btDayIdxRef.current, btTickIdxRef.current, tfRef.current);
  }, [dailyMaskBars]); // eslint-disable-line react-hooks/exhaustive-deps

  // Backtest date defaults = actual imported coverage (until user edits).
  useEffect(() => {
    if (!coverage?.minDay || !coverage?.maxDay || datesTouchedRef.current) return;
    setBtFrom(coverage.minDay);
    setBtTo(coverage.maxDay);
  }, [coverage?.minDay, coverage?.maxDay]);

  // --- import continuation --------------------------------------------------
  const runImportLoop = useCallback(
    async (refreshCatalogFirst: boolean) => {
      if (importLoopRef.current) return;
      importLoopRef.current = true;
      setImporting(true);
      setImportError(null);
      let refresh = refreshCatalogFirst;
      try {
        for (;;) {
          // Pause backfill while tick replay is on screen: Drive bandwidth
          // is shared, and replay day loads must stay responsive. Resumes
          // automatically back in live mode.
          while (modeRef.current === "backtest") {
            await new Promise((r) => setTimeout(r, 2000));
          }
          const res = await api.importData({
            budgetMs: 20000,
            maxFiles: 600,
            refreshCatalog: refresh,
          });
          refresh = false;
          queryClient.setQueryData(["status"], res.status);
          if (!initialLoadRef.current && res.status.coverage.maxDay) {
            initialLoadRef.current = true;
            void loadLive(tfRef.current);
          }
          const pending = res.status.catalog.pending;
          if (pending === 0) break;
          if (res.processed === 0) break;
        }
      } catch (err) {
        setImportError(err instanceof Error ? err.message : "匯入失敗");
      } finally {
        importLoopRef.current = false;
        setImporting(false);
      }
    },
    [loadLive, queryClient],
  );

  useEffect(() => {
    if (!catalog) return;
    if (catalog.total === 0) void runImportLoop(true);
    else if (catalog.pending > 0) void runImportLoop(false);
  }, [catalog?.total, catalog?.pending, runImportLoop]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- backtest playback (rAF-batched tick advance) ---------------------------
  const atBtEnd =
    btTickInfo !== null &&
    btInfo !== null &&
    btTickInfo.dayIdx >= btInfo.days - 1 &&
    btTickInfo.tickIdx >= btTickInfo.dayTotal - 1;

  useEffect(() => {
    if (!playing || mode !== "backtest") return;
    let raf = 0;
    let last = performance.now();
    let lastFrame = last;
    let acc = 0;
    const advanceBy = (now: number) => {
      const dt = Math.min(0.25, (now - last) / 1000);
      last = now;
      if (advancingRef.current) return;
      acc += dt * speedRef.current;
      const steps = Math.floor(acc);
      if (steps > 0) {
        acc -= steps;
        void advanceRef.current(steps);
      }
    };
    const loop = (now: number) => {
      lastFrame = now;
      advanceBy(now);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    // Watchdog: rAF is throttled/paused when the page is backgrounded (or
    // in headless webviews); keep replay advancing in 100ms batches then.
    const watchdog = setInterval(() => {
      const now = performance.now();
      if (now - lastFrame > 180) advanceBy(now);
    }, 100);
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(watchdog);
    };
  }, [playing, mode]);

  // --- handlers -------------------------------------------------------------
  // The strategy toggle: switching off hides it and stops its
  // computation (its state goes stale on purpose and is rebuilt from the
  // range start when switched back on), cancelling any in-flight
  // recompute so replay is never held for a hidden strategy.
  const toggleStrategy = (on: boolean) => {
    setStrategyOn(on);
    strategyOnRef.current = on;
    const positioned =
      modeRef.current === "backtest" &&
      btTickIdxRef.current >= 0 &&
      btDaysRef.current.length > 0;
    if (!on) {
      strategySyncedRef.current = false;
      if (strategyComputingRef.current) {
        strategyGenRef.current++;
        strategyComputingRef.current = false;
        setStrategyComputing(false);
        setStrategyProgress(null);
      }
      return;
    }
    if (positioned) {
      void recomputeStrategy(btDayIdxRef.current, btTickIdxRef.current, tfRef.current);
    }
  };

  // The mask-filter toggle: switching it rebuilds the backtest trades
  // from the range start with the other simulator (masked vs plain
  // strategy 1), so the panel numbers always match the switch. Live
  // mode recomputes from the loaded bars automatically.
  const toggleMaskFilter = (on: boolean) => {
    setMaskFilterOn(on);
    maskFilterOnRef.current = on;
    if (
      strategyOnRef.current &&
      modeRef.current === "backtest" &&
      btTickIdxRef.current >= 0 &&
      btDaysRef.current.length > 0
    ) {
      void recomputeStrategy(btDayIdxRef.current, btTickIdxRef.current, tfRef.current);
    }
  };

  const retryStrategy = () => {
    if (
      strategyOnRef.current &&
      btTickIdxRef.current >= 0 &&
      btDaysRef.current.length > 0
    ) {
      void recomputeStrategy(btDayIdxRef.current, btTickIdxRef.current, tfRef.current);
    }
  };

  const switchTf = (nextTf: Tf) => {
    if (nextTf === tf) return;
    setTf(nextTf);
    tfRef.current = nextTf;
    if (mode === "backtest") {
      if (btTickIdxRef.current >= 0 && btDaysRef.current.length > 0) {
        // Keep the exact tick point; re-aggregate the forming bar.
        void positionAt(btDayIdxRef.current, btTickIdxRef.current, nextTf, true);
      } else if (btApplied) {
        void loadBacktest(nextTf, btApplied.from, btApplied.to);
      }
    } else {
      void loadLive(nextTf);
    }
  };

  const switchMode = (nextMode: Mode) => {
    if (nextMode === mode) return;
    setMode(nextMode);
    modeRef.current = nextMode;
    setPlaying(false);
    if (nextMode === "backtest") {
      const from = btFrom || coverage?.minDay || "";
      const to = btTo || coverage?.maxDay || "";
      if (from && to) {
        setBtFrom(from);
        setBtTo(to);
        void loadBacktest(tf, from, to);
      }
    } else {
      void loadLive(tf);
    }
  };

  const applyBacktestDates = () => {
    if (!btFrom || !btTo) {
      setChartError("請選擇回測開始與結束日期。");
      return;
    }
    if (btFrom > btTo) {
      setChartError("回測開始日期不可晚於結束日期。");
      return;
    }
    datesTouchedRef.current = true;
    void loadBacktest(tf, btFrom, btTo);
  };

  const zoom = (factor: number) => {
    setView((v) => ({
      right: v.right,
      count: Math.min(Math.max(10, v.count * factor), Math.max(20, revealedBars.length + 40)),
    }));
  };

  const jumpToLatest = () => {
    if (mode === "backtest") {
      setView((v) => ({ right: revealedBars.length - 1 + 3, count: v.count }));
    } else if (hasMoreAfter) {
      void fetchNewer(2000).then(() => {
        setCursor(barsRef.current.length - 1);
        setView((v) => ({ right: barsRef.current.length - 1 + 3, count: v.count }));
      });
    } else {
      setView((v) => ({ right: bars.length - 1 + 3, count: v.count }));
    }
  };

  const stepOneTick = () => {
    setPlaying(false);
    void advance(1);
  };

  const stepNextBar = () => {
    setPlaying(false);
    const date = btDaysRef.current[btDayIdxRef.current];
    const day = date ? dayTicksCacheRef.current.get(date) : undefined;
    if (!day) return;
    const curBucket = btFormingRef.current?.s;
    let i = btTickIdxRef.current + 1;
    while (
      i < day.ts.length &&
      bucketSOf(day.epochDay, day.ts[i] ?? 0, tfRef.current) === curBucket
    ) {
      i++;
    }
    // Apply through the end of this bucket plus the first tick of the next
    // (crossing into the next trading day when this bucket ends the day).
    const steps =
      i < day.ts.length
        ? i - btTickIdxRef.current
        : day.ts.length - 1 - btTickIdxRef.current + 1;
    void advance(Math.max(1, steps));
  };

  const commitSeek = () => {
    if (seekDrag === null) return;
    const value = seekDrag;
    setSeekDrag(null);
    setPlaying(false);
    void seekTo(value);
  };

  const dayChange =
    status?.latest && status.latest.prevClose !== null
      ? status.latest.close - status.latest.prevClose
      : null;
  const dayChangePct =
    dayChange !== null && status?.latest?.prevClose
      ? (dayChange / status.latest.prevClose) * 100
      : null;

  const importPct =
    catalog && catalog.total > 0
      ? Math.round(((catalog.imported + catalog.fake) / catalog.total) * 100)
      : 0;
  const showImportProgress =
    importing || (catalog !== undefined && (catalog.pending > 0 || catalog.total === 0));
  const sliderValue = seekDrag ?? appliedTicks;

  return (
    <div className="flex h-[100dvh] flex-col overflow-y-auto bg-[#0d1117] text-[#d6deeb]">
      {/* Top info bar */}
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-[#232a36] px-3 pt-safe pb-2">
        <div className="flex items-baseline gap-2">
          <span className="text-base font-semibold">TX 台指期</span>
          <span className="text-xs text-[#7d8aa0]">
            近月連續{lastBar ? ` · ${lastBar.contract}` : ""}
          </span>
        </div>
        {lastBar && (
          <span
            className="font-mono text-2xl font-semibold"
            style={{ color: lastBar.c >= lastBar.o ? upColor : downColor }}
          >
            {lastBar.c.toLocaleString()}
          </span>
        )}
        {mode === "live" && dayChange !== null && (
          <span
            className="font-mono text-sm"
            style={{ color: dayChange >= 0 ? upColor : downColor }}
          >
            {dayChange >= 0 ? "▲" : "▼"} {Math.abs(dayChange).toLocaleString()}
            {dayChangePct !== null && ` (${dayChangePct >= 0 ? "+" : ""}${dayChangePct.toFixed(2)}%)`}
          </span>
        )}
        <span className="ml-auto text-xs text-[#7d8aa0]">
          {coverage?.minDay && coverage?.maxDay
            ? `${fmtDay(coverage.minDay)} ~ ${fmtDay(coverage.maxDay)} · ${coverage.tradingDays.toLocaleString()} 交易日`
            : "資料匯入中…"}
        </span>
      </header>

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2 border-b border-[#232a36] px-3 py-2">
        <div className="flex overflow-hidden rounded-md border border-[#2a3444]" role="group" aria-label="時間週期">
          {TF_OPTIONS.map((opt) => (
            <button
              key={opt.tf}
              type="button"
              aria-pressed={tf === opt.tf}
              onClick={() => switchTf(opt.tf)}
              className={`min-h-9 px-3 text-sm ${
                tf === opt.tf ? "bg-[#2a4a7f] text-white" : "bg-[#151a23] text-[#aeb9cc]"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div className="flex overflow-hidden rounded-md border border-[#2a3444]" role="group" aria-label="模式">
          <button
            type="button"
            aria-pressed={mode === "live"}
            onClick={() => switchMode("live")}
            className={`min-h-9 px-3 text-sm ${mode === "live" ? "bg-[#2a4a7f] text-white" : "bg-[#151a23] text-[#aeb9cc]"}`}
          >
            看盤
          </button>
          <button
            type="button"
            aria-pressed={mode === "backtest"}
            onClick={() => switchMode("backtest")}
            className={`min-h-9 px-3 text-sm ${mode === "backtest" ? "bg-[#7f4a2a] text-white" : "bg-[#151a23] text-[#aeb9cc]"}`}
          >
            回測
          </button>
        </div>
        <button
          type="button"
          aria-expanded={showIndicators}
          onClick={() => setShowIndicators((s) => !s)}
          className="min-h-9 rounded-md border border-[#2a3444] bg-[#151a23] px-3 text-sm text-[#aeb9cc]"
        >
          指標
        </button>
        <button
          type="button"
          onClick={() => setRedUp((r) => !r)}
          aria-label="切換漲跌顏色慣例"
          className="min-h-9 rounded-md border border-[#2a3444] bg-[#151a23] px-3 text-sm text-[#aeb9cc]"
        >
          {redUp ? "紅漲綠跌" : "綠漲紅跌"}
        </button>
        <div className="ml-auto flex items-center gap-1">
          <button type="button" aria-label="放大" onClick={() => zoom(1 / 1.3)} className="min-h-9 min-w-9 rounded-md border border-[#2a3444] bg-[#151a23] text-[#aeb9cc]">＋</button>
          <button type="button" aria-label="縮小" onClick={() => zoom(1.3)} className="min-h-9 min-w-9 rounded-md border border-[#2a3444] bg-[#151a23] text-[#aeb9cc]">－</button>
          <button type="button" onClick={jumpToLatest} className="min-h-9 rounded-md border border-[#2a3444] bg-[#151a23] px-2 text-sm text-[#aeb9cc]">
            {mode === "backtest" ? "跟隨" : "最新"}
          </button>
          <button
            type="button"
            onClick={() => void runImportLoop(true)}
            disabled={importing}
            className="min-h-9 rounded-md border border-[#2a3444] bg-[#151a23] px-2 text-sm text-[#aeb9cc] disabled:opacity-50"
          >
            更新資料
          </button>
        </div>
      </div>

      {showIndicators && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-[#232a36] bg-[#10151e] px-3 py-2">
          {INDICATOR_OPTIONS.map((opt) => (
            <label key={opt.key} className="flex min-h-8 cursor-pointer items-center gap-1.5 text-sm text-[#aeb9cc]">
              <input
                type="checkbox"
                aria-label={`顯示${opt.label}`}
                checked={toggles[opt.key]}
                onChange={(e) =>
                  setToggles((t) => applyIndicatorToggle(t, opt.key, e.target.checked))
                }
                className="h-4 w-4 accent-[#2a4a7f]"
              />
              {opt.label}
            </label>
          ))}
        </div>
      )}

      {/* OHLCV readout */}
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 px-3 py-1.5 font-mono text-xs text-[#aeb9cc]">
        {readoutBar ? (
          <>
            <span className="text-[#d6deeb]">
              {fmtDay(readoutBar.day)} {tf !== "1d" ? fmtTimeTaipei(readoutBar.ts) : ""}
            </span>
            <span>開 {readoutBar.o.toLocaleString()}</span>
            <span>高 {readoutBar.h.toLocaleString()}</span>
            <span>低 {readoutBar.l.toLocaleString()}</span>
            <span style={{ color: readoutBar.c >= readoutBar.o ? upColor : downColor }}>
              收 {readoutBar.c.toLocaleString()}
            </span>
            {prevBar && (
              <span style={{ color: readoutBar.c >= prevBar.c ? upColor : downColor }}>
                {readoutBar.c >= prevBar.c ? "+" : ""}
                {(readoutBar.c - prevBar.c).toLocaleString()}
              </span>
            )}
            <span>量 {readoutBar.v.toLocaleString()}</span>
            {toggles.ma5 && indicators.ma5[readoutIdx] != null && (
              <span className="text-[#f5c542]">MA5 {indicators.ma5[readoutIdx]?.toFixed(0)}</span>
            )}
            {toggles.ma10 && indicators.ma10[readoutIdx] != null && (
              <span className="text-[#42a5f5]">MA10 {indicators.ma10[readoutIdx]?.toFixed(0)}</span>
            )}
            {toggles.ma20 && indicators.ma20[readoutIdx] != null && (
              <span className="text-[#ab7df8]">MA20 {indicators.ma20[readoutIdx]?.toFixed(0)}</span>
            )}
            {toggles.maMax && indicators.maMax[readoutIdx] != null && (
              <span className="text-[#ff7a1a]">
                MAX(MA5,MA10,MA20) {indicators.maMax[readoutIdx]?.toFixed(0)}
              </span>
            )}
            {toggles.maMin && indicators.maMin[readoutIdx] != null && (
              <span className="text-[#22d3ee]">
                MIN(MA5,MA10,MA20) {indicators.maMin[readoutIdx]?.toFixed(0)}
              </span>
            )}
            {toggles.maMax510 && indicators.maMax510[readoutIdx] != null && (
              <span className="text-[#ff2ea6]">
                MAX(MA5,MA10) {indicators.maMax510[readoutIdx]?.toFixed(0)}
              </span>
            )}
            {toggles.maMin510 && indicators.maMin510[readoutIdx] != null && (
              <span className="text-[#a3e635]">
                MIN(MA5,MA10) {indicators.maMin510[readoutIdx]?.toFixed(0)}
              </span>
            )}
            {toggles.vmc && indicators.vmc.filter[readoutIdx] != null && (
              <span className="text-[#7d8aa0]">
                VMC {indicators.vmc.filter[readoutIdx]?.toFixed(0)}
              </span>
            )}
            {readoutFractals.map((f) => {
              const confirmBar = revealedBars[f.confirmIndex];
              return (
                <span
                  key={`${f.kind}-${f.index}-${f.confirmIndex}`}
                  style={{ color: f.kind === "top" ? "#f23645" : "#089981" }}
                >
                  {f.kind === "top" ? "頂分型" : "底分型"}
                  {f.marked && <span style={{ color: "#f5c542" }}>★</span>}{" "}
                  {f.price.toLocaleString()}
                  {confirmBar && `（確認 ${fmtBarLabel(confirmBar, tf)}）`}
                  {f.mergedCount > 1 && `（合併${f.mergedCount}個）`}{" "}
                  涵蓋量 {f.volume.toLocaleString()}（{f.barCount}根）{" "}
                  {fractalCompareText(f)}
                </span>
              );
            })}
            {maskShown &&
              (dailyMaskLoading ? (
                <span className="text-[#7d8aa0]">{maskLabel}載入中…</span>
              ) : dailyMaskError ? (
                <span className="text-[#ff8a94]">
                  {maskLabel}載入失敗：{dailyMaskError}
                  <button
                    type="button"
                    aria-label={`重新載入${maskLabel}`}
                    onClick={() => setDailyMaskForKey(null)}
                    className="ml-2 min-h-8 rounded border border-[#2a3444] px-2 text-[#d6deeb]"
                  >
                    重試
                  </button>
                </span>
              ) : readoutMask ? (
                <span
                  style={{ color: readoutMask.color === "pink" ? "#ff8fab" : "#5eead4" }}
                >
                  {maskLabel} {readoutMask.color === "pink" ? "粉紅" : "粉綠"}（日K
                  {readoutMask.kind === "bottom" ? "底" : "頂"}分型
                  {readoutMask.marked && (
                    <span style={{ color: "#f5c542" }}>★</span>
                  )}{" "}
                  {fmtDay(readoutMask.fractalDay)}，{fmtDay(readoutMask.confirmDay)}{" "}
                  確認，次一交易日起）
                </span>
              ) : (
                <span className="text-[#7d8aa0]">
                  {maskLabel} 無（
                  {toggles.dailyStarMask
                    ? "首個日K星號分型確認次日前"
                    : "首個日K分型確認次日前"}
                  ）
                </span>
              ))}
          </>
        ) : (
          <span>尚無資料</span>
        )}
        {loadingBars && <span className="text-[#7d8aa0]">載入中…</span>}
      </div>

      {/* Chart */}
      {/* Tall fixed default height (longer Y axis so price swings read
          clearly); the page scrolls to the equity pane / trade list below
          instead of crushing the chart. Drag the divider under the chart
          to resize; double-click it to reset. */}
      <main
        ref={chartMainRef}
        className={
          chartH === null
            ? "relative h-[50dvh] min-h-[375px] shrink-0 sm:h-[58dvh] sm:min-h-[450px]"
            : "relative shrink-0"
        }
        style={chartH === null ? undefined : { height: chartH }}
      >
        {revealedBars.length > 0 ? (
          <Chart
            bars={revealedBars}
            indicators={indicators}
            toggles={toggles}
            dailyMaskSegments={visibleMaskSegments}
            markers={tradeMarkers}
            view={view}
            onViewChange={setView}
            crosshair={crosshair}
            onCrosshair={setCrosshair}
            upColor={upColor}
            downColor={downColor}
            tf={tf}
            onNeedOlder={() => void fetchOlder()}
            onNeedNewer={() => {
              if (modeRef.current === "live") void fetchNewer();
            }}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            {chartError ? (
              <>
                <p className="text-sm text-[#f23645]">{chartError}</p>
                <button
                  type="button"
                  onClick={() =>
                    mode === "backtest" && btFrom && btTo
                      ? void loadBacktest(tf, btFrom, btTo)
                      : void loadLive(tf)
                  }
                  className="min-h-10 rounded-md bg-[#2a4a7f] px-4 text-sm text-white"
                >
                  重新載入
                </button>
              </>
            ) : mode === "backtest" ? (
              <p className="text-base">正在載入回測 tick 資料…</p>
            ) : (
              <>
                <p className="text-base">正在從 Drive 匯入台指期逐筆資料…</p>
                <p className="max-w-md text-sm text-[#7d8aa0]">
                  首次匯入會由最新交易日往回建立 2011 年至今的K線，期間圖表會先顯示已匯入的近期資料；保持頁面開啟可加速完成。
                </p>
              </>
            )}
          </div>
        )}
        {chartError && revealedBars.length > 0 && (
          <div className="absolute left-3 top-2 rounded bg-[#3a1620] px-2 py-1 text-xs text-[#ff8a94]">
            {chartError}
          </div>
        )}
      </main>

      {/* Drag divider: resize the main chart height (mouse + touch).
          The chart redraws live via its ResizeObserver; view/crosshair
          state is untouched, so equity sync is unaffected. */}
      <div
        role="separator"
        aria-label="拖曳調整K棒圖高度（雙擊重置）"
        aria-orientation="horizontal"
        aria-valuemin={240}
        aria-valuemax={1600}
        aria-valuenow={chartH ?? undefined}
        tabIndex={0}
        title="上下拖曳調整K棒圖高度，雙擊重置"
        className="flex h-5 shrink-0 cursor-row-resize touch-none select-none items-center justify-center gap-2 border-t border-[#232a36] bg-[#10151e] outline-none focus-visible:bg-[#1a2231]"
        onPointerDown={(e) => {
          e.currentTarget.focus();
          const h = chartMainRef.current?.clientHeight ?? chartH ?? 450;
          chartDragRef.current = { startY: e.clientY, startH: h };
          (e.currentTarget as Element).setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const drag = chartDragRef.current;
          if (!drag) return;
          setChartH(clampChartH(drag.startH + (e.clientY - drag.startY)));
        }}
        onPointerUp={() => {
          chartDragRef.current = null;
        }}
        onPointerCancel={() => {
          chartDragRef.current = null;
        }}
        onDoubleClick={() => setChartH(null)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          const h = chartMainRef.current?.clientHeight ?? chartH ?? 450;
          setChartH(clampChartH(h + (e.key === "ArrowDown" ? 24 : -24)));
        }}
      >
        <span className="h-1 w-12 rounded-full bg-[#3a465c]" />
        <span className="text-[10px] leading-none text-[#54657d]">拖曳調整圖高</span>
        <span className="h-1 w-12 rounded-full bg-[#3a465c]" />
      </div>

      {/* Cumulative equity pane: directly below the main chart, sharing its
          view + crosshair so both panes always show the same time range.
          The mark-to-market curve is derived from the same trades as the
          list below, follows the strategy toggle, and the pane hides
          when the strategy is off. */}
      {equitySeries.length > 0 && (
        <EquityChart
          bars={revealedBars}
          series={equitySeries}
          dailyMaskSegments={visibleMaskSegments}
          currentPrice={currentPrice}
          view={view}
          onViewChange={setView}
          crosshair={crosshair}
          onCrosshair={setCrosshair}
          upColor={upColor}
          downColor={downColor}
          tf={tf}
          computing={mode === "backtest" && strategyComputing}
        />
      )}

      {/* Backtest tick replay controls */}
      {mode === "backtest" && (
        <section aria-label="回測控制" className="shrink-0 border-t border-[#232a36] bg-[#10151e] px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1 text-sm text-[#aeb9cc]">
              開始
              <input
                type="date"
                aria-label="回測開始日期"
                value={btFrom}
                min={coverage?.minDay ?? undefined}
                max={coverage?.maxDay ?? undefined}
                onChange={(e) => {
                  datesTouchedRef.current = true;
                  setBtFrom(e.target.value);
                }}
                className="min-h-9 rounded-md border border-[#2a3444] bg-[#151a23] px-2 font-mono text-sm text-[#d6deeb] [color-scheme:dark]"
              />
            </label>
            <label className="flex items-center gap-1 text-sm text-[#aeb9cc]">
              結束
              <input
                type="date"
                aria-label="回測結束日期"
                value={btTo}
                min={coverage?.minDay ?? undefined}
                max={coverage?.maxDay ?? undefined}
                onChange={(e) => {
                  datesTouchedRef.current = true;
                  setBtTo(e.target.value);
                }}
                className="min-h-9 rounded-md border border-[#2a3444] bg-[#151a23] px-2 font-mono text-sm text-[#d6deeb] [color-scheme:dark]"
              />
            </label>
            <button
              type="button"
              onClick={applyBacktestDates}
              className="min-h-9 rounded-md bg-[#7f4a2a] px-3 text-sm text-white"
            >
              套用範圍
            </button>
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="回到回測開始（第一筆tick）"
                onClick={() => {
                  setPlaying(false);
                  void positionAt(0, 0, tfRef.current, true);
                }}
                className="min-h-9 min-w-9 rounded-md border border-[#2a3444] bg-[#151a23] text-[#d6deeb]"
              >
                ⏮
              </button>
              <button
                type="button"
                aria-label={playing ? "暫停回測" : "播放回測（逐筆tick）"}
                onClick={() => {
                  if (atBtEnd && !playing) return;
                  setPlaying((p) => !p);
                }}
                className="min-h-9 min-w-11 rounded-md bg-[#2a4a7f] px-2 text-white"
              >
                {playing ? "⏸" : "▶"}
              </button>
              <button
                type="button"
                aria-label="前進1筆tick"
                onClick={stepOneTick}
                disabled={strategyComputing}
                className="min-h-9 rounded-md border border-[#2a3444] bg-[#151a23] px-2 text-sm text-[#d6deeb] disabled:opacity-50"
              >
                ⏭ 1 tick
              </button>
              <button
                type="button"
                aria-label="跳到下一根K棒"
                onClick={stepNextBar}
                disabled={strategyComputing}
                className="min-h-9 rounded-md border border-[#2a3444] bg-[#151a23] px-2 text-sm text-[#d6deeb] disabled:opacity-50"
              >
                下一根K
              </button>
              <label className="flex items-center gap-1 text-sm text-[#aeb9cc]">
                速度
                <select
                  aria-label="回測播放速度（tick/秒）"
                  value={speed}
                  onChange={(e) => setSpeed(Number(e.target.value))}
                  className="min-h-9 rounded-md border border-[#2a3444] bg-[#151a23] px-1 font-mono text-sm text-[#d6deeb]"
                >
                  {SPEEDS.map((s) => (
                    <option key={s} value={s}>
                      {s} tick/秒
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {/* Current tick readout */}
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-xs text-[#aeb9cc]">
            {btTickInfo ? (
              <>
                <span className="text-[#d6deeb]">Tick {fmtTickTime(btTickInfo.ts, btTickInfo.date)}</span>
                <span>
                  價{" "}
                  <span style={{ color: btForming && btTickInfo.p >= btForming.o ? upColor : downColor }}>
                    {btTickInfo.p.toLocaleString()}
                  </span>
                </span>
                <span>量 {btTickInfo.q.toLocaleString()}</span>
                <span>當日累計 {btTickInfo.cumVol.toLocaleString()}</span>
                <span>
                  #{(btTickInfo.tickIdx + 1).toLocaleString()}/
                  {btTickInfo.dayTotal.toLocaleString()}
                </span>
                <span className="text-[#7d8aa0]">
                  交易日 {fmtDay(btTickInfo.date)} · {btTickInfo.contract}
                </span>
              </>
            ) : (
              <span>尚無 tick</span>
            )}
            {btLoadingDay && <span className="text-[#7d8aa0]">載入下一交易日 tick…</span>}
          </div>
          {btNotice && <p className="mt-1 text-xs text-[#f5c542]">{btNotice}</p>}

          <div className="mt-1 flex items-center gap-3">
            <input
              type="range"
              aria-label="回測進度（tick）"
              min={btInfo && btInfo.totalTicks > 0 ? 1 : 0}
              max={btInfo?.totalTicks ?? 0}
              value={sliderValue}
              disabled={!btInfo || btInfo.totalTicks === 0}
              onChange={(e) => setSeekDrag(Number(e.target.value))}
              onPointerUp={commitSeek}
              onKeyUp={commitSeek}
              onBlur={commitSeek}
              className="h-8 flex-1 accent-[#c96a2e]"
            />
            <span className="whitespace-nowrap font-mono text-xs text-[#aeb9cc]">
              {sliderValue.toLocaleString()}/{(btInfo?.totalTicks ?? 0).toLocaleString()} tick
              {atBtEnd ? " · 已到結束日期最後一筆" : ""}
            </span>
          </div>
        </section>
      )}

      {/* Strategy trade list (below the chart, updates tick-by-tick). */}
      <StrategyPanel
        ariaLabel="策略一交易清單"
        title={
          maskFilterOn
            ? "策略一＋日K分型遮罩過濾：粉紅區只做多 · 粉綠區只做空"
            : "策略一：TICK > MAX(MA5,MA10,MA20) 買入 · TICK < MIN(MA5,MA10,MA20) 平倉"
        }
        subtitle={
          maskFilterOn
            ? "遮罩以交易日為單位、確認次日生效 · 無遮罩不交易 · 1 口 · 目前週期 MA"
            : "只做多 · 1 口 · 目前週期 MA"
        }
        color={STRATEGY_COLOR}
        toggleLabel="策略一開關"
        on={strategyOn}
        onToggle={toggleStrategy}
        maskFilterOn={maskFilterOn}
        onMaskFilterToggle={toggleMaskFilter}
        maskBreakdown={
          maskFilterOn && maskedSummary
            ? { pink: maskedSummary.pinkLong, green: maskedSummary.greenShort }
            : null
        }
        summary={strategySummary}
        rows={tradeRows}
        totalTrades={displayTrades.length}
        currentPrice={currentPrice}
        mode={mode}
        tf={tf}
        nowTs={mode === "backtest" ? (btTickInfo?.ts ?? null) : (lastBar?.ts ?? null)}
        nowDay={mode === "backtest" ? (btTickInfo?.date ?? null) : (lastBar?.day ?? null)}
        upColor={upColor}
        downColor={downColor}
        rangeLabel={calcRangeLabel}
        note={
          maskFilterOn
            ? mode === "live"
              ? "遮罩過濾：粉紅區（日K底分型確認次日起）只做多（TICK > MAX 買入、TICK < MIN 平倉），粉綠區（頂分型確認次日起）只做空（TICK < MIN 放空、TICK > MAX 回補）；換色日第一筆 tick 強制平掉反方向持倉，該 tick 不反手。一般模式以K棒收盤價模擬，逐筆結果請用回測模式。"
              : "遮罩過濾：粉紅區只做多、粉綠區只做空，無遮罩區不交易；換色日第一筆 tick 強制平掉反方向持倉，該 tick 不反手。回測逐筆 tick 觸發，遮罩只用已確認分型，不顯示未來交易。"
            : mode === "live"
              ? "一般模式以K棒收盤價模擬，逐筆結果請用回測模式。"
              : "回測逐筆 tick 觸發，交易即時出現，不顯示未來交易。"
        }
        emptyText={
          maskFilterOn && dailyMaskBars.length === 0
            ? dailyMaskLoading
              ? "遮罩日K資料載入中…"
              : "尚無交易：遮罩日K資料尚未載入。"
            : mode === "backtest"
              ? maskFilterOn
                ? "尚無交易：等待粉紅區 TICK 突破 MAX(MA5,MA10,MA20) 或粉綠區跌破 MIN(MA5,MA10,MA20)（無遮罩區不交易，MA 暖身不足時不交易）。"
                : "尚無交易：等待 TICK 突破 MAX(MA5,MA10,MA20)（MA 暖身不足時不交易）。"
              : "尚無交易。"
        }
        computing={mode === "backtest" && strategyComputing}
        progress={mode === "backtest" ? strategyProgress : null}
        error={mode === "backtest" ? strategyError : null}
        onRetry={retryStrategy}
        retryLabel="重新計算策略一"
        entryThresholdLabel="MAX MA"
        exitThresholdLabel="MIN MA"
      />

      {/* Status / footer */}
      <footer className="shrink-0 border-t border-[#232a36] px-3 pb-safe pt-1.5 text-xs text-[#7d8aa0]">
        {showImportProgress && catalog && (
          <div className="mb-1.5">
            <div className="flex justify-between">
              <span>
                匯入歷史資料中（由最新往回，完成前圖表與回測僅含已匯入區間）：
                {catalog.imported.toLocaleString()} 交易日完成
                {catalog.pending > 0 && `，待匯入 ${catalog.pending.toLocaleString()} 個檔案`}
                {catalog.failed > 0 && `，失敗 ${catalog.failed}（將自動重試）`}
              </span>
              <span className="font-mono">{importPct}%</span>
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded bg-[#232a36]">
              <div
                className="h-full bg-[#2a4a7f] transition-all"
                style={{ width: `${importPct}%` }}
              />
            </div>
          </div>
        )}
        {importError && (
          <p className="mb-1 text-[#ff8a94]">
            匯入中斷：{importError}
            <button
              type="button"
              onClick={() => void runImportLoop(true)}
              className="ml-2 min-h-8 rounded border border-[#2a3444] px-2 text-[#d6deeb]"
            >
              重試匯入
            </button>
          </p>
        )}
        <p className="flex flex-wrap gap-x-2">
          <span>
            {coverage
              ? `K線：日 ${coverage.bars1d.toLocaleString()} · 60分 ${coverage.bars60m.toLocaleString()} · 5分 ${coverage.bars5m.toLocaleString()} · 1分 ${coverage.bars1m.toLocaleString()}`
              : ""}
          </span>
          <span>日K含夜盤（夜盤歸屬次一交易日）· 近月連續未調整價差 · 量=(B+S)/2 · 回測逐筆 tick 重播，形成中K棒即時更新</span>
          <a
            href="https://drive.google.com/drive/folders/1mLvxQdqEQUty9EOeUQ33BoQcqxToM-SE?usp=drive_link"
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-8 items-center text-[#6ea8fe] underline"
          >
            資料來源：Drive TaifexRPT
          </a>
        </p>
      </footer>
    </div>
  );
}
