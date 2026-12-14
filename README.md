# 台指期 Tradovate 看盤介面（m2 匯出）

匯出日期：2026-12-14（Asia/Taipei）
版本現況：策略一／二切換 ＋ ER 遮罩 ＋ 策略二組合遮罩（ER＋CHOP＋重疊）＋
MAXMA／MINMA ＋ VWAP ＋
ER／CHOP／量比／TTM Squeeze／重疊率指標 ＋ 逐 tick 預算

台指期（TX）近月連續合約看盤與逐筆回測介面。資料來自使用者提供的公開
Google Drive 資料夾 TaifexRPT（每日 `Daily_YYYY_MM_DD.zip` 逐筆成交檔），
伺服器端下載解析後彙整為日K／60分／5分／1分 K 棒存入 SQLite；
逐筆回測與策略預算按日即時下載解析 tick，不預存全期 tick。

> 資料庫完整 dump（`database.sql.gz`，49,166,172 bytes，
> SHA256 `6126f4ea…e9590e`）以 base64 切成 17 片
> `data/database.sql.gz.b64.part01`～`part17` 隨 repo 上傳。
> 還原：`cat data/database.sql.gz.b64.part* | base64 -d > database.sql.gz`
> 後驗證 SHA256 再匯入 SQLite，詳見 [EXPORT.md](EXPORT.md)。

## 功能現況

- 看盤模式／回測（重播）模式切換；回測逐 tick 播放，可設日期區間、
  速度、單步、跳轉，不顯示未來 K 棒／交易。
- 時間刻度：日K、60分、5分、1分；Tradovate 式拖曳／縮放／十字線，
  縮放後價格範圍自動貼合可視 K 棒。
- 指標（各自獨立開關、預設關閉）：MA5、MA10、MA20、
  MAX(MA5,MA10,MA20)、MIN(MA5,MA10,MA20)（MAXMA／MINMA）、
  MAX(MA5,MA10)（洋紅點線）、MIN(MA5,MA10)（萊姆綠點線）、
  MAXMA／MINMA 比值副圖、VWAP、布林(20,2)、VuManChu Swing、
  KD(9,3,3)、RSI(14)、MACD(12,26,9)、分型（頂/底）、
  日K分型遮罩（底粉紅／頂粉綠）、日K星號分型遮罩、
  ER20 效率比（副圖＋0.2 門檻線，ER≤0.2 盤整區在 K 棒主圖
  全高灰色背景遮罩）、CHOP(14)（門檻 50，61.8／38.2 參考線）、
  量比（Volume Dry-up，<0.7 量縮標記）、TTM Squeeze 標記、
  重疊 K 棒率（近 5 根，0.6 門檻）。形成中 K 棒即時更新尾端值。
- 策略一（狀態觸發，只做多）：TICK > MAX(MA5,MA10,MA20) 買入 1 口、
  TICK < MIN(MA5,MA10,MA20) 平倉（tick 觸發，等號不觸發）。
- 策略二（穿越觸發，只做多）：前一 tick < MIN 且當 tick > MIN 才買入、
  前一 tick > MAX 且當 tick < MAX 才平倉；區間內續抱，
  平倉後不立即買回。介面可切換策略一／二（預設策略一）。
- ER 遮罩（策略遮罩，可開關對照）：前一交易日日K ER20 > 0.2
  才允許進場、只做多（不再粉綠放空）；進場後照原策略規則出場，
  ER 跌回 0.2 以下不另行強制出場。
- 組合遮罩（策略二可選遮罩，預設維持單 ER）：前一交易日日K
  ER20 > 0.2 且 CHOP14 < 50 且近 5 根 K 棒重疊率 < 0.6
  （重疊率＝相鄰 K 棒重疊高低幅除以自身高低幅）才允許進場、
  只做多；進場後照策略二原規則出場。
- 一般模式日K標記／清單／統計／績效曲線使用伺服器端逐 tick 預算
  （策略一／二 × ER 遮罩關／開四組，加策略二組合遮罩共五組，
  站上／跌破以 TICK 判定，
  非收盤價模擬）；60／5／1 分K維持收盤模擬並標示。
  預算每 10 分鐘排程續跑至最新交易日，開啟頁面只顯示進度。
- 交易清單、績效統計、K 棒圖下方盯市累積績效副圖（共用時間軸、
  持倉逐根盯市、空手水平）、圖上 B/S 標記。

## 五組逐 tick 預算統計（2011～2026-12-11，未扣費稅）

| 組合 | 已平倉 | 勝率 | 淨點數 | 未平倉 |
| --- | ---: | ---: | ---: | --- |
| 策略一＋ER 遮罩 | 196 | 37.2% | +24,285 | 無 |
| 策略一無遮罩 | 403 | 29.0% | +26,278 | 無 |
| 策略二＋ER 遮罩 | 190 | 79.5% | +13,686 | 2026-12-11 買入 39,017 |
| 策略二無遮罩 | 399 | 79.2% | +5,817 | 2026-12-07 買入 40,437 |
| 策略二＋組合遮罩 | 80 | 77.5% | +13,997 | 無（已實現回撤 1,684） |

## 資料現況（2026-12-14 匯出時實測）

- 覆蓋：2011-01-03 ～ 2026-12-11，共 3,906 個交易日
- K 棒列數：日K 3,906、60分 52,231、5分 625,930、1分 3,082,063
- 策略預算：`strategy_tick_trades` 1,270 列（五組合計，含 2 筆未平倉），
  檢查點已算至 2026-12-11
- catalog：總計 4,794（imported 3,906、fake 非交易日假檔 886、failed 2、pending 0）
- 最新：2026-12-11，合約 202612，收 36,554，量 139,087
- 每日 07:56（Asia/Taipei）排程自動補新交易日；
  每 10 分鐘排程續跑逐 tick 預算（見 EXPORT.md）

## 目錄結構

```
code/          完整原始碼（28 檔：client/ server/ drizzle/ 設定檔 DATA-PLAN.md）
data/
  schema.sql       資料庫最終 schema（catalog + 四張 K 棒表 + 策略預算兩表）
  manifest.json    資料覆蓋、列數、五組預算統計、來源、dump 大小/SHA256 與分片清單
  database.sql.gz.b64.part01..17   完整 DB dump 的 base64 分片
README.md      本檔（規格與現況）
EXPORT.md      還原說明
SHA256SUMS     全部檔案 SHA256（不含 SHA256SUMS 本身）
```

原始碼為 Muse TypeScript web artifact 結構：React client
（`code/client/src/`：`App.tsx`、`chart.tsx`、`api.ts`、`main.tsx`、
`theme.css`、`chart.test.ts`）、server（`code/server/src/`：
`actions.ts` 含 `getStatus`、`importData`、`getBars`、`getBarsAfter`、
`getRangeInfo`、`getBacktestInfo`、`getDayTicks`、
`getStrategyTickTrades`、`precomputeStrategyTicks`；
`indicators.ts`、`strategy.ts` 與各自單元測試、`schema.ts`）、
Drizzle migrations（`code/drizzle/` 0001～0005）。
設計與資料處理細節見 `code/DATA-PLAN.md`。

## 驗證參考值

- 2026-12-11 日K：MA5 38,415、MA10 39,875、MA20 39,765；
  MAX(MA5,MA10) 39,875、MIN(MA5,MA10) 38,415
- 單元測試：`bun test`（共 117 項全過）
