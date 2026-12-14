import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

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
