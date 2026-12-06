// src/managers/buyerMessaging.js
// Chat messages for SELL orders (you sell USDC, the buyer pays you).
// Uses Bybit's current chat API (session id -> send_v1 / listpage_v1).
// BUYER_MESSAGING: "on" (default) | "dry" (log only) | "off"
//
// What happens when a new sell order is detected:
//
//   Below SELL_BIG_ORDER_NGN (default ₦50,000)
//     wait 25s -> send "online + account" message.
//     If the buyer asks hello / are you there / active / online before that,
//     the message goes out immediately.
//
//   ₦50,000 and above
//     3 Kuda warnings right away, 5s apart -> wait 25s -> send "online + account".
//     If the buyer asks hello / active / online at any point, the 3 Kuda warnings
//     are finished first, then the online message goes out immediately.
//
//   Feedback message: only after the buyer confirms payment ("ok", "paying now",
//   "alright", ...) in a message sent AFTER our online message.
//
// Each order runs its own small timeline in the background, so one slow order never
// holds up the others or the repricing cycle.

const { p2pPost } = require('../bybit/p2pRaw');

const mode = () => {
  const v = String(process.env.BUYER_MESSAGING || 'on').trim().toLowerCase();
  return v === 'off' || v === 'dry' ? v : 'on';
};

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

// ── Texts (all editable in the env) ──────────────────────
const KUDA_DEFAULTS = [
  'I do not accept payment from Kuda.',
  'Do not pay me with Kuda.',
  'I will not release if you pay with Kuda.',
];
const kudaMsgs = () =>
  [1, 2, 3].map((n, i) => envStr(`KUDA_MSG_${n}`, KUDA_DEFAULTS[i])).filter(Boolean);
const onlineMsg = () => envStr('SELL_ONLINE_MSG', "I'm online, please proceed to payment");
// The account details text. Falls back to the old BUYER_MSG_2 so nothing is lost.
const accountMsg = () => envStr('SELL_ACCOUNT_MSG', envStr('BUYER_MSG_2', ''));
const onlineFull = () => {
  const acc = accountMsg();
  return acc ? `${onlineMsg()}\n${acc}` : onlineMsg();
};
const feedbackMsg = () => envStr('FEEDBACK_MSG', '');

// ── Timings (seconds) ────────────────────────────────────
const bigOrderNgn = () => envNum('SELL_BIG_ORDER_NGN', 50000);
const kudaGapMs = () => envNum('KUDA_GAP_SECONDS', 5) * 1000;
const onlineDelayMs = () => envNum('ONLINE_DELAY_SECONDS', 25) * 1000;
const watchMs = () => Math.max(0.2, envNum('CHAT_WATCH_SECONDS', 3)) * 1000;
// If the order has not been seen waiting-for-payment for this long, it was paid/cancelled
const ORDER_GONE_MS = 60 * 1000;

// Read the buyer's chat for a reply at most this often, per order
const REPLY_CHECK_MS = envNum('REPLY_CHECK_SECONDS', 20) * 1000;

// ── Words ─────────────────────────────────────────────────
const AFFIRMATION_WORDS = [
  'hold for payment', 'paying now', 'ok', 'okay', 'alright',
  'okay boss', 'alright boss', 'sharp', 'no problem', 'on it',
];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const AFFIRMATION_RE = new RegExp(`\\b(${AFFIRMATION_WORDS.map(escapeRe).join('|')})\\b`, 'i');

function isAffirmation(text) {
  return !!text && AFFIRMATION_RE.test(String(text));
}

// "Are you there?" style questions. Editable: PRESENCE_WORDS="hello,hi,active,online,..."
const PRESENCE_DEFAULT = [
  'hello', 'hi', 'hey', 'hallo', 'are you there', 'you there', 'anybody', 'anyone there',
  'still there', 'are you active', 'you active', 'active', 'are you online', 'you online', 'online',
];
function presenceRe() {
  const list = process.env.PRESENCE_WORDS
    ? process.env.PRESENCE_WORDS.split(',').map((w) => w.trim()).filter(Boolean)
    : PRESENCE_DEFAULT;
  return new RegExp(`\\b(${list.map(escapeRe).join('|')})\\b`, 'i');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── State (in memory; chat history is checked too, so restarts are safe) ──
const sessionCache = new Map();   // orderId -> { sessionId, buyerNick }
const workers = new Map();        // orderId -> running timeline
const lastSeen = new Map();       // orderId -> last time it was waiting for payment
const initialDone = new Set();    // online message sent
const onlineSentAt = new Map();   // orderId -> when the online message went out
const asked = new Set();          // buyer asked "are you there"
const gaveUp = new Set();
const failCount = new Map();
const feedbackSent = new Set();
const affirmationDetected = new Set();
const lastReplyCheck = new Map();
const dryLogged = new Set();

// Retry on Bybit rate limit (ErrCode 10006)
async function withRetry(label, fn, attempts = 4) {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      const limited = String(err.message || '').includes('10006');
      if (!limited || i === attempts) throw err;
      console.log(`[buyerMsg] ${label} rate limited, retry ${i}/${attempts - 1} in ${3 * i}s`);
      await sleep(3000 * i);
    }
  }
}

// Order value in naira (fiat amount; falls back to price x coins)
function orderFiat(order) {
  const price = Number(order.price) || 0;
  let qty = Number(order.notifyTokenQuantity);
  let fiat = Number(order.amount);
  if (!Number.isFinite(fiat) || fiat <= 0) {
    fiat = price > 0 && Number.isFinite(qty) && qty > 0 ? price * qty : 0;
  } else if (price > 0 && fiat < price) {
    // "amount" looks like a coin quantity, not naira
    fiat = price * fiat;
  }
  return fiat;
}

const naira = (n) => `₦${Math.round(Number(n) || 0).toLocaleString('en-US')}`;

async function getSession(order) {
  const id = String(order.id);
  if (sessionCache.has(id)) return sessionCache.get(id);

  let maskId = order.targetUserMaskId;
  let nick = order.targetNickName;

  // The order list may not include the counterparty mask id, so ask for the detail
  if (!maskId) {
    const detail = await withRetry('order info', () =>
      p2pPost('/v5/p2p/order/info', { orderId: id })
    );
    maskId = detail.targetUserMaskId;
    nick = nick || detail.targetNickName;
  }
  if (!maskId) throw new Error(`No targetUserMaskId for order ${id}`);

  const s = await withRetry('session id', () =>
    p2pPost('/v5/p2p/chat/session/getSessionId', { userMaskId: maskId })
  );
  const entry = { sessionId: s.sessionId, buyerNick: nick || null };
  sessionCache.set(id, entry);
  return entry;
}

async function readMessages(order) {
  const { sessionId } = await getSession(order);
  const res = await withRetry('read messages', () =>
    p2pPost('/v5/p2p/chat/message/listpage_v1', { lastId: 0, limit: 30, sessionId })
  );

  // A session is per counterparty, so ignore messages from before this order
  const since = Number(order.createDate) || 0;

  return (res.messages || [])
    .map((m) => {
      let content = '';
      try { content = JSON.parse(m.message).content || ''; } catch (_) { content = String(m.message || ''); }
      return {
        nick: m.sendUserNickName,
        content,
        createDate: Number(m.createDate) || 0,
      };
    })
    .filter((m) => !since || m.createDate >= since);
}

// Returns true if actually sent, false in dry mode
async function sendText(order, text, tag) {
  const id = String(order.id);

  if (mode() === 'dry') {
    const key = `${id}:${tag}`;
    if (!dryLogged.has(key)) {
      dryLogged.add(key);
      console.log(`[buyerMsg] DRY would send ${tag} to order ${id}: ${text.slice(0, 60)}`);
    }
    return false;
  }

  const { sessionId } = await getSession(order);
  await withRetry('send message', () =>
    p2pPost('/v5/p2p/chat/message/send_v1', {
      message: text,
      contentType: 'str',
      sessionId,
      orderId: id,
    })
  );
  return true;
}

// Messages we sent ourselves (so they are never mistaken for the buyer's words)
function ownTexts() {
  return new Set([...kudaMsgs(), onlineFull(), onlineMsg(), feedbackMsg()].filter(Boolean));
}

function isOwn(content) {
  const c = String(content || '').trim();
  if (ownTexts().has(c)) return true;
  const online = onlineMsg();
  return online ? c.startsWith(online) : false;
}

// Messages written by the buyer (by nickname when known)
function buyerMessages(messages, session) {
  return messages.filter((m) =>
    session.buyerNick ? m.nick === session.buyerNick : !isOwn(m.content)
  );
}

// Did the buyer ask "hello / are you there / active / online"?
async function buyerAsked(order) {
  const id = String(order.id);
  if (asked.has(id)) return true;
  try {
    const session = await getSession(order);
    const messages = await readMessages(order);
    const hit = buyerMessages(messages, session)
      .map((m) => m.content)
      .find((c) => c && presenceRe().test(String(c)));
    if (hit) {
      asked.add(id);
      console.log(`[buyerMsg] order ${id}: buyer asked "${String(hit).slice(0, 40)}"`);
      return true;
    }
  } catch (_) {
    // a failed read must never stop the timeline
  }
  return false;
}

const stillOpen = (id) => Date.now() - (lastSeen.get(id) || 0) < ORDER_GONE_MS;

// Right before the online message: has the buyer already paid or cancelled?
// Order status 10 = waiting for the buyer to pay. If the check itself fails, we send.
async function stillWaitingForPayment(order) {
  try {
    const detail = await withRetry('order status', () =>
      p2pPost('/v5/p2p/order/info', { orderId: String(order.id) })
    );
    if (detail && detail.status !== undefined && Number(detail.status) !== 10) {
      console.log(`[buyerMsg] order ${order.id}: status is now ${detail.status} (not waiting for payment)`);
      return false;
    }
  } catch (_) {}
  return true;
}

// Wait up to totalMs, reading the buyer's chat every few seconds.
// stopOnAsk=true  -> return as soon as the buyer asks (used before the online message)
// stopOnAsk=false -> keep waiting the full time, just note that the buyer asked
async function waitWatching(order, totalMs, stopOnAsk) {
  const id = String(order.id);
  const end = Date.now() + totalMs;
  while (Date.now() < end) {
    if (!stillOpen(id)) return 'gone';
    if (stopOnAsk && asked.has(id)) return 'asked';
    await sleep(Math.min(watchMs(), Math.max(0, end - Date.now())));
    if (!stillOpen(id)) return 'gone';
    const a = await buyerAsked(order);
    if (a && stopOnAsk) return 'asked';
  }
  return 'timeout';
}

// ── One order, start to finish ───────────────────────────
async function runFlow(order) {
  const id = String(order.id);
  const fiat = orderFiat(order);
  const big = fiat >= bigOrderNgn();
  const kuda = kudaMsgs();

  // Restart safety: see what is already in this order's chat
  let kudaDone = 0;
  try {
    const history = await readMessages(order);
    const session = await getSession(order);
    const ours = history.filter((m) => (session.buyerNick ? m.nick !== session.buyerNick : isOwn(m.content)));
    const online = ours.find((m) => m.content.trim().startsWith(onlineMsg()));
    if (online) {
      initialDone.add(id);
      onlineSentAt.set(id, online.createDate || Date.now());
      console.log(`[buyerMsg] order ${id}: online message already in the chat — nothing to send`);
      return;
    }
    kudaDone = big ? kuda.filter((k) => ours.some((m) => m.content.trim() === k)).length : 0;
  } catch (err) {
    console.log(`[buyerMsg] order ${id}: could not read the chat before starting (${err.message}) — continuing`);
  }

  console.log(
    `[buyerMsg] order ${id} (${naira(fiat)}): ` +
      (big
        ? `${naira(bigOrderNgn())} or more → ${kuda.length} Kuda warnings ${kudaGapMs() / 1000}s apart, then the online message after ${onlineDelayMs() / 1000}s`
        : `under ${naira(bigOrderNgn())} → online message after ${onlineDelayMs() / 1000}s`) +
      ' (sooner if the buyer asks)'
  );

  // 1. Kuda warnings (big orders only)
  if (big) {
    for (let i = kudaDone; i < kuda.length; i++) {
      if (!stillOpen(id)) return abandoned(id);
      await sendText(order, kuda[i], `kuda${i + 1}`);
      console.log(`[buyerMsg] order ${id}: Kuda warning ${i + 1}/${kuda.length} sent`);
      if (i < kuda.length - 1) {
        if ((await waitWatching(order, kudaGapMs(), false)) === 'gone') return abandoned(id);
      }
    }
  }

  // 2. Online message: right away if the buyer asked, otherwise after the delay
  let why;
  if (await buyerAsked(order)) {
    why = 'the buyer asked if you are there';
  } else {
    const r = await waitWatching(order, onlineDelayMs(), true);
    if (r === 'gone') return abandoned(id);
    why = r === 'asked' ? 'the buyer asked if you are there' : `${onlineDelayMs() / 1000}s passed`;
  }

  if (!stillOpen(id) || !(await stillWaitingForPayment(order))) return abandoned(id);
  const sent = await sendText(order, onlineFull(), 'online');
  initialDone.add(id);
  onlineSentAt.set(id, Date.now());
  console.log(
    `[buyerMsg] order ${id}: online message ${sent ? 'sent' : 'DRY (not sent)'} — why: ${why}`
  );
}

function abandoned(id) {
  console.log(`[buyerMsg] order ${id}: no longer waiting for payment — remaining messages stopped`);
}

async function alertTelegram(text) {
  try {
    const tg = require('../telegram/bot');
    const config = require('../config');
    await tg.send(config.telegram.chatId, text);
  } catch (_) {}
}

// Called on every order poll for each order that is waiting for payment.
// It starts the order's timeline once and returns straight away.
async function sendInitialMessages(order) {
  const id = String(order.id);
  lastSeen.set(id, Date.now());

  if (initialDone.has(id)) return { sent: false, reason: 'already_sent' };
  if (gaveUp.has(id)) return { sent: false, reason: 'gave_up' };
  if (workers.has(id)) return { sent: false, reason: 'in_progress' };

  if (!onlineMsg()) {
    if (!dryLogged.has('no_templates')) {
      dryLogged.add('no_templates');
      console.log('[buyerMsg] SELL_ONLINE_MSG is empty — nothing to send');
    }
    return { sent: false, reason: 'no_templates' };
  }

  const run = runFlow(order)
    .catch(async (err) => {
      const n = (failCount.get(id) || 0) + 1;
      failCount.set(id, n);
      console.error(`[buyerMsg] failed for ${id} (attempt ${n}/3):`, err.message);
      if (n >= 3) {
        gaveUp.add(id);
        await alertTelegram(
          `⚠️ Could not message the buyer on order ${id}: ${err.message}\nHandle the chat manually on Bybit.`
        );
      }
    })
    .finally(() => {
      // allow a retry on the next poll if it failed before finishing
      workers.delete(id);
    });
  workers.set(id, run);

  return { sent: false, reason: 'in_progress' };
}

// Feedback message: only after the buyer confirms payment, in a message that came
// AFTER our online message (an "ok" to the Kuda warnings does not count).
async function checkBuyerReply(order) {
  const id = String(order.id);
  if (!initialDone.has(id)) return { skipped: 'not_messaged_yet' };
  if (affirmationDetected.has(id)) return { skipped: 'already_affirmed' };

  // Keep API usage low: read the chat at most every REPLY_CHECK_MS per order
  const now = Date.now();
  if (now - (lastReplyCheck.get(id) || 0) < REPLY_CHECK_MS) return { skipped: 'throttled' };
  lastReplyCheck.set(id, now);

  let messages;
  let session;
  try {
    session = await getSession(order);
    messages = await readMessages(order);
  } catch (err) {
    return { ok: false, reason: 'read_failed', error: err.message };
  }

  const since = onlineSentAt.get(id) || 0;
  const buyerSaid = buyerMessages(messages, session)
    .filter((m) => !since || m.createDate >= since)
    .map((m) => m.content)
    .filter(Boolean);

  const hit = buyerSaid.find(isAffirmation);
  if (!hit) return { ok: true, affirmed: false };

  affirmationDetected.add(id);

  if (feedbackMsg() && !feedbackSent.has(id)) {
    try {
      const sent = await sendText(order, feedbackMsg(), 'feedback');
      if (sent) {
        feedbackSent.add(id);
        console.log(`[buyerMsg] order ${id}: buyer confirmed payment ("${String(hit).slice(0, 30)}") → feedback message sent`);
      }
    } catch (err) {
      affirmationDetected.delete(id); // try again next check
      return { ok: false, affirmed: true, reason: 'feedback_failed', error: err.message };
    }
  }
  return { ok: true, affirmed: true, matchedText: hit };
}

// Used by the post-payment module
async function sendChatText(order, text, tag) {
  return sendText(order, text, tag);
}

async function chatHasText(order, text) {
  const messages = await readMessages(order);
  const t = String(text).trim();
  return messages.some((m) => m.content.trim() === t);
}

module.exports = {
  mode,
  isAffirmation,
  orderFiat,
  sendInitialMessages,
  checkBuyerReply,
  sendChatText,
  chatHasText,
};
