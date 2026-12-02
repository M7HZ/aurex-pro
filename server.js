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
  enabled: false,
  timeframe: '5m',
  minConf: 73,
  riskPct: 1.0,
  lotMode: 'pct',
  fixedLots: 0.10,
  maxPos: 3,
  cooldownSec: 120,
  autoBe: true,
  autoPartial: true,
  autoInval: true,
  sessionFilter: true,
  maxConsecSl: 2,
  dailyTargetR: 4.0,
  execMode: 'PAPER', // 'PAPER' | 'METAAPI_MT5'
  pairs: { XAUUSD: true, XAGUSD: true, WTI: true, EURUSD: true, GBPUSD: true, BTCUSD: true }
};

let metaApiConfig = {
  enabled: false,
  region: (process.env.METAAPI_REGION || 'london').trim(),
  accountId: (process.env.METAAPI_ACCOUNT_ID || '').trim(),
  token: (process.env.METAAPI_TOKEN || '').trim(),
  symbols: {
    XAUUSD: 'XAUUSD+',
    XAGUSD: 'XAGUSD',
    WTI: 'USOUSD',
    EURUSD: 'EURUSD',
    GBPUSD: 'GBPUSD',
    BTCUSD: 'BTCUSD'
  }
};

let dailyGuardState = {
  dateKey: new Date().toISOString().slice(0, 10),
  consecSl: 0,
  dailyR: 0,
  dailyUsd: 0,
  wins: 0,
  losses: 0,
  paused: false,
  reason: ''
};

function resetDailyGuardIfNewDay() {
  const today = new Date().toISOString().slice(0, 10);
  if (dailyGuardState.dateKey !== today) {
    dailyGuardState = { dateKey: today, consecSl: 0, dailyR: 0, dailyUsd: 0, wins: 0, losses: 0, paused: false, reason: '' };
  }
}

function recordTradeOutcomeToGuard(pnlUsd, slDistUsd) {
  resetDailyGuardIfNewDay();
  const rVal = slDistUsd > 0 ? (pnlUsd / slDistUsd) : (pnlUsd >= 0 ? 1.0 : -1.0);
  dailyGuardState.dailyUsd = Number((dailyGuardState.dailyUsd + pnlUsd).toFixed(2));
  dailyGuardState.dailyR = Number((dailyGuardState.dailyR + rVal).toFixed(2));
  if (pnlUsd > 0.01) {
    dailyGuardState.wins += 1;
    dailyGuardState.consecSl = 0;
  } else if (pnlUsd < -0.01) {
    dailyGuardState.losses += 1;
    dailyGuardState.consecSl += 1;
  }
  const maxSl = Number(serverAutoConfig.maxConsecSl || 2);
  const targetR = Number(serverAutoConfig.dailyTargetR || 4.0);
  if (maxSl > 0 && dailyGuardState.consecSl >= maxSl) {
    dailyGuardState.paused = true;
    dailyGuardState.reason = `Paused after ${dailyGuardState.consecSl} consecutive SLs`;
    pushServerAutoLog(`Daily Guard: ${dailyGuardState.reason}`, 'warn');
    sendTelegram(`<b>AUREX Daily Guard</b>\nAuto-Trader paused: ${dailyGuardState.consecSl} consecutive SLs hit.`);
  } else if (targetR > 0 && dailyGuardState.dailyR >= targetR) {
    dailyGuardState.paused = true;
    dailyGuardState.reason = `Daily profit locked (+${dailyGuardState.dailyR.toFixed(2)}R)`;
    pushServerAutoLog(`Daily Guard: ${dailyGuardState.reason}`, 'exec');
    sendTelegram(`<b>AUREX Profit Locked</b>\nAuto-Trader paused at +${dailyGuardState.dailyR.toFixed(2)}R ($${dailyGuardState.dailyUsd.toFixed(2)})!`);
  }
}

const serverAutoLastExec = {};
const serverAutoLogs = [];
const serverTickWindow = {};
const lastScannerCache = {};
function pushServerAutoLog(msg, tone = 'info') {
  serverAutoLogs.unshift({ ts: new Date().toISOString().slice(11, 19), msg, tone });
  if (serverAutoLogs.length > 60) serverAutoLogs.pop();
}

const SPECS = {
  XAUUSD: { tdSymbol: 'XAU/USD', symbol: 'XAU/USD', digits: 2, pipSize: 0.1,    contractSize: 100,    baseSpread: 2.8,  minSlPips: 35  },
  XAGUSD: { tdSymbol: 'XAG/USD', symbol: 'XAG/USD', digits: 3, pipSize: 0.01,   contractSize: 5000,   baseSpread: 2.2,  minSlPips: 18  },
  WTI:    { tdSymbol: 'WTI/USD', symbol: 'WTI/USD', digits: 3, pipSize: 0.01,   contractSize: 100,    baseSpread: 3.2,  minSlPips: 35  },
  GBPUSD: { tdSymbol: 'GBP/USD', symbol: 'GBP/USD', digits: 5, pipSize: 0.0001, contractSize: 100000, baseSpread: 1.5,  minSlPips: 14  },
  EURUSD: { tdSymbol: 'EUR/USD', symbol: 'EUR/USD', digits: 5, pipSize: 0.0001, contractSize: 100000, baseSpread: 1.1,  minSlPips: 10  },
  BTCUSD: { tdSymbol: 'BTC/USD', symbol: 'BTC/USD', digits: 2, pipSize: 1.0,    contractSize: 1,      baseSpread: 24.0, minSlPips: 250 }
};

// Matched 1:1 with TradingView v6 Timeframe Scaler (SL, TP1 R:R, TP2 R:R)
const TF_PROFILES = {
  '1m':  { slAtr: 1.8, tp1Rr: 1.4, tp2Rr: 2.2, minMult: 0.7 },
  '5m':  { slAtr: 2.0, tp1Rr: 1.5, tp2Rr: 2.5, minMult: 1.0 },
  '15m': { slAtr: 2.3, tp1Rr: 1.6, tp2Rr: 2.8, minMult: 1.4 },
  '1h':  { slAtr: 2.6, tp1Rr: 1.8, tp2Rr: 3.2, minMult: 2.2 },
  '4h':  { slAtr: 3.0, tp1Rr: 2.0, tp2Rr: 3.8, minMult: 3.5 }
};

function roundPx(val, digits) {
  return Number(Number(val).toFixed(digits));
}

function calcSafeSlTp(id, side, entry, atr, tf, spreadPips) {
  const s = SPECS[id];
  const prof = TF_PROFILES[tf] || TF_PROFILES['5m'];
  const spPips = Math.max(0, Number(spreadPips ?? s.baseSpread));
  const spreadPx = spPips * s.pipSize;
  const spreadBuf = Math.max(atr * 0.25, spreadPx);
  const minFloorPx = s.minSlPips * prof.minMult * s.pipSize;
  const atrVal = Math.max(0, Number(atr) || 0);
  const slDist = Math.max(atrVal * prof.slAtr + spreadBuf, minFloorPx, spreadPx * 4.0);
  const tp1Dist = slDist * prof.tp1Rr + spreadBuf;
  const tp2Dist = slDist * prof.tp2Rr + spreadBuf;
  const sl = side === 'BUY' ? roundPx(entry - slDist, s.digits) : roundPx(entry + slDist, s.digits);
  const tp1 = side === 'BUY' ? roundPx(entry + tp1Dist, s.digits) : roundPx(entry - tp1Dist, s.digits);
  const tp2 = side === 'BUY' ? roundPx(entry + tp2Dist, s.digits) : roundPx(entry - tp2Dist, s.digits);
  return { sl, tp: tp2, tp1, tp2, slDist, tp1Dist, tp2Dist, spreadPx, rr1: prof.tp1Rr, rr2: prof.tp2Rr };
}

function sanitizeManualSlTp(id, side, entry, rawSl, rawTp, spreadPips, tf = '5m') {
  const s = SPECS[id];
  const spPx = Math.max(0, Number(spreadPips ?? s.baseSpread)) * s.pipSize;
  const minDist = Math.max(spPx * 2.5, s.pipSize * 4);
  const fallback = calcSafeSlTp(id, side, entry, 0, tf, spreadPips);
  let sl = Number(rawSl), tp = Number(rawTp);
  if (side === 'BUY') {
    if (!Number.isFinite(sl) || sl >= entry - minDist) sl = fallback.sl;
    if (!Number.isFinite(tp) || tp <= entry + minDist) tp = fallback.tp2;
  } else {
    if (!Number.isFinite(sl) || sl <= entry + minDist) sl = fallback.sl;
    if (!Number.isFinite(tp) || tp >= entry - minDist) tp = fallback.tp2;
  }
  const slDist = Math.abs(entry - sl);
  const prof = TF_PROFILES[tf] || TF_PROFILES['5m'];
  const tp1 = side === 'BUY' ? roundPx(entry + slDist * prof.tp1Rr, s.digits) : roundPx(entry - slDist * prof.tp1Rr, s.digits);
  return { sl: roundPx(sl, s.digits), tp: roundPx(tp, s.digits), tp1 };
}

// TradingView v6 Scalp Intelligence Engine (EMA 20/50/100 + Close Strength >= 58% + Volume Boost + S/D Zone Protection)
function analyzeServerCandles(id, bars) {
  const s = SPECS[id];
  if (!Array.isArray(bars) || bars.length < 55) return null;
  const closed = bars.slice(0, -1);
  const closes = closed.map(b => Number(b.close));
  const ema = (vals, p) => {
    const k = 2 / (p + 1);
    const out = [vals[0]];
    for (let i = 1; i < vals.length; i++) out.push(vals[i] * k + out[i - 1] * (1 - k));
    return out;
  };
  const e20Arr = ema(closes, 20), e50Arr = ema(closes, 50);
  const e100Arr = ema(closes, Math.min(100, closes.length));
  const lastIdx = closed.length - 1;
  const ema20 = e20Arr[lastIdx], ema20Prev = e20Arr[Math.max(0, lastIdx - 1)];
  const ema50 = e50Arr[lastIdx], ema100 = e100Arr[lastIdx];

  let avgG = 0, avgL = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1], g = Math.max(0, d), l = Math.max(0, -d);
    if (i <= 14) { avgG += g / 14; avgL += l / 14; }
    else { avgG = (avgG * 13 + g) / 14; avgL = (avgL * 13 + l) / 14; }
  }
  const rsi = avgL === 0 ? 100 : 100 - (100 / (1 + avgG / avgL));

  let smTr = 0, smPDm = 0, smMDm = 0, adx = 20;
  for (let i = 1; i < closed.length; i++) {
    const tr = Math.max(closed[i].high - closed[i].low, Math.abs(closed[i].high - closed[i - 1].close), Math.abs(closed[i].low - closed[i - 1].close));
    const upM = closed[i].high - closed[i - 1].high;
    const dnM = closed[i - 1].low - closed[i].low;
    const pDm = (upM > dnM && upM > 0) ? upM : 0;
    const mDm = (dnM > upM && dnM > 0) ? dnM : 0;
    if (i <= 14) { smTr += tr; smPDm += pDm; smMDm += mDm; }
    else {
      smTr = smTr - smTr / 14 + tr;
      smPDm = smPDm - smPDm / 14 + pDm;
      smMDm = smMDm - smMDm / 14 + mDm;
      const pDi = smTr > 0 ? (smPDm / smTr) * 100 : 0;
      const mDi = smTr > 0 ? (smMDm / smTr) * 100 : 0;
      const dx = (pDi + mDi) > 0 ? (Math.abs(pDi - mDi) / (pDi + mDi)) * 100 : 0;
      adx = (adx * 13 + dx) / 14;
    }
  }
  const atr = Math.max(s.pipSize * 4, smTr / 14);
  const trendStrong = adx >= 18;

  // Supply & Demand pivot zones (pivotLen = 10)
  const pivotLen = 10;
  let supTop = null, supBot = null, demTop = null, demBot = null;
  for (let i = pivotLen; i < closed.length - pivotLen; i++) {
    let isHi = true, isLo = true;
    for (let j = i - pivotLen; j <= i + pivotLen; j++) {
      if (j !== i && closed[j].high >= closed[i].high) isHi = false;
      if (j !== i && closed[j].low <= closed[i].low) isLo = false;
    }
    if (isHi) { supTop = closed[i].high; supBot = supTop - atr * 0.85; }
    if (isLo) { demBot = closed[i].low; demTop = demBot + atr * 0.85; }
  }

  const b = closed[lastIdx];
  const prevClose = closes[Math.max(0, lastIdx - 1)];
  const lastClose = b.close;
  const inSupZone = supTop !== null && lastClose <= supTop && lastClose >= supBot;
  const inDemZone = demTop !== null && lastClose <= demTop && lastClose >= demBot;

  const vols = closed.slice(Math.max(0, lastIdx - 19)).map(x => Number(x.volume || 0));
  const avgVol = vols.reduce((a, c) => a + c, 0) / Math.max(1, vols.length);
  const volOk = !b.volume || avgVol === 0 || b.volume >= avgVol * 0.95;

  const rng = Math.max(s.pipSize, b.high - b.low);
  const closePosBull = (b.close - b.low) / rng >= 0.58;
  const closePosBear = (b.high - b.close) / rng >= 0.58;
  const emaSep = Math.abs(ema20 - ema50);
  const sepOk = emaSep >= atr * 0.22;
  const bodyBull = b.close - b.open;
  const bodyBear = b.open - b.close;

  const isBullTrend = ema20 > ema50 && sepOk && lastClose > ema100 && trendStrong;
  const isBearTrend = ema20 < ema50 && sepOk && lastClose < ema100 && trendStrong;

  let side = 'WAIT', conf = 50, bias = isBullTrend ? 'BULL' : isBearTrend ? 'BEAR' : 'WAIT', reason = 'Consolidating';

  if (isBullTrend) {
    conf = Math.min(95, Math.round(60 + Math.max(0, rsi - 48) * 0.85 + Math.min(12, (emaSep / atr) * 6) + (lastClose > ema100 ? 6 : 0) + (volOk ? 5 : 0)));
    const pullback = b.low <= ema20 * 1.0015 || prevClose <= ema20Prev;
    const candleOk = ema20 > ema20Prev && lastClose > ema20 && closePosBull && bodyBull >= atr * 0.22 && bodyBull <= atr * 1.8 && rsi >= 49 && rsi <= 68;
    if (inSupZone) {
      reason = 'In Supply Zone (BUY blocked)';
    } else if (pullback && candleOk && conf >= (serverAutoConfig.minConf || 73)) {
      side = 'BUY';
      reason = 'EMA20 Pullback + Strong Close + EMA100 Bull';
    } else {
      reason = 'Bull trend — waiting for EMA20 pullback';
    }
  } else if (isBearTrend) {
    conf = Math.min(95, Math.round(60 + Math.max(0, 52 - rsi) * 0.85 + Math.min(12, (emaSep / atr) * 6) + (lastClose < ema100 ? 6 : 0) + (volOk ? 5 : 0)));
    const pullback = b.high >= ema20 * 0.9985 || prevClose >= ema20Prev;
    const candleOk = ema20 < ema20Prev && lastClose < ema20 && closePosBear && bodyBear >= atr * 0.22 && bodyBear <= atr * 1.8 && rsi <= 51 && rsi >= 32;
    if (inDemZone) {
      reason = 'In Demand Zone (SELL blocked)';
    } else if (pullback && candleOk && conf >= (serverAutoConfig.minConf || 73)) {
      side = 'SELL';
      reason = 'EMA20 Pullback + Strong Close + EMA100 Bear';
    } else {
      reason = 'Bear trend — waiting for EMA20 pullback';
    }
  }

  const invalidBuy = ema20 < ema50 && lastClose < ema20 && rsi < 46;
  const invalidSell = ema20 > ema50 && lastClose > ema20 && rsi > 54;

  return {
    side, bias, conf, ema20, ema50, ema100, rsi, atr, adx: Math.round(adx), lastClose,
    inSupZone, inDemZone, supTop, supBot, demTop, demBot, volOk, reason,
    invalidBuy, invalidSell
  };
}

// --- MetaApi (MT5 Cloud REST API v1) Helpers ---
function getMetaCreds() {
  const token = (metaApiConfig.token || process.env.METAAPI_TOKEN || '').trim();
  const accountId = (metaApiConfig.accountId || process.env.METAAPI_ACCOUNT_ID || '').trim();
  const region = (metaApiConfig.region || process.env.METAAPI_REGION || 'london').trim();
  return { token, accountId, region, ready: Boolean(token && accountId) };
}

async function metaApiRequest(method, endpoint, body = null) {
  const { token, accountId, region, ready } = getMetaCreds();
  if (!ready) throw new Error('MetaApi Token or Account ID not configured');
  const baseUrl = `https://mt-client-api-v1.${region}.agiliumtrade.ai/users/current/accounts/${encodeURIComponent(accountId)}`;
  const opts = {
    method,
    headers: { 'Accept': 'application/json', 'auth-token': token }
  };
  if (body) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const r = await fetch(`${baseUrl}${endpoint}`, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new Error(data.message || data.error || `MetaApi HTTP ${r.status}`);
  }
  return data;
}

function getMetaSymbol(instrumentId) {
  return (metaApiConfig.symbols && metaApiConfig.symbols[instrumentId]) || SPECS[instrumentId]?.symbol.replace('/', '') || instrumentId;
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
  const ttl = tf === '1m' ? 20000 : tf === '5m' ? 35000 : 60000;
  if (cached && Date.now() - cached.fetchedAt < ttl) return cached.candles;

  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(spec.tdSymbol)}&interval=${TF_MAP[tf] || '5min'}&outputsize=170&apikey=${encodeURIComponent(TD_KEY)}`;
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.status === 'error' || !Array.isArray(data.values)) return cached ? cached.candles : null;

  const candles = data.values.slice().reverse().map(v => ({
    time: new Date(v.datetime.replace(' ', 'T') + 'Z').getTime(),
    open: Number(v.open), high: Number(v.high), low: Number(v.low), close: Number(v.close), volume: Number(v.volume || 150)
  }));
  if (candles.length) {
    candleCache.set(key, { fetchedAt: Date.now(), candles });
    if (!liveQuotes[id]) liveQuotes[id] = makeBidAsk(id, candles[candles.length - 1].close);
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
    if (rows[0].autotrade_json) serverAutoConfig = { ...serverAutoConfig, ...rows[0].autotrade_json };
    if (rows[0].metaapi_json) metaApiConfig = { ...metaApiConfig, ...rows[0].metaapi_json };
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
  res.json({ authenticated: Boolean(s), dbConnected: Boolean(pool), liveFeed: HAS_TD, wsLive: tdWsConnected, metaReady: getMetaCreds().ready, mode: 'aurex_v7_metaapi' });
});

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
  const id = String(req.query.id || 'XAUUSD'), tf = String(req.query.tf || '5m');
  try {
    const candles = await fetchCandles(id, tf);
    if (!candles) return res.status(503).json({ error: 'Live candles unavailable' });
    const sig = analyzeServerCandles(id, candles);
    const q = liveQuotes[id] || makeBidAsk(id, candles[candles.length - 1].close);
    const plan = sig ? calcSafeSlTp(id, sig.side === 'SELL' ? 'SELL' : 'BUY', q.mid, sig.atr, tf, q.spreadPips) : null;
    res.json({ id, tf, candles, quote: q, signal: sig, plan });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.get('/api/scanner', requireAuth, async (req, res) => {
  const tf = TF_PROFILES[req.query.tf] ? String(req.query.tf) : (serverAutoConfig.timeframe || '5m');
  const results = {};
  await Promise.all(Object.keys(SPECS).map(async (id) => {
    try {
      const bars = await fetchCandles(id, tf);
      const sig = bars ? analyzeServerCandles(id, bars) : null;
      const q = liveQuotes[id] || (sig ? makeBidAsk(id, sig.lastClose) : null);
      const plan = sig && q ? calcSafeSlTp(id, sig.side === 'SELL' ? 'SELL' : 'BUY', q.mid, sig.atr, tf, q.spreadPips) : null;
      results[id] = { id, tf, quote: q, signal: sig, plan };
      if (sig) lastScannerCache[id] = results[id];
    } catch (e) {
      results[id] = lastScannerCache[id] || { id, tf, quote: liveQuotes[id] || null, signal: null, plan: null };
    }
  }));
  res.json({ tf, results });
});

app.get('/api/state', requireAuth, async (req, res) => {
  if (!pool) return res.json({ dbConnected: false });
  resetDailyGuardIfNewDay();
  try {
    const [settings, trades, alerts, levels, pRes] = await Promise.all([
      pool.query('SELECT * FROM app_settings WHERE id = 1'),
      pool.query('SELECT * FROM trades ORDER BY opened_at DESC LIMIT 150'),
      pool.query('SELECT * FROM alert_rules ORDER BY id DESC'),
      pool.query('SELECT * FROM chart_levels ORDER BY id DESC'),
      pool.query("SELECT * FROM pending_orders WHERE status = 'PENDING' ORDER BY id DESC LIMIT 50")
    ]);
    if (settings.rows[0]?.autotrade_json) serverAutoConfig = { ...serverAutoConfig, ...settings.rows[0].autotrade_json };
    if (settings.rows[0]?.metaapi_json) metaApiConfig = { ...metaApiConfig, ...settings.rows[0].metaapi_json };
    const creds = getMetaCreds();
    const safeMeta = {
      enabled: Boolean(metaApiConfig.enabled),
      region: creds.region,
      accountId: creds.accountId,
      hasToken: Boolean(creds.token),
      ready: creds.ready,
      symbols: metaApiConfig.symbols
    };
    res.json({
      dbConnected: true,
      liveFeed: HAS_TD,
      telegramReady: HAS_TG,
      settings: settings.rows[0],
      trades: trades.rows,
      pendingOrders: pRes.rows,
      autoConfig: serverAutoConfig,
      autoLogs: serverAutoLogs,
      dailyGuard: dailyGuardState,
      metaApi: safeMeta,
      quotes: liveQuotes,
      alerts: alerts.rows,
      levels: levels.rows
    });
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

// --- MetaApi Configuration & Live Account Sync ---
app.post('/api/metaapi/config', requireAuth, async (req, res) => {
  const body = req.body || {};
  metaApiConfig = {
    enabled: body.enabled !== undefined ? Boolean(body.enabled) : metaApiConfig.enabled,
    region: String(body.region || metaApiConfig.region || 'london').trim(),
    accountId: body.accountId !== undefined ? String(body.accountId).trim() : metaApiConfig.accountId,
    token: (body.token && String(body.token).trim() && !String(body.token).includes('***')) ? String(body.token).trim() : metaApiConfig.token,
    symbols: body.symbols ? { ...metaApiConfig.symbols, ...body.symbols } : metaApiConfig.symbols
  };
  if (pool) {
    await pool.query('UPDATE app_settings SET metaapi_json = $1::jsonb, updated_at = NOW() WHERE id = 1', [JSON.stringify(metaApiConfig)]).catch(() => {});
  }
  res.json({ ok: true, ready: getMetaCreds().ready });
});

app.post('/api/metaapi/test', requireAuth, async (req, res) => {
  try {
    const [info, positions] = await Promise.all([
      metaApiRequest('GET', '/account-information'),
      metaApiRequest('GET', '/positions')
    ]);
    pushServerAutoLog(`MetaApi Connected: ${info.broker || 'MT5'} #${info.login || ''} ($${Number(info.equity || 0).toFixed(2)})`, 'exec');
    res.json({ ok: true, account: info, positions });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get('/api/metaapi/account', requireAuth, async (req, res) => {
  if (!getMetaCreds().ready) return res.json({ connected: false });
  try {
    const [info, positions] = await Promise.all([
      metaApiRequest('GET', '/account-information'),
      metaApiRequest('GET', '/positions')
    ]);
    res.json({ connected: true, account: info, positions });
  } catch (e) {
    res.json({ connected: false, error: e.message });
  }
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

app.post('/api/trades/open', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { instrument_id, side, lots, stop_loss, take_profit, trailing_pips, ai_confidence, fallback_mid, exec_venue, timeframe } = req.body;
  const spec = SPECS[instrument_id]; if (!spec) return res.status(400).json({ error: 'Invalid instrument' });

  const cleanLots = Math.max(0.01, Math.min(50, Math.round(Number(lots) * 100) / 100));
  const venue = exec_venue === 'METAAPI_MT5' ? 'METAAPI_MT5' : (serverAutoConfig.execMode === 'METAAPI_MT5' && getMetaCreds().ready && exec_venue !== 'PAPER' ? 'METAAPI_MT5' : 'PAPER');

  if (venue === 'METAAPI_MT5') {
    try {
      const mSym = getMetaSymbol(instrument_id);
      let mPrice = null;
      try { mPrice = await metaApiRequest('GET', `/symbols/${encodeURIComponent(mSym)}/current-price`); } catch (_) {}
      const refMid = mPrice ? ((Number(mPrice.bid) + Number(mPrice.ask)) / 2) : Number(liveQuotes[instrument_id]?.mid || fallback_mid);
      const fillPrice = mPrice ? Number(side === 'BUY' ? mPrice.ask : mPrice.bid) : Number(liveQuotes[instrument_id]?.[side === 'BUY' ? 'ask' : 'bid'] || fallback_mid);
      const safe = sanitizeManualSlTp(instrument_id, side, fillPrice || refMid, stop_loss, take_profit, liveQuotes[instrument_id]?.spreadPips ?? spec.baseSpread, timeframe || '5m');
      const tradeResp = await metaApiRequest('POST', '/trade', {
        actionType: side === 'BUY' ? 'ORDER_TYPE_BUY' : 'ORDER_TYPE_SELL',
        symbol: mSym,
        volume: cleanLots,
        stopLoss: safe.sl,
        takeProfit: safe.tp,
        comment: 'AUREX_PRO'
      });
      const metaPosId = String(tradeResp.positionId || tradeResp.orderId || '');
      const { rows } = await pool.query(
        `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, tp1_price, trailing_pips, spread_pips, slippage_pips, latency_ms, ai_confidence, exec_venue, meta_position_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,0,$11,'METAAPI_MT5',$12) RETURNING *`,
        [mSym, instrument_id, side, cleanLots, fillPrice, safe.sl, safe.tp, safe.tp1, Number(trailing_pips || 0), liveQuotes[instrument_id]?.spreadPips ?? spec.baseSpread, ai_confidence || null, metaPosId]
      );
      pushServerAutoLog(`MT5 LIVE ${side} ${cleanLots} ${mSym} @ ${fillPrice} (#${metaPosId})`, 'exec');
      sendTelegram(`<b>AUREX MT5 Opened</b>\n${side} ${cleanLots.toFixed(2)} ${mSym} @ ${fillPrice}\nSL: ${safe.sl} | TP1: ${safe.tp1} | TP2: ${safe.tp}`);
      return res.json({ ok: true, trade: rows[0], fillPrice, venue: 'METAAPI_MT5', metaResponse: tradeResp });
    } catch (err) {
      return res.status(502).json({ error: `MetaApi MT5 Error: ${err.message}` });
    }
  }

  const lat = Math.max(0, Math.round(runtimeSettings.latency_ms * (0.7 + Math.random() * 0.6)));
  if (lat > 0) await sleep(Math.min(lat, 600));

  const fallbackPx = Number(fallback_mid);
  if (!liveQuotes[instrument_id] && (!Number.isFinite(fallbackPx) || fallbackPx <= 0)) {
    return res.status(400).json({ error: 'Live quote unavailable — wait 2s and retry' });
  }
  const liveQ = liveQuotes[instrument_id] || makeBidAsk(instrument_id, fallbackPx);
  const slipPips = Number((Math.random() * runtimeSettings.max_slip_pips).toFixed(2));
  const slipPx = slipPips * spec.pipSize;
  const fillPrice = Number((side === 'BUY' ? (liveQ.ask + slipPx) : (liveQ.bid - slipPx)).toFixed(spec.digits));
  const safe = sanitizeManualSlTp(instrument_id, side, fillPrice, stop_loss, take_profit, liveQ.spreadPips, timeframe || '5m');

  try {
    const { rows } = await pool.query(
      `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, tp1_price, trailing_pips, spread_pips, slippage_pips, latency_ms, ai_confidence, exec_venue)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'PAPER') RETURNING *`,
      [spec.symbol, instrument_id, side, cleanLots, fillPrice, safe.sl, safe.tp, safe.tp1, Number(trailing_pips || 0), liveQ.spreadPips, slipPips, lat, ai_confidence || null]
    );
    sendTelegram(`<b>AUREX Paper Opened</b>\n${side} ${cleanLots.toFixed(2)} ${spec.symbol} @ ${fillPrice}\nSL: ${safe.sl} | TP1: ${safe.tp1} | TP2: ${safe.tp}`);
    res.json({ ok: true, trade: rows[0], fillPrice, slipPips, latencyMs: lat, venue: 'PAPER' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch('/api/trades/:id', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { stop_loss, take_profit, trailing_pips } = req.body;
  try {
    const ex = await pool.query('SELECT * FROM trades WHERE id=$1 AND status=$2', [req.params.id, 'OPEN']);
    const t = ex.rows[0];
    if (t && t.exec_venue === 'METAAPI_MT5' && t.meta_position_id && (stop_loss || take_profit)) {
      await metaApiRequest('POST', '/trade', {
        actionType: 'POSITION_MODIFY',
        positionId: t.meta_position_id,
        stopLoss: Number(stop_loss || t.stop_loss),
        takeProfit: Number(take_profit || t.take_profit)
      }).catch(e => pushServerAutoLog(`MT5 Modify warn: ${e.message}`, 'warn'));
    }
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

    if (t.exec_venue === 'METAAPI_MT5' && t.meta_position_id) {
      await metaApiRequest('POST', '/trade', {
        actionType: 'POSITION_CLOSE_ID',
        positionId: t.meta_position_id
      }).catch(e => pushServerAutoLog(`MT5 Close warn: ${e.message}`, 'warn'));
    } else {
      const lat = Math.max(0, Math.round(runtimeSettings.latency_ms * (0.7 + Math.random() * 0.6)));
      if (lat > 0) await sleep(Math.min(lat, 600));
    }

    const liveQ = liveQuotes[t.instrument_id];
    const slipPips = t.exec_venue === 'METAAPI_MT5' ? 0 : Number((Math.random() * runtimeSettings.max_slip_pips).toFixed(2));
    const slipPx = slipPips * spec.pipSize;
    const baseClose = Number(exit_price) || (liveQ ? (t.side === 'BUY' ? liveQ.bid : liveQ.ask) : Number(t.entry_price));
    const closePx = Number((t.side === 'BUY' ? (baseClose - slipPx) : (baseClose + slipPx)).toFixed(spec.digits));
    const pnl = Number(((t.side === 'BUY' ? (closePx - Number(t.entry_price)) : (Number(t.entry_price) - closePx)) * Number(t.lots) * spec.contractSize).toFixed(2));
    const slDistUsd = Math.abs(Number(t.entry_price) - Number(t.stop_loss)) * Number(t.lots) * spec.contractSize;

    const { rows } = await pool.query(
      `UPDATE trades SET status='CLOSED', exit_price=$1, pnl=$2, close_reason=$3, closed_at=NOW() WHERE id=$4 RETURNING *`,
      [closePx, pnl, close_reason || 'Closed at Market', req.params.id]
    );
    if (t.exec_venue !== 'METAAPI_MT5') {
      await pool.query('UPDATE app_settings SET balance = balance + $1, updated_at = NOW() WHERE id = 1', [pnl]);
      runtimeSettings.balance += pnl;
    }
    recordTradeOutcomeToGuard(pnl, slDistUsd);
    sendTelegram(`<b>AUREX Closed (${close_reason || 'Market'})</b>\n${t.side} ${Number(t.lots).toFixed(2)} ${t.symbol} @ ${closePx}\nP&amp;L: <b>${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}</b>`);
    res.json({ ok: true, trade: rows[0], pnl, slipPips });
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
    dailyGuardState = { dateKey: new Date().toISOString().slice(0, 10), consecSl: 0, dailyR: 0, dailyUsd: 0, wins: 0, losses: 0, paused: false, reason: '' };
    serverAutoLogs.length = 0;
    res.json({ ok: true, balance: 10000.00 });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/trades/:id/partial', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not connected' });
  try {
    const tRes = await pool.query("SELECT * FROM trades WHERE id = $1 AND status = 'OPEN'", [req.params.id]);
    if (!tRes.rows.length) return res.status(404).json({ error: 'Open trade not found' });
    const t = tRes.rows[0], spec = SPECS[t.instrument_id];
    const closeLots = Number((Number(t.lots) / 2).toFixed(2));
    const remLots = Number((Number(t.lots) - closeLots).toFixed(2));
    if (closeLots < 0.01 || remLots < 0.01) return res.status(400).json({ error: 'Lot size too small to split 50%' });

    if (t.exec_venue === 'METAAPI_MT5' && t.meta_position_id) {
      await metaApiRequest('POST', '/trade', {
        actionType: 'POSITION_PARTIAL',
        positionId: t.meta_position_id,
        volume: closeLots
      });
    }

    const q = liveQuotes[t.instrument_id] || makeBidAsk(t.instrument_id, Number(t.entry_price));
    const slipPips = t.exec_venue === 'METAAPI_MT5' ? 0 : Number((Math.random() * Number(runtimeSettings.max_slip_pips || 0.4)).toFixed(2));
    const slipPx = slipPips * spec.pipSize;
    const exitPx = t.side === 'BUY' ? Number((q.bid - slipPx).toFixed(spec.digits)) : Number((q.ask + slipPx).toFixed(spec.digits));
    const pnl = Number(((t.side === 'BUY' ? (exitPx - Number(t.entry_price)) : (Number(t.entry_price) - exitPx)) * closeLots * spec.contractSize).toFixed(2));
    await pool.query('UPDATE trades SET lots = $1 WHERE id = $2', [remLots, t.id]);
    await pool.query(
      `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, exit_price, stop_loss, take_profit, tp1_price, tp1_hit, spread_pips, slippage_pips, latency_ms, pnl, ai_confidence, exec_venue, status, close_reason, opened_at, closed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE,$10,$11,$12,$13,$14,$15,'CLOSED','Partial 50% (TP1)',$16,NOW())`,
      [t.symbol, t.instrument_id, t.side, closeLots, t.entry_price, exitPx, t.stop_loss, t.take_profit, t.tp1_price, t.spread_pips, slipPips, runtimeSettings.latency_ms || 180, pnl, t.ai_confidence, t.exec_venue || 'PAPER', t.opened_at]
    );
    if (t.exec_venue !== 'METAAPI_MT5') {
      await pool.query('UPDATE app_settings SET balance = balance + $1, updated_at = NOW() WHERE id = 1', [pnl]);
      runtimeSettings.balance = Number(runtimeSettings.balance) + pnl;
    }
    sendTelegram(`<b>AUREX Partial 50%</b>\n${t.side} ${closeLots} ${t.symbol} @ ${exitPx}\nP&amp;L: <b>${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}</b> (${remLots} lots running)`);
    res.json({ ok: true, pnl, exitPx, closeLots, remLots });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/pending', requireAuth, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not connected' });
  try {
    const { instrument_id, order_type, side, lots, trigger_price, stop_loss, take_profit, trailing_pips, timeframe } = req.body || {};
    const spec = SPECS[instrument_id];
    if (!spec) return res.status(400).json({ error: 'Unknown instrument' });
    const trig = Number(trigger_price);
    if (!Number.isFinite(trig) || trig <= 0) return res.status(400).json({ error: 'Invalid trigger price' });
    const cleanSide = (order_type && String(order_type).startsWith('SELL')) ? 'SELL' : (side === 'SELL' ? 'SELL' : 'BUY');
    const cleanLots = Math.max(0.01, Math.min(50, Math.round((Number(lots) || 0.1) * 100) / 100));
    const q = liveQuotes[instrument_id];
    const safe = sanitizeManualSlTp(instrument_id, cleanSide, trig, stop_loss, take_profit, q ? q.spreadPips : spec.baseSpread, timeframe || serverAutoConfig.timeframe || '5m');
    const r = await pool.query(
      `INSERT INTO pending_orders (instrument_id, symbol, order_type, side, lots, trigger_price, stop_loss, take_profit, trailing_pips)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [instrument_id, spec.symbol, order_type, cleanSide, cleanLots, roundPx(trig, spec.digits), safe.sl, safe.tp, Math.max(0, Number(trailing_pips || 0))]
    );
    sendTelegram(`<b>AUREX Pending Placed</b>\n${order_type} ${cleanLots.toFixed(2)} ${spec.symbol} @ ${roundPx(trig, spec.digits)}\nSL: ${safe.sl} | TP: ${safe.tp}`);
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

app.post('/api/autotrade/config', requireAuth, async (req, res) => {
  const cfg = req.body || {};
  serverAutoConfig = { ...serverAutoConfig, ...cfg };
  if (pool) {
    await pool.query('UPDATE app_settings SET autotrade_json = $1::jsonb, updated_at = NOW() WHERE id = 1', [JSON.stringify(serverAutoConfig)]).catch(() => {});
  }
  pushServerAutoLog(`Auto-Trader ${serverAutoConfig.enabled ? 'ENABLED' : 'PAUSED'} [${serverAutoConfig.execMode} · ${serverAutoConfig.timeframe} · Min ${serverAutoConfig.minConf}%]`, serverAutoConfig.enabled ? 'exec' : 'info');
  if (serverAutoConfig.enabled) ensureTwelveDataWS();
  else closeIdleWS();
  sendTelegram(`<b>AUREX Auto-Trader (${serverAutoConfig.execMode})</b>: ${serverAutoConfig.enabled ? `ACTIVE [${serverAutoConfig.timeframe}]` : 'PAUSED'}`);
  res.json({ ok: true, config: serverAutoConfig, logs: serverAutoLogs, dailyGuard: dailyGuardState });
});

app.post('/api/autotrade/reset-guard', requireAuth, (req, res) => {
  dailyGuardState.paused = false;
  dailyGuardState.consecSl = 0;
  dailyGuardState.reason = '';
  pushServerAutoLog('Daily Guard manually reset — trading resumed', 'be');
  res.json({ ok: true, dailyGuard: dailyGuardState });
});

app.post('/api/telegram/test', requireAuth, async (req, res) => {
  if (!HAS_TG) return res.status(400).json({ error: 'Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Railway Variables first.' });
  const ok = await sendTelegram('<b>AUREX PRO v7</b>\nTelegram + MetaApi automation alerts are connected!');
  res.json({ ok });
});

// --- Live Tick Hook: TP1 Partial + Auto-BE, Trailing Stop, SL/TP2 & Pending Orders ---
async function checkPendingAndServerAuto(id, q) {
  if (!pool) return;
  const spec = SPECS[id];
  if (!spec) return;

  const openSym = await pool.query("SELECT * FROM trades WHERE instrument_id = $1 AND status = 'OPEN'", [id]);
  for (const t of openSym.rows) {
    const cur = t.side === 'BUY' ? q.bid : q.ask;
    let sl = Number(t.stop_loss || 0), tp = Number(t.take_profit || 0), tp1 = Number(t.tp1_price || 0), entry = Number(t.entry_price);
    const trail = Number(t.trailing_pips || 0);

    // 1. Trailing stop
    if (trail > 0) {
      const td = trail * spec.pipSize;
      if (t.side === 'BUY' && cur - td > sl) {
        sl = roundPx(cur - td, spec.digits);
        await pool.query('UPDATE trades SET stop_loss = $1 WHERE id = $2', [sl, t.id]);
      } else if (t.side === 'SELL' && (sl === 0 || cur + td < sl)) {
        sl = roundPx(cur + td, spec.digits);
        await pool.query('UPDATE trades SET stop_loss = $1 WHERE id = $2', [sl, t.id]);
      }
    }

    // 2. TP1 Hit -> Auto 50% Partial Close + Auto Breakeven (BE)
    const tp1HitNow = !t.tp1_hit && tp1 > 0 && ((t.side === 'BUY' && cur >= tp1) || (t.side === 'SELL' && cur <= tp1));
    if (tp1HitNow) {
      let remLots = Number(t.lots);
      if (serverAutoConfig.autoPartial && remLots >= 0.02) {
        const closeLots = Number((remLots / 2).toFixed(2));
        remLots = Number((remLots - closeLots).toFixed(2));
        if (closeLots >= 0.01 && remLots >= 0.01) {
          if (t.exec_venue === 'METAAPI_MT5' && t.meta_position_id) {
            await metaApiRequest('POST', '/trade', { actionType: 'POSITION_PARTIAL', positionId: t.meta_position_id, volume: closeLots }).catch(() => {});
          }
          const partPnl = Number(((t.side === 'BUY' ? (cur - entry) : (entry - cur)) * closeLots * spec.contractSize).toFixed(2));
          await pool.query(
            `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, exit_price, stop_loss, take_profit, tp1_price, tp1_hit, spread_pips, slippage_pips, latency_ms, pnl, ai_confidence, exec_venue, status, close_reason, opened_at, closed_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE,$10,0,0,$11,$12,$13,'CLOSED','TP1 Partial 50%',$14,NOW())`,
            [t.symbol, t.instrument_id, t.side, closeLots, entry, cur, sl, tp, tp1, t.spread_pips, partPnl, t.ai_confidence, t.exec_venue || 'PAPER', t.opened_at]
          );
          if (t.exec_venue !== 'METAAPI_MT5') {
            await pool.query('UPDATE app_settings SET balance = balance + $1, updated_at = NOW() WHERE id = 1', [partPnl]);
            runtimeSettings.balance += partPnl;
          }
          recordTradeOutcomeToGuard(partPnl, Math.abs(entry - sl) * closeLots * spec.contractSize);
        }
      }
      if (serverAutoConfig.autoBe) {
        const bePad = Number(t.spread_pips || spec.baseSpread) * spec.pipSize * 0.25;
        sl = roundPx(t.side === 'BUY' ? entry + bePad : entry - bePad, spec.digits);
        if (t.exec_venue === 'METAAPI_MT5' && t.meta_position_id) {
          await metaApiRequest('POST', '/trade', { actionType: 'POSITION_MODIFY', positionId: t.meta_position_id, stopLoss: sl, takeProfit: tp }).catch(() => {});
        }
      }
      await pool.query('UPDATE trades SET lots = $1, stop_loss = $2, tp1_hit = TRUE WHERE id = $3', [remLots, sl, t.id]);
      pushServerAutoLog(`TP1 HIT -> 50% Closed & SL moved BE (${sl}): ${t.symbol}`, 'be');
      sendTelegram(`<b>AUREX TP1 HIT -> BE</b>\n${t.symbol} @ ${cur} | SL moved to ${sl}`);
    }

    // 3. SL / BE / TP2 Hit
    const slHit = sl > 0 && ((t.side === 'BUY' && cur <= sl) || (t.side === 'SELL' && cur >= sl));
    const tpHit = tp > 0 && ((t.side === 'BUY' && cur >= tp) || (t.side === 'SELL' && cur <= tp));
    if (slHit || tpHit) {
      if (t.exec_venue === 'METAAPI_MT5' && t.meta_position_id) {
        await metaApiRequest('POST', '/trade', { actionType: 'POSITION_CLOSE_ID', positionId: t.meta_position_id }).catch(() => {});
      }
      const isBe = slHit && t.tp1_hit;
      const reason = tpHit ? 'TP2 Hit' : isBe ? 'BE Exit (TP1 Won)' : 'Stop Loss Hit';
      const pnl = Number(((t.side === 'BUY' ? (cur - entry) : (entry - cur)) * Number(t.lots) * spec.contractSize).toFixed(2));
      const slDistUsd = Math.abs(entry - sl) * Number(t.lots) * spec.contractSize;
      await pool.query("UPDATE trades SET status='CLOSED', exit_price=$1, pnl=$2, close_reason=$3, closed_at=NOW() WHERE id=$4", [cur, pnl, reason, t.id]);
      if (t.exec_venue !== 'METAAPI_MT5') {
        await pool.query('UPDATE app_settings SET balance = balance + $1, updated_at = NOW() WHERE id = 1', [pnl]);
        runtimeSettings.balance = Number(runtimeSettings.balance) + pnl;
      }
      if (!isBe) recordTradeOutcomeToGuard(pnl, slDistUsd);
      pushServerAutoLog(`${reason}: ${t.symbol} (${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)})`, pnl >= 0 ? 'exec' : 'warn');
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
      const slDist = Math.abs(fill - Number(o.stop_loss));
      const prof = TF_PROFILES[serverAutoConfig.timeframe || '5m'];
      const tp1 = o.side === 'BUY' ? roundPx(fill + slDist * prof.tp1Rr, spec.digits) : roundPx(fill - slDist * prof.tp1Rr, spec.digits);
      await pool.query(
        `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, tp1_price, trailing_pips, spread_pips, slippage_pips, latency_ms, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,$11,'OPEN')`,
        [o.symbol, o.instrument_id, o.side, o.lots, fill, o.stop_loss, o.take_profit, tp1, o.trailing_pips || 0, q.spreadPips, runtimeSettings.latency_ms || 180]
      );
      pushServerAutoLog(`Pending FILLED: ${o.order_type} ${o.lots} ${o.symbol} @ ${fill}`, 'exec');
      sendTelegram(`<b>AUREX Pending Filled</b>\n${o.order_type} ${Number(o.lots).toFixed(2)} ${o.symbol} @ ${fill}`);
    }
  }
}

// --- Confirmed-Candle 24/7 Server Auto-Trader (TradingView v6 Scalp + Daily Guard + MetaApi) ---
async function runServerCandleAutoTrader() {
  if (!pool || !HAS_TD || !serverAutoConfig.enabled) return;
  resetDailyGuardIfNewDay();
  const tf = TF_PROFILES[serverAutoConfig.timeframe] ? serverAutoConfig.timeframe : '5m';
  const now = Date.now();
  try {
    const openRes = await pool.query("SELECT * FROM trades WHERE status = 'OPEN'");

    // Check Trend Invalidation (CLOSE NOW) on open trades
    if (serverAutoConfig.autoInval) {
      for (const t of openRes.rows) {
        const bars = await fetchCandles(t.instrument_id, tf).catch(() => null);
        const sig = analyzeServerCandles(t.instrument_id, bars);
        if (!sig) continue;
        const shouldClose = (t.side === 'BUY' && sig.invalidBuy) || (t.side === 'SELL' && sig.invalidSell);
        if (shouldClose && !t.tp1_hit) {
          const spec = SPECS[t.instrument_id];
          const q = liveQuotes[t.instrument_id] || makeBidAsk(t.instrument_id, sig.lastClose);
          const closePx = t.side === 'BUY' ? q.bid : q.ask;
          if (t.exec_venue === 'METAAPI_MT5' && t.meta_position_id) {
            await metaApiRequest('POST', '/trade', { actionType: 'POSITION_CLOSE_ID', positionId: t.meta_position_id }).catch(() => {});
          }
          const pnl = Number(((t.side === 'BUY' ? (closePx - Number(t.entry_price)) : (Number(t.entry_price) - closePx)) * Number(t.lots) * spec.contractSize).toFixed(2));
          await pool.query("UPDATE trades SET status='CLOSED', exit_price=$1, pnl=$2, close_reason='CLOSE NOW (Invalid)', closed_at=NOW() WHERE id=$3", [closePx, pnl, t.id]);
          if (t.exec_venue !== 'METAAPI_MT5') {
            await pool.query('UPDATE app_settings SET balance = balance + $1, updated_at = NOW() WHERE id = 1', [pnl]);
            runtimeSettings.balance += pnl;
          }
          recordTradeOutcomeToGuard(pnl, Math.abs(Number(t.entry_price) - Number(t.stop_loss)) * Number(t.lots) * spec.contractSize);
          pushServerAutoLog(`CLOSE NOW (Invalid): ${t.symbol} (${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)})`, 'warn');
        }
      }
    }

    if (dailyGuardState.paused) return;

    const refreshedOpen = await pool.query("SELECT id, instrument_id FROM trades WHERE status = 'OPEN'");
    let openCount = refreshedOpen.rows.length;
    const openSet = new Set(refreshedOpen.rows.map(r => r.instrument_id));
    if (openCount >= (serverAutoConfig.maxPos || 3)) return;

    for (const id of Object.keys(SPECS)) {
      if (openCount >= (serverAutoConfig.maxPos || 3)) break;
      if (serverAutoConfig.pairs && serverAutoConfig.pairs[id] === false) continue;
      if (serverAutoConfig.sessionFilter && id !== 'BTCUSD') {
        const utcH = new Date().getUTCHours();
        if (utcH < 7 || utcH >= 21) continue;
      }
      if (openSet.has(id)) continue;
      if (now - (serverAutoLastExec[id] || 0) < Math.max(45, Number(serverAutoConfig.cooldownSec || 120)) * 1000) continue;

      const bars = await fetchCandles(id, tf).catch(() => null);
      const sig = analyzeServerCandles(id, bars);
      if (!sig || sig.side === 'WAIT' || sig.conf < (serverAutoConfig.minConf || 73)) continue;

      const spec = SPECS[id];
      const useMeta = serverAutoConfig.execMode === 'METAAPI_MT5' && getMetaCreds().ready;
      const q = liveQuotes[id] || makeBidAsk(id, sig.lastClose);
      let fill = sig.side === 'BUY' ? q.ask : q.bid;
      let mSym = spec.symbol;
      let metaPosId = null;

      if (useMeta) {
        mSym = getMetaSymbol(id);
        try {
          const mp = await metaApiRequest('GET', `/symbols/${encodeURIComponent(mSym)}/current-price`);
          fill = sig.side === 'BUY' ? Number(mp.ask) : Number(mp.bid);
        } catch (_) {}
      }

      const { sl, tp1, tp2, slDist } = calcSafeSlTp(id, sig.side, fill, sig.atr, tf, q.spreadPips);
      const riskUsd = (Number(runtimeSettings.balance || 1000) * Number(serverAutoConfig.riskPct || 1.0)) / 100;
      const rawLots = serverAutoConfig.lotMode === 'fixed'
        ? Number(serverAutoConfig.fixedLots || 0.10)
        : (riskUsd / Math.max(0.0001, slDist * spec.contractSize));
      const lots = Math.max(0.01, Math.min(20, Math.round(rawLots * 100) / 100));

      if (useMeta) {
        try {
          const resp = await metaApiRequest('POST', '/trade', {
            actionType: sig.side === 'BUY' ? 'ORDER_TYPE_BUY' : 'ORDER_TYPE_SELL',
            symbol: mSym,
            volume: lots,
            stopLoss: sl,
            takeProfit: tp2,
            comment: `AUREX_${tf}`
          });
          metaPosId = String(resp.positionId || resp.orderId || '');
        } catch (err) {
          pushServerAutoLog(`MT5 Auto-Order Failed (${mSym}): ${err.message}`, 'warn');
          continue;
        }
      }

      serverAutoLastExec[id] = now;
      openCount++;
      openSet.add(id);
      await pool.query(
        `INSERT INTO trades (symbol, instrument_id, side, lots, entry_price, stop_loss, take_profit, tp1_price, spread_pips, slippage_pips, latency_ms, ai_confidence, exec_venue, meta_position_id, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,$11,$12,$13,'OPEN')`,
        [mSym, id, sig.side, lots, fill, sl, tp2, tp1, q.spreadPips, runtimeSettings.latency_ms || 180, sig.conf, useMeta ? 'METAAPI_MT5' : 'PAPER', metaPosId]
      );
      pushServerAutoLog(`AUTO [${tf} · ${useMeta ? 'MT5' : 'PAPER'}] ${sig.side} ${lots.toFixed(2)} ${mSym} @ ${fill} | SL ${sl} · TP1 ${tp1} · TP2 ${tp2} (${sig.conf}%)`, 'exec');
      sendTelegram(`<b>AUREX Auto [${tf} · ${useMeta ? 'MT5' : 'PAPER'}]</b>\n${sig.side} ${lots.toFixed(2)} ${mSym} @ ${fill}\nSL: ${sl} | TP1: ${tp1} | TP2: ${tp2} | AI: ${sig.conf}%`);
      break;
    }
  } catch (e) {
    console.error('[Server Auto-Trader]', e.message);
  }
}
setInterval(runServerCandleAutoTrader, 25000);

app.get('/healthz', (req, res) => res.json({ status: 'ok', db: Boolean(pool), td: HAS_TD, ws: tdWsConnected, meta: getMetaCreds().ready }));
app.use(express.static(path.join(__dirname, 'public')));

process.on('SIGTERM', () => { if (tdWs) tdWs.close(); if (pool) pool.end().catch(() => {}); process.exit(0); });

initDatabase()
  .then(() => app.listen(PORT, '0.0.0.0', () => { console.log(`[AUREX PRO v7 MetaApi] Port ${PORT} | TwelveData: ${HAS_TD} | MetaApi: ${getMetaCreds().ready} | Telegram: ${HAS_TG}`); if (serverAutoConfig.enabled && HAS_TD) ensureTwelveDataWS(); }))
  .catch(err => { console.error(err); process.exit(1); });
