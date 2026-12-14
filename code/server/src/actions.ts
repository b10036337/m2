// 台指期 (TX) near-month continuous bars imported from the public TaifexRPT
// Google Drive folder the user supplied: one Daily_YYYY_MM_DD.zip per trading
// day containing a Big5 .rpt tick file for all TAIFEX products. We download,
// unzip and aggregate TX near-month ticks server-side into 1m/5m/60m/daily
// OHLCV tables; the client only ever queries bar ranges.
//
// Full history is ~4,800 files / ~2.5GB at Drive's ~2.2MB/s aggregate rate,
// so import is resumable and chunked: importData processes pending catalog
// dates newest-first within a time budget and records per-date status. The
// post-submit action starts it, the client continues it while open, and a
// daily cron refresh picks up new trading days and any remaining backfill.
//
// Backtest replay is tick-by-tick: ticks are NOT stored for all of history.
// getDayTicks re-downloads and re-parses one trading day's .rpt on demand
// (same TX near-month filter / night-session attribution as bar import) and
// returns compact column arrays; a small in-memory cache keeps recent days.
//
// Live daily mode strategy trades are also tick-judged （站上/跌破以 TICK
// 判定，not bar closes): precomputeStrategyTicks walks every imported
// trading day's ticks in order, running all six strategy combinations
// (variant 1/2 x ER mask off/on, 策略二 with the ER+CHOP+overlap
// combo mask, and 策略一+ER+停損300 — holding tick <= entry - 300
// exits, whichever of the stop and tick < MIN comes first, then the
// state trigger may re-enter; fixed daily thresholds MAX/MIN = max/min of the means
// of the last 4/9/19 completed daily closes — a completed close is
// that day's last near-month tick price — known before the trading
// day starts, so a crossing compares the previous tick and this tick
// against the same fixed threshold; both masks are long-only with
// entries gated on the previous trading day's confirmed daily
// indicators) with the exact simulator
// the client uses for backtest replay, and stores the trades plus a
// resumable checkpoint. It is chunked like the import (time budget per
// call, parallel download prefetch, sequential simulation) and driven
// entirely server-side: a post-submit call starts it and an interval
// schedule keeps calling it until it reaches the latest trading day
// (then each new trading day appends from the checkpoint) — opening
// the page never drives it; the client only polls progress. Live
// intraday timeframes keep the bar-close simulation and are labeled
// 收盤模擬 in the UI.
//
// The same tick pass also feeds the 全期回測對照 panel's 16
// rows （日K 策略一/二 × 無遮罩/ER/ER+CHOP/組合 plus 策略一+ER+停損300
// read from that live combination's trades, 60K/5K
// 策略一/二 × 無遮罩/ER) through the identical simulator in original
// file row order — intraday buckets use that timeframe's previous
// completed bars' closes for the fixed MAX/MIN thresholds, and every
// mask gate reads the previous trading day's daily indicators —
// accumulating closed-trade statistics (net of 2 pts/side) in the
// checkpoint JSON, so the panel never shows offline-sorted numbers
// and new trading days append to all 16 rows alike.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, count, desc, eq, gt, gte, inArray, lte, max, min, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import type { Bar } from "./indicators";
import {
  applyErMaskedStrategyTick,
  applyStrategyTick,
  createErMaskedStrategyState,
  createStrategyState,
  makePrevDayGateLookup,
  STOP_LOSS_POINTS,
  type ErMaskedStrategyState,
  type GateValues,
  type MaskMode,
  type StrategyState,
  type StrategyVariant,
  type Trade,
} from "./strategy";

const ROOT_FOLDER_ID = "1mLvxQdqEQUty9EOeUQ33BoQcqxToM-SE";
const UA = "Mozilla/5.0 (compatible; TXChart/1.0)";
const SESSION_MINUTES = 1140; // night 840 + day 300

type Db = ReturnType<Ctx["db"]>;
type BarRow = typeof schema.bars1m.$inferSelect;

const tfSchema = z.enum(["1d", "60m", "5m", "1m"]);
type Tf = z.infer<typeof tfSchema>;

const barSchema = z.object({
  s: z.number(),
  day: z.string(),
  ts: z.number(),
  contract: z.string(),
  o: z.number(),
  h: z.number(),
  l: z.number(),
  c: z.number(),
  v: z.number(),
});

function tableFor(tf: Tf) {
  switch (tf) {
    case "1m":
      return schema.bars1m;
    case "5m":
      return schema.bars5m;
    case "60m":
      return schema.bars60m;
    case "1d":
      return schema.bars1d;
  }
}

function toBar(row: BarRow): z.infer<typeof barSchema> {
  return {
    s: row.s,
    day: row.tradingDay,
    ts: row.ts,
    contract: row.contract,
    o: row.o,
    h: row.h,
    l: row.l,
    c: row.c,
    v: row.v,
  };
}

const statusSchema = z.object({
  coverage: z.object({
    minDay: z.string().nullable(),
    maxDay: z.string().nullable(),
    tradingDays: z.number(),
    bars1m: z.number(),
    bars5m: z.number(),
    bars60m: z.number(),
    bars1d: z.number(),
  }),
  catalog: z.object({
    total: z.number(),
    pending: z.number(),
    imported: z.number(),
    fake: z.number(),
    failed: z.number(),
    earliest: z.string().nullable(),
    latest: z.string().nullable(),
  }),
  latest: z
    .object({
      day: z.string(),
      contract: z.string(),
      close: z.number(),
      prevClose: z.number().nullable(),
      volume: z.number(),
    })
    .nullable(),
});

type Status = z.infer<typeof statusSchema>;

async function readStatus(db: Db): Promise<Status> {
  const [cov] = await db
    .select({
      minDay: min(schema.catalog.date),
      maxDay: max(schema.catalog.date),
      tradingDays: count(),
    })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"));
  const [catAgg] = await db
    .select({
      total: count(),
      earliest: min(schema.catalog.date),
      latest: max(schema.catalog.date),
    })
    .from(schema.catalog);
  const byStatus = await db
    .select({ status: schema.catalog.status, n: count() })
    .from(schema.catalog)
    .groupBy(schema.catalog.status);
  const statusCount = (s: string) => byStatus.find((r) => r.status === s)?.n ?? 0;
  const countBars = async (tf: Tf) => {
    const [row] = await db.select({ n: count() }).from(tableFor(tf));
    return row?.n ?? 0;
  };
  const lastDays = await db
    .select()
    .from(schema.bars1d)
    .orderBy(desc(schema.bars1d.s))
    .limit(2);
  const last = lastDays[0];
  const prev = lastDays[1];
  return {
    coverage: {
      minDay: cov?.minDay ?? null,
      maxDay: cov?.maxDay ?? null,
      tradingDays: cov?.tradingDays ?? 0,
      bars1m: await countBars("1m"),
      bars5m: await countBars("5m"),
      bars60m: await countBars("60m"),
      bars1d: await countBars("1d"),
    },
    catalog: {
      total: catAgg?.total ?? 0,
      pending: statusCount("pending"),
      imported: statusCount("imported"),
      fake: statusCount("fake"),
      failed: statusCount("failed"),
      earliest: catAgg?.earliest ?? null,
      latest: catAgg?.latest ?? null,
    },
    latest: last
      ? {
          day: last.tradingDay,
          contract: last.contract,
          close: last.c,
          prevClose: prev ? prev.c : null,
          volume: last.v,
        }
      : null,
  };
}

// Compact tick payload: t0 = epoch ms of first tick, dt = ms deltas between
// consecutive ticks (centisecond precision in early years, seconds later),
// p = trade price (points), q = quantity ((B+S)/2, same as bar volume, so
// summing q over the day equals the daily bar volume).
const dayTicksSchema = z.object({
  date: z.string(),
  contract: z.string().nullable(),
  fake: z.boolean(),
  count: z.number(),
  volume: z.number(),
  t0: z.number(),
  dt: z.array(z.number()),
  p: z.array(z.number()),
  q: z.array(z.number()),
});
type DayTicks = z.infer<typeof dayTicksSchema>;

// Recent trading days' ticks, kept server-side so replay/seek/TF switches
// don't re-download the same day. Bounded to a few days (~112k ticks/day max).
const dayTicksCache = new Map<string, DayTicks>();

// Drive's aggregate download rate is limited (~2.2MB/s), so a tick-replay
// day fetch must not queue behind the background history import's 24
// concurrent downloads: starting a tick fetch aborts in-flight import
// downloads (those dates stay pending and are retried later), and import
// workers yield before starting a new file while a tick fetch is active.
let tickFetchesActive = 0;
const importAbortControllers = new Set<AbortController>();

// Precomputed tick strategy trade, shaped exactly like the client's
// Trade (strategy.ts) so live daily mode renders it through the same
// markers/list/summary code as backtest replay.
const strategyTradeSchema = z.object({
  id: z.number(),
  entryTs: z.number(),
  entryDay: z.string(),
  entryPrice: z.number(),
  entryBucketS: z.number(),
  entryThreshold: z.number(),
  side: z.enum(["long", "short"]),
  entryEr: z.number().nullable(),
  entryChop: z.number().nullable(),
  entryOverlap: z.number().nullable(),
  exitTs: z.number().nullable(),
  exitDay: z.string().nullable(),
  exitPrice: z.number().nullable(),
  exitBucketS: z.number().nullable(),
  exitThreshold: z.number().nullable(),
  exitReason: z.enum(["signal", "stopLoss"]).nullable(),
});

const strategyProgressSchema = z.object({
  /** Last trading day fully simulated, null before the first chunk. */
  computedThroughDay: z.string().nullable(),
  /** Daily close on computedThroughDay (partial-result mark price). */
  computedThroughClose: z.number().nullable(),
  /** Bar key (s) of computedThroughDay's daily bar. */
  computedThroughBucketS: z.number().nullable(),
  computedDays: z.number(),
  totalDays: z.number(),
  firstDay: z.string().nullable(),
  lastDay: z.string().nullable(),
  done: z.boolean(),
});
type StrategyProgress = z.infer<typeof strategyProgressSchema>;

function toStrategyTrade(
  row: typeof schema.strategyTickTrades.$inferSelect,
): Trade {
  return {
    id: row.tradeNo,
    entryTs: row.entryTs,
    entryDay: row.entryDay,
    entryPrice: row.entryPrice,
    entryBucketS: row.entryBucketS,
    entryThreshold: row.entryThreshold,
    side: row.side,
    entryEr: row.entryEr,
    entryChop: row.entryChop,
    entryOverlap: row.entryOverlap,
    exitTs: row.exitTs,
    exitDay: row.exitDay,
    exitPrice: row.exitPrice,
    exitBucketS: row.exitBucketS,
    exitThreshold: row.exitThreshold,
    exitReason: row.exitReason,
  };
}

/**
 * Mask selection for getStrategyTickTrades; stored as masked
 * 0/1/2/3. "er-stop300" is 策略一+ER with the 停損300 exit (holding
 * tick <= entry - 300, whichever of the stop and tick < MIN first).
 */
type MaskSelection = "none" | "er" | "combo" | "er-stop300";

function maskCode(mask: MaskSelection): number {
  return mask === "combo" ? 2 : mask === "er" ? 1 : mask === "er-stop300" ? 3 : 0;
}

/**
 * Precompute progress for one mask selection. The four original
 * combinations (none/er) share the checkpoint's lastDay; the combo
 * and 停損300 combinations catch up over history on their own
 * lastDay (inside the checkpoint JSON) until they reach the same
 * day, so their progress is reported separately while behind.
 */
async function readStrategyProgress(
  db: Db,
  mask: MaskSelection = "er",
): Promise<StrategyProgress> {
  const days = await db
    .select({ date: schema.catalog.date })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"))
    .orderBy(asc(schema.catalog.date));
  const [checkpoint] = await db
    .select({
      lastDay: schema.strategyTickCheckpoint.lastDay,
      stateJson: schema.strategyTickCheckpoint.stateJson,
    })
    .from(schema.strategyTickCheckpoint)
    .where(eq(schema.strategyTickCheckpoint.id, 1))
    .limit(1);
  const lastDay = days[days.length - 1]?.date ?? null;
  // A checkpoint from an older strategy definition (version < 5,
  // before the fixed-threshold tick caliber) is stale: its trades
  // must never be served, and the precompute restarts all six
  // combinations from scratch on its next run. Report zero progress
  // until then.
  let computedThroughDay: string | null = null;
  if (checkpoint !== undefined) {
    const version = checkpointVersion(checkpoint.stateJson);
    if (version >= 5) {
      computedThroughDay =
        mask === "combo"
          ? checkpointComboLastDay(checkpoint.stateJson)
          : mask === "er-stop300"
            ? checkpointStopLastDay(checkpoint.stateJson)
            : checkpoint.lastDay;
    }
  }
  const computedDays =
    computedThroughDay === null
      ? 0
      : days.findIndex((d) => d.date === computedThroughDay) + 1;
  let computedThroughClose: number | null = null;
  let computedThroughBucketS: number | null = null;
  if (computedThroughDay !== null) {
    const [bar] = await db
      .select({ s: schema.bars1d.s, c: schema.bars1d.c })
      .from(schema.bars1d)
      .where(eq(schema.bars1d.tradingDay, computedThroughDay))
      .limit(1);
    computedThroughClose = bar?.c ?? null;
    computedThroughBucketS = bar?.s ?? null;
  }
  return {
    computedThroughDay,
    computedThroughClose,
    computedThroughBucketS,
    computedDays,
    totalDays: days.length,
    firstDay: days[0]?.date ?? null,
    lastDay,
    done: lastDay !== null && computedThroughDay === lastDay,
  };
}

// ---------------------------------------------------------------------------
// 全期回測對照 panel combinations: all 16 rows run through the same
// tick simulator / original file row order / smallest-expiry near
// month as the live daily precompute. Daily rows cover 策略一/二 x
// 無遮罩/ER/ER+CHOP/ER+CHOP+重疊（組合）; 60K/5K rows cover 策略一/二
// x 無遮罩/ER with fixed thresholds from that timeframe's previous
// completed bars (mean of last 4/9/19 closes, close = bucket's last
// tick price) and the ER gate still reading the previous trading
// day's daily ER20. Statistics are closed trades only, realized P&L
// net of 2 pts/side costs, realized max drawdown of the net curve;
// an open trade at the end is reported separately, never counted.
// ---------------------------------------------------------------------------

type PanelTf = "1d" | "60m" | "5m";
/** "er-stop300" = 策略一+ER+停損300 (stats read from its live trades). */
type PanelMask = "none" | MaskMode | "er-stop300";

interface PanelComboDef {
  key: string;
  tf: PanelTf;
  variant: StrategyVariant;
  mask: PanelMask;
}

function panelCombo(tf: PanelTf, variant: StrategyVariant, mask: PanelMask): PanelComboDef {
  return { key: `${tf}-${variant}-${mask}`, tf, variant, mask };
}

const PANEL_COMBOS: PanelComboDef[] = [
  panelCombo("1d", 1, "none"),
  panelCombo("1d", 1, "er"),
  panelCombo("1d", 1, "er-stop300"),
  panelCombo("1d", 1, "er-chop"),
  panelCombo("1d", 1, "combo"),
  panelCombo("1d", 2, "none"),
  panelCombo("1d", 2, "er"),
  panelCombo("1d", 2, "combo"),
  panelCombo("60m", 1, "none"),
  panelCombo("60m", 1, "er"),
  panelCombo("60m", 2, "none"),
  panelCombo("60m", 2, "er"),
  panelCombo("5m", 1, "none"),
  panelCombo("5m", 1, "er"),
  panelCombo("5m", 2, "none"),
  panelCombo("5m", 2, "er"),
];

interface PanelComboStats {
  closed: number;
  wins: number;
  grossPnl: number;
  /** Cumulative realized P&L net of 2 pts/side (4 pts per closed trade). */
  cumNet: number;
  peakNet: number;
  /** Max peak-to-trough drawdown of the net realized curve. */
  maxDrawdown: number;
}

function emptyPanelStats(): PanelComboStats {
  return { closed: 0, wins: 0, grossPnl: 0, cumNet: 0, peakNet: 0, maxDrawdown: 0 };
}

const panelRowSchema = z.object({
  key: z.string(),
  tf: z.enum(["1d", "60m", "5m"]),
  variant: z.union([z.literal(1), z.literal(2)]),
  mask: z.enum(["none", "er", "er-chop", "combo", "er-stop300"]),
  closed: z.number(),
  wins: z.number(),
  winRate: z.number().nullable(),
  grossPnl: z.number(),
  netPnl: z.number(),
  maxDrawdown: z.number(),
  openEntryPrice: z.number().nullable(),
  openEntryDay: z.string().nullable(),
});

const panelProgressSchema = z.object({
  computedThroughDay: z.string().nullable(),
  computedDays: z.number(),
  totalDays: z.number(),
  firstDay: z.string().nullable(),
  lastDay: z.string().nullable(),
  done: z.boolean(),
});
type PanelProgress = z.infer<typeof panelProgressSchema>;

const panelStatsSchema = z.object({
  rows: z.array(panelRowSchema),
  progress: panelProgressSchema,
});
type PanelStats = z.infer<typeof panelStatsSchema>;

/**
 * Panel statistics + progress from the precompute checkpoint JSON.
 * Rows are empty until the panel pass has written its first day; a
 * stale (pre-v5) checkpoint never serves panel rows either. The
 * 策略一+ER+停損300 row is not a separate panel simulator: its
 * statistics are computed from the live combination's stored trades
 * (masked=3, the exact trades the marker/list/equity views show),
 * and panel progress is the earlier of the panel pass and the
 * 停損300 catch-up, so the row is never presented as full-history
 * while it is still catching up.
 */
async function readPanelStats(db: Db): Promise<PanelStats> {
  const days = await db
    .select({ date: schema.catalog.date })
    .from(schema.catalog)
    .where(eq(schema.catalog.status, "imported"))
    .orderBy(asc(schema.catalog.date));
  const [checkpoint] = await db
    .select({ stateJson: schema.strategyTickCheckpoint.stateJson })
    .from(schema.strategyTickCheckpoint)
    .where(eq(schema.strategyTickCheckpoint.id, 1))
    .limit(1);
  const lastDay = days[days.length - 1]?.date ?? null;
  let panel: SerializedPanel | null = null;
  let stopLastDay: string | null = null;
  if (checkpoint !== undefined && checkpointVersion(checkpoint.stateJson) >= 5) {
    try {
      const parsed = JSON.parse(checkpoint.stateJson) as SerializedCheckpoint;
      panel = parsed.panel ?? null;
      stopLastDay = parsed.stopLastDay ?? null;
    } catch {
      panel = null;
      stopLastDay = null;
    }
  }
  const panelLastDay = panel?.lastDay ?? null;
  const computedThroughDay =
    panelLastDay === null || stopLastDay === null
      ? null
      : panelLastDay < stopLastDay
        ? panelLastDay
        : stopLastDay;
  const progress: PanelProgress = {
    computedThroughDay,
    computedDays:
      computedThroughDay === null
        ? 0
        : days.findIndex((d) => d.date === computedThroughDay) + 1,
    totalDays: days.length,
    firstDay: days[0]?.date ?? null,
    lastDay,
    done: lastDay !== null && computedThroughDay === lastDay,
  };
  if (panel === null) return { rows: [], progress };
  // 停損300 row statistics from the live combination's stored trades
  // (closed only, net of 2 pts/side, realized drawdown of the net
  // curve — the same caliber as every other panel row).
  const stopStats = emptyPanelStats();
  let stopOpen: { entryPrice: number; entryDay: string } | null = null;
  if (stopLastDay !== null) {
    const stopTrades = await db
      .select()
      .from(schema.strategyTickTrades)
      .where(
        and(
          eq(schema.strategyTickTrades.variant, 1),
          eq(schema.strategyTickTrades.masked, 3),
        ),
      )
      .orderBy(asc(schema.strategyTickTrades.tradeNo));
    for (const t of stopTrades) {
      if (t.exitPrice === null) {
        stopOpen = { entryPrice: t.entryPrice, entryDay: t.entryDay };
        continue;
      }
      const gross = t.exitPrice - t.entryPrice; // long only
      stopStats.closed++;
      if (gross > 0) stopStats.wins++;
      stopStats.grossPnl += gross;
      stopStats.cumNet += gross - 4; // 2 pts/side round-trip cost
      if (stopStats.cumNet > stopStats.peakNet) stopStats.peakNet = stopStats.cumNet;
      if (stopStats.peakNet - stopStats.cumNet > stopStats.maxDrawdown) {
        stopStats.maxDrawdown = stopStats.peakNet - stopStats.cumNet;
      }
    }
  }
  const rows = PANEL_COMBOS.map((def) => {
    if (def.mask === "er-stop300") {
      return {
        key: def.key,
        tf: def.tf,
        variant: def.variant,
        mask: def.mask,
        closed: stopStats.closed,
        wins: stopStats.wins,
        winRate:
          stopStats.closed > 0 ? (stopStats.wins / stopStats.closed) * 100 : null,
        grossPnl: stopStats.grossPnl,
        netPnl: stopStats.cumNet,
        maxDrawdown: stopStats.maxDrawdown,
        openEntryPrice: stopOpen?.entryPrice ?? null,
        openEntryDay: stopOpen?.entryDay ?? null,
      };
    }
    const stats = panel.stats[def.key] ?? emptyPanelStats();
    const sim = panel.sims[def.key];
    const open =
      sim === undefined
        ? null
        : "base" in sim
          ? sim.base.open
          : sim.open;
    return {
      key: def.key,
      tf: def.tf,
      variant: def.variant,
      mask: def.mask,
      closed: stats.closed,
      wins: stats.wins,
      winRate: stats.closed > 0 ? (stats.wins / stats.closed) * 100 : null,
      grossPnl: stats.grossPnl,
      netPnl: stats.cumNet,
      maxDrawdown: stats.maxDrawdown,
      openEntryPrice: open?.entryPrice ?? null,
      openEntryDay: open?.entryDay ?? null,
    };
  });
  return { rows, progress };
}

export const Actions = {
  getStatus: defineAction({
    description:
      "回傳台指期資料覆蓋範圍（最早/最新交易日、交易日數、各週期K棒數）、匯入進度與最新收盤資訊。",
    request: z.object({}),
    response: statusSchema,
    async handler(ctx): Promise<Status> {
      return readStatus(ctx.db<typeof schema>());
    },
  }),

  importData: defineAction({
    description:
      "從使用者提供的公開 Drive 資料夾（TaifexRPT）下載每日逐筆資料，彙整台指期近月1分/5分/60分/日K存入資料庫；可分批續跑（budgetMs/maxFiles），refreshCatalog 會重新掃描資料夾找新交易日，dates 可指定重匯特定日期。",
    request: z.object({
      budgetMs: z.number().int().min(1000).max(540000).default(45000),
      maxFiles: z.number().int().min(1).max(5000).default(400),
      refreshCatalog: z.boolean().default(false),
      dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(60).optional(),
    }),
    response: z.object({
      processed: z.number(),
      imported: z.number(),
      fake: z.number(),
      failed: z.number(),
      // Dates that failed this run, so the client can tell a new
      // trading day's failure from a known permanently-damaged old
      // file (e.g. 2026-11-23) being retried again.
      failedDates: z.array(z.string()),
      status: statusSchema,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const result = await runImport(db, args);
      ctx.invalidateQueries();
      return { ...result, status: await readStatus(db) };
    },
  }),

  getBars: defineAction({
    description:
      "查詢指定週期（日K/60分/5分/1分）在 endS（含）之前的最後 limit 根K棒（由舊到新），供看盤與指標暖身使用。",
    request: z.object({
      tf: tfSchema,
      endS: z.number().int().nullable().default(null),
      limit: z.number().int().min(1).max(3000).default(1800),
    }),
    response: z.object({
      bars: z.array(barSchema),
      hasMoreBefore: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const table = tableFor(args.tf);
      const rows = await db
        .select()
        .from(table)
        .where(args.endS === null ? undefined : lte(table.s, args.endS))
        .orderBy(desc(table.s))
        .limit(args.limit + 1);
      const hasMoreBefore = rows.length > args.limit;
      const bars = rows.slice(0, args.limit).reverse().map(toBar);
      return { bars, hasMoreBefore };
    },
  }),

  getBarsAfter: defineAction({
    description:
      "查詢指定週期在 afterS 之後（且不超過 upToS）的K棒（由舊到新），供回測播放與向右平移載入。",
    request: z.object({
      tf: tfSchema,
      afterS: z.number().int(),
      upToS: z.number().int().nullable().default(null),
      limit: z.number().int().min(1).max(3000).default(500),
    }),
    response: z.object({
      bars: z.array(barSchema),
      hasMoreAfter: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const table = tableFor(args.tf);
      const rows = await db
        .select()
        .from(table)
        .where(
          args.upToS === null
            ? gt(table.s, args.afterS)
            : and(gt(table.s, args.afterS), lte(table.s, args.upToS)),
        )
        .orderBy(asc(table.s))
        .limit(args.limit + 1);
      const hasMoreAfter = rows.length > args.limit;
      return { bars: rows.slice(0, args.limit).map(toBar), hasMoreAfter };
    },
  }),

  getRangeInfo: defineAction({
    description:
      "回傳指定週期在交易日範圍內的首根/末根K棒位置與總根數（upToS 可算已揭示根數），供回測範圍與進度使用。",
    request: z.object({
      tf: tfSchema,
      fromDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      toDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      upToS: z.number().int().nullable().default(null),
    }),
    response: z.object({
      firstS: z.number().nullable(),
      lastS: z.number().nullable(),
      count: z.number(),
      countUpTo: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const table = tableFor(args.tf);
      const inRange = and(
        gte(table.tradingDay, args.fromDay),
        lte(table.tradingDay, args.toDay),
      );
      const [agg] = await db
        .select({ firstS: min(table.s), lastS: max(table.s), n: count() })
        .from(table)
        .where(inRange);
      let countUpTo = 0;
      if (args.upToS !== null) {
        const [row] = await db
          .select({ n: count() })
          .from(table)
          .where(and(inRange, lte(table.s, args.upToS)));
        countUpTo = row?.n ?? 0;
      }
      return {
        firstS: agg?.firstS ?? null,
        lastS: agg?.lastS ?? null,
        count: agg?.n ?? 0,
        countUpTo,
      };
    },
  }),

  getBacktestInfo: defineAction({
    description:
      "回傳回測日期範圍內已匯入的交易日清單與各日 tick 總數（供逐筆回測進度與跳轉定位），tick 數來自匯入時同一套解析的計數。",
    request: z.object({
      fromDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      toDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    response: z.object({
      days: z.array(z.string()),
      tickCounts: z.array(z.number()),
      totalTicks: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const dayRows = await db
        .select({ day: schema.bars1d.tradingDay })
        .from(schema.bars1d)
        .where(
          and(
            gte(schema.bars1d.tradingDay, args.fromDay),
            lte(schema.bars1d.tradingDay, args.toDay),
          ),
        )
        .orderBy(asc(schema.bars1d.s));
      const catRows = await db
        .select({ date: schema.catalog.date, ticks: schema.catalog.ticks })
        .from(schema.catalog)
        .where(
          and(
            gte(schema.catalog.date, args.fromDay),
            lte(schema.catalog.date, args.toDay),
            eq(schema.catalog.status, "imported"),
          ),
        );
      const ticksByDate = new Map(catRows.map((r) => [r.date, r.ticks]));
      const days = dayRows.map((r) => r.day);
      const tickCounts = days.map((d) => ticksByDate.get(d) ?? 0);
      return {
        days,
        tickCounts,
        totalTicks: tickCounts.reduce((a, b) => a + b, 0),
      };
    },
  }),

  getDayTicks: defineAction({
    description:
      "即時下載並解析單一交易日的台指期近月逐筆 tick（與K棒匯入同一套過濾：夜盤歸屬次一交易日、略過價差列），以緊湊欄位陣列回傳供逐筆回測播放；fake=true 表示該日為非交易日假檔案。",
    request: z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    response: dayTicksSchema,
    async handler(ctx, args): Promise<DayTicks> {
      const cached = dayTicksCache.get(args.date);
      if (cached) {
        // Refresh LRU position.
        dayTicksCache.delete(args.date);
        dayTicksCache.set(args.date, cached);
        return cached;
      }
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select({ fileId: schema.catalog.fileId, status: schema.catalog.status })
        .from(schema.catalog)
        .where(eq(schema.catalog.date, args.date))
        .limit(1);
      if (!row) throw new Error(`資料目錄中沒有 ${args.date} 的檔案`);
      if (row.status === "fake") {
        return {
          date: args.date,
          contract: null,
          fake: true,
          count: 0,
          volume: 0,
          t0: 0,
          dt: [],
          p: [],
          q: [],
        };
      }
      tickFetchesActive++;
      for (const controller of importAbortControllers) controller.abort();
      let outcome: Awaited<ReturnType<typeof downloadAndParseDay>>;
      try {
        outcome = await downloadAndParseDay(args.date, row.fileId, true);
      } finally {
        tickFetchesActive--;
      }
      if (outcome.kind === "fake") {
        return {
          date: args.date,
          contract: null,
          fake: true,
          count: 0,
          volume: 0,
          t0: 0,
          dt: [],
          p: [],
          q: [],
        };
      }
      const t0 = outcome.tickTs[0] ?? 0;
      const dt = outcome.tickTs.map((t, i) =>
        i === 0 ? 0 : t - (outcome.tickTs[i - 1] ?? t),
      );
      const result: DayTicks = {
        date: args.date,
        contract: outcome.contract,
        fake: false,
        count: outcome.ticks,
        volume: outcome.volume,
        t0,
        dt,
        p: outcome.tickP,
        q: outcome.tickQ,
      };
      dayTicksCache.set(args.date, result);
      while (dayTicksCache.size > 4) {
        const oldest = dayTicksCache.keys().next().value;
        if (oldest === undefined) break;
        dayTicksCache.delete(oldest);
      }
      return result;
    },
  }),

  getStrategyTickTrades: defineAction({
    description:
      "回傳一般模式日K用的逐tick預算策略交易（策略一/二 × mask=none 無遮罩 / er 單ER遮罩 / combo ER+CHOP+重疊組合遮罩（僅策略二）/ er-stop300 策略一＋ER＋停損300（僅策略一，預設出場模式）六種組合之一；遮罩只做多，進場需前一交易日日K ER20>0.2，組合遮罩另需 CHOP14<50 且重疊率<0.6（門檻皆用進場日之前已完成日K的離線定義：ER20=|close[-1]-close[-21]|/近20日|收盤差|和、CHOP14=100*log10(近14日TR和/(14日最高-最低))/log10(14)且TR用前收盤、重疊率=最近5根已完成日K各自與前一根重疊長度/自身高低幅的平均，與圖上指標顯示口徑不同），站上/跌破以每一筆TICK判定；MAX/MIN門檻為進場日之前已完成日K收盤（收盤=當日近月最後一筆tick價）前4/9/19日均值的最大/最小，開盤前即固定，策略一狀態觸發（tick>MAX買、tick<MIN賣；er-stop300 持倉 tick<=進場價-300 即停損出場、與 tick<MIN 先到先出，出場後 tick>MAX 且 ER 成立可再進場，exitReason=stopLoss 時 exitThreshold=進場價-300）、策略二穿越觸發（前一tick與當tick跟同一固定門檻比））與該組合的預算進度（已算至哪個交易日/共多少交易日）。",
    request: z.object({
      variant: z.union([z.literal(1), z.literal(2)]),
      mask: z.enum(["none", "er", "combo", "er-stop300"]),
    }),
    response: z.object({
      trades: z.array(strategyTradeSchema),
      progress: strategyProgressSchema,
    }),
    async handler(ctx, args) {
      if (args.mask === "combo" && args.variant !== 2) {
        throw new Error("組合遮罩（ER+CHOP+重疊）僅適用策略二");
      }
      if (args.mask === "er-stop300" && args.variant !== 1) {
        throw new Error("停損300僅適用策略一＋ER遮罩");
      }
      const db = ctx.db<typeof schema>();
      const progress = await readStrategyProgress(db, args.mask);
      if (progress.computedThroughDay === null) {
        // No current-version checkpoint yet (never run, or a stale
        // pre-fixed-threshold checkpoint awaiting its full rerun):
        // serve no trades rather than old-definition rows.
        return { trades: [], progress };
      }
      const rows = await db
        .select()
        .from(schema.strategyTickTrades)
        .where(
          and(
            eq(schema.strategyTickTrades.variant, args.variant),
            eq(schema.strategyTickTrades.masked, maskCode(args.mask)),
          ),
        )
        .orderBy(asc(schema.strategyTickTrades.tradeNo));
      return { trades: rows.map(toStrategyTrade), progress };
    },
  }),

  getStrategyPanelStats: defineAction({
    description:
      "回傳全期回測對照面板16列的真實逐tick統計（日K策略一/二×無遮罩/ER/ER+CHOP/ER+CHOP+重疊，另加日K策略一＋ER＋停損300列（持倉 tick<=進場價-300 停損、與 tick<MIN 先到先出，統計由該組合逐tick交易算出），60K/5K策略一/二×無遮罩/ER；全部用介面原始檔案列順序、近月最小到期、固定門檻（該週期前已完成K收盤前4/9/19均值的最大/最小，收盤=該K最後一筆tick價）、策略一狀態觸發、策略二穿越觸發、遮罩門檻用前一交易日日K ER20/CHOP14/重疊率逐tick判定；筆數/勝率/損益/回撤皆為已平倉已實現、損益扣成本每邊2點，未平倉另列進場價與進場日）與面板預算進度（已算至哪個交易日/共多少交易日，done=false 時數字為部分期間）。",
    request: z.object({}),
    response: panelStatsSchema,
    async handler(ctx): Promise<PanelStats> {
      return readPanelStats(ctx.db<typeof schema>());
    },
  }),

  precomputeStrategyTicks: defineAction({
    description:
      "分批預算一般模式日K的逐tick策略交易：依交易日順序下載tick，同時模擬六種組合（策略一/二×ER遮罩開/關、策略二 ER+CHOP+重疊組合遮罩，及策略一＋ER＋停損300（持倉 tick<=進場價-300 停損出場、與 tick<MIN 先到先出，出場後狀態觸發可再進場；舊 checkpoint 無此組合時只補算它、其餘組合不重跑）；MAX/MIN門檻用進場日之前已完成日K收盤（收盤=當日近月最後一筆tick價）前4/9/19日均值的最大/最小，開盤前固定，策略一狀態觸發、策略二穿越觸發且前一tick與當tick跟同一固定門檻比；遮罩只做多、進場需前一交易日日K ER20>0.2，組合另需CHOP14<50且重疊率<0.6（離線定義：重疊率為最近5根已完成日K各自與前一根重疊長度/自身高低幅平均）、出場照原規則）並存入資料庫；同一tick串流另跑全期回測對照面板16列（日K策略一/二×無遮罩/ER/ER+CHOP/組合＋策略一＋ER＋停損300，60K/5K策略一/二×無遮罩/ER，原始檔案列順序、近月最小到期、該週期固定門檻、ER前日）累積已平倉統計（扣成本每邊2點）。可中斷續跑（budgetMs/maxDays），新交易日自動接續；舊版預算（形成中MA門檻）會自動清除全重跑（重跑前先重試匯入失敗日期，救援CRC損壞但可解壓的交易日），reset=true 亦會清除重算。回傳進度含原組合與面板16列各自進度。",
    request: z.object({
      budgetMs: z.number().int().min(1000).max(540000).default(50000),
      maxDays: z.number().int().min(1).max(5000).default(400),
      reset: z.boolean().default(false),
    }),
    response: z.object({
      processedDays: z.number(),
      busy: z.boolean(),
      error: z.string().nullable(),
      progress: strategyProgressSchema,
      panelProgress: panelProgressSchema,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const result = await runStrategyPrecompute(db, args);
      ctx.invalidateQueries();
      return {
        ...result,
        progress: await readStrategyProgress(db),
        panelProgress: (await readPanelStats(db)).progress,
      };
    },
  }),
} satisfies ActionsModule;

// ---------------------------------------------------------------------------
// Tick strategy precompute (live daily mode)
// ---------------------------------------------------------------------------

interface SerializedBase {
  prevCloses: number[];
  sum4: number;
  sum9: number;
  sum19: number;
  bucketS: number | null;
  bucketDay: string;
  bucketClose: number;
  prevPrice: number | null;
  nextId: number;
  open: Trade | null;
}

// Checkpoint format version. Version 5 = real-tick fixed-threshold
// caliber: MAX/MIN thresholds are fixed before the trading day from
// the last 4/9/19 completed daily closes (close = that day's last
// near-month tick price), strategy 1 is state-triggered, strategy 2
// crossing-triggered with the previous tick and this tick compared
// against the same fixed threshold (including across the day
// boundary and through warm-up). Earlier versions judged ticks
// against the forming day's moving MA5/MA10/MA20 (v4 also aligned
// the combo-mask gate with the offline definitions; v3 added the
// combo simulator; v2 = ER mask; v1 = daily-fractal mask). A stale
// checkpoint makes the precompute clear all six combinations and
// rerun from the first trading day (after retrying failed catalog
// imports, so a rescued historical day is included), and
// getStrategyTickTrades serves nothing meanwhile.
const CHECKPOINT_VERSION = 5;

function checkpointVersion(stateJson: string): number {
  try {
    const parsed = JSON.parse(stateJson) as { version?: unknown };
    return typeof parsed.version === "number" ? parsed.version : 1;
  } catch {
    return 0;
  }
}

function checkpointComboLastDay(stateJson: string): string | null {
  try {
    const parsed = JSON.parse(stateJson) as { comboLastDay?: unknown };
    return typeof parsed.comboLastDay === "string" ? parsed.comboLastDay : null;
  } catch {
    return null;
  }
}

function checkpointStopLastDay(stateJson: string): string | null {
  try {
    const parsed = JSON.parse(stateJson) as { stopLastDay?: unknown };
    return typeof parsed.stopLastDay === "string" ? parsed.stopLastDay : null;
  } catch {
    return null;
  }
}

interface SerializedMasked {
  base: SerializedBase;
  gateDay: string | null;
  gate: GateValues | null;
}

interface SerializedPanel {
  /** Last trading day fully simulated for the panel combinations. */
  lastDay: string | null;
  sims: Record<string, SerializedBase | SerializedMasked>;
  stats: Record<string, PanelComboStats>;
}

interface SerializedCheckpoint {
  version: number;
  lastDay: string | null;
  plain1: SerializedBase;
  plain2: SerializedBase;
  masked1: SerializedMasked;
  masked2: SerializedMasked;
  combo2: SerializedMasked;
  comboLastDay: string | null;
  /**
   * 策略一+ER+停損300 simulator + its own lastDay. Absent in
   * checkpoints written before the stop existed; that combination
   * then catches up over full history on its own while the other
   * combinations keep their state and trades untouched.
   */
  masked1Stop300?: SerializedMasked;
  stopLastDay?: string | null;
  /**
   * 全期回測對照 panel pass. Absent in checkpoints
   * written before the panel rerun existed; the panel then starts
   * from the first trading day while the live combinations keep
   * their state and trades untouched.
   */
  panel?: SerializedPanel;
}

function serializeBase(s: StrategyState): SerializedBase {
  return {
    prevCloses: s.prevCloses,
    sum4: s.sum4,
    sum9: s.sum9,
    sum19: s.sum19,
    bucketS: s.bucketS,
    bucketDay: s.bucketDay,
    bucketClose: s.bucketClose,
    prevPrice: s.prevPrice,
    nextId: s.nextId,
    open: s.open,
  };
}

function reviveBase(ser: SerializedBase): StrategyState {
  const open = ser.open ? { ...ser.open } : null;
  // Open trades saved by older checkpoint versions lack the combo
  // gate fields.
  if (open) {
    open.entryChop ??= null;
    open.entryOverlap ??= null;
  }
  return {
    prevCloses: [...ser.prevCloses],
    sum4: ser.sum4,
    sum9: ser.sum9,
    sum19: ser.sum19,
    bucketS: ser.bucketS,
    bucketDay: ser.bucketDay,
    bucketClose: ser.bucketClose,
    prevPrice: ser.prevPrice,
    // Closed trades live in the DB; in memory only the open trade (the
    // one that can still change) is needed, as trades[0] so the
    // simulator's open/last-trade bookkeeping stays consistent.
    trades: open ? [open] : [],
    open,
    nextId: ser.nextId,
  };
}

function serializeMasked(s: ErMaskedStrategyState): SerializedMasked {
  return { base: serializeBase(s.base), gateDay: s.gateDay, gate: s.gate };
}

function reviveMasked(
  ser: SerializedMasked,
  gateForDay: (day: string) => GateValues | null,
  variant: StrategyVariant,
  mode: MaskMode,
  stopLossPoints: number | null = null,
): ErMaskedStrategyState {
  return {
    base: reviveBase(ser.base),
    gateForDay,
    variant,
    mode,
    stopLossPoints,
    gateDay: ser.gateDay,
    gate: ser.gate,
  };
}

interface PanelRuntime {
  def: PanelComboDef;
  plain: StrategyState | null;
  masked: ErMaskedStrategyState | null;
  stats: PanelComboStats;
}

function panelBase(rt: PanelRuntime): StrategyState {
  // Exactly one of plain/masked is set, by construction below.
  return rt.plain ?? (rt.masked as ErMaskedStrategyState).base;
}

/**
 * Build the panel simulators (every row except 策略一+ER+停損300,
 * whose statistics come from that live combination's trades),
 * reviving checkpoint state when it is complete (every simulator
 * present); an incomplete/absent panel checkpoint starts fresh
 * from the first trading day.
 */
function createPanelRuntimes(
  saved: SerializedPanel | null,
  gateForDay: (day: string) => GateValues | null,
): PanelRuntime[] {
  const simDefs = PANEL_COMBOS.filter((def) => def.mask !== "er-stop300");
  const complete =
    saved !== null &&
    simDefs.every(
      (def) => saved.sims[def.key] !== undefined && saved.stats[def.key] !== undefined,
    );
  return simDefs.map((def) => {
    const stats =
      complete && saved ? { ...(saved.stats[def.key] as PanelComboStats) } : emptyPanelStats();
    if (def.mask === "none") {
      const ser = complete && saved ? (saved.sims[def.key] as SerializedBase) : null;
      return {
        def,
        plain: ser ? reviveBase(ser) : createStrategyState(),
        masked: null,
        stats,
      };
    }
    const ser = complete && saved ? (saved.sims[def.key] as SerializedMasked) : null;
    return {
      def,
      plain: null,
      masked: ser
        ? reviveMasked(ser, gateForDay, def.variant, def.mask as MaskMode)
        : createErMaskedStrategyState([], gateForDay, def.variant, def.mask as MaskMode),
      stats,
    };
  });
}

function serializePanel(runtimes: PanelRuntime[], lastDay: string | null): SerializedPanel {
  const sims: Record<string, SerializedBase | SerializedMasked> = {};
  const stats: Record<string, PanelComboStats> = {};
  for (const rt of runtimes) {
    sims[rt.def.key] = rt.plain
      ? serializeBase(rt.plain)
      : serializeMasked(rt.masked as ErMaskedStrategyState);
    stats[rt.def.key] = rt.stats;
  }
  return { lastDay, sims, stats };
}

/**
 * Feed one tick to a panel combination and accumulate closed-trade
 * statistics (net of 2 pts/side). One tick cannot both enter and
 * exit, so a change with no open trade afterwards is a close.
 * Closed trades are dropped from the simulator's list once counted:
 * only the open trade can still change, keeping memory O(1) over
 * 80k-trade 5K combinations.
 */
function applyPanelTick(
  rt: PanelRuntime,
  tick: { ts: number; day: string; price: number; bucketS: number },
): void {
  const changed = rt.plain
    ? applyStrategyTick(rt.plain, tick, rt.def.variant)
    : applyErMaskedStrategyTick(rt.masked as ErMaskedStrategyState, tick);
  if (!changed) return;
  const base = panelBase(rt);
  if (base.open !== null) return; // entry
  const trade = base.trades[base.trades.length - 1];
  if (!trade || trade.exitPrice === null) return;
  const gross = trade.exitPrice - trade.entryPrice; // long only
  const s = rt.stats;
  s.closed++;
  if (gross > 0) s.wins++;
  s.grossPnl += gross;
  s.cumNet += gross - 4; // 2 pts/side round-trip cost
  if (s.cumNet > s.peakNet) s.peakNet = s.cumNet;
  if (s.peakNet - s.cumNet > s.maxDrawdown) s.maxDrawdown = s.peakNet - s.cumNet;
  base.trades.length = 0;
}

/**
 * Session minute offset of a tick (night 15:00-05:00 = 0-839, day
 * 08:45-13:45 = 840-1139; closing ticks at 05:00:00 / 13:45 fold
 * into the prior minute), matching the bar aggregation in parseRpt
 * and the client's bucketSOf. Parsed ticks are session-only, so the
 * -1 outside-session case never occurs here.
 */
function sessionOffsetFromTs(ts: number): number {
  const taipeiMs = ts + 8 * 3600_000;
  const mins = Math.floor(taipeiMs / 60000) % 1440;
  const secs = Math.floor(ts / 1000) % 60;
  if (mins >= 900) return mins - 900;
  if (mins < 300) return 540 + mins;
  if (mins === 300 && secs === 0) return 839;
  if (mins >= 525 && mins < 825) return 840 + mins - 525;
  if (mins === 825) return SESSION_MINUTES - 1;
  return -1;
}

// Entry gate for one trading day: the previous trading day's
// confirmed daily ER20 / CHOP14 / overlap (makePrevDayGateLookup over
// the full daily history — a day's values read only bars through the
// previous trading day, so no forming-bar or future data). Same
// lookup the client builds for backtest replay and live intraday
// simulation.

let strategyPrecomputeRunning = false;

async function runStrategyPrecompute(
  db: Db,
  args: { budgetMs: number; maxDays: number; reset: boolean },
): Promise<{ processedDays: number; busy: boolean; error: string | null }> {
  if (strategyPrecomputeRunning) {
    return { processedDays: 0, busy: true, error: null };
  }
  strategyPrecomputeRunning = true;
  try {
    const [checkpointRow] = await db
      .select()
      .from(schema.strategyTickCheckpoint)
      .where(eq(schema.strategyTickCheckpoint.id, 1))
      .limit(1);
    let saved = checkpointRow
      ? (JSON.parse(checkpointRow.stateJson) as SerializedCheckpoint)
      : null;
    if (args.reset || (saved && saved.version < CHECKPOINT_VERSION)) {
      // Full rerun (manual reset, or the strategy definition changed
      // — v5 fixed thresholds): first retry failed catalog imports so
      // a rescued historical trading day (e.g. 2016-01-28, CRC-damaged
      // but deflate-recoverable) is part of the rerun instead of being
      // inserted behind the checkpoint later. A still-unrecoverable
      // file (truncated before the TX rows) simply stays failed.
      const failed = await db
        .select({ date: schema.catalog.date })
        .from(schema.catalog)
        .where(eq(schema.catalog.status, "failed"))
        .orderBy(asc(schema.catalog.date))
        .limit(60);
      if (failed.length > 0) {
        await runImport(db, {
          budgetMs: 120000,
          maxFiles: failed.length,
          refreshCatalog: false,
          dates: failed.map((r) => r.date),
        }).catch(() => undefined);
      }
      await db.batch([
        db.delete(schema.strategyTickTrades),
        db.delete(schema.strategyTickCheckpoint),
      ]);
      saved = null;
    } else if (!saved) {
      // Trades without a checkpoint cannot be resumed or trusted
      // (checkpoint and trades are written in the same batch).
      await db.delete(schema.strategyTickTrades);
    }
    const catalogDays = await db
      .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
      .from(schema.catalog)
      .where(eq(schema.catalog.status, "imported"))
      .orderBy(asc(schema.catalog.date));
    // The original live combinations rerun together from version 5;
    // the combo and 策略一+ER+停損300 combinations track their own
    // lastDay so their progress can be reported separately (absent
    // in older checkpoints: that combination then catches up over
    // full history while the others stay untouched), and the panel
    // combinations track panel.lastDay likewise. The day loop covers
    // the union: each day runs whichever simulators still need it.
    const mainStartIdx = saved?.lastDay
      ? catalogDays.findIndex((d) => d.date === saved.lastDay) + 1
      : 0;
    const savedComboLastDay = saved?.comboLastDay ?? null;
    const comboStartIdx = savedComboLastDay
      ? catalogDays.findIndex((d) => d.date === savedComboLastDay) + 1
      : 0;
    // A panel checkpoint whose lastDay is no longer in the catalog
    // cannot be resumed consistently; rerun the panel from scratch.
    let savedPanel = saved?.panel ?? null;
    if (
      savedPanel?.lastDay &&
      !catalogDays.some((d) => d.date === savedPanel?.lastDay)
    ) {
      savedPanel = null;
    }
    const savedPanelLastDay = savedPanel?.lastDay ?? null;
    const panelStartIdx = savedPanelLastDay
      ? catalogDays.findIndex((d) => d.date === savedPanelLastDay) + 1
      : 0;
    // 停損300 catch-up: only a checkpoint carrying both the simulator
    // state and a lastDay still in the catalog can resume; anything
    // else reruns that one combination from the first trading day
    // (its stored trades are cleared first so no stale rows survive
    // the restarted trade numbering).
    const savedStop =
      saved?.masked1Stop300 &&
      saved.stopLastDay &&
      catalogDays.some((d) => d.date === saved.stopLastDay)
        ? saved.masked1Stop300
        : null;
    const savedStopLastDay = savedStop ? (saved?.stopLastDay ?? null) : null;
    if (saved && !savedStop) {
      await db
        .delete(schema.strategyTickTrades)
        .where(eq(schema.strategyTickTrades.masked, 3));
    }
    const stopStartIdx = savedStopLastDay
      ? catalogDays.findIndex((d) => d.date === savedStopLastDay) + 1
      : 0;
    const startIdx = Math.min(mainStartIdx, comboStartIdx, panelStartIdx, stopStartIdx);
    const pending = catalogDays.slice(startIdx, startIdx + args.maxDays);
    if (pending.length === 0) {
      return { processedDays: 0, busy: false, error: null };
    }

    const dailyRows = await db
      .select()
      .from(schema.bars1d)
      .orderBy(asc(schema.bars1d.s));
    const dailyBars: Bar[] = dailyRows.map((r) => ({
      s: r.s,
      day: r.tradingDay,
      ts: r.ts,
      contract: r.contract,
      o: r.o,
      h: r.h,
      l: r.l,
      c: r.c,
      v: r.v,
    }));
    const gateForDay = makePrevDayGateLookup(dailyBars);

    const plain: Record<StrategyVariant, StrategyState> = {
      1: saved ? reviveBase(saved.plain1) : createStrategyState(),
      2: saved ? reviveBase(saved.plain2) : createStrategyState(),
    };
    const masked: Record<StrategyVariant, ErMaskedStrategyState> = {
      1: saved
        ? reviveMasked(saved.masked1, gateForDay, 1, "er")
        : createErMaskedStrategyState([], gateForDay, 1, "er"),
      2: saved
        ? reviveMasked(saved.masked2, gateForDay, 2, "er")
        : createErMaskedStrategyState([], gateForDay, 2, "er"),
    };
    const combo: ErMaskedStrategyState = saved
      ? reviveMasked(saved.combo2, gateForDay, 2, "combo")
      : createErMaskedStrategyState([], gateForDay, 2, "combo");
    const stop300: ErMaskedStrategyState = savedStop
      ? reviveMasked(savedStop, gateForDay, 1, "er", STOP_LOSS_POINTS)
      : createErMaskedStrategyState([], gateForDay, 1, "er", STOP_LOSS_POINTS);
    const panelRuntimes = createPanelRuntimes(savedPanel, gateForDay);

    const deadline = Date.now() + args.budgetMs;
    // Parallel download prefetch, sequential simulation: the simulators
    // are stateful across days, but Drive downloads are the bottleneck.
    // Drive's aggregate rate only saturates around ~24 concurrent
    // downloads (measured for the bar import, which uses 24 workers);
    // a small prefetch window leaves most of that bandwidth unused and
    // the full-history precompute takes many times longer.
    const PREFETCH = 24;
    type FetchOutcome =
      | { ok: true; outcome: Awaited<ReturnType<typeof downloadAndParseDay>> }
      | { ok: false; error: string };
    const fetches = new Map<number, Promise<FetchOutcome>>();
    const controllers = new Map<number, AbortController>();
    const startFetch = (i: number) => {
      const target = pending[i];
      if (!target || fetches.has(i)) return;
      const controller = new AbortController();
      controllers.set(i, controller);
      fetches.set(
        i,
        (async (): Promise<FetchOutcome> => {
          // Drive intermittently 403s under parallel load; retry with
          // backoff before giving up on the day (checkpoint stays put).
          let lastError = "未知錯誤";
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) {
              await new Promise((r) => setTimeout(r, attempt * 4000));
            }
            if (controller.signal.aborted) {
              return { ok: false, error: "已取消" };
            }
            try {
              const outcome = await downloadAndParseDay(
                target.date,
                target.fileId,
                true,
                controller.signal,
              );
              return { ok: true, outcome };
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err);
              if (controller.signal.aborted) break;
            }
          }
          return { ok: false, error: lastError };
        })(),
      );
    };
    for (let i = 0; i < Math.min(PREFETCH, pending.length); i++) startFetch(i);

    let processedDays = 0;
    let error: string | null = null;
    let lastDay: string | null = saved?.lastDay ?? null;
    let comboLastDay: string | null = savedComboLastDay;
    let stopLastDay: string | null = savedStopLastDay;
    let panelLastDay: string | null = savedPanelLastDay;
    try {
      for (let i = 0; i < pending.length; i++) {
        if (processedDays > 0 && Date.now() >= deadline) break;
        // Yield Drive bandwidth to an in-progress tick-replay fetch.
        while (tickFetchesActive > 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
        }
        if (processedDays > 0 && Date.now() >= deadline) break;
        const target = pending[i];
        if (!target) break;
        startFetch(i + PREFETCH);
        const fetched = await fetches.get(i);
        // Release the prefetched day's tick arrays once consumed; only
        // the in-flight window (PREFETCH days) stays in memory.
        fetches.delete(i);
        controllers.delete(i);
        let outcome =
          fetched && fetched.ok ? fetched.outcome : null;
        if (!outcome) {
          // The catalog file id may be stale (file replaced in Drive
          // after import): refresh it from the year folder and retry
          // once before stopping at this day.
          const refreshedId = await refreshCatalogFileId(db, target.date).catch(
            () => null,
          );
          if (refreshedId && refreshedId !== target.fileId) {
            outcome = await downloadAndParseDay(
              target.date,
              refreshedId,
              true,
            ).catch(() => null);
          }
        }
        if (!outcome) {
          error = `${target.date} tick 下載失敗（${fetched && !fetched.ok ? fetched.error : "未知錯誤"}），預算停在此日之前，可重試續跑。`;
          break;
        }
        if (outcome.kind === "fake") {
          error = `${target.date} tick 檔案異常（非交易日假檔案），預算停在此日之前。`;
          break;
        }
        const day = outcome;
        const epochDay = Math.floor(
          Date.UTC(
            Number(target.date.slice(0, 4)),
            Number(target.date.slice(5, 7)) - 1,
            Number(target.date.slice(8, 10)),
          ) / 86400000,
        );
        const bucketS = epochDay * SESSION_MINUTES;
        // Which simulators still need this day: while the combo, stop300 or
        // panel combinations catch up over history, combinations
        // already past the day do not rerun.
        const absIdx = startIdx + i;
        const runMain = absIdx >= mainStartIdx;
        const runCombo = absIdx >= comboStartIdx;
        const runStop = absIdx >= stopStartIdx;
        const runPanel = absIdx >= panelStartIdx;
        // Trades opened/closed today, keyed by combination + trade id;
        // values are live references, persisted at their end-of-day state.
        const changed = new Map<
          string,
          { variant: StrategyVariant; masked: number; trade: Trade }
        >();
        const noteChanged = (
          variant: StrategyVariant,
          mask: number,
          state: StrategyState,
        ) => {
          const trade = state.open ?? state.trades[state.trades.length - 1];
          if (trade) {
            changed.set(`${variant}-${mask}-${trade.id}`, {
              variant,
              masked: mask,
              trade,
            });
          }
        };
        for (let t = 0; t < day.tickTs.length; t++) {
          const ts = day.tickTs[t] ?? 0;
          const price = day.tickP[t] ?? 0;
          const tick = { ts, day: target.date, price, bucketS };
          if (runMain) {
            if (applyStrategyTick(plain[1], tick, 1)) noteChanged(1, 0, plain[1]);
            if (applyStrategyTick(plain[2], tick, 2)) noteChanged(2, 0, plain[2]);
            if (applyErMaskedStrategyTick(masked[1], tick)) {
              noteChanged(1, 1, masked[1].base);
            }
            if (applyErMaskedStrategyTick(masked[2], tick)) {
              noteChanged(2, 1, masked[2].base);
            }
          }
          if (runCombo && applyErMaskedStrategyTick(combo, tick)) {
            noteChanged(2, 2, combo.base);
          }
          if (runStop && applyErMaskedStrategyTick(stop300, tick)) {
            noteChanged(1, 3, stop300.base);
          }
          if (runPanel) {
            // Same tick, three bucket keys: daily, 60m and 5m
            // (session-aligned, matching the stored bar keys).
            const offset = Math.max(0, sessionOffsetFromTs(ts));
            const tick60 = {
              ts,
              day: target.date,
              price,
              bucketS: bucketS + Math.floor(offset / 60) * 60,
            };
            const tick5 = {
              ts,
              day: target.date,
              price,
              bucketS: bucketS + Math.floor(offset / 5) * 5,
            };
            for (const rt of panelRuntimes) {
              applyPanelTick(
                rt,
                rt.def.tf === "1d" ? tick : rt.def.tf === "60m" ? tick60 : tick5,
              );
            }
          }
        }
        if (runMain) lastDay = target.date;
        if (runCombo) comboLastDay = target.date;
        if (runStop) stopLastDay = target.date;
        if (runPanel) panelLastDay = target.date;
        const checkpoint: SerializedCheckpoint = {
          version: CHECKPOINT_VERSION,
          lastDay,
          plain1: serializeBase(plain[1]),
          plain2: serializeBase(plain[2]),
          masked1: serializeMasked(masked[1]),
          masked2: serializeMasked(masked[2]),
          combo2: serializeMasked(combo),
          comboLastDay,
          masked1Stop300: serializeMasked(stop300),
          stopLastDay,
          panel: serializePanel(panelRuntimes, panelLastDay),
        };
        const statements: BatchItem<"sqlite">[] = [];
        for (const { variant, masked: mask, trade } of changed.values()) {
          const row = {
            variant,
            masked: mask,
            tradeNo: trade.id,
            entryTs: trade.entryTs,
            entryDay: trade.entryDay,
            entryPrice: trade.entryPrice,
            entryBucketS: trade.entryBucketS,
            entryThreshold: trade.entryThreshold,
            side: trade.side,
            entryEr: trade.entryEr,
            entryChop: trade.entryChop,
            entryOverlap: trade.entryOverlap,
            exitTs: trade.exitTs,
            exitDay: trade.exitDay,
            exitPrice: trade.exitPrice,
            exitBucketS: trade.exitBucketS,
            exitThreshold: trade.exitThreshold,
            exitReason: trade.exitReason,
          };
          statements.push(
            db
              .insert(schema.strategyTickTrades)
              .values(row)
              .onConflictDoUpdate({
                target: [
                  schema.strategyTickTrades.variant,
                  schema.strategyTickTrades.masked,
                  schema.strategyTickTrades.tradeNo,
                ],
                set: row,
              }),
          );
        }
        statements.push(
          db
            .insert(schema.strategyTickCheckpoint)
            .values({
              id: 1,
              lastDay,
              stateJson: JSON.stringify(checkpoint),
              updatedAt: Date.now(),
            })
            .onConflictDoUpdate({
              target: schema.strategyTickCheckpoint.id,
              set: {
                lastDay,
                stateJson: JSON.stringify(checkpoint),
                updatedAt: Date.now(),
              },
            }),
        );
        const [first, ...rest] = statements;
        if (first) await db.batch([first, ...rest]);
        processedDays++;
      }
    } finally {
      for (const controller of controllers.values()) controller.abort();
    }
    return { processedDays, busy: false, error };
  } finally {
    strategyPrecomputeRunning = false;
  }
}

/**
 * Re-resolve one date's Drive file id from its year folder (the file may
 * have been replaced after import, leaving the catalog id stale and
 * downloads 403ing). Updates the catalog when the id changed; returns
 * the current id, or null when the file is not found in the folder.
 */
async function refreshCatalogFileId(db: Db, date: string): Promise<string | null> {
  const year = date.slice(0, 4);
  const root = await listDriveFolder(ROOT_FOLDER_ID);
  const yearFolder = root.find((e) => e.name === year);
  if (!yearFolder) return null;
  const entries = await listDriveFolder(yearFolder.id);
  const name = `Daily_${date.replaceAll("-", "_")}.zip`;
  const entry = entries.find((e) => e.name === name);
  if (!entry) return null;
  await db
    .update(schema.catalog)
    .set({ fileId: entry.id, updatedAt: Date.now() })
    .where(eq(schema.catalog.date, date));
  return entry.id;
}

// ---------------------------------------------------------------------------
// Drive catalog
// ---------------------------------------------------------------------------

interface DriveEntry {
  name: string;
  id: string;
}

async function listDriveFolder(folderId: string): Promise<DriveEntry[]> {
  const res = await fetch(
    `https://drive.google.com/embeddedfolderview?id=${folderId}#list`,
    { headers: { "User-Agent": UA } },
  );
  if (!res.ok) throw new Error(`Drive folder list failed: HTTP ${res.status}`);
  const html = await res.text();
  const entries: DriveEntry[] = [];
  const re = /id="entry-([^"]+)".*?flip-entry-title">([^<]+)</gs;
  for (const m of html.matchAll(re)) {
    const id = m[1];
    const name = m[2];
    if (id && name) entries.push({ id, name: name.trim() });
  }
  return entries;
}

async function ensureCatalog(db: Db, refresh: boolean): Promise<void> {
  const [existing] = await db.select({ n: count() }).from(schema.catalog);
  const isEmpty = (existing?.n ?? 0) === 0;
  if (!isEmpty && !refresh) return;

  const root = await listDriveFolder(ROOT_FOLDER_ID);
  const yearFolders = root.filter((e) => /^\d{4}$/.test(e.name));
  // Full scan when building the catalog; afterwards only the current and
  // previous year folders can gain new files.
  const taipeiYear = new Date(Date.now() + 8 * 3600_000).getUTCFullYear();
  const toScan = isEmpty
    ? yearFolders
    : yearFolders.filter((e) => Number(e.name) >= taipeiYear - 1);

  // date -> {fileId, folderYear}; prefer the folder matching the date's year
  // when the same Daily file appears in two year folders.
  const found = new Map<string, { fileId: string; folderYear: number }>();
  const queue = [...toScan];
  const workers = Array.from({ length: 6 }, async () => {
    for (;;) {
      const folder = queue.shift();
      if (!folder) return;
      const entries = await listDriveFolder(folder.id);
      for (const entry of entries) {
        const m = /^Daily_(\d{4})_(\d{2})_(\d{2})\.zip$/.exec(entry.name);
        if (!m) continue;
        const date = `${m[1]}-${m[2]}-${m[3]}`;
        const folderYear = Number(folder.name);
        const prev = found.get(date);
        if (!prev || (folderYear === Number(m[1]) && prev.folderYear !== Number(m[1]))) {
          found.set(date, { fileId: entry.id, folderYear });
        }
      }
    }
  });
  await Promise.all(workers);

  const now = Date.now();
  const rows = [...found.entries()].map(([date, v]) => ({
    date,
    fileId: v.fileId,
    status: "pending" as const,
    updatedAt: now,
  }));
  for (let i = 0; i < rows.length; i += 400) {
    await db
      .insert(schema.catalog)
      .values(rows.slice(i, i + 400))
      .onConflictDoNothing();
  }
  // If a fake/failed date's file was replaced (new file id), retry it.
  const stale = await db
    .select()
    .from(schema.catalog)
    .where(inArray(schema.catalog.status, ["fake", "failed"]));
  for (const row of stale) {
    const f = found.get(row.date);
    if (f && f.fileId !== row.fileId) {
      await db
        .update(schema.catalog)
        .set({ fileId: f.fileId, status: "pending", error: null, updatedAt: now })
        .where(eq(schema.catalog.date, row.date));
    }
  }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

interface ImportArgs {
  budgetMs: number;
  maxFiles: number;
  refreshCatalog: boolean;
  dates?: string[];
}

async function runImport(
  db: Db,
  args: ImportArgs,
): Promise<{
  processed: number;
  imported: number;
  fake: number;
  failed: number;
  failedDates: string[];
}> {
  await ensureCatalog(db, args.refreshCatalog);

  let targets: { date: string; fileId: string }[];
  if (args.dates && args.dates.length > 0) {
    targets = await db
      .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
      .from(schema.catalog)
      .where(inArray(schema.catalog.date, args.dates))
      .orderBy(desc(schema.catalog.date));
  } else {
    // Incremental only （使用者規定：TICK 資料只補新增的）: pending dates
    // (new trading days / unfinished backfill) first, newest first so
    // recent data lands immediately; failed dates retry automatically
    // only when newer than the latest imported day (a new day's
    // transient failure). Already-imported history is never
    // re-downloaded, and a permanently damaged old file (e.g.
    // 2026-11-23, truncated before any TX row) is not re-fetched on
    // every run — it retries only if Drive replaces the file
    // (ensureCatalog resets it to pending on a changed file id) or a
    // caller explicitly passes dates.
    const [latest] = await db
      .select({ maxDate: max(schema.catalog.date) })
      .from(schema.catalog)
      .where(eq(schema.catalog.status, "imported"));
    const latestImported = latest?.maxDate ?? "";
    targets = await db
      .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
      .from(schema.catalog)
      .where(
        or(
          eq(schema.catalog.status, "pending"),
          and(
            eq(schema.catalog.status, "failed"),
            gt(schema.catalog.date, latestImported),
          ),
        ),
      )
      .orderBy(
        sql`CASE WHEN ${schema.catalog.status} = 'failed' THEN 1 ELSE 0 END`,
        desc(schema.catalog.date),
      )
      .limit(args.maxFiles);
  }

  const deadline = Date.now() + args.budgetMs;
  let processed = 0;
  let imported = 0;
  let fake = 0;
  let failed = 0;
  const failedDates: string[] = [];
  let cursor = 0;
  // Serialize DB writes; downloads/parsing run concurrently.
  let writeChain: Promise<void> = Promise.resolve();
  const enqueueWrite = (fn: () => Promise<void>) => {
    writeChain = writeChain.then(fn, fn);
    return writeChain;
  };

  const worker = async () => {
    for (;;) {
      if (Date.now() >= deadline) return;
      // Yield Drive bandwidth to an in-progress tick-replay day fetch.
      while (tickFetchesActive > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (Date.now() >= deadline) return;
      const idx = cursor++;
      const target = targets[idx];
      if (!target) return;
      processed++;
      const controller = new AbortController();
      importAbortControllers.add(controller);
      try {
        const outcome = await downloadAndParseDay(
          target.date,
          target.fileId,
          false,
          controller.signal,
        );
        if (outcome.kind === "fake") {
          fake++;
          await enqueueWrite(async () => {
            await db
              .update(schema.catalog)
              .set({ status: "fake", error: null, updatedAt: Date.now() })
              .where(eq(schema.catalog.date, target.date));
          });
        } else {
          imported++;
          await enqueueWrite(() => saveDay(db, target.date, outcome));
        }
      } catch (err) {
        if (controller.signal.aborted) {
          // Deferred for a tick-replay fetch; leave the date pending so a
          // later import run retries it. Not a failure.
          processed--;
        } else {
          failed++;
          failedDates.push(target.date);
          const message = err instanceof Error ? err.message : String(err);
          await enqueueWrite(async () => {
            await db
              .update(schema.catalog)
              .set({
                status: "failed",
                error: message.slice(0, 300),
                updatedAt: Date.now(),
              })
              .where(eq(schema.catalog.date, target.date));
          }).catch(() => undefined);
        }
      } finally {
        importAbortControllers.delete(controller);
      }
    }
  };
  await Promise.all(Array.from({ length: 24 }, worker));
  await writeChain;
  return { processed, imported, fake, failed, failedDates };
}

interface ParsedDay {
  kind: "ok";
  contract: string;
  ticks: number;
  volume: number;
  bars1m: BarRow[];
  bars5m: BarRow[];
  bars60m: BarRow[];
  bars1d: BarRow[];
  // Per-tick columns, only populated when collectTicks is set (tick replay);
  // bar import leaves them empty to save memory under high concurrency.
  tickTs: number[];
  tickP: number[];
  tickQ: number[];
}

async function downloadAndParseDay(
  date: string,
  fileId: string,
  collectTicks = false,
  signal?: AbortSignal,
): Promise<ParsedDay | { kind: "fake" }> {
  let res = await fetch(
    `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`,
    { headers: { "User-Agent": UA }, signal },
  );
  if (res.status === 403) {
    // Some files 403 on the usercontent host (per-file quota / scan
    // interstitial); the classic uc endpoints often still serve them.
    res = await fetch(
      `https://drive.google.com/uc?export=download&id=${fileId}&confirm=t`,
      { headers: { "User-Agent": UA }, signal },
    );
    if (res.status === 403) {
      res = await fetch(
        `https://docs.google.com/uc?export=download&id=${fileId}&confirm=t`,
        { headers: { "User-Agent": UA }, signal },
      );
    }
  }
  if (!res.ok) throw new Error(`Drive download HTTP ${res.status}`);
  const zip = new Uint8Array(await res.arrayBuffer());
  // Non-trading days in recent years are tiny TAIFEX 404 HTML pages saved as
  // .zip; a real tick file is a PK zip well over 1KB.
  if (zip.length < 1024 || zip[0] !== 0x50 || zip[1] !== 0x4b) {
    return { kind: "fake" };
  }
  const raw = await unzipFirstEntry(zip);
  return parseRpt(date, raw, collectTicks);
}

async function unzipFirstEntry(zip: Uint8Array): Promise<Uint8Array> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // Locate End Of Central Directory, then the first central directory entry
  // for the compressed size and local header offset.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 66000); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("zip: end of central directory not found");
  const cdOffset = view.getUint32(eocd + 16, true);
  if (view.getUint32(cdOffset, true) !== 0x02014b50) {
    throw new Error("zip: central directory not found");
  }
  const method = view.getUint16(cdOffset + 10, true);
  const compSize = view.getUint32(cdOffset + 20, true);
  const localOffset = view.getUint32(cdOffset + 42, true);
  if (view.getUint32(localOffset, true) !== 0x04034b50) {
    throw new Error("zip: local header not found");
  }
  const nameLen = view.getUint16(localOffset + 26, true);
  const extraLen = view.getUint16(localOffset + 28, true);
  const dataStart = localOffset + 30 + nameLen + extraLen;
  const comp = zip.subarray(dataStart, dataStart + compSize);
  if (method === 0) return comp.slice();
  if (method !== 8) throw new Error(`zip: unsupported method ${method}`);
  return inflateRawTolerant(comp);
}

/**
 * Raw-deflate inflate that rescues CRC-damaged daily files whose
 * compressed stream ends before the central directory's stated size
 * (2016-01-28: the deflate stream is complete and contains every TX
 * row, followed by ~28KB of trailing junk; DecompressionStream
 * rejects the whole entry with "Trailing junk..."). On that specific
 * error, binary-search the exact stream end — a short prefix fails
 * with "unexpected end of file", a long one with trailing junk, the
 * exact prefix inflates cleanly — and return the rescued bytes. Any
 * other error propagates unchanged.
 */
async function inflateRawTolerant(comp: Uint8Array): Promise<Uint8Array> {
  const inflate = async (bytes: Uint8Array): Promise<Uint8Array> => {
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    void writer.write(bytes.slice()).catch(() => undefined);
    void writer.close().catch(() => undefined);
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  };
  try {
    return await inflate(comp);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/trailing junk/i.test(message)) throw err;
  }
  let lo = 0; // prefix of length lo is too short (or empty)
  let hi = comp.length; // prefix of length hi has trailing junk
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    try {
      return await inflate(comp.subarray(0, mid));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/trailing junk/i.test(message)) {
        hi = mid;
      } else if (/unexpected end/i.test(message)) {
        lo = mid;
      } else {
        throw err;
      }
    }
  }
  throw new Error("zip: deflate stream end not found (trailing junk rescue failed)");
}

// .rpt layout (ASCII fields; Big5 header line is skipped by the TX check):
//   YYYYMMDD,PRODUCT(padded to 7),EXPIRY(padded to 11),TIME,PRICE,QTY(B+S),...
// TIME is HHMMSScc in early years, HHMMSS later; a 9th column flags the
// opening auction ('*') in later years. Spread rows have EXPIRY like
// 202612/202701 and are excluded; only plain expiries are outright trades.
function parseRpt(date: string, raw: Uint8Array, collectTicks = false): ParsedDay {
  const tradingMonth = date.slice(0, 4) + date.slice(5, 7);
  const isTxLine = (start: number, end: number) =>
    end - start > 30 &&
    raw[start + 9] === 0x54 && // T
    raw[start + 10] === 0x58 && // X
    raw[start + 11] === 0x20; // space padding: TX, not TXO/MTX/TMF
  const plainExpiry = (start: number): string | null => {
    for (let i = 17; i < 23; i++) {
      const b = raw[start + i] ?? 0;
      if (b < 0x30 || b > 0x39) return null;
    }
    if (raw[start + 23] !== 0x20) return null; // spread: '/' follows
    let exp = "";
    for (let i = 17; i < 23; i++) exp += String.fromCharCode(raw[start + i] ?? 0);
    return exp;
  };

  // Pass 1: near month = smallest plain expiry >= trading month present.
  let near: string | null = null;
  forEachLine(raw, (start, end) => {
    if (!isTxLine(start, end)) return;
    const exp = plainExpiry(start);
    if (exp && exp >= tradingMonth && (near === null || exp < near)) near = exp;
  });
  if (near === null) throw new Error(`no TX near-month rows in ${date}`);
  const contract: string = near;

  const epochDay = Math.floor(
    Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) /
      86400000,
  );
  const decoder = new TextDecoder("iso-8859-1");
  const byOffset = new Map<number, BarRow>();
  let ticks = 0;
  let volume = 0;
  const tickTs: number[] = [];
  const tickP: number[] = [];
  const tickQ: number[] = [];

  forEachLine(raw, (start, end) => {
    if (!isTxLine(start, end)) return;
    if (plainExpiry(start) !== contract) return;
    const parts = decoder.decode(raw.subarray(start, end)).split(",");
    const rowDate = (parts[0] ?? "").trim();
    const time = (parts[3] ?? "").trim();
    const price = Math.round(Number(parts[4]));
    const qty = Math.round(Number(parts[5]) / 2); // 成交數量(B+S) double-counts
    if (!/^\d{8}$/.test(rowDate) || time.length < 6) return;
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(qty) || qty <= 0) return;
    const hh = Number(time.slice(0, 2));
    const mm = Number(time.slice(2, 4));
    const ss = Number(time.slice(4, 6));
    const mins = hh * 60 + mm;
    let offset: number;
    if (mins >= 900) offset = mins - 900; // night 15:00-23:59
    else if (mins < 300 || (mins === 300 && ss === 0)) offset = 540 + mins; // night 00:00-05:00
    else if (mins >= 525 && mins <= 825) offset = 840 + mins - 525; // day 08:45-13:45
    else return; // outside sessions: abnormal row
    let barMinuteAdjust = 0;
    if (offset === SESSION_MINUTES) {
      offset = SESSION_MINUTES - 1; // 13:45:00 closing tick -> 13:44 bar
      barMinuteAdjust = -60;
    } else if (mins === 300 && ss === 0) {
      offset = 839; // 05:00:00 night close tick -> 04:59 bar
      barMinuteAdjust = -60;
    }
    const ts =
      Date.UTC(
        Number(rowDate.slice(0, 4)),
        Number(rowDate.slice(4, 6)) - 1,
        Number(rowDate.slice(6, 8)),
        hh - 8,
        mm,
      ) +
      barMinuteAdjust * 1000;
    ticks++;
    volume += qty;
    if (collectTicks) {
      // Exact tick time: HHMMSS, plus centiseconds in early years (HHMMSScc).
      // Row order in the file is chronological across midnight (night
      // session rows precede day-session rows for the same trading day).
      const cs = time.length >= 8 ? Number(time.slice(6, 8)) : 0;
      tickTs.push(
        Date.UTC(
          Number(rowDate.slice(0, 4)),
          Number(rowDate.slice(4, 6)) - 1,
          Number(rowDate.slice(6, 8)),
          hh - 8,
          mm,
          ss,
        ) +
          (Number.isFinite(cs) ? cs * 10 : 0),
      );
      tickP.push(price);
      tickQ.push(qty);
    }
    const bar = byOffset.get(offset);
    if (!bar) {
      byOffset.set(offset, {
        s: epochDay * SESSION_MINUTES + offset,
        tradingDay: date,
        ts,
        contract,
        o: price,
        h: price,
        l: price,
        c: price,
        v: qty,
      });
    } else {
      if (price > bar.h) bar.h = price;
      if (price < bar.l) bar.l = price;
      bar.c = price;
      bar.v += qty;
    }
  });

  const bars1m = [...byOffset.values()].sort((a, b) => a.s - b.s);
  if (bars1m.length === 0) throw new Error(`no TX bars aggregated for ${date}`);
  const aggregate = (bucketMinutes: number): BarRow[] => {
    const out: BarRow[] = [];
    let cur: BarRow | null = null;
    let curBucket = -1;
    for (const bar of bars1m) {
      const bucket = Math.floor((bar.s % SESSION_MINUTES) / bucketMinutes);
      if (!cur || bucket !== curBucket) {
        cur = {
          ...bar,
          s: bar.s - (bar.s % bucketMinutes),
          ts: bar.ts - (bar.s % bucketMinutes) * 60000,
        };
        curBucket = bucket;
        out.push(cur);
      } else {
        if (bar.h > cur.h) cur.h = bar.h;
        if (bar.l < cur.l) cur.l = bar.l;
        cur.c = bar.c;
        cur.v += bar.v;
      }
    }
    return out;
  };
  const first = bars1m[0];
  const lastBar = bars1m[bars1m.length - 1];
  if (!first || !lastBar) throw new Error(`no TX bars aggregated for ${date}`);
  const daily: BarRow = {
    s: epochDay * SESSION_MINUTES,
    tradingDay: date,
    ts: first.ts,
    contract,
    o: first.o,
    h: Math.max(...bars1m.map((b) => b.h)),
    l: Math.min(...bars1m.map((b) => b.l)),
    c: lastBar.c,
    v: volume,
  };
  return {
    kind: "ok",
    contract,
    ticks,
    volume,
    bars1m,
    bars5m: aggregate(5),
    bars60m: aggregate(60),
    bars1d: [daily],
    tickTs,
    tickP,
    tickQ,
  };
}

function forEachLine(raw: Uint8Array, fn: (start: number, end: number) => void): void {
  let start = 0;
  while (start < raw.length) {
    let end = raw.indexOf(10, start);
    if (end < 0) end = raw.length;
    fn(start, end);
    start = end + 1;
  }
}

async function saveDay(db: Db, date: string, day: ParsedDay): Promise<void> {
  const statements: BatchItem<"sqlite">[] = [
    db.delete(schema.bars1m).where(eq(schema.bars1m.tradingDay, date)),
    db.delete(schema.bars5m).where(eq(schema.bars5m.tradingDay, date)),
    db.delete(schema.bars60m).where(eq(schema.bars60m.tradingDay, date)),
    db.delete(schema.bars1d).where(eq(schema.bars1d.tradingDay, date)),
  ];
  const pushInserts = (table: typeof schema.bars1m, rows: BarRow[]) => {
    for (let i = 0; i < rows.length; i += 400) {
      statements.push(db.insert(table).values(rows.slice(i, i + 400)));
    }
  };
  pushInserts(schema.bars1m, day.bars1m);
  pushInserts(schema.bars5m, day.bars5m);
  pushInserts(schema.bars60m, day.bars60m);
  pushInserts(schema.bars1d, day.bars1d);
  statements.push(
    db
      .update(schema.catalog)
      .set({
        status: "imported",
        contract: day.contract,
        ticks: day.ticks,
        bars1m: day.bars1m.length,
        volume: day.volume,
        error: null,
        updatedAt: Date.now(),
      })
      .where(eq(schema.catalog.date, date)),
  );
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}
