// src/managers/orderAlerts.js
// Telegram order cards for both sides of the trade.
//
// BUY order (you are the buyer, you pay the seller) — when a new order is detected:
//   1. wait 5 seconds
//   2. read the seller's payment details (account number) and the seller's info
//   3. mark the order as PAID first
//        ok     -> send the Telegram card (amount/qty heading, order details, seller info,
//                  "Account Number" button that copies the number)
//        failed -> NO normal card; send "Couldn't mark as paid" with warning emojis
//
// SELL order (you are the seller, the buyer pays you) — when a new order is detected:
//   1. wait 5 seconds
//   2. read the buyer's info and the order info
//   3. send the Telegram card (amount/qty heading, order details, buyer info)
//   4. "Release Coin" button: tapping it releases the coin
//
// Both: when the order is no longer active (completed / cancelled / gone), its Telegram
// message is deleted from the channel.
//
// Buy orders are watched from the existing 5-second buy watcher (buyOrderMessaging), so
// there is no extra Bybit call for them. Sell orders have their own 10-second poll.
// ORDER_ALERTS=off turns all of this off.

const { p2pPost, scheduleP2P } = require('../bybit/p2pRaw');
const { client } = require('../bybit/client');
const config = require('../config');
const coins = require('../coins');
const telegram = require('../telegram/bot');
const messaging = require('./buyerMessaging');
const autoPay = require('./autoPay');
const accountNotice = require('./accountNotice');
const sellerDetails = require('./sellerDetails');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const envNum = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};

const enabled = () => String(process.env.ORDER_ALERTS || 'on').trim().toLowerCase() !== 'off';
const waitMs = () => envNum('ORDER_ALERT_WAIT_SECONDS', 5) * 1000;
const sellPollMs = () => Math.max(3, envNum('SELL_ALERT_POLL_SECONDS', 10)) * 1000;

// Bybit order status: 10 waiting for payment, 20 paid / waiting for release, 30 appeal,
// 40 cancelled, 50 completed
const ACTIVE = new Set(['10', '20', '30']);

// orderId -> { phase: 'waiting' | 'sent' | 'failed', msgId }
const buyState = new Map();
const sellState = new Map();
const releasing = new Set();
const loggedKeys = new Set();

// ── Small helpers ─────────────────────────────────────────
const esc = (s) => String(s === undefined || s === null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const naira = (n) => `₦${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
const num2 = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });

function pick(obj, keys) {
  if (!obj) return null;
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return null;
}

function fmtPct(v) {
  if (v === null || v === undefined) return null;
  const raw = String(v);
  let n = parseFloat(raw.replace('%', ''));
  if (!Number.isFinite(n)) return null;
  if (n <= 1 && !raw.includes('%')) n *= 100;
  return `${Number.isInteger(n) ? n : n.toFixed(1)}%`;
}

function logKeysOnce(label, obj) {
  if (loggedKeys.has(label)) return;
  loggedKeys.add(label);
  console.log(`[orderAlerts] ${label} fields: ${Object.keys(obj || {}).join(', ') || '(none)'}`);
}

async function withRetry(label, fn, attempts = 3) {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      const limited = err.code === 10006 || String(err.message || '').includes('10006');
      if (!limited || i === attempts) throw err;
      await sleep(2000 * i);
    }
  }
}

const orderInfo = (id) => p2pPost('/v5/p2p/order/info', { orderId: String(id) });

// Amount and quantity for the card heading
function amounts(order, detail) {
  const src = { ...order, ...(detail || {}) };
  const price = Number(src.price) || 0;
  const fiat = messaging.orderFiat(src);
  let qty = Number(src.notifyTokenQuantity);
  if (!Number.isFinite(qty) || qty <= 0) qty = price > 0 && fiat > 0 ? fiat / price : 0;
  return { price, fiat, qty, coin: src.tokenId || coins.active() };
}

// Completion rate, rating, average release time and username of the other side.
// Never throws: missing info shows as n/a and must not stop the order.
async function counterpartyInfo(order, detail) {
  const uid = pick(detail, ['targetUserId']) || pick(order, ['targetUserId']);
  let info = {};
  if (uid) {
    try {
      info = (await withRetry('counterparty info', () =>
        p2pPost('/v5/p2p/user/order/personal/info', { originalUid: String(uid), orderId: String(order.id) })
      )) || {};
      logKeysOnce('counterparty info', info);
    } catch (err) {
      console.log(`[orderAlerts] order ${order.id}: could not read the counterparty info (${err.message})`);
    }
  }
  const completion = fmtPct(
    pick(info, ['recentRate', 'completeRateThirtyDays', 'thirtyDaysCompleteRate', 'completeRate', 'completionRate', 'finishRate', 'recentExecuteRate'])
  );
  const positive = fmtPct(pick(info, ['goodAppraiseRate', 'positiveRate']));
  const good = pick(info, ['goodAppraiseCount', 'goodAppraise']);
  const bad = pick(info, ['badAppraiseCount', 'badAppraise']);
  let rating = positive;
  if (rating && (good !== null || bad !== null)) rating += ` (👍 ${good ?? 0} / 👎 ${bad ?? 0})`;
  const rel = pick(info, ['averageReleaseTime', 'avgReleaseTime']);
  return {
    name: pick(info, ['nickName', 'nickname']) || pick(detail, ['targetNickName']) || pick(order, ['targetNickName']) || 'n/a',
    completion: completion || 'n/a',
    rating: rating || 'n/a',
    release: rel !== null ? `${rel} ${Number(rel) === 1 ? 'minute' : 'minutes'}` : 'n/a',
  };
}

// The seller's payment method to pay and mark as paid
function chooseTerm(detail) {
  const confirmed = detail.confirmedPayTerm;
  if (confirmed && confirmed.id !== undefined && confirmed.id !== null && confirmed.id !== '' && Number(confirmed.id) !== 0) {
    return confirmed;
  }
  const list = Array.isArray(detail.paymentTermList) ? detail.paymentTermList : [];
  return list.find((t) => t && t.accountNo) || list[0] || null;
}

// Every detail of the seller's payment method, in the order of the card template:
//   Payment Method / Bank Name / (Branch) / Account Number / Account Name / extra fields.
// Bybit keeps the method name ("Opay") and the labels of the extra fields ("Account Type")
// in a nested config block, so those are searched for there.
const TERM_MORE = [
  ['branchName', '🏢', 'Branch'],
  ['firstName', '👤', 'First Name'],
  ['lastName', '👤', 'Last Name'],
  ['secondLastName', '👤', 'Second Last Name'],
  ['businessName', '💼', 'Business Name'],
  ['mobile', '📱', 'Mobile'],
  ['clabe', '🔢', 'CLABE'],
  ['debitCardNumber', '💳', 'Debit Card Number'],
  ['concept', '📝', 'Concept'],
  ['payMessage', '📝', 'Note'],
];
const TERM_CORE = new Set(['bankName', 'accountNo', 'realName']);
const TERM_SKIP = new Set([
  'id', 'paymentType', 'visible', 'online', 'qrcode', 'paymentTemplateVersion', 'paymentConfigVo',
  'paymentName', 'paymentTypeName', 'paymentMethodName', 'itemId', 'accountId', 'userId',
]);
const PAYMENT_TYPE_NAMES = { 14: 'Bank Transfer' };
const DEFAULT_EXTRA_LABELS = { paymentExt1: 'Account Type' };

const humanize = (k) =>
  String(k).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
const scalar = (v) => v !== undefined && v !== null && v !== '' && typeof v !== 'object' && typeof v !== 'boolean';

// First string found under `key`, looking a few levels deep
function deepFind(obj, key, depth = 4) {
  if (!obj || typeof obj !== 'object' || depth < 0) return null;
  if (typeof obj[key] === 'string' && obj[key]) return obj[key];
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const hit = deepFind(v, key, depth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

// A paymentName anywhere in the order detail that belongs to this payment type
function methodFromDetail(detail, paymentType, depth = 4) {
  if (!detail || typeof detail !== 'object' || depth < 0) return null;
  if (typeof detail.paymentName === 'string' && detail.paymentName &&
      (detail.paymentType === undefined || String(detail.paymentType) === String(paymentType))) {
    return detail.paymentName;
  }
  for (const v of Object.values(detail)) {
    if (v && typeof v === 'object') {
      const hit = methodFromDetail(v, paymentType, depth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

const NAME_KEY = /^(payment(type|method)?name|methodname|paytypename|paymentnamelabel)$/i;
function deepFindRe(obj, depth = 4) {
  if (!obj || typeof obj !== 'object' || depth < 0) return null;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && v && NAME_KEY.test(k)) return v;
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const hit = deepFindRe(v, depth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

function methodName(term, detail) {
  return (
    pick(term, ['paymentName', 'paymentTypeName', 'paymentMethodName']) ||
    deepFind(term, 'paymentName') ||
    deepFindRe(term) ||
    methodFromDetail(detail, term.paymentType) ||
    deepFindRe(detail) ||
    methodFromDetail(detail, term.paymentType) ||
    PAYMENT_TYPE_NAMES[Number(term.paymentType)] ||
    pick(term, ['bankName']) ||
    'Bank Transfer'
  );
}

// Labels Bybit shows for the extra fields on its order page ("Account Type" ...)
function extraLabels(term) {
  const labels = { ...DEFAULT_EXTRA_LABELS };
  const cfg = term.paymentConfigVo;
  const items = cfg && Array.isArray(cfg.items) ? cfg.items : [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    // Bybit sends { name: 'paymentExt1', label: 'Account Type', ... }: name is the field, label is what the page shows
    const label = pick(it, ['label', 'title', 'displayName']);
    if (!label) continue;
    for (const k of ['name', 'type', 'key', 'field', 'fieldName', 'id', 'code', 'paramName']) {
      const v = it[k];
      if (typeof v === 'string' && Object.prototype.hasOwnProperty.call(term, v)) {
        labels[v] = String(label);
        break;
      }
    }
  }
  return labels;
}

function paymentLines(term, detail) {
  const method = methodName(term, detail);
  const lines = [`📌 <b>Payment Method:</b> 🏦 ${esc(method)}`];
  lines.push(`🏦 <b>Bank Name:</b> ${esc(scalar(term.bankName) ? term.bankName : method)}`);
  const used = new Set(TERM_CORE);
  for (const [key, icon, label] of TERM_MORE) {
    used.add(key);
    if (key === 'firstName' || key === 'lastName' || key === 'secondLastName') {
      if (scalar(term.realName)) continue; // the full name is already shown
    }
    if (scalar(term[key])) lines.push(`${icon} <b>${label}:</b> ${esc(term[key])}`);
  }
  if (scalar(term.accountNo)) lines.push(`🔢 <b>Account Number:</b> <code>${esc(term.accountNo)}</code>`);
  if (scalar(term.realName)) lines.push(`👤 <b>Account Name:</b> ${esc(term.realName)}`);
  const labels = extraLabels(term);
  for (const key of Object.keys(term)) {
    if (used.has(key) || TERM_SKIP.has(key) || !scalar(term[key])) continue;
    lines.push(`▫️ <b>${esc(labels[key] || humanize(key))}:</b> ${esc(term[key])}`);
  }
  return lines;
}

// Logged once, with long digit strings masked, so a payment type that shows up wrong
// can be checked against what Bybit really sent
function logTermOnce(term) {
  if (loggedKeys.has('payment term')) return;
  loggedKeys.add('payment term');
  try {
    const masked = JSON.stringify(term).replace(/\d(?=\d{3})/g, 'x');
    console.log(`[orderAlerts] payment term as sent by Bybit (digits masked): ${masked.slice(0, 1500)}`);
  } catch (_) {}
}

async function sendCard(text, replyMarkup, deleteAfterMs = 0) {
  const options = { parse_mode: 'HTML', disable_web_page_preview: true };
  if (replyMarkup) options.reply_markup = replyMarkup;
  for (let i = 1; i <= 3; i++) {
    const msg = await telegram.send(config.telegram.chatId, text, options, deleteAfterMs);
    if (msg) return msg;
    await sleep(2000);
  }
  return null;
}

async function dropCard(map, id, finalStatus) {
  const st = map.get(id);
  map.delete(id);
  if (!st) return;
  const completed = String(finalStatus) === '50';
  // "Not paid" warnings go with the rest only when the order completed; otherwise they stay
  const msgIds = [st.msgId, ...(st.msgIds || []), ...(completed ? st.warnIds || [] : [])].filter(Boolean);
  for (const msgId of msgIds) await telegram.deleteMessage(config.telegram.chatId, msgId);
  if (msgIds.length) console.log(`[orderAlerts] order ${id}: no longer active — Telegram message deleted`);
}

// MARK_PAID=off: something else (e.g. Nomba's P2P manager) handles buy orders. The bot then
// only shows the order: it does not mark it paid and does not pay it, whatever AUTO_PAY says.
const markPaidEnabled = () => String(process.env.MARK_PAID || 'on').trim().toLowerCase() !== 'off';

// ── BUY: mark paid first, then the card, then (AUTO_PAY=on) the payment ──
async function runBuy(order) {
  const id = String(order.id);
  const st = buyState.get(id);
  // A progress message that is deleted together with the card
  const note = async (text) => {
    const msg = await sendCard(text);
    if (msg) st.msgIds.push(msg.message_id);
  };
  try {
    await sleep(waitMs());

    const detail = await withRetry('order info', () => orderInfo(id));
    const handled = markPaidEnabled();
    const open = handled ? ['10'] : ['10', '20']; // someone else may mark it paid before we look
    if (detail && detail.status !== undefined && !open.includes(String(detail.status))) {
      console.log(`[orderAlerts] buy order ${id}: status is now ${detail.status} (not waiting for payment) — nothing to do`);
      st.phase = 'failed';
      return;
    }
    const a = amounts(order, detail);

    let term = chooseTerm(detail);
    if (!term) throw new Error('no payment details from the seller on this order');
    let account = pick(term, ['accountNo', 'accountNumber', 'mobile']);
    const payable = handled && autoPay.enabled() && !config.dryRun; // the seller can be asked
    if (!account && !payable) throw new Error('the seller has no account number on this order');
    if (term.paymentType === undefined || term.paymentType === null || term.id === undefined || term.id === null) {
      throw new Error('the payment method has no id/type to mark paid with');
    }

    const seller = await counterpartyInfo(order, detail);

    if (!handled) {
      const lines = [
        `💰 <b>NEW ORDER · ${num2(a.qty)} ${esc(a.coin)} · ${naira(a.fiat)}</b>`,
        '',
        `<b>Order ID:</b> <code>${esc(id)}</code>`,
        `<b>Amount:</b> ${Math.round(a.fiat).toLocaleString('en-US')} NGN`,
        `<b>Seller:</b> ${esc(seller.name)}`,
        '',
        ...paymentLines(term, detail),
        '',
        String(detail && detail.status) === '20'
          ? 'ℹ️ Already marked as paid on Bybit (not by this bot). Check the money really left before doing anything; do not pay twice.'
          : "ℹ️ The bot did NOT mark this paid or pay it. If Nomba's P2P manager is handling it, do not pay again.",
      ];
      const msg = await sendCard(lines.join('\n'), {
        inline_keyboard: [[{ text: '📋 Copy Bank Number', copy_text: { text: String(autoPay.accountNumberOf(account) || account).slice(0, 256) } }]],
      });
      if (msg) st.msgId = msg.message_id;
      console.log(`[orderAlerts] buy order ${id}: MARK_PAID=off — card only, not marked paid or paid`);
      st.phase = 'sent';
      return;
    }

    if (config.dryRun) {
      if (autoPay.enabled()) {
        const r = await autoPay.pay({ orderId: id, detail, term, dryRun: true });
        console.log(`[autoPay] buy order ${id}: ${r.state} — ${r.reason || ''}`);
      }
      console.log(`[orderAlerts] DRY_RUN — would mark buy order ${id} as paid (${naira(a.fiat)}) and send the card`);
      st.phase = 'failed';
      return;
    }

    // Auto pay: the details are checked first, so an order is not marked paid while the
    // seller still has to correct them
    let approved;
    if (autoPay.enabled()) {
      const r = await sellerDetails.collect({
        order,
        detail,
        term,
        onAsk: (need) =>
          note(`💬 Order <code>${esc(id)}</code>: ${need === 'name' ? 'account name does not match' : `${need === 'bank' ? 'bank name' : 'account number'} problem`} — I asked the seller in the Bybit chat. Not marked paid yet. Do not pay by hand.`),
      });
      if (r.gone) {
        console.log(`[orderAlerts] buy order ${id}: no longer waiting for payment — nothing sent`);
        for (const msgId of st.msgIds) await telegram.deleteMessage(config.telegram.chatId, msgId);
        st.msgIds = [];
        st.phase = 'sent';
        return;
      }
      if (r.gaveUp) {
        const proceed = Boolean(r.mismatch);
        if (proceed) autoPay.saveRetry(id, { detail, term, approved: r.mismatch, unmarked: true });
        const hint = proceed
          ? `\n\n▶️ Proceed marks it paid and sends the money to <b>${esc(r.mismatch.accountName)}</b> at ${esc(r.mismatch.bank.name)} anyway.`
          : '';
        await sendWarning(
          id,
          `🚨 <b>NOT paid and NOT marked paid — handle it on Bybit</b>\nOrder <code>${esc(id)}</code> · ${naira(a.fiat)}\nReason: ${esc(r.reason || 'the seller sent no usable details')}${hint}`,
          proceed
        );
        st.phase = 'sent';
        return;
      }
      if (!r.passThrough) {
        term = r.term;
        approved = r.approved;
        account = term.accountNo;
      }
      if (!account) throw new Error('the seller has no account number on this order');
    }

    // Mark as paid FIRST. If this fails, no normal message goes out and nothing is paid.
    await withRetry('mark paid', () =>
      p2pPost('/v5/p2p/order/pay', {
        orderId: id,
        paymentType: String(term.paymentType),
        paymentId: String(term.id),
      })
    );
    console.log(`[orderAlerts] buy order ${id}: marked as paid`);
    if (autoPay.enabled()) autoPay.holdUnpaid(id);

    logTermOnce(term);
    logKeysOnce('order info', detail);
    const auto = autoPay.enabled();
    const lines = [
      `💰 <b>NEW ORDER · ${num2(a.qty)} ${esc(a.coin)} · ${naira(a.fiat)} - SEND PAYMENT TO SELLER</b>`,
      '',
      `<b>Order ID:</b> <code>${esc(id)}</code>`,
      `<b>Amount:</b> ${Math.round(a.fiat).toLocaleString('en-US')} NGN`,
      `<b>Seller:</b> ${esc(seller.name)}`,
      `<b>Completion Rate:</b> ${esc(seller.completion)}`,
      `<b>Rating:</b> ${esc(seller.rating)} ⭐`,
      `<b>Avg Release Time:</b> ${esc(seller.release)}`,
      '',
      ...paymentLines(term, detail),
      '',
      auto ? '⚙️ The bot is paying this now. Do not pay by hand.' : '⚠️ Send payment to the Bank account above.',
    ];
    account = autoPay.accountNumberOf(account) || account; // copy the number only
    const msg = await sendCard(lines.join('\n'), {
      inline_keyboard: [[{ text: '📋 Copy Bank Number', copy_text: { text: String(account).slice(0, 256) } }]],
    });
    if (msg) st.msgId = msg.message_id;
    else console.error(`[orderAlerts] buy order ${id} IS marked as paid but the Telegram message could not be sent`);

    if (auto) await runPayment(id, detail, term, note, approved);
    st.phase = 'sent';
  } catch (err) {
    st.phase = 'failed';
    console.error(`[orderAlerts] buy order ${id}: ${markPaidEnabled() ? 'could not mark as paid' : 'could not show the order'} — ${err.message}`);
    let heading = '';
    try {
      const a = amounts(order, null);
      heading = `${num2(a.qty)} ${a.coin} · ${naira(a.fiat)}`;
    } catch (_) {}
    await sendCard(
      `⚠️⚠️ <b>${markPaidEnabled() ? "Couldn't mark as paid" : "Couldn't read a new buy order"}</b> ⚠️⚠️\n` +
        `Order <code>${esc(id)}</code>${heading ? ' · ' + esc(heading) : ''}\n` +
        `Reason: ${esc(err.message)}\n` +
        `Open the order on Bybit and handle it manually.`
    );
  }
}

// Buttons under a "not paid" warning, side by side
const warningButtons = (id, proceed) => ({
  inline_keyboard: [[
    ...(proceed ? [{ text: '▶️ Proceed', callback_data: `proceed:${id}` }] : []),
    { text: "✅ I've paid", callback_data: `paid:${id}` },
  ]],
});

async function sendWarning(id, text, proceed = false) {
  const msg = await sendCard(text, warningButtons(id, proceed));
  const st = buyState.get(id);
  if (msg && st) (st.warnIds = st.warnIds || []).push(msg.message_id);
}

// The order is already marked as paid here, so every failure must be loud
async function runPayment(id, detail, term, note, approved) {
  let r;
  try {
    r = await autoPay.pay({
      orderId: id,
      detail,
      term,
      approved,
      onStep: (step, info) =>
        step === 'verifying'
          ? note('🔄 Verifying account with Nomba...')
          : note(`✅ Account verified, initiating transfer of ${naira(info.amount)} now...`),
      onPending: () => note('⏳ Transfer processing, waiting for Nomba to confirm. Do NOT pay by hand.'),
    });
  } catch (err) {
    r = { state: 'UNKNOWN', reason: err.message, ref: `bybit-${id}`, amount: Number(detail.amount) };
  }
  console.log(`[autoPay] buy order ${id}: ${r.state}${r.reason ? ' — ' + r.reason : ''}`);

  if (r.state === 'PAID') {
    await note(`✅ Transfer of ${naira(r.amount)} successful. Order marked as paid.`);
    return;
  }
  const title =
    r.state === 'NOT_SENT'
      ? '🚨 <b>MARKED AS PAID BUT NOT PAID — pay this now by hand</b>'
      : '🚨 <b>CHECK NOMBA BEFORE PAYING — the money may have gone</b>';
  const proceed = r.state === 'NOT_SENT' && autoPay.canProceed(id);
  const hint = !proceed
    ? ''
    : r.mismatch
      ? `\n\n▶️ Proceed sends it to <b>${esc(r.mismatch.accountName)}</b> at ${esc(r.mismatch.bank.name)} anyway. Do not tap it if you already paid.`
      : '\n\n▶️ Proceed tries the payment again. Do not tap it if you already paid.';
  await sendWarning(
    id,
    `${title}\nOrder <code>${esc(id)}</code> · ${naira(r.amount)}\nReference: <code>${esc(r.ref)}</code>\nReason: ${esc(r.reason)}${hint}`,
    proceed
  );
}

// Proceed button
async function proceedOrder(orderId) {
  const id = String(orderId);
  const saved = autoPay.takeRetry(id);
  if (!saved) return { ok: false, message: 'Nothing to retry (already tapped, or the bot restarted). Pay by hand.' };
  let d;
  try {
    d = await withRetry('order info', () => orderInfo(id));
  } catch (err) {
    return { ok: false, message: `Could not check the order (${err.message}). Nothing sent; pay by hand.` };
  }
  if (saved.unmarked) {
    // not marked paid yet: do that first
    if (String(d && d.status) !== '10') return { ok: false, message: 'This order is no longer waiting for payment. Nothing sent.' };
    try {
      await withRetry('mark paid', () =>
        p2pPost('/v5/p2p/order/pay', { orderId: id, paymentType: String(saved.term.paymentType), paymentId: String(saved.term.id) })
      );
    } catch (err) {
      return { ok: false, message: `Could not mark it paid (${err.message}). Nothing sent.` };
    }
    autoPay.holdUnpaid(id);
  } else if (String(d && d.status) !== '20') return { ok: false, message: 'This order is no longer waiting for release. Nothing sent.' };
  const note = async (text) => {
    const msg = await sendCard(text);
    const st = buyState.get(id);
    if (msg && st) st.msgIds.push(msg.message_id);
  };
  // Runs on its own: the button tap must be answered quickly
  runPayment(id, saved.detail, saved.term, note, saved.approved).catch((err) => console.error('[autoPay] proceed error:', err.message));
  return { ok: true, message: 'Sending the payment now…' };
}

// After a restart: an order already marked as paid, with auto pay on, gets checked once
async function checkAfterRestart(id) {
  try {
    if (await autoPay.confirmed(id)) return;
  } catch (err) {
    console.log(`[autoPay] buy order ${id}: could not check Nomba (${err.message})`);
  }
  await sendWarning(
    id,
    `⚠️ <b>Check this order</b>\nOrder <code>${esc(id)}</code> is marked as paid, but I found no successful Nomba transfer for it. ` +
      'If you did not pay it by hand, check Nomba and pay the seller.'
  );
}

// Called by the buy watcher with the latest buy orders (every 5 seconds)
function onBuyOrders(items) {
  accountNotice.onOrders(items.map((o) => ({ ...o, side: '0' })));
  if (!enabled()) return;
  const supported = coins.supported();
  const byId = new Map();
  for (const o of items) byId.set(String(o.id), o);

  for (const o of items) {
    if (!supported.includes(o.tokenId)) continue;
    const id = String(o.id);
    if (String(o.status ?? '') === '20' && !buyState.has(id) && markPaidEnabled() && autoPay.enabled() && !config.dryRun) {
      buyState.set(id, { phase: 'sent', msgId: null, msgIds: [] });
      checkAfterRestart(id).catch((err) => console.error('[autoPay] check error:', err.message));
    }
    // MARK_PAID=off: the other system may mark it paid before we ever see it waiting
    const isNew = String(o.status ?? '') === '10' || (!markPaidEnabled() && String(o.status ?? '') === '20');
    if (isNew && !buyState.has(id)) {
      buyState.set(id, { phase: 'waiting', msgId: null, msgIds: [] });
      console.log(`[orderAlerts] buy order ${id} detected — ${markPaidEnabled() ? 'marking paid' : 'showing it'} in ${waitMs() / 1000}s`);
      runBuy(o).catch((err) => console.error('[orderAlerts] buy flow error:', err.message));
    }
  }

  for (const [id, st] of [...buyState.entries()]) {
    if (st.phase === 'waiting') continue;
    const o = byId.get(id);
    if (o && ACTIVE.has(String(o.status ?? ''))) continue;
    // Not in the latest list, or finished: delete the message
    if (!o) {
      // an order missing from the list may just be older than the page: check it directly
      orderInfo(id)
        .then((d) => {
          if (d && d.status !== undefined && ACTIVE.has(String(d.status))) return;
          return dropCard(buyState, id, d && d.status);
        })
        .catch(() => {});
    } else {
      dropCard(buyState, id, o.status).catch(() => {});
    }
  }
}

// ── SELL: card with a Release Coin button ─────────────────
async function runSell(order) {
  const id = String(order.id);
  const st = sellState.get(id);
  try {
    await sleep(waitMs());

    const detail = await withRetry('order info', () => orderInfo(id));
    if (detail && detail.status !== undefined && !['10', '20'].includes(String(detail.status))) {
      console.log(`[orderAlerts] sell order ${id}: status is now ${detail.status} — no card needed`);
      sellState.delete(id);
      return;
    }
    const a = amounts(order, detail);
    const buyer = await counterpartyInfo(order, detail);
    const status = String((detail && detail.status) ?? order.status ?? '');

    const lines = [
      `🔴 <b>SELL ORDER · ${num2(a.qty)} ${esc(a.coin)} · ${naira(a.fiat)}</b>`,
      '',
      '<b>Order</b>',
      `ID: <code>${esc(id)}</code>`,
      `Price: ₦${Number(a.price).toLocaleString('en-US', { maximumFractionDigits: 2 })}`,
      `Amount: ${naira(a.fiat)} (${num2(a.qty)} ${esc(a.coin)})`,
      `Status: ${status === '20' ? 'buyer marked it paid' : 'waiting for the buyer to pay'}`,
      '',
      '<b>Buyer</b>',
      `Username: ${esc(buyer.name)}`,
      `Completion rate: ${esc(buyer.completion)}`,
      `Rating: ${esc(buyer.rating)}`,
      `Avg release time: ${esc(buyer.release)}`,
    ];
    const msg = await sendCard(lines.join('\n'), {
      inline_keyboard: [[{ text: 'Release Coin', callback_data: `release:${id}` }]],
    });
    st.phase = 'sent';
    if (msg) st.msgId = msg.message_id;
  } catch (err) {
    console.error(`[orderAlerts] sell order ${id}: card failed — ${err.message}`);
    sellState.delete(id); // try again on the next poll
  }
}

async function pollSell() {
  if (!enabled() || pollSell.running) return;
  pollSell.running = true;
  try {
    const res = await withRetry('getMyOrders(sell)', () =>
      scheduleP2P(() => client.getMyOrders({ side: '1', page: '1', size: '20' }))
    );
    const code = res && (res.ret_code ?? res.retCode);
    if (code !== undefined && code !== 0) throw new Error(`${res.ret_msg ?? res.retMsg ?? 'error'} (ErrCode: ${code})`);
    const items = (res.result || res).items || [];
    accountNotice.onOrders(items.map((o) => ({ ...o, side: '1' })));
    const supported = coins.supported();
    const byId = new Map();
    for (const o of items) byId.set(String(o.id), o);

    for (const o of items) {
      if (!supported.includes(o.tokenId)) continue;
      const id = String(o.id);
      const status = String(o.status ?? '');
      if ((status === '10' || status === '20') && !sellState.has(id)) {
        sellState.set(id, { phase: 'waiting', msgId: null });
        console.log(`[orderAlerts] sell order ${id} detected — card in ${waitMs() / 1000}s`);
        runSell(o).catch((err) => console.error('[orderAlerts] sell flow error:', err.message));
      }
    }

    for (const [id, st] of [...sellState.entries()]) {
      if (st.phase === 'waiting') continue;
      const o = byId.get(id);
      if (o && ACTIVE.has(String(o.status ?? ''))) continue;
      if (!o) {
        try {
          const d = await orderInfo(id);
          if (d && d.status !== undefined && ACTIVE.has(String(d.status))) continue;
        } catch (_) {
          continue; // could not check: keep the message
        }
      }
      await dropCard(sellState, id);
    }
  } catch (err) {
    console.log('[orderAlerts] sell poll error:', err.message);
  } finally {
    pollSell.running = false;
  }
}

// Release Coin button
async function releaseOrder(orderId) {
  const id = String(orderId);
  if (releasing.has(id)) return { ok: false, message: 'Release already in progress' };
  releasing.add(id);
  try {
    const d = await withRetry('order info', () => orderInfo(id));
    if (d && d.side !== undefined && String(d.side) !== '1') {
      return { ok: false, message: 'This is not a sell order — nothing released' };
    }
    const status = Number(d && d.status);
    if (status === 50) return { ok: true, message: 'Already released ✅' };
    if (status === 10) return { ok: false, message: 'The buyer has not marked it paid yet' };
    if (status !== 20) return { ok: false, message: `Order status ${status} — cannot release` };
    if (config.dryRun) return { ok: false, message: 'DRY_RUN — nothing released' };

    await withRetry('release', () => p2pPost('/v5/p2p/order/finish', { orderId: id }));
    console.log(`[orderAlerts] sell order ${id}: coin released from Telegram`);
    return { ok: true, message: 'Coin released ✅' };
  } catch (err) {
    console.error(`[orderAlerts] sell order ${id}: release failed — ${err.message}`);
    return { ok: false, message: `Release failed: ${err.message}` };
  } finally {
    releasing.delete(id);
  }
}

let timer = null;
function start() {
  if (timer) return;
  if (!enabled()) {
    console.log('[orderAlerts] order cards are off (ORDER_ALERTS=off)');
    return;
  }
  console.log(`[orderAlerts] order cards on: sell poll every ${sellPollMs() / 1000}s, buy orders via the buy watcher, card after ${waitMs() / 1000}s`);
  pollSell().catch(() => {});
  timer = setInterval(() => pollSell().catch(() => {}), sellPollMs());
}

function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = { start, stop, onBuyOrders, pollSell, releaseOrder, proceedOrder };
