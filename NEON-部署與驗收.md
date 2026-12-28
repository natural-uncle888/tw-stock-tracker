# 台股損益管理｜Neon Rev3 雲端資料庫部署與驗收

本版由 UI Rev2 延伸，保留原本頁面、彈窗、損益計算、庫存邏輯、JSON 與 Google Drive 備份。採 Google 登入、每個帳號獨立資料、Neon 自動同步；舊本機模式保留作為相容與首次移轉入口。

## 1. Neon 建立資料庫

1. 在 Neon 建立或選擇要供此網站使用的 PostgreSQL 專案及資料庫。
2. 在該專案的 **SQL Editor** 貼上 `database/neon-schema.sql` 內容並執行。
3. 確認 5 張 `stock_tracker_*` 資料表存在。SQL 使用 `IF NOT EXISTS`，可重複執行，不會刪除現有資料。
4. 在 Neon 的 Connect 頁面複製 **Pooled connection string**（一般 hostname 包含 `-pooler`）。保留 URL 中的 SSL 參數。不將連線字串寫入任何前端檔、GitHub 或聊天訊息。

## 2. Google Cloud 登入設定

- 使用網站 OAuth 2.0 **Web application Client ID**。若原本 Google Drive 備份的 Web Client ID 可正常使用，可在同一應用中使用它。
- 在 Google Cloud 為該 Web Client ID 的 Authorized JavaScript origins 加入正式站點的完整來源，例如 `https://你的網站.netlify.app`（不要加路徑或尾端斜線）。如使用自訂網域，亦加入該來源。
- 若 OAuth 同意畫面處於測試狀態，Google 帳號需屬於允許的測試使用者；正式開放設定依 Google Cloud 狀態辦理。
- Neon 登入只使用 Google ID Token，後端驗證簽章、audience 及效期並取用 Google sub 來定位資料。**不需要 Google Client Secret**。本機密碼只屬舊本機模式；Google Drive 備份仍為獨立的 Google OAuth 授權流程。

## 3. Netlify 設定

在原站 Site configuration → Environment variables（或目前介面對應位置）新增：

| 變數 | 值 | 用途 |
| --- | --- | --- |
| `DATABASE_URL` | Neon pooled connection string | Netlify Functions 連線：私密，勿公開 |
| `GOOGLE_CLIENT_ID` | Web OAuth Client ID（結尾 .apps.googleusercontent.com） | 後端驗證 Google 登入憑證 |

- 原本網站內建的 Google Drive OAuth Client ID 不變；如果你選擇新 Google Client ID 給 Neon，Google Drive 仍使用原先的設定。
- 環境變數需可供 Functions 執行環境使用，修改後重新部署。
- 解壓部署 ZIP 到原 GitHub 專案根目錄，保留 `netlify.toml`、`package.json`、`package-lock.json`、`netlify/`、`database/`。本版使用 GitHub → Netlify build。
- Build command: `npm run build`；Publish directory: `dist`；Functions directory: `netlify/functions`。已寫入 netlify.toml，Node.js 22，安裝 npm 依賴後建置公開頁面。
- **不要直接拖曳純靜態檔到 Netlify Drop**：那種方式不會替本版建置並部署後端 Functions。
- 使用原網站網域部署，避免舊 LocalStorage 因網址不同無法讀取。PWA service worker 會更新，若仍看到舊介面，連線後重新整理。

## 4. 舊資料移轉（重要）

1. 先在目前資料最完整的裝置，用舊版或 Rev3 舊本機模式下載一份 JSON，另存安全處。不要先清除瀏覽器資料。
2. 部署好後，在原站選「已有本機帳本？登入／移轉舊資料」，使用原本的本機帳號密碼進入。如舊版未啟用本機保護，可能會直接顯示舊本機帳本。
3. 進入後，按頂端「連接 Neon」或「系統設定 → Neon 雲端帳本」，Google 登入指定帳號。
4. 如該 Google 帳號的 Neon 尚無資料，系統會列出目前交易／資金／帳本筆數。確認「匯入並啟用同步」才將舊資料送入 Neon。原本本機資料**保留不刪除**。
5. 若該 Google 帳號已存在雲端資料，不會自動將舊資料覆蓋或合併到 Neon。先核對完整資料與目前版本，有需要才以原有 JSON 還原操作明確處理。
6. 在手機開啟同一網站，使用相同 Google 帳號登入即可取得雲端資料；無須從 Google Drive 手動回復，也不須重新建立交易。
7. 如使用舊本機模式新增交易，不會自動進入 Neon；日常請確認頂端顯示「Neon 雲端帳本」。

## 5. 資料庫架構

| 表 | 職責 |
| --- | --- |
| stock_tracker_users | Google sub 與內部 UUID；相同 Google 帳號對應相同 owner |
| stock_tracker_sessions | 雜湊後的登入工作階段識別與期限（14 天） |
| stock_tracker_heads | 每個帳號當前版本、架構版本及更新時間 |
| stock_tracker_sections | 以 owner_id + section 區分的 12 個業務 JSONB 分區 |
| stock_tracker_versions | 最近 30 個被取代的完整版本，可由網頁下載 JSON |

業務分區為交易、資金流水、獲利調整、舊資料校正、除權息與增資、投資帳本、費率、自訂股票、股票名稱、交易分類、個股族群及族群主檔。這是 PostgreSQL JSONB 分區模型，而非每一筆交易各自拆成正規化 SQL 列；優點是保留既有 Schema v7 及較複雜的原始批次資料。

Neon 是已啟用同步的帳號的正式雲端資料來源。為兼容離線編輯和避免網路失敗遺失資料，瀏覽器保留以帳號 UUID 區隔的本機工作快取；快取**未加密**，請使用可信任的裝置及瀏覽器。Google 登出後雲端 API 工作階段會撤銷，本機復原快取保留，不提供未驗證的線上帳號資料介面。

即時股價、K 線、籌碼及風險行情快取、目前選中的帳本與操作排列等偏好不寫入 Neon，仍由各裝置本機管理，避免公共行情消耗資料庫。新裝置若需要可更新股價。

## 6. 自動同步與衝突

- 本機資料沿用既有立即儲存及 650ms 防抖。啟用 Neon 後，業務資料變更約 1.8 秒防抖後檢查並同步（實際時間受網路影響）。
- 開啟、前景視窗在線時每 90 秒檢查雲端；切回頁面或恢復連線亦會檢查。沒有業務變更不寫入新版本。
- 雲端存檔使用 PostgreSQL 事務及 revision 比對。同時變更導致版本不同時停止自動覆蓋，由使用者選擇「建立救援並載入雲端」或「以此裝置更新雲端」。每次有效更新先保留舊版本。
- 目前不是逐筆交易協同編輯或 CRDT 自動合併；不同裝置各自新增交易衝突時，先下載兩邊 JSON 再人工核對，不要直接覆蓋。
- 已驗證且仍開著的網站可在離線時繼續本機編輯；重新開啟雲端模式需能驗證 Google 工作階段後才會顯示帳本。長期離線或共用電腦使用請先下載備份。
- 歷史版本自動保留上限 30 個被取代版本，不取代長期 Google Drive 或本機備份。
- 本版本不承諾無限免費；可依 Neon 套餐限制及真實帳本大小檢視用量。

## 7. 驗收清單

- [ ] SQL Editor 執行完成、確認 Netlify 兩個變數沒有空白。
- [ ] 桌機 Google 登入；原帳本先備份後移轉。
- [ ] 資料筆數、資金流、股利、期初資產與舊版核對無誤。
- [ ] 手機同 Google 帳號登入，確認同一份交易及資金流。
- [ ] 在其中一台測試新增一筆可辨識的交易，另一台等待 90 秒或按「立即同步」，確認出現；之後刪除測試紀錄。
- [ ] 不同 Google 帳號登入，確認沒有其他帳號交易。
- [ ] 兩台裝置故意在相同版本分別修改，確認出現衝突提示，不會靜默覆蓋。
- [ ] 暫時斷網（保持已登入頁面）、做測試編輯再恢復，確認同步狀態及版本。
- [ ] JSON、Google Drive 備份與 Neon 歷史下載；確認返回舊本機帳本仍保留舊資料。

本版已通過 JavaScript 語法、完整 Vue 模板編譯、8 項 API 與前端資料隔離／同步模擬測試、npm 依賴安裝及建置。另使用 PGlite PostgreSQL 相容引擎實際執行 SQL 兩次，驗證寫入、讀取、版本衝突、帳號隔離與 30 版歷史保留。尚未使用使用者的正式 Neon URL 或實際 Google 帳號部署驗收，請依步驟驗收正式站。
