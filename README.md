# AUREX PRO — Live Twelve Data + Zero-Commission Realistic Broker Engine

## Execution Model
- **Zero Commission** (Standard Account pricing)
- **Dynamic Session Spread**: Tighter during London/NY overlap, wider during Asian/rollover hours.
- **Realistic Fill Timing & Slippage**: 120–280ms execution latency + realistic market slippage (logged per trade in PostgreSQL).
- **Real Bid/Ask Fills & Auto SL/TP**: BUY opens at Ask + slip / closes at Bid − slip; SELL opens at Bid − slip / closes at Ask + slip.

## Update on GitHub + Railway
1. Upload `server.js`, `package.json`, and `schema.sql` to the root of `M7HZ/aurex-pro`, and `index.html` into `public/`.
2. In Railway → `aurex-pro` → **Variables**, add:
   `TWELVEDATA_API_KEY` = *(your key from https://twelvedata.com)*
