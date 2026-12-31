// src/managers/autoPay.js
// Pays the seller of a BUY order from your Nomba wallet.
//
// AUTO_PAY=on            turns it on (anything else: off, the bot behaves as before)
// AUTO_PAY_MAX_NGN       biggest single order the bot may pay (default 1000000)
// AUTO_PAY_DAILY_MAX_NGN optional: total per day (counted in memory, resets on restart)
//
// pay() returns one of:
//   PAID      money confirmed sent  -> safe to mark the order as paid
//   NOT_SENT  nothing left the wallet -> pay by hand
//   UNKNOWN   may or may not have been sent -> check Nomba before doing anything
//
// One order = one reference (bybit-<orderId>), so it can never be paid twice by the bot.

const nomba = require('../nomba/client');
const wallet = require('../nomba/balance');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (key, fallback) => {
  const n = Number(process.env[key]);
  return process.env[key] !== undefined && process.env[key] !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
};

const enabled = () => String(process.env.AUTO_PAY || '').trim().toLowerCase() === 'on';

// Orders marked as paid whose money is not confirmed: no review/release messages for these
const unpaid = new Set();
const isUnpaid = (orderId) => unpaid.has(String(orderId));

// Marked as paid, money not sent yet: keep it out of the balance used for buy ads
const holdUnpaid = (orderId) => unpaid.add(String(orderId));

// You paid it yourself: release reminders may go to the seller again
const paidByHand = (orderId) => {
  retries.delete(String(orderId));
  return unpaid.delete(String(orderId));
};

// True only if Nomba shows a successful transfer for this order
async function confirmed(orderId) {
  const ok = nomba.configured() && (await nomba.statusOf(`bybit-${orderId}`)) === 'SUCCESS';
  if (!ok) unpaid.add(String(orderId));
  return ok;
}

let spent = { day: '', total: 0 };
function spentToday() {
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
  if (spent.day !== day) spent = { day, total: 0 };
  return spent;
}

// ── Bank name -> Nomba bank code ──────────────────────────
const ALIASES = {
  opay: ['opay', 'paycom'],
  gtbank: ['gtbank', 'gtb', 'guarantytrust'],
  guarantytrust: ['gtbank', 'gtb', 'guarantytrust'],
  gtb: ['gtbank', 'gtb', 'guarantytrust'],
  uba: ['uba', 'unitedbankforafrica'],
  unitedbankforafrica: ['uba', 'unitedbankforafrica'],
  firstbank: ['firstbank', 'firstbankofnigeria'],
  firstbankofnigeria: ['firstbank', 'firstbankofnigeria'],
  fcmb: ['fcmb', 'firstcitymonument'],
  moniepoint: ['moniepoint'],
  palmpay: ['palmpay'],
};

const bankKey = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(plc|limited|ltd|bank plc|microfinance bank|mfbank|mfb|digital services)\b/g, ' ')
    .replace(/[^a-z0-9]/g, '');

// Exactly one bank must match, otherwise null (never guess where money goes)
function findBank(list, name) {
  const key = bankKey(name);
  if (!key) return null;
  const keys = new Set([key, key.replace(/bank$/, ''), ...(ALIASES[key] || ALIASES[key.replace(/bank$/, '')] || [])]);
  const hits = list.filter((b) => {
    const k = bankKey(b.name);
    return keys.has(k) || keys.has(k.replace(/bank$/, ''));
  });
  return new Set(hits.map((b) => b.code)).size === 1 ? hits[0] : null;
}

// At least two names in common (any order)
const nameParts = (s) => new Set(String(s || '').toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 1));
function sameName(a, b) {
  const x = nameParts(a);
  const y = nameParts(b);
  if (!x.size || !y.size) return false;
  const common = [...x].filter((w) => y.has(w)).length;
  return common >= 2;
}

// Sellers sometimes type the bank next to the number ("0123456789 Palmpay").
// Exactly one 10-digit number, otherwise null.
function accountNumberOf(value) {
  const hits = String(value || '').replace(/(\d)[\s-]+(?=\d)/g, '$1').match(/\d+/g) || [];
  const tens = hits.filter((d) => d.length === 10);
  return tens.length === 1 ? tens[0] : null;
}

// Where the bank may be written, best first: the bank name field (sellers sometimes put their
// own name there), the payment method, then any words typed beside the account number.
function bankNames(term) {
  return [
    term.bankName,
    term.paymentConfigVo && term.paymentConfigVo.paymentName,
    String(term.accountNo || '').replace(/[^a-z ]/gi, ' '),
  ].map((n) => String(n || '').trim()).filter(Boolean);
}

// -> { bank, accountName } only when Nomba's account name matches the seller, else { reason }
async function verifyAccount(list, accountNumber, term) {
  const names = bankNames(term);
  const tried = new Set();
  let reason = '';
  let mismatch = null; // the account exists, but under another name
  let transient = false; // Nomba itself had a problem, the details may be fine
  for (const name of names) {
    const bank = findBank(list, name);
    if (!bank || tried.has(bank.code)) continue;
    tried.add(bank.code);
    try {
      const accountName = await nomba.lookup(accountNumber, bank.code);
      if (sameName(accountName, term.realName)) return { bank, accountName };
      reason = `account name "${accountName}" at ${bank.name} does not match the seller "${term.realName || ''}"`;
      mismatch = mismatch || { bank, accountName, accountNumber, reason };
    } catch (err) {
      reason = `${bank.name}: ${err.message}`;
      if (![400, 404, 422].includes(err.status) && !String(err.message).startsWith('Account lookup failed')) transient = true;
    }
  }
  if (mismatch) return { reason: mismatch.reason, mismatch };
  if (!tried.size) return { reason: `could not match a bank from "${names.join('" or "')}"`, final: true };
  return { reason, transient };
}

// Read-only check before marking paid.
// -> { ok, found } | { ok: false, need: 'bank' | 'account' | 'name' | null, reason, mismatch }
// need = what the seller could fix; null = not their details (keys, limits, Nomba down)
async function precheck({ detail, term }) {
  const amount = Number(detail.amount);
  if (!nomba.configured() || String(detail.currencyId || '') !== 'NGN' || !(amount > 0)) return { ok: false, need: null };
  if (amount > num('AUTO_PAY_MAX_NGN', 1000000)) return { ok: false, need: null };
  const accountNumber = accountNumberOf(term.accountNo);
  if (!accountNumber) return { ok: false, need: 'account', reason: 'no single 10-digit account number' };
  let found;
  try {
    found = await verifyAccount(await nomba.banks(), accountNumber, term);
  } catch (err) {
    return { ok: false, need: null, reason: err.message };
  }
  if (!found.reason) return { ok: true, found: { ...found, accountNumber } };
  const need = found.mismatch ? 'name' : found.final ? 'bank' : found.transient ? null : 'account';
  return { ok: false, need, reason: found.reason, mismatch: found.mismatch };
}

// Lets the Proceed button work for an order that is not marked paid yet
const saveRetry = (orderId, data) => retries.set(String(orderId), data);

// ── Waiting for a final answer ────────────────────────────
const FAILED = new Set(['REFUND', 'CANCELLED', 'PAYMENT_FAILED', 'REVERSED_BY_VENDOR']);

function verdict(status) {
  if (status === 'SUCCESS') return { state: 'PAID' };
  if (FAILED.has(status)) return { state: 'NOT_SENT', reason: `Nomba says the transfer failed (${status})` };
  return null;
}

async function waitForResult(ref, onPending) {
  if (onPending) await onPending(ref).catch(() => {});
  const every = num('AUTO_PAY_REQUERY_SECONDS', 10) * 1000;
  const end = Date.now() + num('AUTO_PAY_WAIT_MINUTES', 5) * 60 * 1000;
  while (Date.now() < end) {
    await sleep(every);
    try {
      const v = verdict(await nomba.statusOf(ref));
      if (v) return v;
    } catch (err) {
      console.log(`[autoPay] ${ref}: status check failed (${err.message})`);
    }
  }
  return { state: 'UNKNOWN', reason: 'Nomba has not confirmed the transfer yet' };
}

// final = trying again cannot help
const notSent = (reason, more) => ({ state: 'NOT_SENT', reason, ...more });
const FINAL = { final: true };

// orderId -> what the Proceed button needs (lost on restart)
const retries = new Map();
const canProceed = (orderId) => retries.has(String(orderId));

// { orderId, detail, term } -> { state, reason, ref, amount, accountName }
async function pay(args) {
  const id = String(args.orderId);
  unpaid.add(id);
  const result = await send(args).finally(() => { if (!args.dryRun) wallet.markStale(); });
  if (result.state === 'PAID') unpaid.delete(id);
  // Proceed is offered only when nothing left the wallet and another try can work
  if (result.state === 'NOT_SENT' && !result.final && !args.dryRun) {
    retries.set(id, { detail: args.detail, term: args.term, approved: result.mismatch || args.approved || null });
  } else {
    retries.delete(id);
  }
  return result;
}

// -> the stored details, once (a second tap finds nothing)
function takeRetry(orderId) {
  const id = String(orderId);
  const r = retries.get(id) || null;
  retries.delete(id);
  return r;
}

async function send({ orderId, detail, term, dryRun, onPending, onStep, approved }) {
  const step = async (name, info) => {
    if (onStep) await Promise.resolve(onStep(name, info)).catch(() => {});
  };
  const ref = `bybit-${orderId}`;
  const amount = Number(detail.amount);
  const done = (r) => ({ ref, amount, ...r });

  if (!nomba.configured()) return done(notSent('Nomba keys are missing in the env'));
  if (String(detail.currencyId || '') !== 'NGN') return done(notSent('the order is not in NGN'));
  if (!Number.isFinite(amount) || amount <= 0) return done(notSent('could not read the order amount'));

  // Did we already send this one (for example before a restart)?
  let before;
  try {
    before = await nomba.statusOf(ref);
  } catch (err) {
    return done({ state: 'UNKNOWN', reason: `could not check Nomba for an earlier transfer (${err.message})` });
  }
  if (before) {
    const v = verdict(before);
    // A transfer that already failed keeps its reference: it cannot be sent again
    return done(v ? { ...v, ...(v.state === 'NOT_SENT' ? FINAL : {}) } : await waitForResult(ref, onPending));
  }

  const max = num('AUTO_PAY_MAX_NGN', 1000000);
  if (amount > max) return done(notSent(`above your ₦${max} single-order limit`, FINAL));

  const accountNumber = accountNumberOf(term.accountNo);
  if (!accountNumber) return done(notSent('could not find one 10-digit account number', FINAL));

  // approved = you tapped Proceed on a name mismatch: pay exactly the account you were shown
  let found = approved && approved.accountNumber === accountNumber ? approved : null;
  if (!found) {
    await step('verifying');
    try {
      found = await verifyAccount(await nomba.banks(), accountNumber, term);
    } catch (err) {
      return done(notSent(err.message));
    }
    if (found.reason) return done(notSent(found.reason, { mismatch: found.mismatch, final: found.final }));
  }
  const { bank, accountName } = found;

  if (dryRun) return done({ ...notSent(`DRY_RUN — would pay ${accountName} at ${bank.name}`), accountName });

  const daily = num('AUTO_PAY_DAILY_MAX_NGN', 0);
  const today = spentToday();
  if (daily && today.total + amount > daily) return done(notSent(`would pass your ₦${daily} daily limit`, FINAL));
  today.total += amount; // reserve before sending so two orders cannot both slip under the limit
  await step('sending', { amount, accountName });

  let result = null;
  let rejected = null;
  try {
    const res = await nomba.transfer({
      amount,
      accountNumber,
      accountName,
      bankCode: bank.code,
      merchantTxRef: ref,
      narration: String(process.env.AUTO_PAY_NARRATION || '').trim() || 'Gift from DAVOX',
    });
    result = verdict(String((res.data && res.data.status) || '').toUpperCase());
  } catch (err) {
    console.log(`[autoPay] ${ref}: transfer call failed (${err.message})`);
    // A clear refusal (bad request, no balance, no permission). Anything else is unknown.
    if (err.notSent || [400, 401, 403, 429].includes(err.status)) rejected = err.message;
  }

  if (!result && rejected) {
    try {
      const after = await nomba.statusOf(ref);
      if (!after) result = notSent(rejected);
    } catch (_) {}
  }
  if (!result) result = await waitForResult(ref, onPending); // never send again
  if (result.state === 'NOT_SENT') today.total -= amount;
  return done({ ...result, accountName });
}

module.exports = { enabled, precheck, saveRetry, pay, canProceed, takeRetry, holdUnpaid, confirmed, isUnpaid, paidByHand, accountNumberOf, findBank, sameName };
