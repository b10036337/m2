# EXPORT — 還原說明

匯出日期：2026-12-14（Asia/Taipei）
來源介面：台指期 Tradovate 看盤介面（Muse TypeScript web artifact，
slug `tai-zhi-qi-tradovate-kan-pan-jie-mian`，platformVersion 33）
版本：skpplus01/m1 v24 ＋ 策略一遮罩過濾 ＋ MAX(MA5,MA10)／MIN(MA5,MA10)

## ⚠️ 資料庫未隨 push 上傳

`app.db` 約 250MB，gzip dump 約 49MB 且為 binary，超過 GitHub
push-files 限制（單次快照 ≤16MiB、僅 UTF-8 文字、無 binary），
因此本次 push **不含資料庫本體**，不要把本 repo 當成資料已備份。
`data/` 只放 `schema.sql`（最終 schema）與 `manifest.json`（覆蓋與列數）。

還原資料二選一：

1. **由 Drive 重建（建議，程式已內建）**：還原 code 後呼叫 server action
   `importData`，它會掃描公開 Drive 資料夾 TaifexRPT
   （root folder id `1mLvxQdqEQUty9EOeUQ33BoQcqxToM-SE`，寫在
   `code/server/src/actions.ts` 的 `ROOT_FOLDER_ID`，公開資料夾、免憑證），
   下載每日 `Daily_YYYY_MM_DD.zip`，解析 TX 近月逐筆成交並彙整
   1分/5分/60分/日K 寫入資料庫。可分批續跑（`budgetMs`/`maxFiles`），
   新到舊匯入；全期約 2.5GB、Drive 聚合約 2.2MB/s，約需 20 分鐘以上，
   介面開啟時會自動續跑並顯示進度。非交易日假檔（<1KB、非 PK zip）
   自動標記 fake 跳過。
2. **另行傳輸 app.db**：由原環境複製 `app.db`（SQLite）到還原環境的
   artifact 資料目錄，列數應與下方 manifest 一致。

## 資料表與列數（2026-12-14 getStatus 實測）

| 表 | 列數 | 說明 |
| --- | ---: | --- |
| catalog | 4,793 | 每日檔案目錄（imported 3,906／fake 885／failed 2／pending 0） |
| bars_1d | 3,906 | 日K，2011-01-03 ～ 2026-12-11 |
| bars_60m | 52,231 | 60分K |
| bars_5m | 625,930 | 5分K |
| bars_1m | 3,082,063 | 1分K |

最新交易日 2026-12-11：合約 202612、收 36,554、前收 38,930、量 139,087。

K 棒主鍵 `s = epochDay(trading_day) * 1140 + session minute offset`
（夜盤 0–839、日盤 840–1139；夜盤歸屬次一交易日）。價格為指數點數
整數；量 = 成交數量(B+S)/2。近月 = 檔案中 ≥ 交易月份的最小 plain
到期月（排除價差列）；未調整連續合約，換月跳空保留，合約月份存每根 K。

Schema 見 `data/schema.sql`；原始 migrations 在 `code/drizzle/`
（0001 為範本表、0002 換成 catalog + 四張 K 棒表）。

## 還原 code

1. 將 `code/` 內容放回 Muse TypeScript web artifact 目錄
   （`client/`、`server/`、`drizzle/`、`package.json`、`space.json` 等）。
2. 依 `code/package.json` 安裝相依（React 19、TanStack Query、
   Drizzle ORM、Recharts、Zod、Tailwind 4；`@hatch/space-sdk` 為
   Muse runtime 套件）。
3. 建置 artifact；首次開啟後呼叫 `importData` 重建資料（或放入既有
   `app.db`）。`importData` 參數：`{budgetMs, maxFiles, refreshCatalog}`，
   全量重建可用 `budgetMs: 480000, maxFiles: 5000, refreshCatalog: true`
   反覆呼叫直到 catalog pending = 0。
4. 驗證：`getStatus` 應回覆蓋 2011-01-03～2026-12-11、3,906 交易日與
   上表列數；2026-12-11 日K MA5 38,415／MA10 39,875／MA20 39,765；
   `bun test` 70 項全過。

## 每日補資料排程

原環境排程（還原時需重新註冊，排程本身不在 repo 內）：

- id：`tx-taifex-daily-import`
- 時間：每日 07:56 Asia/Taipei
- 動作：space_action `importData`
  args `{ "budgetMs": 480000, "maxFiles": 5000, "refreshCatalog": true }`
- 效果：重掃當年與前一年 Drive 資料夾、匯入新交易日、續跑未完成
  backfill 與 failed 重試；靜默執行，失敗留在 run history。

## 未包含項目

- `app.db`／資料庫 dump（見上，binary 且過大）
- `node_modules/`、建置產物（`client/dist/`、`.space-build/`）、
  icon 圖片（binary）、audit 截圖
- 任何密鑰／憑證：原始碼不含 token；Drive 資料夾為公開讀取。
  匯出前已掃描 secret 樣式（api key／token／password／private key），無命中。
