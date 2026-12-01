# AUREX PRO — OANDA v20 + Railway PostgreSQL Edition

Instant live market data and real demo/live trade execution via **OANDA v20 REST API** (no 3-day app approval needed).

## Quick Setup (3 Minutes)
1. Open a free **OANDA Practice (Demo)** account at https://www.oanda.com.
2. Go to **Manage API Access → Generate** to get your **Personal Access Token**, and copy your **Account ID** (format: `101-004-XXXXXXX-001`).
3. Replace `server.js`, `package.json`, `schema.sql`, and `public/index.html` in your private GitHub repo (`M7HZ/aurex-pro`).
4. In Railway → **`aurex-pro`** → **Variables → Raw Editor**, add:
   ```env
   OANDA_ENV=practice
   OANDA_API_TOKEN=PASTE_YOUR_TOKEN
   OANDA_ACCOUNT_ID=PASTE_YOUR_ACCOUNT_ID
   ```
5. Tap **Update Variables**. Railway redeploys automatically—open your URL, unlock with your `APP_PASSWORD`, and you're trading live on OANDA Practice!
