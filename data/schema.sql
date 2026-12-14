-- 台指期 Tradovate 看盤介面 — 最終資料庫 schema（2026-12-15 匯出，含停損300＋面板16列最新版）
-- 原始 migrations 見 code/drizzle/（0001 範本表、0002 catalog + 四張 K 棒表、
-- 0003 策略逐 tick 預算表、0004 ER 遮罩 entry_er 欄、
-- 0005 組合遮罩 entry_chop/entry_overlap 欄；停損300 masked=3 與面板
-- 16 列統計不需新欄位，面板累計存在 checkpoint state_json）。
-- 完整資料以 base64 分片隨 repo 上傳，見 EXPORT.md。
-- K 棒主鍵 s = epochDay(trading_day) * 1140 + session minute offset
-- （夜盤 0-839、日盤 840-1139）。價格為指數點數整數；量 = 成交數量(B+S)/2。
-- strategy_tick_trades：六組逐 tick 預算交易（variant 1=策略一狀態觸發／
-- 2=策略二穿越觸發；masked 0=無遮罩、1=ER 遮罩、2=組合遮罩（僅策略二：
-- 前一交易日 ER20 > 0.2 且 CHOP14 < 50 且近 5 根重疊率 < 0.6）、
-- 3=策略一+ER+停損300（持倉 tick<=進場價-300 即停損出場、與 tick<MIN
-- 先到先出，exit_reason='stopLoss'、exit_threshold=進場價-300）；
-- 遮罩只做多、原規則出場，entry_er/entry_chop/entry_overlap 記錄進場時
-- 前日門檻值）；未平倉列 exit_* 為 NULL。
-- strategy_tick_checkpoint：預算續跑檢查點（最後完成交易日 + 模擬器狀態
-- + 全期回測對照面板 15 列模擬累計；增量接續、只算新交易日）。

CREATE TABLE "__drizzle_migrations" (
			id SERIAL PRIMARY KEY,
			hash text NOT NULL,
			created_at numeric
		);
CREATE TABLE bars_1d (
  s INTEGER PRIMARY KEY,
  trading_day TEXT NOT NULL,
  ts INTEGER NOT NULL,
  contract TEXT NOT NULL,
  o INTEGER NOT NULL,
  h INTEGER NOT NULL,
  l INTEGER NOT NULL,
  c INTEGER NOT NULL,
  v INTEGER NOT NULL
);
CREATE TABLE bars_1m (
  s INTEGER PRIMARY KEY,
  trading_day TEXT NOT NULL,
  ts INTEGER NOT NULL,
  contract TEXT NOT NULL,
  o INTEGER NOT NULL,
  h INTEGER NOT NULL,
  l INTEGER NOT NULL,
  c INTEGER NOT NULL,
  v INTEGER NOT NULL
);
CREATE TABLE bars_5m (
  s INTEGER PRIMARY KEY,
  trading_day TEXT NOT NULL,
  ts INTEGER NOT NULL,
  contract TEXT NOT NULL,
  o INTEGER NOT NULL,
  h INTEGER NOT NULL,
  l INTEGER NOT NULL,
  c INTEGER NOT NULL,
  v INTEGER NOT NULL
);
CREATE TABLE bars_60m (
  s INTEGER PRIMARY KEY,
  trading_day TEXT NOT NULL,
  ts INTEGER NOT NULL,
  contract TEXT NOT NULL,
  o INTEGER NOT NULL,
  h INTEGER NOT NULL,
  l INTEGER NOT NULL,
  c INTEGER NOT NULL,
  v INTEGER NOT NULL
);
CREATE TABLE catalog (
  date TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  contract TEXT,
  ticks INTEGER NOT NULL DEFAULT 0,
  bars_1m INTEGER NOT NULL DEFAULT 0,
  volume INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE strategy_tick_checkpoint (
  id INTEGER PRIMARY KEY,
  last_day TEXT,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE strategy_tick_trades (
  variant INTEGER NOT NULL,
  masked INTEGER NOT NULL,
  trade_no INTEGER NOT NULL,
  entry_ts INTEGER NOT NULL,
  entry_day TEXT NOT NULL,
  entry_price INTEGER NOT NULL,
  entry_bucket_s INTEGER NOT NULL,
  entry_threshold REAL NOT NULL,
  side TEXT NOT NULL,
  exit_ts INTEGER,
  exit_day TEXT,
  exit_price INTEGER,
  exit_bucket_s INTEGER,
  exit_threshold REAL,
  exit_reason TEXT, entry_er REAL, entry_chop REAL, entry_overlap REAL,
  PRIMARY KEY (variant, masked, trade_no)
);
CREATE INDEX bars_1d_day ON bars_1d (trading_day);
CREATE INDEX bars_1m_day ON bars_1m (trading_day);
CREATE INDEX bars_5m_day ON bars_5m (trading_day);
CREATE INDEX bars_60m_day ON bars_60m (trading_day);
