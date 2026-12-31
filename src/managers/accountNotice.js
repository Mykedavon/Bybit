// src/managers/accountNotice.js
// Tells every customer (buy and sell orders) about the move to the business account.
//   Notice 1: while the trade is open.   Notice 2: after the order is completed.
// ACCOUNT_NOTICE=off turns it off. ACCOUNT_NOTICE_1 / ACCOUNT_NOTICE_2 change the texts.
// Sent once per order: the chat itself is checked, so a restart does not repeat them.

const messaging = require('./buyerMessaging');
const coins = require('../coins');

const DEFAULT_1 =
  'Hello! Just a quick reminder: from 1st January 2027 I will be trading on my verified business account, "Davox Hub".';
const DEFAULT_2 =
  'If you see "Davox Hub" showing few or zero trades with you, it is still me (Davox), just on my new business account. ' +
  'If you enjoy my service, you can trade with me there. Thank you!';

const text = (n) =>
  String(process.env[`ACCOUNT_NOTICE_${n}`] || '').trim() || (n === 1 ? DEFAULT_1 : DEFAULT_2);
const enabled = () => String(process.env.ACCOUNT_NOTICE || 'on').trim().toLowerCase() !== 'off';
// Sell orders: wait until the "online + account" message has gone out first
const delayMs = (side) => (side === '1' ? 40 : 10) * 1000;

const active = new Map(); // orderId -> when first seen open
const done = new Set(); // "orderId:n"
const busy = new Set();
const fails = new Map();

async function send(order, n) {
  const key = `${order.id}:${n}`;
  if (done.has(key) || busy.has(key)) return;
  busy.add(key);
  try {
    if (!(await messaging.chatHasText(order, text(n)))) {
      if (await messaging.sendChatText(order, text(n), `account_notice_${n}`)) {
        console.log(`[notice] order ${order.id}: business account message ${n} sent`);
      }
    }
    done.add(key);
  } catch (err) {
    const count = (fails.get(key) || 0) + 1;
    fails.set(key, count);
    if (count >= 3) done.add(key);
    console.log(`[notice] order ${order.id}: message ${n} failed (${err.message})`);
  } finally {
    busy.delete(key);
  }
}

// Fed with the order lists the bot already reads (no extra order calls)
function onOrders(items) {
  if (!enabled() || messaging.mode() === 'off') return;
  const supported = coins.supported();
  for (const o of items) {
    if (!supported.includes(o.tokenId)) continue;
    const id = String(o.id);
    const status = String(o.status ?? '');
    if (status === '10' || status === '20') {
      if (!active.has(id)) active.set(id, Date.now());
      if (Date.now() - active.get(id) >= delayMs(String(o.side))) send(o, 1);
    } else if (status === '50' && active.has(id)) {
      // only orders seen open by this process, so old history is never messaged
      send(o, 2);
    }
  }
}

const texts = () => (enabled() ? [text(1), text(2)] : []);

module.exports = { onOrders, texts };
