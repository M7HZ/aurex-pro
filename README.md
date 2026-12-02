# AUREX PRO v7 — MT5 MetaApi & Twelve Data Scalp Terminal

## Railway Deployment
1. Push all files in this folder to your GitHub repository connected to Railway.
2. Ensure Railway Variables include:
   - `APP_PASSWORD` (default `AUREX2026`)
   - `TWELVEDATA_API_KEY` (for real-time 6-pair WebSocket & candles)
   - `DATABASE_URL` (auto-linked from Railway PostgreSQL)
   - Optional: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`
   - Optional (or configure inside the **AI Auto** UI): `METAAPI_TOKEN`, `METAAPI_ACCOUNT_ID`, `METAAPI_REGION` (`london`, `new-york`, `singapore`, `vint-hill`)
3. Open your Railway URL, unlock the terminal, and go to **AI Auto** to connect MetaApi MT5 and enable 24/7 automation.
