// Alder Quant — long-only crypto mean-reversion bot for predicted-crypto-race-01.
// Node 22+ standard library only. Live orders are tagged mf1.<commit8>.<n> and
// written ahead to <STATE_DIR>/state.json so restarts never skip/reuse ids.

import { writeSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const WINDOW_START = Date.parse('2026-12-22T12:00:00Z');
const WINDOW_END = Date.parse('2026-12-23T12:00:00Z');
const DEFAULT_RACE_END = '2026-12-23T12:00:00Z';

const COMMIT8_RE = /^[0-9a-f]{8}$/;
const CLIENT_ID_RE = /^mf1\.([0-9a-f]{8})\.(\d+)$/;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_SYMBOLS = 'AAVE-USD,ADA-USD,ALGO-USD';
const SUPPORTED_SYMBOLS = new Set([
  'AAVE-USD', 'ADA-USD', 'ALGO-USD', 'AVAX-USD', 'BTC-USD', 'DOGE-USD', 'ENA-USD',
  'ETH-USD', 'EURC-USD', 'HYPE-USD', 'INJ-USD', 'LINK-USD', 'LTC-USD', 'NEAR-USD',
  'NIGHT-USD', 'PAXG-USD', 'PEPE-USD', 'QNT-USD', 'SOFID-USD', 'SOL-USD', 'STRK-USD',
  'SUI-USD', 'TAO-USD', 'TRX-USD', 'UNI-USD', 'VVV-USD', 'XLM-USD', 'XMR-USD',
  'XRP-USD', 'ZEC-USD',
]);
const STALE_PENDING_MS = 5 * 60 * 1000;
const MAX_PENDING = 100;

function log(message) {
  const text = String(message).replace(/[\r\n]+/g, ' ');
  const line = `[${new Date().toISOString()}] ${text}\n`;
  try {
    writeSync(1, line);
  } catch {
    try {
      process.stderr.write(line);
    } catch {
      // Ignore logging failures so a closed stdout never breaks trading.
    }
  }
}

// ---------------------------------------------------------------------------
// Small numeric / formatting helpers (exported for unit tests)
// ---------------------------------------------------------------------------

function parseDecimal(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function decimalPlacesOf(value) {
  const text = String(value).toLowerCase();
  if (!text.includes('e')) {
    const dot = text.indexOf('.');
    return dot < 0 ? 0 : Math.min(12, text.length - dot - 1);
  }
  const [mantissa, expPart] = text.split('e');
  const exp = Number(expPart);
  const frac = mantissa.includes('.') ? mantissa.length - mantissa.indexOf('.') - 1 : 0;
  if (!Number.isFinite(exp)) return 0;
  return Math.max(0, Math.min(12, frac - exp));
}

// Truncate toward zero for non-negative values, returning a fixed-place string.
// Handles scientific notation and never rounds a sell quantity upward.
function truncateDecimal(value, places) {
  const digits = Math.max(0, Math.min(12, Math.floor(Number(places) || 0)));
  const text = String(value).trim();
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match || match[1] === '-') return '0';
  const integerPart = match[2];
  const fractionPart = match[3] ?? '';
  const exponent = Number(match[4] ?? 0);
  if (!Number.isFinite(exponent)) return '0';
  const allDigits = `${integerPart}${fractionPart}`;
  const pointIndex = integerPart.length + exponent;
  let whole;
  let fraction;
  if (pointIndex <= 0) {
    whole = '0';
    fraction = `${'0'.repeat(Math.min(120, -pointIndex))}${allDigits}`;
  } else if (pointIndex >= allDigits.length) {
    whole = `${allDigits}${'0'.repeat(Math.min(120, pointIndex - allDigits.length))}`;
    fraction = '';
  } else {
    whole = allDigits.slice(0, pointIndex);
    fraction = allDigits.slice(pointIndex);
  }
  whole = whole.replace(/^0+(?=\d)/, '');
  if (digits === 0) return whole;
  return `${whole}.${fraction.slice(0, digits).padEnd(digits, '0')}`;
}

function roundDownTo(value, increment) {
  const v = Number(value);
  const inc = Number(increment);
  if (!(v > 0) || !(inc > 0) || !Number.isFinite(v) || !Number.isFinite(inc)) return 0;
  let steps = Math.floor(v / inc);
  if (!Number.isFinite(steps) || steps <= 0) return 0;
  let out = steps * inc;
  if (out > v) {
    steps -= 1;
    out = steps * inc;
  }
  const places = decimalPlacesOf(inc);
  let rounded = Number(out.toFixed(places));
  if (rounded > v) rounded = Number(((steps - 1) * inc).toFixed(places));
  return Math.max(0, rounded);
}

function clientOrderId(commit8, seq) {
  return `mf1.${commit8}.${seq}`;
}

function computeZ(closes, price) {
  if (!Number.isFinite(price) || price <= 0) return null;
  const valid = [];
  for (const raw of closes ?? []) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) valid.push(n);
  }
  const recent = valid.slice(-30);
  if (recent.length < 20) return null;
  const samples = [...recent, price];
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const variance = samples.reduce((sum, x) => sum + (x - mean) ** 2, 0) / samples.length;
  const stdev = Math.sqrt(variance);
  if (!(stdev > 0)) return null;
  return (price - mean) / stdev;
}

// Full decision table for both flat and open-long states.
function decideAction({ z, price, mean, samples = [], pos = {}, now = Date.now(), params, entryBlocked = false }) {
  const qty = parseDecimal(pos.qty, 0);
  const avgCost = parseDecimal(pos.avgCost, 0);
  if (qty > 0) {
    const openedAt = parseDecimal(pos.openedAt, now);
    const ageMin = Math.max(0, (now - openedAt) / 60_000);
    if (pos.purpose === 'maintenance') {
      if (!(avgCost > 0) || !(price > 0)) {
        if (ageMin >= params.maintenanceMaxHoldMin) return { type: 'sell', reason: 'maintenance-roundtrip', ret: 0, ageMin };
        return { type: 'hold', reason: 'position-cost-unavailable' };
      }
      const ret = price / avgCost - 1;
      if (ret >= params.maintenanceTakeProfit || ret <= -params.maintenanceStopLoss || ageMin >= params.maintenanceMaxHoldMin) {
        return { type: 'sell', reason: 'maintenance-roundtrip', ret, ageMin };
      }
      return { type: 'hold', reason: 'maintenance-open', ret, ageMin };
    }
    if (!(avgCost > 0) || !(price > 0)) return { type: 'hold', reason: 'position-cost-unavailable' };
    const ret = price / avgCost - 1;
    if (ret <= -params.stopLoss) return { type: 'sell', reason: 'hard-stop', ret, ageMin };
    if (ret >= params.takeProfit) return { type: 'sell', reason: 'take-profit', ret, ageMin };
    if (ageMin > params.hardHoldMin) return { type: 'sell', reason: 'hard-time-stop', ret, ageMin };
    if (ageMin > params.maxHoldMin && ret >= 0) return { type: 'sell', reason: 'time-stop', ret, ageMin };
    if (z !== null && z !== undefined && Number.isFinite(z) && z >= params.entryZ) {
      return { type: 'sell', reason: 'mean-reversion-exit', ret, ageMin };
    }
    return { type: 'hold', reason: 'position-open', ret, ageMin };
  }
  if (qty < 0) return { type: 'hold', reason: 'short-position-present' };
  if (entryBlocked) return { type: 'hold', reason: 'entry-brake' };
  if (z === null || z === undefined || !Number.isFinite(z)) return { type: 'hold', reason: 'insufficient-market-data' };
  if (z <= -params.entryZ) {
    const lastClosed = samples.length ? Number(samples[samples.length - 1]) : price;
    if (mean > 0 && Number.isFinite(lastClosed) && lastClosed < mean * (1 - params.vetoDrop)) {
      return { type: 'hold', reason: 'momentum-veto' };
    }
    return { type: 'buy', reason: 'mean-reversion-entry' };
  }
  if (z >= params.entryZ) return { type: 'hold', reason: 'overextended-flat' };
  return { type: 'hold', reason: 'neutral-band' };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function fetchWithTimeout(url, init = {}, timeoutMs = 8_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonResponse(response, label) {
  const body = await response.text();
  if (!response.ok) {
    const error = new Error(`${label} HTTP ${response.status}: ${body.slice(0, 200)}`);
    error.status = response.status;
    throw error;
  }
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

async function apiJson(config, path, init = {}) {
  const url = `${config.baseUrl.replace(/\/+$/, '')}${path}`;
  const response = await fetchWithTimeout(url, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': BROWSER_UA,
      authorization: `Bearer ${config.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  return readJsonResponse(response, path.split('?')[0]);
}

function apiSendOrder(config, request) {
  return apiJson(config, '/v1/orders', { method: 'POST', body: JSON.stringify(request) });
}

async function krakenJson(url, label) {
  const response = await fetchWithTimeout(url, { headers: { accept: 'application/json' } }, 8_000);
  const doc = await readJsonResponse(response, label);
  if (Array.isArray(doc.error) && doc.error.length > 0) {
    throw new Error(`${label} Kraken error: ${doc.error.join(', ')}`);
  }
  return doc;
}

function krakenPair(symbol) {
  return symbol.replace('-', '');
}

function pickKrakenEntry(result, pair) {
  if (!result || typeof result !== 'object') return null;
  if (result[pair]) return result[pair];
  const keys = Object.keys(result).filter((key) => key !== 'last');
  const upperPair = pair.toUpperCase();
  const exact = keys.find((key) => key.toUpperCase() === upperPair);
  if (exact) return result[exact];
  const suffix = keys.find((key) => key.toUpperCase().endsWith(upperPair));
  return suffix ? result[suffix] : null;
}

async function fetchMarket(symbols) {
  const pairs = symbols.map(krakenPair);
  let tickerResult = {};
  try {
    const doc = await krakenJson(
      `https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent(pairs.join(','))}`,
      'Kraken ticker',
    );
    tickerResult = doc.result ?? {};
  } catch (error) {
    log(`market ticker error: ${error.message}`);
    return new Map();
  }
  const rows = await Promise.all(symbols.map(async (symbol) => {
    const pair = krakenPair(symbol);
    try {
      const doc = await krakenJson(
        `https://api.kraken.com/0/public/OHLC?pair=${encodeURIComponent(pair)}&interval=1`,
        `Kraken OHLC ${symbol}`,
      );
      const result = doc.result ?? {};
      const rawRows = pickKrakenEntry(result, pair);
      const lastIndex = Number(result.last);
      if (!Array.isArray(rawRows)) throw new Error('OHLC pair missing');
      // Drop the still-forming bar flagged by Kraken's `last` index.
      const bars = rawRows
        .filter((row) => Array.isArray(row) && (Number.isNaN(lastIndex) || Number(row[0]) < lastIndex))
        .map((row) => ({ close: Number(row[4]), volume: Number(row[6]) }))
        .filter((bar) => Number.isFinite(bar.close) && bar.close > 0)
        .slice(-30);
      const tickerEntry = pickKrakenEntry(tickerResult, pair);
      const price = Number(tickerEntry?.c?.[0]);
      if (!Number.isFinite(price) || price <= 0) throw new Error('ticker price missing');
      const closes = bars.map((bar) => bar.close);
      const mean = closes.length ? closes.reduce((a, b) => a + b, 0) / closes.length : 0;
      const z = computeZ(closes, price);
      const liquidity = bars.reduce((sum, bar) => sum + (Number.isFinite(bar.volume) ? bar.volume : 0), 0) * price;
      return [symbol, { price, closes, mean, z, liquidity }];
    } catch (error) {
      log(`market data error ${symbol}: ${error.message}`);
      return [symbol, null];
    }
  }));
  return new Map(rows);
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function stateDirectory() {
  const override = process.env.STATE_DIR?.trim();
  if (override) return resolve(override);
  const xdg = process.env.XDG_STATE_HOME?.trim();
  if (xdg) return join(xdg, 'alder-quant');
  const home = process.env.HOME?.trim() || homedir();
  if (home) return join(home, '.local', 'state', 'alder-quant');
  return join(tmpdir(), 'alder-quant-state');
}

function freshState() {
  return {
    seq: 0,
    initialized: false,
    commit8: '',
    pending: [],
    positionMeta: {},
    dailyDate: '',
    dailyPeak: 0,
    dayOpenEquity: 0,
    haltDate: '',
    profitLockDate: '',
    startingEquity: 0,
  };
}

async function loadState(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    const base = freshState();
    return {
      ...base,
      seq: Math.max(0, Math.floor(parseDecimal(parsed.seq, 0))),
      initialized: parsed.initialized === true,
      commit8: typeof parsed.commit8 === 'string' ? parsed.commit8 : '',
      pending: Array.isArray(parsed.pending) ? parsed.pending : [],
      positionMeta: parsed.positionMeta && typeof parsed.positionMeta === 'object' ? parsed.positionMeta : {},
      dailyDate: typeof parsed.dailyDate === 'string' ? parsed.dailyDate : '',
      dailyPeak: parseDecimal(parsed.dailyPeak, 0),
      dayOpenEquity: parseDecimal(parsed.dayOpenEquity, 0),
      haltDate: typeof parsed.haltDate === 'string' ? parsed.haltDate : '',
      profitLockDate: typeof parsed.profitLockDate === 'string' ? parsed.profitLockDate : '',
      startingEquity: parseDecimal(parsed.startingEquity, 0),
    };
  } catch (error) {
    if (error.code !== 'ENOENT') log(`state load warning: ${error.message}`);
    return freshState();
  }
}

async function saveState(file, state) {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, file);
}

// ---------------------------------------------------------------------------
// Order bookkeeping / reconciliation
// ---------------------------------------------------------------------------

function utcDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function isTerminalStatus(status) {
  return ['filled', 'cancelled', 'canceled', 'rejected', 'expired'].includes(String(status ?? '').toLowerCase());
}

async function paginateOrders(config, visit) {
  let cursor = '';
  const seen = new Set();
  while (true) {
    const query = new URLSearchParams({ status: 'all', limit: '100' });
    if (cursor) query.set('after', cursor);
    const page = await apiJson(config, `/v1/orders?${query}`);
    const items = Array.isArray(page) ? page : page.items ?? [];
    for (const order of items) visit(order);
    if (!page.has_more) break;
    if (page.next_cursor === undefined || page.next_cursor === null || page.next_cursor === '') {
      throw new Error('orders pagination missing next_cursor');
    }
    cursor = String(page.next_cursor);
    if (seen.has(cursor)) throw new Error('orders pagination repeated next_cursor');
    seen.add(cursor);
  }
}

function rebuildRequest(order) {
  const side = String(order.side ?? '').toLowerCase();
  const field = side === 'buy' ? 'notional' : side === 'sell' ? 'qty' : '';
  const value = field ? order[field] : null;
  if (!field || value === null || value === undefined) return null;
  if (String(order.type ?? 'market').toLowerCase() !== 'market') return null;
  return {
    client_order_id: order.client_order_id,
    symbol: order.symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'market',
    [field]: String(value),
    time_in_force: order.time_in_force ?? TIME_IN_FORCE,
  };
}

async function initializeOrderCounter(config, state, stateFile) {
  if (config.counterReady) return;
  let maxSeen = 100;
  const oldPending = state.pending;
  for (const item of oldPending) {
    const match = CLIENT_ID_RE.exec(String(item.id ?? ''));
    if (!match || match[1].toLowerCase() !== config.commit8) continue;
    const pendingSeq = Number(match[2]);
    if (Number.isSafeInteger(pendingSeq)) maxSeen = Math.max(maxSeen, pendingSeq);
  }
  await paginateOrders(config, (order) => {
    const match = CLIENT_ID_RE.exec(String(order.client_order_id ?? ''));
    if (!match || match[1].toLowerCase() !== config.commit8) return;
    const seenSeq = Number(match[2]);
    if (!Number.isSafeInteger(seenSeq)) throw new Error('orders listing contains an unsafe tagged sequence');
    maxSeen = Math.max(maxSeen, seenSeq);
    const status = String(order.status ?? '').toLowerCase();
    if (['accepted', 'partially_filled', 'open'].includes(status)) {
      if (state.pending.length >= MAX_PENDING) throw new Error('too many active tagged orders to recover safely');
      if (!state.pending.some((item) => item.id === order.client_order_id)) {
        state.pending.push({
          id: order.client_order_id,
          symbol: order.symbol,
          side: String(order.side ?? '').toLowerCase(),
          purpose: 'normal',
          createdAt: Date.parse(order.accepted_at ?? order.created_at ?? '') || Date.now(),
          status,
          orderId: order.id ?? '',
          request: rebuildRequest(order),
        });
      }
    }
  });
  const merged = [...state.pending];
  for (const item of oldPending) {
    if (!merged.some((entry) => entry.id === item.id)) merged.push(item);
  }
  state.pending = merged.filter((item) => {
    const match = CLIENT_ID_RE.exec(String(item.id ?? ''));
    return Boolean(match && match[1].toLowerCase() === config.commit8);
  });
  state.seq = Math.max(state.seq, maxSeen, 100);
  state.initialized = true;
  state.commit8 = config.commit8;
  await saveState(stateFile, state);
  config.counterReady = true;
  log(`order counter ready seq=${state.seq} recovered_pending=${state.pending.length}`);
}

async function getOrderByClientId(config, id) {
  const query = new URLSearchParams({ status: 'all', client_order_id: id, limit: '10' });
  const response = await apiJson(config, `/v1/orders?${query}`);
  if (Array.isArray(response)) return response.find((item) => item.client_order_id === id) ?? null;
  if (Array.isArray(response?.items)) return response.items.find((item) => item.client_order_id === id) ?? null;
  if (response?.order) return response.order.client_order_id === id ? response.order : null;
  if (response?.client_order_id === id) return response;
  return null;
}

async function reconcilePending(config, state, stateFile) {
  for (const pending of [...state.pending]) {
    let order;
    try {
      order = await getOrderByClientId(config, pending.id);
    } catch (error) {
      log(`order lookup error id=${pending.id}: ${error.message}`);
      continue;
    }
    if (!order) {
      if (!pending.request) {
        state.pending = state.pending.filter((item) => item.id !== pending.id);
        await saveState(stateFile, state).catch((e) => log(`state save error: ${e.message}`));
        log(`unconfirmed order absent at venue with no retry body id=${pending.id}; dropping pending`);
        continue;
      }
      // Write-ahead may have persisted an id whose POST never reached the venue.
      try {
        await saveState(stateFile, state);
        const result = await apiSendOrder(config, pending.request);
        pending.status = result.order?.status ?? result.receipt?.status ?? 'accepted';
        pending.orderId = result.order?.id ?? result.receipt?.order_id ?? '';
        await saveState(stateFile, state);
        log(`order retried id=${pending.id} status=${pending.status}`);
      } catch (error) {
        if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
          state.pending = state.pending.filter((item) => item.id !== pending.id);
          await saveState(stateFile, state).catch((e) => log(`state save error: ${e.message}`));
          log(`order rejected id=${pending.id}: ${error.message}`);
        } else {
          log(`order retry error id=${pending.id}: ${error.message}`);
        }
      }
      continue;
    }
    const status = String(order.status ?? 'unknown').toLowerCase();
    pending.status = status;
    pending.orderId = order.id ?? pending.orderId ?? '';
    if (status === 'filled') {
      if (pending.side === 'buy') {
        state.positionMeta[pending.symbol] = {
          openedAt: parseDecimal(pending.createdAt, Date.now()),
          storedQty: parseDecimal(order.filled_qty, 0),
          purpose: pending.purpose === 'maintenance' ? 'maintenance' : 'normal',
        };
      }
      state.pending = state.pending.filter((item) => item.id !== pending.id);
      await saveState(stateFile, state);
      log(`order reconciled id=${pending.id} status=filled`);
    } else if (isTerminalStatus(status)) {
      state.pending = state.pending.filter((item) => item.id !== pending.id);
      await saveState(stateFile, state);
      log(`order reconciled id=${pending.id} status=${status}`);
    } else {
      await saveState(stateFile, state);
      log(`order pending id=${pending.id} status=${status}`);
      const ageMs = Date.now() - parseDecimal(pending.createdAt, Date.now());
      if (ageMs >= STALE_PENDING_MS && pending.request) {
        try {
          const result = await apiSendOrder(config, pending.request);
          pending.status = result.order?.status ?? status;
          pending.orderId = result.order?.id ?? pending.orderId ?? '';
          await saveState(stateFile, state);
          log(`stale order idempotent retry id=${pending.id}`);
        } catch (error) {
          log(`stale order retry error id=${pending.id}: ${error.message}`);
        }
      }
    }
  }
}

async function makeOrder(config, state, stateFile, symbol, side, size, purpose) {
  if (config.dryRun) {
    log(`DRY_RUN would-${side} ${size.kind}=${size.value} ${symbol} reason=${purpose}`);
    return false;
  }
  if (state.pending.some((item) => item.symbol === symbol)) {
    log(`order skipped ${symbol}: another pending order exists for symbol`);
    return false;
  }
  if (state.pending.length >= MAX_PENDING) {
    log('order skipped: pending order safety limit reached');
    return false;
  }
  const seq = state.seq + 1;
  if (!Number.isSafeInteger(seq)) throw new Error('client order sequence is unsafe');
  const id = clientOrderId(config.commit8, seq);
  if (id.length > 64) throw new Error('client_order_id exceeds venue limit');
  const request = {
    client_order_id: id,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'market',
    time_in_force: TIME_IN_FORCE,
    [size.kind]: size.value,
  };
  state.seq = seq;
  const entry = { id, symbol, side, purpose, createdAt: Date.now(), status: 'prepared', request };
  state.pending.push(entry);
  try {
    await saveState(stateFile, state);
  } catch (error) {
    state.pending = state.pending.filter((item) => item.id !== id);
    log(`order state save error id=${id}: ${error.message}`);
    return false;
  }
  try {
    const result = await apiSendOrder(config, request);
    entry.status = result.order?.status ?? result.receipt?.status ?? 'accepted';
    entry.orderId = result.order?.id ?? result.receipt?.order_id ?? '';
    await saveState(stateFile, state).catch((error) => log(`state save error: ${error.message}`));
    log(`${side} ${size.kind}=${size.value} ${symbol} id=${id} status=${entry.status} reason=${purpose}`);
    return true;
  } catch (error) {
    if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
      state.pending = state.pending.filter((item) => item.id !== id);
      await saveState(stateFile, state).catch((e) => log(`state save error: ${e.message}`));
      log(`order rejected id=${id}: ${error.message}`);
    } else {
      log(`order submit error id=${id}: ${error.message}`);
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// Portfolio / risk helpers
// ---------------------------------------------------------------------------

function hasPending(state, symbol) {
  return state.pending.some((item) => item.symbol === symbol);
}

function normalizePositions(response, state, now) {
  const positions = new Map();
  for (const raw of (Array.isArray(response) ? response : response?.items ?? [])) {
    const symbol = String(raw.symbol ?? '');
    const qty = parseDecimal(raw.qty, 0);
    const avgCost = parseDecimal(raw.avg_cost ?? raw.avg_price ?? raw.entry_price, 0);
    const markPrice = parseDecimal(raw.mark_price ?? raw.mark, 0);
    const marketValue = Math.abs(parseDecimal(raw.market_value, qty * markPrice));
    const assetClass = String(raw.asset_class ?? '');
    const previous = state.positionMeta[symbol];
    if (qty > 0) {
      state.positionMeta[symbol] = {
        openedAt: previous?.openedAt ?? now,
        storedQty: qty,
        purpose: previous?.purpose ?? 'normal',
      };
    } else if (!state.pending.some((item) => item.symbol === symbol && item.side === 'buy')) {
      delete state.positionMeta[symbol];
    }
    positions.set(symbol, { qty, avgCost, markPrice, marketValue, assetClass });
  }
  for (const symbol of Object.keys(state.positionMeta)) {
    const position = positions.get(symbol);
    const pendingBuy = state.pending.some((item) => item.symbol === symbol && item.side === 'buy');
    if ((!position || position.qty <= 0) && !pendingBuy) delete state.positionMeta[symbol];
  }
  return positions;
}

function currentGross(positions) {
  let total = 0;
  for (const position of positions.values()) {
    if (position.qty > 0 && (!position.assetClass || position.assetClass.toLowerCase() === ASSET_CLASS)) {
      total += position.marketValue;
    }
  }
  return total;
}

async function updateRiskState(state, equity, now, params, stateFile) {
  const date = utcDate(now);
  let changed = false;
  if (state.dailyDate !== date) {
    state.dailyDate = date;
    state.dailyPeak = equity;
    state.dayOpenEquity = equity;
    state.haltDate = '';
    state.profitLockDate = '';
    changed = true;
  } else if (equity > state.dailyPeak) {
    state.dailyPeak = equity;
    changed = true;
  }
  if (!(state.startingEquity > 0)) {
    state.startingEquity = equity;
    changed = true;
  }
  if (!(state.dayOpenEquity > 0)) {
    state.dayOpenEquity = equity;
    changed = true;
  }
  if (state.dailyPeak > 0 && 1 - equity / state.dailyPeak >= params.maxDailyDd && state.haltDate !== date) {
    state.haltDate = date;
    changed = true;
    log(`daily drawdown brake activated dd=${(1 - equity / state.dailyPeak).toFixed(4)}`);
  }
  if (state.dayOpenEquity > 0 && equity >= state.dayOpenEquity * (1 + params.dailyTarget) && state.profitLockDate !== date) {
    state.profitLockDate = date;
    changed = true;
    log(`daily profit lock activated gain=${(equity / state.dayOpenEquity - 1).toFixed(4)}`);
  }
  if (changed) await saveState(stateFile, state);
}

function cryptoClassHalted(status) {
  if (!status || typeof status !== 'object') return false;
  const isHaltedEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const value = String(entry.state ?? entry.status ?? '').toLowerCase();
    return entry.open === false || entry.tradable === false
      || ['halted', 'closed', 'disabled', 'offline', 'paused', 'suspended'].includes(value);
  };
  const entries = Array.isArray(status.classes) ? status.classes : Array.isArray(status.asset_classes) ? status.asset_classes : [];
  for (const entry of entries) {
    const name = String(entry?.asset_class ?? entry?.class ?? entry?.name ?? '').toLowerCase();
    if (name === ASSET_CLASS) return isHaltedEntry(entry);
  }
  if (status.classes && typeof status.classes === 'object' && !Array.isArray(status.classes)) {
    if (status.classes[ASSET_CLASS]) return isHaltedEntry(status.classes[ASSET_CLASS]);
  }
  if (status[ASSET_CLASS] && typeof status[ASSET_CLASS] === 'object') return isHaltedEntry(status[ASSET_CLASS]);
  return false;
}

function buySize(equity, posValue, gross, price, instrument, params) {
  const targetRoom = equity * params.posFrac - posValue;
  const grossRoom = equity * params.maxGrossFrac - gross;
  const amount = Number(truncateDecimal(Math.min(targetRoom, grossRoom), 2));
  const minQty = parseDecimal(instrument?.min_qty, 0);
  const minNotional = Math.max(25, minQty * price);
  if (!Number.isFinite(amount) || amount <= 0 || !(amount >= minNotional)) return null;
  if (minQty > 0 && amount / price < minQty) return null;
  return { kind: 'notional', value: amount.toFixed(2) };
}

async function placeSell(config, state, stateFile, symbol, position, meta, instrument, reason) {
  const venueQty = Math.max(0, parseDecimal(position.qty, 0));
  const storedQty = parseDecimal(meta?.storedQty, 0);
  const cap = storedQty > 0 ? Math.min(venueQty, storedQty) : venueQty;
  const increment = Math.max(1e-8, parseDecimal(instrument?.qty_increment, 1e-8));
  const qty = Math.min(cap, roundDownTo(cap, increment));
  if (!(qty > 0)) {
    log(`skip sell ${symbol}: rounded quantity is zero`);
    return false;
  }
  const value = truncateDecimal(qty, decimalPlacesOf(increment));
  if (!(Number(value) > 0)) {
    log(`skip sell ${symbol}: truncated quantity is zero`);
    return false;
  }
  const minQty = parseDecimal(instrument?.min_qty, 0);
  if (minQty > 0 && Number(value) < minQty) {
    log(`skip sell ${symbol}: quantity ${value} below venue min_qty ${minQty}`);
    return false;
  }
  return makeOrder(config, state, stateFile, symbol, 'sell', { kind: 'qty', value }, reason);
}

async function getRaceActivity(config, now) {
  let fills = 0;
  let tagged = 0;
  const end = Math.min(now, WINDOW_END);
  await paginateOrders(config, (order) => {
    const acceptedAt = Date.parse(order.accepted_at ?? order.created_at ?? '');
    if (!Number.isFinite(acceptedAt) || acceptedAt < WINDOW_START || acceptedAt > end) return;
    if (parseDecimal(order.filled_qty, 0) > 0) fills += 1;
    const match = CLIENT_ID_RE.exec(String(order.client_order_id ?? ''));
    if (match && match[1].toLowerCase() === config.commit8 && String(order.status ?? '').toLowerCase() !== 'rejected') {
      tagged += 1;
    }
  });
  return { fills, tagged };
}

async function getInstruments(config) {
  const response = await apiJson(config, `/v1/instruments?asset_class=${ASSET_CLASS}`);
  const items = Array.isArray(response) ? response : response.items ?? [];
  return new Map(items.map((item) => [String(item.symbol), item]));
}

// ---------------------------------------------------------------------------
// Trading cycle
// ---------------------------------------------------------------------------

function marketSignalLabel(data, params) {
  if (!data || data.z === null || data.z === undefined) return 'no-signal';
  if (data.z <= -params.entryZ) return 'buy-candidate';
  if (data.z >= params.entryZ) return 'exit-candidate';
  return 'neutral';
}

async function runDryCycle(config, market, now) {
  for (const symbol of config.symbols) {
    const data = market.get(symbol);
    const action = decideAction({
      z: data?.z ?? null,
      price: data?.price ?? 0,
      mean: data?.mean ?? 0,
      samples: data?.closes ?? [],
      pos: {},
      now,
      params: config.params,
    });
    log(`decision ${symbol} action=${action.type} reason=${action.reason}`);
    if (action.type === 'buy') {
      log(`DRY_RUN would-buy ${symbol} reason=${action.reason}`);
    } else if (action.type === 'sell') {
      log(`DRY_RUN would-sell ${symbol} reason=${action.reason}`);
    }
  }
  try {
    const account = await apiJson(config, '/v1/account');
    log(`DRY_RUN account check ok equity=${parseDecimal(account.equity, 0)}`);
  } catch (error) {
    log(`DRY_RUN API check: ${error.message}`);
  }
  log('DRY_RUN complete: no orders placed and no state written');
  return false;
}

async function cycle(config, state, stateFile) {
  let now = Date.now();
  const activeEnd = Math.min(WINDOW_END, config.raceEnd);
  if (now >= activeEnd) {
    log('race window ended; exiting without new orders');
    return false;
  }
  const market = await fetchMarket(config.symbols);
  for (const symbol of config.symbols) {
    const data = market.get(symbol);
    const priceText = data?.price > 0 ? data.price.toFixed(6) : 'unavailable';
    const zText = data?.z !== null && data?.z !== undefined ? data.z.toFixed(3) : 'n/a';
    log(`market ${symbol} price=${priceText} z=${zText} signal=${marketSignalLabel(data, config.params)}`);
  }
  if (config.dryRun) return runDryCycle(config, market, now);

  await initializeOrderCounter(config, state, stateFile);
  await reconcilePending(config, state, stateFile);

  const [account, rawPositions] = await Promise.all([
    apiJson(config, '/v1/account'),
    apiJson(config, '/v1/positions'),
  ]);
  now = Date.now();
  const equity = parseDecimal(account.equity ?? account.net_equity, 0);
  if (!(equity > 0)) throw new Error('account equity unavailable or non-positive');
  await updateRiskState(state, equity, now, config.params, stateFile);
  const positions = normalizePositions(rawPositions, state, now);
  await saveState(stateFile, state);

  let instruments = new Map();
  try {
    instruments = await getInstruments(config);
  } catch (error) {
    log(`instrument lookup error: ${error.message}`);
  }
  let status = null;
  try {
    status = await apiJson(config, '/v1/status');
  } catch (error) {
    log(`status lookup error: ${error.message}`);
  }
  const halted = cryptoClassHalted(status);
  const inWindow = now >= WINDOW_START && now < activeEnd;
  const entriesOpen = inWindow && now < activeEnd - config.params.noEntryMin * 60_000;
  const closeOut = inWindow && now >= activeEnd - config.params.closeOutMin * 60_000;
  const belowCapitalFloor = state.startingEquity > 0 && equity <= 0.5 * state.startingEquity;
  const dailyHalted = state.haltDate === utcDate(now);
  const profitLocked = state.profitLockDate === utcDate(now);

  log(`account equity=${equity.toFixed(2)} dayOpen=${state.dayOpenEquity.toFixed(2)} peak=${state.dailyPeak.toFixed(2)} gross=${currentGross(positions).toFixed(2)}`);
  if (belowCapitalFloor) log('capital floor reached; exits only');
  else if (dailyHalted) log('daily drawdown brake active; exits only');
  else if (profitLocked) log('daily profit lock active; exits only');
  if (halted) log('crypto class halted; orders paused');

  const actions = [];
  for (const symbol of config.symbols) {
    const data = market.get(symbol);
    const rawPosition = positions.get(symbol)
      ?? { qty: 0, avgCost: 0, markPrice: 0, marketValue: 0, assetClass: ASSET_CLASS };
    if (closeOut && rawPosition.qty > 0) {
      const action = { type: 'sell', reason: 'race-closeout' };
      log(`decision ${symbol} action=sell reason=race-closeout`);
      if (!halted && !hasPending(state, symbol)) {
        actions.push({ symbol, action, rawPosition, meta: state.positionMeta[symbol], data, instrument: instruments.get(symbol) });
      }
      continue;
    }
    const decisionData = data?.price > 0
      ? data
      : rawPosition.markPrice > 0
        ? { price: rawPosition.markPrice, z: null, mean: 0, closes: [] }
        : null;
    if (!decisionData) continue;
    const meta = state.positionMeta[symbol];
    const action = decideAction({
      z: decisionData.z,
      price: decisionData.price,
      mean: decisionData.mean,
      samples: decisionData.closes,
      pos: {
        qty: rawPosition.qty,
        avgCost: rawPosition.avgCost,
        openedAt: meta?.openedAt,
        purpose: meta?.purpose,
      },
      now,
      params: config.params,
    });
    log(`decision ${symbol} action=${action.type} reason=${action.reason}`);
    if (action.type === 'sell' && inWindow && !halted && !hasPending(state, symbol)) {
      actions.push({ symbol, action, rawPosition, meta, data: decisionData, instrument: instruments.get(symbol) });
    }
  }

  const orderedSymbols = new Set();
  const sellDeadline = activeEnd;
  for (const item of actions) {
    if (Date.now() < sellDeadline && !halted) {
      await placeSell(
        config, state, stateFile, item.symbol, item.rawPosition, item.meta, item.instrument, item.action.reason,
      );
      orderedSymbols.add(item.symbol);
    }
  }

  const entryBlocked = !entriesOpen || halted || belowCapitalFloor || dailyHalted || profitLocked;
  let gross = currentGross(positions);
  if (!entryBlocked) {
    for (const symbol of config.symbols) {
      if (Date.now() >= activeEnd - config.params.noEntryMin * 60_000) break;
      const data = market.get(symbol);
      if (!data || data.z === null || data.z === undefined) continue;
      if (hasPending(state, symbol) || orderedSymbols.has(symbol)) continue;
      const rawPosition = positions.get(symbol)
        ?? { qty: 0, avgCost: 0, markPrice: 0, marketValue: 0, assetClass: ASSET_CLASS };
      // Never add to an existing long or flip a short.
      if (rawPosition.qty !== 0) continue;
      const meta = state.positionMeta[symbol];
      const action = decideAction({
        z: data.z,
        price: data.price,
        mean: data.mean,
        samples: data.closes,
        pos: {
          qty: rawPosition.qty,
          avgCost: rawPosition.avgCost,
          openedAt: meta?.openedAt,
          purpose: meta?.purpose,
        },
        now,
        params: config.params,
        entryBlocked,
      });
      if (action.type !== 'buy') continue;
      const instrument = instruments.get(symbol);
      if (!instrument || instrument.tradable === false) {
        log(`skip buy ${symbol}: venue instrument unavailable or not tradable`);
        continue;
      }
      const size = buySize(equity, rawPosition.marketValue, gross, data.price, instrument, config.params);
      if (!size) {
        log(`skip buy ${symbol}: target, gross cap, or venue minimum`);
        continue;
      }
      const placed = await makeOrder(config, state, stateFile, symbol, 'buy', size, action.reason);
      orderedSymbols.add(symbol);
      if (placed) gross += Number(size.value);
    }
  }

  // Activity floor: guarantee window fills/tag count during the final 12h.
  const maintenanceWindow = now >= WINDOW_END - 12 * 60 * 60 * 1000 && now < activeEnd;
  const maintenanceEntryOpen = maintenanceWindow && entriesOpen && !halted
    && !belowCapitalFloor && !dailyHalted;
  const maintenanceOpen = state.pending.some((item) => item.purpose === 'maintenance' && item.side === 'buy')
    || [...positions.entries()].some(([symbol, position]) => position.qty > 0 && state.positionMeta[symbol]?.purpose === 'maintenance');
  if (maintenanceEntryOpen && !maintenanceOpen) {
    try {
      const activity = await getRaceActivity(config, now);
      if (activity.fills < 10 || activity.tagged < 20) {
        const candidate = ['ALGO-USD', 'ADA-USD']
          .filter((symbol) => config.symbols.includes(symbol) && market.get(symbol))
          .filter((symbol) => {
            const position = positions.get(symbol);
            return (!position || position.qty === 0) && !hasPending(state, symbol) && !orderedSymbols.has(symbol);
          })
          .sort((a, b) => market.get(b).liquidity - market.get(a).liquidity)[0];
        if (candidate) {
          const data = market.get(candidate);
          const instrument = instruments.get(candidate);
          const grossRoom = equity * config.params.maxGrossFrac - gross;
          const maintenanceNotional = Number(truncateDecimal(Math.min(equity * 0.01, grossRoom), 2));
          const minQty = parseDecimal(instrument?.min_qty, 0);
          const withinEntryWindow = Date.now() < activeEnd - config.params.noEntryMin * 60_000;
          if (instrument && instrument.tradable !== false && withinEntryWindow
              && maintenanceNotional >= Math.max(25, minQty * data.price)) {
            log(`activity floor fills=${activity.fills} tagged=${activity.tagged}; maintenance entry ${candidate}`);
            await makeOrder(config, state, stateFile, candidate, 'buy', {
              kind: 'notional', value: maintenanceNotional.toFixed(2),
            }, 'maintenance');
          }
        }
      }
    } catch (error) {
      log(`activity check error: ${error.message}`);
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Configuration / entrypoint
// ---------------------------------------------------------------------------

function numberEnv(name, fallback, min, max) {
  const raw = process.env[name];
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number between ${min} and ${max}`);
  }
  return value;
}

function parseConfig() {
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');
  const rawCommit = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!rawCommit || !COMMIT8_RE.test(rawCommit)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit');
  }
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg';
  const symbols = (process.env.TRADE_SYMBOLS?.trim() || DEFAULT_SYMBOLS)
    .split(',')
    .map((symbol) => symbol.trim())
    .filter(Boolean);
  if (!symbols.length) throw new Error('TRADE_SYMBOLS must list at least one crypto symbol');
  for (const symbol of symbols) {
    if (!symbol.endsWith('-USD') || !SUPPORTED_SYMBOLS.has(symbol)) {
      throw new Error(`TRADE_SYMBOLS contains unsupported symbol: ${symbol}`);
    }
  }
  if (new Set(symbols).size !== symbols.length) throw new Error('TRADE_SYMBOLS must not contain duplicates');
  const raceEndText = process.env.RACE_END?.trim() || DEFAULT_RACE_END;
  const raceEnd = Date.parse(raceEndText);
  if (!Number.isFinite(raceEnd)) throw new Error('RACE_END must be a valid ISO timestamp');
  const params = {
    entryZ: numberEnv('ENTRY_Z', 1.4, 0.1, 10),
    posFrac: numberEnv('POS_FRAC', 0.04, 0.001, 0.5),
    maxGrossFrac: numberEnv('MAX_GROSS_FRAC', 0.12, 0.001, 1),
    takeProfit: numberEnv('TAKE_PROFIT', 0.008, 0.0001, 0.5),
    stopLoss: numberEnv('STOP_LOSS', 0.008, 0.0001, 0.5),
    maxHoldMin: numberEnv('MAX_HOLD_MIN', 45, 0.1, 1440),
    hardHoldMin: numberEnv('HARD_HOLD_MIN', 240, 0.1, 2880),
    maxDailyDd: numberEnv('MAX_DAILY_DD', 0.003, 0.0001, 1),
    dailyTarget: numberEnv('DAILY_TARGET', 0.001, 0.0001, 1),
    vetoDrop: numberEnv('VETO_DROP', 0.025, 0.0001, 0.5),
    maintenanceTakeProfit: numberEnv('MAINTENANCE_TAKE_PROFIT', 0.004, 0.0001, 0.5),
    maintenanceStopLoss: numberEnv('MAINTENANCE_STOP_LOSS', 0.0015, 0.0001, 0.5),
    maintenanceMaxHoldMin: numberEnv('MAINTENANCE_MAX_HOLD_MIN', 2, 0.1, 240),
    noEntryMin: numberEnv('NO_ENTRY_MIN', 30, 1, 1440),
    closeOutMin: numberEnv('CLOSE_OUT_MIN', 15, 0.1, 1440),
  };
  if (!(params.hardHoldMin > params.maxHoldMin)) {
    throw new Error('HARD_HOLD_MIN must be greater than MAX_HOLD_MIN');
  }
  if (!(params.closeOutMin < params.noEntryMin)) {
    throw new Error('CLOSE_OUT_MIN must be less than NO_ENTRY_MIN');
  }
  const tickSec = numberEnv('TICK_SEC', 20, 1, 3600);
  return {
    apiKey,
    baseUrl,
    commit8: rawCommit,
    symbols,
    tickSec,
    raceEnd,
    runOnce: process.env.ONCE === '1',
    dryRun: process.env.DRY_RUN === '1',
    params,
    counterReady: false,
  };
}

let stopRequested = false;
let sleepTimer;
let sleepResolve;

function interruptibleSleep(ms) {
  return new Promise((resolveSleep) => {
    sleepResolve = resolveSleep;
    sleepTimer = setTimeout(() => {
      sleepTimer = undefined;
      sleepResolve = undefined;
      resolveSleep();
    }, ms);
  });
}

function requestStop() {
  stopRequested = true;
  if (sleepTimer) clearTimeout(sleepTimer);
  sleepTimer = undefined;
  sleepResolve?.();
  sleepResolve = undefined;
}

async function main() {
  const config = parseConfig();
  const stateFile = join(stateDirectory(), 'state.json');
  const state = config.dryRun ? freshState() : await loadState(stateFile);
  process.once('SIGINT', requestStop);
  process.once('SIGTERM', requestStop);
  log(`starting Alder Quant symbols=${config.symbols.join(',')} commit8=${config.commit8} dryRun=${config.dryRun} tick=${config.tickSec}s`);
  while (!stopRequested) {
    try {
      const keepGoing = await cycle(config, state, stateFile);
      if (!keepGoing) break;
    } catch (error) {
      log(`cycle error: ${error.message}`);
    }
    if (config.runOnce || config.dryRun || stopRequested) break;
    await interruptibleSleep(config.tickSec * 1000);
  }
  log('bot stopped');
}

export { clientOrderId, computeZ, decideAction, parseDecimal, roundDownTo, truncateDecimal };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    log(`configuration error: ${error.message}`);
    process.exitCode = 1;
  });
}
