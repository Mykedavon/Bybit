// src/nomba/balance.js
// Your Nomba wallet balance, cached. Every Nomba call goes through the fixed-IP proxy, which
// has a monthly request quota, so it is NOT read on every cycle: only at start, when
// something moved (a buy order, a transfer, coin released or bought) and otherwise every
// AUTO_BUY_BALANCE_MINUTES (default 60) to notice money you added yourself.

const nomba = require('./client');

const RETRY_MS = 60000; // after a failed read
let value = null;
let readAt = 0;
let failedAt = 0;
let changes = 1; // goes up each time the cached balance becomes outdated
let seen = 0; // the change the cached balance includes

const enabled = () =>
  String(process.env.AUTO_BUY_FROM_NOMBA || '').trim().toLowerCase() === 'on' && nomba.configured();

const maxAgeMs = () => {
  const n = Number(process.env.AUTO_BUY_BALANCE_MINUTES);
  return (Number.isFinite(n) && n > 0 ? n : 60) * 60000;
};

const markStale = () => {
  changes += 1;
  failedAt = 0;
};

// -> balance in NGN, or null when it is not known right now (never an outdated figure)
async function get() {
  if (value !== null && seen === changes && Date.now() - readAt < maxAgeMs()) return value;
  if (failedAt && Date.now() - failedAt < RETRY_MS) return null;
  const covers = changes;
  try {
    const amount = await nomba.balance();
    if (amount !== value) console.log(`[nomba] balance ₦${amount}`);
    value = amount;
    readAt = Date.now();
    seen = covers;
    failedAt = 0;
    return value;
  } catch (err) {
    failedAt = Date.now();
    console.log(`[nomba] could not read the balance (${err.message})`);
    return null;
  }
}

module.exports = { enabled, get, markStale };
