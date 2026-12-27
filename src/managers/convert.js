// src/managers/convert.js
// The Telegram "Convert" button: swaps all your Funding USDT into USDC, or USDC into USDT.
//   1. move it from Funding to Unified Trading
//   2. spot USDCUSDT: limit order at the best opposite price, "immediate or cancel", so nothing
//      is ever left pending. An unfilled part is retried at the new price.
//   3. move what you received (and anything unsold) back to Funding
// Price guards: CONVERT_MAX_BUY_PRICE (1.0020), CONVERT_MIN_SELL_PRICE (0.9990).
// The API key needs "Spot trade" and "Account Transfer". It must NOT have Withdrawal.

const crypto = require('crypto');
const config = require('../config');

const BASE_URL = process.env.BYBIT_P2P_BASE_URL || 'https://api.bybit.com';
const RECV_WINDOW = '5000';
const SYMBOL = 'USDCUSDT';
const TRIES = 6;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const envPrice = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const maxBuy = () => envPrice('CONVERT_MAX_BUY_PRICE', 1.002);
const minSell = () => envPrice('CONVERT_MIN_SELL_PRICE', 0.999);

async function call(method, path, params = {}) {
  const query = method === 'GET' ? new URLSearchParams(params).toString() : '';
  const body = method === 'POST' ? JSON.stringify(params) : '';
  const timestamp = String(Date.now());
  const sign = crypto
    .createHmac('sha256', config.bybit.apiSecret)
    .update(timestamp + config.bybit.apiKey + RECV_WINDOW + (method === 'GET' ? query : body))
    .digest('hex');
  const res = await fetch(BASE_URL + path + (query ? `?${query}` : ''), {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-BAPI-API-KEY': config.bybit.apiKey,
      'X-BAPI-TIMESTAMP': timestamp,
      'X-BAPI-SIGN': sign,
      'X-BAPI-RECV-WINDOW': RECV_WINDOW,
    },
    body: method === 'POST' ? body : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (_) {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 150)}`);
  }
  if (json.retCode !== 0) {
    const denied = json.retCode === 10005 ? ' — turn on "Spot trade" and "Account Transfer" for the API key on Bybit' : '';
    const err = new Error(`${json.retMsg || 'error'} (ErrCode: ${json.retCode})${denied}`);
    err.code = json.retCode; // Bybit refused the request, so nothing was done
    throw err;
  }
  return json.result;
}

// Cut (never round up) to a number of decimals
const cut = (n, decimals) => {
  const f = 10 ** decimals;
  return Math.floor(n * f + 1e-7) / f;
};
const decimalsOf = (step) => {
  const s = String(step);
  return s.includes('.') ? s.split('.')[1].replace(/0+$/, '').length : 0;
};

async function balance(accountType, coin) {
  const r = await call('GET', '/v5/asset/transfer/query-account-coins-balance', { accountType, coin });
  const row = (r.balance || []).find((c) => c.coin === coin);
  return row ? Number(row.transferBalance) || 0 : 0;
}

async function move(coin, amount, from, to) {
  const r = await call('POST', '/v5/asset/transfer/inter-transfer', {
    transferId: crypto.randomUUID(),
    coin,
    amount: String(amount),
    fromAccountType: from,
    toAccountType: to,
  });
  if (r.status && r.status === 'FAILED') throw new Error(`transfer ${from} → ${to} failed`);
}

async function bestPrice(side) {
  const r = await call('GET', '/v5/market/orderbook', { category: 'spot', symbol: SYMBOL, limit: '1' });
  const row = side === 'Buy' ? r.a && r.a[0] : r.b && r.b[0];
  if (!row) throw new Error('the order book is empty');
  return { text: row[0], value: Number(row[0]) };
}

const outsideGuard = (side, price) =>
  side === 'Buy'
    ? price > maxBuy() + 1e-9 && `price ${price} is above your limit ${maxBuy()}`
    : price < minSell() - 1e-9 && `price ${price} is below your limit ${minSell()}`;

const plan = (to) =>
  to === 'USDC' ? { from: 'USDT', to: 'USDC', side: 'Buy' } : { from: 'USDC', to: 'USDT', side: 'Sell' };

// What a tap would do: shown on the Yes/No button. Moves nothing.
async function quote(to) {
  const p = plan(to);
  const amount = cut(await balance('FUND', p.from), 4);
  if (amount < 1) return { ...p, ok: false, message: `No ${p.from} in Funding to convert.` };
  const price = await bestPrice(p.side);
  const why = outsideGuard(p.side, price.value);
  if (why) return { ...p, ok: false, message: `Not converting: ${why}.` };
  return { ...p, ok: true, amount, price: price.value };
}

async function readOrder(orderId) {
  const done = new Set(['Filled', 'Cancelled', 'PartiallyFilledCanceled', 'Rejected', 'Deactivated']);
  for (let i = 0; i < 10; i++) {
    await sleep(400);
    try {
      const r = await call('GET', '/v5/order/realtime', { category: 'spot', symbol: SYMBOL, orderId });
      const o = (r.list || [])[0];
      if (o && done.has(o.orderStatus)) return o;
    } catch (err) {
      console.log(`[convert] could not read order ${orderId}: ${err.message}`);
    }
  }
  // Unknown result: never place another order on top of it
  throw new Error(`could not confirm order ${orderId}. Check Spot order history before trying again`);
}

async function trade(side, amount) {
  let info = {};
  try {
    info = await call('GET', '/v5/market/instruments-info', { category: 'spot', symbol: SYMBOL });
  } catch (err) {
    console.log(`[convert] market info unavailable, using 2 decimals: ${err.message}`);
  }
  const lot = ((info.list || [])[0] || {}).lotSizeFilter || {};
  const qtyDecimals = lot.basePrecision ? decimalsOf(lot.basePrecision) : 2;
  const minQty = Number(lot.minOrderQty) || 0;
  const minAmt = Number(lot.minOrderAmt) || 1;

  // left = what remains of the coin we are spending
  const out = { left: amount, spent: 0, received: 0, coinQty: 0, value: 0, note: '' };
  for (let i = 0; i < TRIES; i++) {
    let price;
    try {
      price = await bestPrice(side);
    } catch (err) {
      out.note = err.message;
      break;
    }
    const why = outsideGuard(side, price.value);
    if (why) {
      out.note = why;
      break;
    }
    const qty = cut(side === 'Buy' ? out.left / price.value : out.left, qtyDecimals);
    if (qty <= 0 || qty < minQty || qty * price.value < minAmt) break; // only dust left

    let created;
    try {
      created = await call('POST', '/v5/order/create', {
        category: 'spot',
        symbol: SYMBOL,
        side,
        orderType: 'Limit',
        qty: qty.toFixed(qtyDecimals),
        price: price.text,
        timeInForce: 'IOC',
      });
    } catch (err) {
      // A refusal means no order: stop and send the money back. A lost connection is unknown: give up.
      if (err.code === undefined) throw err;
      out.note = err.message;
      break;
    }
    const o = await readOrder(created.orderId);
    const filled = Number(o.cumExecQty) || 0;
    const value = Number(o.cumExecValue) || 0;
    const fee = Number(o.cumExecFee) || 0; // charged in the coin received
    out.coinQty += filled;
    out.value += value;
    out.spent += side === 'Buy' ? value : filled;
    out.received += (side === 'Buy' ? filled : value) - fee;
    out.left = Math.max(0, amount - out.spent);
    console.log(`[convert] ${side} ${qty} @ ${price.text}: ${o.orderStatus}, filled ${filled}`);
  }
  return out;
}

let busy = false;

// -> { ok, message }  The message is ready for Telegram.
async function convert(to, shownAmount) {
  if (busy) return { ok: false, message: '⏳ A conversion is already running.' };
  busy = true;
  const p = plan(to);
  let where = 'Funding';
  try {
    const have = cut(await balance('FUND', p.from), 4);
    const amount = Math.min(have, shownAmount || have);
    if (amount < 1) return { ok: false, message: `No ${p.from} in Funding to convert.` };
    const price = await bestPrice(p.side);
    const why = outsideGuard(p.side, price.value);
    if (why) return { ok: false, message: `⚠️ Not converting: ${why}. Nothing moved.` };

    where = 'Funding or Unified Trading';
    await move(p.from, amount, 'FUND', 'UNIFIED');
    where = 'Unified Trading';
    await sleep(500);
    const t = await trade(p.side, amount);

    // Send back only what came from this conversion
    for (const [coin, qty] of [[p.to, t.received], [p.from, t.left]]) {
      if (qty < 0.0001) continue;
      const free = await balance('UNIFIED', coin);
      const back = cut(Math.min(qty, free), 4);
      if (back > 0) await move(coin, back, 'UNIFIED', 'FUND');
    }
    where = 'Funding';

    if (t.coinQty <= 0) {
      return { ok: false, message: `⚠️ Nothing was swapped${t.note ? `: ${t.note}` : ''}. Your ${p.from} is back in Funding.` };
    }
    const avg = t.value / t.coinQty;
    const lines = [
      '✅🎉 Swap successful!',
      '',
      `💸 Swapped: ${t.spent.toFixed(4)} ${p.from}`,
      `💰 Received: ${t.received.toFixed(4)} ${p.to}`,
      `📈 Price: ${avg.toFixed(4)} USDT`,
      '🏦 Back in Funding',
    ];
    if (t.left >= 1) lines.push('', `⚠️ ${t.left.toFixed(4)} ${p.from} was not swapped${t.note ? `: ${t.note}` : ''}.`);
    return { ok: true, message: lines.join('\n') };
  } catch (err) {
    console.error(`[convert] ${p.from} → ${p.to} failed: ${err.message}`);
    return { ok: false, message: `❌ Swap problem: ${err.message}\nCheck your ${where} account on Bybit.` };
  } finally {
    busy = false;
  }
}

module.exports = { quote, convert };
