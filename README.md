# 2026 總統盃無人機競賽 NFC 隊伍報到系統

前端是純靜態檔，放在 GitHub Pages；報到資料存在 Cloudflare Workers + D1。前端不需要編譯，也不需要安裝套件。

- 架構、資料表、API、驗收清單：見 [設計說明.md](設計說明.md)
- **選手姓名、登入碼、密鑰都不可放進這個 repo。** `data/teams.json` 是不含姓名的公開版，完整名單由管理員登入後匯入。

## 一、先上線試用（單機模式）

網址：<https://alexcvig-dotcom.github.io/president-cup-nfc-checkin/>（repo 公開並啟用 Pages 後生效）

1. Settings → General → 最下方 Danger Zone → Change repository visibility → 改為 Public。
2. Settings → Pages，Source 選 Deploy from a branch，Branch 選 `main`、資料夾選 `/ (root)`，按 Save。
3. 等一兩分鐘，開啟上面的網址。
4. 輸入站別與姓名進入，在「設定」匯入 `teams.full.json`。

單機模式的資料只存在那台裝置，適合彩排與測讀卡機，不能多站同步。

## 二、接上後端（正式比賽）

需要一台裝有 Node.js 的電腦和 Cloudflare 帳號，在 `worker` 資料夾執行：

```bash
npx wrangler login
npx wrangler d1 create nfc-checkin
```

把畫面顯示的 `database_id` 填進 `wrangler.toml`（`ALLOWED_ORIGIN` 已設為 `https://alexcvig-dotcom.github.io`）。接著執行：

```bash
npx wrangler d1 execute nfc-checkin --remote --file schema.sql
npx wrangler deploy
npx wrangler secret put SESSION_SECRET
npx wrangler secret put ADMIN_CODE
```

- `SESSION_SECRET`：至少 16 字的長亂數。日後更換，所有人的登入碼都會失效，須重新建立操作員。
- `ADMIN_CODE`：主管理員登入碼，至少 16 字，請用密碼產生器。

最後把 `deploy` 顯示的網址填進 `config.js` 的 `API_BASE`，重新上傳這個檔案。

## 三、開場前設定

1. 用 `ADMIN_CODE` 登入 →「設定」匯入 `teams.full.json`，應顯示 18 隊、41 人、47 個參賽名額。
2. 在「操作員」替每個崗位建立帳號。登入碼只顯示一次。
3. 每台 USB 讀卡機都到「讀卡測試與校正」測一次。
4. 到「綁定」逐一發手環，綁完會自動跳到下一位。
5. 列印 QR 備援卡。
6. 每台裝置在有網路時登入一次，並停留約一分鐘，讓名單與隊照存進本機。

## 更新程式

修改前端檔案後，把 `sw.js` 第一行的 `nfc26-v1` 改成 `nfc26-v2`，裝置才會清掉舊快取。
