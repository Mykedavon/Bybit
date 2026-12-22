// src/managers/postPaymentSilence.js
// Post-payment silence: the buyer marked a SELL order as paid but you have not released.
// - Applies to every sell order, any amount.
// - The countdown starts when the bot first sees the order as "paid, waiting for release".
// - After POST_PAY_SILENCE_MINUTES (default 10) still unreleased, it sends 3 chat messages:
//     1. "Hello, I tried to release your coin but I could not. I'm sorry."
//     2. "Is it that you paid a third party, or you did not pay at all?"
//     3. "Here is my phone number: <PHONE_NUMBER>. Call me to attend to you manually."
// - Then it stops. No reminders after that.
// - PHONE_NUMBER lives in the env (editable). Message texts can be changed with
//   POST_PAY_MSG_1 / _2 / _3 (in message 3, {PHONE} is replaced by PHONE_NUMBER).
// - Follows BUYER_MESSAGING: "off" = nothing, "dry" = log only.
// - "Already sent" is stored in SQLite and also checked against the chat itself.

const { client } = require('../bybit/client');
const config = require('../config');
const { scheduleP2P } = require('../bybit/p2pRaw');
const db = require('../db');
const messaging = require('./buyerMessaging');

const envNum = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};
const envStr = (name, fallback) => {
  const raw = process.env[name];
  return raw === undefined || String(raw).trim() === '' ? fallback : String(raw).trim();
};

const silenceMs = () => envNum('POST_PAY_SILENCE_MINUTES', 10) * 60 * 1000;
const pollMs = () => Math.max(0.5, envNum('POST_PAY_POLL_SECONDS', 15)) * 1000;
const gapMs = () => envNum('POST_PAY_GAP_SECONDS', 3) * 1000;
const phone = () => envStr('PHONE_NUMBER', '');

function messages() {
  const p = phone();
  const list = [
    envStr('POST_PAY_MSG_1', "Hello, I tried to release your coin but I could not. I'm sorry."),
    envStr('POST_PAY_MSG_2', 'Is it that you paid a third party, or you did not pay at all?'),
  ];
  if (p) {
    list.push(
      envStr('POST_PAY_MSG_3', 'Here is my phone number: {PHONE}. Call me to attend to you manually.').replace(/\{PHONE\}/g, p)
    );
  }
  return list;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seenAt = new Map();     // orderId -> when it was first seen as paid
const finished = new Set();   // orderId -> all messages sent (or dry-run logged)
const working = new Set();
let timer = null;
let polling = false;
let warnedPhone = false;

async function sendAll(order, id) {
  if (working.has(id)) return;
  working.add(id);
  try {
    const texts = messages();

    // Already sent before a restart / database wipe? Look at the chat itself.
    if (!db.getFlag(id, 'silence_msg_1')) {
      try {
        if (await messaging.chatHasText(order, texts[0])) {
          texts.forEach((_, i) => db.setFlag(id, `silence_msg_${i + 1}`));
          finished.add(id);
          console.log(`[silence] order ${id}: the messages are already in the chat — nothing to send`);
          return;
        }
      } catch (_) {
        // could not read the chat: carry on, the flags below still prevent repeats
      }
    }

    console.log(
      `[silence] order ${id} (${messaging.orderFiat(order) ? '₦' + Math.round(messaging.orderFiat(order)).toLocaleString('en-US') : 'amount n/a'}): ` +
        `paid ${Math.round((Date.now() - seenAt.get(id)) / 60000)} min ago and still not released → sending ${texts.length} messages`
    );

    for (let i = 0; i < texts.length; i++) {
      const kind = `silence_msg_${i + 1}`;
      if (db.getFlag(id, kind)) continue;
      const sent = await messaging.sendChatText(order, texts[i], `silence${i + 1}`);
      if (sent) {
        db.setFlag(id, kind);
        console.log(`[silence] order ${id}: message ${i + 1}/${texts.length} sent`);
        if (i < texts.length - 1) await sleep(gapMs());
      } else {
        break; // dry mode: logged by the messaging module, nothing sent
      }
    }
    finished.add(id);
  } catch (err) {
    console.error(`[silence] order ${id}: sending failed (${err.message}) — will try again on the next check`);
  } finally {
    working.delete(id);
  }
}

async function poll() {
  if (polling || messaging.mode() === 'off') return;
  polling = true;

  try {
    const raw = await scheduleP2P(() =>
      client.getMyOrders({
        side: '1', // 1 = sell orders
        status: '20', // 20 = buyer paid, waiting for you to release
        page: '1',
        size: '30',
      })
    );
    const code = raw && (raw.ret_code ?? raw.retCode);
    if (code !== undefined && code !== 0) {
      throw new Error(`${raw.ret_msg ?? raw.retMsg ?? 'error'} (ErrCode: ${code})`);
    }

    const orders = ((raw.result || raw).items || []).filter((o) => require('../coins').supported().includes(o.tokenId));
    const now = Date.now();
    const present = new Set();

    for (const order of orders) {
      const id = String(order.id);
      present.add(id);

      if (!seenAt.has(id)) {
        // The first-seen time is stored, so a restart does not restart the countdown
        const saved = db.getFlag(id, 'paid_seen');
        seenAt.set(id, saved || now);
        if (!saved) db.setFlag(id, 'paid_seen', now);
        console.log(
          `[silence] order ${id}: buyer marked it paid — countdown ${Math.round(silenceMs() / 60000)} min ` +
            `(messages go out only if you have not released by then)`
        );
      }

      if (finished.has(id)) continue;
      if (now - seenAt.get(id) < silenceMs()) continue;
      await sendAll(order, id);
    }

    // Released or closed orders: forget them
    for (const id of [...seenAt.keys()]) {
      if (!present.has(id)) {
        seenAt.delete(id);
        finished.delete(id);
        console.log(`[silence] order ${id}: no longer waiting for release — countdown stopped`);
      }
    }
  } catch (err) {
    console.log('[silence] poll error:', err.message);
  } finally {
    polling = false;
  }
}

function start() {
  if (timer) return;
  if (messaging.mode() === 'off') {
    console.log('[silence] post-payment messages are off (BUYER_MESSAGING=off)');
    return;
  }
  if (!phone() && !warnedPhone) {
    warnedPhone = true;
    console.log('[silence] WARNING: PHONE_NUMBER is not set in the env — message 3 (your phone number) will be skipped');
  }
  console.log(
    `[silence] post-payment messages on: check every ${pollMs() / 1000}s, ` +
      `send after ${Math.round(silenceMs() / 60000)} min unreleased, then stop`
  );
  poll().catch(() => {});
  timer = setInterval(() => poll().catch(() => {}), pollMs());
}

function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = { start, stop, poll };
