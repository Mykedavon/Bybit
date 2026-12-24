// src/managers/autoBuyManager.js
// Monitors spendable USDC and manages BUY_AD_1_ID:
// - "Owned" USDC = spendable + USDC on hold in pending sell orders + USDC still
//   coming in from pending buy orders (Bybit already took those off the ad's
//   remaining quantity). Wanted buy quantity = AUTO_BUY_TARGET_USDC - owned.
//   The ad is only edited when owned + remaining quantity drifts from the target.
// - When owned < AUTO_BUY_TRIGGER_USDC and the buy ad is offline, or online but
//   stuck below the minimum order, it edits the ad (price from the buy market,
//   wanted quantity) and makes sure it is online (MODIFY for a stuck online ad,
//   ACTIVE relist for an offline one).
// - While the ad is online, every cycle it re-syncs BOTH the price and the quantity
//   (so a cancelled or new sell order is reflected). Bybit takes the ad offline by
//   itself when the remaining value drops below the minimum order.
// - Competitors: reliable traders with enough USDC whose limits cover
//   AUTO_BUY_FILTER_FIAT_NGN and whose max limit - min limit is at least
//   MIN_LIMIT_SPREAD_NGN (default 15000). Bids #1 + step when the top 3 are tight,
//   else #2 + step.
// - Telegram "Buy ad: Manual" button: when on, this module does not touch the buy ad.

const { client } = require('../bybit/client');
const { fetchLiveBuyAds } = require('../bybit/market');
const { scheduleP2P } = require('../bybit/p2pRaw');
const { getUsdcBalances, readOpenBuys } = require('./inventory');
const nombaBalance = require('../nomba/balance');
const { spreadNeed, spreadOk, describeNarrow } = require('./limitFilter');
const config = require('../config');
const coins = require('../coins');

// Telegram "Buy ad: Manual" switch
function buyIsManual() {
  try {
    return require('../telegram/bot').isBuyManual();
  } catch (_) {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const floor2 = (n) => Math.floor(Number(n) * 100 + 1e-9) / 100;
const fmt = (n) => (Number.isFinite(Number(n)) ? Number(n).toFixed(2) : 'n/a');

const STATUS_LABEL = { 10: 'online', 20: 'offline', 30: 'completed' };

// Quantity changes smaller than this (USDC) are not worth an edit
const QTY_TOLERANCE = 1;

const paymentCache = new Map(); // adId -> { ids, at }
const PAYMENT_CACHE_MS = 10 * 60 * 1000;

let timer = null;
let running = false;
let lastQuietMsg = null; // repeated "nothing to do" lines are printed once
let lastStatusSig = null;
let lastMarketSig = null;
let lastIgnoredSig = null;
let lastMoneySig = null; // what moved since the Nomba balance was read

// Kept back from the balance for transfer fees
const reserveNgn = () => envNumber('AUTO_BUY_RESERVE_NGN', 100);

function runP2P(fn) {
  return typeof scheduleP2P === 'function' ? scheduleP2P(fn) : fn();
}

// Print a "nothing happened" line only when it changes
function logQuiet(msg) {
  if (msg !== lastQuietMsg) {
    console.log(msg);
    lastQuietMsg = msg;
  }
}

function cleanAdId(raw) {
  return String(raw || '').trim().replace(/^['"]|['"]$/g, '');
}

// ── Filters (genuine trader, enough USDC, range covers your size) ──
function isGenuineBuyer(ad) {
  const price = Number(ad.price);
  const rate = Number(ad.completionRate) || 0;
  const orders = Number(ad.recentOrders) || 0;

  return (
    Number.isFinite(price) &&
    price > 0 &&
    rate >= config.competitor.minCompletionRate &&
    orders >= config.competitor.minOrders30d
  );
}

function excludeOwnAds(ads) {
  // Every ad of both coins is yours, never a competitor
  const myIds = coins.allOwnIds().map(cleanAdId).filter(Boolean);

  return ads.filter((ad) => !myIds.includes(String(ad.id)));
}

function matchesBuyMarketFilters(ad, targetFiat = config.autoBuy.filterFiatNgn) {
  const qty = Number(ad.lastQuantity ?? ad.quantity) || 0;
  if (qty < config.autoBuy.minCompetitorQtyUsdc) return false;

  const minFiat = Number(ad.minAmount);
  const maxFiat = Number(ad.maxAmount);

  if (Number.isFinite(minFiat) && minFiat > 0 && targetFiat < minFiat) return false;
  if (Number.isFinite(maxFiat) && maxFiat > 0 && targetFiat > maxFiat) return false;

  return true;
}

// ── Top-10 average + #1 vs #2 competitive pricing ─────────
function computeBuyTarget(filteredAds) {
  const sortedDesc = [...filteredAds]
    .filter((ad) => Number.isFinite(Number(ad.price)) && Number(ad.price) > 0)
    .sort((a, b) => Number(b.price) - Number(a.price));

  if (sortedDesc.length === 0) {
    return { targetPrice: null, reason: 'no_matching_buy_competitor' };
  }

  const top10 = sortedDesc.slice(0, 10);
  const avgTop10 = top10.reduce((sum, ad) => sum + Number(ad.price), 0) / top10.length;

  const first = Number(top10[0].price);
  const second = top10[1] ? Number(top10[1].price) : null;
  const third = top10[2] ? Number(top10[2].price) : null;

  const maxSpread = config.autoBuy.maxSpreadNgn; // default 1.00 NGN
  const step = config.autoBuy.outbidStepNgn; // default 0.01 NGN

  const d1 = (n) => Number(n).toFixed(2);
  let anchorPrice = first;
  let rankTarget = 1;
  let selectionReason = `top bids are within ₦${d1(maxSpread)} of each other and of the top-10 average → bidding above #1 (₦${d1(first)})`;

  if (second !== null) {
    const gap1to2 = first - second;
    const gap1to3 = third !== null ? first - third : gap1to2;
    const gap1toAvg = first - avgTop10;

    const top3Tight = gap1to2 <= maxSpread + 1e-9 && gap1to3 <= maxSpread + 1e-9;
    const closeToAvg = gap1toAvg <= maxSpread + 1e-9;

    if (!top3Tight || !closeToAvg) {
      anchorPrice = second;
      rankTarget = 2;
      const why = [];
      if (gap1to2 > maxSpread + 1e-9) why.push(`₦${d1(gap1to2)} above #2 (₦${d1(second)})`);
      if (third !== null && gap1to3 > maxSpread + 1e-9) why.push(`₦${d1(gap1to3)} above #3 (₦${d1(third)})`);
      if (!closeToAvg) why.push(`₦${d1(gap1toAvg)} above the top-${top10.length} average (₦${d1(avgTop10)})`);
      selectionReason =
        `#1 (₦${d1(first)}) is ${why.join(', ')} — more than the ₦${d1(maxSpread)} allowed, so it is treated as an outlier → ` +
        `bidding above #2 (₦${d1(second)}) and sitting second`;
    }
  }

  let targetPrice = Number((anchorPrice + step).toFixed(2));

  // Tie check: at the same price the advertiser with the higher completion rate ranks
  // first. If our bid equals the price of an ad rated above TIE_MIN_RATE_PCT
  // (default 99, strictly above), bid TIE_UNDERCUT_NGN (default 0.01) higher and check again.
  const tieStep = Number.isFinite(Number(process.env.TIE_UNDERCUT_NGN)) && process.env.TIE_UNDERCUT_NGN !== ''
    ? Number(process.env.TIE_UNDERCUT_NGN) : 0.01;
  const tieMinRate = (Number.isFinite(Number(process.env.TIE_MIN_RATE_PCT)) && process.env.TIE_MIN_RATE_PCT !== ''
    ? Number(process.env.TIE_MIN_RATE_PCT) : 99) / 100;
  if (tieStep > 0) {
    for (let i = 0; i < 5; i++) {
      const tied = sortedDesc.find(
        (ad) =>
          Math.abs(Number(ad.price) - targetPrice) < 0.005 &&
          (Number(ad.completionRate) || 0) > tieMinRate + 1e-9
      );
      if (!tied) break;
      const next = Number((targetPrice + tieStep).toFixed(2));
      selectionReason += ` | ₦${targetPrice} equals an ad rated ${((Number(tied.completionRate) || 0) * 100).toFixed(1)}% (above ${(tieMinRate * 100).toFixed(0)}%) → bidding ₦${tieStep} more → ₦${next}`;
      targetPrice = next;
    }
  }

  let capped = false;
  if (config.autoBuy.maxPriceNgn > 0 && targetPrice > config.autoBuy.maxPriceNgn) {
    const wanted = targetPrice;
    targetPrice = Number(config.autoBuy.maxPriceNgn.toFixed(2));
    capped = true;
    selectionReason +=
      ` | CAPPED: wanted ₦${d1(wanted)} but your price cap AUTO_BUY_MAX_PRICE_NGN is ₦${d1(config.autoBuy.maxPriceNgn)}` +
      (first > targetPrice + 1e-9 ? ` — the top bid is ₦${d1(first)}, so you cannot reach #1` : '');
  }

  return {
    targetPrice,
    rankTarget,
    capped,
    reason: selectionReason,
    avgTop10: Number(avgTop10.toFixed(2)),
    firstPrice: first,
    secondPrice: second,
    thirdPrice: third,
    topPrices: top10.slice(0, 5).map((ad) => Number(ad.price)),
  };
}

// Fewer than AUTO_BUY_THIN_MARKET_BIDS (default 3) bids cover your size: one bid on its own
// (or none) says little, so also look at every reliable bid with enough coin, and take the
// cheaper answer. With no bid at all your price can only come down, never go up.
function checkThinMarket(main, usable, genuine, currentPrice) {
  if (usable >= envNumber('AUTO_BUY_THIN_MARKET_BIDS', 3)) return main;
  // Bids whose minimum order is above your size are a different market: never compare with them
  const wider = computeBuyTarget(
    genuine.filter(
      (ad) =>
        (Number(ad.lastQuantity ?? ad.quantity) || 0) >= config.autoBuy.minCompetitorQtyUsdc &&
        !(Number(ad.minAmount) > config.autoBuy.filterFiatNgn)
    )
  );
  if (!wider.targetPrice) return main;

  const why = `only ${usable} bid(s) cover ₦${config.autoBuy.filterFiatNgn}, so all reliable bids are checked`;
  if (main.targetPrice) {
    return wider.targetPrice < main.targetPrice ? { ...wider, reason: `${why} | ${wider.reason}` } : main;
  }
  if (Number.isFinite(currentPrice) && currentPrice > 0 && wider.targetPrice >= currentPrice) {
    return { ...wider, targetPrice: currentPrice, reason: `${why} | they are not below your ₦${currentPrice}, so it stays` };
  }
  return { ...wider, reason: `${why} | ${wider.reason}` };
}

// ── Read ad info via SDK (retries on rate limit) ──────────
async function fetchBuyAdInfo(adId, attempts = 4) {
  for (let i = 1; i <= attempts; i++) {
    const response = await runP2P(() => client.getAdInfo(adId));
    const code = response && (response.ret_code ?? response.retCode);

    if (code === 10006 && i < attempts) {
      const delayMs = 3000 * i + Math.floor(Math.random() * 700);
      console.log(
        `[autoBuy] getAdInfo rate limited, retry ${i}/${attempts - 1} in ${(delayMs / 1000).toFixed(1)}s`
      );
      await sleep(delayMs);
      continue;
    }

    if (code !== undefined && code !== 0) {
      throw new Error(`${response.ret_msg ?? response.retMsg ?? 'error'} (ErrCode: ${code})`);
    }
    return response.result || response;
  }
}

function extractPaymentIds(adId, info) {
  const cached = paymentCache.get(adId);
  if (cached && Date.now() - cached.at < PAYMENT_CACHE_MS) return cached.ids;

  const terms = Array.isArray(info.paymentTerms) ? info.paymentTerms : [];
  const ids = terms
    .map((t) => (t && t.id !== undefined && t.id !== null ? String(t.id) : ''))
    .filter(Boolean);

  if (ids.length === 0) {
    throw new Error(`buy ad ${adId} has no paymentTerms`);
  }

  paymentCache.set(adId, { ids, at: Date.now() });
  return ids;
}

function normalizePrefs(prefs) {
  const out = {};
  for (const [k, v] of Object.entries(prefs || {})) {
    if (v === null || v === undefined) continue;
    out[k] = String(v);
  }
  return out;
}

// actionType: 'MODIFY' edits the ad, 'ACTIVE' relists (re-onlines) it
// Order limits (minAmount / maxAmount) are sent back exactly as they are on Bybit,
// so the bot only ever changes the price and the quantity.
async function updateBuyAd(adId, info, price, quantity, paymentIds, actionType = 'MODIFY') {
  const cleanQty = floor2(quantity);
  const hasLimit = (v) => v !== undefined && v !== null && v !== '' && Number(v) > 0;
  const minAmount = hasLimit(info.minAmount) ? String(info.minAmount) : String(config.autoBuy.minAmountNgn);
  const maxAmount = hasLimit(info.maxAmount) ? String(info.maxAmount) : String(config.autoBuy.maxAmountNgn);

  const params = {
    id: String(adId),
    priceType: info.priceType ? String(info.priceType) : '0',
    premium: '',
    price: String(price),
    quantity: String(cleanQty),
    minAmount,
    maxAmount,
    remark: info.remark || '',
    tradingPreferenceSet: normalizePrefs(info.tradingPreferenceSet),
    paymentIds,
    actionType,
    paymentPeriod: String(info.paymentPeriod || '15'),
  };

  if (config.dryRun) {
    console.log(`[autoBuy] DRY_RUN — would send ${actionType}:`, JSON.stringify(params));
    return { ok: true, action: 'dry_run', price, quantity: cleanQty };
  }

  const res = await runP2P(() => client.updateAd(params));
  const code = res && (res.ret_code ?? res.retCode);
  if (code !== undefined && code !== 0) {
    throw new Error(`${res.ret_msg ?? res.retMsg ?? 'error'} (ErrCode: ${code})`);
  }

  return { ok: true, action: 'updated', price, quantity: cleanQty };
}

// ── Which buy ads exist, and what each one is for ─────────
// USDC: one ad (BUY_AD_1_ID) = the main ad.
// USDT: buy ad 2 = main (competitors whose limits include ₦50,000, its rules never change),
//       buy ad 3 = same payment methods as ad 3 itself, steps back (cheaper) if it would
//                  collide with ad 2,
//       buy ad 1 = low and cheap (competitors whose limits include ₦10,000): just inside the
//                  top 5, and always at least BUY_AD1_MIN_GAP_NGN (default 3) below ad 2.
function buyAdPlan() {
  const a1 = cleanAdId(config.ads.buyAd1Id);
  const a2 = cleanAdId(config.ads.buyAd2Id);
  const a3 = cleanAdId(config.ads.buyAd3Id);
  if (!a2) return a1 ? [{ key: 'main', tag: 'buy ad', adId: a1 }] : [];
  const plan = [{ key: 'main', tag: 'buy ad 2', adId: a2 }];
  if (a3) plan.push({ key: 'payments', tag: 'buy ad 3', adId: a3 });
  if (a1) plan.push({ key: 'low', tag: 'buy ad 1', adId: a1 });
  return plan;
}

const envNumber = (name, fallback) => {
  const raw = process.env[name];
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
};

// Bybit refuses two of your ads at (nearly) the same price (90043). The gap starts at
// BUY_AD_SEPARATION_NGN (default 0.25) and widens one step each time Bybit complains.
const SEP_STEPS = [0.25, 0.5, 1, 1.5, 2, 3, 4, 5, 7.5, 10, 15];
let sepStep = (() => {
  const want = envNumber('BUY_AD_SEPARATION_NGN', 0.25);
  const i = SEP_STEPS.findIndex((v) => v >= want);
  return i === -1 ? SEP_STEPS.length - 1 : i;
})();
const buySep = () => SEP_STEPS[sepStep];
let widenedThisCycle = false;
function widenBuySep(tag, price, message) {
  console.log(`[autoBuy] ${tag}: Bybit refused ₦${price} (${message})`);
  // Widen at most once per cycle, so one refusal cannot push the gap up several steps
  if (widenedThisCycle) return;
  widenedThisCycle = true;
  if (sepStep < SEP_STEPS.length - 1) sepStep += 1;
  console.log(`[autoBuy] buy ads will now sit at least ₦${buySep()} apart (it widens only when Bybit refuses a price)`);
}

// If `price` is within `sep` of any anchor, move it just below that anchor (cheaper)
function stepBack(price, anchors, sep) {
  let p = price;
  for (let i = 0; i < 10; i++) {
    const hit = anchors.find((a) => Number.isFinite(a) && Math.abs(p - a) < sep - 1e-9);
    if (hit === undefined) break;
    p = Number((hit - sep).toFixed(2));
  }
  return p;
}

// The payment method type IDs on one of your own ads (from the ad itself)
function ownPaymentTypes(info) {
  let ids = Array.isArray(info.payments) ? info.payments.map(String).filter(Boolean) : [];
  if (ids.length === 0 && Array.isArray(info.paymentTerms)) {
    ids = info.paymentTerms
      .map((t) => (t && t.paymentType !== undefined && t.paymentType !== null ? String(t.paymentType) : ''))
      .filter(Boolean);
  }
  return [...new Set(ids)];
}

// Buy ad 1 (low): inside the top 5 of the competitors it can see, never closer than
// BUY_AD1_MIN_GAP_NGN to buy ad 2
function computeLowTarget(matched, mainPrice) {
  const sorted = [...matched]
    .filter((ad) => Number.isFinite(Number(ad.price)) && Number(ad.price) > 0)
    .sort((a, b) => Number(b.price) - Number(a.price));
  if (sorted.length === 0) return { targetPrice: null, reason: 'no_matching_buy_competitor' };

  const n = Math.min(5, sorted.length);
  const fifth = Number(sorted[n - 1].price);
  const step = config.autoBuy.outbidStepNgn;
  let price = Number((fifth + step).toFixed(2));
  let reason = `just above #${n} (₦${fifth.toFixed(2)}) of the ${sorted.length} usable bids → ₦${price.toFixed(2)}, inside the top 5`;

  const gap = envNumber('BUY_AD1_MIN_GAP_NGN', 3);
  if (Number.isFinite(mainPrice)) {
    const cap = Number((mainPrice - gap).toFixed(2));
    if (price > cap + 1e-9) {
      reason += ` | held ₦${gap} under buy ad 2 (₦${mainPrice.toFixed(2)}) → ₦${cap.toFixed(2)}`;
      price = cap;
    }
  }
  if (config.autoBuy.maxPriceNgn > 0 && price > config.autoBuy.maxPriceNgn) {
    price = Number(config.autoBuy.maxPriceNgn.toFixed(2));
    reason += ` | capped at AUTO_BUY_MAX_PRICE_NGN ₦${price.toFixed(2)}`;
  }
  return { targetPrice: price, reason, topPrices: sorted.slice(0, 5).map((a) => Number(a.price)) };
}

// Per-ad log memory (so repeated lines are printed once)
const quietByAd = new Map();
const sigByAd = new Map();
function quiet(tag, msg) {
  if (quietByAd.get(tag) !== msg) {
    console.log(msg);
    quietByAd.set(tag, msg);
  }
}

// ── Look at one buy ad and fix its price/quantity ─────────
// st = { key, tag, adId, info, status, online, stuck, needsPost }
async function applyBuyAd(st, decision, ctx) {
  const { adId, info, tag, online, needsPost } = st;
  const { owned, incomingKnown, multi, available } = ctx;
  // From the Nomba balance the quantity depends on this ad's price
  const byMoney = available !== null;
  const desiredQty = byMoney ? floor2(available / decision.targetPrice) : ctx.desiredQty;
  const why = byMoney
    ? `₦${fmt(available)} in Nomba / ₦${decision.targetPrice}`
    : `${config.autoBuy.targetTotalUsdc} target - ${fmt(owned)} owned`;
  const P = multi ? `[autoBuy] ${tag}:` : '[autoBuy]';
  const paymentIds = extractPaymentIds(adId, info);

  // Case 1: ad offline (or stuck below the minimum order) and owned below the trigger
  // → edit it and make sure it is online
  if (needsPost) {
    const buyQty = desiredQty;
    const minFillUsdc = Number(info.minAmount || config.autoBuy.minAmountNgn) / decision.targetPrice;

    if (buyQty <= 0 || buyQty < minFillUsdc) {
      console.log(`${P} not posting: quantity ${fmt(buyQty)} is below the minimum order (${fmt(minFillUsdc)})`);
      return { ok: true, action: 'skipped', reason: 'qty_below_min_limit' };
    }

    console.log(`${P} posting: ${why} = ${fmt(buyQty)} ${config.market.coin} @ ₦${decision.targetPrice}`);

    // Online but stuck below the minimum order → edit quantity/price (MODIFY).
    // Offline → relist (ACTIVE). If the first one fails, try the other.
    const firstAction = online ? 'MODIFY' : 'ACTIVE';
    const otherAction = online ? 'ACTIVE' : 'MODIFY';
    let lastAction = firstAction;
    console.log(`${P} sending ${firstAction} (${online ? 'ad is online but below the minimum order' : 'ad is offline'})`);

    let res;
    try {
      res = await updateBuyAd(adId, info, decision.targetPrice, buyQty, paymentIds, firstAction);
    } catch (err) {
      if (String(err.message).includes('90043')) throw err;
      console.log(`${P} ${firstAction} failed (${err.message}) — trying ${otherAction}`);
      lastAction = otherAction;
      res = await updateBuyAd(adId, info, decision.targetPrice, buyQty, paymentIds, otherAction);
    }

    let after = await fetchBuyAdInfo(adId);
    if (Number(after.status) !== 10 && lastAction === 'MODIFY') {
      console.log(`${P} ad is still not online after the edit — relisting with ACTIVE`);
      await updateBuyAd(adId, info, decision.targetPrice, buyQty, paymentIds, 'ACTIVE');
      after = await fetchBuyAdInfo(adId);
    }
    const afterStatus = Number(after.status);
    console.log(
      `${P} after posting: ${STATUS_LABEL[afterStatus] || `status ${afterStatus}`} | ` +
        `price ${fmt(after.price)} | left ${fmt(after.lastQuantity ?? after.quantity)} (ad total ${fmt(after.quantity)})` +
        (afterStatus === 10
          ? ' — LIVE'
          : afterStatus === 5
            ? ' — Bybit is still starting it (status 5), it should be online on the next check'
            : ' — NOT LIVE, check the ad on Bybit')
    );
    return res;
  }

  // Case 2: ad online → keep BOTH price and quantity in sync every cycle
  const currentPrice = Number(info.price) || 0;
  const total = Number(info.quantity);
  const hasLast = info.lastQuantity !== undefined && info.lastQuantity !== null && info.lastQuantity !== '';
  const remainingQty = hasLast ? Number(info.lastQuantity) : total;

  const minOrderNgn = Number(info.minAmount) || config.autoBuy.minAmountNgn;
  const priceSame = Math.abs(currentPrice - decision.targetPrice) <= 0.001;

  // Resize to the wanted quantity unless it would fall below the minimum order
  // (then the target is nearly reached and the ad is left to wind down).
  const canResize = desiredQty * decision.targetPrice >= minOrderNgn;
  // With the Nomba balance, never leave more listed than you can pay for
  const tooMuch = byMoney && remainingQty - desiredQty > 0.01;
  const qtySame = !ctx.qtyKnown || (!tooMuch && Math.abs(remainingQty - desiredQty) < QTY_TOLERANCE);
  const newQty = canResize && !qtySame ? desiredQty : remainingQty;
  const qtyChanged = newQty !== remainingQty;

  if (!canResize && !qtySame) {
    quiet(tag, `${P} wanted qty ${fmt(desiredQty)} is below the minimum order — target nearly reached, leaving quantity at ${fmt(remainingQty)}`);
  }

  if (priceSame && !qtyChanged) {
    quiet(tag, `${P} in sync: ₦${currentPrice}, ${fmt(remainingQty)} (wanted ${fmt(desiredQty)}) — no edit needed`);
    return { ok: true, action: 'skipped', reason: 'in_sync' };
  }
  quietByAd.delete(tag);

  // Bybit rejects any edit when the value is below the minimum order (912120023).
  // The ad is about to wind down, so leave it.
  if (newQty * decision.targetPrice < minOrderNgn) {
    console.log(
      `${P} leaving ad as is: ${fmt(newQty)} (~₦${Math.floor(newQty * decision.targetPrice)}) is below the minimum order ₦${minOrderNgn}`
    );
    return { ok: true, action: 'skipped', reason: 'below_min_order' };
  }

  const res = await updateBuyAd(adId, info, decision.targetPrice, newQty, paymentIds);
  const changes = [];
  if (!priceSame) changes.push(`price ₦${currentPrice} → ₦${decision.targetPrice}`);
  if (qtyChanged) {
    changes.push(`qty ${fmt(remainingQty)} → ${fmt(newQty)} (${why})`);
  }
  console.log(`${P} updated: ${changes.join(', ')}`);
  return res;
}

// ── Main cycle ────────────────────────────────────────────
async function runAutoBuyCycle() {
  if (running) return { ok: true, skipped: 'already_running' };
  try {
    if (require('./coinManager').isSwitching()) return { ok: true, skipped: 'coin_switch' };
  } catch (_) {}
  if (buyIsManual()) {
    logQuiet('[autoBuy] buy ads are in MANUAL mode — nothing is edited (tap "Buy" in Telegram to give them back to the bot)');
    return { ok: true, skipped: 'manual_mode' };
  }
  const plan = buyAdPlan();
  if (plan.length === 0) {
    return { ok: true, skipped: 'no_buy_ad_id_configured' };
  }
  const multi = plan.length > 1;
  const coin = config.market.coin;

  running = true;
  widenedThisCycle = false;
  let step = 'init';
  try {
    step = 'getBalances';
    const { spendable, onHold } = await getUsdcBalances();

    // Coin still coming in from pending buy orders: Bybit has already deducted it from the
    // ads' remaining quantity, so it must count as owned or the bot would add it back and
    // then remove it again when the order completes.
    let incoming = 0;
    let reserved = 0; // naira of open buy orders not paid yet
    let incomingKnown = true;
    try {
      ({ incoming, reserved } = await readOpenBuys());
    } catch (err) {
      incomingKnown = false;
      console.log(`[autoBuy] could not read pending buy orders (${err.message}) — not changing the quantity this cycle`);
    }

    // The target is the TOTAL for the coin: every buy ad shows the same wanted quantity
    const owned = spendable + onHold + incoming;
    const desiredQty = floor2(Math.max(0, config.autoBuy.targetTotalUsdc - owned));
    const trigger = config.autoBuy.triggerBelowUsdc;

    // AUTO_BUY_FROM_NOMBA=on: the quantity comes from the money in Nomba, not from a coin target.
    // available = null when it is off; qtyKnown = false when the money cannot be read.
    const byMoney = nombaBalance.enabled();
    let available = null;
    let qtyKnown = incomingKnown;
    if (byMoney) {
      step = 'nombaBalance';
      // Read the balance again when coins or orders moved
      const coinTotal = Math.round(spendable + onHold);
      const sig = [coin, coinTotal, fmt(incoming), reserved].join('|');
      if (incomingKnown && sig !== lastMoneySig) {
        if (lastMoneySig !== null) nombaBalance.markStale();
        lastMoneySig = sig;
      }
      const balance = incomingKnown ? await nombaBalance.get() : null;
      if (balance === null) qtyKnown = false;
      else available = floor2(Math.max(0, balance - reserved - reserveNgn()));
    }
    // Too little money in Nomba for even one order on this ad
    const broke = (st) => available !== null && available < st.minOrder;

    // Read every buy ad
    const states = [];
    for (const item of plan) {
      if (states.length) await sleep(300);
      step = `fetchBuyAdInfo(${item.adId})`;
      try {
        const info = await fetchBuyAdInfo(item.adId);
        const status = Number(info.status);
        const online = status === 10; // 10 = online, 20 = offline, 30 = completed
        // An "online" ad whose remaining value is below the minimum order is dead:
        // treat it like an offline ad so it gets reposted when the trigger hits.
        const remainingNow = Number(info.lastQuantity ?? info.quantity) || 0;
        const minOrderNow = Number(info.minAmount) || config.autoBuy.minAmountNgn;
        const stuck = online && remainingNow * (Number(info.price) || 0) < minOrderNow;
        states.push({ ...item, info, status, online, stuck, minOrder: minOrderNow, needsPost: !online || stuck });
      } catch (err) {
        console.log(`[autoBuy] ${item.tag}: could not read the ad (${err.message})`);
        states.push({ ...item, error: err.message });
      }
    }

    const statusSig = [coin, fmt(spendable), fmt(onHold), fmt(incoming), fmt(available)]
      .concat(states.map((st) => (st.error ? 'err' : [st.status, st.stuck, fmt(st.info.price), fmt(st.info.lastQuantity ?? st.info.quantity)].join(':'))))
      .join('|');
    if (sigByAd.get('all') !== statusSig) {
      sigByAd.set('all', statusSig);
      console.log(
        `[autoBuy] ${coin}: spendable ${fmt(spendable)} + sell hold ${fmt(onHold)} + buy incoming ${fmt(incoming)} = ${fmt(owned)} owned | ` +
          (!byMoney
            ? `wanted buy qty ${config.autoBuy.targetTotalUsdc} - ${fmt(owned)} = ${fmt(desiredQty)} | trigger < ${trigger}`
            : available === null
              ? 'Nomba balance unknown'
              : `₦${fmt(available)} free in Nomba (₦${fmt(reserved)} held for unpaid orders)`)
      );
      for (const st of states) {
        if (st.error) continue;
        console.log(
          `[autoBuy] ${st.tag} is ${STATUS_LABEL[st.status] || `status ${st.status}`}${st.stuck ? ' [below minimum order]' : ''} ` +
            `at ₦${fmt(st.info.price)}, ${fmt(st.info.lastQuantity ?? st.info.quantity)} left`
        );
      }
    }

    // Not enough money for one order: an online ad comes down, so nobody can order what you cannot pay
    if (byMoney) {
      for (const st of states) {
        if (st.error || !st.online || !broke(st)) continue;
        step = `pause ${st.tag}`;
        st.paused = true;
        if (config.dryRun) {
          console.log(`[autoBuy] DRY_RUN — would take ${st.tag} offline`);
          continue;
        }
        try {
          if (await require('./coinManager').pauseAd(st.adId, st.tag)) {
            console.log(`[autoBuy] ${st.tag} taken offline: ₦${fmt(available)} free in Nomba is below the minimum order ₦${st.minOrder}`);
          }
        } catch (err) {
          console.log(`[autoBuy] ${st.tag}: could not take it offline (${err.message}) — trying again next cycle`);
        }
      }
    }

    // Skip an ad that cannot be posted: not enough money, or (coin target) you own enough
    const idle = (st) =>
      st.paused || (byMoney ? broke(st) || (st.needsPost && !qtyKnown) : st.needsPost && owned >= trigger);
    const work = states.filter((st) => !st.error && !idle(st));
    if (work.length === 0) {
      logQuiet(
        byMoney
          ? `[autoBuy] idle: ${available === null ? 'the Nomba balance is unknown' : 'not enough money in Nomba for a minimum order'}`
          : `[autoBuy] idle: owned ${fmt(owned)} is not below ${trigger} and the buy ad${multi ? 's are' : ' is'} offline or below the minimum order`
      );
      return { ok: true, action: 'idle', spendable };
    }
    lastQuietMsg = null;

    // One market read serves every ad
    step = 'fetchLiveBuyAds';
    const marketBuyAds = await fetchLiveBuyAds(100);
    const others = excludeOwnAds(marketBuyAds);
    const reliable = others.filter(isGenuineBuyer);
    const narrow = reliable.filter((ad) => !spreadOk(ad));
    const genuine = reliable.filter(spreadOk);
    const matched = genuine.filter((ad) => matchesBuyMarketFilters(ad));

    // Say WHO was ignored and WHY, but only when that list changes
    const ignored = narrow.map(
      (ad) => `  ignored: ${describeNarrow(ad)} — spread under ₦${spreadNeed().toLocaleString('en-US')}, not real competition`
    );
    const ignoredSig = ignored.join('|');
    if (ignoredSig !== lastIgnoredSig) {
      lastIgnoredSig = ignoredSig;
      ignored.forEach((l) => console.log(`[autoBuy]${l}`));
    }

    // The top of the market as the bot sees it, printed when it changes
    const top = others
      .filter((ad) => !(Number(ad.minAmount) > config.autoBuy.filterFiatNgn))
      .sort((a, b) => Number(b.price) - Number(a.price))
      .slice(0, 6)
      .map((ad) => {
        const out = !isGenuineBuyer(ad)
          ? `unreliable ${Math.round((ad.completionRate || 0) * 100)}%/${ad.recentOrders} orders`
          : !spreadOk(ad) ? 'narrow limits'
          : (Number(ad.lastQuantity ?? ad.quantity) || 0) < config.autoBuy.minCompetitorQtyUsdc ? 'little coin' : 'counts';
        return `${ad.nickName || 'unknown'} ₦${Number(ad.price)} [₦${Number(ad.minAmount)}–${Number(ad.maxAmount)}, ${out}]`;
      })
      .join(' · ');
    if (top !== sigByAd.get('top')) {
      sigByAd.set('top', top);
      console.log(`[autoBuy] top of market: ${top}`);
    }

    // ── Targets ───────────────────────────────────────────
    step = 'computeBuyTarget';
    const byKey = Object.fromEntries(states.map((st) => [st.key, st]));
    const decisions = {};

    decisions.main = computeBuyTarget(matched);
    const mainNow = byKey.main && byKey.main.info && byKey.main.online ? Number(byKey.main.info.price) : null;
    decisions.main = checkThinMarket(decisions.main, matched.length, genuine, mainNow);
    if (!decisions.main.targetPrice) {
      console.log(
        `[autoBuy] market: ${marketBuyAds.length} ads, ${genuine.length} count as competition, 0 usable (need ≥ ${config.autoBuy.minCompetitorQtyUsdc} and range covering ₦${config.autoBuy.filterFiatNgn})${multi ? ' — buy ad 2 skipped' : ' — skipping'}`
      );
      if (!multi) return { ok: true, action: 'skipped', reason: decisions.main.reason };
    }

    const lowQty = genuine.filter(
      (ad) => (Number(ad.lastQuantity ?? ad.quantity) || 0) < config.autoBuy.minCompetitorQtyUsdc
    ).length;
    const rangeOut = genuine.length - matched.length - lowQty;
    const marketSig = decisions.main.targetPrice
      ? [decisions.main.targetPrice, decisions.main.topPrices.join(','), narrow.length, matched.length].join('|')
      : 'none';
    if (marketSig !== lastMarketSig) {
      lastMarketSig = marketSig;
      console.log(
        `[autoBuy] market: ${marketBuyAds.length} ads → ${reliable.length} reliable → ${genuine.length} after limits check ` +
          `(${narrow.length} narrow limits) → ${matched.length} usable ` +
          `(${lowQty} under ${config.autoBuy.minCompetitorQtyUsdc}, ${rangeOut} range excludes ₦${config.autoBuy.filterFiatNgn})`
      );
      if (decisions.main.targetPrice) {
        console.log(`[autoBuy] top usable bids: ${decisions.main.topPrices.join(', ')} | top-10 average ${decisions.main.avgTop10}`);
        console.log(`[autoBuy] ${multi ? 'buy ad 2' : 'my'} bid ₦${decisions.main.targetPrice}: ${decisions.main.reason} (+₦${config.autoBuy.outbidStepNgn})`);
      }
    }

    if (multi) {
      const sep = buySep();
      const mainSt = byKey.main;
      const mainPrice = decisions.main.targetPrice ||
        (mainSt && mainSt.info && mainSt.online ? Number(mainSt.info.price) : null);

      // Buy ad 3: competitors with the same payment methods as buy ad 3 itself
      if (byKey.payments && !byKey.payments.error) {
        const mine = new Set(ownPaymentTypes(byKey.payments.info));
        const sameMethod = matched.filter((ad) => Array.isArray(ad.payments) && ad.payments.some((p) => mine.has(String(p))));
        let d3 = mine.size === 0
          ? { targetPrice: null, reason: 'buy ad 3 has no payment method type IDs' }
          : computeBuyTarget(sameMethod);
        let usedFallback = false;
        // Nobody shares its payment methods: price it from the general market (same rules as
        // buy ad 2), then it steps back from ad 2 below, so it still gets posted
        if (!d3.targetPrice && matched.length > 0) {
          d3 = computeBuyTarget(matched);
          usedFallback = true;
        }
        if (d3.targetPrice && Number.isFinite(mainPrice)) {
          const moved = stepBack(d3.targetPrice, [mainPrice], sep);
          if (moved !== d3.targetPrice) {
            d3.reason += ` | ₦${d3.targetPrice} is within ₦${sep} of buy ad 2 (₦${mainPrice.toFixed(2)}) → stepping back to ₦${moved}`;
            d3.targetPrice = moved;
          }
        }
        decisions.payments = d3;
        const sig3 = `${d3.targetPrice}|${sameMethod.length}|${[...mine].join(',')}|${usedFallback}`;
        if (sigByAd.get('p3') !== sig3) {
          sigByAd.set('p3', sig3);
          console.log(
            `[autoBuy] buy ad 3: ${sameMethod.length} usable bids share my payment types (${[...mine].join(', ') || 'none'}) → ` +
              (usedFallback ? '(none → using the general market instead) ' : '') +
              (d3.targetPrice ? `bid ₦${d3.targetPrice}: ${d3.reason}` : `nothing to follow (${d3.reason})`)
          );
        }
      }

      // Buy ad 1: low, inside the top 5 of the competitors whose limits include ₦10,000
      if (byKey.low && !byKey.low.error) {
        const lowFiat = envNumber('BUY_AD1_FILTER_FIAT_NGN', 10000);
        let lowMatched = genuine.filter((ad) => matchesBuyMarketFilters(ad, lowFiat));
        let d1 = computeLowTarget(lowMatched, mainPrice);
        let low1Fallback = false;
        // No bid covers ₦10,000: use the bids buy ad 2 sees (still held ₦3 under ad 2 below)
        if (!d1.targetPrice && matched.length > 0) {
          lowMatched = matched;
          d1 = computeLowTarget(matched, mainPrice);
          low1Fallback = true;
        }
        if (d1.targetPrice) {
          const anchors = [mainPrice, decisions.payments && decisions.payments.targetPrice].filter((v) => Number.isFinite(v));
          const moved = stepBack(d1.targetPrice, anchors, sep);
          if (moved !== d1.targetPrice) {
            d1.reason += ` | too close to another of my buy ads → ₦${moved}`;
            d1.targetPrice = moved;
          }
        }
        decisions.low = d1;
        const sig1 = `${d1.targetPrice}|${lowMatched.length}|${low1Fallback}`;
        if (sigByAd.get('low') !== sig1) {
          sigByAd.set('low', sig1);
          console.log(
            `[autoBuy] buy ad 1: ${lowMatched.length} usable bids${low1Fallback ? ` (none covers ₦${lowFiat}, so the general market is used)` : ` with limits covering ₦${lowFiat}`} → ` +
              (d1.targetPrice ? `bid ₦${d1.targetPrice}: ${d1.reason}` : `nothing to follow (${d1.reason})`)
          );
        }
      }
    }

    // ── Apply, one ad at a time (a problem on one ad never stops the others) ──
    const ctx = { owned, desiredQty, incomingKnown, qtyKnown, available, multi };
    const results = [];
    for (const st of states) {
      if (st.error) { results.push({ ok: false, step: 'read', error: st.error }); continue; }
      if (idle(st)) continue;
      const dec = decisions[st.key];
      if (!dec || !dec.targetPrice) {
        results.push({ ok: true, action: 'skipped', reason: (dec && dec.reason) || 'no_target' });
        continue;
      }
      step = `apply ${st.tag}`;
      try {
        results.push(await applyBuyAd(st, dec, ctx));
      } catch (err) {
        if (String(err.message).includes('90043')) {
          widenBuySep(st.tag, dec.targetPrice, err.message);
          results.push({ ok: true, action: 'skipped', reason: 'collision' });
        } else {
          console.error(`[autoBuy] ${st.tag} error at step=${step}:`, err.message);
          results.push({ ok: false, step, error: err.message });
        }
      }
    }

    const bad = results.find((r) => r && r.ok === false);
    return bad ? { ok: false, step: bad.step, error: bad.error } : results[0] || { ok: true };
  } catch (err) {
    console.error(`[autoBuy] cycle error at step=${step}:`, err.message);
    return { ok: false, step, error: err.message };
  } finally {
    running = false;
  }
}

function startAutoBuyScheduler() {
  if (timer) return;
  const intervalMs = config.autoBuy.pollSeconds * 1000;
  console.log(
    `[autoBuy] scheduler started (every ${config.autoBuy.pollSeconds}s, ` +
      (nombaBalance.enabled()
        ? 'quantity from the Nomba balance)'
        : `trigger < ${config.autoBuy.triggerBelowUsdc} USDC, target ${config.autoBuy.targetTotalUsdc} USDC)`)
  );

  setTimeout(() => {
    runAutoBuyCycle().catch(() => {});
  }, 4000);

  timer = setInterval(() => {
    runAutoBuyCycle().catch(() => {});
  }, intervalMs);
}

function stopAutoBuyScheduler() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

const isRunning = () => running;

module.exports = {
  isRunning,
  isGenuineBuyer,
  excludeOwnAds,
  matchesBuyMarketFilters,
  computeBuyTarget,
  runAutoBuyCycle,
  startAutoBuyScheduler,
  stopAutoBuyScheduler,
};