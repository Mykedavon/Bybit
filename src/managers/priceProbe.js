// src/managers/priceProbe.js
// TEST TOOL (logging only, never edits an ad).
// Tests the idea that Bybit hides ads priced too far below the "average market
// transaction price of the past hour" (NGN weighted ranking).
// Bybit does not publish that average, so this prints several stand-ins side by side:
//   1. simple average of the online ads' prices (your ads excluded)
//   2. quantity-weighted average of those prices (more USDC = more weight)
//   3. median price
//   4. weighted average price of YOUR completed sell orders in the last hour
// and shows how far each of your ads sits below each one.
// Turn on with LOG_PRICE_PROBE=true. Put the bot in Manual mode while testing so it
// does not move your ads while you edit them by hand.

const { client } = require('../bybit/client');
const { scheduleP2P } = require('../bybit/p2pRaw');
const config = require('../config');

const envNum = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

const PROBE_SECONDS = Math.max(30, envNum('PRICE_PROBE_SECONDS', 90));
const ADS_TO_FETCH = Math.min(50, Math.max(10, envNum('PRICE_PROBE_ADS', 20)));

const f2 = (n) => (Number.isFinite(n) ? n.toFixed(2) : 'n/a');
const run = (fn) => (typeof scheduleP2P === 'function' ? scheduleP2P(fn) : fn());

let timer = null;
let running = false;
let lastSig = null;

function enabled() {
  return String(process.env.LOG_PRICE_PROBE || '').toLowerCase() === 'true';
}

function median(nums) {
  const a = [...nums].sort((x, y) => x - y);
  if (a.length === 0) return NaN;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

async function fetchOnlineAds() {
  const res = await run(() =>
    client.getOnlineAds({
      tokenId: config.market.coin,
      currencyId: config.market.fiat,
      side: '1',
      size: String(ADS_TO_FETCH),
    })
  );
  const code = res && (res.ret_code ?? res.retCode);
  if (code !== undefined && code !== 0) {
    throw new Error(`${res.ret_msg ?? res.retMsg ?? 'error'} (ErrCode: ${code})`);
  }
  return (res.result || res).items || [];
}

// Your completed sell orders from the last hour
async function ownHourAverage() {
  try {
    const res = await run(() =>
      client.getMyOrders({ side: '1', status: '50', page: '1', size: '30' })
    );
    const code = res && (res.ret_code ?? res.retCode);
    if (code !== undefined && code !== 0) return { avg: NaN, n: 0 };

    const items = ((res.result || res).items || []).filter((o) => o.tokenId === config.market.coin);
    const since = Date.now() - 60 * 60 * 1000;
    let sumPQ = 0;
    let sumQ = 0;
    let n = 0;

    for (const o of items) {
      const t = Number(o.createDate);
      const when = t > 1e12 ? t : t * 1000; // ms or seconds
      if (!Number.isFinite(when) || when < since) continue;
      const price = Number(o.price);
      let qty = Number(o.notifyTokenQuantity);
      if (!Number.isFinite(qty) || qty <= 0) {
        const amount = Number(o.amount) || 0;
        qty = price > 0 && amount > price ? amount / price : amount;
      }
      if (!(price > 0) || !(qty > 0)) continue;
      sumPQ += price * qty;
      sumQ += qty;
      n += 1;
    }
    return { avg: sumQ > 0 ? sumPQ / sumQ : NaN, n };
  } catch (_) {
    return { avg: NaN, n: 0 };
  }
}

async function probe() {
  if (running || !enabled()) return;
  running = true;

  try {
    const ads = await fetchOnlineAds();
    const myIds = [config.ads.sellAd1Id, config.ads.sellAd2Id].map(String);

    const others = ads
      .filter((a) => !myIds.includes(String(a.id)))
      .map((a) => ({ price: Number(a.price), qty: Number(a.lastQuantity ?? a.quantity) || 0 }))
      .filter((a) => a.price > 0);

    if (others.length === 0) {
      console.log('[probe] no competitor ads returned');
      return;
    }

    const prices = others.map((a) => a.price);
    const simple = prices.reduce((s, p) => s + p, 0) / prices.length;
    const totalQty = others.reduce((s, a) => s + a.qty, 0);
    const weighted = totalQty > 0 ? others.reduce((s, a) => s + a.price * a.qty, 0) / totalQty : NaN;
    const med = median(prices);
    const own = await ownHourAverage();

    const refs = [
      ['simple avg', simple],
      ['qty-weighted avg', weighted],
      ['median', med],
      ['your last-hour sells', own.avg],
    ];

    const mine = [
      ['ad 1', ads.find((a) => String(a.id) === String(config.ads.sellAd1Id))],
      ['ad 2', ads.find((a) => String(a.id) === String(config.ads.sellAd2Id))],
    ];

    const sig = [simple, weighted, med, own.avg, ...mine.map(([, a]) => (a ? a.price : ''))]
      .map((v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(2) : String(v)))
      .join('|');
    if (sig === lastSig) return;
    lastSig = sig;

    console.log(
      `[probe] ${others.length} competitor ads (${Math.min(...prices)} – ${Math.max(...prices)}) | ` +
        refs
          .map(([name, v]) => `${name} ${f2(v)}${name === 'your last-hour sells' ? ` (${own.n} order${own.n === 1 ? '' : 's'})` : ''}`)
          .join(' | ')
    );

    for (const [label, ad] of mine) {
      if (!ad) {
        console.log(`[probe] ${label}: NOT in the online list`);
        continue;
      }
      const p = Number(ad.price);
      const parts = refs
        .filter(([, v]) => Number.isFinite(v))
        .map(([name, v]) => `${(p - v >= 0 ? '+' : '') + f2(p - v)} (${((p - v) / v * 100).toFixed(2)}%) vs ${name}`);
      console.log(`[probe] ${label} at ₦${f2(p)}: ${parts.join(' | ')}`);
    }
  } catch (err) {
    console.log('[probe] error:', err.message);
  } finally {
    running = false;
  }
}

function start() {
  if (timer) return;
  if (!enabled()) return;
  console.log(`[probe] price probe on: every ${PROBE_SECONDS}s, ${ADS_TO_FETCH} ads (logging only)`);
  probe().catch(() => {});
  timer = setInterval(() => probe().catch(() => {}), PROBE_SECONDS * 1000);
}

function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = { start, stop, probe };