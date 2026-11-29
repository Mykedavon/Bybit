// src/managers/decision.js
// Combines ranked competitor targets with separate safety floors and ad state.
// Ad 2 safety: weighted average buy + MIN_PROFIT_PER_USDC (env)
// Ad 1 safety: ad 2's margin reduced by AD1_MARGIN_DISCOUNT_PCT (env, default 10%)
// If a competitor's undercut target is below safety, that competitor is skipped
// and the next one is used. Ad 2 also stays above ad 1 by a gap.
// Ad 1 forfeits tiny, far-cheaper competitors (likely hidden by Bybit).

const { client } = require('../bybit/client');
const { scheduleP2P } = require('../bybit/p2pRaw');
const { fetchCompletedBuys, weightedAvgBuyPrice } = require('../bybit/orders');
const config = require('../config');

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
  const ad2 = Number(process.env.AD2_MARGIN_NGN);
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

let floorCache = {
  at: 0,
  weightedAvg: null,
  ad1Floor: null,
  ad2Floor: null,
};

async function getProfitFloor() {
  const age = Date.now() - floorCache.at;

  if (floorCache.at && age < FLOOR_TTL_MS) {
    return floorCache;
  }

  try {
    const buys = await withRetry('completed buys', () => fetchCompletedBuys());
    const weightedAvg = weightedAvgBuyPrice(buys);

    const { ad1Margin, ad2Margin } = getMargins();
    const ad1Floor = weightedAvg === null ? null : Number((weightedAvg + ad1Margin).toFixed(2));
    const ad2Floor = weightedAvg === null ? null : Number((weightedAvg + ad2Margin).toFixed(2));

    floorCache = {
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

// ── Hidden-ad guard ───────────────────────────────────────
// Bybit hides ads that are priced too far below the rest of the market. A hidden ad
// is missing from the market list even though it is online and has stock. When that
// happens we remember a minimum price (the hidden price + HIDDEN_STEP_NGN) and never
// price below it again until the ad has been visible for HIDDEN_HOLD_MINUTES. If it
// is still hidden at the new price, the minimum climbs again by the same step.
// This works whatever Bybit's exact rule is, because it reacts to what Bybit does.
const hiddenState = { ad1: null, ad2: null }; // { minPrice, visibleSince }

function updateHiddenGuard(tag, adState, visibility, lines, spendable = null) {
  const guard = hiddenState[tag];
  if (!visibility) return guard ? guard.minPrice : null;

  const now = Date.now();
  const holdMs = envNum('HIDDEN_HOLD_MINUTES', 120) * 60 * 1000;
  const step = envNum('HIDDEN_STEP_NGN', 1);
  const listed = visibility[tag];

  // Should this ad be in the list? Online, has stock, and priced inside the range
  // the list covers (an ad above the 10th cheapest is simply not shown).
  const shouldBeListed =
    adState.status === 10 &&
    adState.lastQuantity > 0 &&
    adState.price > 0 &&
    adState.price <= visibility.listedMax;

  // Only raise the minimum again when the ad was actually sitting at/above the
  // current minimum (otherwise our last edit simply has not happened yet).
  const canEscalate = !guard || adState.price >= guard.minPrice - 1e-9;

  // Offline with stock: Bybit takes ads down when they are priced too low.
  // Only when the ad could have been live: with too little USDC for its minimum order
  // Bybit takes it offline for that reason, which says nothing about the price.
  const minNgn = Number(adState.minAmount);
  const hadEnoughUsdc =
    spendable === null ||
    !(Number.isFinite(minNgn) && minNgn > 0) ||
    Number(spendable) * adState.price >= minNgn;
  const offlineWithStock =
    Number.isFinite(adState.status) &&
    adState.status !== 10 &&
    adState.status !== 30 &&
    adState.lastQuantity > 0 &&
    adState.price > 0 &&
    hadEnoughUsdc;

  if (offlineWithStock && canEscalate) {
    const base = Math.max(guard ? guard.minPrice : 0, adState.price);
    const minPrice = Number((base + step).toFixed(2));
    hiddenState[tag] = { minPrice, visibleSince: null };
    lines.push(
      `OFFLINE: ad is not online (status ${adState.status}) at ₦${fmt(adState.price)} → will not price below ₦${fmt(minPrice)}`
    );
    return minPrice;
  }

  if (shouldBeListed && !listed && canEscalate) {
    const base = Math.max(guard ? guard.minPrice : 0, adState.price);
    const minPrice = Number((base + step).toFixed(2));
    hiddenState[tag] = { minPrice, visibleSince: null };
    lines.push(
      `HIDDEN: not in Bybit's market list at ₦${fmt(adState.price)} (list goes up to ₦${fmt(visibility.listedMax)}) → will not price below ₦${fmt(minPrice)}`
    );
    return minPrice;
  }

  if (guard) {
    // "Fine" = online and either in the market list or priced above the part of the
    // market the list covers (an ad above the 10th cheapest is simply not listed).
    const looksFine =
      adState.status === 10 && (listed || adState.price > visibility.listedMax);
    if (looksFine) {
      if (!guard.visibleSince) guard.visibleSince = now;
      if (now - guard.visibleSince >= holdMs) {
        hiddenState[tag] = null;
        console.log(`[${tag}] visible for ${envNum('HIDDEN_HOLD_MINUTES', 120)} min — hidden-ad guard cleared`);
        return null;
      }
    } else {
      guard.visibleSince = null;
    }
    lines.push(`hidden-ad guard on: not pricing below ₦${fmt(guard.minPrice)}`);
    return guard.minPrice;
  }

  return null;
}

// ── Hidden-price line (Bybit NGN weighted ranking) ────────
// Tests showed Bybit hides an ad priced about 0.5% below the recent average
// transaction price (visible 0.52% below, hidden 0.55% below). Bybit's own average
// is not public, so the average price of YOUR completed sells in the last hour is
// used as a stand-in. Both ads never go below
//   average x (1 - (HIDE_BAND_PCT - HIDE_SAFETY_PCT) / 100)
// HIDE_BAND_PCT (default 0.5) = how far below the average Bybit hides ads.
// HIDE_SAFETY_PCT (default 0.1) = extra cushion kept above that edge.
// HIDE_LINE_ON=false turns it off. With no sells in the last HIDE_REF_STALE_HOURS
// (default 6) there is no reference and the line is not applied.
const hiddenLineCache = { at: 0, avg: null, n: 0, goodAt: 0 };
let lastHiddenLineSig = null;

async function getHiddenLine() {
  if (String(process.env.HIDE_LINE_ON || 'true').toLowerCase() === 'false') return null;
  const band = envNum('HIDE_BAND_PCT', 0.5);
  const safety = envNum('HIDE_SAFETY_PCT', 0.1);
  if (!band) return null;

  const TTL = 3 * 60 * 1000;
  if (!hiddenLineCache.at || Date.now() - hiddenLineCache.at >= TTL) {
    try {
      const res = await withRetry('own sells', () =>
        client.getMyOrders({ side: '1', status: '50', page: '1', size: '30' })
      );
      const code = res && (res.ret_code ?? res.retCode);
      if (code !== undefined && code !== 0) {
        throw new Error(`${res.ret_msg ?? res.retMsg ?? 'error'} (ErrCode: ${code})`);
      }

      const items = ((res.result || res).items || []).filter(
        (o) => o.tokenId === config.market.coin
      );
      const since = Date.now() - 60 * 60 * 1000;
      let sumPQ = 0;
      let sumQ = 0;
      let n = 0;
      for (const o of items) {
        const t = Number(o.createDate);
        const when = t > 1e12 ? t : t * 1000;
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

      hiddenLineCache.at = Date.now();
      hiddenLineCache.n = n;
      if (n > 0 && sumQ > 0) {
        hiddenLineCache.avg = sumPQ / sumQ;
        hiddenLineCache.goodAt = Date.now();
      }
    } catch (err) {
      hiddenLineCache.at = Date.now() - TTL + 30000; // try again in 30s
      console.log(`[hidden-line] could not read your recent sells (${err.message})`);
    }
  }

  const staleMs = envNum('HIDE_REF_STALE_HOURS', 6) * 3600 * 1000;
  if (!hiddenLineCache.avg || Date.now() - hiddenLineCache.goodAt > staleMs) {
    if (lastHiddenLineSig !== 'none') {
      lastHiddenLineSig = 'none';
      console.log('[hidden-line] no completed sells in the reference window — hidden-price line not applied');
    }
    return null;
  }

  const pct = Math.max(0, band - safety);
  const line = Number((hiddenLineCache.avg * (1 - pct / 100)).toFixed(2));
  const ageMin = Math.round((Date.now() - hiddenLineCache.goodAt) / 60000);
  const sig = `${line}|${hiddenLineCache.n}`;
  if (sig !== lastHiddenLineSig) {
    lastHiddenLineSig = sig;
    console.log(
      `[hidden-line] avg of your sells ₦${fmt(hiddenLineCache.avg)} (${hiddenLineCache.n} order${hiddenLineCache.n === 1 ? '' : 's'} in the last hour${hiddenLineCache.n === 0 || ageMin > 60 ? `, from ${ageMin} min ago` : ''}) ` +
        `| Bybit hides ads ~${band}% below it | keeping ${pct.toFixed(2)}% below → minimum price ₦${fmt(line)}`
    );
  }
  return line;
}

// ── Tie check: same price as a better-rated ad ────────────
// At the same price Bybit ranks the advertiser with the higher completion rate first.
// If the price we calculated equals the price of a competitor rated above
// TIE_MIN_RATE_PCT (default 99, strictly above), we undercut that price by
// TIE_UNDERCUT_NGN (default 0.01) and check again. The lowest allowed price is never
// broken. TIE_UNDERCUT_NGN=0 turns this off.
function avoidTie(price, candidates, lowerBound, lines) {
  const step = envNum('TIE_UNDERCUT_NGN', 0.01);
  const minRate = envNum('TIE_MIN_RATE_PCT', 99) / 100;
  if (!step || !Array.isArray(candidates)) return price;

  let p = Number(price);
  for (let i = 0; i < 5; i++) {
    const tied = candidates.find(
      (c) =>
        Math.abs(Number(c.competitor.price) - p) < 0.005 &&
        Number(c.competitor.rate) > minRate + 1e-9
    );
    if (!tied) break;

    const next = Number((p - step).toFixed(2));
    const rate = (Number(tied.competitor.rate) * 100).toFixed(1);
    if (next < lowerBound - 1e-9) {
      lines.push(
        `same price as ${tied.competitor.price} (rated ${rate}%, above ${(minRate * 100).toFixed(0)}%) but ${fmt(next)} would break the lowest allowed ${fmt(lowerBound)} → staying at ${fmt(p)}`
      );
      break;
    }
    lines.push(
      `${fmt(p)} equals ${tied.competitor.price} (rated ${rate}%, above ${(minRate * 100).toFixed(0)}%) → undercutting ₦${step} more → ${fmt(next)}`
    );
    p = next;
  }
  return p;
}

// ── Select the first competitor whose undercut is safe ────
// Candidates arrive sorted cheapest-to-most-expensive.
// Safety floor is a restriction, not a price target.
// minPrice (ad 2 only) is ad 1's price plus the gap.
// Every skipped competitor and the final choice are written to `lines`.
function selectSafeTarget(
  originalTarget,
  floor,
  adLabel,
  minPrice = null,
  forfeitTinyOutliers = false,
  lines = []
) {
  const floorVal = Number(floor) || 0;
  const minVal = Number(minPrice) || 0;
  const lowerBound = Math.max(floorVal, minVal);

  if (!originalTarget || originalTarget.targetPrice === null) {
    lines.push('no genuine competitor to follow');
    return originalTarget || { targetPrice: null, reason: 'no_genuine_competitor' };
  }

  const candidates = Array.isArray(originalTarget.candidates)
    ? originalTarget.candidates
    : null;

  // Compatibility with a target that doesn't contain candidate lists.
  if (!candidates) {
    if (originalTarget.targetPrice >= lowerBound) return originalTarget;

    lines.push(
      `target ${fmt(originalTarget.targetPrice)} is below safety ${fmt(lowerBound)} → using ${fmt(lowerBound)}`
    );

    return {
      ...originalTarget,
      targetPrice: lowerBound,
      reason: 'safety_floor_fallback',
    };
  }

  lines.push(
    'market: ' +
      candidates
        .slice(0, 6)
        .map((c) => `${c.competitor.price}(${Math.round(c.competitor.quantity)})`)
        .join('  ') +
      `   [price(USDC left)] | lowest allowed ${fmt(lowerBound)}`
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
        ? `below safety floor ${fmt(floorVal)}`
        : `below the minimum ₦${fmt(minVal)} (ad 1 gap, hidden-ad guard or hidden-price line)`;
    lines.push(`skip ${c.competitor.price}: undercut ${fmt(c.targetPrice)} is ${why}`);
  }

  if (chosen) {
    lines.push(
      `competing with ${chosen.competitor.price} (${Math.round(chosen.competitor.quantity)} USDC) → target ${fmt(chosen.targetPrice)}`
    );
    const finalPrice = avoidTie(chosen.targetPrice, candidates, lowerBound, lines);

    return {
      targetPrice: finalPrice,
      cheapest: chosen.competitor,
      candidates,
      reason: 'safe_competitor_target',
    };
  }

  // No competitor can be safely undercut; stay at the lower bound.
  lines.push(
    `no competitor leaves room above ${fmt(lowerBound)} → holding at ${fmt(lowerBound)}`
  );

  return {
    targetPrice: avoidTie(lowerBound, candidates, lowerBound, lines),
    cheapest: null,
    candidates,
    reason: 'safety_floor_fallback',
  };
}

// ── Decide for one ad ─────────────────────────────────────
// Output: { action: 'EDIT'|'SKIP'|'BLOCK', ... }
function decideForAd(adState, target, spendable, floor) {
  const currentQty = adState.lastQuantity;

  const result = {
    adId: adState.id,
    currentPrice: adState.price,
    currentQuantity: currentQty,
  };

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

  // Ad is offline (Bybit took it down): edits are rejected, it has to be relisted.
  const relistOn = String(process.env.AUTO_RELIST_SELL_ADS || 'true').toLowerCase() !== 'false';
  const offline =
    Number.isFinite(adState.status) && adState.status !== 10 && adState.status !== 30;
  if (offline && relistOn && spendable > 0) {
    return {
      ...result,
      action: 'EDIT',
      relist: true,
      newPrice: target.targetPrice,
      newQuantity: spendable,
      priceChanged: Math.abs(adState.price - target.targetPrice) > 0.001,
      quantityChanged: true,
      targetPrice: target.targetPrice,
      cheapest: target.cheapest,
      targetReason: target.reason,
    };
  }

  const priceChanged = Math.abs(adState.price - target.targetPrice) > 0.001;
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
function describeDecision(d, weightedAvg) {
  const profit = (price) =>
    weightedAvg === null || weightedAvg === undefined
      ? 'n/a'
      : signed(Number(price) - Number(weightedAvg));

  if (d.action === 'EDIT') {
    const parts = [];
    if (d.priceChanged) parts.push(`price ${fmt(d.currentPrice)} → ${fmt(d.newPrice)}`);
    if (d.quantityChanged) parts.push(`qty ${fmt(d.currentQuantity)} → ${fmt(d.newQuantity)}`);
    if (d.relist) return `RELIST (ad was offline) ${parts.join(', ')} | profit ${profit(d.newPrice)}/USDC`;
    return `EDIT ${parts.join(', ')} | profit ${profit(d.newPrice)}/USDC`;
  }

  if (d.action === 'BLOCK') {
    return `BLOCKED (${d.reason}): target ${fmt(d.targetPrice)} vs floor ${fmt(d.floor)}`;
  }

  if (d.reason === 'balance_below_min_order') {
    return `WAITING: only ${fmt(d.spendable)} USDC spendable, below the ad's minimum order (₦${Number(d.minNgn).toLocaleString('en-US')} ≈ ${fmt(d.minOrderUsdc)} USDC) — not editing`;
  }

  if (d.reason === 'no_change_needed') {
    return `HOLD ${fmt(d.currentPrice)} | profit ${profit(d.currentPrice)}/USDC | qty ${fmt(d.currentQuantity)}`;
  }

  return `SKIP (${d.reason}) at ${fmt(d.currentPrice)}`;
}

// Print the full reasoning when it changed, otherwise just the result.
function emitAdLog(tag, lines, decision, weightedAvg) {
  const sig = lines.join('|');
  const changed = lastAdSig[tag] !== sig;
  lastAdSig[tag] = sig;

  if (changed) {
    for (const line of lines) console.log(`[${tag}] ${line}`);
    console.log(`[${tag}] ${describeDecision(decision, weightedAvg)}`);
  } else {
    console.log(`[${tag}] ${describeDecision(decision, weightedAvg)} (market unchanged)`);
  }
}

// ── Main: evaluate both ads ──────────────────────────────
async function evaluateBothAds(sellCycleResult, spendable) {
  const cached = await getProfitFloor();
  const weightedAvg = cached.weightedAvg;

  let ad1Floor = cached.ad1Floor;
  let ad2Floor = cached.ad2Floor;

  // Optional manual floor when no buy history exists.
  if (weightedAvg === null && config.profit.manualFloor > 0) {
    ad1Floor = config.profit.manualFloor;
    ad2Floor = config.profit.manualFloor;
    console.log(`[floor] no buy history — using MANUAL_PROFIT_FLOOR ${config.profit.manualFloor}`);
  }

  const margins = getMargins();
  const floorSig = [weightedAvg, ad1Floor, ad2Floor, margins.ad1Margin, margins.ad2Margin].join('|');
  if (floorSig !== lastFloorSig) {
    lastFloorSig = floorSig;
    console.log(
      `[floor] avg buy ${fmt(weightedAvg)} | ad 1 floor ${fmt(ad1Floor)} (+${margins.ad1Margin}) | ad 2 floor ${fmt(ad2Floor)} (+${margins.ad2Margin})`
    );
  }

  if (ad1Floor === null || ad2Floor === null) {
    console.log('[floor] WARNING: no safety floor available — edits are blocked');
  }

  // Read both ads once per cycle (small gap between calls)
  const ad1State = await getAdState(config.ads.sellAd1Id);
  await sleep(400);
  const ad2State = await getAdState(config.ads.sellAd2Id);

  const ad1Lines = [];
  const ad2Lines = [];

  // Did Bybit hide either ad? If so, never price below the hidden price again.
  const visibility = sellCycleResult.visibility || null;
  const hiddenLine = await getHiddenLine();
  const maxMin = (a, b) => (a === null || a === undefined ? b : b === null || b === undefined ? a : Math.max(a, b));
  const ad1HiddenMin = maxMin(updateHiddenGuard('ad1', ad1State, visibility, ad1Lines, spendable), hiddenLine);
  const ad2HiddenMin = maxMin(updateHiddenGuard('ad2', ad2State, visibility, ad2Lines, spendable), hiddenLine);

  // Ad 1: first safely undercuttable competitor (tiny far-cheaper ads forfeited).
  const ad1Target = selectSafeTarget(
    sellCycleResult.ad1,
    ad1Floor,
    'Ad 1',
    ad1HiddenMin,
    true,
    ad1Lines
  );

  // Ad 2 must stay above ad 1 by the required gap, so it picks the next
  // competitor it can undercut above that level instead of being pushed up.
  const ad2GapMin =
    ad1Target && ad1Target.targetPrice !== null && ad1Target.targetPrice !== undefined
      ? Number((ad1Target.targetPrice + separationNgn()).toFixed(2))
      : null;
  const ad2MinPrice =
    ad2GapMin === null && ad2HiddenMin === null
      ? null
      : Math.max(ad2GapMin || 0, ad2HiddenMin || 0);
  const ad2Target = selectSafeTarget(
    sellCycleResult.ad2,
    ad2Floor,
    'Ad 2',
    ad2MinPrice,
    false,
    ad2Lines
  );

  // Safety net: keep Ad 2 separated from Ad 1.
  const separatedAd2Target = separateTargets(ad1Target, ad2Target, ad2Lines);

  const ad1Decision = decideForAd(ad1State, ad1Target, spendable, ad1Floor);
  const ad2Decision = decideForAd(ad2State, separatedAd2Target, spendable, ad2Floor);

  emitAdLog('ad1', ad1Lines, ad1Decision, weightedAvg);
  emitAdLog('ad2', ad2Lines, ad2Decision, weightedAvg);

  return {
    ad1: ad1Decision,
    ad2: ad2Decision,
    ad1State,
    ad2State,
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
  getHiddenLine,
};