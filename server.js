require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const { Pool } = require('pg');

const app = express();
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD || 'AUREX2026';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const COOKIE_NAME = 'aurex_session';
const TD_KEY = (process.env.TWELVEDATA_API_KEY || '').trim();
const HAS_TD = Boolean(TD_KEY);

// Standard Account Specs (Zero Commission, Realistic Dynamic Spread by Session)
const SPECS = {
  XAUUSD: { tdSymbol: 'XAU/USD', symbol: 'XAU/USD', digits: 2, pipSize: 0.1,    contractSize: 100,    baseSpread: 2.8, maxSlipPips: 0.5 },
  WTI:    { tdSymbol: 'WTI/USD', symbol: 'WTI/USD', digits: 3, pipSize: 0.01,   contractSize: 100,    baseSpread: 3.2, maxSlipPips: 0.5 },
  GBPUSD: { tdSymbol: 'GBP/USD', symbol: 'GBP/USD', digits: 5, pipSize: 0.0001, contractSize: 100000, baseSpread: 1.5, maxSlipPips: 0.4 },
  EURUSD: { tdSymbol: 'EUR/USD', symbol: 'EUR/USD', digits: 5, pipSize: 0.0001, contractSize: 100000, baseSpread: 1.1, maxSlipPips: 0.3 },
  BTCUSD: { tdSymbol: 'BTC/USD', symbol: 'BTC/USD', digits: 2, pipSize: 1.0,    contractSize: 1,      baseSpread: 24.0, maxSlipPips: 2.5 }
};

const TF_MAP = { '1m': '1min', '5m': '5min', '15m': '15min', '1h': '1h', '4h': '4h' };
const candleCache = new Map();
const quoteCache = { quotes: {} };

// Realistic session-based spread multiplier (tighter in London/NY overlap, wider in Asian/rollover)
function getSessionSpreadMultiplier() {
  const utcH = new Date().getUTCHours();
  if (utcH >= 12 && utcH < 16) return 0.92; // Prime London/NY overlap
  if (utcH >= 7 && utcH < 20) return 1.0;   // Normal London/NY
  if (utcH === 21 || utcH === 22) return 1.45; // Daily rollover widen
  return 1.18; // Asian session
}

function makeBidAsk(id, mid) {
  const s = SPECS[id];
  const jitter = 0.92 + Math.random() * 0.18;
  const spreadPips = Number((s.baseSpread * getSessionSpreadMultiplier() * jitter).toFixed(1));
  const half = (spreadPips * s.pipSize) / 2;
  return {
    mid: Number(mid),
    bid: Number((mid - half).toFixed(s.digits)),
    ask: Number((mid + half).toFixed(s.digits)),
    spreadPips,
    time: Date.now()
  };
}

function simulateExecutionMetrics(id, lots) {
  const s = SPECS[id];
  // Realistic broker fill latency: 120ms - 280ms
  const latencyMs = Math.round(120 + Math.random() * 160);
  // Realistic slippage: 0 to maxSlipPips (slightly higher on larger lots)
  const sizeFactor = Math.min(1.6, 1 + Number(lots) * 0.15);
  const slipPips = Number((Math.random() * s.maxSlipPips * sizeFactor).toFixed(2));
  return { latencyMs, slipPips, slipPrice: slipPips * s.pipSize };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchTwelveDataCandles(id, tf) {
  if (!HAS_TD) return null;
  const spec = SPECS[id];
  if (!spec) return null;
  const key = `${id}_${tf}`;
  const cached = candleCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < 60000) return cached.candles;

  const interval = TF_MAP[tf] || '15min';
  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(spec.tdSymbol)}&interval=${interval}&outputsize=140&apikey=${encodeURIComponent(TD_KEY)}`;
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.status === 'error' || !Array.isArray(data.values)) {
    return cached ? cached.candles : null;
  }

  const candles = data.values.slice().reverse().map(v => ({
    time: new Date(v.datetime.replace(' ', 'T') + 'Z').getTime(),
    open: Number(v.open),
    high: Number(v.high),
    low: Number(v.low),
    close: Number(v.close),
    volume: Number(v.volume || 150)
  }));
  if (candles.length > 0) {
    candleCache.set(key, { fetchedAt: Date.now(), candles });
    quoteCache.quotes[id] = makeBidAsk(id, candles[candles.length - 1].close);
  }
  return candles;
}

async function fetchTwelveDataLiveQuote(id) {
  if (!HAS_TD) return null;
  const spec = SPECS[id];
  if (!spec) return null;
  const existing = quoteCache.quotes[id];
  if (existing && Date.now() - existing.time < 15000) return existing;

  const url = `https://api.twelvedata.com/price?symbol=${encodeURIComponent(spec.tdSymbol)}&apikey=${encodeURIComponent(TD_KEY)}`;
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.price) {
    const q = makeBidAsk(id, Number(data.price));
    quoteCache.quotes[id] = q;
    return q;
  }
  return existing || null;
}

// --- Railway PostgreSQL Pool ---
function createPgPool() {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  const isInternal = url.includes('.railway.internal') || url.includes('localhost') || url.includes('127.0.0.1');
  return new Pool({
    connectionString: url,
    ssl: isInternal ? false : { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30000
  });
}
const pool = createPgPool();

async function initDatabase() {
  if (!pool) return;
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  console.log('[DB] Railway PostgreSQL ready.');
}

// --- Security & Session Auth ---
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '256kb' }));

const loginAttempts = new Map();
function isRateLimited(ip) {
  const rec = loginAttempts.get(ip);
  return Boolean(rec && Date.now() <= rec.resetAt && rec.count >= 10);
}
function recordFailedLogin(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip) || { count: 0, resetAt: now + 15 * 60000 };
  if (now > rec.resetAt) { rec.count = 1; rec.resetAt = now + 15 * 60000; }
  else rec.count += 1;
  loginAttempts.set(ip, rec);
}

function signSession(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}
function verifySession(token) {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  return parsed.exp > Date.now() ? parsed : null;
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function requireAuth(req, res, next) {
  const session = verifySession(parseCookies(req)[COOKIE_NAME]);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });
  req.user = session;
  next();
}

// --- Auth Routes ---
app.post('/api/auth/login', (req, res) => {
  const ip = req.ip || 'unknown';
  if (isRateLimited(ip)) return res.status(429).json({ error: 'Too many attempts. Wait 15 min.' });
  const pass = String((req.body && req.body.password) || '');
  const a = Buffer.from(pass), b = Buffer.from(APP_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    recordFailedLogin(ip);
    return res.status(401).json({ error: 'Invalid private passcode.' });
  }
  const token = signSession({ role: 'owner', exp: Date.now() + 7 * 24 * 3600 * 1000 });
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${isHttps ? '; Secure' : ''}`);
  res.json({ ok: true, dbConnected: Boolean(pool), liveFeed: HAS_TD });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const session = verifySession(parseCookies(req)[COOKIE_NAME]);
  res.json({ authenticated: Boolean(session), dbConnected: Boolean(pool), liveFeed: HAS_TD, mode: 'twelvedata' });
});

// --- Market Data Routes ---
app.get('/api/market/candles', requireAuth, async (req, res) => {
  const id = String(req.query.id || 'XAUUSD');
  const tf = String(req.query.tf || '15m');
  try {
    const candles = await fetchTwelveDataCandles(id, tf);
    if (!candles) return res.status(503).json({ error: 'Live candles unavailable' });
    res.json({ id, tf, candles, quote: quoteCache.quotes[id] || null });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/market/quote', requireAuth, async (req, res) => {
  const id = String(req.query.id || 'XAUUSD');
  try {
    const quote = await fetchTwelveDataLiveQuote(id);
    if (!quote) return res.status(503).json({ error: 'Quote unavailable' });
    res.json({ id, quote, allQuotes: quoteCache.quotes });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// --- Realistic Zero-Commission Execution Engine (Spread + Slippage + Latency) ---
app.get('/api/state', requireAuth, async (req, res) => {
  if (!pool) return res.json({ dbConnected: false });
  try {
    const [settings, trades, alerts, levels] = await Promise.all([
      pool.query('SELECT * FROM app_settings WHERE id = 1'),
      pool.query('SELECT * FROM trades ORDER BY opened_at DESC LIMIT 150'),
      pool.query('SELECT * FROM alert_rules ORDER BY id DESC'),
      pool.query('SELECT * FROM chart_levels ORDER BY id DESC')
    ]);
    res.json({ dbConnected: true, settings: settings.rows[0], trades: trades.rows, alerts: alerts.rows, levels: levels.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/trades/open', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { instrument_id, side, lots, stop_loss, take_profit, ai_confidence, fallback_mid } = req.body;
  const spec = SPECS[instrument_id];
  if (!spec) return res.status(400).json({ error: 'Invalid instrument' });

  const { latencyMs, slipPips, slipPrice } = simulateExecutionMetrics(instrument_id, lots);
  await sleep(latencyMs); // Realistic broker execution latency

  const liveQ = quoteCache.quotes[instrument_id] || makeBidAsk(instrument_id, Number(fallback_mid));
  // BUY fills at ASK + slippage; SELL fills at BID - slippage (0 commission)
  const rawFill = side === 'BUY' ? (liveQ.ask + slipPrice) : (liveQ.bid - slipPrice);
  const fillPrice = Number(rawFill.toFixed(spec.digits));

  try {
    const { rows } = await pool.query(
      `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, spread_pips, slippage_pips, latency_ms, ai_confidence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [spec.symbol, instrument_id, side, Number(lots), fillPrice, Number(stop_loss), Number(take_profit), liveQ.spreadPips, slipPips, latencyMs, ai_confidence || null]
    );
    res.json({ ok: true, trade: rows[0], fillPrice, spreadPips: liveQ.spreadPips, slipPips, latencyMs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/trades/:id/breakeven', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    const { rows } = await pool.query(
      `UPDATE trades SET stop_loss = entry_price WHERE id = $1 AND status = 'OPEN' RETURNING *`,
      [req.params.id]
    );
    res.json({ ok: true, trade: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/trades/:id/close', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { exit_price, close_reason } = req.body;
  try {
    const existing = await pool.query('SELECT * FROM trades WHERE id = $1 AND status = $2', [req.params.id, 'OPEN']);
    if (!existing.rows[0]) return res.status(404).json({ error: 'Trade not open' });
    const t = existing.rows[0];
    const spec = SPECS[t.instrument_id];

    const { latencyMs, slipPips, slipPrice } = simulateExecutionMetrics(t.instrument_id, t.lots);
    await sleep(latencyMs);

    const liveQ = quoteCache.quotes[t.instrument_id];
    // BUY closes at BID - slippage; SELL closes at ASK + slippage (0 commission)
    const baseClose = Number(exit_price) || (liveQ ? (t.side === 'BUY' ? liveQ.bid : liveQ.ask) : Number(t.entry_price));
    const closePx = Number((t.side === 'BUY' ? (baseClose - slipPrice) : (baseClose + slipPrice)).toFixed(spec.digits));
    const priceDiff = t.side === 'BUY' ? (closePx - Number(t.entry_price)) : (Number(t.entry_price) - closePx);
    const pnl = Number((priceDiff * Number(t.lots) * spec.contractSize).toFixed(2));

    const { rows } = await pool.query(
      `UPDATE trades SET status='CLOSED', exit_price=$1, pnl=$2, close_reason=$3, closed_at=NOW()
       WHERE id=$4 RETURNING *`,
      [closePx, pnl, close_reason || 'Closed at Market', req.params.id]
    );
    await pool.query('UPDATE app_settings SET balance = balance + $1, updated_at = NOW() WHERE id = 1', [pnl]);
    res.json({ ok: true, trade: rows[0], exitPrice: closePx, pnl, slipPips, latencyMs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/account/reset', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    await pool.query("UPDATE trades SET status='CLOSED', close_reason='Account Reset', closed_at=NOW() WHERE status='OPEN'");
    await pool.query('UPDATE app_settings SET balance = 10000.00, updated_at = NOW() WHERE id = 1');
    res.json({ ok: true, balance: 10000.00 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/healthz', (req, res) => res.json({ status: 'ok', db: Boolean(pool), twelveData: HAS_TD }));
app.use(express.static(path.join(__dirname, 'public')));

function shutdown() {
  if (pool) pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

initDatabase()
  .then(() => app.listen(PORT, '0.0.0.0', () => console.log(`[AUREX PRO] Live on ${PORT} | TwelveData: ${HAS_TD}`)))
  .catch(err => { console.error(err); process.exit(1); });
