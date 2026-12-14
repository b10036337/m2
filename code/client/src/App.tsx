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
  fmtSlopePct,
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
} from "../../server/src/indicators";
import {
  applyErMaskedStrategyTick,
  applyStrategyTick,
  cloneErMaskedStrategyState,
  cloneStrategyState,
  createErMaskedStrategyState,
  createStrategyState,
  gateIsOpen,
  makePrevDayGateLookup,
  prevClosesFromHistory,
  simulateBars,
  simulateBarsErMasked,
  STOP_LOSS_POINTS,
  summarizeTrades,
  type ErMaskedStrategyState,
  type ExitMode,
  type MaskMode,
  type StrategyState,
  type StrategySummary,
  type StrategyVariant,
  type Trade,
} from "../../server/src/strategy";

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
  { key: "maRatio", label: "MAXMA/MINMA-1（副圖）" },
  { key: "slope", label: "斜率 MAXMA/MINMA(5)（副圖，%/根，兩線>0上彎）" },
  { key: "er", label: "ER20 效率比（副圖，門檻0.2）" },
  { key: "erMask", label: "ER盤整遮罩（灰，ER≤0.2，隨ER顯示）" },
  { key: "chop", label: "CHOP 盤整指數(14)（副圖，門檻50，顯示口徑）" },
  { key: "volDry", label: "Volume Dry-up 量比(20)（副圖，<0.7量縮）" },
  { key: "ttm", label: "TTM Squeeze（副圖動量柱）" },
  { key: "overlap", label: "重疊K棒(5)（副圖，門檻0.6，顯示口徑）" },
  { key: "vwap", label: "VWAP（當日，夜盤+日盤累計）" },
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
// Actual Taipei calendar date-time of the tick. Night-session ticks
// belong to the next trading day (15:00 previous evening), so mixing
// the trading-day date with the tick's clock time made entries look
// later than same-day exits; show the real date/time and append the
// trading day (the 日K bucket the marker/equity slot sits on) when it
// differs.
function fmtTickTime(ts: number, tradingDay: string): string {
  const d = new Date(ts + 8 * 3600_000);
  const actualDay = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  const ms = ts % 1000;
  const frac = ms !== 0 ? `.${String(Math.floor(ms / 10)).padStart(2, "0")}` : "";
  const base = `${fmtDay(actualDay)} ${hh}:${mi}:${ss}${frac}`;
  return actualDay === tradingDay
    ? base
    : `${base}（交易日 ${tradingDay.slice(5).replace("-", "/")}）`;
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
  /** "stopLoss" exits label the stop price instead of MIN門檻. */
  exitReason?: Trade["exitReason"];
  holding: string;
  pnl: number;
  cumPnl: number;
  isOpen: boolean;
  upColor: string;
  downColor: string;
  /** ER-masked strategy only: 做多 · ER遮罩（前日ER20 x.xxx）. */
  sideText?: string;
  /** Hex color for sideText. */
  sideColor?: string;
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
      </td>
      <td className="whitespace-nowrap px-2 py-1.5 text-right">
        {props.exitPrice !== null ? props.exitPrice.toLocaleString() : "—"}
        {props.isOpen && <span className="block text-[10px] text-[#7d8aa0]">目前價</span>}
        {!props.isOpen && props.exitThreshold !== null && (
          <span
            className="block text-[10px]"
            style={{ color: props.exitReason === "stopLoss" ? "#ff8a94" : "#7d8aa0" }}
          >
            {props.exitReason === "stopLoss"
              ? `停損300 · 停損價 ${props.exitThreshold.toLocaleString()}`
              : `${props.exitThresholdLabel} ${props.exitThreshold.toFixed(1)}`}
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
// rendered newest-first so each new trade appears at the top. Both
// variants are long only (the ER mask never shorts); the direction
// factor is kept so P&L stays correct for any stored side.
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
  /** Epoch ms "now" for the open trade's holding time. */
  nowTs: number | null;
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
  /** 策略一/策略二 selector shown in the panel header. */
  variant: StrategyVariant;
  onVariantChange: (variant: StrategyVariant) => void;
  /** ER-mask （ER遮罩過濾） switch shown next to the strategy toggle. */
  maskFilterOn?: boolean;
  onMaskFilterToggle?: (on: boolean) => void;
  /**
   * Mask mode selector （單ER / ER+CHOP+重疊組合）, shown only for
   * 策略二 with the mask on; 策略一 always uses the single-ER gate.
   */
  maskMode?: MaskMode;
  onMaskModeChange?: (mode: MaskMode) => void;
  /**
   * Exit mode selector （原出場 / 停損300）, shown only for 策略一 with
   * the ER mask on; default 停損300.
   */
  exitMode?: ExitMode;
  onExitModeChange?: (mode: ExitMode) => void;
  /** Tick precompute still catching up: stats are partial, not final. */
  partial?: boolean;
}

// 全期真實逐 tick 回測對照：16 列全部由伺服器預算以介面原始檔案
// 列順序、近月最小到期逐 tick 跑出（getStrategyPanelStats），不再
// 硬編碼任何離線數字。口徑與日K五組一致：MAX/MIN 門檻為該週期前
// 已完成 K 收盤（收盤＝該 K 最後一筆 tick 價）前4/9/19均值的
// 最大／最小，K 開始前即固定；策略一狀態觸發、策略二穿越觸發
// （前一 tick 與當 tick 跟同一固定門檻比）；遮罩門檻用前一交易日
// 日K ER20/CHOP14/重疊率。筆數/勝率/損益/回撤皆為已平倉已實現，
// 損益扣成本每邊 2 點；未平倉不計入、另標進場價。策略一
// ER+CHOP／ER+CHOP+重疊僅對照，介面未提供此遮罩選項，永不反白。
type PanelStatsResponse = ApiResponse<typeof api, "getStrategyPanelStats">;
type PanelStatsRow = PanelStatsResponse["rows"][number];

interface BacktestRowDef {
  tfLabel: string;
  tf: PanelStatsRow["tf"];
  label: string;
  variant: StrategyVariant;
  mask: PanelStatsRow["mask"];
}
const BACKTEST_ROW_DEFS: BacktestRowDef[] = [
  { tfLabel: "日K", tf: "1d", label: "策略一", variant: 1, mask: "none" },
  { tfLabel: "日K", tf: "1d", label: "策略一＋ER遮罩", variant: 1, mask: "er" },
  { tfLabel: "日K", tf: "1d", label: "策略一＋ER遮罩＋停損300", variant: 1, mask: "er-stop300" },
  { tfLabel: "日K", tf: "1d", label: "策略一＋ER+CHOP", variant: 1, mask: "er-chop" },
  { tfLabel: "日K", tf: "1d", label: "策略一＋ER+CHOP+重疊", variant: 1, mask: "combo" },
  { tfLabel: "日K", tf: "1d", label: "策略二", variant: 2, mask: "none" },
  { tfLabel: "日K", tf: "1d", label: "策略二＋ER遮罩", variant: 2, mask: "er" },
  { tfLabel: "日K", tf: "1d", label: "策略二＋組合遮罩", variant: 2, mask: "combo" },
  { tfLabel: "60K", tf: "60m", label: "策略一", variant: 1, mask: "none" },
  { tfLabel: "60K", tf: "60m", label: "策略一＋ER遮罩", variant: 1, mask: "er" },
  { tfLabel: "60K", tf: "60m", label: "策略二", variant: 2, mask: "none" },
  { tfLabel: "60K", tf: "60m", label: "策略二＋ER遮罩", variant: 2, mask: "er" },
  { tfLabel: "5K", tf: "5m", label: "策略一", variant: 1, mask: "none" },
  { tfLabel: "5K", tf: "5m", label: "策略一＋ER遮罩", variant: 1, mask: "er" },
  { tfLabel: "5K", tf: "5m", label: "策略二", variant: 2, mask: "none" },
  { tfLabel: "5K", tf: "5m", label: "策略二＋ER遮罩", variant: 2, mask: "er" },
];

function BacktestComparison(props: {
  variant: StrategyVariant;
  maskFilterOn: boolean;
  maskMode: MaskMode;
  exitMode: ExitMode;
  upColor: string;
  downColor: string;
}) {
  const currentMask = !props.maskFilterOn
    ? "none"
    : props.variant === 2 && props.maskMode === "combo"
      ? "combo"
      : props.variant === 1 && props.exitMode === "stop300"
        ? "er-stop300"
        : "er";
  // Server-side panel pass over the same tick stream as the live
  // daily precompute; poll while it is still catching up so the
  // table fills in without a reload.
  const panelQuery = useQuery({
    queryKey: ["strategyPanelStats"],
    queryFn: () => api.getStrategyPanelStats({}),
    refetchInterval: (query) =>
      query.state.data && !query.state.data.progress.done ? 15000 : false,
  });
  const progress = panelQuery.data?.progress ?? null;
  const rowByKey = new Map(
    (panelQuery.data?.rows ?? []).map((row) => [row.key, row]),
  );
  const rangeText =
    progress?.firstDay && progress?.lastDay
      ? `${progress.firstDay}～${progress.lastDay}，共 ${progress.totalDays.toLocaleString()} 個交易日`
      : "全期";
  return (
    <div className="px-1 pb-2">
      <p className="px-2 pb-1.5 text-xs text-[#7d8aa0]">
        全期真實逐 tick 回測對照（{rangeText}）：16 列統一用介面原始
        檔案列順序、近月最小到期逐筆判定，站上／跌破以每一筆 TICK
        判定；MAX/MIN 門檻用該週期前已完成 K 收盤（收盤＝該 K
        最後一筆 TICK 價）前4/9/19均值的最大／最小，K 開始前即固定；
        策略一狀態觸發（空手 tick&gt;MAX 即買、持倉 tick&lt;MIN 即賣；
        停損300列另加持倉 tick≤進場價−300 即停損出場、與 tick&lt;MIN
        先到先出，出場後 tick&gt;MAX 且 ER 成立可再進場），
        策略二穿越觸發（前一 tick 與當 tick 跟同一固定門檻比）；遮罩
        門檻用前一交易日日K ER20（&gt;0.2）／CHOP14（&lt;50）／重疊率
        （&lt;0.6）。筆數、勝率、損益、回撤皆為已平倉已實現，損益已扣
        成本每邊 2 點，未平倉不計入（另標進場價）；策略一
        ER+CHOP／ER+CHOP+重疊僅對照，介面未提供此遮罩選項。
        上方即時統計為同一批逐 tick 交易（未扣費稅、含未平倉）。
        反白列＝目前選擇的日K組合。
      </p>
      {panelQuery.isLoading && (
        <p className="px-2 pb-1.5 text-xs text-[#f5c542]">載入面板統計中…</p>
      )}
      {panelQuery.isError && (
        <p className="px-2 pb-1.5 text-xs text-[#ff8a94]">
          面板統計載入失敗：
          {panelQuery.error instanceof Error
            ? panelQuery.error.message
            : "未知錯誤"}
        </p>
      )}
      {progress && !progress.done && (
        <p className="px-2 pb-1.5 text-xs text-[#f5c542]">
          面板逐 tick 預算計算中
          {progress.computedThroughDay
            ? `：已算至 ${progress.computedThroughDay}（${progress.computedDays.toLocaleString()}/${progress.totalDays.toLocaleString()} 個交易日），以下為部分期間數字，非全期結果`
            : panelQuery.data && panelQuery.data.rows.length > 0
              ? "：停損300列補算全期中，該列為部分期間數字，非全期結果"
              : "，尚無數字"}
          。
        </p>
      )}
      <div className="overflow-x-auto">
        <table
          aria-label="全期逐tick回測對照表"
          className="w-full border-collapse font-mono text-[11px] text-[#d6deeb] sm:text-xs"
        >
          <thead className="bg-[#151a23] text-left text-[#7d8aa0]">
            <tr>
              <th className="px-1.5 py-1.5 sm:px-2 font-medium">週期</th>
              <th className="px-1.5 py-1.5 sm:px-2 font-medium">策略</th>
              <th className="px-1.5 py-1.5 sm:px-2 text-right font-medium">筆數</th>
              <th className="px-1.5 py-1.5 sm:px-2 text-right font-medium">勝率</th>
              <th className="px-1.5 py-1.5 sm:px-2 text-right font-medium">損益（點）</th>
              <th className="px-1.5 py-1.5 sm:px-2 text-right font-medium">最大回撤（點）</th>
            </tr>
          </thead>
          <tbody>
            {BACKTEST_ROW_DEFS.map((def) => {
              const row = rowByKey.get(`${def.tf}-${def.variant}-${def.mask}`);
              const current =
                def.tf === "1d" &&
                def.variant === props.variant &&
                def.mask === currentMask;
              return (
                <tr
                  key={`${def.tf}-${def.variant}-${def.mask}`}
                  className={current ? "bg-[#1d2a42]" : undefined}
                >
                  <td className="px-1.5 py-1 sm:px-2">{def.tfLabel}</td>
                  <td className="px-1.5 py-1 sm:px-2">
                    {def.label}
                    {current ? "（目前選擇）" : ""}
                    {row?.openEntryPrice != null && (
                      <span className="text-[#7d8aa0]">
                        （未平倉 @{row.openEntryPrice.toLocaleString()}）
                      </span>
                    )}
                  </td>
                  <td className="px-1.5 py-1 text-right sm:px-2">
                    {row ? row.closed.toLocaleString() : "—"}
                  </td>
                  <td className="px-1.5 py-1 text-right sm:px-2">
                    {row?.winRate != null ? `${row.winRate.toFixed(1)}%` : "—"}
                  </td>
                  <td
                    className="px-1.5 py-1 text-right sm:px-2 font-semibold"
                    style={{
                      color:
                        row && row.netPnl < 0 ? props.downColor : props.upColor,
                    }}
                  >
                    {row ? fmtSigned(row.netPnl) : "—"}
                  </td>
                  <td className="px-1.5 py-1 text-right sm:px-2">
                    {row ? row.maxDrawdown.toLocaleString() : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {progress?.done && (
        <p className="px-2 pt-1.5 text-xs text-[#f5c542]">
          結論：此 MAX/MIN tick 穿越結構只適合日K——5K 四列全數
          大幅虧損（均線間距太窄、tick 穿越 whipsaw 爆掉），60K
          策略二同樣大幅虧損，60K 策略一靠 ER 遮罩才有像樣獲利
          但回撤近萬點，仍不如日K。策略一加 CHOP 明顯變差
          （損益約剩單 ER 的四分之一、回撤更大），與策略二相反；
          ER 對策略一近乎中性（筆數減半、點數相近）；策略一＋ER
          加停損300後損益更高、回撤大幅縮小，是目前各列中損益
          最高且回撤最小者。
        </p>
      )}
    </div>
  );
}

// Strategy performance summary + trade list with its toggle; updates
// tick-by-tick in backtest replay.
function StrategyPanel(props: StrategyPanelProps) {
  const summary = props.summary;
  const [showBacktest, setShowBacktest] = useState(false);
  return (
    <section
      aria-label={props.ariaLabel}
      className={`flex shrink-0 flex-col overflow-hidden border-t border-[#232a36] bg-[#0f141d] ${
        props.on ? "h-[min(540px,64dvh)] sm:h-[min(330px,42dvh)]" : ""
      }`}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
        <span
          className="inline-block h-[3px] w-4 rounded"
          style={{ backgroundColor: props.color }}
        />
        <h2 className="text-sm font-semibold">{props.title}</h2>
        <span className="text-xs text-[#7d8aa0]">{props.subtitle}</span>
        <span className="ml-auto flex flex-wrap items-center gap-3">
          <span
            role="group"
            aria-label="策略選擇"
            className="flex overflow-hidden rounded-md border border-[#2a3444]"
          >
            {([1, 2] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-label={v === 1 ? "選擇策略一" : "選擇策略二"}
                aria-pressed={props.variant === v}
                onClick={() => props.onVariantChange(v)}
                className={`min-h-8 px-2.5 text-sm ${
                  props.variant === v
                    ? "bg-[#2a4a7f] font-semibold text-white"
                    : "bg-[#151a23] text-[#aeb9cc]"
                }`}
              >
                {v === 1 ? "策略一" : "策略二"}
              </button>
            ))}
          </span>
          {props.onMaskFilterToggle && (
            <label className="flex min-h-8 cursor-pointer items-center gap-1.5 text-sm text-[#aeb9cc]">
              <input
                type="checkbox"
                aria-label="ER遮罩過濾開關"
                checked={props.maskFilterOn ?? false}
                onChange={(e) => props.onMaskFilterToggle?.(e.target.checked)}
                className="h-4 w-4 accent-[#2a4a7f]"
              />
              ER遮罩過濾
            </label>
          )}
          {props.variant === 2 && props.maskFilterOn && props.onMaskModeChange && (
            <span
              role="group"
              aria-label="遮罩模式"
              className="flex overflow-hidden rounded-md border border-[#2a3444]"
            >
              {(
                [
                  { mode: "er", label: "單ER", aria: "遮罩模式單ER" },
                  {
                    mode: "combo",
                    label: "ER+CHOP+重疊",
                    aria: "遮罩模式組合（ER加CHOP加重疊）",
                  },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.mode}
                  type="button"
                  aria-label={opt.aria}
                  aria-pressed={(props.maskMode ?? "er") === opt.mode}
                  onClick={() => props.onMaskModeChange?.(opt.mode)}
                  className={`min-h-8 px-2.5 text-sm ${
                    (props.maskMode ?? "er") === opt.mode
                      ? "bg-[#2a4a7f] font-semibold text-white"
                      : "bg-[#151a23] text-[#aeb9cc]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </span>
          )}
          {props.variant === 1 && props.maskFilterOn && props.onExitModeChange && (
            <span
              role="group"
              aria-label="出場模式"
              className="flex overflow-hidden rounded-md border border-[#2a3444]"
            >
              {(
                [
                  { mode: "original", label: "原出場", aria: "出場模式原出場" },
                  { mode: "stop300", label: "停損300", aria: "出場模式停損300" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.mode}
                  type="button"
                  aria-label={opt.aria}
                  aria-pressed={(props.exitMode ?? "stop300") === opt.mode}
                  onClick={() => props.onExitModeChange?.(opt.mode)}
                  className={`min-h-8 px-2.5 text-sm ${
                    (props.exitMode ?? "stop300") === opt.mode
                      ? "bg-[#2a4a7f] font-semibold text-white"
                      : "bg-[#151a23] text-[#aeb9cc]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </span>
          )}
          <button
            type="button"
            aria-label="全期逐tick回測對照開關"
            aria-pressed={showBacktest}
            onClick={() => setShowBacktest((v) => !v)}
            className={`min-h-8 rounded-md border border-[#2a3444] px-2.5 text-sm ${
              showBacktest
                ? "bg-[#2a4a7f] font-semibold text-white"
                : "bg-[#151a23] text-[#aeb9cc]"
            }`}
          >
            全期回測對照
          </button>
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
              {props.partial && (
                <span className="text-[#f5c542]">（部分預算，非完整結果）</span>
              )}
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
            {showBacktest ? (
              <BacktestComparison
                variant={props.variant}
                maskFilterOn={props.maskFilterOn ?? false}
                maskMode={props.maskMode ?? "er"}
                exitMode={props.exitMode ?? "stop300"}
                upColor={props.upColor}
                downColor={props.downColor}
              />
            ) : props.rows.length > 0 ? (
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
                      entryTime={fmtTickTime(trade.entryTs, trade.entryDay)}
                      entryPrice={trade.entryPrice}
                      entryThreshold={trade.entryThreshold}
                      entryThresholdLabel={props.entryThresholdLabel}
                      sideText={
                        props.maskFilterOn
                          ? props.variant === 2 && props.maskMode === "combo"
                            ? `做多 · 組合遮罩（前日ER20 ${
                                trade.entryEr !== null
                                  ? trade.entryEr.toFixed(3)
                                  : "—"
                              } · CHOP ${
                                trade.entryChop !== null
                                  ? trade.entryChop.toFixed(1)
                                  : "—"
                              } · 重疊 ${
                                trade.entryOverlap !== null
                                  ? trade.entryOverlap.toFixed(2)
                                  : "—"
                              }）`
                            : `做多 · ER遮罩${
                                props.variant === 1 &&
                                (props.exitMode ?? "stop300") === "stop300"
                                  ? "＋停損300"
                                  : ""
                              }（前日ER20 ${
                                trade.entryEr !== null
                                  ? trade.entryEr.toFixed(3)
                                  : "—"
                              }）`
                          : undefined
                      }
                      sideColor="#fbbf24"
                      exitTime={
                        trade.exitTs !== null
                          ? fmtTickTime(trade.exitTs, trade.exitDay ?? trade.entryDay)
                          : ""
                      }
                      exitPrice={isOpen ? props.currentPrice : trade.exitPrice}
                      exitThreshold={trade.exitThreshold}
                      exitThresholdLabel={props.exitThresholdLabel}
                      exitReason={trade.exitReason}
                      holding={fmtHolding(
                        (trade.exitTs ?? props.nowTs ?? trade.entryTs) -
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
    maRatio: false,
    slope: false,
    er: false,
    // ER盤整遮罩 sub-toggle defaults on so the <=0.2 gray chop mask
    // comes with the ER indicator; it only paints while `er` is on.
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
  // only confirms later must not change earlier colors early. The same
  // full daily history also feeds the strategy ER mask's previous-day
  // ER20 lookup (makePrevDayErLookup), fetched while that filter is on
  // even when both fractal-mask toggles are off.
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

  // Strategy: fixed MAX/MIN thresholds from the last 4/9/19 completed
  // closes of the current timeframe, known before the bucket starts.
  // 策略一 state-triggered (TICK > MAX buy 1, TICK < MIN close);
  // 策略二 crossing-triggered (previous TICK < MIN and this TICK >
  // MIN buys, downward cross of MAX closes; both ticks compared to
  // the same fixed threshold). Default 策略一, default on,
  // independent of the MA indicator display toggles. Backtest trades
  // accumulate tick-by-tick;
  // live DAILY trades are the server-side tick-by-tick precompute
  // (getStrategyTickTrades — 站上/跌破以 TICK 判定，never bar closes);
  // live intraday timeframes still simulate from loaded bar closes and
  // are labeled 收盤模擬.
  const [strategyOn, setStrategyOn] = useState(true);
  const [strategyVariant, setStrategyVariant] = useState<StrategyVariant>(1);
  // ER遮罩過濾 (ER mask): the selected strategy, long only, entries
  // gated on the previous trading day's daily ER20 > 0.2; exits follow
  // the plain rules and ER falling back never force-closes. Default on
  // per the user's request; turning it off restores the plain long-only
  // strategy for comparison. Needs the full daily bars (dailyMaskBars)
  // for the gate lookup, fetched while the filter is on. The 日K分型遮罩
  // indicator toggles remain display-only and no longer gate trades.
  const [maskFilterOn, setMaskFilterOn] = useState(true);
  // Mask mode for 策略二： "er" (default, single-ER gate) or "combo"
  // (previous day's ER20 > 0.2 AND CHOP14 < 50 AND overlap < 0.6).
  // 策略一 always uses the single-ER gate; the combo is an opt-in
  // comparison (picked from many compared combinations, so the panel
  // labels its overfitting risk) and never replaces the default.
  const [maskMode, setMaskMode] = useState<MaskMode>("er");
  const comboActive =
    maskFilterOn && strategyVariant === 2 && maskMode === "combo";
  const effectiveMaskMode: MaskMode = strategyVariant === 2 ? maskMode : "er";
  // Exit mode for 策略一+ER: "stop300" (default) exits on the first
  // holding tick <= entry - 300, whichever of the stop and tick < MIN
  // comes first, then the state trigger may re-enter (tick > MAX
  // with the ER gate open); "original" exits only on tick < MIN.
  const [exitMode, setExitMode] = useState<ExitMode>("stop300");
  const stopActive =
    maskFilterOn && strategyVariant === 1 && exitMode === "stop300";
  const [btTrades, setBtTrades] = useState<Trade[]>([]);
  const [strategyComputing, setStrategyComputing] = useState(false);
  const [strategyProgress, setStrategyProgress] = useState<string | null>(null);
  const [strategyError, setStrategyError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  // Result of a manual 更新資料 press, shown right under the toolbar:
  // without it a press that finds no new Drive file (or fails) looks
  // exactly like a dead button.
  const [importMsg, setImportMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // Live daily tick-precompute: trades + progress for the selected
  // variant/ER-mask combination. The precompute runs entirely server-side
  // (post-submit + interval schedule, all four combinations at once)
  // until it reaches the latest trading day; opening this page never
  // drives it. While it is still catching up, poll progress so the
  // panel fills in as the server advances.
  const tickTradesQuery = useQuery({
    queryKey: [
      "strategyTickTrades",
      strategyVariant,
      maskFilterOn,
      comboActive,
      stopActive,
    ],
    queryFn: () =>
      api.getStrategyTickTrades({
        variant: strategyVariant,
        mask: !maskFilterOn
          ? "none"
          : comboActive
            ? "combo"
            : stopActive
              ? "er-stop300"
              : "er",
      }),
    enabled: mode === "live" && tf === "1d" && strategyOn,
    refetchInterval: (query) =>
      query.state.data && !query.state.data.progress.done ? 15000 : false,
  });
  const tickProgress = tickTradesQuery.data?.progress ?? null;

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
  // Set by a manual 更新資料 press while an automatic loop is already
  // running: the loop upgrades itself to manual (skips the backtest
  // pause, rescans the Drive catalog, reports a result) instead of the
  // press being swallowed by a disabled button.
  const manualImportRef = useRef(false);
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
  const strategyVariantRef = useRef<StrategyVariant>(1);
  const maskFilterOnRef = useRef(true);
  const maskModeRef = useRef<MaskMode>("er");
  const exitModeRef = useRef<ExitMode>("stop300");
  const strategyStateRef = useRef<StrategyState | null>(null);
  const maskedStateRef = useRef<ErMaskedStrategyState | null>(null);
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
  // The fractal mask background is display-only now: it shows only
  // while its own indicator toggle is on. The strategy ER mask does
  // not force it on (ER has its own gray chop mask via the ER toggle).
  const maskShown = maskOn;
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

  // Live DAILY trades are the server-side tick-by-tick precompute
  // (full history from the first imported day, tick-judged entries and
  // exits), truncated at the cursor bar's trading day: a trade entered
  // after it is hidden, and one exiting after it shows as still open —
  // never future data. Live intraday timeframes simulate from loaded
  // bar closes （收盤模擬， labeled as such). Backtest trades come from
  // tick-by-tick replay state.
  const liveDailyTick = mode === "live" && tf === "1d";
  // While the tick precompute is still catching up, results are partial:
  // trades/stats/equity are capped at the last computed day (never
  // marked across the uncomputed period) and labeled 部分預算.
  const tickPartial = liveDailyTick && tickProgress !== null && !tickProgress.done;
  const liveTrades = useMemo(() => {
    if (mode !== "live" || !strategyOn) return [];
    if (tf === "1d") {
      const all = tickTradesQuery.data?.trades ?? [];
      const cursorDay = revealedBars[revealedBars.length - 1]?.day;
      if (!cursorDay) return [];
      const computedThrough = tickTradesQuery.data?.progress.computedThroughDay;
      const lastDay =
        computedThrough && computedThrough < cursorDay ? computedThrough : cursorDay;
      const out: Trade[] = [];
      for (const t of all) {
        if (t.entryDay > lastDay) break;
        if (t.exitDay !== null && t.exitDay > lastDay) {
          out.push({
            ...t,
            exitTs: null,
            exitDay: null,
            exitPrice: null,
            exitBucketS: null,
            exitThreshold: null,
            exitReason: null,
          });
        } else {
          out.push(t);
        }
      }
      return out;
    }
    if (maskFilterOn) {
      // The gate reads the previous trading day's daily indicators
      // from the full daily history (the loaded intraday window may
      // start long after the warm-up); until those bars arrive there
      // are no masked trades to show.
      if (dailyMaskBars.length === 0) return [];
      return simulateBarsErMasked(
        revealedBars,
        makePrevDayGateLookup(dailyMaskBars),
        strategyVariant,
        effectiveMaskMode,
        stopActive ? STOP_LOSS_POINTS : null,
      );
    }
    return simulateBars(revealedBars, strategyVariant);
  }, [
    mode,
    tf,
    strategyOn,
    strategyVariant,
    maskFilterOn,
    effectiveMaskMode,
    stopActive,
    dailyMaskBars,
    revealedBars,
    tickTradesQuery.data,
  ]);
  const displayTrades = mode === "live" ? liveTrades : btTrades;
  // Current gate values for the panel subtitle: previous trading
  // day's daily ER20 / CHOP14 / overlap for the day on screen (live
  // cursor day / replay day), so the user can see whether entries
  // are currently allowed.
  const gateLookup = useMemo(
    () => makePrevDayGateLookup(dailyMaskBars),
    [dailyMaskBars],
  );
  const erGateDay =
    mode === "backtest" ? (btTickInfo?.date ?? null) : (lastBar?.day ?? null);
  const gateNow =
    maskFilterOn && erGateDay ? gateLookup(erGateDay) : null;
  const erGateNow = gateNow?.er ?? null;
  const currentPrice =
    mode === "backtest" ? (btTickInfo?.p ?? lastBar?.c ?? null) : (lastBar?.c ?? null);
  // Mark price for strategy stats: while the tick precompute is partial
  // and the cursor is past the computed day, mark the open trade at the
  // last computed day's close instead of today's price.
  const strategyPrice =
    tickPartial &&
    tickProgress?.computedThroughDay &&
    lastBar &&
    lastBar.day > tickProgress.computedThroughDay
      ? tickProgress.computedThroughClose
      : currentPrice;
  const strategySummary = useMemo(
    () => summarizeTrades(displayTrades, strategyPrice),
    [displayTrades, strategyPrice],
  );
  // The exact range behind the strategy numbers, shown in the panel:
  // live daily is the full-history tick precompute up to the cursor
  // day (with its progress while it is still catching up); live
  // intraday simulates over the currently loaded (revealed) bars only;
  // backtest shows the applied date range and the current tick.
  const calcRangeLabel = useMemo(() => {
    if (mode === "backtest") {
      if (!btApplied) return "計算範圍：回測尚未套用日期範圍";
      return `計算範圍：回測 ${fmtDay(btApplied.from)} ～ ${fmtDay(btApplied.to)} · 目前 tick ${
        btTickInfo ? fmtTickTime(btTickInfo.ts, btTickInfo.date) : "—"
      }（回測模式 · 真實逐 TICK 判定：固定門檻，站上／跌破以每一筆 TICK 判定）`;
    }
    const first = revealedBars[0];
    const last = revealedBars[revealedBars.length - 1];
    if (!first || !last) return "計算範圍：尚無K棒";
    if (tf === "1d") {
      // Progress is for the selected combination (the combo mask
      // catches up over history on its own schedule).
      const comboPrefix = comboActive ? "組合遮罩" : stopActive ? "停損300" : "";
      const progress = tickProgress
        ? tickProgress.done
          ? `${comboPrefix}逐tick預算完成（${tickProgress.totalDays.toLocaleString()} 個交易日）`
          : `${comboPrefix}逐tick預算中：已算至 ${
              tickProgress.computedThroughDay
                ? fmtDay(tickProgress.computedThroughDay)
                : "—"
            }（${tickProgress.computedDays.toLocaleString()}/${tickProgress.totalDays.toLocaleString()} 個交易日），未算到的日期尚無交易`
        : "逐tick預算載入中…";
      return `計算範圍：${
        tickProgress?.firstDay ? fmtDay(tickProgress.firstDay) : "—"
      } ～ ${fmtDay(last.day)}（一般模式日K · 真實逐 TICK 判定：固定門檻（前4/9/19日收盤均值最大/最小），站上／跌破以每一筆 TICK 判定，非收盤價；${progress}）`;
    }
    const tfLabel = tf === "60m" ? "60分K" : tf === "5m" ? "5分K" : "1分K";
    return `計算範圍：${fmtBarDateTime(first, tf)} ～ ${fmtBarDateTime(last, tf)}（目前載入的 ${revealedBars.length.toLocaleString()} 根K棒；一般模式${tfLabel} · 收盤模擬：站上／跌破以${tfLabel}收盤價判定，非盤中 TICK，逐 TICK 判定請用日K或回測模式）`;
  }, [mode, btApplied, btTickInfo, revealedBars, tf, tickProgress, comboActive, stopActive]);
  const tradeMarkers = useMemo<TradeMarker[]>(() => {
    if (!strategyOn) return [];
    const markers: TradeMarker[] = [];
    for (const t of displayTrades) {
      // Long only with or without the ER mask: entry = B, exit = S.
      const color = STRATEGY_COLOR;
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
  }, [displayTrades, strategyOn]);
  const equitySeries = useMemo<EquitySeries[]>(
    () =>
      strategyOn
        ? [
            {
              id: "s1",
              label: `${strategyVariant === 2 ? "策略二" : "策略一"}${comboActive ? "＋組合遮罩" : stopActive ? "＋ER遮罩＋停損300" : maskFilterOn ? "＋ER遮罩" : ""}${tickPartial ? "（部分預算）" : ""}`,
              color: STRATEGY_COLOR,
              trades: displayTrades,
            },
          ]
        : [],
    [displayTrades, strategyOn, strategyVariant, maskFilterOn, comboActive, stopActive, tickPartial],
  );
  const tradeRows = useMemo(
    () => makeTradeRows(displayTrades, strategyPrice),
    [displayTrades, strategyPrice],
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
        // The active simulator follows the 策略一/策略二 selector and
        // the ER-mask toggle: ER-masked entries resolve the previous
        // trading day's daily ER20 from the full daily history (a
        // day's gate never reads its own or later closes, so replay
        // sees no future data), plain trades use the long-only state.
        // Both share the snapshot shape.
        const useMask = maskFilterOnRef.current;
        const variant = strategyVariantRef.current;
        // Combo gate is 策略二-only; 策略一 always single-ER.
        const maskModeForVariant: MaskMode =
          variant === 2 ? maskModeRef.current : "er";
        // 停損300 applies to 策略一+ER only.
        const stopLossPoints =
          useMask && variant === 1 && exitModeRef.current === "stop300"
            ? STOP_LOSS_POINTS
            : null;
        let masked: ErMaskedStrategyState | null = null;
        let plain: StrategyState | null = null;
        const initStates = (seed: number[]) => {
          masked = useMask
            ? createErMaskedStrategyState(
                seed,
                makePrevDayGateLookup(dailyMaskBarsRef.current),
                variant,
                maskModeForVariant,
                stopLossPoints,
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
          if (masked) applyErMaskedStrategyTick(masked, tick);
          else if (plain) applyStrategyTick(plain, tick, variant);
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
            ? cloneErMaskedStrategyState(maskedStateRef.current)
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
            applyStrategyTick(
              strategyState,
              { ts, day: day.date, price, bucketS },
              strategyVariantRef.current,
            )
          ) {
            tradesChanged = true;
          }
          if (
            maskedState &&
            applyErMaskedStrategyTick(maskedState, { ts, day: day.date, price, bucketS })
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

  // A newer trading day appearing in coverage (daily schedule import, or
  // another tab) must reach the chart too: status polling alone only
  // updates the header text, leaving stale bars on screen. Reload when
  // the view sits at the latest edge; never yank a user who panned into
  // history, and let the import loop handle its own reload.
  const prevMaxDayRef = useRef<string | null>(null);
  useEffect(() => {
    const maxDay = coverage?.maxDay ?? null;
    const prev = prevMaxDayRef.current;
    if (maxDay) prevMaxDayRef.current = maxDay;
    if (!maxDay || !prev || maxDay <= prev) return;
    if (!initialLoadRef.current || importLoopRef.current) return;
    if (modeRef.current !== "live") return;
    if (viewRef.current.right < barsRef.current.length - 6) return;
    void loadLive(tfRef.current);
    void queryClient.invalidateQueries({ queryKey: ["strategyTickTrades"] });
  }, [coverage?.maxDay, loadLive, queryClient]);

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

  // Daily bars are needed by the chart fractal masks AND by the
  // strategy ER mask (previous-day ER20 from the full daily history).
  const dailyBarsNeeded = maskOn || (strategyOn && maskFilterOn);
  useEffect(() => {
    if (!dailyBarsNeeded || !coverage?.maxDay) return;
    const key = `${coverage.maxDay}:${coverage.bars1d}`;
    if (key !== dailyMaskForKey) void loadDailyMask(key);
  }, [dailyBarsNeeded, coverage?.maxDay, coverage?.bars1d, dailyMaskForKey, loadDailyMask]);

  // Backtest: when the daily bars the ER mask depends on arrive (or
  // are refreshed), rebuild the ER-masked trades up to the current
  // tick — a recompute that ran before they loaded saw a closed gate.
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
    async (refreshCatalogFirst: boolean, manual = false) => {
      if (importLoopRef.current) {
        // A manual press while a loop is already running upgrades that
        // loop to manual (see manualImportRef) instead of being
        // swallowed — the button is never disabled for this reason.
        if (manual) {
          manualImportRef.current = true;
          setImportMsg({ ok: true, text: "正在檢查 Drive 是否有新交易日…" });
        }
        return;
      }
      importLoopRef.current = true;
      setImporting(true);
      setImportError(null);
      if (manual) setImportMsg({ ok: true, text: "正在檢查 Drive 是否有新交易日…" });
      const beforeMaxDay =
        queryClient.getQueryData<Status>(["status"])?.coverage.maxDay ?? null;
      let refresh = refreshCatalogFirst;
      let manualEffective = manual;
      let importedTotal = 0;
      // Only failures newer than the current latest day count toward
      // the manual result: incremental import only fetches new days
      // (pending, plus failed newer than the latest imported day);
      // known permanently-damaged old files (e.g. 2026-11-23) are
      // never re-fetched automatically.
      let failedTotal = 0;
      let lastStatus: Status | null = null;
      // Consume a manual press that arrived while this loop was running:
      // from here on it behaves as a manual update (catalog rescan,
      // no backtest pause, result message at the end).
      const adoptManualPress = () => {
        if (!manualImportRef.current) return;
        manualImportRef.current = false;
        manualEffective = true;
        refresh = true;
      };
      try {
        for (;;) {
          adoptManualPress();
          // Pause automatic backfill while tick replay is on screen:
          // Drive bandwidth is shared, and replay day loads must stay
          // responsive. A manual press runs anyway (user-initiated, and
          // the server yields to an in-progress replay day fetch).
          while (!manualEffective && modeRef.current === "backtest") {
            await new Promise((r) => setTimeout(r, 500));
            adoptManualPress();
          }
          const res = await api.importData({
            budgetMs: 20000,
            maxFiles: 600,
            refreshCatalog: refresh,
          });
          refresh = false;
          importedTotal += res.imported;
          failedTotal += res.failedDates.filter(
            (d) => beforeMaxDay === null || d > beforeMaxDay,
          ).length;
          lastStatus = res.status;
          queryClient.setQueryData(["status"], res.status);
          if (!initialLoadRef.current && res.status.coverage.maxDay) {
            initialLoadRef.current = true;
            void loadLive(tfRef.current);
          }
          // A manual press during this iteration queues a catalog
          // rescan; don't break before honoring it.
          adoptManualPress();
          const pending = res.status.catalog.pending;
          if (pending === 0 && !refresh) break;
          if (res.processed === 0 && !refresh) break;
        }
        // New trading day(s) landed: the bars on screen are stale until
        // reloaded (status/coverage alone does not redraw the chart).
        // Reload when the view sits at the latest edge; if the user has
        // panned into history, leave their place and say so instead.
        const afterMaxDay = lastStatus?.coverage.maxDay ?? null;
        const gainedNewDay =
          afterMaxDay !== null && (beforeMaxDay === null || afterMaxDay > beforeMaxDay);
        let reloaded = false;
        if (gainedNewDay && modeRef.current === "live" && initialLoadRef.current) {
          const atLatestEdge =
            viewRef.current.right >= barsRef.current.length - 6;
          if (atLatestEdge) {
            void loadLive(tfRef.current);
            reloaded = true;
          }
        }
        if (gainedNewDay) {
          void queryClient.invalidateQueries({ queryKey: ["strategyTickTrades"] });
        }
        if (manualEffective) {
          const through = afterMaxDay ? fmtDay(afterMaxDay) : "—";
          if (failedTotal > 0) {
            setImportMsg({
              ok: false,
              text: `更新完成，但 ${failedTotal} 天下載失敗（稍後會自動重試）· 資料至 ${through}`,
            });
          } else if (importedTotal > 0) {
            setImportMsg({
              ok: true,
              text: gainedNewDay
                ? `已更新：匯入 ${importedTotal} 個交易日，資料至 ${through}${
                    reloaded
                      ? ""
                      : modeRef.current === "backtest"
                        ? "（切回看盤模式查看新K棒）"
                        : "（按「最新」查看新K棒）"
                  }`
                : `已更新：補齊 ${importedTotal} 個交易日，資料至 ${through}`,
            });
          } else {
            setImportMsg({
              ok: true,
              text: `已檢查 Drive：尚無新交易日，資料至 ${through}（已是最新）`,
            });
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "匯入失敗";
        if (manualEffective || manualImportRef.current) {
          manualImportRef.current = false;
          setImportMsg({ ok: false, text: `更新失敗：${message}` });
        } else setImportError(message);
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

  // The ER-mask toggle: switching it rebuilds the backtest trades
  // from the range start with the other simulator (ER-masked vs plain),
  // so the panel numbers always match the switch. Live mode recomputes
  // from the loaded bars automatically.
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

  // The mask-mode selector （單ER / ER+CHOP+重疊組合， 策略二 only):
  // same rebuild contract as the ER-mask toggle.
  const changeMaskMode = (mode: MaskMode) => {
    if (mode === maskModeRef.current) return;
    setMaskMode(mode);
    maskModeRef.current = mode;
    if (
      strategyOnRef.current &&
      modeRef.current === "backtest" &&
      btTickIdxRef.current >= 0 &&
      btDaysRef.current.length > 0
    ) {
      void recomputeStrategy(btDayIdxRef.current, btTickIdxRef.current, tfRef.current);
    }
  };

  // The exit-mode selector （原出場 / 停損300， 策略一+ER only): same
  // rebuild contract as the mask-mode selector.
  const changeExitMode = (mode: ExitMode) => {
    if (mode === exitModeRef.current) return;
    setExitMode(mode);
    exitModeRef.current = mode;
    if (
      strategyOnRef.current &&
      modeRef.current === "backtest" &&
      btTickIdxRef.current >= 0 &&
      btDaysRef.current.length > 0
    ) {
      void recomputeStrategy(btDayIdxRef.current, btTickIdxRef.current, tfRef.current);
    }
  };

  // The 策略一/策略二 selector: same rebuild contract as the ER-mask
  // toggle — backtest trades recompute from the range start with the
  // newly selected variant's thresholds, live mode recomputes from the
  // loaded bars automatically.
  const changeStrategyVariant = (variant: StrategyVariant) => {
    if (variant === strategyVariantRef.current) return;
    setStrategyVariant(variant);
    strategyVariantRef.current = variant;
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
    if (modeRef.current === "live" && tfRef.current === "1d") {
      // The precompute itself is server-scheduled; retrying here only
      // re-reads its trades/progress.
      void tickTradesQuery.refetch();
      return;
    }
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
            onClick={() => void runImportLoop(true, true)}
            aria-label="更新資料"
            className={`min-h-9 rounded-md border border-[#2a3444] bg-[#151a23] px-2 text-sm text-[#aeb9cc] ${importing ? "opacity-60" : ""}`}
          >
            {importing ? "更新中…" : "更新資料"}
          </button>
        </div>
      </div>

      {importMsg && (
        <div
          role="status"
          aria-live="polite"
          className={`flex items-center gap-2 border-b border-[#232a36] bg-[#10151e] px-3 py-1.5 text-sm ${
            importMsg.ok ? "text-[#aeb9cc]" : "text-[#ff8a94]"
          }`}
        >
          <span>{importMsg.text}</span>
          <button
            type="button"
            aria-label="關閉更新訊息"
            onClick={() => setImportMsg(null)}
            className="ml-auto min-h-8 min-w-8 rounded border border-[#2a3444] px-1 text-[#7d8aa0]"
          >
            ✕
          </button>
        </div>
      )}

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
            {toggles.maRatio && indicators.maRatioMinus1[readoutIdx] != null && (
              <span className="text-[#38bdf8]">
                MAXMA/MINMA-1 {indicators.maRatioMinus1[readoutIdx]?.toFixed(4)}
              </span>
            )}
            {toggles.slope &&
              (indicators.maMaxSlope[readoutIdx] != null &&
              indicators.maMinSlope[readoutIdx] != null ? (
                <span>
                  <span className="text-[#ff7a1a]">
                    斜率(5) MAXMA {fmtSlopePct(indicators.maMaxSlope[readoutIdx] ?? 0)}
                  </span>{" "}
                  <span className="text-[#22d3ee]">
                    MINMA {fmtSlopePct(indicators.maMinSlope[readoutIdx] ?? 0)}
                  </span>{" "}
                  <span
                    className={
                      (indicators.maMaxSlope[readoutIdx] ?? 0) > 0 &&
                      (indicators.maMinSlope[readoutIdx] ?? 0) > 0
                        ? "text-[#f23645]"
                        : "text-[#7d8aa0]"
                    }
                  >
                    {(indicators.maMaxSlope[readoutIdx] ?? 0) > 0 &&
                    (indicators.maMinSlope[readoutIdx] ?? 0) > 0
                      ? "（兩線>0 上彎）"
                      : (indicators.maMaxSlope[readoutIdx] ?? 0) < 0 &&
                          (indicators.maMinSlope[readoutIdx] ?? 0) < 0
                        ? "（兩線<0 下彎）"
                        : "（未同步上彎）"}
                  </span>
                </span>
              ) : (
                <span className="text-[#ff7a1a]">斜率(5) —（暖身不足，需25根K）</span>
              ))}
            {toggles.er &&
              (indicators.er20[readoutIdx] != null ? (
                <span className="text-[#fbbf24]">
                  ER20 {indicators.er20[readoutIdx]?.toFixed(3)}（
                  {(indicators.er20[readoutIdx] ?? 0) > 0.2
                    ? ">0.2 趨勢"
                    : "≤0.2 盤整"}
                  {toggles.erMask &&
                    ((indicators.er20[readoutIdx] ?? 0) > 0.2
                      ? " · 無遮罩"
                      : " · 灰色盤整遮罩區")}
                  ）
                </span>
              ) : (
                <span className="text-[#fbbf24]">ER20 —（暖身不足，需21根K）</span>
              ))}
            {toggles.chop &&
              (indicators.chop14[readoutIdx] != null ? (
                <span className="text-[#2dd4bf]">
                  CHOP(14) {indicators.chop14[readoutIdx]?.toFixed(1)}（
                  {(indicators.chop14[readoutIdx] ?? 0) >= 50
                    ? "≥50 盤整"
                    : "<50 趨勢"}
                  ）
                </span>
              ) : (
                <span className="text-[#2dd4bf]">CHOP(14) —（暖身不足，需14根K）</span>
              ))}
            {toggles.volDry &&
              (indicators.volRatio[readoutIdx] != null ? (
                <span className="text-[#e879f9]">
                  量比(20) {indicators.volRatio[readoutIdx]?.toFixed(2)}（
                  {(indicators.volRatio[readoutIdx] ?? 0) < 0.7
                    ? "<0.7 量縮"
                    : "≥0.7 正常"}
                  ）
                </span>
              ) : (
                <span className="text-[#e879f9]">量比(20) —（暖身不足，需21根K）</span>
              ))}
            {toggles.ttm &&
              (indicators.ttm.squeeze[readoutIdx] ? (
                <span className="text-[#d6deeb]">
                  TTM Squeeze{" "}
                  {indicators.ttm.squeeze[readoutIdx] === "on"
                    ? "ON（壓縮）"
                    : indicators.ttm.squeeze[readoutIdx] === "off"
                      ? "OFF（釋放）"
                      : "無"}
                  {indicators.ttm.momentum[readoutIdx] != null &&
                    ` · 動量 ${indicators.ttm.momentum[readoutIdx]?.toFixed(0)}`}
                </span>
              ) : (
                <span className="text-[#d6deeb]">TTM Squeeze —（暖身不足，需20根K）</span>
              ))}
            {toggles.overlap &&
              (indicators.overlap5[readoutIdx] != null ? (
                <span className="text-[#fb7185]">
                  重疊率(5) {indicators.overlap5[readoutIdx]?.toFixed(2)}（
                  {(indicators.overlap5[readoutIdx] ?? 0) >= 0.6
                    ? "≥0.6 盤整"
                    : "<0.6 非盤整"}
                  ）
                </span>
              ) : (
                <span className="text-[#fb7185]">重疊率(5) —（暖身不足，需5根K）</span>
              ))}
            {toggles.vwap && indicators.vwap[readoutIdx] != null && (
              <span className="text-[#e8edf5]">
                VWAP {indicators.vwap[readoutIdx]?.toFixed(0)}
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
          currentPrice={strategyPrice}
          view={view}
          onViewChange={setView}
          crosshair={crosshair}
          onCrosshair={setCrosshair}
          upColor={upColor}
          downColor={downColor}
          tf={tf}
          computing={mode === "backtest" && strategyComputing}
          capBucketS={tickPartial ? (tickProgress?.computedThroughBucketS ?? null) : null}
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
        ariaLabel={strategyVariant === 2 ? "策略二交易清單" : "策略一交易清單"}
        title={
          comboActive
            ? "策略二＋組合遮罩：前一交易日 ER20>0.2 且 CHOP14<50 且重疊率<0.6 才進場 · 只做多"
            : stopActive
              ? "策略一＋ER遮罩＋停損300：前一交易日日K ER20>0.2 才進場 · 持倉跌破進場價−300 或 MIN 先到先出 · 只做多"
            : maskFilterOn
              ? `${strategyVariant === 2 ? "策略二" : "策略一"}＋ER遮罩：前一交易日日K ER20>0.2 才進場 · 只做多`
            : mode === "live" && tf !== "1d"
              ? // Live intraday is a bar-close simulation: the rules
                // below are judged close-to-close, never by ticks.
                // Live daily and backtest are tick-judged.
                strategyVariant === 2
                ? "策略二（收盤模擬）：前一根收盤 < 固定MIN門檻 且當根收盤 > MIN 買入 · 收盤向下穿越固定MAX門檻平倉"
                : "策略一（收盤模擬）：收盤價 > 固定MAX門檻買入 · 收盤價 < 固定MIN門檻平倉"
              : strategyVariant === 2
                ? "策略二：前一 TICK < 固定MIN門檻 且當 TICK > MIN 買入 · 向下穿越固定MAX門檻平倉"
                : "策略一：TICK > 固定MAX門檻買入 · TICK < 固定MIN門檻平倉"
        }
        subtitle={`${
          liveDailyTick
            ? "一般模式日K · 真實逐 TICK 判定（預算交易清單，固定門檻，站上／跌破以每一筆 TICK 判定）"
            : mode === "live"
              ? "一般模式 · 收盤模擬（站上／跌破以收盤價判定，非 TICK）"
              : "回測模式 · 真實逐 TICK 判定（固定門檻，站上／跌破以每一筆 TICK 判定）"
        } · ${
          comboActive
            ? `組合遮罩（進場門檻定義）：進場日用之前已完成日K ER20>0.2、CHOP14<50、重疊率<0.6（最近5根各自與前一根重疊/自身高低幅平均，與圖上重疊K棒顯示口徑不同）三者同時成立才允許進場 · 進場後照原規則出場，門檻失效不平倉 · 只做多 · 1 口 · 目前週期固定門檻${
                gateNow
                  ? ` · 目前門檻前日 ER20 ${gateNow.er !== null ? gateNow.er.toFixed(3) : "—"} / CHOP ${gateNow.chop !== null ? gateNow.chop.toFixed(1) : "—"} / 重疊 ${gateNow.overlap !== null ? gateNow.overlap.toFixed(2) : "—"}（${gateIsOpen(gateNow, "combo") ? "三者成立可進場" : "未全成立不進場"}）`
                  : ""
              }`
            : maskFilterOn
              ? `ER遮罩：進場日用前一交易日日K ER20（已確認收盤），>0.2 才允許進場 · ${stopActive ? "停損300：持倉 tick≤進場價−300 即停損出場、與 tick<MIN 先到先出，出場後 tick>MAX 且 ER 成立可再進場" : "進場後照原規則出場"}，ER跌回≤0.2不平倉 · 只做多 · 1 口 · 目前週期固定門檻${
                  erGateNow !== null
                    ? ` · 目前門檻前日ER20 ${erGateNow.toFixed(3)}（${erGateNow > 0.2 ? ">0.2 可進場" : "≤0.2 不進場"}）`
                    : ""
                }`
              : "只做多 · 1 口 · 目前週期固定門檻"
        }`}
        color={STRATEGY_COLOR}
        toggleLabel={strategyVariant === 2 ? "策略二開關" : "策略一開關"}
        on={strategyOn}
        onToggle={toggleStrategy}
        variant={strategyVariant}
        onVariantChange={changeStrategyVariant}
        maskFilterOn={maskFilterOn}
        onMaskFilterToggle={toggleMaskFilter}
        maskMode={maskMode}
        onMaskModeChange={changeMaskMode}
        exitMode={exitMode}
        onExitModeChange={changeExitMode}
        partial={tickPartial}
        summary={strategySummary}
        rows={tradeRows}
        totalTrades={displayTrades.length}
        currentPrice={strategyPrice}
        nowTs={
          mode === "backtest"
            ? (btTickInfo?.ts ?? null)
            : lastBar
              ? tf === "1d"
                ? // Daily bar ts is the previous evening's night open;
                  // "now" for an open tick trade is the day session
                  // close (13:45 Taipei) of the cursor trading day.
                  epochDayOf(
                    tickPartial &&
                      tickProgress?.computedThroughDay &&
                      lastBar.day > tickProgress.computedThroughDay
                      ? tickProgress.computedThroughDay
                      : lastBar.day,
                  ) *
                    86400000 +
                  (825 - 480) * 60000
                : lastBar.ts + bucketMinutes(tf) * 60000
              : null
        }
        upColor={upColor}
        downColor={downColor}
        rangeLabel={calcRangeLabel}
        note={
          comboActive
            ? liveDailyTick
              ? "一般模式日K為逐 TICK 判定（伺服器預算交易清單）：站上／跌破以每一筆 TICK 為準，不是收盤價；MAX/MIN門檻用進場日之前已完成日K收盤（收盤=當日近月最後一筆TICK價）前4/9/19日均值的最大/最小，開盤前固定，穿越判定前一TICK與當TICK跟同一門檻比。組合遮罩：只做多，進場當日的前一交易日日K ER20>0.2、CHOP14<50、重疊率<0.6 三者同時成立才允許買入（門檻用進場日之前已完成日K定義：ER20=|close[-1]-close[-21]|/近20日收盤差絕對值和、CHOP14 的 TR 用前收盤、重疊率=最近5根已完成日K各自與前一根重疊長度/自身高低幅的平均；圖上 CHOP/重疊K棒指標為顯示口徑，數值可能不同）（前一 TICK < MIN 且當 TICK > MIN 向上穿越買入）；進場後照原規則出場（向下穿越 MAX 平倉），門檻失效不強制平倉，也不放空。注意：此組合是多重比較後挑出的最佳組合，有過度擬合風險，歷史績效不代表未來；預設仍為單ER遮罩。"
              : mode === "live"
                ? "一般模式分K為收盤模擬：站上／跌破只看K棒收盤價，盤中 TICK 站上不算，逐 TICK 判定請用日K或回測模式。組合遮罩：只做多，進場日的前一交易日日K ER20>0.2、CHOP14<50、重疊率<0.6 三者同時成立才允許買入（門檻用進場日之前已完成日K定義：ER20=|close[-1]-close[-21]|/近20日收盤差絕對值和、CHOP14 的 TR 用前收盤、重疊率=最近5根已完成日K各自與前一根重疊長度/自身高低幅的平均；圖上 CHOP/重疊K棒指標為顯示口徑，數值可能不同）（前一根收盤 < MIN 且當根收盤 > MIN 買入）；進場後照原規則出場（收盤向下穿越 MAX 平倉），門檻失效不強制平倉，也不放空。注意：此組合是多重比較後挑出的最佳組合，有過度擬合風險，歷史績效不代表未來；預設仍為單ER遮罩。"
                : "回測模式逐 TICK 判定：站上／跌破以每一筆 TICK 為準，不是收盤價；MAX/MIN門檻用進場日之前已完成日K收盤（收盤=當日近月最後一筆TICK價）前4/9/19日均值的最大/最小，開盤前固定，穿越判定前一TICK與當TICK跟同一門檻比。組合遮罩：只做多，進場日的前一交易日日K ER20>0.2、CHOP14<50、重疊率<0.6 三者同時成立才允許進場（門檻用進場日之前已完成日K定義：重疊率=最近5根各自與前一根重疊長度/自身高低幅平均，與圖上重疊K棒顯示口徑不同；只用已確認日K，不偷看當日）；進場後照原規則出場，門檻失效不強制平倉，也不放空。不顯示未來交易。注意：此組合是多重比較後挑出的最佳組合，有過度擬合風險，歷史績效不代表未來；預設仍為單ER遮罩。"
            : maskFilterOn
              ? liveDailyTick
              ? strategyVariant === 2
                ? "一般模式日K為逐 TICK 判定（伺服器預算交易清單）：站上／跌破以每一筆 TICK 為準，不是收盤價；MAX/MIN門檻用進場日之前已完成日K收盤（收盤=當日近月最後一筆TICK價）前4/9/19日均值的最大/最小，開盤前固定，穿越判定前一TICK與當TICK跟同一門檻比。ER遮罩：只做多，進場當日的前一交易日日K ER20>0.2 才允許買入（前一 TICK < MIN 且當 TICK > MIN 向上穿越買入）；進場後照原規則出場（向下穿越 MAX 平倉），ER跌回≤0.2不強制平倉，也不放空。"
                : `一般模式日K為逐 TICK 判定（伺服器預算交易清單）：站上／跌破以每一筆 TICK 為準，不是收盤價；MAX/MIN門檻用進場日之前已完成日K收盤（收盤=當日近月最後一筆TICK價）前4/9/19日均值的最大/最小，開盤前固定，穿越判定前一TICK與當TICK跟同一門檻比。ER遮罩：只做多，進場當日的前一交易日日K ER20>0.2 才允許買入（TICK > MAX 買入）；${stopActive ? "停損300：持倉 TICK≤進場價−300 即停損出場、與 TICK < MIN 先到先出（清單標停損300與停損價），出場後 TICK>MAX 且 ER 成立可再進場（出場當筆不重進）；" : "進場後照原規則出場（TICK < MIN 平倉）；"}ER跌回≤0.2不強制平倉，也不放空。`
              : mode === "live"
                ? strategyVariant === 2
                  ? "一般模式分K為收盤模擬：站上／跌破只看K棒收盤價，盤中 TICK 站上不算，逐 TICK 判定請用日K或回測模式。ER遮罩：只做多，進場日的前一交易日日K ER20>0.2 才允許買入（前一根收盤 < MIN 且當根收盤 > MIN 買入）；進場後照原規則出場（收盤向下穿越 MAX 平倉），ER跌回≤0.2不強制平倉，也不放空。"
                  : `一般模式分K為收盤模擬：站上／跌破只看K棒收盤價，盤中 TICK 站上不算，逐 TICK 判定請用日K或回測模式。ER遮罩：只做多，進場日的前一交易日日K ER20>0.2 才允許買入（收盤價 > MAX 買入）；${stopActive ? "停損300（收盤模擬）：收盤價≤進場價−300 即停損出場、與收盤價 < MIN 先到先出，出場後收盤價>MAX 且 ER 成立可再進場；" : "進場後照原規則出場（收盤價 < MIN 平倉）；"}ER跌回≤0.2不強制平倉，也不放空。`
                : `回測模式逐 TICK 判定：站上／跌破以每一筆 TICK 為準，不是收盤價；MAX/MIN門檻用進場日之前已完成日K收盤（收盤=當日近月最後一筆TICK價）前4/9/19日均值的最大/最小，開盤前固定，穿越判定前一TICK與當TICK跟同一門檻比。ER遮罩：只做多，進場日的前一交易日日K ER20>0.2 才允許進場（ER只用已確認日K收盤，不偷看當日）；${stopActive ? "停損300：持倉 TICK≤進場價−300 即停損出場、與 TICK < MIN 先到先出，出場後 TICK>MAX 且 ER 成立可再進場；" : "進場後照原規則出場；"}ER跌回≤0.2不強制平倉，也不放空。不顯示未來交易。`
            : liveDailyTick
              ? "一般模式日K為逐 TICK 判定（伺服器預算交易清單）：站上／跌破以每一筆 TICK 為準，不是收盤價；MAX/MIN門檻用進場日之前已完成日K收盤（收盤=當日近月最後一筆TICK價）前4/9/19日均值的最大/最小，開盤前固定，穿越判定前一TICK與當TICK跟同一門檻比。"
              : mode === "live"
                ? "一般模式分K為收盤模擬：站上／跌破只看K棒收盤價，盤中 TICK 站上不算，逐 TICK 判定請用日K或回測模式。"
                : "回測模式逐 TICK 判定：站上／跌破以每一筆 TICK 為準，不是收盤價；交易即時出現，不顯示未來交易。"
        }
        emptyText={
          liveDailyTick
            ? tickProgress && !tickProgress.done
              ? `${comboActive ? "組合遮罩" : stopActive ? "停損300" : ""}逐tick預算中（已算至 ${
                  tickProgress.computedThroughDay
                    ? fmtDay(tickProgress.computedThroughDay)
                    : "—"
                }），此日期範圍尚無已算出的交易。`
              : "此日期範圍尚無交易。"
            : maskFilterOn && dailyMaskBars.length === 0
              ? dailyMaskLoading
                ? "遮罩日K資料載入中…"
                : "尚無交易：遮罩日K資料尚未載入。"
              : mode === "backtest"
              ? comboActive
                ? "尚無交易：等待前一交易日 ER20>0.2、CHOP14<50、重疊率<0.6 三者成立的日子 TICK 向上穿越固定MIN門檻（任一門檻不成立不進場，MA 暖身不足時不交易）。"
                : maskFilterOn
                  ? strategyVariant === 2
                  ? "尚無交易：等待前一交易日日K ER20>0.2 的日子 TICK 向上穿越固定MIN門檻（ER≤0.2 不進場，MA 暖身不足時不交易）。"
                  : "尚無交易：等待前一交易日日K ER20>0.2 的日子 TICK 突破固定MAX門檻（ER≤0.2 不進場，MA 暖身不足時不交易）。"
                : strategyVariant === 2
                  ? "尚無交易：等待 TICK 向上穿越固定MIN門檻（MA 暖身不足時不交易）。"
                  : "尚無交易：等待 TICK 突破固定MAX門檻（MA 暖身不足時不交易）。"
              : "尚無交易（收盤模擬：等待收盤價觸發；TICK 觸發請用日K或回測模式）。"
        }
        computing={
          (mode === "backtest" && strategyComputing) ||
          (liveDailyTick && tickTradesQuery.isLoading)
        }
        progress={
          mode === "backtest"
            ? strategyProgress
            : liveDailyTick && tickProgress && !tickProgress.done
              ? `${comboActive ? "組合遮罩" : stopActive ? "停損300" : ""}逐tick預算中（伺服器端執行，不需開著頁面）… ${tickProgress.computedDays.toLocaleString()}/${tickProgress.totalDays.toLocaleString()} 個交易日（已算至 ${
                  tickProgress.computedThroughDay
                    ? fmtDay(tickProgress.computedThroughDay)
                    : "—"
                }），交易清單隨預算推進補齊，未平倉以已算至日期收盤計`
              : null
        }
        error={
          mode === "backtest"
            ? strategyError
            : liveDailyTick && tickTradesQuery.isError
              ? "逐tick預算進度載入失敗，可按「重新計算策略」重新讀取（預算由伺服器排程推進）。"
              : null
        }
        onRetry={retryStrategy}
        retryLabel={strategyVariant === 2 ? "重新計算策略二" : "重新計算策略一"}
        entryThresholdLabel={strategyVariant === 2 ? "MIN門檻" : "MAX門檻"}
        exitThresholdLabel={strategyVariant === 2 ? "MAX門檻" : "MIN門檻"}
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
              onClick={() => void runImportLoop(true, true)}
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
