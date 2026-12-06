// src/managers/executor.js
// Takes decisions from decision.js and applies them to Bybit.
// Read-modify-write with verify-after-write.
// DRY_RUN=true: logs what would be sent, never edits an ad.
//
// Notes:
// - Bybit answers "Request parameter error" (10001) without naming the field,
//   so updates use a short ladder of safe parameter variants (see buildParams).
// - Payment method ids come from the ad's own paymentTerms (item info),
//   because the "payments" list on an ad holds payment TYPE ids.
// - Every update attempt counts toward Bybit's limit of 10 edits per ad per
//   5 minutes, so attempts (not just successes) are counted here.
// - Quantity sent is the amount still available (lastQuantity), and the
//   verify step compares against lastQuantity too.

const { client } = require('../bybit/client');
const { p2pPost, scheduleP2P } = require('../bybit/p2pRaw');
const { getAdState, noteCollision } = require('./decision');
const inventory = require('./inventory');
const config = require('../config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt2 = (n) => (Number.isFinite(Number(n)) ? Number(n).toFixed(2) : 'n/a');
// "ad1" / "ad2" label for the log, from the ad id
const adTag = (adId) =>
  String(adId) === String(config.ads.sellAd1Id) ? 'ad1'
    : String(adId) === String(config.ads.sellAd2Id) ? 'ad2'
    : String(adId) === String(process.env.SELL_AD_3_ID || '').trim() ? 'ad3'
    : `ad ${adId}`;
// Plain-words reason for the "how" line
function plainError(msg) {
  const m = String(msg || '');
  if (m.includes('912300121')) return 'Bybit says the ad cannot be changed in its current status (912300121)';
  if (m.includes('912120023')) return 'balance too small for the ad\'s minimum order (912120023)';
  if (m.includes('912120024')) return 'not enough USDC for that quantity (912120024)';
  if (m.includes('912120050')) return 'Bybit edit limit reached for this ad (912120050)';
  if (m.includes('90043')) return 'price too close to your other ad (90043)';
  if (m.includes('10006')) return 'Bybit rate limit (10006)';
  return m || 'unknown error';
}
const floor2 = (n) => Math.floor(Number(n) * 100 + 1e-9) / 100;

const FIRST_VARIANT = 1; // variant 0 (original format) is known to be rejected
const LAST_VARIANT = 3;
const ERROR_COOLDOWN_MS = 5 * 60 * 1000;
const LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
const INACTIVE_COOLDOWN_MS = 60 * 1000;
const PAYMENT_CACHE_MS = 10 * 60 * 1000;
const EDIT_WINDOW_MS = 5 * 60 * 1000;
const MAX_EDITS_PER_WINDOW = 8; // Bybit allows 10 per ad per 5 minutes; keep a margin

// ── Edit attempt tracking ─────────────────────────────────
const editLog = new Map(); // adId -> [timestamps]

function pruneEditHistory(adId, now = Date.now()) {
  const windowStart = now - EDIT_WINDOW_MS;
  const history = (editLog.get(adId) || []).filter((t) => t > windowStart);
  if (history.length === 0) {
    editLog.delete(adId);
  } else {
    editLog.set(adId, history);
  }
  return history;
}

function canEdit(adId) {
  const history = pruneEditHistory(adId);
  if (history.length >= MAX_EDITS_PER_WINDOW) {
    return { allowed: false, countInWindow: history.length };
  }
  return { allowed: true, countInWindow: history.length };
}

function recordEdit(adId) {
  const now = Date.now();
  const history = pruneEditHistory(adId, now);
  history.push(now);
  editLog.set(adId, history);
}

// ── Per-ad memory ─────────────────────────────────────────
const workingVariant = new Map(); // adId -> variant that last succeeded
const cooldown = new Map();       // adId -> { until, kind: 'limit' | 'inactive' | 'error' }
const originalMax = new Map();    // adId -> max order amount first seen
const paymentCache = new Map();   // adId -> { ids, at }
// adId -> { total, qty, at }: the amount for sale (₦) at which Bybit refused an edit (912300014)
const tooSmall = new Map();
const TOO_SMALL_RETRY_MS = 30 * 60 * 1000;

function runP2P(fn) {
  return typeof scheduleP2P === 'function' ? scheduleP2P(fn) : fn();
}

// ── Retry on Bybit rate limit (ErrCode 10006) ─────────────
async function callWithRateRetry(label, fn, attempts = 4) {
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fn();
      const code = res && (res.ret_code ?? res.retCode);
      if (code === 10006 && i < attempts) {
        const delayMs = 3000 * i + Math.floor(Math.random() * 600);
        console.log(`[executor] ${label} rate limited, retry ${i}/${attempts - 1} in ${(delayMs / 1000).toFixed(1)}s`);
        await sleep(delayMs);
        continue;
      }
      return res;
    } catch (err) {
      const limited = err.code === 10006 || String(err.message || '').includes('10006');
      if (!limited || i === attempts) throw err;
      const delayMs = 3000 * i + Math.floor(Math.random() * 600);
      console.log(`[executor] ${label} rate limited (thrown), retry ${i}/${attempts - 1} in ${(delayMs / 1000).toFixed(1)}s`);
      await sleep(delayMs);
    }
  }
}

// ── Payment method ids for this ad (from its own paymentTerms) ──
async function getPaymentIds(adId, force = false) {
  const cached = paymentCache.get(adId);
  if (!force && cached && Date.now() - cached.at < PAYMENT_CACHE_MS) return cached.ids;

  const info = await callWithRateRetry(`item info ${adId}`, () =>
    p2pPost('/v5/p2p/item/info', { itemId: adId })
  );
  const terms = Array.isArray(info.paymentTerms) ? info.paymentTerms : [];
  const ids = terms
    .map((t) => (t && t.id !== undefined && t.id !== null ? String(t.id) : ''))
    .filter(Boolean);

  if (ids.length === 0) {
    throw new Error('ad item info has no paymentTerms');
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

// ── Build the update request for a given variant ──────────
function buildParams(variant, adState, price, quantity, paymentIds, actionType = 'MODIFY') {
  const adId = adState.id;
  if (!originalMax.has(adId)) originalMax.set(adId, Number(adState.maxAmount));

  const params = {
    id: adId,
    priceType: adState.priceType ? String(adState.priceType) : '0',
    premium: adState.premium || '',
    price: String(price),
    quantity: String(quantity),
    minAmount: String(adState.minAmount),
    maxAmount: String(adState.maxAmount),
    remark: adState.remark || '',
    tradingPreferenceSet: adState.tradingPreferenceSet || {},
    paymentIds,
    actionType,
    paymentPeriod: String(adState.paymentPeriod || '15'),
  };

  if (variant >= 1) {
    // Fixed price: blank premium; preference values as strings
    if (params.priceType === '0') params.premium = '';
    params.tradingPreferenceSet = normalizePrefs(params.tradingPreferenceSet);
  }

  if (variant >= 2) {
    params.quantity = String(floor2(quantity));
  }

  if (variant >= 3) {
    // The max order amount cannot exceed what the ad can actually fill,
    // and is never raised above the original value.
    const fillable = Math.floor(Number(price) * floor2(quantity));
    const ceiling = Number.isFinite(originalMax.get(adId)) ? originalMax.get(adId) : fillable;
    params.maxAmount = String(Math.min(ceiling, fillable));
  }

  return params;
}

// ── Send one update (retries only on rate limits) ─────────
// Every attempt that reaches Bybit's edit logic is counted.
async function sendUpdate(adId, params) {
  let res;
  try {
    res = await callWithRateRetry(`updateAd ${adId}`, () =>
      runP2P(() => client.updateAd(params))
    );
  } catch (err) {
    if (!String(err.message || '').includes('10006')) recordEdit(adId);
    throw err;
  }

  const code = res && (res.ret_code ?? res.retCode);
  if (code !== 10006) recordEdit(adId);
  if (code !== undefined && code !== 0) {
    throw new Error(`${res.ret_msg ?? res.retMsg ?? 'error'} (ErrCode: ${code})`);
  }
}

// ── Diagnostics after a rejected update ───────────────────
async function dumpDiagnostics(adId, params) {
  console.error('[executor] DIAG request sent:', JSON.stringify(params));
  try {
    const info = await p2pPost('/v5/p2p/item/info', { itemId: adId });
    const keys = [
      'id', 'status', 'isOnline', 'itemType', 'priceType', 'price', 'premium',
      'quantity', 'lastQuantity', 'frozenQuantity', 'executedQuantity',
      'minAmount', 'maxAmount', 'paymentPeriod', 'payments',
    ];
    const picked = {};
    keys.forEach((k) => { picked[k] = info[k]; });
    picked.paymentTerms = (info.paymentTerms || []).map((t) => `${t.id}(type ${t.paymentType})`);
    console.error('[executor] DIAG ad state on Bybit:', JSON.stringify(picked));
  } catch (err) {
    console.error('[executor] DIAG could not read ad info:', err.message);
  }
}

// ── Apply one edit ────────────────────────────────────────
async function applyEdit(adState, newPrice, newQuantity, priceChanged, quantityChanged, relist = false) {
  const adId = adState.id;
  const tag = adTag(adId);
  let actionType = relist ? 'ACTIVE' : 'MODIFY';
  let triedOtherAction = false;

  // Cooling down after a rejected request, inactive ad, or Bybit's edit limit
  const cd = cooldown.get(adId);
  if (cd && Date.now() < cd.until) {
    const left = Math.ceil((cd.until - Date.now()) / 1000);
    if (cd.kind === 'limit') {
      console.log(`[${tag}] how: waiting — Bybit's edit limit was reached, ${left}s left`);
      return { ok: true, adId, action: 'skipped', reason: 'edit_limit_cooldown' };
    }
    if (cd.kind === 'inactive') {
      console.log(`[${tag}] how: waiting — Bybit refused the last ${relist ? 'relist' : 'edit'}, trying again in ${left}s`);
      return { ok: true, adId, action: 'skipped', reason: 'ad_inactive_cooldown' };
    }
    console.log(`[${tag}] how: waiting — last request was rejected, trying again in ${left}s`);
    return { ok: false, adId, reason: 'cooldown_after_error' };
  }

  // Local limit on edit attempts (counts rejected attempts too)
  const rate = canEdit(adId);
  if (!rate.allowed) {
    console.log(
      `[${tag}] how: skipped — ${rate.countInWindow} edit attempts in the last 5 minutes (my own safety limit)`
    );
    return { ok: true, adId, action: 'skipped', reason: 'edit_limit_local' };
  }

  // Sanity guard: refuse large single-step price moves
  if (priceChanged && adState.price > 0) {
    const movePct = (Math.abs(newPrice - adState.price) / adState.price) * 100;
    if (movePct > config.safety.maxPriceMovePct) {
      console.error(
        `[executor] REFUSED ad ${adId}: price ${adState.price} -> ${newPrice} ` +
        `is a ${movePct.toFixed(2)}% move (limit ${config.safety.maxPriceMovePct}%)`
      );
      return { ok: false, adId, reason: 'price_move_too_large' };
    }
  }

  const price = priceChanged ? newPrice : adState.price;
  // Amount still available (lastQuantity), not the ad's total size
  let quantity = quantityChanged ? newQuantity : adState.lastQuantity;
  let qtyClamped = false;

  if (!Number.isFinite(Number(price)) || Number(price) <= 0 || !Number.isFinite(Number(quantity)) || Number(quantity) <= 0) {
    return {
      ok: false,
      adId,
      reason: 'invalid_price_or_quantity',
      error: `Invalid price (${price}) or quantity (${quantity})`,
    };
  }

  // Bybit already refused an edit of this ad at about this size: don't ask again
  // until the amount for sale has clearly grown (or 30 minutes have passed).
  const wantTotal = Number(price) * Number(quantity);
  const refused = tooSmall.get(adId);
  if (refused) {
    const grown = wantTotal >= Math.max(refused.total * 1.25, refused.total + 1000);
    const expired = Date.now() - refused.at > TOO_SMALL_RETRY_MS;
    if (grown || expired) {
      tooSmall.delete(adId);
    } else {
      if (Date.now() - (refused.lastLog || 0) > 10 * 60 * 1000) {
        refused.lastLog = Date.now();
        console.log(
          `[${tag}] how: skipped — Bybit refused an edit when only ₦${Math.round(refused.total).toLocaleString('en-US')} ` +
            `(${fmt2(refused.qty)} USDC) was for sale; not trying again until the balance grows ` +
            `(now ₦${Math.round(wantTotal).toLocaleString('en-US')})`
        );
      }
      return { ok: true, adId, action: 'skipped', reason: 'bybit_would_reject_small_balance' };
    }
  }

  // The ad's own payment methods (never guessed)
  let paymentIds;
  try {
    paymentIds = await getPaymentIds(adId);
  } catch (err) {
    console.error(`[executor] ad ${adId}: cannot read payment methods: ${err.message}`);
    return { ok: false, adId, reason: 'payment_ids_unavailable', error: err.message };
  }

  let v = workingVariant.get(adId) ?? FIRST_VARIANT;

  // Dry run: show exactly what would be sent, then stop
  if (config.dryRun) {
    const params = buildParams(v, adState, price, quantity, paymentIds, actionType);
    console.log(
      `[executor] DRY_RUN — would update ad ${adId}: ` +
      `price ${adState.price} -> ${params.price}, ` +
      `available quantity ${adState.lastQuantity} -> ${params.quantity}`
    );
    console.log('[executor] DRY_RUN params:', JSON.stringify(params));
    return { ok: true, adId, action: 'dry_run', newPrice, newQuantity };
  }

  console.log(
    `[${tag}] how: sending ${actionType}${relist ? ' (relist the offline ad)' : ''} → ` +
      `price ₦${fmt2(price)}, qty ${fmt2(quantity)} USDC`
  );

  // Try the variants, starting from the one that worked last time
  let sent = null;
  let lastErr = null;
  let lastParams = null;
  let refreshedPayments = false;
  let refreshedBalance = false;

  while (v <= LAST_VARIANT) {
    const params = buildParams(v, adState, price, quantity, paymentIds, actionType);

    // Variant 3 only makes sense if the ad can still fill its minimum order
    if (v === LAST_VARIANT && Number(params.maxAmount) < Number(adState.minAmount)) {
      v += 1;
      continue;
    }

    lastParams = params;
    try {
      await sendUpdate(adId, params);
      workingVariant.set(adId, v);
      tooSmall.delete(adId);
      sent = params;
      break;
    } catch (err) {
      lastErr = err;
      const msg = String(err.message || '');
      console.error(`[${tag}] how: Bybit rejected ${actionType} (variant ${v}): ${plainError(msg)}`);

      // Ad is offline/inactive and cannot be modified in its current status.
      // For a relist, try the other action once (some ads only come back with MODIFY).
      if (msg.includes('912300121')) {
        if (relist && !triedOtherAction) {
          triedOtherAction = true;
          actionType = actionType === 'ACTIVE' ? 'MODIFY' : 'ACTIVE';
          console.log(`[${tag}] how: trying ${actionType} instead`);
          continue;
        }
        break;
      }

      // Price too close to your other ad: not a request problem, stop here
      if (msg.includes('90043')) break;

      // Bybit's limit of 10 edits per ad per 5 minutes: stop and wait
      if (msg.includes('912120050')) break;

      // Balance changed since the cycle started (e.g. a new order froze funds):
      // re-read the balance once and retry with the lower quantity
      if (msg.includes('912120024') && !refreshedBalance) {
        refreshedBalance = true;
        try {
          const fresh = Number(await inventory.getSpendableUsdc());
          if (Number.isFinite(fresh) && fresh > 0) {
            quantity = Math.min(Number(quantity), fresh);
            qtyClamped = true;
            console.log(`[executor] ad ${adId}: balance changed, retrying with quantity ${quantity}`);
            continue;
          }
        } catch (e) {
          lastErr = e;
        }
        break;
      }

      // Payment method not found: re-read the ad's payment methods once, retry same variant
      if (msg.includes('912300013') && !refreshedPayments) {
        refreshedPayments = true;
        paymentCache.delete(adId);
        try {
          paymentIds = await getPaymentIds(adId, true);
        } catch (e) {
          lastErr = e;
          break;
        }
        continue;
      }

      // 912300014 "Error retrieving fiat amount parameter": the ad's max order (₦) is more
      // than the coins left can fill (small balance). Jump straight to the variant that
      // lowers the max order to what the balance can fill.
      if (msg.includes('912300014') && v < LAST_VARIANT) {
        console.log(`[${tag}] how: max order is above what ${fmt2(quantity)} USDC can fill — retrying with a lower max order`);
        v = LAST_VARIANT;
        continue;
      }

      // Parameter error: try the next variant
      if (msg.includes('10001')) {
        v += 1;
        continue;
      }

      break;
    }
  }

  if (!sent) {
    workingVariant.delete(adId);
    const msg = String((lastErr && lastErr.message) || '');

    if (msg.includes('912300121')) {
      cooldown.set(adId, { until: Date.now() + INACTIVE_COOLDOWN_MS, kind: 'inactive' });
      console.log(
        relist
          ? `[${tag}] how: FAILED — Bybit refused to relist it with ACTIVE and MODIFY (912300121). ` +
              `Open the ad in the Bybit app and check why it is off (balance, limits, payment method). Retrying in 60s`
          : `[${tag}] how: FAILED — the ad cannot be edited in its current status (912300121). Retrying in 60s`
      );
      return { ok: true, adId, action: 'skipped', reason: 'ad_inactive_cooldown' };
    }

    // Bybit refused even with the lower max order: the amount for sale is too small for
    // this ad. Remember it and stop trying (this is not a bot failure).
    if (msg.includes('912300014')) {
      tooSmall.set(adId, { total: Number(price) * Number(quantity), qty: Number(quantity), at: Date.now(), lastLog: Date.now() });
      console.log(
        `[${tag}] how: SKIPPED — Bybit refuses to edit this ad with only ${fmt2(quantity)} USDC ` +
          `(≈ ₦${Math.round(Number(price) * Number(quantity)).toLocaleString('en-US')}) for sale. ` +
          `I will not retry until the balance grows or in 30 minutes`
      );
      return { ok: true, adId, action: 'skipped', reason: 'bybit_would_reject_small_balance' };
    }

    if (msg.includes('90043')) {
      // Bybit wants a wider gap between your two ads; the next cycle uses one
      // (ad 3 sits far from ad 1 and ad 2, so it never widens that gap)
      if (tag !== 'ad3') noteCollision();
      return { ok: false, adId, reason: 'price_collision', error: msg };
    }

    if (msg.includes('912120050')) {
      cooldown.set(adId, { until: Date.now() + LIMIT_COOLDOWN_MS, kind: 'limit' });
      console.error(`[${tag}] how: FAILED — Bybit edit limit reached, pausing edits for 5 minutes`);
      return { ok: true, adId, action: 'skipped', reason: 'edit_limit_cooldown' };
    }

    if (msg.includes('912120024')) {
      return { ok: false, adId, reason: 'insufficient_balance', error: msg };
    }

    if (msg.includes('10001') || msg.includes('912300013')) {
      cooldown.set(adId, { until: Date.now() + ERROR_COOLDOWN_MS, kind: 'error' });
      console.error(`[${tag}] how: FAILED — request rejected, pausing edits for 5 minutes`);
      await dumpDiagnostics(adId, lastParams);
    }

    return {
      ok: false,
      adId,
      reason: 'update_failed',
      error: lastErr ? lastErr.message : 'no_variant_applicable',
    };
  }

  // A relist that went through as MODIFY may still be offline: send ACTIVE once
  if (relist && actionType === 'MODIFY') {
    try {
      await sleep(1500);
      const mid = await getAdState(adId);
      if (Number(mid.status) !== 10) {
        console.log(`[${tag}] how: ad still offline after MODIFY — sending ACTIVE`);
        await sendUpdate(adId, buildParams(workingVariant.get(adId) ?? v, adState, price, quantity, paymentIds, 'ACTIVE'));
      }
    } catch (e) {
      console.log(`[${tag}] how: ACTIVE after MODIFY failed: ${plainError(e.message)}`);
    }
  }

  // Verify: give Bybit a moment, read the ad back, try once more if it differs
  const sentQty = Number(sent.quantity);
  const checkQty = quantityChanged || qtyClamped;
  let after = null;
  let fetchError = null;
  let check = { priceOk: false, qtyOk: false };

  for (let attempt = 1; attempt <= 2; attempt++) {
    await sleep(attempt === 1 ? 2000 : 3000);
    try {
      after = await getAdState(adId);
      fetchError = null;
    } catch (err) {
      fetchError = err;
      continue;
    }
    const afterPrice = Number(after?.price);
    const afterQty = Number(after?.lastQuantity);
    check = {
      priceOk: !priceChanged || (Number.isFinite(afterPrice) && Math.abs(afterPrice - newPrice) < 0.001),
      qtyOk: !checkQty || (Number.isFinite(afterQty) && Math.abs(afterQty - sentQty) < 0.011),
    };
    if (relist && Number(after?.status) !== 10) check.qtyOk = false;
    if (check.priceOk && check.qtyOk) break;
  }

  if (!after) {
    return {
      ok: false,
      adId,
      reason: 'verify_fetch_failed',
      error: fetchError ? fetchError.message : 'unknown',
    };
  }

  if (!check.priceOk || !check.qtyOk) {
    console.error(
      `[${tag}] how: FAILED to confirm — expected ₦${fmt2(newPrice)} / ${fmt2(sentQty)} USDC${relist ? ' and online' : ''}, ` +
      `Bybit shows ₦${fmt2(after.price)} / ${fmt2(after.lastQuantity)} USDC, status ${after.status}`
    );
    return {
      ok: false,
      adId,
      reason: 'verify_failed',
      expected: { price: newPrice, quantity: sentQty },
      actual: { price: after.price, quantity: after.lastQuantity },
    };
  }

  console.log(
    `[${tag}] how: Bybit confirmed — ${relist ? 'ad is ONLINE again at ' : 'now '}` +
      `₦${fmt2(after.price)}, ${fmt2(after.lastQuantity)} USDC${relist ? '' : ' available'}`
  );

  return {
    ok: true,
    adId,
    action: relist ? 'relisted'
          : priceChanged && quantityChanged ? 'price_and_quantity'
          : priceChanged ? 'price_only'
          : 'quantity_only',
    newPrice: after.price,
    newQuantity: after.lastQuantity,
  };
}

// ── Apply a decision ──────────────────────────────────────
async function applyDecision(decision, adState) {
  if (decision.action === 'SKIP') {
    return { ok: true, adId: decision.adId, action: 'skipped', reason: decision.reason };
  }

  if (decision.action === 'BLOCK') {
    return {
      ok: true,
      adId: decision.adId,
      action: 'blocked',
      reason: decision.reason,
      targetPrice: decision.targetPrice,
      floor: decision.floor,
      shortfall: decision.shortfall,
    };
  }

  if (decision.action === 'EDIT') {
    return applyEdit(
      adState,
      decision.newPrice,
      decision.newQuantity,
      decision.priceChanged,
      decision.quantityChanged,
      Boolean(decision.relist)
    );
  }

  return { ok: false, adId: decision.adId, reason: 'unknown_action' };
}

module.exports = {
  canEdit,
  recordEdit,
  applyEdit,
  applyDecision,
};