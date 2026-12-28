// src/managers/sellManager.js
// The sell-side decision maker.
// Fetches live market ads, filters genuine competitors, and returns
// ranked targets for Ad 1 (general market) and Ad 2 (bulk market).
// Safety-floor selection is handled by decision.js.

const { fetchLiveSellAds } = require('../bybit/market');
const { client } = require('../bybit/client');
const { scheduleP2P } = require('../bybit/p2pRaw');
const { spreadNeed, spreadOk, describeNarrow } = require('./limitFilter');
const db = require('../db');
const config = require('../config');
const coins = require('../coins');

// Sell-price Manual mode (Telegram button). No argument = every sell ad is manual
// (then the market is not even fetched); a number = that one ad.
function sellPriceManual(n) {
  try {
    return require('../telegram/bot').isSellPriceManual(n);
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

// Ad 3 is optional: set SELL_AD_3_ID in the env to switch it on.
function ad3Id() {
  return String(config.ads.sellAd3Id || '').trim();
}

// ── Exclude your own ads from the competitor list ─────────
function excludeOwnAds(ads) {
  const myIds = [config.ads.sellAd1Id, config.ads.sellAd2Id, ad3Id()]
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

// ── Ad 3: only compete with sellers who share ad 3's payment methods ──
// 1. Read ad 3's own payment method type IDs from the ad itself (cached 10 min).
//    AD3_PAYMENT_TYPE_IDS="14,377" overrides this if you ever need to.
// 2. Fetch AD3_FETCH_COUNT (default 100) sell ads - the normal list is too short once
//    ads without your banks are thrown away.
// 3. Keep ads that are reliable, have wide enough limits, and accept at least one of
//    ad 3's payment method type IDs.
const AD3_PAY_CACHE_MS = 10 * 60 * 1000;
let ad3Pay = { coin: null, ids: null, at: 0 };
let lastAd3Sig = null;

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (fn) => (typeof scheduleP2P === 'function' ? scheduleP2P(fn) : fn());

async function callWithRetry(label, fn, attempts = 4) {
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await run(fn);
      const code = res && (res.ret_code ?? res.retCode);
      if (code === 10006 && i < attempts) {
        const d = 3000 * i + Math.floor(Math.random() * 700);
        console.log(`[ad3] ${label} rate limited, retry ${i}/${attempts - 1} in ${(d / 1000).toFixed(1)}s`);
        await sleepMs(d);
        continue;
      }
      if (code !== undefined && code !== 0) {
        throw new Error(`${res.ret_msg ?? res.retMsg ?? 'error'} (ErrCode: ${code})`);
      }
      return res;
    } catch (err) {
      const limited = err.code === 10006 || String(err.message || '').includes('10006');
      if (!limited || i === attempts) throw err;
      const d = 3000 * i + Math.floor(Math.random() * 700);
      console.log(`[ad3] ${label} rate limited (thrown), retry ${i}/${attempts - 1} in ${(d / 1000).toFixed(1)}s`);
      await sleepMs(d);
    }
  }
}

// One wide read of the sell market (up to 300 ads), shared by ad 3 and the ad 2
// follow mode so they do not each cost an API call. Cached for 20 seconds.
let wideCache = { coin: null, at: 0, ads: null };

async function readWideMarket() {
  if (wideCache.ads && wideCache.coin === config.market.coin && Date.now() - wideCache.at < 20 * 1000) return wideCache.ads;

  const size = Math.min(300, Math.max(20, Number(process.env.AD3_FETCH_COUNT) || 100));
  const res = await callWithRetry('market list', () =>
    client.getOnlineAds({
      tokenId: config.market.coin,
      currencyId: config.market.fiat,
      side: '1',
      size: String(size),
    })
  );
  const items = (res.result || res).items || [];
  const ads = items.map((ad) => {
    const raw = Number(ad.recentExecuteRate);
    const rate = Number.isNaN(raw) ? 0 : raw;
    return {
      ...ad,
      completionRate: rate > 1 ? rate / 100 : rate,
      recentOrders: Number(ad.recentOrderNum) || 0,
      quantity: Number(ad.lastQuantity ?? ad.quantity) || 0,
    };
  });
  wideCache = { coin: config.market.coin, at: Date.now(), ads };
  return ads;
}

// ── Ad 2 follow mode ──────────────────────────────────────
// The Telegram "Follow" button turns this on and stores one username in SQLite.
// While it is ON, ad 2 ignores the normal competitor rules and prices itself just
// under that one seller's ad (while their ad is online).
// The seller is looked up by nickname (not case sensitive) in the wide market read.
async function findFollowTarget() {
  const f = db.getFollow(config.market.coin);
  if (!f.enabled) return null;

  const name = String(f.username || '').trim();
  if (!name) {
    return { enabled: true, username: '', found: false, reason: 'Follow is ON but no username is saved' };
  }

  let ads;
  try {
    ads = await readWideMarket();
  } catch (err) {
    return { enabled: true, username: name, found: false, reason: `the market could not be read (${err.message})` };
  }

  const matches = excludeOwnAds(ads)
    .filter((a) => String(a.nickName || '').trim().toLowerCase() === name.toLowerCase())
    .filter((a) => Number(a.price) > 0)
    .sort((a, b) => Number(a.price) - Number(b.price));

  if (matches.length === 0) {
    return {
      enabled: true,
      username: name,
      found: false,
      adsRead: ads.length,
      reason: `"${name}" has no online ad among the ${ads.length} ads read`,
    };
  }

  const ad = matches[0];
  return {
    enabled: true,
    username: name,
    found: true,
    adsRead: ads.length,
    adCount: matches.length,
    price: Number(ad.price),
    quantity: Number(ad.quantity) || 0,
    rate: Number(ad.completionRate) || 0,
  };
}

async function getAd3PaymentTypes() {
  const override = String(coins.env('AD3_PAYMENT_TYPE_IDS') || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (override.length) return override;

  if (ad3Pay.ids && ad3Pay.coin === config.market.coin && Date.now() - ad3Pay.at < AD3_PAY_CACHE_MS) return ad3Pay.ids;

  const res = await callWithRetry('read ad 3', () => client.getAdInfo(ad3Id()));
  const info = res.result || res;

  let ids = Array.isArray(info.payments) ? info.payments.map(String).filter(Boolean) : [];
  if (ids.length === 0 && Array.isArray(info.paymentTerms)) {
    ids = info.paymentTerms
      .map((t) => (t && t.paymentType !== undefined && t.paymentType !== null ? String(t.paymentType) : ''))
      .filter(Boolean);
  }
  ids = [...new Set(ids)];
  if (ids.length === 0) {
    const brief = (v) => { try { return JSON.stringify(v).slice(0, 300); } catch (_) { return String(v); } };
    console.log(
      `[ad3] ${config.market.coin} ad 3 (${ad3Id()}) shows no payment method type IDs | status ${info.status} | ` +
        `payments=${brief(info.payments)} | paymentTerms=${brief(info.paymentTerms)} | keys: ${Object.keys(info).join(',')}`
    );
    throw new Error('ad 3 has no payment method type IDs');
  }

  ad3Ids_log(ids, info);
  ad3Pay = { coin: config.market.coin, ids, at: Date.now() };
  return ids;
}

let lastPayLog = null;
function ad3Ids_log(ids, info) {
  const sig = ids.join(',');
  if (sig === lastPayLog) return;
  lastPayLog = sig;
  const terms = Array.isArray(info.paymentTerms)
    ? info.paymentTerms.map((t) => `${t.id}(type ${t.paymentType}${t.bankName ? `, ${t.bankName}` : ''})`).join(', ')
    : 'n/a';
  console.log(`[ad3] my payment method type IDs (from the ad itself): ${ids.join(', ')} | payment accounts on the ad: ${terms}`);
}

async function buildAd3Target() {
  const empty = (reason) => ({ adId: ad3Id(), targetPrice: null, candidates: [], reason });
  try {
    const myTypes = await getAd3PaymentTypes();

    const ads = await readWideMarket();

    const competitors = excludeOwnAds(ads);
    const reliable = competitors.filter(isGenuine);
    const wide = reliable.filter(spreadOk);
    const mine = new Set(myTypes);
    const sameMethod = wide.filter(
      (ad) => Array.isArray(ad.payments) && ad.payments.some((p) => mine.has(String(p)))
    );

    const target = computeTarget(sameMethod);

    const cheapest = sameMethod.length
      ? sameMethod.reduce((m, a) => (Number(a.price) < Number(m.price) ? a : m))
      : null;
    const sig = [ads.length, sameMethod.length, cheapest ? cheapest.price : '-', myTypes.join(',')].join('|');
    if (sig !== lastAd3Sig) {
      lastAd3Sig = sig;
      console.log(
        `[ad3] market: ${ads.length} ads read → ${competitors.length} competitors → ${reliable.length} reliable → ` +
          `${wide.length} wide limits → ${sameMethod.length} accept my payment methods (type IDs ${myTypes.join(', ')})` +
          (cheapest ? ` | cheapest of them ₦${Number(cheapest.price)} (${cheapest.nickName || 'unknown'})` : '')
      );
      if (sameMethod.length === 0) {
        console.log('[ad3] no seller shares my payment methods in the ads read — price left alone (raise AD3_FETCH_COUNT if this looks wrong)');
      }
      // Safety check: if nearly every ad matches, the IDs are probably too generic to tell banks apart
      if (wide.length >= 10 && sameMethod.length / wide.length > 0.9) {
        console.log(
          `[ad3] WARNING: ${sameMethod.length} of ${wide.length} ads match — my payment type ID(s) may be a generic one (like "Bank Transfer") ` +
            'that cannot separate your banks from others. Check this before trusting the price.'
        );
      }
    }

    return { adId: ad3Id(), ...target };
  } catch (err) {
    console.log(`[ad3] could not build the ad 3 market this cycle: ${err.message}`);
    return empty('ad3_market_unavailable');
  }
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
// With some ads manual, a market with nobody to follow must not stop the manual
// ads from getting their quantity updated.
async function runSellCycle() {
  const res = await runMarketCycle();
  const nobody = ['no_genuine_competitor', 'no_ads_returned'].includes(res.reason);
  if (!nobody || ![1, 2, 3].some((n) => sellPriceManual(n))) return res;
  const none = (adId) => ({ adId, targetPrice: null, candidates: [], reason: res.reason });
  return {
    ok: true,
    ad1: none(config.ads.sellAd1Id),
    ad2: none(config.ads.sellAd2Id),
    ad3: ad3Id() ? none(ad3Id()) : null,
  };
}

async function runMarketCycle() {
  // Manual sell price: the bot does not look at the market or change prices.
  if (sellPriceManual()) {
    logOnChange('[market] sell price is in MANUAL mode — market not checked, prices left to you');
    return {
      ok: true,
      manual: true,
      ad1: { adId: config.ads.sellAd1Id, targetPrice: null, candidates: [], reason: 'manual_price' },
      ad2: { adId: config.ads.sellAd2Id, targetPrice: null, candidates: [], reason: 'manual_price' },
      ad3: ad3Id() ? { adId: ad3Id(), targetPrice: null, candidates: [], reason: 'manual_price' } : null,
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
      follow: await findFollowTarget(),
    },

    ad3: ad3Id() ? await buildAd3Target() : null,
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
