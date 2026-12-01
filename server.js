require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const { Pool } = require('pg');
const WebSocket = require('ws');

const app = express();
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD || 'AUREX2026';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const COOKIE_NAME = 'aurex_session';
const CTRADER_ALWAYS_ON = String(process.env.CTRADER_ALWAYS_ON || 'false').toLowerCase() === 'true';

// --- Railway-Aware PostgreSQL Connection ---
// Railway private network (*.railway.internal) runs without SSL; public URLs require SSL.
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
  if (!pool) {
    console.warn('[DB] DATABASE_URL not set. Add Railway PostgreSQL to enable persistence.');
    return;
  }
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  console.log('[DB] Railway PostgreSQL connected & schema verified.');
}

// --- Security & Session Auth ---
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '256kb' }));

const loginAttempts = new Map();
function isRateLimited(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (!rec || now > rec.resetAt) return false;
  return rec.count >= 10;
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
  (req.headers.cookie || '').split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx > 0) out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  });
  return out;
}

function requireAuth(req, res, next) {
  const session = verifySession(parseCookies(req)[COOKIE_NAME]);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });
  req.user = session;
  touchActivity();
  next();
}

// --- Auth Routes ---
app.post('/api/auth/login', (req, res) => {
  const ip = req.ip || 'unknown';
  if (isRateLimited(ip)) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });

  const pass = String((req.body && req.body.password) || '');
  const a = Buffer.from(pass);
  const b = Buffer.from(APP_PASSWORD);
  const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!valid) {
    recordFailedLogin(ip);
    return res.status(401).json({ error: 'Invalid private passcode.' });
  }

  const token = signSession({ role: 'owner', exp: Date.now() + 7 * 24 * 3600 * 1000 });
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${isHttps ? '; Secure' : ''}`
  );
  touchActivity();
  res.json({ ok: true, dbConnected: Boolean(pool), ctraderAuthorized: ctrader.authorized });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const session = verifySession(parseCookies(req)[COOKIE_NAME]);
  if (session) touchActivity();
  res.json({
    authenticated: Boolean(session),
    dbConnected: Boolean(pool),
    ctraderAuthorized: ctrader.authorized,
    mode: 'railway'
  });
});

// --- Protected Database CRUD Routes ---
app.get('/api/state', requireAuth, async (req, res) => {
  if (!pool) return res.json({ dbConnected: false });
  try {
    const [settings, trades, alerts, levels] = await Promise.all([
      pool.query('SELECT * FROM app_settings WHERE id = 1'),
      pool.query('SELECT * FROM trades ORDER BY opened_at DESC LIMIT 150'),
      pool.query('SELECT * FROM alert_rules ORDER BY id DESC'),
      pool.query('SELECT * FROM chart_levels ORDER BY id DESC')
    ]);
    res.json({
      dbConnected: true,
      settings: settings.rows[0] || { balance: 10000, max_trades_per_day: 3, max_daily_loss_pct: 3.0 },
      trades: trades.rows,
      alerts: alerts.rows,
      levels: levels.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/settings', requireAuth, async (req, res) => {
  if (!pool) return res.json({ ok: false });
  const { max_trades_per_day, max_daily_loss_pct } = req.body;
  try {
    await pool.query(
      'UPDATE app_settings SET max_trades_per_day = COALESCE($1, max_trades_per_day), max_daily_loss_pct = COALESCE($2, max_daily_loss_pct), updated_at = NOW() WHERE id = 1',
      [max_trades_per_day, max_daily_loss_pct]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/trades', requireAuth, async (req, res) => {
  if (!pool) return res.json({ ok: false });
  const { symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, ai_confidence } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, ai_confidence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, ai_confidence || null]
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/trades/:id', requireAuth, async (req, res) => {
  if (!pool) return res.json({ ok: false });
  const { stop_loss, take_profit } = req.body;
  try {
    const { rows } = await pool.query(
      'UPDATE trades SET stop_loss = COALESCE($1, stop_loss), take_profit = COALESCE($2, take_profit) WHERE id = $3 RETURNING *',
      [stop_loss, take_profit, req.params.id]
    );
    res.json(rows[0] || { ok: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/trades/:id/close', requireAuth, async (req, res) => {
  if (!pool) return res.json({ ok: false });
  const { exit_price, pnl, close_reason } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE trades SET status='CLOSED', exit_price=$1, pnl=$2, close_reason=$3, closed_at=NOW()
       WHERE id=$4 AND status='OPEN' RETURNING *`,
      [exit_price, pnl, close_reason || 'Closed', req.params.id]
    );
    if (rows[0]) {
      await pool.query('UPDATE app_settings SET balance = balance + $1, updated_at = NOW() WHERE id = 1', [pnl || 0]);
    }
    res.json(rows[0] || { ok: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/alerts', requireAuth, async (req, res) => {
  if (!pool) return res.json({ ok: false });
  const { instrument_id, min_confidence, require_mtf } = req.body;
  try {
    const { rows } = await pool.query(
      'INSERT INTO alert_rules (instrument_id, min_confidence, require_mtf) VALUES ($1,$2,$3) RETURNING *',
      [instrument_id, min_confidence, Boolean(require_mtf)]
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/alerts/:id', requireAuth, async (req, res) => {
  if (!pool) return res.json({ ok: false });
  try {
    const { rows } = await pool.query('UPDATE alert_rules SET active = $1 WHERE id = $2 RETURNING *', [Boolean(req.body.active), req.params.id]);
    res.json(rows[0] || { ok: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/alerts/:id', requireAuth, async (req, res) => {
  if (!pool) return res.json({ ok: false });
  try {
    await pool.query('DELETE FROM alert_rules WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/levels', requireAuth, async (req, res) => {
  if (!pool) return res.json({ ok: false });
  try {
    const { rows } = await pool.query(
      'INSERT INTO chart_levels (instrument_id, price) VALUES ($1,$2) RETURNING *',
      [req.body.instrument_id, req.body.price]
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/levels/:instrumentId', requireAuth, async (req, res) => {
  if (!pool) return res.json({ ok: false });
  try {
    await pool.query('DELETE FROM chart_levels WHERE instrument_id = $1', [req.params.instrumentId]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Sleep-Friendly IC Markets / cTrader Open API WebSocket Client ---
const ctrader = { ws: null, connected: false, authorized: false, hbTimer: null, idleTimer: null };

function touchActivity() {
  if (!process.env.CTRADER_CLIENT_ID || !process.env.CTRADER_CLIENT_SECRET || !process.env.CTRADER_ACCESS_TOKEN || !process.env.CTRADER_ACCOUNT_ID) {
    return;
  }
  if (!ctrader.ws) connectCTrader();
  if (!CTRADER_ALWAYS_ON) {
    clearTimeout(ctrader.idleTimer);
    // Disconnect after 8 minutes of inactivity so Railway Free plan sleeps cleanly ($0/mo)
    ctrader.idleTimer = setTimeout(() => {
      if (ctrader.ws) {
        console.log('[cTrader] Idle timeout reached — closing socket to allow Railway Free sleep.');
        ctrader.ws.close();
      }
    }, 8 * 60000);
  }
}

function connectCTrader() {
  const { CTRADER_CLIENT_ID, CTRADER_CLIENT_SECRET, CTRADER_ACCESS_TOKEN, CTRADER_ACCOUNT_ID, CTRADER_ENV } = process.env;
  if (!CTRADER_CLIENT_ID || !CTRADER_CLIENT_SECRET || !CTRADER_ACCESS_TOKEN || !CTRADER_ACCOUNT_ID) return;

  const endpoint = CTRADER_ENV === 'live' ? 'wss://live.ctraderapi.com:5036' : 'wss://demo.ctraderapi.com:5036';
  const ws = new WebSocket(endpoint);
  ctrader.ws = ws;

  ws.on('open', () => {
    ctrader.connected = true;
    console.log('[cTrader] Connected:', endpoint);
    ws.send(JSON.stringify({
      clientMsgId: 'app_auth',
      payloadType: 2100,
      payload: { clientId: CTRADER_CLIENT_ID, clientSecret: CTRADER_CLIENT_SECRET }
    }));
    ctrader.hbTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ payloadType: 51 }));
    }, 25000);
  });

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.payloadType === 2101) {
        ws.send(JSON.stringify({
          clientMsgId: 'acc_auth',
          payloadType: 2102,
          payload: { ctidTraderAccountId: Number(CTRADER_ACCOUNT_ID), accessToken: CTRADER_ACCESS_TOKEN }
        }));
      } else if (msg.payloadType === 2103) {
        ctrader.authorized = true;
        console.log('[cTrader] IC Markets account authorized:', CTRADER_ACCOUNT_ID);
      }
    } catch (e) {}
  });

  ws.on('close', () => {
    ctrader.connected = false;
    ctrader.authorized = false;
    ctrader.ws = null;
    clearInterval(ctrader.hbTimer);
    if (CTRADER_ALWAYS_ON) setTimeout(connectCTrader, 5000);
  });

  ws.on('error', (err) => console.error('[cTrader] WS error:', err.message));
}

// --- Static Frontend + Railway Healthcheck ---
app.get('/healthz', (req, res) => res.json({ status: 'ok', db: Boolean(pool) }));
app.use(express.static(path.join(__dirname, 'public')));

// Graceful shutdown for Railway redeploys
function shutdown() {
  if (ctrader.ws) ctrader.ws.close();
  if (pool) pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

initDatabase()
  .then(() => {
    if (CTRADER_ALWAYS_ON) connectCTrader();
    app.listen(PORT, '0.0.0.0', () => console.log(`[AUREX PRO] Ready on port ${PORT}`));
  })
  .catch(err => {
    console.error('[FATAL] Startup failed:', err);
    process.exit(1);
  });
