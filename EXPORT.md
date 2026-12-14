# EXPORT — 還原說明

匯出日期：2026-12-14（Asia/Taipei）
來源介面：台指期 Tradovate 看盤介面（Muse TypeScript web artifact，
slug `tai-zhi-qi-tradovate-kan-pan-jie-mian`，platformVersion 33）
版本：策略一／二切換 ＋ ER 遮罩 ＋ 策略二組合遮罩（ER＋CHOP＋重疊，
預設單 ER）＋ MAXMA／MINMA ＋ VWAP ＋
ER／CHOP／量比／TTM Squeeze／重疊率指標 ＋ 逐 tick 預算

## 資料庫：base64 分片隨 push 上傳

完整 DB dump（`database.sql.gz`，`sqlite3 .dump | gzip -9`，同 m1 格式）
為 49,166,172 bytes，binary 無法直接以 push-files 上傳（≤16MiB UTF-8），
因此 base64 編碼（`base64 -w 76`）後切成 17 片文字檔隨 repo 上傳
（每片 ≤4MB，較大分片曾被 push 伺服器以 HTTP 413 拒絕）：

- `data/database.sql.gz.b64.part01` ～ `part16`：各 4,000,000 bytes
- `data/database.sql.gz.b64.part17`：2,417,461 bytes
- `database.sql.gz` SHA256：
  `6126f4ea3462c6c08e6a76536b3c50e5177b075a79145e091117f826d4e9590e`
- 每片大小與 SHA256 見 `data/manifest.json` 的 `database.parts`。

### 還原資料庫（分片）

```bash
# 在 repo 根目錄執行
cat data/database.sql.gz.b64.part* | base64 -d > database.sql.gz
sha256sum database.sql.gz
# 應為 6126f4ea3462c6c08e6a76536b3c50e5177b075a79145e091117f826d4e9590e
gunzip -c database.sql.gz | sqlite3 app.db
sqlite3 app.db "SELECT count(*) FROM bars_1d;"              # 應為 3906
sqlite3 app.db "SELECT count(*) FROM strategy_tick_trades;" # 應為 1270
sqlite3 app.db "SELECT last_day FROM strategy_tick_checkpoint;" # 應為 2026-12-11
```

將產生的 `app.db` 放到還原環境的 artifact 資料目錄即可。
快照以 `VACUUM INTO` 取得，`PRAGMA integrity_check` 為 ok，
列數與下方表格一致；分片串接解碼後的 SHA256 已驗證與上相同。

### 替代方式：由 Drive 重建

不用分片時也可呼叫 server action `importData` 由公開 Drive 資料夾
TaifexRPT（root folder id `1mLvxQdqEQUty9EOeUQ33BoQcqxToM-SE`，寫在
`code/server/src/actions.ts` 的 `ROOT_FOLDER_ID`，免憑證）重新下載解析
每日 `Daily_YYYY_MM_DD.zip` 彙整 K 棒；可分批續跑（`budgetMs`/`maxFiles`），
全期約 2.5GB、Drive 聚合約 2.2MB/s，約需 20 分鐘以上。
非交易日假檔（<1KB、非 PK zip）自動標記 fake 跳過；
2019 年 1～5 月 zip 內為 .csv 亦可解析。
K 棒重建後，呼叫 `precomputeStrategyTicks` 分批續跑即可重建五組
逐 tick 預算（檢查點續跑，不需一次跑完）。

## 資料表與列數（2026-12-14 匯出時實測）

| 表 | 列數 | 說明 |
| --- | ---: | --- |
| catalog | 4,794 | 每日檔案目錄（imported 3,906／fake 886／failed 2／pending 0） |
| bars_1d | 3,906 | 日K，2011-01-03 ～ 2026-12-11 |
| bars_60m | 52,231 | 60分K |
| bars_5m | 625,930 | 5分K |
| bars_1m | 3,082,063 | 1分K |
| strategy_tick_trades | 1,270 | 五組逐 tick 預算交易（策略一／二 × ER 遮罩關／開，加策略二組合遮罩 masked=2；含 2 筆未平倉） |
| strategy_tick_checkpoint | 1 | 預算續跑檢查點（last_day 2026-12-11） |

最新交易日 2026-12-11：合約 202612、開 39,017、高 39,433、低 36,480、
收 36,554、前收 38,930、量 139,087。

K 棒主鍵 `s = epochDay(trading_day) * 1140 + session minute offset`
（夜盤 0–839、日盤 840–1139；夜盤歸屬次一交易日）。價格為指數點數
整數；量 = 成交數量(B+S)/2。近月 = 檔案中 ≥ 交易月份的最小 plain
到期月（排除價差列）；未調整連續合約，換月跳空保留，合約月份存每根 K。

策略預算：`variant` 1=策略一（狀態觸發）／2=策略二（穿越觸發），
`masked` 1=ER 遮罩（前一交易日日K ER20 > 0.2 才進場、只做多、
進場後照原規則出場，`entry_er` 記錄進場時前日 ER20），
`masked` 2=組合遮罩（僅策略二：前一交易日 ER20 > 0.2 且 CHOP14 < 50
且近 5 根重疊率 < 0.6 才進場，`entry_er`／`entry_chop`／
`entry_overlap` 記錄進場時前日三值；介面預設單 ER），
未平倉列 `exit_*` 為 NULL。站上／跌破以 TICK 判定，非收盤價。

Schema 見 `data/schema.sql`；原始 migrations 在 `code/drizzle/`
（0001 範本表、0002 catalog + 四張 K 棒表、0003 策略逐 tick 預算表、
0004 ER 遮罩 `entry_er` 欄、0005 組合遮罩 `entry_chop`／
`entry_overlap` 欄）。

## 還原 code

1. 將 `code/` 內容放回 Muse TypeScript web artifact 目錄
   （`client/`、`server/`、`drizzle/`、`package.json`、`space.json` 等）。
2. 依 `code/package.json` 安裝相依（React 19、TanStack Query、
   Drizzle ORM、Recharts、Zod、Tailwind 4；`@hatch/space-sdk` 為
   Muse runtime 套件）。
3. 建置 artifact；依上節分片還原 `app.db` 放入資料目錄
   （或首次開啟後呼叫 `importData` 由 Drive 重建，再以
   `precomputeStrategyTicks` 續跑預算）。`importData` 參數：
   `{budgetMs, maxFiles, refreshCatalog}`，全量重建可用
   `budgetMs: 480000, maxFiles: 5000, refreshCatalog: true`
   反覆呼叫直到 catalog pending = 0。
4. 驗證：`getStatus` 應回覆蓋 2011-01-03～2026-12-11、3,906 交易日與
   上表列數；2026-12-11 日K MA5 38,415／MA10 39,875／MA20 39,765；
   `bun test` 117 項全過。

## 排程（還原時需重新註冊，排程本身不在 repo 內）

- id：`tx-taifex-daily-import`，每日 07:56 Asia/Taipei，
  space_action `importData`
  args `{ "budgetMs": 480000, "maxFiles": 5000, "refreshCatalog": true }`；
  重掃當年與前一年 Drive 資料夾、匯入新交易日、續跑未完成
  backfill 與 failed 重試；靜默執行，失敗留在 run history。
- id：`tx-strategy-tick-precompute`，每 10 分鐘，
  space_action `precomputeStrategyTicks`；續跑五組逐 tick 預算
  至最新交易日（新交易日匯入後自動延伸，不重算歷史）。

## 未包含項目

- `app.db` 本體與未編碼的 `database.sql.gz`（binary；已以 base64 分片包含，見上）
- `node_modules/`、建置產物（`client/dist/`、`.space-build/`）、
  icon 圖片（binary）、audit 截圖
- 任何密鑰／憑證：原始碼不含 token；Drive 資料夾為公開讀取。
  匯出前已掃描 secret 樣式（api key／token／password／private key），無命中。
