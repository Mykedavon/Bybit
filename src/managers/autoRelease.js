// src/managers/autoRelease.js
// SELL orders: releases the coin once the buyer's money is really in your Nomba account.
//
// The buyer has marked the order paid (status 20). A Nomba CREDIT must match it:
//   amount = order amount (or rounded up by at most RELEASE_OVERPAY_MAX_NGN, default 100),
//   received after the order was created, sender name = the buyer's Bybit verified name. Then: ask for the receipt, wait, check again, release.
// The buyer's name may be in the sender name or in the narration/remark.
// No match: ask (the question says why: name mismatch, amount short or nothing received), and
// release once the name the buyer types matches a payment received (third party). A payment
// showing only one name counts when the buyer types a name containing it, exact amount only. THIRD_PARTY_RELEASE=off leaves those to you.
//
// AUTO_RELEASE=on, RELEASE_DELAY_SECONDS (15), RELEASE_NO_MATCH_SECONDS (60),
// RECEIPT_MSG, UNCONFIRMED_MSG, NAME_MISMATCH_MSG

const nomba = require('../nomba/client');
const messaging = require('./buyerMessaging');
const { sameName } = require('./autoPay');
const { p2pPost, scheduleP2P } = require('../bybit/p2pRaw');
const { client } = require('../bybit/client');
const coins = require('../coins');
const config = require('../config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (key, fallback) => {
  const n = Number(process.env[key]);
  return process.env[key] !== undefined && process.env[key] !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
};
const str = (key, fallback) => String(process.env[key] || '').trim() || fallback;

const enabled = () => String(process.env.AUTO_RELEASE || '').trim().toLowerCase() === 'on';
const thirdPartyRelease = () => String(process.env.THIRD_PARTY_RELEASE || '').trim().toLowerCase() !== 'off';
const receiptMsg = () => str('RECEIPT_MSG', 'I have received your payment. Please drop your payment receipt before I release.');
const unconfirmedMsg = () => str('UNCONFIRMED_MSG', 'I have not received your payment yet. Which name will I see on the account you sent it from?');
const mismatchMsg = () =>
  str('NAME_MISMATCH_MSG', 'Name mismatch: the payment I can see is not in your Bybit verified name. Which name will I see on the account?');
const shortMsg = (got, amount) =>
  `The amount is short: I received ${naira(got)} but the order is ${naira(amount)}. Please send the balance of ${naira(Math.round((amount - got) * 100) / 100)}.`;
const texts = () => [receiptMsg(), unconfirmedMsg(), mismatchMsg()];
const overpayMax = () => num('RELEASE_OVERPAY_MAX_NGN', 100);

const GAP_SLACK_MS = 60000; // clock difference between Bybit and Nomba
const WINDOW_MS = 2 * 60 * 60 * 1000;

const states = new Map(); // orderId -> state
const used = new Set(); // Nomba transaction ids already counted for a release
const releasedByUs = new Set();
const held = new Set();
const hold = (orderId) => held.add(String(orderId));

const messages = new Map(); // orderId -> Telegram message ids, removed when the order closes
const RELEASED_NOTE_MS = 3 * 60 * 1000;

async function tg(orderId, text, buttons, deleteAfterMs = 0) {
  try {
    const options = { parse_mode: 'HTML' };
    if (buttons) options.reply_markup = { inline_keyboard: [buttons] };
    const msg = await require('../telegram/bot').send(config.telegram.chatId, text, options, deleteAfterMs);
    if (msg && !deleteAfterMs) messages.set(orderId, [...(messages.get(orderId) || []), msg.message_id]);
  } catch (err) {
    console.log(`[autoRelease] telegram failed: ${err.message}`);
  }
}
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const naira = (n) => `₦${Number(n).toLocaleString('en-US')}`;
const releaseButton = (id) => ({ text: 'Release Coin', callback_data: `release:${id}` });
const holdButton = (id) => ({ text: '⛔ Hold', callback_data: `hold:${id}` });

const orderInfo = (id) => p2pPost('/v5/p2p/order/info', { orderId: String(id) });

// The buyer's Bybit verified name
async function buyerName(detail, id) {
  if (detail.buyerRealName) return detail.buyerRealName;
  if (!detail.targetUserId) return '';
  const info = await p2pPost('/v5/p2p/user/order/personal/info', { originalUid: String(detail.targetUserId), orderId: String(id) });
  return (info && info.realName) || '';
}

const senderOf = (t) => t.senderName || t.ktaSenderName || '';
const timeOf = (t) => Date.parse(t.timeCreated) || 0;

// Bank words that are not part of anyone's name, so they never make a match
const NOT_NAMES = /\b(bank|limited|ltd|plc|mfb|microfinance|transfer|from|to|of|the|via|payment)\b/gi;
const names = (a, b) => sameName(String(a || '').replace(NOT_NAMES, ' '), String(b || '').replace(NOT_NAMES, ' '));
// The Bybit name is in the sender name, or in the narration/remark
const isFrom = (t, name) => names(senderOf(t), name) || names(t.narration, name);

const moneyIn = (t) => String(t.entryType).toUpperCase() === 'CREDIT' && String(t.status).toUpperCase() === 'SUCCESS';
const exact = (t, amount) => Math.abs(Number(t.amount) - amount) < 0.5;

// Money in, successful, the order amount (or a little over), after the order began
function creditsFor(list, amount, since) {
  return list.filter(
    (t) =>
      moneyIn(t) &&
      Number(t.amount) - amount > -0.5 &&
      Number(t.amount) - amount <= overpayMax() + 0.001 &&
      timeOf(t) >= since - GAP_SLACK_MS
  );
}

// Other sell orders of the same buyer and amount: one payment must never release two orders.
// -> { since: start of the oldest of them, releasedCount }
async function siblings(id, amount, name, created) {
  const res = await scheduleP2P(() => client.getMyOrders({ side: '1', page: '1', size: '30' }));
  const code = res && (res.ret_code ?? res.retCode);
  if (code !== undefined && code !== 0) throw new Error(`getMyOrders failed (${code})`);
  let since = created;
  let releasedCount = 0;
  for (const o of (res.result || res).items || []) {
    const other = String(o.id);
    const at = Number(o.createDate) || 0;
    if (other === id || String(o.status) === '40' || Math.abs(at - created) > WINDOW_MS) continue;
    // orders close enough in value that one payment could be counted for either
    if (Math.abs(messaging.orderFiat(o) - amount) > overpayMax() + 0.5) continue;
    const d = await orderInfo(other);
    if (!sameName(await buyerName(d, other), name)) continue;
    since = Math.min(since, at);
    if (String(o.status) === '50' || releasedByUs.has(other)) releasedCount += 1;
  }
  return { since, releasedCount };
}

// The payment that proves this order, or null
async function findPayment(s) {
  const list = await nomba.transactions(50);
  const sib = await siblings(s.id, s.amount, s.name, s.created);
  const all = creditsFor(list, s.amount, sib.since).filter((t) => isFrom(t, s.name));
  const fresh = creditsFor(list, s.amount, s.created).filter((t) => isFrom(t, s.name) && !used.has(t.id));
  // closest to the order amount first, then the oldest (the list is newest first)
  const best = [...fresh].reverse().sort((a, b) => Number(a.amount) - Number(b.amount))[0];
  return { list, sib, tx: all.length > sib.releasedCount && best ? best : null };
}

// Says in the log why nothing matched yet (only when that changes)
function explainMiss(s, list) {
  const recent = list.filter((t) => String(t.entryType).toUpperCase() === 'CREDIT' && timeOf(t) >= s.created - 30 * 60000);
  const seen = recent.slice(0, 6).map(
    (t) =>
      `${naira(t.amount)} ${t.type} ${t.status} from "${senderOf(t)}" at ${t.timeCreated}` +
      `${isFrom(t, s.name) ? ' (name matches)' : ' (name differs)'}`
  );
  const newest = list.reduce((m, t) => (timeOf(t) > timeOf({ timeCreated: m }) ? t.timeCreated : m), '');
  const why =
    `buyer "${s.name}", order opened ${new Date(s.created).toISOString()}; ` +
    (seen.length ? `money in since then: ${seen.join(' | ')}` : `no money in among ${list.length} Nomba records (newest ${newest || 'none'})`);
  if (why === s.why) return;
  s.why = why;
  console.log(`[autoRelease] order ${s.id}: no match — ${why}`);
}

// Same amount, but not in the buyer's name (and not another waiting buyer's payment)
function strangers(s, list) {
  const others = [...states.values()].filter((o) => o.id !== s.id).map((o) => o.name);
  return creditsFor(list, s.amount, s.created).filter(
    (t) => !used.has(t.id) && !isFrom(t, s.name) && !others.some((name) => isFrom(t, name))
  );
}

const words = (s) => String(s || '').replace(NOT_NAMES, ' ').toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 1);

// A payment that shows only one name ("OLUWASEUN") can never share two words with anything,
// so it counts when the buyer's message contains that name and the amount is exact
function oneNameMatch(t, text, amount) {
  const sender = words(senderOf(t));
  return sender.length === 1 && sender[0].length >= 4 && exact(t, amount) && words(text).includes(sender[0]);
}

// The one the buyer named in the chat
async function thirdParty(s, found) {
  if (!found.length) return null;
  const said = (await messaging.readMessages(s.order))
    .filter((m) => (s.nick ? m.nick === s.nick : !texts().includes(m.content.trim())))
    .map((m) => m.content);
  const hit = found.find((t) => said.some((text) => isFrom(t, text) || oneNameMatch(t, text, s.amount)));
  if (!hit && said.length) {
    const last = String(said[0]).replace(/\d/g, 'x').slice(0, 60);
    if (last !== s.lastReply) {
      s.lastReply = last;
      console.log(`[autoRelease] order ${s.id}: buyer wrote "${last}" — it matches no payment yet`);
    }
  }
  return hit || null;
}

// The buyer's own payment, but less than the order
function shortPayment(s, list) {
  return list.find(
    (t) =>
      moneyIn(t) && !used.has(t.id) && timeOf(t) >= s.created - GAP_SLACK_MS && isFrom(t, s.name) &&
      Number(t.amount) >= s.amount / 2 && s.amount - Number(t.amount) >= 0.5 &&
      ![...states.values()].some((o) => o.id !== s.id && exact(t, o.amount))
  );
}

async function say(order, text, tag) {
  if (await messaging.chatHasText(order, text)) return;
  await messaging.sendChatText(order, text, tag);
}

async function releaseAfterDelay(s, tx) {
  const id = s.id;
  const seconds = num('RELEASE_DELAY_SECONDS', 15);
  await say(s.order, receiptMsg(), 'receipt').catch((e) => console.log(`[autoRelease] order ${id}: ${e.message}`));
  await tg(
    id,
    `✅ <b>Payment found in Nomba</b>\nOrder <code>${esc(id)}</code> · ${naira(s.amount)}\nFrom: ${esc(senderOf(tx))}` +
      `${exact(tx, s.amount) ? '' : `\nReceived: ${naira(tx.amount)}`}\nReleasing in ${seconds}s.`,
    [holdButton(id)]
  );
  await sleep(seconds * 1000);
  if (held.has(id)) return tg(id, `⛔ Order <code>${esc(id)}</code> held. Release it yourself.`, [releaseButton(id)]);

  // Check everything once more right before releasing
  const d = await orderInfo(id);
  if (String(d.status) !== '20') return console.log(`[autoRelease] order ${id}: status is now ${d.status} — not releasing`);
  const again = (await nomba.transactions(50)).find((t) => t.id === tx.id);
  if (!again || String(again.status).toUpperCase() !== 'SUCCESS') {
    return tg(id, `⚠️ Order <code>${esc(id)}</code>: could not re-confirm the payment. Check Nomba.`, [releaseButton(id)]);
  }
  used.add(tx.id);
  const r = await require('./orderAlerts').releaseOrder(id);
  if (r.ok) releasedByUs.add(id);
  else used.delete(tx.id);
  console.log(`[autoRelease] order ${id}: ${r.message}`);
  await tg(
    id,
    r.ok
      ? `🔓 Coin released for order <code>${esc(id)}</code> · ${naira(s.amount)}`
      : `⚠️ Order <code>${esc(id)}</code>: ${esc(r.message)}`,
    r.ok ? null : [releaseButton(id)],
    r.ok ? RELEASED_NOTE_MS : 0
  );
}

async function check(order) {
  const id = String(order.id);
  let s = states.get(id);
  if (!s) {
    const detail = await orderInfo(id);
    const name = await buyerName(detail, id);
    const amount = messaging.orderFiat({ ...order, ...detail });
    s = {
      id, order, name, amount,
      created: Number(detail.createDate || order.createDate) || Date.now(),
      nick: detail.targetNickName || order.targetNickName || null,
      seen: Date.now(), next: 0, asked: false, done: false,
    };
    states.set(id, s);
    console.log(`[autoRelease] order ${id}: marked paid — looking for ${naira(amount)} in Nomba`);
    if (!name || name.includes('*')) {
      s.done = true;
      return tg(id, `⚠️ Order <code>${esc(id)}</code>: I cannot read the buyer's verified name. Check and release by hand.`, [releaseButton(id)]);
    }
  }
  if (s.done || held.has(id) || Date.now() < s.next) return;
  const waited = Date.now() - s.seen;
  s.next = Date.now() + (waited < 3 * 60000 ? 10000 : 30000); // spare the proxy quota

  const { list, sib, tx } = await findPayment(s);
  if (!tx) explainMiss(s, list);
  if (tx) {
    console.log(`[autoRelease] order ${id}: payment found from "${senderOf(tx)}"`);
    s.done = true;
    return releaseAfterDelay(s, tx);
  }
  const found = strangers(s, list);
  const short = shortPayment(s, list);
  // Money is in but does not fit: ask at once. Nothing at all: give it a minute first.
  if (!s.asked && !found.length && !short && waited < num('RELEASE_NO_MATCH_SECONDS', 60) * 1000) return;
  // The question says what is wrong; asked again only if the problem changes
  const kind = short ? 'short' : found.length ? 'name' : 'none';
  if (!s.asked || (kind !== 'none' && kind !== s.asked)) {
    const question = kind === 'short' ? shortMsg(Number(short.amount), s.amount) : kind === 'name' ? mismatchMsg() : unconfirmedMsg();
    await say(order, question, 'unconfirmed');
    s.asked = kind;
    console.log(`[autoRelease] order ${id}: not confirmed (${kind}) — asked the buyer`);
    if (kind !== 'name') {
      await tg(
        id,
        `⚠️ <b>Payment not confirmed</b>\nOrder <code>${esc(id)}</code> · ${naira(s.amount)}\nBuyer: ${esc(s.name)}\n` +
          (kind === 'short'
            ? `Only ${naira(short.amount)} arrived. I asked for the balance; check it arrives, then release.`
            : 'Nothing received yet. I asked which name it was sent from.'),
        kind === 'short' ? [releaseButton(id)] : null
      );
    }
  }
  if (found.length && !s.warned) {
    s.warned = true;
    await tg(
      id,
      `🚨 <b>${naira(s.amount)} arrived under a different name</b>\nOrder <code>${esc(id)}</code>\n` +
        `From: <b>${esc(senderOf(found[0]))}</b>\nBybit buyer: <b>${esc(s.name)}</b>\n` +
        (thirdPartyRelease() ? 'I will release if the buyer types that sender name.' : 'Not released. Tap only if you accept the risk.'),
      [releaseButton(id)]
    );
  }
  const other = await thirdParty(s, found);
  // One payment must never release two of this buyer's orders
  const sameSender = (t) => t.id === other.id || words(senderOf(t)).join(' ') === words(senderOf(other)).join(' ') || names(senderOf(t), senderOf(other));
  const paidFor = other ? creditsFor(list, s.amount, sib.since).filter(sameSender).length : 0;
  if (other && paidFor > sib.releasedCount) {
    s.done = true;
    console.log(`[autoRelease] order ${id}: buyer named the sender "${senderOf(other)}"`);
    if (thirdPartyRelease()) return releaseAfterDelay(s, other);
    return tg(
      id,
      `🚨 <b>Third-party payment</b>\nOrder <code>${esc(id)}</code> · ${naira(s.amount)}\n` +
        `The buyer confirmed the sender <b>${esc(senderOf(other))}</b>. Not released. Tap only if you accept the risk.`,
      [releaseButton(id)]
    );
  }
  if (waited > 30 * 60000) {
    s.done = true;
    return tg(id, `⚠️ Order <code>${esc(id)}</code>: still no matching payment after 30 minutes. I stopped checking.`);
  }
}

// Remove the messages of orders that have closed
async function tidy(open) {
  for (const [id, ids] of [...messages]) {
    if (open.has(id)) continue;
    const d = await orderInfo(id);
    if (!['40', '50'].includes(String(d && d.status))) continue; // e.g. appeal: keep them
    messages.delete(id);
    for (const msgId of ids) await require('../telegram/bot').deleteMessage(config.telegram.chatId, msgId);
  }
}

let timer = null;
let polling = false;

async function poll() {
  if (polling) return;
  polling = true;
  try {
    const res = await scheduleP2P(() => client.getMyOrders({ side: '1', status: '20', page: '1', size: '30' }));
    const code = res && (res.ret_code ?? res.retCode);
    if (code !== undefined && code !== 0) throw new Error(`getMyOrders failed (${code})`);
    const orders = ((res.result || res).items || []).filter((o) => coins.supported().includes(o.tokenId));
    for (const order of orders) { // one at a time, so one payment cannot be counted twice
      try {
        await check(order);
      } catch (err) {
        console.log(`[autoRelease] order ${order.id}: ${err.message}`);
      }
    }
    const open = new Set(orders.map((o) => String(o.id)));
    for (const id of states.keys()) if (!open.has(id)) states.delete(id);
    await tidy(open);
  } catch (err) {
    console.log(`[autoRelease] poll error: ${err.message}`);
  } finally {
    polling = false;
  }
}

function start() {
  if (timer || !enabled()) return;
  if (!nomba.configured()) return console.log('[autoRelease] Nomba keys are missing — off');
  console.log(`[autoRelease] on: release ${num('RELEASE_DELAY_SECONDS', 15)}s after the payment is found in Nomba`);
  timer = setInterval(poll, 5000);
}

module.exports = { start, poll, hold, texts, creditsFor };
