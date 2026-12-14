import { integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One row per Daily_YYYY_MM_DD.zip found in the public TaifexRPT Drive folder,
// keyed by the filename (trading) date. status: pending | imported | fake | failed.
export const catalog = sqliteTable("catalog", {
  date: text("date").primaryKey(),
  fileId: text("file_id").notNull(),
  status: text("status", { enum: ["pending", "imported", "fake", "failed"] })
    .notNull()
    .default("pending"),
  contract: text("contract"),
  ticks: integer("ticks").notNull().default(0),
  bars1m: integer("bars_1m").notNull().default(0),
  volume: integer("volume").notNull().default(0),
  error: text("error"),
  updatedAt: integer("updated_at").notNull().default(0),
});

// Aggregated TX near-month bars. s = epochDay(trading_day) * 1140 + session
// minute offset (night 0-839, day 840-1139); 1140 is divisible by 5 and 60 so
// 5m/60m buckets stay session-aligned. ts = epoch ms of the bar's actual
// calendar start (Asia/Taipei wall clock). Prices are index points (integers).
function barTable(name: string) {
  return sqliteTable(name, {
    s: integer("s").primaryKey(),
    tradingDay: text("trading_day").notNull(),
    ts: integer("ts").notNull(),
    contract: text("contract").notNull(),
    o: integer("o").notNull(),
    h: integer("h").notNull(),
    l: integer("l").notNull(),
    c: integer("c").notNull(),
    v: integer("v").notNull(),
  });
}

export const bars1m = barTable("bars_1m");
export const bars5m = barTable("bars_5m");
export const bars60m = barTable("bars_60m");
export const bars1d = barTable("bars_1d");

// Precomputed tick-by-tick strategy trades for live daily mode: five
// combinations simulated server-side over every imported trading
// day's ticks against fixed daily thresholds (MAX/MIN = max/min of
// the means of the last 4/9/19 completed daily closes, close = that
// day's last near-month tick price, known before the day starts;
// strategy 1 state-triggered, strategy 2 crossing-triggered with
// previous/current tick compared to the same fixed threshold), so
// live markers/list/stats are real-tick-judged （站上/跌破以 TICK
// 判定） instead of a bar-close simulation. entry/exit_threshold
// store the fixed threshold in effect on that trading day.
// masked codes: 0 = no mask, 1 = ER mask (variant 1/2,
// long only, entries allowed only when the previous trading day's
// daily ER20 > 0.2, stored per trade in entry_er), 2 = combo mask
// （策略二 only: previous day's ER20 > 0.2 AND CHOP14 < 50 AND 5-bar
// overlap < 0.6, stored in entry_er/entry_chop/entry_overlap),
// 3 = 策略一+ER+停損300 (same ER gate as code 1 variant 1, plus a
// fixed stop: holding tick <= entry_price - 300 exits, whichever of
// the stop and tick < MIN comes first; exit_reason "stopLoss" with
// exit_threshold = entry_price - 300). Other exits follow the plain
// variant rules. trade_no is the simulator's
// trade id within its combination; the open trade's row has null exit
// fields until it closes.
export const strategyTickTrades = sqliteTable(
  "strategy_tick_trades",
  {
    variant: integer("variant").notNull(),
    masked: integer("masked").notNull(),
    tradeNo: integer("trade_no").notNull(),
    entryTs: integer("entry_ts").notNull(),
    entryDay: text("entry_day").notNull(),
    entryPrice: integer("entry_price").notNull(),
    entryBucketS: integer("entry_bucket_s").notNull(),
    entryThreshold: real("entry_threshold").notNull(),
    side: text("side", { enum: ["long", "short"] }).notNull(),
    // ER-masked trades only: previous trading day's daily ER20 at entry
    // (always > 0.2); null for the unmasked combinations.
    entryEr: real("entry_er"),
    // Combo-masked （策略二 ER+CHOP+重疊） trades only: previous trading
    // day's daily CHOP14 (always < 50) and overlap rate (always < 0.6)
    // at entry; null for every other combination.
    entryChop: real("entry_chop"),
    entryOverlap: real("entry_overlap"),
    exitTs: integer("exit_ts"),
    exitDay: text("exit_day"),
    exitPrice: integer("exit_price"),
    exitBucketS: integer("exit_bucket_s"),
    exitThreshold: real("exit_threshold"),
    exitReason: text("exit_reason", { enum: ["signal", "stopLoss"] }),
  },
  (t) => [primaryKey({ columns: [t.variant, t.masked, t.tradeNo] })],
);

// Resumable precompute checkpoint (single row, id = 1): the last trading
// day fully simulated and the simulators' serialized state after it
// (state_json carries a format version; a stale version clears all
// six combinations and reruns from the first trading day), so
// chunked precompute calls continue exactly where they stopped and
// new trading days append without recomputing history. state_json
// also carries the 全期回測對照 panel pass (16 rows across
// 日K/60K/5K, own lastDay, closed-trade statistics net of 2 pts/side)
// fed by the same tick stream.
export const strategyTickCheckpoint = sqliteTable("strategy_tick_checkpoint", {
  id: integer("id").primaryKey(),
  lastDay: text("last_day"),
  stateJson: text("state_json").notNull(),
  updatedAt: integer("updated_at").notNull().default(0),
});
