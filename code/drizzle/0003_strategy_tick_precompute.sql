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
  mask_color TEXT,
  exit_ts INTEGER,
  exit_day TEXT,
  exit_price INTEGER,
  exit_bucket_s INTEGER,
  exit_threshold REAL,
  exit_reason TEXT,
  PRIMARY KEY (variant, masked, trade_no)
);
--> statement-breakpoint
CREATE TABLE strategy_tick_checkpoint (
  id INTEGER PRIMARY KEY,
  last_day TEXT,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
