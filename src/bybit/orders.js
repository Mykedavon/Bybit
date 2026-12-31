// src/bybit/orders.js
// Fetches your completed USDC buy orders.
// Used to calculate weighted average buy price (profit floor).

const { client } = require('./client');
const config = require('../config');

// ── Fetch completed buy orders for a coin ─────────────────
async function fetchCompletedBuys(limit = config.profit.weightedAvgBuyCount) {
  // The list mixes every coin, newest first. Look through up to 5 pages so the other
  // coin's buys do not hide this coin's history.
  const coin = config.market.coin;
  const items = [];
  for (let page = 1; page <= 5; page++) {
    const response = await client.getMyOrders({
      side: '0',       // 0 = buy
      status: '50',    // 50 = finished
      page: String(page),
      size: '30',
    });
    const code = response && (response.ret_code ?? response.retCode);
    if (code !== undefined && code !== 0 && page === 1) {
      throw new Error(`getMyOrders failed: ${code} ${response.ret_msg ?? response.retMsg ?? ''}`);
    }
    const batch = (response.result || response).items || [];
    items.push(...batch);
    const have = items.filter((o) => o.tokenId === coin).length;
    if (batch.length < 30 || have >= limit) break;
  }

  // Filter to this coin only, sort by newest first
  const coinBuys = items
    .filter((o) => o.tokenId === coin)
    .sort((a, b) => Number(b.createDate) - Number(a.createDate));

  const latest = coinBuys.slice(0, limit);

  console.log(`[orders] fetched ${latest.length} recent ${coin} buys`);

  return latest;
}

// ── Calculate weighted average buy price ──────────────────
// weighted_avg = sum(amount × price) / sum(amount)
function weightedAvgBuyPrice(buys) {
  if (!buys || buys.length === 0) return null;

  let totalNgn = 0;
  let totalUsdc = 0;

  for (const b of buys) {
    const amount = Number(b.amount) || 0;
    const price = Number(b.price) || 0;
    totalNgn += amount * price;
    totalUsdc += amount;
  }

  if (totalUsdc === 0) return null;
  return totalNgn / totalUsdc;
}

// Coin quantity of one order: notifyTokenQuantity, else amount (naira) / price
function coinQty(o) {
  const qty = Number(o.notifyTokenQuantity);
  if (Number.isFinite(qty) && qty > 0) return qty;
  const amount = Number(o.amount) || 0;
  const price = Number(o.price) || 0;
  return price > 0 && amount > price ? amount / price : amount;
}

// ── Cost of the coins you hold ────────────────────────────
// Take the newest buys until their quantity reaches `target`; the oldest one counts only
// for the part still needed. avg = sum(qty × price) / sum(qty).
function costBasis(buys, target) {
  let qty = 0;
  let ngn = 0;
  let count = 0;
  for (const b of buys) {
    const price = Number(b.price) || 0;
    const take = Math.min(coinQty(b), target - qty);
    if (price <= 0 || take <= 0) continue;
    qty += take;
    ngn += take * price;
    count += 1;
    if (qty >= target - 1e-6) break;
  }
  return { avg: qty > 0 ? ngn / qty : null, qty, count };
}

// Newest completed buys of the active coin, enough of them to cover `target` coins
async function fetchBuysCovering(target) {
  const coin = config.market.coin;
  const mine = [];
  for (let page = 1; page <= 15; page++) {
    const response = await client.getMyOrders({ side: '0', status: '50', page: String(page), size: '30' });
    const code = response && (response.ret_code ?? response.retCode);
    if (code !== undefined && code !== 0) {
      throw new Error(`getMyOrders failed: ${code} ${response.ret_msg ?? response.retMsg ?? ''}`);
    }
    const batch = (response.result || response).items || [];
    mine.push(...batch.filter((o) => o.tokenId === coin));
    if (batch.length < 30 || mine.reduce((s, o) => s + coinQty(o), 0) >= target) break;
  }
  return mine.sort((a, b) => Number(b.createDate) - Number(a.createDate));
}

// ── Profit floor ──────────────────────────────────────────
function profitFloor(weightedAvg) {
  if (weightedAvg === null) return null;
  return weightedAvg + config.profit.minProfitPerUsdc;
}

module.exports = {
  fetchCompletedBuys,
  weightedAvgBuyPrice,
  fetchBuysCovering,
  costBasis,
  coinQty,
  profitFloor,
};