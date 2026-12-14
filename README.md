# 台指期 Tradovate 看盤介面（m2 匯出）

匯出日期：2026-12-14（Asia/Taipei）
版本現況：skpplus01/m1 v24 還原版 ＋ 策略一遮罩過濾 ＋ MAX(MA5,MA10)／MIN(MA5,MA10) 兩線指標

台指期（TX）近月連續合約看盤與逐筆回測介面。資料來自使用者提供的公開
Google Drive 資料夾 TaifexRPT（每日 `Daily_YYYY_MM_DD.zip` 逐筆成交檔），
伺服器端下載解析後彙整為日K／60分／5分／1分 K 棒存入 SQLite；
逐筆回測時按日即時下載解析 tick，不預存全期 tick。

> 資料庫完整 dump（`database.sql.gz`，49,124,987 bytes，
> SHA256 `45197ded…b32a7ec`）以 base64 切成 17 片
> `data/database.sql.gz.b64.part01`～`part17` 隨 repo 上傳。
> 還原：`cat data/database.sql.gz.b64.part* | base64 -d > database.sql.gz`
> 後驗證 SHA256 再匯入 SQLite，詳見 [EXPORT.md](EXPORT.md)。

## 功能現況

- 看盤模式／回測（重播）模式切換；回測逐 tick 播放，可設日期區間、
  速度、單步、跳轉，不顯示未來 K 棒／交易。
- 時間刻度：日K、60分、5分、1分；Tradovate 式拖曳／縮放／十字線，
  縮放後價格範圍自動貼合可視 K 棒。
- 指標（各自獨立開關、預設關閉）：MA5、MA10、MA20、
  MAX(MA5,MA10,MA20)、MIN(MA5,MA10,MA20)、
  MAX(MA5,MA10)（洋紅點線）、MIN(MA5,MA10)（萊姆綠點線）、
  布林(20,2)、VuManChu Swing、KD(9,3,3)、RSI(14)、MACD(12,26,9)、
  分型（頂/底）、日K分型遮罩（底粉紅／頂粉綠）、日K星號分型遮罩。
- 策略一：TICK > MAX(MA5,MA10,MA20) 買入 1 口、TICK < MIN(MA5,MA10,MA20)
  平倉（只做多，tick 觸發，等號不觸發）。交易清單、績效統計、
  K 棒圖下方盯市累積績效副圖（共用時間軸、持倉逐根盯市、空手水平）、
  圖上 B/S 標記（置於進出場 K 棒中心）。
- 策略一遮罩過濾（預設開，可關閉對照原策略一）：粉紅區（日K底分型
  確認次日起）只做多、粉綠區（頂分型確認次日起）只做空（鏡像規則），
  無遮罩不交易，換色日第一筆 tick 強制平掉反方向持倉且該 tick 不反手；
  統計分開顯示粉紅區多單／粉綠區空單／合計。
- 分型為暫時極值狀態機（非纏論包含合併）：含往回找前H/前L 門檻、
  找不到放棄、相鄰同類分型範圍重疊合併、涵蓋量與星號記號；
  確認只用已收盤 K 棒，不重繪、無未來函數。

## 資料現況（2026-12-14 匯出時，getStatus 實測）

- 覆蓋：2011-01-03 ～ 2026-12-11，共 3,906 個交易日
- K 棒列數：日K 3,906、60分 52,231、5分 625,930、1分 3,082,063
- catalog：總計 4,793（imported 3,906、fake 非交易日假檔 885、failed 2、pending 0）
- 最新：2026-12-11，合約 202612，收 36,554，量 139,087
- 每日 07:56（Asia/Taipei）排程自動補新交易日（見 EXPORT.md）

## 目錄結構

```
code/          完整原始碼（client/ server/ drizzle/ 設定檔 DATA-PLAN.md）
data/
  schema.sql       資料庫最終 schema（catalog + 四張 K 棒表）
  manifest.json    資料覆蓋、列數、來源、dump 大小/SHA256 與分片清單
  database.sql.gz.b64.part01..17   完整 DB dump 的 base64 分片
README.md      本檔（規格與現況）
EXPORT.md      還原說明
SHA256SUMS     全部檔案 SHA256（不含 SHA256SUMS 本身）
```

原始碼為 Muse TypeScript web artifact 結構：React client
（`code/client/src/`，含 `indicators.ts`、`strategy.ts`、`chart.tsx`、
`App.tsx` 與單元測試）、server actions（`code/server/src/actions.ts`：
`getStatus`、`importData`、`getBars`、`getBarsAfter`、`getRangeInfo`、
`getBacktestInfo`、`getDayTicks`）、Drizzle schema 與 migrations
（`code/drizzle/`）。設計與資料處理細節見 `code/DATA-PLAN.md`。

## 驗證參考值

- 2026-12-11 日K：MA5 38,415、MA10 39,875、MA20 39,765；
  MAX(MA5,MA10) 39,875、MIN(MA5,MA10) 38,415
- 回測 2026-12-10～12-11 5分K（原策略一）：52 筆、勝率 21.2%、總損益 −262 點
- 單元測試：`bun test`（indicators + chart，共 70 項）
