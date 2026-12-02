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
const TD_KEY = (process.env.TWELVEDATA_API_KEY || '').trim();
const HAS_TD = Boolean(TD_KEY);
const TG_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TG_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();
const HAS_TG = Boolean(TG_TOKEN && TG_CHAT_ID);

async function sendTelegram(text) {
  if (!HAS_TG) return false;
  try {
    const r = await fetch(`https://api.telegram.org/bot${encodeURIComponent(TG_TOKEN)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT_ID, text, parse_mode: 'HTML' })
    });
    return r.ok;
  } catch (e) {
    console.error('[Telegram]', e.message);
    return false;
  }
}

let serverAutoConfig = {
  enabled: false, timeframe: '15m', minConf: 72, riskPct: 1.0, lotMode: 'pct', fixedLots: 0.10, maxPos: 3, cooldownSec: 300, autoBe: true,
  pairs: { XAUUSD: true, XAGUSD: true, WTI: true, EURUSD: true, GBPUSD: true, BTCUSD: true }
};
const serverAutoLastExec = {};
const serverAutoLogs = [];
const serverTickWindow = {};
function pushServerAutoLog(msg, tone = 'info') {
  serverAutoLogs.unshift({ ts: new Date().toISOString().slice(11, 19), msg, tone });
  if (serverAutoLogs.length > 50) serverAutoLogs.pop();
}

const SPECS = {
  XAUUSD: { tdSymbol: 'XAU/USD', symbol: 'XAU/USD', digits: 2, pipSize: 0.1,    contractSize: 100,    baseSpread: 2.8,  minSlPips: 35  },
  XAGUSD: { tdSymbol: 'XAG/USD', symbol: 'XAG/USD', digits: 3, pipSize: 0.01,   contractSize: 5000,   baseSpread: 2.2,  minSlPips: 18  },
  WTI:    { tdSymbol: 'WTI/USD', symbol: 'WTI/USD', digits: 3, pipSize: 0.01,   contractSize: 100,    baseSpread: 3.2,  minSlPips: 35  },
  GBPUSD: { tdSymbol: 'GBP/USD', symbol: 'GBP/USD', digits: 5, pipSize: 0.0001, contractSize: 100000, baseSpread: 1.5,  minSlPips: 14  },
  EURUSD: { tdSymbol: 'EUR/USD', symbol: 'EUR/USD', digits: 5, pipSize: 0.0001, contractSize: 100000, baseSpread: 1.1,  minSlPips: 10  },
  BTCUSD: { tdSymbol: 'BTC/USD', symbol: 'BTC/USD', digits: 2, pipSize: 1.0,    contractSize: 1,      baseSpread: 24.0, minSlPips: 250 }
};

const TF_PROFILES = {
  '1m':  { slAtr: 1.8, tpAtr: 2.8, minMult: 0.7 },
  '5m':  { slAtr: 2.0, tpAtr: 3.4, minMult: 1.0 },
  '15m': { slAtr: 2.3, tpAtr: 4.0, minMult: 1.4 },
  '1h':  { slAtr: 2.6, tpAtr: 4.8, minMult: 2.2 },
  '4h':  { slAtr: 3.0, tpAtr: 6.0, minMult: 3.5 }
};

function roundPx(val, digits) {
  return Number(Number(val).toFixed(digits));
}

function calcSafeSlTp(id, side, entry, atr, tf, spreadPips) {
  const s = SPECS[id];
  const prof = TF_PROFILES[tf] || TF_PROFILES['15m'];
  const spPips = Math.max(0, Number(spreadPips ?? s.baseSpread));
  const spreadPx = spPips * s.pipSize;
  const minFloorPx = s.minSlPips * prof.minMult * s.pipSize;
  const spreadSafeFloor = spreadPx * 4.0;
  const atrVal = Math.max(0, Number(atr) || 0);
  const baseSlDist = Math.max(atrVal * prof.slAtr, minFloorPx, spreadSafeFloor);
  const rrRatio = prof.tpAtr / prof.slAtr;
  const baseTpDist = Math.max(atrVal * prof.tpAtr, baseSlDist * rrRatio);
  // Always add full spread buffer to both SL (protection) and TP (net target)
  const sl = side === 'BUY'
    ? roundPx(entry - baseSlDist - spreadPx, s.digits)
    : roundPx(entry + baseSlDist + spreadPx, s.digits);
  const tp = side === 'BUY'
    ? roundPx(entry + baseTpDist + spreadPx, s.digits)
    : roundPx(entry - baseTpDist - spreadPx, s.digits);
  return { sl, tp, slDist: baseSlDist + spreadPx, tpDist: baseTpDist + spreadPx, spreadPx };
}

function sanitizeManualSlTp(id, side, entry, rawSl, rawTp, spreadPips, tf = '15m') {
  const s = SPECS[id];
  const spPx = Math.max(0, Number(spreadPips ?? s.baseSpread)) * s.pipSize;
  const minDist = Math.max(spPx * 2.5, s.pipSize * 4);
  const fallback = calcSafeSlTp(id, side, entry, 0, tf, spreadPips);
  let sl = Number(rawSl), tp = Number(rawTp);
  if (side === 'BUY') {
    if (!Number.isFinite(sl) || sl >= entry - minDist) sl = fallback.sl;
    if (!Number.isFinite(tp) || tp <= entry + minDist) tp = fallback.tp;
  } else {
    if (!Number.isFinite(sl) || sl <= entry + minDist) sl = fallback.sl;
    if (!Number.isFinite(tp) || tp >= entry - minDist) tp = fallback.tp;
  }
  return { sl: roundPx(sl, s.digits), tp: roundPx(tp, s.digits) };
}

function analyzeServerCandles(id, bars) {
  const s = SPECS[id];
  if (!Array.isArray(bars) || bars.length < 55) return null;
  // Use confirmed closed candles only (exclude currently forming last candle)
  const closed = bars.slice(0, -1);
  const closes = closed.map(b => Number(b.close));
  const ema = (vals, p) => { const k = 2 / (p + 1); const out = [vals[0]]; for (let i = 1; i < vals.length; i++) out.push(vals[i] * k + out[i - 1] * (1 - k)); return out; };
  const e20Arr = ema(closes, 20), e50Arr = ema(closes, 50);
  const ema20 = e20Arr[e20Arr.length - 1], ema50 = e50Arr[e50Arr.length - 1];
  let avgG = 0, avgL = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1], g = Math.max(0, d), l = Math.max(0, -d);
    if (i <= 14) { avgG += g / 14; avgL += l / 14; }
    else { avgG = (avgG * 13 + g) / 14; avgL = (avgL * 13 + l) / 14; }
  }
  const rsi = avgL === 0 ? 100 : 100 - (100 / (1 + avgG / avgL));
  let trSum = 0;
  for (let i = Math.max(1, closed.length - 14); i < closed.length; i++) {
    trSum += Math.max(closed[i].high - closed[i].low, Math.abs(closed[i].high - closed[i - 1].close), Math.abs(closed[i].low - closed[i - 1].close));
  }
  const atr = Math.max(s.pipSize * 4, trSum / 14);
  const lastClose = closes[closes.length - 1];
  let side = 'WAIT', conf = 52;
  if (lastClose > ema20 && ema20 > ema50 && rsi >= 52 && rsi <= 68) {
    side = 'BUY';
    conf = Math.min(92, Math.round(68 + (rsi - 50) * 0.9 + Math.min(10, ((ema20 - ema50) / Math.max(s.pipSize, atr)) * 5)));
  } else if (lastClose < ema20 && ema20 < ema50 && rsi <= 48 && rsi >= 32) {
    side = 'SELL';
    conf = Math.min(92, Math.round(68 + (50 - rsi) * 0.9 + Math.min(10, ((ema50 - ema20) / Math.max(s.pipSize, atr)) * 5)));
  }
  return { side, conf, ema20, ema50, rsi, atr, lastClose };
}
const TD_TO_ID = { 'XAU/USD': 'XAUUSD', 'XAG/USD': 'XAGUSD', 'WTI/USD': 'WTI', 'GBP/USD': 'GBPUSD', 'EUR/USD': 'EURUSD', 'BTC/USD': 'BTCUSD' };
const TF_MAP = { '1m': '1min', '5m': '5min', '15m': '15min', '1h': '1h', '4h': '4h' };

let runtimeSettings = {
  balance: 10000,
  leverage: 100,
  max_slip_pips: 0.4,
  latency_ms: 180,
  spreads: { XAUUSD: 2.8, XAGUSD: 2.2, WTI: 3.2, GBPUSD: 1.5, EURUSD: 1.1, BTCUSD: 24.0 }
};

const candleCache = new Map();
const liveQuotes = {};
const sseClients = new Set();
let tdWs = null;
let tdWsConnected = false;

function getSessionSpreadMult() {
  const h = new Date().getUTCHours();
  if (h >= 12 && h < 16) return 0.92;
  if (h >= 7 && h < 20) return 1.0;
  if (h === 21 || h === 22) return 1.4;
  return 1.15;
}

function makeBidAsk(id, mid) {
  const s = SPECS[id];
  const baseSp = Number((runtimeSettings.spreads && runtimeSettings.spreads[id]) ?? s.baseSpread);
  const spreadPips = Number((baseSp * getSessionSpreadMult()).toFixed(1));
  const half = (spreadPips * s.pipSize) / 2;
  return {
    id, mid: Number(mid),
    bid: Number((mid - half).toFixed(s.digits)),
    ask: Number((mid + half).toFixed(s.digits)),
    spreadPips, time: Date.now()
  };
}

function broadcastTick(q) {
  const payload = `data: ${JSON.stringify(q)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch (e) { sseClients.delete(res); }
  }
}

// --- Real-Time Twelve Data WebSocket (Streams live ticks with 0 REST credit cost!) ---
function ensureTwelveDataWS() {
  if (!HAS_TD || tdWs || (sseClients.size === 0 && !serverAutoConfig.enabled)) return;
  const ws = new WebSocket(`wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(TD_KEY)}`);
  tdWs = ws;

  ws.on('open', () => {
    tdWsConnected = true;
    console.log('[TwelveData WS] Connected — subscribing to live ticks.');
    ws.send(JSON.stringify({
      action: 'subscribe',
      params: { symbols: 'XAU/USD,XAG/USD,WTI/USD,EUR/USD,GBP/USD,BTC/USD' }
    }));
  });

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.event === 'price' && msg.symbol && msg.price) {
        const id = TD_TO_ID[msg.symbol];
        if (!id) return;
        const q = makeBidAsk(id, Number(msg.price));
        liveQuotes[id] = q;
        if (!serverTickWindow[id]) serverTickWindow[id] = [];
        serverTickWindow[id].push(q.mid);
        if (serverTickWindow[id].length > 35) serverTickWindow[id].shift();
        broadcastTick(q);
        checkPendingAndServerAuto(id, q).catch(() => {});
      }
    } catch (e) {}
  });

  ws.on('close', () => {
    tdWsConnected = false;
    tdWs = null;
    if (sseClients.size > 0 || serverAutoConfig.enabled) setTimeout(ensureTwelveDataWS, 4000);
  });

  ws.on('error', (err) => console.error('[TwelveData WS]', err.message));
}

function closeIdleWS() {
  if (sseClients.size === 0 && !serverAutoConfig.enabled && tdWs) {
    console.log('[TwelveData WS] No active viewers — closing WS so Railway Free sleeps.');
    tdWs.close();
  }
}

async function fetchCandles(id, tf) {
  if (!HAS_TD) return null;
  const spec = SPECS[id]; if (!spec) return null;
  const key = `${id}_${tf}`, cached = candleCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < 60000) return cached.candles;

  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(spec.tdSymbol)}&interval=${TF_MAP[tf] || '15min'}&outputsize=160&apikey=${encodeURIComponent(TD_KEY)}`;
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.status === 'error' || !Array.isArray(data.values)) return cached ? cached.candles : null;

  const candles = data.values.slice().reverse().map(v => ({
    time: new Date(v.datetime.replace(' ', 'T') + 'Z').getTime(),
    open: Number(v.open), high: Number(v.high), low: Number(v.low), close: Number(v.close), volume: Number(v.volume || 150)
  }));
  if (candles.length) {
    candleCache.set(key, { fetchedAt: Date.now(), candles });
    liveQuotes[id] = makeBidAsk(id, candles[candles.length - 1].close);
  }
  return candles;
}

// --- PostgreSQL ---
function createPgPool() {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  const isInternal = url.includes('.railway.internal') || url.includes('localhost') || url.includes('127.0.0.1');
  return new Pool({ connectionString: url, ssl: isInternal ? false : { rejectUnauthorized: false }, max: 5, idleTimeoutMillis: 30000 });
}
const pool = createPgPool();

async function initDatabase() {
  if (!pool) return;
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  const { rows } = await pool.query('SELECT * FROM app_settings WHERE id = 1');
  if (rows[0]) {
    runtimeSettings = {
      balance: Number(rows[0].balance),
      leverage: Number(rows[0].leverage || 100),
      max_slip_pips: Number(rows[0].max_slip_pips ?? 0.4),
      latency_ms: Number(rows[0].latency_ms ?? 180),
      spreads: rows[0].spreads_json || runtimeSettings.spreads
    };
  }
  console.log('[DB] PostgreSQL ready.');
}

// --- Security & Session Auth ---
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '256kb' }));

function signSession(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${data}.${crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url')}`;
}
function verifySession(token) {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const p = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  return p.exp > Date.now() ? p : null;
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function requireAuth(req, res, next) {
  const s = verifySession(parseCookies(req)[COOKIE_NAME]);
  if (!s) return res.status(401).json({ error: 'Unauthorized' });
  req.user = s; next();
}

app.post('/api/auth/login', (req, res) => {
  const pass = String((req.body && req.body.password) || '');
  const a = Buffer.from(pass), b = Buffer.from(APP_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Invalid private passcode.' });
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
  const s = verifySession(parseCookies(req)[COOKIE_NAME]);
  res.json({ authenticated: Boolean(s), dbConnected: Boolean(pool), liveFeed: HAS_TD, wsLive: tdWsConnected, mode: 'twelvedata_v4' });
});

// --- SSE Real-Time Tick Stream Endpoint ---
app.get('/api/market/stream', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  sseClients.add(res);
  ensureTwelveDataWS();

  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 25000);
  req.on('close', () => {
    clearInterval(ping);
    sseClients.delete(res);
    setTimeout(closeIdleWS, 30000);
  });
});

app.get('/api/market/candles', requireAuth, async (req, res) => {
  const id = String(req.query.id || 'XAUUSD'), tf = String(req.query.tf || '15m');
  try {
    const candles = await fetchCandles(id, tf);
    if (!candles) return res.status(503).json({ error: 'Live candles unavailable' });
    res.json({ id, tf, candles, quote: liveQuotes[id] || null });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

// --- State, Editable Settings & Zero-Commission Execution ---
app.get('/api/state', requireAuth, async (req, res) => {
  if (!pool) return res.json({ dbConnected: false });
  try {
    const [settings, trades, alerts, levels] = await Promise.all([
      pool.query('SELECT * FROM app_settings WHERE id = 1'),
      pool.query('SELECT * FROM trades ORDER BY opened_at DESC LIMIT 150'),
      pool.query('SELECT * FROM alert_rules ORDER BY id DESC'),
      pool.query('SELECT * FROM chart_levels ORDER BY id DESC')
    ]);
    const pRes = await pool.query("SELECT * FROM pending_orders WHERE status = 'PENDING' ORDER BY id DESC LIMIT 50");
    if (settings.rows[0] && settings.rows[0].autotrade_json) {
      serverAutoConfig = { ...serverAutoConfig, ...settings.rows[0].autotrade_json };
    }
    res.json({ dbConnected: true, liveFeed: HAS_TD, telegramReady: HAS_TG, settings: settings.rows[0], trades: trades.rows, pendingOrders: pRes.rows, autoConfig: serverAutoConfig, autoLogs: serverAutoLogs, alerts: alerts.rows, levels: levels.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch('/api/settings', requireAuth, async (req, res) => {
  const { balance, leverage, max_slip_pips, latency_ms, spreads } = req.body;
  runtimeSettings = {
    balance: Number(balance ?? runtimeSettings.balance),
    leverage: Number(leverage ?? runtimeSettings.leverage),
    max_slip_pips: Number(max_slip_pips ?? runtimeSettings.max_slip_pips),
    latency_ms: Number(latency_ms ?? runtimeSettings.latency_ms),
    spreads: spreads || runtimeSettings.spreads
  };
  if (pool) {
    await pool.query(
      'UPDATE app_settings SET balance=$1, leverage=$2, max_slip_pips=$3, latency_ms=$4, spreads_json=$5, updated_at=NOW() WHERE id=1',
      [runtimeSettings.balance, runtimeSettings.leverage, runtimeSettings.max_slip_pips, runtimeSettings.latency_ms, JSON.stringify(runtimeSettings.spreads)]
    );
  }
  res.json({ ok: true, settings: runtimeSettings });
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

app.post('/api/trades/open', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { instrument_id, side, lots, stop_loss, take_profit, trailing_pips, ai_confidence, fallback_mid } = req.body;
  const spec = SPECS[instrument_id]; if (!spec) return res.status(400).json({ error: 'Invalid instrument' });

  const lat = Math.max(0, Math.round(runtimeSettings.latency_ms * (0.7 + Math.random() * 0.6)));
  if (lat > 0) await sleep(Math.min(lat, 600));

  const liveQ = liveQuotes[instrument_id] || makeBidAsk(instrument_id, Number(fallback_mid));
  const slipPips = Number((Math.random() * runtimeSettings.max_slip_pips).toFixed(2));
  const slipPx = slipPips * spec.pipSize;
  const fillPrice = Number((side === 'BUY' ? (liveQ.ask + slipPx) : (liveQ.bid - slipPx)).toFixed(spec.digits));

  const safe = sanitizeManualSlTp(instrument_id, side, fillPrice, stop_loss, take_profit, liveQ.spreadPips, req.body.timeframe || '15m');
  const cleanLots = Math.max(0.01, Math.min(50, Math.round(Number(lots) * 100) / 100));
  try {
    const { rows } = await pool.query(
      `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, trailing_pips, spread_pips, slippage_pips, latency_ms, ai_confidence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [spec.symbol, instrument_id, side, cleanLots, fillPrice, safe.sl, safe.tp, Number(trailing_pips || 0), liveQ.spreadPips, slipPips, lat, ai_confidence || null]
    );
    sendTelegram(`<b>AUREX Opened</b>\n${side} ${Number(lots).toFixed(2)} ${spec.symbol} @ ${fillPrice}\nSL: ${stop_loss} | TP: ${take_profit}`);
    res.json({ ok: true, trade: rows[0], fillPrice, slipPips, latencyMs: lat });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch('/api/trades/:id', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { stop_loss, take_profit, trailing_pips } = req.body;
  try {
    const { rows } = await pool.query(
      'UPDATE trades SET stop_loss=COALESCE($1, stop_loss), take_profit=COALESCE($2, take_profit), trailing_pips=COALESCE($3, trailing_pips) WHERE id=$4 AND status=$5 RETURNING *',
      [stop_loss ?? null, take_profit ?? null, trailing_pips ?? null, req.params.id, 'OPEN']
    );
    res.json({ ok: true, trade: rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/trades/:id/close', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { exit_price, close_reason } = req.body;
  try {
    const ex = await pool.query('SELECT * FROM trades WHERE id=$1 AND status=$2', [req.params.id, 'OPEN']);
    if (!ex.rows[0]) return res.status(404).json({ error: 'Trade not open' });
    const t = ex.rows[0], spec = SPECS[t.instrument_id];

    const lat = Math.max(0, Math.round(runtimeSettings.latency_ms * (0.7 + Math.random() * 0.6)));
    if (lat > 0) await sleep(Math.min(lat, 600));

    const liveQ = liveQuotes[t.instrument_id];
    const slipPips = Number((Math.random() * runtimeSettings.max_slip_pips).toFixed(2)), slipPx = slipPips * spec.pipSize;
    const baseClose = Number(exit_price) || (liveQ ? (t.side === 'BUY' ? liveQ.bid : liveQ.ask) : Number(t.entry_price));
    const closePx = Number((t.side === 'BUY' ? (baseClose - slipPx) : (baseClose + slipPx)).toFixed(spec.digits));
    const pnl = Number(((t.side === 'BUY' ? (closePx - Number(t.entry_price)) : (Number(t.entry_price) - closePx)) * Number(t.lots) * spec.contractSize).toFixed(2));

    const { rows } = await pool.query(
      `UPDATE trades SET status='CLOSED', exit_price=$1, pnl=$2, close_reason=$3, closed_at=NOW() WHERE id=$4 RETURNING *`,
      [closePx, pnl, close_reason || 'Closed at Market', req.params.id]
    );
    await pool.query('UPDATE app_settings SET balance = balance + $1, updated_at = NOW() WHERE id = 1', [pnl]);
    runtimeSettings.balance += pnl;
    sendTelegram(`<b>AUREX Closed (${close_reason || 'Market'})</b>\n${t.side} ${Number(t.lots).toFixed(2)} ${t.symbol} @ ${closePx}\nP&amp;L: <b>${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}</b>`);
    res.json({ ok: true, trade: rows[0], pnl, slipPips, latencyMs: lat });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/trades/history', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    await pool.query("DELETE FROM trades WHERE status = 'CLOSED'");
    serverAutoLogs.length = 0;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/account/reset', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    await pool.query('DELETE FROM trades');
    await pool.query('DELETE FROM pending_orders');
    await pool.query('UPDATE app_settings SET balance = 10000.00, updated_at = NOW() WHERE id = 1');
    runtimeSettings.balance = 10000.00;
    serverAutoLogs.length = 0;
    res.json({ ok: true, balance: 10000.00 });
  } catch (err) { res.status(500).json({ error: err.message }); }
});


// --- Partial 50% Close ---
app.post('/api/trades/:id/partial', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not connected' });
  try {
    const tRes = await pool.query("SELECT * FROM trades WHERE id = $1 AND status = 'OPEN'", [req.params.id]);
    if (!tRes.rows.length) return res.status(404).json({ error: 'Open trade not found' });
    const t = tRes.rows[0], spec = SPECS[t.instrument_id];
    const closeLots = Number((Number(t.lots) / 2).toFixed(2));
    const remLots = Number((Number(t.lots) - closeLots).toFixed(2));
    if (closeLots < 0.01 || remLots < 0.01) return res.status(400).json({ error: 'Lot size too small to split 50%' });
    const q = liveQuotes[t.instrument_id] || makeBidAsk(t.instrument_id, Number(t.entry_price));
    const slipPips = Number((Math.random() * Number(runtimeSettings.max_slip_pips || 0.4)).toFixed(2));
    const slipPx = slipPips * spec.pipSize;
    const exitPx = t.side === 'BUY' ? Number((q.bid - slipPx).toFixed(spec.digits)) : Number((q.ask + slipPx).toFixed(spec.digits));
    const pnl = Number(((t.side === 'BUY' ? (exitPx - Number(t.entry_price)) : (Number(t.entry_price) - exitPx)) * closeLots * spec.contractSize).toFixed(2));
    await pool.query('UPDATE trades SET lots = $1 WHERE id = $2', [remLots, t.id]);
    await pool.query(
      `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, exit_price, stop_loss, take_profit, spread_pips, slippage_pips, latency_ms, pnl, ai_confidence, status, close_reason, opened_at, closed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'CLOSED','Partial 50%',$14,NOW())`,
      [t.symbol, t.instrument_id, t.side, closeLots, t.entry_price, exitPx, t.stop_loss, t.take_profit, t.spread_pips, slipPips, runtimeSettings.latency_ms || 180, pnl, t.ai_confidence, t.opened_at]
    );
    await pool.query('UPDATE app_settings SET balance = balance + $1, updated_at = NOW() WHERE id = 1', [pnl]);
    runtimeSettings.balance = Number(runtimeSettings.balance) + pnl;
    sendTelegram(`<b>AUREX Partial 50%</b>\n${t.side} ${closeLots} ${t.symbol} @ ${exitPx}\nP&amp;L: <b>${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}</b> (${remLots} lots running)`);
    res.json({ ok: true, pnl, exitPx, closeLots, remLots });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// --- Pending Orders (Limit & Stop) ---
app.post('/api/pending', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not connected' });
  try {
    const { instrument_id, order_type, side, lots, trigger_price, stop_loss, take_profit, trailing_pips } = req.body || {};
    const spec = SPECS[instrument_id];
    if (!spec) return res.status(400).json({ error: 'Unknown instrument' });
    const r = await pool.query(
      `INSERT INTO pending_orders (instrument_id, symbol, order_type, side, lots, trigger_price, stop_loss, take_profit, trailing_pips)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [instrument_id, spec.symbol, order_type, side, Number(lots), Number(trigger_price), Number(stop_loss), Number(take_profit), Number(trailing_pips || 0)]
    );
    sendTelegram(`<b>AUREX Pending Placed</b>\n${order_type} ${Number(lots).toFixed(2)} ${spec.symbol} @ ${Number(trigger_price).toFixed(spec.digits)}`);
    res.json({ ok: true, order: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/pending/:id', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not connected' });
  try {
    await pool.query("UPDATE pending_orders SET status = 'CANCELLED' WHERE id = $1", [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// --- 24/7 Server Auto-Trader Config & Telegram Test ---
app.post('/api/autotrade/config', requireAuth, async (req, res) => {
  const cfg = req.body || {};
  serverAutoConfig = { ...serverAutoConfig, ...cfg };
  if (pool) {
    await pool.query('UPDATE app_settings SET autotrade_json = $1::jsonb, updated_at = NOW() WHERE id = 1', [JSON.stringify(serverAutoConfig)]).catch(() => {});
  }
  pushServerAutoLog(`Server 24/7 Auto-Trader ${serverAutoConfig.enabled ? 'ENABLED' : 'PAUSED'} (Min ${serverAutoConfig.minConf}%)`, serverAutoConfig.enabled ? 'exec' : 'info');
  if (serverAutoConfig.enabled) ensureTwelveDataWS();
  else closeIdleWS();
  sendTelegram(`<b>AUREX 24/7 Auto-Trader</b>: ${serverAutoConfig.enabled ? 'ACTIVE (Monitoring 6 pairs)' : 'PAUSED'}`);
  res.json({ ok: true, config: serverAutoConfig, logs: serverAutoLogs });
});

app.post('/api/telegram/test', requireAuth, async (req, res) => {
  if (!HAS_TG) return res.status(400).json({ error: 'Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Railway Variables first.' });
  const ok = await sendTelegram('<b>AUREX PRO v5</b>\nTelegram trade alerts are connected and live!');
  res.json({ ok });
});

// --- Live Tick Hook: Trigger Pending Orders + 24/7 Server Auto-Trader ---
async function checkPendingAndServerAuto(id, q) {
  if (!pool) return;
  const spec = SPECS[id];
  if (!spec) return;

  // 0. Server-side SL / TP / Trailing Stop / Auto-BE (+1R) for all OPEN trades on this symbol
  const openSym = await pool.query("SELECT * FROM trades WHERE instrument_id = $1 AND status = 'OPEN'", [id]);
  for (const t of openSym.rows) {
    const cur = t.side === 'BUY' ? q.bid : q.ask;
    let sl = Number(t.stop_loss || 0), tp = Number(t.take_profit || 0), entry = Number(t.entry_price);
    const trail = Number(t.trailing_pips || 0);
    if (trail > 0) {
      const td = trail * spec.pipSize;
      if (t.side === 'BUY' && cur - td > sl) {
        sl = Number((cur - td).toFixed(spec.digits));
        await pool.query('UPDATE trades SET stop_loss = $1 WHERE id = $2', [sl, t.id]);
      } else if (t.side === 'SELL' && (sl === 0 || cur + td < sl)) {
        sl = Number((cur + td).toFixed(spec.digits));
        await pool.query('UPDATE trades SET stop_loss = $1 WHERE id = $2', [sl, t.id]);
      }
    }
    if (serverAutoConfig.enabled && serverAutoConfig.autoBe && sl > 0 && Math.abs(sl - entry) > spec.pipSize * 0.5) {
      const rDist = Math.abs(entry - sl), gain = t.side === 'BUY' ? (cur - entry) : (entry - cur);
      if (rDist > 0 && gain >= rDist) {
        const bePad = Number(t.spread_pips || spec.baseSpread) * spec.pipSize * 0.5;
        sl = roundPx(t.side === 'BUY' ? entry + bePad : entry - bePad, spec.digits);
        await pool.query('UPDATE trades SET stop_loss = $1 WHERE id = $2', [sl, t.id]);
        pushServerAutoLog(`Server Auto-BE (+1R): ${t.symbol} SL -> ${sl}`, 'be');
      }
    }
    const slHit = sl > 0 && ((t.side === 'BUY' && cur <= sl) || (t.side === 'SELL' && cur >= sl));
    const tpHit = tp > 0 && ((t.side === 'BUY' && cur >= tp) || (t.side === 'SELL' && cur <= tp));
    if (slHit || tpHit) {
      const reason = tpHit ? 'Take Profit Hit' : 'Stop Loss Hit';
      const pnl = Number(((t.side === 'BUY' ? (cur - entry) : (entry - cur)) * Number(t.lots) * spec.contractSize).toFixed(2));
      await pool.query("UPDATE trades SET status='CLOSED', exit_price=$1, pnl=$2, close_reason=$3, closed_at=NOW() WHERE id=$4", [cur, pnl, reason, t.id]);
      await pool.query('UPDATE app_settings SET balance = balance + $1, updated_at = NOW() WHERE id = 1', [pnl]);
      runtimeSettings.balance = Number(runtimeSettings.balance) + pnl;
      pushServerAutoLog(`Server ${reason}: ${t.symbol} (${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)})`, pnl >= 0 ? 'exec' : 'info');
      sendTelegram(`<b>AUREX ${reason}</b>\n${t.side} ${Number(t.lots).toFixed(2)} ${t.symbol} @ ${cur}\nP&amp;L: <b>${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}</b>`);
    }
  }

  const pRes = await pool.query("SELECT * FROM pending_orders WHERE instrument_id = $1 AND status = 'PENDING'", [id]);
  for (const o of pRes.rows) {
    const trig = Number(o.trigger_price);
    const hit =
      (o.order_type === 'BUY LIMIT' && q.ask <= trig) ||
      (o.order_type === 'BUY STOP' && q.ask >= trig) ||
      (o.order_type === 'SELL LIMIT' && q.bid >= trig) ||
      (o.order_type === 'SELL STOP' && q.bid <= trig);
    if (hit) {
      await pool.query("UPDATE pending_orders SET status = 'FILLED' WHERE id = $1", [o.id]);
      const fill = o.side === 'BUY' ? q.ask : q.bid;
      await pool.query(
        `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, trailing_pips, spread_pips, slippage_pips, latency_ms, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,'OPEN')`,
        [o.symbol, o.instrument_id, o.side, o.lots, fill, o.stop_loss, o.take_profit, o.trailing_pips || 0, q.spreadPips, runtimeSettings.latency_ms || 180]
      );
      pushServerAutoLog(`Pending FILLED: ${o.order_type} ${o.lots} ${o.symbol} @ ${fill}`, 'exec');
      sendTelegram(`<b>AUREX Pending Filled</b>\n${o.order_type} ${Number(o.lots).toFixed(2)} ${o.symbol} @ ${fill}`);
    }
  }

}

// --- Confirmed-Candle 24/7 Server Auto-Trader (Runs every 30s on closed candles, never raw tick noise!) ---
async function runServerCandleAutoTrader() {
  if (!pool || !HAS_TD || !serverAutoConfig.enabled) return;
  const tf = TF_PROFILES[serverAutoConfig.timeframe] ? serverAutoConfig.timeframe : '15m';
  const now = Date.now();
  try {
    const openRes = await pool.query("SELECT id, instrument_id FROM trades WHERE status = 'OPEN'");
    let openCount = openRes.rows.length;
    const openSet = new Set(openRes.rows.map(r => r.instrument_id));
    if (openCount >= (serverAutoConfig.maxPos || 3)) return;

    for (const id of Object.keys(SPECS)) {
      if (openCount >= (serverAutoConfig.maxPos || 3)) break;
      if (serverAutoConfig.pairs && serverAutoConfig.pairs[id] === false) continue;
      if (openSet.has(id)) continue;
      if (now - (serverAutoLastExec[id] || 0) < Math.max(60, Number(serverAutoConfig.cooldownSec || 300)) * 1000) continue;

      const bars = await fetchCandles(id, tf).catch(() => null);
      const sig = analyzeServerCandles(id, bars);
      if (!sig || sig.side === 'WAIT' || sig.conf < (serverAutoConfig.minConf || 72)) continue;

      const spec = SPECS[id];
      const q = liveQuotes[id] || makeBidAsk(id, sig.lastClose);
      const fill = sig.side === 'BUY' ? q.ask : q.bid;
      const { sl, tp, slDist } = calcSafeSlTp(id, sig.side, fill, sig.atr, tf, q.spreadPips);
      const riskUsd = (Number(runtimeSettings.balance || 10000) * Number(serverAutoConfig.riskPct || 1.0)) / 100;
      const rawLots = serverAutoConfig.lotMode === 'fixed'
        ? Number(serverAutoConfig.fixedLots || 0.10)
        : (riskUsd / Math.max(0.0001, slDist * spec.contractSize));
      const lots = Math.max(0.01, Math.min(20, Math.round(rawLots * 100) / 100));

      serverAutoLastExec[id] = now;
      openCount++;
      openSet.add(id);
      await pool.query(
        `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, spread_pips, slippage_pips, latency_ms, ai_confidence, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,$10,'OPEN')`,
        [spec.symbol, id, sig.side, lots, fill, sl, tp, q.spreadPips, runtimeSettings.latency_ms || 180, sig.conf]
      );
      pushServerAutoLog(`24/7 AUTO [${tf}] ${sig.side} ${lots.toFixed(2)} ${spec.symbol} @ ${fill} | SL ${sl} · TP ${tp} (${sig.conf}%)`, 'exec');
      sendTelegram(`<b>AUREX 24/7 Auto [${tf}]</b>\n${sig.side} ${lots.toFixed(2)} ${spec.symbol} @ ${fill}\nSL: ${sl} | TP: ${tp} | Spr: ${q.spreadPips}p | AI: ${sig.conf}%`);
      break;
    }
  } catch (e) {
    console.error('[Server Auto-Trader]', e.message);
  }
}
setInterval(runServerCandleAutoTrader, 30000);

app.get('/healthz', (req, res) => res.json({ status: 'ok', db: Boolean(pool), td: HAS_TD, ws: tdWsConnected }));
app.use(express.static(path.join(__dirname, 'public')));

process.on('SIGTERM', () => { if (tdWs) tdWs.close(); if (pool) pool.end().catch(() => {}); process.exit(0); });

initDatabase()
  .then(() => app.listen(PORT, '0.0.0.0', () => { console.log(`[AUREX PRO v6 Final] Port ${PORT} | TwelveData WS ready: ${HAS_TD} | Telegram: ${HAS_TG}`); if (serverAutoConfig.enabled && HAS_TD) ensureTwelveDataWS(); }))
  .catch(err => { console.error(err); process.exit(1); });
