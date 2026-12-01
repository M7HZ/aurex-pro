# AUREX PRO — Railway Production Deployment

Pre-configured with `railway.json`, auto-migrating PostgreSQL (`schema.sql`), timing-safe private login (`HttpOnly` cookie), PWA mobile install (`manifest.json`), and a sleep-friendly IC Markets cTrader Open API bridge.

## Deploy on Railway in 5 Steps (Free Plan)

1. **Upload to a Private GitHub Repo**: Unzip this folder and push all files to a new **Private** GitHub repository.
2. **Create Railway Project**: Sign in at https://railway.com with GitHub → **New Project → Deploy from GitHub repo** → choose your repo.
3. **Add PostgreSQL**: On the same Railway project canvas, click **+ New → Database → PostgreSQL**.
4. **Set Variables** (click your Node service → **Variables**):
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`
   - `APP_PASSWORD` = your strong private passcode
   - `SESSION_SECRET` = any random 32+ character string
   - `NODE_ENV` = `production`
   - `CTRADER_ALWAYS_ON` = `false` *(keeps Free plan at $0/mo by sleeping when idle; set `true` on Hobby plan for 24/7)*
   - *(When ready for IC Markets)* `CTRADER_ENV=demo`, `CTRADER_CLIENT_ID`, `CTRADER_CLIENT_SECRET`, `CTRADER_ACCESS_TOKEN`, `CTRADER_ACCOUNT_ID`
5. **Generate Your Domain**: Open your Node service → **Settings → Networking → Generate Domain**. Open your HTTPS URL on your phone, sign in with `APP_PASSWORD`, and tap **Add to Home Screen**.
