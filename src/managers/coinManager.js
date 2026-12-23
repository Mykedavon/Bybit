// src/managers/coinManager.js
// Switches the bot between USDC and USDT.
//
// Only one coin is live at a time. Switching to a coin:
//   1. takes EVERY online ad of the other coin off the market (Remove Ad, never recreated),
//   2. makes the new coin the active one, so the normal cycles relist and price its ads
//      (sell ads: executor relist with ACTIVE; buy ads: autoBuyManager, when the coin is
//      below its buy trigger).
//
// Safety:
//   - The first Remove Ad of the run is a CANARY: right after it, the ad must still be
//     readable on Bybit (status offline). If it is gone (Remove deleted it), nothing else
//     is removed and you are told.
//   - A removal that fails is retried every cycle. After 10 failed cycles in a row you get
//     one Telegram alert (and the count starts again).
//   - On startup the active coin is read from Bybit (which coin has online ads), because
//     the DB is not kept between deploys. If BOTH coins have online ads the COIN env is
//     used and nothing is removed until you tap the coin button.

const { client } = require('../bybit/client');
const { scheduleP2P } = require('../bybit/p2pRaw');
const coins = require('../coins');
const config = require('../config');

const FAIL_ALERT_AFTER = 10;

let switching = false;
let canaryDone = false;
let removeLooksPermanent = false;
let busyCheck = () => false; // set by index.js: is a sell/buy cycle running right now?
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function setBusyCheck(fn) { busyCheck = fn; }
let pending = new Map(); // adId -> { coin, label }  ads that still have to go offline
let failedCycles = 0;

const isSwitching = () => switching;
const pendingCount = () => pending.size;

function tg() {
  try { return require('../telegram/bot'); } catch (_) { return null; }
}
async function tell(text) {
  const t = tg();
  if (!t) return;
  try { await t.send(config.telegram.chatId, text); } catch (_) {}
}

const run = (fn) => (typeof scheduleP2P === 'function' ? scheduleP2P(fn) : fn());

async function readAd(adId) {
  const res = await run(() => client.getAdInfo(adId));
  const code = res && (res.ret_code ?? res.retCode);
  if (code !== undefined && code !== 0) {
    const e = new Error(`${res.ret_msg ?? res.retMsg ?? 'error'} (ErrCode: ${code})`);
    e.code = code;
    throw e;
  }
  return res.result || res;
}

async function removeOne(adId) {
  const res = await run(() => client.removeAd(adId));
  const code = res && (res.ret_code ?? res.retCode);
  if (code !== undefined && code !== 0) {
    throw new Error(`${res.ret_msg ?? res.retMsg ?? 'error'} (ErrCode: ${code})`);
  }
}

// ── Startup: which coin is really live? ───────────────────
async function inferActiveCoin() {
  const online = { USDC: 0, USDT: 0 };
  let readable = 0;
  for (const coin of coins.supported()) {
    if (!coins.ready(coin)) continue;
    for (const ad of coins.adList(coin)) {
      try {
        const info = await readAd(ad.id);
        readable++;
        if (Number(info.status) === 10) online[coin]++;
      } catch (err) {
        console.log(`[coin] could not read ${coin} ${ad.label} (${err.message})`);
      }
    }
  }

  const envCoin = coins.active();
  if (readable === 0) {
    console.log(`[coin] could not read any ad — staying on ${envCoin} (COIN env)`);
    return envCoin;
  }

  if (online.USDC > 0 && online.USDT > 0) {
    console.log(
      `[coin] WARNING: both coins have online ads (USDC ${online.USDC}, USDT ${online.USDT}) — using ${envCoin} (COIN env). ` +
        'Tap the coin button in Telegram to put everything on one coin.'
    );
    await tell(
      `⚠️ Both coins have online ads (USDC ${online.USDC}, USDT ${online.USDT}).\n` +
        `The bot is trading ${envCoin}. Tap the coin button to switch/sync — the other coin's ads will then be taken offline.`
    );
    return envCoin;
  }

  let chosen = envCoin;
  if (online.USDT > 0) chosen = 'USDT';
  else if (online.USDC > 0) chosen = 'USDC';
  coins.setActive(chosen);
  console.log(
    `[coin] active coin: ${chosen} (online ads: USDC ${online.USDC}, USDT ${online.USDT})` +
      (chosen !== envCoin ? ` — differs from the COIN env (${envCoin}), the live ads win` : '')
  );
  return chosen;
}

// ── Take one coin's online ads offline ────────────────────
// Returns { removed, failed, skipped }. Ads that are already offline are left alone.
async function takeCoinOffline(coin) {
  const out = { removed: 0, failed: 0, skipped: 0, stopped: false };
  for (const ad of coins.adList(coin)) {
    let info;
    try {
      info = await readAd(ad.id);
    } catch (err) {
      out.failed++;
      pending.set(ad.id, { coin, label: ad.label });
      console.log(`[coin] ${coin} ${ad.label}: could not read it (${err.message}) — will retry`);
      continue;
    }

    if (Number(info.status) !== 10) {
      out.skipped++;
      pending.delete(ad.id);
      continue;
    }

    if (removeLooksPermanent) {
      out.stopped = true;
      pending.set(ad.id, { coin, label: ad.label });
      continue;
    }

    try {
      await removeOne(ad.id);
    } catch (err) {
      out.failed++;
      pending.set(ad.id, { coin, label: ad.label });
      console.log(`[coin] ${coin} ${ad.label}: remove failed (${err.message}) — will retry next cycle`);
      continue;
    }

    // Canary: the first removal of the run must leave a readable, offline ad
    if (!canaryDone) {
      let ok = false;
      let why = '';
      try {
        const after = await readAd(ad.id);
        ok = Number(after.status) !== 10;
        why = `status ${after.status}`;
      } catch (err) {
        why = err.message;
      }
      if (!ok) {
        removeLooksPermanent = true;
        out.stopped = true;
        pending.set(ad.id, { coin, label: ad.label });
        console.log(`[coin] CANARY FAILED on ${coin} ${ad.label}: after Remove Ad the ad is not a readable offline ad (${why}). Stopping.`);
        await tell(
          `🛑 Coin switch stopped.\nI removed ${coin} ${ad.label} (${ad.id}) as a test and Bybit no longer shows it as an offline ad (${why}). ` +
            'Remove Ad may delete ads for good, so I removed nothing else. Check that ad on Bybit.'
        );
        out.failed++;
        continue;
      }
      canaryDone = true;
      console.log(`[coin] canary ok: ${coin} ${ad.label} is now offline and still readable (${why})`);
    }

    out.removed++;
    pending.delete(ad.id);
    console.log(`[coin] ${coin} ${ad.label} (${ad.id}) taken offline`);
  }
  return out;
}

// One ad off the market (buy ads with too little money behind them). Same safety check as
// a coin switch. true = it is off.
async function pauseAd(adId, label) {
  if (removeLooksPermanent) return false;
  await removeOne(adId);
  if (canaryDone) return true;
  let ok = false;
  let why = '';
  try {
    const after = await readAd(adId);
    ok = Number(after.status) !== 10;
    why = `status ${after.status}`;
  } catch (err) {
    why = err.message;
  }
  if (ok) {
    canaryDone = true;
    return true;
  }
  removeLooksPermanent = true;
  console.log(`[coin] CANARY FAILED on ${label}: after Remove Ad it is not a readable offline ad (${why})`);
  await tell(
    `🛑 I tried to take ${label} (${adId}) offline and Bybit does not show it as an offline ad (${why}). ` +
      'I will not remove any more ads. Check it on Bybit.'
  );
  return false;
}

// ── The switch ────────────────────────────────────────────
async function switchTo(target) {
  target = String(target || '').toUpperCase();
  if (!coins.supported().includes(target)) return { ok: false, message: `Unknown coin ${target}` };
  if (switching) return { ok: false, message: 'A switch is already running' };
  if (!coins.ready(target)) {
    return {
      ok: false,
      message: `${target} is not set up: ${coins.envName('SELL_AD_1_ID', target)} and ${coins.envName('SELL_AD_2_ID', target)} are missing in the env`,
    };
  }

  const from = coins.active();
  if (target === from && pending.size === 0) {
    return { ok: true, message: `Already on ${target}` };
  }

  switching = true;
  try {
    // New cycles refuse to start now; let the ones already running finish first, so they
    // can never relist an ad of the old coin right after it was taken offline
    for (let i = 0; i < 120 && busyCheck(); i++) await sleep(500);
    console.log(`[coin] switching ${from} → ${target}`);
    const old = coins.other(target);
    const res = await takeCoinOffline(old);

    if (res.stopped && removeLooksPermanent) {
      return { ok: false, message: 'Stopped by the safety check — see the alert above' };
    }

    coins.setActive(target);
    failedCycles = 0;

    const parts = [`${old}: ${res.removed} ad(s) taken offline`];
    if (res.skipped) parts.push(`${res.skipped} already offline`);
    if (res.failed) parts.push(`${res.failed} failed — retrying every cycle`);
    console.log(`[coin] now trading ${target} | ${parts.join(', ')}`);
    return {
      ok: true,
      message:
        `Now trading ${target}. ${parts.join(', ')}.\n` +
        `The bot will list ${target} ads in the next cycle (sell ads from your ${target} balance, buy ads when you are below the buy trigger).`,
    };
  } finally {
    switching = false;
  }
}

// ── Every cycle: finish removals that failed ──────────────
async function retryPending() {
  if (switching || pending.size === 0 || removeLooksPermanent) return;
  switching = true;
  try {
    const active = coins.active();
    const left = new Set();
    for (const [id, meta] of pending) {
      // Never take down an ad that belongs to the coin we are trading now
      if (meta.coin === active) {
        pending.delete(id);
        continue;
      }
      left.add(meta.coin);
    }
    for (const coin of left) await takeCoinOffline(coin);

    if (pending.size > 0) {
      failedCycles++;
      console.log(`[coin] ${pending.size} ad(s) of the other coin are still online (cycle ${failedCycles}/${FAIL_ALERT_AFTER})`);
      if (failedCycles >= FAIL_ALERT_AFTER) {
        failedCycles = 0;
        await tell(
          `🔴 ${pending.size} ad(s) of the other coin could not be taken offline for ${FAIL_ALERT_AFTER} cycles in a row:\n` +
            [...pending].map(([id, m]) => `• ${m.coin} ${m.label} (${id})`).join('\n') +
            '\nTake them offline on Bybit yourself.'
        );
      }
    } else {
      failedCycles = 0;
      console.log('[coin] all ads of the other coin are offline now');
    }
  } finally {
    switching = false;
  }
}

module.exports = { pauseAd, inferActiveCoin, switchTo, retryPending, isSwitching, pendingCount, setBusyCheck };
