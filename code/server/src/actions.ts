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
// trading day's ticks in order, running all five strategy combinations
// (variant 1/2 x ER mask off/on, plus 策略二 with the ER+CHOP+overlap
// combo mask; daily MA; both masks are long-only with entries gated
// on the previous trading day's confirmed daily indicators) with the
// exact simulator
// the client uses for backtest replay, and stores the trades plus a
// resumable checkpoint. It is chunked like the import (time budget per
// call, parallel download prefetch, sequential simulation) and driven
// entirely server-side: a post-submit call starts it and an interval
// schedule keeps calling it until it reaches the latest trading day
// (then each new trading day appends from the checkpoint) — opening
// the page never drives it; the client only polls progress. Live
// intraday timeframes keep the bar-close simulation and are labeled
// 收盤模擬 in the UI.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, count, desc, eq, gt, gte, inArray, lte, max, min, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import type { Bar } from "./indicators";
import {
  applyErMaskedStrategyTick,
  applyStrategyTick,
  createErMaskedStrategyState,
  createStrategyState,
  makePrevDayGateLookup,
  type ErMaskedStrategyState,
  type GateValues,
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
  exitReason: z.enum(["signal"]).nullable(),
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

/** Mask selection for getStrategyTickTrades; stored as masked 0/1/2. */
type MaskSelection = "none" | "er" | "combo";

function maskCode(mask: MaskSelection): number {
  return mask === "combo" ? 2 : mask === "er" ? 1 : 0;
}

/**
 * Precompute progress for one mask selection. The four original
 * combinations (none/er) share the checkpoint's lastDay; the combo
 * combination catches up over history on its own lastDay (inside the
 * checkpoint JSON) until it reaches the same day, so its progress is
 * reported separately while it is behind.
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
  // A checkpoint from an older strategy definition (pre-ER-mask,
  // version < 2) is stale: its trades must never be served under the
  // ER label, and the precompute restarts from scratch on its next
  // run. Report zero progress until then. Version 2 (ER mask) is
  // current for the none/er combinations; the combo combination only
  // counts from version 4 (offline gate definitions), so a v2/v3
  // checkpoint reports zero combo progress — and serves no combo
  // trades — until the precompute reruns it.
  let computedThroughDay: string | null = null;
  if (checkpoint !== undefined) {
    const version = checkpointVersion(checkpoint.stateJson);
    if (version >= 2) {
      computedThroughDay =
        mask === "combo"
          ? version >= 4
            ? checkpointComboLastDay(checkpoint.stateJson)
            : null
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
      "回傳一般模式日K用的逐tick預算策略交易（策略一/二 × mask=none 無遮罩 / er 單ER遮罩 / combo ER+CHOP+重疊組合遮罩（僅策略二）五種組合之一；遮罩只做多，進場需前一交易日日K ER20>0.2，組合遮罩另需 CHOP14<50 且重疊率<0.6（門檻皆用進場日之前已完成日K的離線定義：ER20=|close[-1]-close[-21]|/近20日|收盤差|和、CHOP14=100*log10(近14日TR和/(14日最高-最低))/log10(14)且TR用前收盤、重疊率=最近5根已完成日K各自與前一根重疊長度/自身高低幅的平均，與圖上指標顯示口徑不同），站上/跌破以每一筆TICK判定）與該組合的預算進度（已算至哪個交易日/共多少交易日）。",
    request: z.object({
      variant: z.union([z.literal(1), z.literal(2)]),
      mask: z.enum(["none", "er", "combo"]),
    }),
    response: z.object({
      trades: z.array(strategyTradeSchema),
      progress: strategyProgressSchema,
    }),
    async handler(ctx, args) {
      if (args.mask === "combo" && args.variant !== 2) {
        throw new Error("組合遮罩（ER+CHOP+重疊）僅適用策略二");
      }
      const db = ctx.db<typeof schema>();
      const progress = await readStrategyProgress(db, args.mask);
      if (progress.computedThroughDay === null) {
        // No current-version checkpoint for this combination yet
        // (never run, a stale pre-ER-mask checkpoint awaiting its
        // rerun, or the combo combination not started): serve no
        // trades rather than old-definition rows.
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

  precomputeStrategyTicks: defineAction({
    description:
      "分批預算一般模式日K的逐tick策略交易：依交易日順序下載tick，同時模擬五種組合（策略一/二×ER遮罩開/關，及策略二 ER+CHOP+重疊組合遮罩；遮罩只做多、進場需前一交易日日K ER20>0.2，組合另需CHOP14<50且重疊率<0.6（離線定義：重疊率為最近5根已完成日K各自與前一根重疊長度/自身高低幅平均）、出場照原規則）並存入資料庫，可中斷續跑（budgetMs/maxDays），新交易日自動接續，組合組落後時只補跑組合組不重跑其他組；舊版（分型遮罩）預算會自動清除重跑，reset=true 亦會清除重算。回傳進度為原四組的進度，組合組進度用 getStrategyTickTrades mask=combo 查詢。",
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
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const result = await runStrategyPrecompute(db, args);
      ctx.invalidateQueries();
      return { ...result, progress: await readStrategyProgress(db) };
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
  prevMaxMa: number | null;
  prevMinMa: number | null;
  nextId: number;
  open: Trade | null;
}

// Checkpoint format version. Version 4 aligns the combo-mask gate
// with the offline backtest definitions (overlap = last 5 completed
// daily bars each vs its predecessor over its OWN range; v3 reused
// the chart display overlap — 4 pairs over the smaller range — which
// read higher and produced 48 trades/+2,366 instead of the offline
// 78/+13,800 net). Upgrading from v3 clears only the combo rows and
// reruns the combo combination from the first trading day; the four
// original combinations keep their state untouched. Version 3 added
// the 策略二 combo-mask simulator with its own comboLastDay. Version
// 2 = ER mask (long-only, entry gate previous-day daily ER20 > 0.2).
// Version 1 (no version field) was the daily-fractal pink/green mask;
// a stale checkpoint makes the precompute clear all combinations and
// rerun from the first trading day, and getStrategyTickTrades serves
// nothing meanwhile.
const CHECKPOINT_VERSION = 4;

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

interface SerializedMasked {
  base: SerializedBase;
  gateDay: string | null;
  gate: GateValues | null;
}

/** Version 2 masked state, before the gate carried CHOP/overlap. */
interface SerializedMaskedV2 {
  base: SerializedBase;
  erDay: string | null;
  entryEr: number | null;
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
    prevMaxMa: s.prevMaxMa,
    prevMinMa: s.prevMinMa,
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
    prevMaxMa: ser.prevMaxMa,
    prevMinMa: ser.prevMinMa,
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
  ser: SerializedMasked | SerializedMaskedV2,
  gateForDay: (day: string) => GateValues | null,
  variant: StrategyVariant,
  mode: "er" | "combo",
): ErMaskedStrategyState {
  // Version 2 checkpoints cached only the ER value; the gate is
  // re-resolved on the next trading day anyway, so carrying it as a
  // partial GateValues is exact for the day it belongs to.
  const gateDay = "gateDay" in ser ? ser.gateDay : ser.erDay;
  const gate: GateValues | null =
    "gate" in ser
      ? ser.gate
      : ser.entryEr === null
        ? null
        : { er: ser.entryEr, chop: null, overlap: null };
  return { base: reviveBase(ser.base), gateForDay, variant, mode, gateDay, gate };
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
    if (args.reset) {
      await db.batch([
        db.delete(schema.strategyTickTrades),
        db.delete(schema.strategyTickCheckpoint),
      ]);
    }
    const catalogDays = await db
      .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
      .from(schema.catalog)
      .where(eq(schema.catalog.status, "imported"))
      .orderBy(asc(schema.catalog.date));
    const [checkpointRow] = await db
      .select()
      .from(schema.strategyTickCheckpoint)
      .where(eq(schema.strategyTickCheckpoint.id, 1))
      .limit(1);
    let saved = checkpointRow
      ? (JSON.parse(checkpointRow.stateJson) as SerializedCheckpoint)
      : null;
    if (saved && saved.version < 2) {
      // Strategy definition changed (fractal mask -> ER mask): the
      // stored trades/checkpoint belong to the old rules, so clear
      // all combinations and rerun from the first trading day.
      // Version 2 checkpoints upgrade in place: the four original
      // combinations keep their state, only the combo combination
      // starts from the first trading day.
      await db.batch([
        db.delete(schema.strategyTickTrades),
        db.delete(schema.strategyTickCheckpoint),
      ]);
      saved = null;
    } else if (!saved) {
      // Trades without a checkpoint cannot be resumed or trusted
      // (checkpoint and trades are written in the same batch).
      await db.delete(schema.strategyTickTrades);
    } else if (saved.version < 4) {
      // Combo gate definition changed (v4 = offline definitions):
      // the stored combo trades belong to the old display-overlap
      // caliber, so clear only the combo rows; the combo combination
      // reruns from the first trading day below while the four
      // original combinations keep their state.
      await db
        .delete(schema.strategyTickTrades)
        .where(eq(schema.strategyTickTrades.masked, 2));
    }
    // The four original combinations resume after lastDay; the combo
    // combination resumes after its own comboLastDay (null before
    // version 4, so it replays history while the others stay put).
    // The day loop covers the union: each day runs whichever
    // simulators still need it.
    const mainStartIdx = saved?.lastDay
      ? catalogDays.findIndex((d) => d.date === saved.lastDay) + 1
      : 0;
    const savedComboLastDay =
      saved && saved.version >= 4 ? saved.comboLastDay : null;
    const comboStartIdx = savedComboLastDay
      ? catalogDays.findIndex((d) => d.date === savedComboLastDay) + 1
      : 0;
    const startIdx = Math.min(mainStartIdx, comboStartIdx);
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
    const combo: ErMaskedStrategyState =
      saved && saved.version >= 4
        ? reviveMasked(saved.combo2, gateForDay, 2, "combo")
        : createErMaskedStrategyState([], gateForDay, 2, "combo");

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
        // Which simulators still need this day: while the combo
        // combination catches up over history, the four original
        // combinations (already past it) do not rerun.
        const absIdx = startIdx + i;
        const runMain = absIdx >= mainStartIdx;
        const runCombo = absIdx >= comboStartIdx;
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
          const tick = {
            ts: day.tickTs[t] ?? 0,
            day: target.date,
            price: day.tickP[t] ?? 0,
            bucketS,
          };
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
        }
        if (runMain) lastDay = target.date;
        if (runCombo) comboLastDay = target.date;
        const checkpoint: SerializedCheckpoint = {
          version: CHECKPOINT_VERSION,
          lastDay,
          plain1: serializeBase(plain[1]),
          plain2: serializeBase(plain[2]),
          masked1: serializeMasked(masked[1]),
          masked2: serializeMasked(masked[2]),
          combo2: serializeMasked(combo),
          comboLastDay,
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
): Promise<{ processed: number; imported: number; fake: number; failed: number }> {
  await ensureCatalog(db, args.refreshCatalog);

  let targets: { date: string; fileId: string }[];
  if (args.dates && args.dates.length > 0) {
    targets = await db
      .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
      .from(schema.catalog)
      .where(inArray(schema.catalog.date, args.dates))
      .orderBy(desc(schema.catalog.date));
  } else {
    // Pending first (newest first so recent data lands immediately and the
    // backfill walks backwards), then failed retries.
    targets = await db
      .select({ date: schema.catalog.date, fileId: schema.catalog.fileId })
      .from(schema.catalog)
      .where(inArray(schema.catalog.status, ["pending", "failed"]))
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
  return { processed, imported, fake, failed };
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
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  void writer.write(comp.slice());
  void writer.close();
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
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
