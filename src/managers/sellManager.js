// src/managers/sellManager.js
// The sell-side decision maker.
// Fetches live market ads, filters genuine competitors, and returns
// ranked targets for Ad 1 (general market) and Ad 2 (bulk market).
// Safety-floor selection is handled by decision.js.

const { fetchLiveSellAds } = require('../bybit/market');
const { spreadNeed, spreadOk, describeNarrow } = require('./limitFilter');
const config = require('../config');

// Sell-price Manual mode (Telegram button): the market is not even fetched.
function sellPriceManual() {
  try {
    return require('../telegram/bot').isSellPriceManual();
  } catch (_) {
    return false;
  }
}

// ── Filter: is this ad from a genuine competitor? ─────────
function isGenuine(ad) {
  const price = Number(ad.price);
  const rate = Number(ad.completionRate) || 0;
  const orders = Number(ad.recentOrders) || 0;

  return Number.isFinite(price) &&
    price > 0 &&
    rate >= config.competitor.minCompletionRate &&
    orders >= config.competitor.minOrders30d;
}

// ── Bulk competitor: enough USDC AND a big enough max order limit ──
// An ad with 150+ USDC but a tiny max order is not a real bulk seller.
// BULK_MIN_MAX_ORDER_NGN (env, default 100000) is the smallest max order limit
// (in naira) an ad must allow to count as a bulk competitor. Set 0 to turn it off.
// If Bybit does not report a max limit for an ad, the ad is kept.
function bulkMinMaxOrder() {
  const raw = process.env.BULK_MIN_MAX_ORDER_NGN;
  if (raw === undefined || raw === '') return 100000;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : 100000;
}

function maxOrderOk(ad) {
  const need = bulkMinMaxOrder();
  if (!need) return true;
  const max = Number(ad.maxAmount);
  if (!Number.isFinite(max) || max <= 0) return true;
  return max >= need;
}

// ── Exclude your own ads from the competitor list ─────────
function excludeOwnAds(ads) {
  const myIds = [config.ads.sellAd1Id, config.ads.sellAd2Id]
    .filter(Boolean)
    .map(String);

  return ads.filter((ad) => !myIds.includes(String(ad.id)));
}

// ── Sort competitors from cheapest to most expensive ──────
function sortByPrice(ads) {
  return ads
    .filter((ad) => Number.isFinite(Number(ad.price)) && Number(ad.price) > 0)
    .sort((a, b) => Number(a.price) - Number(b.price));
}

// ── Build ranked undercut targets ─────────────────────────
function buildCandidates(competitorPool) {
  return sortByPrice(competitorPool).map((ad) => {
    const targetPrice = Number(
      (Number(ad.price) - config.pricing.undercutNgn).toFixed(2)
    );

    return {
      targetPrice,
      competitor: {
        price: Number(ad.price),
        nickName: ad.nickName || 'unknown',
        quantity: Number(ad.quantity) || 0,
        rate: Number(ad.completionRate) || 0,
      },
    };
  });
}

// ── Legacy-style initial target (lowest competitor) ──────
function computeTarget(competitorPool) {
  const candidates = buildCandidates(competitorPool);
  if (candidates.length === 0) {
    return {
      targetPrice: null,
      candidates: [],
      reason: 'no_genuine_competitor',
    };
  }

  const first = candidates[0];

  return {
    targetPrice: first.targetPrice,
    cheapest: first.competitor,
    candidates,
    reason: 'ok',
  };
}

// ── Logging: print only when something changed ───────────
let lastCountsLine = null;
let lastIgnoredSig = null;

function logOnChange(line) {
  if (line !== lastCountsLine) {
    console.log(line);
    lastCountsLine = line;
  }
}

// ── Main cycle: fetch, filter, prepare candidates ────────
async function runSellCycle() {
  // Manual sell price: the bot does not look at the market or change prices.
  if (sellPriceManual()) {
    logOnChange('[market] sell price is in MANUAL mode — market not checked, prices left to you');
    return {
      ok: true,
      manual: true,
      ad1: { adId: config.ads.sellAd1Id, targetPrice: null, candidates: [], reason: 'manual_price' },
      ad2: { adId: config.ads.sellAd2Id, targetPrice: null, candidates: [], reason: 'manual_price' },
    };
  }

  let marketAds;
  try {
    marketAds = await fetchLiveSellAds();
  } catch (err) {
    return {
      ok: false,
      reason: 'market_fetch_failed',
      error: err.message,
    };
  }

  if (!marketAds || marketAds.length === 0) {
    return { ok: false, reason: 'no_ads_returned' };
  }

  // Exclude own ads
  const competitors = excludeOwnAds(marketAds);

  // 1) reliable trader (completion rate + recent orders)
  const reliable = competitors.filter(isGenuine);
  const unreliable = competitors.length - reliable.length;

  // 2) real order range (max limit - min limit wide enough)
  const narrow = reliable.filter((ad) => !spreadOk(ad));
  const genuine = reliable.filter(spreadOk);

  if (genuine.length === 0) {
    return { ok: false, reason: 'no_genuine_competitor' };
  }

  // ── Ad 1: general market ──────────────────────────────
  const ad1Target = computeTarget(genuine);

  // ── Ad 2: bulk market (enough USDC and a big enough max order limit) ──
  const bulkByQty = genuine.filter(
    (ad) => Number(ad.quantity) >= config.pricing.bulkMinQuantity
  );
  const bulkPool = bulkByQty.filter(maxOrderOk);
  const droppedByLimit = bulkByQty.filter((ad) => !maxOrderOk(ad));
  const needMax = bulkMinMaxOrder();

  logOnChange(
    `[market] ${marketAds.length} ads → ${competitors.length} competitors → ${genuine.length} count as competition ` +
      `(${unreliable} unreliable, ${narrow.length} narrow limits) → ${bulkPool.length} bulk for ad 2 ` +
      `(≥ ${config.pricing.bulkMinQuantity} USDC${needMax ? ` and max limit ≥ ₦${needMax.toLocaleString('en-US')}` : ''})`
  );

  // Say WHO was ignored and WHY, but only when that list changes
  const ignored = [];
  for (const ad of narrow) {
    ignored.push(`  ignored for both ads: ${describeNarrow(ad)} — spread under ₦${spreadNeed().toLocaleString('en-US')}`);
  }
  for (const ad of droppedByLimit) {
    ignored.push(
      `  ignored for ad 2: ${ad.nickName || 'unknown'} ₦${Number(ad.price)} ` +
        `(${Math.round(Number(ad.quantity))} USDC, max limit ₦${Number(ad.maxAmount).toLocaleString('en-US')} is under ₦${needMax.toLocaleString('en-US')})`
    );
  }
  const ignoredSig = ignored.join('|');
  if (ignoredSig !== lastIgnoredSig) {
    lastIgnoredSig = ignoredSig;
    ignored.forEach((l) => console.log(l));
  }

  const ad2Target = computeTarget(bulkPool);

  return {
    ok: true,

    ad1: {
      adId: config.ads.sellAd1Id,
      ...ad1Target,
    },

    ad2: {
      adId: config.ads.sellAd2Id,
      ...ad2Target,
    },
  };
}

module.exports = {
  isGenuine,
  maxOrderOk,
  excludeOwnAds,
  sortByPrice,
  buildCandidates,
  computeTarget,
  runSellCycle,
};