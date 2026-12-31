// src/managers/decision.js
// Combines ranked competitor targets with separate safety floors and ad state.
// Ad 2 safety: weighted average buy + MIN_PROFIT_PER_USDC (env)
// Ad 1 safety: ad 2's margin reduced by AD1_MARGIN_DISCOUNT_PCT (env, default 10%)
// If a competitor's undercut target is below safety, that competitor is skipped
// and the next one is used. Ad 2 also stays above ad 1 by a gap.
// Ad 1 forfeits tiny, far-cheaper competitors (likely hidden by Bybit).
// Sell-price MANUAL mode (Telegram): price is never touched, only the quantity.

const { client } = require('../bybit/client');
const { scheduleP2P } = require('../bybit/p2pRaw');
const { fetchCompletedBuys, weightedAvgBuyPrice, fetchBuysCovering, costBasis } = require('../bybit/orders');
const config = require('../config');
const coins = require('../coins');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Log helpers (compact: full reasoning only when it changed) ──
const fmt = (n) =>
  n === null || n === undefined || !Number.isFinite(Number(n)) ? 'n/a' : Number(n).toFixed(2);
const signed = (n) => (Number(n) >= 0 ? '+' : '') + fmt(n);

const lastAdSig = { ad1: null, ad2: null };
let lastFloorSig = null;

function runP2P(fn) {
  return typeof scheduleP2P === 'function' ? scheduleP2P(fn) : fn();
}

// Retry when Bybit answers "too many visits" (ErrCode 10006)
async function withRetry(label, fn, attempts = 4) {
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await runP2P(fn);
      const code = res && (res.ret_code ?? res.retCode);

      if (code === 10006 && i < attempts) {
        const delayMs = 3000 * i + Math.floor(Math.random() * 700);
        console.log(
          `[decision] ${label} rate limited, retry ${i}/${attempts - 1} in ${(delayMs / 1000).toFixed(1)}s`
        );
        await sleep(delayMs);
        continue;
      }

      return res;
    } catch (err) {
      const limited = err.code === 10006 || String(err.message || '').includes('10006');
      if (!limited || i === attempts) throw err;

      const delayMs = 3000 * i + Math.floor(Math.random() * 700);
      console.log(
        `[decision] ${label} rate limited (thrown), retry ${i}/${attempts - 1} in ${(delayMs / 1000).toFixed(1)}s`
      );
      await sleep(delayMs);
    }
  }
}

// ── Read current ad state ─────────────────────────────────
async function getAdState(adId) {
  const response = await withRetry(`getAdInfo ${adId}`, () => client.getAdInfo(adId));
  const data = response.result || response;

  const total = Number(data.quantity);
  const hasLast =
    data.lastQuantity !== undefined &&
    data.lastQuantity !== null &&
    data.lastQuantity !== '';
  const remaining = hasLast ? Number(data.lastQuantity) : total;

  return {
    id: adId,
    status: Number(data.status),
    price: Number(data.price) || 0,
    quantity: Number.isFinite(total) ? total : 0,
    lastQuantity: Number.isFinite(remaining) ? remaining : 0,
    minAmount: data.minAmount,
    maxAmount: data.maxAmount,
    priceType: data.priceType,
    premium: data.premium,
    remark: data.remark,
    tradingPreferenceSet: data.tradingPreferenceSet,
    payments: data.payments,
    paymentPeriod: data.paymentPeriod,
  };
}

// ── Safety margins (from .env) ─────────────────────────────
// Ad 2 margin = AD2_MARGIN_NGN if set, otherwise MIN_PROFIT_PER_USDC (default 10).
// Ad 1 margin = ad 2 margin reduced by AD1_MARGIN_DISCOUNT_PCT (default 10,
// so 10 -> 9). Set the discount to 0 to give both ads the same margin.
function getMargins() {
  const ad2 = Number(coins.env('AD2_MARGIN_NGN')); // USDT: USDT_AD2_MARGIN_NGN
  const disc = Number(process.env.AD1_MARGIN_DISCOUNT_PCT);
  const base = Number(config.profit.minProfitPerUsdc);
  const fallback = Number.isFinite(base) && base > 0 ? base : 10;
  const ad2Margin = Number.isFinite(ad2) && ad2 > 0 ? ad2 : fallback;
  const discPct = Number.isFinite(disc) && disc >= 0 && disc < 100 ? disc : 10;
  const ad1Margin = Number((ad2Margin * (1 - discPct / 100)).toFixed(2));
  return { ad1Margin, ad2Margin };
}

// ── Weighted-average buy-price cache ───────────────────────
const FLOOR_TTL_MS = 5 * 60 * 1000;
const FLOOR_STALE_MAX_MS = 30 * 60 * 1000;

// One cache per coin, so USDC buys never set the USDT floor (and the other way round)
const floorCaches = {};
const emptyFloor = () => ({ at: 0, weightedAvg: null, ad1Floor: null, ad2Floor: null });

// What the coins you hold cost: newest buys covering the USDC/USDT target, weighted by
// quantity. When buy ads are sized from Nomba, the target is what you actually hold.
async function averageBuyPrice() {
  let target = config.autoBuy.targetTotalUsdc;
  if (require('../nomba/balance').enabled()) {
    const { total } = await require('./inventory').getUsdcBalances();
    target = Math.max(total, 1);
  }
  if (!(target > 0)) return weightedAvgBuyPrice(await fetchCompletedBuys());
  const { avg, qty, count } = costBasis(await fetchBuysCovering(target), target);
  const sig = `${config.market.coin}|${count}|${qty.toFixed(2)}|${avg}`;
  if (avg !== null && sig !== lastBasisSig) {
    lastBasisSig = sig;
    console.log(
      `[floor] ${config.market.coin} average ₦${avg.toFixed(2)} from your newest ${count} buys = ${qty.toFixed(2)} of ${target.toFixed(2)} ${config.market.coin}`
    );
  }
  return avg;
}
let lastBasisSig = '';

async function getProfitFloor() {
  const coin = config.market.coin;
  let floorCache = floorCaches[coin] || (floorCaches[coin] = emptyFloor());
  const age = Date.now() - floorCache.at;

  if (floorCache.at && age < FLOOR_TTL_MS) {
    return floorCache;
  }

  try {
    const weightedAvg = await withRetry('completed buys', () => averageBuyPrice());

    const { ad1Margin, ad2Margin } = getMargins();
    const ad1Floor = weightedAvg === null ? null : Number((weightedAvg + ad1Margin).toFixed(2));
    const ad2Floor = weightedAvg === null ? null : Number((weightedAvg + ad2Margin).toFixed(2));

    floorCache = floorCaches[coin] = {
      at: Date.now(),
      weightedAvg,
      ad1Floor,
      ad2Floor,
    };

    return floorCache;
  } catch (err) {
    if (floorCache.at && age < FLOOR_STALE_MAX_MS) {
      console.log(
        `[floor] buys fetch failed (${err.message}) — reusing weighted average from ${Math.round(age / 1000)}s ago`
      );
      return floorCache;
    }

    throw err;
  }
}

// ── Keep the two ads' prices apart (Ad 2 always >= Ad 1) ──
const SEPARATION_STEPS = [0.25, 0.5, 1, 1.5, 2, 3];

function initialStep() {
  const env = Number(process.env.AD_PRICE_SEPARATION_NGN);
  if (!Number.isFinite(env) || env <= 0) return 0;

  const i = SEPARATION_STEPS.findIndex((s) => s >= env);
  return i === -1 ? SEPARATION_STEPS.length - 1 : i;
}

let separationStep = initialStep();

function separationNgn() {
  return SEPARATION_STEPS[separationStep];
}

function noteCollision() {
  if (separationStep < SEPARATION_STEPS.length - 1) {
    separationStep += 1;
    console.log(
      `[ad2] Bybit rejected the price gap — ad 2 will now sit ₦${separationNgn()} above ad 1`
    );
  } else {
    console.log(
      '[ad2] Bybit rejected the price gap again at the widest setting — check the ads manually'
    );
  }
}

// Safety net: ad 2 must never be cheaper than ad 1 or too close to it.
function separateTargets(t1, t2, lines = []) {
  if (!t1 || !t2) return t2;
  if (t1.targetPrice === null || t1.targetPrice === undefined) return t2;
  if (t2.targetPrice === null || t2.targetPrice === undefined) return t2;

  const sep = separationNgn();
  const minAd2Price = Number((t1.targetPrice + sep).toFixed(2));

  if (t2.targetPrice < minAd2Price - 1e-9) {
    lines.push(
      `target ${fmt(t2.targetPrice)} is too close to ad 1 (${fmt(t1.targetPrice)}) → raised to ${fmt(minAd2Price)}`
    );

    return {
      ...t2,
      targetPrice: minAd2Price,
      reason: 'ad_separation',
    };
  }

  return t2;
}

// ── Forfeit tiny, far-cheaper competitors (Ad 1 only) ─────
// Bybit hides/ignores ads that sit far below the rest of the market. If the
// cheapest competitor is more than OUTLIER_GAP_NGN below the next one AND has
// OUTLIER_MAX_QTY_USDC or less available, we forfeit it and compete with the
// next ad instead. Only the cheapest OUTLIER_WINDOW ads are looked at.
function envNum(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

function dropOutliers(candidates, lines) {
  const maxGap = envNum('OUTLIER_GAP_NGN', 2);
  const maxQty = envNum('OUTLIER_MAX_QTY_USDC', 10);
  const windowSize = Math.max(2, envNum('OUTLIER_WINDOW', 7));
  if (!maxGap) return candidates;

  const list = [...candidates];
  let checked = 0;

  while (list.length > 1 && checked < windowSize - 1) {
    const first = list[0].competitor;
    const next = list[1].competitor;
    const gap = Number(next.price) - Number(first.price);
    const qty = Number(first.quantity) || 0;

    if (gap > maxGap && qty <= maxQty) {
      lines.push(
        `forfeit ${first.price}: only ${Math.round(qty)} USDC left and ₦${fmt(gap)} below next (${next.price})`
      );
      list.shift();
      checked += 1;
    } else {
      if (gap > maxGap) {
        lines.push(
          `keeping ${first.price}: ₦${fmt(gap)} below next but has ${Math.round(qty)} USDC (> ${maxQty})`
        );
      }
      break;
    }
  }
  return list;
}

// ── Tie check: same price as a better-rated ad ────────────
// At the same price Bybit ranks the advertiser with the higher completion rate first.
// If the price we calculated equals the price of a competitor rated above
// TIE_MIN_RATE_PCT (default 99, strictly above), we undercut that price by
// TIE_UNDERCUT_NGN (default 0.01) and check again. The lowest allowed price is never
// broken. TIE_UNDERCUT_NGN=0 turns this off.
// opts.minRatePct / opts.inclusive: ad 3 uses "99% or more" instead of "above 99%".
function avoidTie(price, candidates, lowerBound, lines, opts = {}) {
  const step = envNum('TIE_UNDERCUT_NGN', 0.01);
  const minRate = (opts.minRatePct !== undefined ? opts.minRatePct : envNum('TIE_MIN_RATE_PCT', 99)) / 100;
  const inclusive = Boolean(opts.inclusive);
  const rateOk = (r) => (inclusive ? Number(r) >= minRate - 1e-9 : Number(r) > minRate + 1e-9);
  if (!step || !Array.isArray(candidates)) return price;

  let p = Number(price);
  for (let i = 0; i < 5; i++) {
    const tied = candidates.find(
      (c) =>
        Math.abs(Number(c.competitor.price) - p) < 0.005 &&
        rateOk(c.competitor.rate)
    );
    if (!tied) break;

    const next = Number((p - step).toFixed(2));
    const rate = (Number(tied.competitor.rate) * 100).toFixed(1);
    if (next < lowerBound - 1e-9) {
      lines.push(
        `same price as ${tied.competitor.price} (rated ${rate}%, ${inclusive ? 'at least' : 'above'} ${(minRate * 100).toFixed(0)}%) but ${fmt(next)} would break the lowest allowed ${fmt(lowerBound)} → staying at ${fmt(p)}`
      );
      break;
    }
    lines.push(
      `${fmt(p)} equals ${tied.competitor.price} (rated ${rate}%, ${inclusive ? 'at least' : 'above'} ${(minRate * 100).toFixed(0)}%) → undercutting ₦${step} more → ${fmt(next)}`
    );
    p = next;
  }
  return p;
}

// ── Select the first competitor whose undercut is safe ────
// Candidates arrive sorted cheapest-to-most-expensive.
// Safety floor is a restriction, not a price target.
// minPrice (ad 2 only) is ad 1's price plus the gap.
// ctx = { floorNote, minNote }: plain-words explanations used in the log.
// Every skipped competitor and the final choice are written to `lines`.
function selectSafeTarget(
  originalTarget,
  floor,
  adLabel,
  minPrice = null,
  forfeitTinyOutliers = false,
  lines = [],
  ctx = {}
) {
  const floorVal = Number(floor) || 0;
  const minVal = Number(minPrice) || 0;
  const lowerBound = Math.max(floorVal, minVal);
  const floorNote = ctx.floorNote || `your profit floor ₦${fmt(floorVal)}`;
  const minNote = ctx.minNote || `the minimum ₦${fmt(minVal)}`;
  const boundNote = minVal > floorVal ? minNote : floorNote;

  if (!originalTarget || originalTarget.targetPrice === null) {
    lines.push('no competitor to follow (none passed the reliability / limits filters)');
    return originalTarget || { targetPrice: null, reason: 'no_genuine_competitor' };
  }

  const candidates = Array.isArray(originalTarget.candidates)
    ? originalTarget.candidates
    : null;

  // Compatibility with a target that doesn't contain candidate lists.
  if (!candidates) {
    if (originalTarget.targetPrice >= lowerBound) return originalTarget;

    lines.push(
      `target ₦${fmt(originalTarget.targetPrice)} is below ₦${fmt(lowerBound)} (${boundNote}) → using ₦${fmt(lowerBound)}`
    );

    return {
      ...originalTarget,
      targetPrice: lowerBound,
      reason: 'safety_floor_fallback',
    };
  }

  lines.push(
    'market (price, USDC left): ' +
      candidates
        .slice(0, 6)
        .map((c) => `${c.competitor.price}(${Math.round(c.competitor.quantity)})`)
        .join('  ') +
      ` | lowest I may go: ₦${fmt(lowerBound)} (${boundNote})`
  );

  const usable = forfeitTinyOutliers ? dropOutliers(candidates, lines) : candidates;

  let chosen = null;
  for (const c of usable) {
    if (Number(c.targetPrice) >= lowerBound) {
      chosen = c;
      break;
    }
    const why =
      Number(c.targetPrice) < floorVal
        ? `below ${floorNote}`
        : `below ${minNote}`;
    lines.push(
      `skipped ₦${c.competitor.price} (${c.competitor.nickName}, ${Math.round(c.competitor.quantity)} USDC): undercut ₦${fmt(c.targetPrice)} is ${why}`
    );
  }

  if (chosen) {
    lines.push(
      `following ₦${chosen.competitor.price} (${chosen.competitor.nickName}, ${Math.round(chosen.competitor.quantity)} USDC) → undercut ₦${fmt(config.pricing.undercutNgn)} → ₦${fmt(chosen.targetPrice)}`
    );
    // Ad 3 rule: when the competitor I follow sits at exactly MY current price, only
    // undercut if one of them is rated at least AD3_TIE_MIN_RATE_PCT (default 99).
    // If every one of them is rated lower, I rank above them at the same price,
    // so my price stays where it is.
    const ad3 = ctx.ad3 || null;
    const tieOpts = ad3 ? { minRatePct: ad3.minRatePct, inclusive: true } : {};
    if (ad3 && Math.abs(Number(chosen.competitor.price) - Number(ad3.currentPrice)) < 0.005) {
      const sameSpot = candidates.filter(
        (c) => Math.abs(Number(c.competitor.price) - Number(ad3.currentPrice)) < 0.005
      );
      const strong = sameSpot.filter((c) => Number(c.competitor.rate) >= ad3.minRatePct / 100 - 1e-9);
      const rates = sameSpot.map((c) => `${c.competitor.nickName} ${(Number(c.competitor.rate) * 100).toFixed(1)}%`).join(', ');
      if (strong.length === 0 && Number(ad3.currentPrice) >= lowerBound - 1e-9) {
        lines.push(
          `₦${fmt(ad3.currentPrice)} equals my price and every seller there is rated under ${ad3.minRatePct}% (${rates}) ` +
            `→ I rank above them at the same price → keeping ₦${fmt(ad3.currentPrice)}, no undercut`
        );
        return {
          targetPrice: Number(ad3.currentPrice),
          cheapest: chosen.competitor,
          candidates,
          reason: 'ad3_hold_equal_price',
        };
      }
      lines.push(
        `₦${fmt(ad3.currentPrice)} equals my price and a seller there is rated ${ad3.minRatePct}% or more (${rates}) → undercutting`
      );
    }
    const finalPrice = avoidTie(chosen.targetPrice, candidates, lowerBound, lines, tieOpts);

    return {
      targetPrice: finalPrice,
      cheapest: chosen.competitor,
      candidates,
      reason: 'safe_competitor_target',
    };
  }

  // No competitor can be safely undercut; stay at the lower bound.
  lines.push(
    `every competitor is below what I may charge → holding at ₦${fmt(lowerBound)} (${boundNote})`
  );

  return {
    targetPrice: avoidTie(lowerBound, candidates, lowerBound, lines, ctx.ad3 ? { minRatePct: ctx.ad3.minRatePct, inclusive: true } : {}),
    cheapest: null,
    candidates,
    reason: 'safety_floor_fallback',
  };
}

// ── Decide for one ad ─────────────────────────────────────
// Output: { action: 'EDIT'|'SKIP'|'BLOCK', ... }
// priceManual = true (Telegram "Sell price: Manual"): the price is never changed,
// only the quantity (and a relist at the current price if the ad went offline).
function decideForAd(adState, target, spendable, floor, priceManual = false) {
  const currentQty = adState.lastQuantity;

  const result = {
    adId: adState.id,
    currentPrice: adState.price,
    currentQuantity: currentQty,
    manual: priceManual,
  };

  if (priceManual) {
    target = { targetPrice: adState.price, cheapest: null, reason: 'manual_price' };
  } else {
    // No genuine competitor → skip price edit
    if (!target || target.targetPrice === null || target.targetPrice === undefined) {
      return { ...result, action: 'SKIP', reason: target?.reason || 'no_genuine_competitor' };
    }

    // No safety floor available → never edit (fail closed)
    if (floor === null || floor === undefined) {
      return {
        ...result,
        action: 'BLOCK',
        reason: 'no_profit_floor',
        targetPrice: target.targetPrice,
        floor: null,
        shortfall: null,
      };
    }

    // Final safety check
    if (target.targetPrice < floor) {
      return {
        ...result,
        action: 'BLOCK',
        reason: 'below_profit_floor',
        targetPrice: target.targetPrice,
        floor,
        shortfall: Number((floor - target.targetPrice).toFixed(2)),
      };
    }
  }

  // Balance too small for the ad's minimum order: Bybit rejects every edit
  // (912120023), so don't try. Wait until there is enough USDC again.
  const minNgn = Number(adState.minAmount);
  if (Number.isFinite(minNgn) && minNgn > 0 && spendable * target.targetPrice < minNgn) {
    return {
      ...result,
      action: 'SKIP',
      reason: 'balance_below_min_order',
      spendable,
      minNgn,
      minOrderUsdc: minNgn / target.targetPrice,
    };
  }

  // Ad is not online (Bybit took it down or it sold out): edits are rejected,
  // it has to be relisted (ACTIVE).
  const relistOn = String(process.env.AUTO_RELIST_SELL_ADS || 'true').toLowerCase() !== 'false';
  const offline = Number.isFinite(adState.status) && adState.status !== 10;
  // Sell price Manual: offline ads are NOT relisted and NOT repriced (you decide when they go back up)
  if (offline && priceManual) {
    return { ...result, action: 'SKIP', reason: 'offline_manual', offlineStatus: adState.status };
  }
  if (offline && relistOn && spendable > 0) {
    return {
      ...result,
      action: 'EDIT',
      relist: true,
      offlineStatus: adState.status,
      newPrice: target.targetPrice,
      newQuantity: spendable,
      priceChanged: Math.abs(adState.price - target.targetPrice) > 0.001,
      quantityChanged: true,
      targetPrice: target.targetPrice,
      cheapest: target.cheapest,
      targetReason: target.reason,
    };
  }
  if (offline && !relistOn) {
    return { ...result, action: 'SKIP', reason: 'offline_relist_off', offlineStatus: adState.status };
  }

  const priceChanged = !priceManual && Math.abs(adState.price - target.targetPrice) > 0.001;
  const quantityChanged = Math.abs(currentQty - spendable) > 0.01;

  // Nothing to change
  if (!priceChanged && !quantityChanged) {
    return { ...result, action: 'SKIP', reason: 'no_change_needed' };
  }

  // Zero balance safety: never zero the ad
  if (spendable === 0 && currentQty > 0) {
    return { ...result, action: 'SKIP', reason: 'zero_balance_safety' };
  }

  return {
    ...result,
    action: 'EDIT',
    newPrice: priceChanged ? target.targetPrice : adState.price,
    newQuantity: quantityChanged ? spendable : currentQty,
    priceChanged,
    quantityChanged,
    targetPrice: target.targetPrice,
    cheapest: target.cheapest,
    targetReason: target.reason,
  };
}

// ── One-line description of what we decided ───────────────
// ctx = { weightedAvg, margin } (used to explain the profit floor)
function describeDecision(d, ctx = {}) {
  const { weightedAvg, margin } = ctx;
  const profitText = (price) =>
    d.manual || weightedAvg === null || weightedAvg === undefined
      ? ''
      : ` | profit ${signed(Number(price) - Number(weightedAvg))}/USDC`;
  const manual = d.manual ? ' [price MANUAL]' : '';

  if (d.action === 'EDIT') {
    const parts = [];
    if (d.priceChanged) parts.push(`price ₦${fmt(d.currentPrice)} → ₦${fmt(d.newPrice)}`);
    if (d.quantityChanged) parts.push(`qty ${fmt(d.currentQuantity)} → ${fmt(d.newQuantity)} USDC`);
    if (d.relist) {
      return (
        `RELIST: ad was offline (status ${d.offlineStatus}) → will send ACTIVE | ` +
        `${parts.join(' | ')}${d.priceChanged ? '' : ` | price stays ₦${fmt(d.newPrice)}`}${profitText(d.newPrice)}${manual}`
      );
    }
    return `EDIT ${parts.join(' | ')}${profitText(d.newPrice)}${manual}`;
  }

  if (d.action === 'BLOCK') {
    if (d.reason === 'below_profit_floor') {
      return (
        `BLOCKED: wanted ₦${fmt(d.targetPrice)} but that is ₦${fmt(d.shortfall)} under the profit floor ₦${fmt(d.floor)} ` +
        `(recent buys avg ₦${fmt(weightedAvg)} + margin ₦${fmt(margin)}) — ad left alone`
      );
    }
    return `BLOCKED (${d.reason}): target ₦${fmt(d.targetPrice)}, no profit floor available — ad left alone`;
  }

  if (d.reason === 'balance_below_min_order') {
    return (
      `WAITING: only ${fmt(d.spendable)} USDC spendable, below the ad's minimum order ` +
      `(₦${Number(d.minNgn).toLocaleString('en-US')} ≈ ${fmt(d.minOrderUsdc)} USDC) — not editing`
    );
  }

  if (d.reason === 'no_change_needed') {
    return d.manual
      ? `HOLD ₦${fmt(d.currentPrice)} (price is yours) | qty ${fmt(d.currentQuantity)} USDC${manual}`
      : `HOLD ₦${fmt(d.currentPrice)}${profitText(d.currentPrice)} | qty ${fmt(d.currentQuantity)} USDC`;
  }

  if (d.reason === 'offline_manual') {
    return `OFFLINE (status ${d.offlineStatus}): sell price is MANUAL, so the bot does not relist or reprice it — relist it yourself`;
  }
  if (d.reason === 'offline_relist_off') {
    return `OFFLINE (status ${d.offlineStatus}): auto relist is off (AUTO_RELIST_SELL_ADS=false) — relist it yourself`;
  }
  if (d.reason === 'zero_balance_safety') {
    return `HOLD ₦${fmt(d.currentPrice)}: spendable balance is 0, ad quantity left as it is`;
  }
  if (d.reason === 'no_genuine_competitor') {
    return `HOLD ₦${fmt(d.currentPrice)}: no competitor to follow right now`;
  }

  return `SKIP (${d.reason}) at ₦${fmt(d.currentPrice)}`;
}

// Print the full reasoning when it changed, otherwise one short line.
function emitAdLog(tag, lines, decision, ctx) {
  const sig = lines.join('|') + '|' + decision.action + ':' + decision.reason + ':' + (decision.relist ? 'r' : '');
  const changed = lastAdSig[tag] !== sig;
  lastAdSig[tag] = sig;

  const what = describeDecision(decision, ctx);

  // An edit always gets the full explanation; anything else only when it changed.
  if (changed || decision.action === 'EDIT') {
    console.log(`[${tag}] ${what}`);
    for (const line of lines) console.log(`       ${line}`);
  } else {
    console.log(`[${tag}] ${what} (nothing new)`);
  }
}

// ── Main: evaluate both ads ──────────────────────────────
function priceIsManual(n) {
  try {
    return require('../telegram/bot').isSellPriceManual(n);
  } catch (_) {
    return false;
  }
}

async function evaluateBothAds(sellCycleResult, spendable) {
  // Each ad has its own switch. sellCycleResult.manual = the market was not read.
  const manual = [1, 2, 3].map((n) => Boolean(sellCycleResult.manual) || priceIsManual(n));
  const [manual1, manual2, manual3] = manual;
  const hasAd3 = Boolean(String(config.ads.sellAd3Id || '').trim());
  const allManual = manual1 && manual2 && (manual3 || !hasAd3);

  // The floor (needed only to set prices) is skipped when every ad is manual.
  let weightedAvg = null;
  let ad1Floor = null;
  let ad2Floor = null;
  const margins = getMargins();

  if (!allManual) {
    const cached = await getProfitFloor();
    weightedAvg = cached.weightedAvg;
    ad1Floor = cached.ad1Floor;
    ad2Floor = cached.ad2Floor;

    // Optional manual floor when no buy history exists.
    if (weightedAvg === null && config.profit.manualFloor > 0) {
      ad1Floor = config.profit.manualFloor;
      ad2Floor = config.profit.manualFloor;
      console.log(`[floor] no buy history — using MANUAL_PROFIT_FLOOR ${config.profit.manualFloor}`);
    }

    const floorSig = [weightedAvg, ad1Floor, ad2Floor, margins.ad1Margin, margins.ad2Margin].join('|');
    if (floorSig !== lastFloorSig) {
      lastFloorSig = floorSig;
      console.log(
        `[floor] your recent buys averaged ₦${fmt(weightedAvg)} → ` +
          `ad 1 may not sell below ₦${fmt(ad1Floor)} (avg + ₦${margins.ad1Margin}), ` +
          `ad 2 may not sell below ₦${fmt(ad2Floor)} (avg + ₦${margins.ad2Margin})`
      );
    }

    if (ad1Floor === null || ad2Floor === null) {
      console.log('[floor] WARNING: no safety floor available (no recent buys) — price edits are blocked');
    }
  }

  // Read both ads once per cycle (small gap between calls)
  const ad1State = await getAdState(config.ads.sellAd1Id);
  await sleep(400);
  const ad2State = await getAdState(config.ads.sellAd2Id);

  // Ad 3 (optional): bank-transfer ad that competes only with sellers sharing its payment methods
  const ad3Id = String(config.ads.sellAd3Id || '').trim();
  let ad3State = null;
  if (ad3Id) {
    await sleep(400);
    ad3State = await getAdState(ad3Id);
  }
  const ad3ExtraFloor = coins.ad3Extra(); // USDC: AD3_EXTRA_FLOOR_NGN, USDT: USDT_AD3_EXTRA_FLOOR_NGN
  const ad3Margin = Number((margins.ad2Margin + ad3ExtraFloor).toFixed(2));
  const ad3Floor = ad2Floor === null ? null : Number((ad2Floor + ad3ExtraFloor).toFixed(2));

  const ad1Lines = [];
  const ad2Lines = [];
  const ad3Lines = [];
  let ad1Target = null;
  let separatedAd2Target = null;
  let ad3Target = null;

  // A manual ad that is online keeps its price: the automatic ads work around it
  const livePrice = (st) =>
    st && (!Number.isFinite(st.status) || st.status === 10) && Number(st.price) > 0 ? Number(st.price) : null;
  const fixed1 = manual1 ? livePrice(ad1State) : null;
  const fixed2 = manual2 ? livePrice(ad2State) : null;

  if (!allManual) {
    // Ad 1: first safely undercuttable competitor (tiny far-cheaper ads forfeited).
    if (manual1) {
      ad1Target = fixed1 === null ? null : { targetPrice: fixed1, reason: 'manual_price' };
    } else {
      ad1Target = selectSafeTarget(
        sellCycleResult.ad1,
        ad1Floor,
        'Ad 1',
        null,
        true,
        ad1Lines,
        { floorNote: `your profit floor ₦${fmt(ad1Floor)} = recent buys avg ₦${fmt(weightedAvg)} + margin ₦${margins.ad1Margin}` }
      );
    }

    // Ad 2 must stay above ad 1 by the required gap, so it picks the next
    // competitor it can undercut above that level instead of being pushed up.
    const ad2GapMin =
      ad1Target && ad1Target.targetPrice !== null && ad1Target.targetPrice !== undefined
        ? Number((ad1Target.targetPrice + separationNgn()).toFixed(2))
        : null;
    const ad2Target = manual2 ? null : selectSafeTarget(
      sellCycleResult.ad2,
      ad2Floor,
      'Ad 2',
      ad2GapMin,
      false,
      ad2Lines,
      {
        floorNote: `your profit floor ₦${fmt(ad2Floor)} = recent buys avg ₦${fmt(weightedAvg)} + margin ₦${margins.ad2Margin}`,
        minNote: `ad 1's price ₦${fmt(ad1Target && ad1Target.targetPrice)} + gap ₦${separationNgn()} = ₦${fmt(ad2GapMin)}`,
      }
    );

    // Safety net: keep Ad 2 separated from Ad 1.
    separatedAd2Target = manual2 ? null : separateTargets(ad1Target, ad2Target, ad2Lines);

    // Follow mode (AD2_FOLLOW=true): ad 2 chases one named seller and ignores the
    // normal competitor rules and the ad 1 gap. The profit floor still applies.
    const follow = sellCycleResult.ad2 && sellCycleResult.ad2.follow;
    if (!manual2 && follow && follow.enabled) {
      if (follow.found) {
        const step = envNum('AD2_FOLLOW_UNDERCUT_NGN', 0.01);
        const wanted = Number((follow.price - step).toFixed(2));
        const atFloor = ad2Floor !== null && ad2Floor !== undefined && wanted < ad2Floor;
        const price = atFloor ? Number(Number(ad2Floor).toFixed(2)) : wanted;

        ad2Lines.length = 0;
        ad2Lines.push(
          `FOLLOW MODE ON: chasing "${follow.username}" at ₦${fmt(follow.price)} ` +
            `(${Math.round(follow.quantity)} USDC, rated ${(follow.rate * 100).toFixed(1)}%${follow.adCount > 1 ? `, cheapest of ${follow.adCount} ads` : ''}) ` +
            '— normal competitor rules and the ad 1 gap are ignored'
        );
        ad2Lines.push(`target = ₦${fmt(follow.price)} − ₦${fmt(step)} = ₦${fmt(wanted)}`);
        if (atFloor) {
          ad2Lines.push(
            `₦${fmt(wanted)} is below your ad 2 floor ₦${fmt(ad2Floor)} (recent buys avg ₦${fmt(weightedAvg)} + margin ₦${margins.ad2Margin}) → holding at the floor, still above them`
          );
        }
        separatedAd2Target = {
          targetPrice: price,
          cheapest: { price: follow.price, nickName: follow.username, quantity: follow.quantity, rate: follow.rate },
          candidates: [],
          reason: 'follow_target',
        };
      } else {
        ad2Lines.unshift(`FOLLOW MODE ON but ${follow.reason} → normal rules used this cycle`);
      }
    }

    // Ad 2 is following a seller right where your manual ad 1 sits: ad 2 moves up instead
    if (
      fixed1 !== null && separatedAd2Target && separatedAd2Target.reason === 'follow_target' &&
      Math.abs(separatedAd2Target.targetPrice - fixed1) < separationNgn() - 1e-9
    ) {
      const moved = Number((fixed1 + separationNgn()).toFixed(2));
      ad2Lines.push(`too close to your manual ad 1 (₦${fmt(fixed1)}) → ₦${fmt(moved)}`);
      separatedAd2Target = { ...separatedAd2Target, targetPrice: moved, reason: 'ad_separation' };
    }

    // Ad 1 on auto must not land on (or above) your manual ad 2
    if (
      !manual1 && fixed2 !== null && ad1Target &&
      ad1Target.targetPrice !== null && ad1Target.targetPrice !== undefined &&
      ad1Target.targetPrice > fixed2 - separationNgn() + 1e-9
    ) {
      const sep = separationNgn();
      const below = Number((fixed2 - sep).toFixed(2));
      // Under ad 2 if the profit floor allows it; otherwise it has to sit above
      const moved = ad1Floor !== null && below >= ad1Floor
        ? below
        : Math.abs(ad1Target.targetPrice - fixed2) < sep - 1e-9 ? Number((fixed2 + sep).toFixed(2)) : ad1Target.targetPrice;
      if (moved !== ad1Target.targetPrice) {
        ad1Lines.push(`your manual ad 2 is at ₦${fmt(fixed2)} → ad 1 moves from ₦${fmt(ad1Target.targetPrice)} to ₦${fmt(moved)}`);
        ad1Target = { ...ad1Target, targetPrice: moved, reason: 'ad1_around_manual_ad2' };
      }
    }

    // Bybit refuses two of your ads at (nearly) the same price. In follow mode ad 2 keeps
    // the exact follow price, so ad 1 steps aside: it moves up to ad 2's price + the gap.
    if (
      separatedAd2Target && separatedAd2Target.reason === 'follow_target' &&
      ad1Target && ad1Target.targetPrice !== null && ad1Target.targetPrice !== undefined
    ) {
      const sep = separationNgn();
      const ad2P = separatedAd2Target.targetPrice;
      if (Math.abs(ad1Target.targetPrice - ad2P) < sep - 1e-9) {
        const moved = Number((ad2P + sep).toFixed(2));
        ad1Lines.push(
          `ad 2 is following a seller at ₦${fmt(ad2P)}, and Bybit needs ₦${fmt(sep)} between your ads → ` +
            `ad 1 moves from ₦${fmt(ad1Target.targetPrice)} to ₦${fmt(moved)}`
        );
        ad1Target = { ...ad1Target, targetPrice: moved, reason: 'ad1_yields_to_follow' };
      }
    }

    // Ad 3: follow the cheapest seller who shares ad 3's payment methods
    if (ad3State && !manual3) {
      ad3Target = selectSafeTarget(
        sellCycleResult.ad3,
        ad3Floor,
        'Ad 3',
        null,
        true,
        ad3Lines,
        {
          floorNote: `ad 3 floor ₦${fmt(ad3Floor)} = recent buys avg ₦${fmt(weightedAvg)} + ad 2 margin ₦${margins.ad2Margin} + extra ₦${ad3ExtraFloor}`,
          ad3: { currentPrice: ad3State.price, minRatePct: envNum('AD3_TIE_MIN_RATE_PCT', 99) },
        }
      );
    }
  }

  [ad1Lines, ad2Lines, ad3Lines].forEach((lines, i) => {
    if (!manual[i]) return;
    lines.length = 0;
    lines.push('sell price is MANUAL: price untouched, only quantity is kept in step with your balance');
  });

  const ad1Decision = decideForAd(ad1State, ad1Target, spendable, ad1Floor, manual1);
  const ad2Decision = decideForAd(ad2State, separatedAd2Target, spendable, ad2Floor, manual2);

  emitAdLog('ad1', ad1Lines, ad1Decision, { weightedAvg, margin: margins.ad1Margin });
  emitAdLog('ad2', ad2Lines, ad2Decision, { weightedAvg, margin: margins.ad2Margin });

  let ad3Decision = null;
  if (ad3State) {
    ad3Decision = decideForAd(ad3State, ad3Target, spendable, ad3Floor, manual3);
    emitAdLog('ad3', ad3Lines, ad3Decision, { weightedAvg, margin: ad3Margin });
  }

  return {
    ad1: ad1Decision,
    ad2: ad2Decision,
    ad3: ad3Decision,
    ad1State,
    ad2State,
    ad3State,
    floor: ad2Floor,
    ad1Floor,
    ad2Floor,
    weightedAvg,
  };
}

module.exports = {
  getAdState,
  decideForAd,
  evaluateBothAds,
  noteCollision,
};