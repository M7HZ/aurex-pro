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

// --- OANDA v20 Configuration ---
const OANDA_ENV = (process.env.OANDA_ENV || 'practice').toLowerCase();
const OANDA_TOKEN = (process.env.OANDA_API_TOKEN || '').trim();
const OANDA_ACCOUNT_ID = (process.env.OANDA_ACCOUNT_ID || '').trim();
const OANDA_BASE = OANDA_ENV === 'live' ? 'https://api-fxtrade.oanda.com' : 'https://api-fxpractice.oanda.com';
const HAS_OANDA = Boolean(OANDA_TOKEN && OANDA_ACCOUNT_ID);

const OANDA_INSTRUMENT_MAP = {
  XAUUSD: 'XAU_USD',
  WTI: 'WTICO_USD',
  GBPUSD: 'GBP_USD',
  EURUSD: 'EUR_USD',
  BTCUSD: 'BTC_USD'
};

const OANDA_GRANULARITY = { '1m': 'M1', '5m': 'M5', '15m': 'M15', '1h': 'H1', '4h': 'H4' };

async function oandaFetch(endpoint, method = 'GET', body = null) {
  if (!HAS_OANDA) throw new Error('OANDA credentials not configured');
  const opts = {
    method,
    headers: {
      Authorization: `Bearer ${OANDA_TOKEN}`,
      'Content-Type': 'application/json'
    }
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${OANDA_BASE}${endpoint}`, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.errorMessage || `OANDA HTTP ${res.status}`);
  }
  return data;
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

// --- Auth & Security ---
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

// --- Auth Endpoints ---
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
  res.json({ ok: true, dbConnected: Boolean(pool), oandaConnected: HAS_OANDA, oandaEnv: OANDA_ENV });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const session = verifySession(parseCookies(req)[COOKIE_NAME]);
  res.json({
    authenticated: Boolean(session),
    dbConnected: Boolean(pool),
    oandaConnected: HAS_OANDA,
    oandaEnv: OANDA_ENV,
    mode: 'railway'
  });
});

// --- OANDA v20 LIVE MARKET DATA & EXECUTION ROUTES ---
app.get('/api/oanda/candles', requireAuth, async (req, res) => {
  if (!HAS_OANDA) return res.status(503).json({ error: 'OANDA not configured' });
  const id = String(req.query.id || 'XAUUSD');
  const tf = String(req.query.tf || '15m');
  const instrument = OANDA_INSTRUMENT_MAP[id] || 'XAU_USD';
  const granularity = OANDA_GRANULARITY[tf] || 'M15';
  try {
    const data = await oandaFetch(`/v3/instruments/${instrument}/candles?granularity=${granularity}&count=160&price=M`);
    const candles = (data.candles || []).map(c => ({
      time: new Date(c.time).getTime(),
      open: Number(c.mid.o),
      high: Number(c.mid.h),
      low: Number(c.mid.l),
      close: Number(c.mid.c),
      volume: Number(c.volume || 0)
    }));
    res.json({ id, instrument, granularity, candles });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/oanda/pricing', requireAuth, async (req, res) => {
  if (!HAS_OANDA) return res.status(503).json({ error: 'OANDA not configured' });
  const list = Object.values(OANDA_INSTRUMENT_MAP).join(',');
  try {
    const [pricing, summary, openTrades] = await Promise.all([
      oandaFetch(`/v3/accounts/${OANDA_ACCOUNT_ID}/pricing?instruments=${encodeURIComponent(list)}`),
      oandaFetch(`/v3/accounts/${OANDA_ACCOUNT_ID}/summary`),
      oandaFetch(`/v3/accounts/${OANDA_ACCOUNT_ID}/openTrades`)
    ]);
    res.json({
      prices: pricing.prices || [],
      account: summary.account || {},
      openTrades: openTrades.trades || []
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/oanda/order', requireAuth, async (req, res) => {
  if (!HAS_OANDA) return res.status(503).json({ error: 'OANDA not configured' });
  const { instrument_id, symbol, side, units, lots, stop_loss, take_profit, digits, ai_confidence } = req.body;
  const instrument = OANDA_INSTRUMENT_MAP[instrument_id];
  if (!instrument) return res.status(400).json({ error: 'Unsupported instrument' });

  const signedUnits = String(side === 'SELL' ? -Math.abs(Math.round(units)) : Math.abs(Math.round(units)));
  const d = Number(digits) || 2;
  const orderBody = {
    order: {
      type: 'MARKET',
      instrument,
      units: signedUnits,
      timeInForce: 'FOK',
      positionFill: 'DEFAULT',
      stopLossOnFill: { price: Number(stop_loss).toFixed(d) },
      takeProfitOnFill: { price: Number(take_profit).toFixed(d) }
    }
  };

  try {
    const result = await oandaFetch(`/v3/accounts/${OANDA_ACCOUNT_ID}/orders`, 'POST', orderBody);
    const fill = result.orderFillTransaction;
    if (!fill) {
      return res.status(400).json({ error: (result.orderCancelTransaction && result.orderCancelTransaction.reason) || 'Order rejected by OANDA' });
    }
    const brokerTradeId = fill.tradeOpened ? fill.tradeOpened.tradeID : fill.id;
    const fillPrice = Number(fill.price);
    if (pool) {
      await pool.query(
        `INSERT INTO trades (broker_trade_id, symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, ai_confidence)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [brokerTradeId, symbol, instrument_id, side, lots || 0.01, fillPrice, Number(stop_loss), Number(take_profit), ai_confidence || null]
      );
    }
    res.json({ ok: true, tradeId: brokerTradeId, price: fillPrice });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.put('/api/oanda/trades/:tradeId/breakeven', requireAuth, async (req, res) => {
  if (!HAS_OANDA) return res.status(503).json({ error: 'OANDA not configured' });
  const { price, digits } = req.body;
  try {
    await oandaFetch(`/v3/accounts/${OANDA_ACCOUNT_ID}/trades/${req.params.tradeId}/orders`, 'PUT', {
      stopLoss: { timeInForce: 'GTC', price: Number(price).toFixed(Number(digits) || 2) }
    });
    if (pool) await pool.query('UPDATE trades SET stop_loss = $1 WHERE broker_trade_id = $2', [Number(price), req.params.tradeId]);
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.put('/api/oanda/trades/:tradeId/close', requireAuth, async (req, res) => {
  if (!HAS_OANDA) return res.status(503).json({ error: 'OANDA not configured' });
  try {
    const result = await oandaFetch(`/v3/accounts/${OANDA_ACCOUNT_ID}/trades/${req.params.tradeId}/close`, 'PUT', { units: 'ALL' });
    const fill = result.orderFillTransaction || {};
    const pnl = Number(fill.pl || 0);
    const exitPx = Number(fill.price || 0);
    if (pool) {
      await pool.query(
        `UPDATE trades SET status='CLOSED', exit_price=$1, pnl=$2, close_reason='Closed via OANDA', closed_at=NOW()
         WHERE broker_trade_id=$3`,
        [exitPx, pnl, req.params.tradeId]
      );
    }
    res.json({ ok: true, pnl, exitPrice: exitPx });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// --- Database State & Local Fallback Routes ---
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

app.get('/healthz', (req, res) => res.json({ status: 'ok', db: Boolean(pool), oanda: HAS_OANDA, env: OANDA_ENV }));
app.use(express.static(path.join(__dirname, 'public')));

initDatabase()
  .then(() => app.listen(PORT, '0.0.0.0', () => console.log(`[AUREX PRO] Running on ${PORT} | OANDA: ${HAS_OANDA ? OANDA_ENV : 'sim'}`)))
  .catch(err => { console.error(err); process.exit(1); });
