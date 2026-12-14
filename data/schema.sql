-- 台指期 Tradovate 看盤介面 — 最終資料庫 schema（2026-12-14 匯出）
-- 原始 migrations 見 code/drizzle/（0001 範本表、0002 換成本 schema）。
-- 資料庫本體未隨 push 上傳，見 EXPORT.md。

-- 每日 Daily_YYYY_MM_DD.zip 目錄，key = 檔名（交易）日期。
-- status: pending | imported | fake（非交易日假檔） | failed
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

-- TX 近月彙整 K 棒。s = epochDay(trading_day) * 1140 + session minute offset
-- （夜盤 0-839、日盤 840-1139；1140 可被 5 與 60 整除，5分/60分桶與盤別對齊）。
-- ts = K 棒實際日曆起始 epoch ms（Asia/Taipei 牆鐘）。價格為指數點數整數。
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
CREATE INDEX bars_1m_day ON bars_1m (trading_day);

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
CREATE INDEX bars_5m_day ON bars_5m (trading_day);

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
CREATE INDEX bars_60m_day ON bars_60m (trading_day);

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
CREATE INDEX bars_1d_day ON bars_1d (trading_day);
