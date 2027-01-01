// src/telegram/bot.js
// All Telegram behavior: mode button, alerts, warnings, reports.
// Message retention rules are handled here.

const { Telegraf, Markup } = require('telegraf');
const config = require('../config');
const db = require('../db');
const coins = require('../coins');

const bot = new Telegraf(config.telegram.botToken || 'MISSING_TOKEN');

bot.catch((err) => {
  console.error('[telegram] handler error:', err.message);
});

// ── Bot mode state ────────────────────────────────────────
// Two separate switches, reset on restart to 'auto' (or to 'manual' with
// SELL_START_MANUAL=on / BUY_START_MANUAL=on):
//   sellModes (one per sell ad, SELL_AD1_START_MANUAL etc. override the start value):
//             'manual' = the bot never changes the PRICE of that ad and never relists it.
//             It still keeps the quantity up to date and still messages buyers.
//   buyMode:  'manual' = online buy ads only get their quantity updated; the price is
//             left alone and nothing is relisted.
const startMode = (name) => (String(process.env[name] || '').trim().toLowerCase() === 'on' ? 'manual' : 'auto');
const SELL_ADS = [1, 2, 3];
const sellModes = Object.fromEntries(SELL_ADS.map((n) => {
  const own = `SELL_AD${n}_START_MANUAL`;
  return [n, startMode(String(process.env[own] || '').trim() ? own : 'SELL_START_MANUAL')];
}));
let buyMode = startMode('BUY_START_MANUAL');
let panelMessageId = null;

// The sell ads that exist (ad 3 is optional)
const sellAdsInUse = () => SELL_ADS.filter((n) => n < 3 || String(config.ads.sellAd3Id || '').trim());
// isSellPriceManual(n) = ad n is manual; isSellPriceManual() = every sell ad is manual
function isSellPriceManual(n) {
  return n ? sellModes[n] === 'manual' : sellAdsInUse().every((i) => sellModes[i] === 'manual');
}
function getMode() { return isSellPriceManual() ? 'manual' : 'auto'; }
function isBuyManual() { return buyMode === 'manual'; }
// Kept for older code that still calls it (index.js). Manual mode no longer stops
// the cycle or the buyer messages, so this always answers false.
function isManual() { return false; }

// ── Message tracking for deletions ────────────────────────
const timers = new Map(); // key -> timeout handle

function scheduleDelete(chatId, messageId, ms) {
  const key = `${chatId}:${messageId}`;
  if (timers.has(key)) clearTimeout(timers.get(key));
  const t = setTimeout(async () => {
    try { await bot.telegram.deleteMessage(chatId, messageId); } catch (_) {}
    timers.delete(key);
  }, ms);
  timers.set(key, t);
}

// Never throws: a Telegram problem must not stop the selling cycle.
async function send(chatId, text, options = {}, deleteAfterMs = 0) {
  try {
    if (!chatId) {
      console.error('[telegram] send skipped: TELEGRAM_CHAT_ID is empty');
      return null;
    }
    const msg = await bot.telegram.sendMessage(chatId, text, options);
    if (deleteAfterMs > 0) scheduleDelete(chatId, msg.message_id, deleteAfterMs);
    return msg;
  } catch (err) {
    console.error('[telegram] send failed:', err.message);
    return null;
  }
}

// Never throws: deletes one message (used when an order is no longer active)
async function deleteMessage(chatId, messageId) {
  try {
    await bot.telegram.deleteMessage(chatId, messageId);
    return true;
  } catch (err) {
    console.error('[telegram] delete failed:', err.message);
    return false;
  }
}

// ── Release Coin button (on the sell order cards) ─────────
bot.action(/^release:(.+)$/, async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  const orderId = ctx.match[1];
  let r;
  try {
    r = await require('../managers/orderAlerts').releaseOrder(orderId);
  } catch (err) {
    r = { ok: false, message: err.message };
  }
  try {
    await ctx.answerCbQuery(String(r.message).slice(0, 190), { show_alert: !r.ok });
  } catch (_) {}
  if (r.ok) {
    try { await ctx.editMessageReplyMarkup(undefined); } catch (_) {}
  }
});

// ── Hold: stop an automatic release that is counting down ──
bot.action(/^hold:(.+)$/, async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  require('../managers/autoRelease').hold(ctx.match[1]);
  try { await ctx.answerCbQuery('Held. It will not be released automatically.'); } catch (_) {}
  try { await ctx.editMessageReplyMarkup(undefined); } catch (_) {}
});

// ── Proceed (pay anyway, under a not-paid warning on a buy order) ──
bot.action(/^proceed:(.+)$/, async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  // Take the buttons away first, so it cannot be tapped twice
  try { await ctx.editMessageReplyMarkup(undefined); } catch (_) {}
  let r;
  try {
    r = await require('../managers/orderAlerts').proceedOrder(ctx.match[1]);
  } catch (err) {
    r = { ok: false, message: err.message };
  }
  try {
    await ctx.answerCbQuery(String(r.message).slice(0, 190), { show_alert: !r.ok });
  } catch (_) {}
});

// ── "I've paid" (under a not-paid warning on a buy order) ──
bot.action(/^paid:(.+)$/, async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  require('../managers/autoPay').paidByHand(ctx.match[1]);
  try {
    await ctx.answerCbQuery('Noted. Release reminders are on for this order.');
  } catch (_) {}
  try { await ctx.editMessageReplyMarkup(undefined); } catch (_) {}
});

// ── Follow state (kept in SQLite, so it survives a restart) ──
// Follow ON  = Ad 2 prices itself ₦0.01 under the ad of ONE named seller.
// Follow OFF = Ad 2 uses the normal rules (the username stays saved).
let followPromptId = null; // the "send me a username" message we are waiting on
let followAwaitingSince = 0;

function followLabel() {
  const f = db.getFollow();
  return f.enabled && f.username ? `Follow: ON 🎯 ${f.username}` : 'Follow: OFF';
}

// ── Mode button panel ─────────────────────────────────────
// Row 1: coin (tap = switch, with a Yes/No check)   Row 2: Sell mode | Buy mode   Row 3: Follow (per coin)
let coinConfirming = false;

// Sell button: true = showing the Ad:1 / Ad:2 / Ad:3 menu
let sellMenu = false;

const modeMark = (n) => (sellModes[n] === 'auto' ? '✅' : '⏸️');

function sellRows(buyLabel) {
  if (sellMenu) {
    return [
      sellAdsInUse().map((n) => Markup.button.callback(`Ad:${n} ${modeMark(n)}`, `sell_ad:${n}`)),
      [Markup.button.callback('❌ Cancel', 'sell_close')],
    ];
  }
  const ads = sellAdsInUse();
  const label = ads.every((n) => sellModes[n] === 'auto')
    ? 'Sell: Auto ✅'
    : isSellPriceManual()
      ? 'Sell: Manual ⏸️'
      : `Sell: ${ads.map((n) => `${n}${modeMark(n)}`).join(' ')}`;
  return [[Markup.button.callback(label, 'sell_menu'), Markup.button.callback(buyLabel, 'toggle_buy_mode')]];
}

// Convert button: null = closed, {} = choosing the coin, {quote} = waiting for Yes/No
let converting = null;

function convertRow() {
  if (!converting) {
    return [
      Markup.button.callback(followLabel(), 'toggle_follow'),
      Markup.button.callback('🔄 Convert', 'convert_open'),
    ];
  }
  const q = converting.quote;
  if (!q) {
    return [
      Markup.button.callback('💵 USDC', 'convert_to:USDC'),
      Markup.button.callback('💲 USDT', 'convert_to:USDT'),
      Markup.button.callback('❌', 'convert_no'),
    ];
  }
  return [
    Markup.button.callback(`✅ ${q.amount} ${q.from} → ${q.to} @ ${q.price}`, 'convert_yes'),
    Markup.button.callback('❌ No', 'convert_no'),
  ];
}

function buildPanel() {
  if (coinConfirming) {
    const to = coins.other();
    return Markup.inlineKeyboard([
      [Markup.button.callback(`Switch to ${to}? ${coins.active()} ads go offline`, 'noop')],
      [
        Markup.button.callback(`✅ Yes, ${to}`, 'coin_yes'),
        Markup.button.callback('❌ No', 'coin_no'),
      ],
    ]);
  }
  const buyLabel = buyMode === 'auto' ? 'Buy: Auto ✅' : 'Buy: Manual ⏸️';
  return Markup.inlineKeyboard([
    [Markup.button.callback(`Coin: ${coins.active()} 🔁`, 'toggle_coin')],
    ...sellRows(buyLabel),
    convertRow(),
  ]);
}

async function sendPanel() {
  const chatId = config.telegram.chatId;
  const text =
    `Control panel — trading ${coins.active()}.\n` +
    'Coin: tap to switch between USDC and USDT (the other coin\'s ads are taken offline).\n' +
    'Sell: tap, then pick an ad to switch it. Manual ⏸️ = that ad is not repriced or relisted; quantity and buyer messages keep running.\n' +
    'Buy: Manual = online buy ads only get their quantity updated; prices are yours and nothing is relisted.\n' +
    'Follow: ON = Ad 2 prices ₦0.01 under the one seller you name (tap, then type their username, or send /follow username).\n' +
    'Convert: swaps all your Funding USDT to USDC or back on spot (asks you to confirm first).';
  const msg = await bot.telegram.sendMessage(chatId, text, buildPanel());
  panelMessageId = msg.message_id;
  return msg;
}

async function refreshPanel() {
  if (!panelMessageId) return;
  try {
    await bot.telegram.editMessageReplyMarkup(
      config.telegram.chatId,
      panelMessageId,
      undefined,
      buildPanel().reply_markup
    );
  } catch (_) {
    try { await sendPanel(); } catch (err) {
      console.error('[telegram] panel refresh failed:', err.message);
    }
  }
}

// ── Toggle handler ────────────────────────────────────────
bot.action('sell_menu', async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  sellMenu = true;
  await ctx.answerCbQuery('Which ad?');
  await refreshPanel();
});

bot.action('sell_close', async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  sellMenu = false;
  await ctx.answerCbQuery('Closed');
  await refreshPanel();
});

bot.action(/^sell_ad:([123])$/, async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  const n = Number(ctx.match[1]);
  sellModes[n] = sellModes[n] === 'auto' ? 'manual' : 'auto';
  console.log(
    `[mode] sell ad ${n} → ${sellModes[n].toUpperCase()}` +
      (sellModes[n] === 'manual' ? ' (price is yours; quantity and messages keep running)' : ' (bot sets its price again)')
  );
  await ctx.answerCbQuery(`Ad ${n}: ${sellModes[n] === 'auto' ? 'Auto' : 'Manual'}`);
  await refreshPanel();
});

bot.action('toggle_buy_mode', async (ctx) => {
  buyMode = buyMode === 'auto' ? 'manual' : 'auto';
  console.log(
    `[mode] buy ad → ${buyMode.toUpperCase()}` +
      (buyMode === 'manual' ? ' (quantity only; price untouched, nothing relisted)' : ' (bot manages the buy ad again)')
  );
  await ctx.answerCbQuery(buyMode === 'auto' ? 'Buy ad: Auto' : 'Buy ad: Manual');
  await refreshPanel();
});

// ── Coin button ───────────────────────────────────────────
bot.action('noop', (ctx) => ctx.answerCbQuery());

bot.action('toggle_coin', async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  coinConfirming = true;
  await ctx.answerCbQuery(`Switch to ${coins.other()}?`);
  await refreshPanel();
});

bot.action('coin_no', async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  coinConfirming = false;
  await ctx.answerCbQuery('Cancelled');
  await refreshPanel();
});

bot.action('coin_yes', async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  const to = coins.other();
  coinConfirming = false;
  await ctx.answerCbQuery(`Switching to ${to}…`);
  let result;
  try {
    result = await require('../managers/coinManager').switchTo(to);
  } catch (err) {
    result = { ok: false, message: err.message };
  }
  console.log(`[mode] coin → ${result.ok ? to : 'unchanged'}: ${result.message}`);
  await refreshPanel();
  await send(config.telegram.chatId, `${result.ok ? '🔁' : '⚠️'} ${result.message}`, {}, 60 * 60 * 1000);
});

// ── Convert button ────────────────────────────────────────
bot.action('convert_open', async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  converting = {};
  await ctx.answerCbQuery('Convert to which coin?');
  await refreshPanel();
});

bot.action('convert_no', async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  converting = null;
  await ctx.answerCbQuery('Cancelled');
  await refreshPanel();
});

bot.action(/^convert_to:(USDC|USDT)$/, async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  let q;
  try {
    q = await require('../managers/convert').quote(ctx.match[1]);
  } catch (err) {
    q = { ok: false, message: err.message };
  }
  converting = q.ok ? { quote: q, at: Date.now() } : null;
  try {
    await ctx.answerCbQuery(q.ok ? 'Check and confirm' : String(q.message).slice(0, 190), { show_alert: !q.ok });
  } catch (_) {}
  await refreshPanel();
});

bot.action('convert_yes', async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();
  const saved = converting;
  converting = null; // cannot be tapped twice
  const fresh = saved && saved.quote && Date.now() - saved.at < 2 * 60 * 1000;
  try { await ctx.answerCbQuery(fresh ? 'Converting…' : 'That quote expired. Tap Convert again.'); } catch (_) {}
  await refreshPanel();
  if (!fresh) return;
  // Runs on its own: the bot keeps handling other buttons meanwhile
  require('../managers/convert')
    .convert(saved.quote.to, saved.quote.amount)
    .then((r) => send(config.telegram.chatId, r.message, {}, r.ok ? 3 * 60 * 1000 : 60 * 60 * 1000))
    .catch((err) => console.error('[convert] error:', err.message));
});

// ── Follow button ─────────────────────────────────────────
// Only the configured chat may use it.
const fromMyChat = (ctx) => String(ctx.chat && ctx.chat.id) === String(config.telegram.chatId);

// Three ways to name the seller. All of them work in a private chat, a group AND a channel:
//   1. tap Follow, then send the username as your next message (within 2 minutes)
//   2. send  /follow username  at any time
//   3. send  /unfollow  (or tap the button again) to turn it off
const cleanName = (raw) => {
  const name = String(raw || '').trim().replace(/^@/, '');
  return !name || name.length > 60 || /\s{2,}/.test(name) ? '' : name;
};

function followOn(name) {
  db.setFollow({ enabled: true, username: name });
  followPromptId = null;
  followAwaitingSince = 0;
  console.log(`[mode] follow → ON, chasing "${name}" (Ad 2 = their price − ₦0.01 while their ad is online)`);
}

function followOff() {
  const f = db.getFollow();
  db.setFollow({ enabled: false });
  followPromptId = null;
  followAwaitingSince = 0;
  console.log(`[mode] follow → OFF (Ad 2 is back on the normal rules; "${f.username}" stays saved)`);
}

bot.action('toggle_follow', async (ctx) => {
  if (!fromMyChat(ctx)) return ctx.answerCbQuery();

  // ON -> OFF: stop following, keep the saved username
  if (db.getFollow().enabled) {
    followOff();
    await ctx.answerCbQuery('Follow: OFF');
    await refreshPanel();
    return;
  }

  // OFF -> ON: ask for the username (a new one replaces the old one)
  await ctx.answerCbQuery('Send the username');
  const text =
    'Who should Ad 2 follow? Send their Bybit username as your next message (within 2 minutes), ' +
    'or send:  /follow username\n' +
    'While their ad is online, Ad 2 = their price − ₦0.01 (never below your profit floor).';

  // Start listening first, so the answer is caught even if the prompt cannot be sent
  followAwaitingSince = Date.now();
  try {
    let prompt;
    try {
      // A "type here" box: works in private chats and groups
      prompt = await ctx.reply(text, Markup.forceReply().placeholder('Bybit username'));
    } catch (_) {
      // Channels only allow inline keyboards, so send it as plain text
      prompt = await ctx.reply(text);
    }
    followPromptId = prompt.message_id;
  } catch (err) {
    console.error('[telegram] follow prompt failed:', err.message);
  }
});

// Is Nomba answering through the proxy? Says the balance, or why it could not be read.
async function checkNomba(ctx) {
  const nomba = require('../nomba/client');
  if (!nomba.configured()) {
    await ctx.reply('❌ Nomba is not set up: add NOMBA_ACCOUNT_ID, NOMBA_CLIENT_ID and NOMBA_CLIENT_SECRET in Render.');
    return;
  }
  const route = String(process.env.NOMBA_PROXY_URL || '').trim() ? 'through the proxy' : 'without a proxy';
  const started = Date.now();
  try {
    const amount = await nomba.balance();
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`[nomba] check OK ${route} in ${secs}s`);
    await ctx.reply(`✅ Nomba is responding ${route} (${secs}s)\nBalance: ₦${amount.toLocaleString('en-US')}`);
  } catch (err) {
    console.log(`[nomba] check failed ${route}: ${err.message}`);
    await ctx.reply(`❌ Nomba did not answer ${route}: ${err.message}`);
  }
}

// Handles typed text from a chat/group (message) and from a channel (channel_post)
async function onChatText(ctx, next) {
  const msg = ctx.message || ctx.channelPost;
  const text = String((msg && msg.text) || '').trim();
  if (!msg || !text || !fromMyChat(ctx)) return next();

  // /nomba: read the Nomba balance now (use it right after you add money)
  if (/^\/nomba(?:@\w+)?$/i.test(text)) {
    const wallet = require('../nomba/balance');
    if (!wallet.enabled()) {
      // Connection test only: reads the balance and changes nothing in the bot
      await checkNomba(ctx);
      return;
    }
    wallet.markStale();
    const amount = await wallet.get();
    await ctx.reply(
      amount === null
        ? 'I could not read the Nomba balance. Try again in a minute.'
        : `Nomba balance: ₦${amount.toLocaleString('en-US')}. The buy ads update within a minute.`
    );
    return;
  }

  // /follow username  and  /unfollow
  const cmd = text.match(/^\/(follow|unfollow)(?:@\w+)?(?:\s+([\s\S]+))?$/i);
  if (cmd) {
    if (cmd[1].toLowerCase() === 'unfollow') {
      followOff();
      await ctx.reply('Follow is OFF. Ad 2 is back on the normal rules.');
      await refreshPanel();
      return;
    }
    const name = cleanName(cmd[2]);
    if (!name) {
      await ctx.reply('Send it like this:  /follow username');
      return;
    }
    followOn(name);
    await ctx.reply(`Follow is ON. Ad 2 now follows "${name}".`);
    await refreshPanel();
    return;
  }

  // The answer to the Follow button: the next message within 2 minutes
  const waiting = followAwaitingSince > 0 && Date.now() - followAwaitingSince <= 120000;
  if (!waiting) {
    followAwaitingSince = 0;
    return next();
  }
  if (text.startsWith('/')) return next();

  const replyTo = msg.reply_to_message;
  if (replyTo && followPromptId && replyTo.message_id !== followPromptId) return next();

  const name = cleanName(text);
  if (!name) {
    await ctx.reply('That does not look like a username. Tap Follow again and send just the username.');
    followAwaitingSince = 0;
    return;
  }

  followOn(name);
  await ctx.reply(`Follow is ON. Ad 2 now follows "${name}".`);
  await refreshPanel();
}

bot.on('text', onChatText);
bot.on('channel_post', onChatText);

// ── Profit floor warning ──────────────────────────────────
// Deleted and replaced each cycle. Separate from other messages.
let lastProfitFloorMsgId = null;

async function sendProfitFloorWarning(adLabel, targetPrice, floor, shortfall) {
  await clearProfitFloorWarning();

  const text =
    `⚠️ Profit Floor Block - ${adLabel}\n` +
    `Target: ₦${targetPrice}\n` +
    `Floor: ₦${floor}\n` +
    `Shortfall: ₦${shortfall}\n` +
    `Ad NOT edited.`;

  const msg = await send(config.telegram.chatId, text);
  if (msg) lastProfitFloorMsgId = msg.message_id;
}

async function clearProfitFloorWarning() {
  if (lastProfitFloorMsgId) {
    try {
      await bot.telegram.deleteMessage(config.telegram.chatId, lastProfitFloorMsgId);
    } catch (_) {}
    lastProfitFloorMsgId = null;
  }
}

// ── Failure alert ─────────────────────────────────────────
async function sendFailureAlert(lines) {
  const text = `🔴 Bot Failure Alert\n\n${lines.join('\n')}`;
  const ms = config.failures.retentionHours * 60 * 60 * 1000;
  await send(config.telegram.chatId, text, {}, ms);
}

// ── Cancellation blame alert ──────────────────────────────
async function sendCancellationAlert(orderId, reason) {
  const text =
    `🚫 Cancellation Blame Detected\n\n` +
    `Order: ${orderId}\n` +
    `Reason: ${reason}\n\n` +
    `API cannot auto-reject for sellers. Handle manually on Bybit.`;
  const fiveHours = 5 * 60 * 60 * 1000;
  await send(config.telegram.chatId, text, {}, fiveHours);
}

// ── Daily report ──────────────────────────────────────────
async function sendDailyReport(stats) {
  const text =
    `📊 Daily Report - ${stats.date}\n\n` +
    `Trades: ${stats.totalTrades}\n` +
    `USDC bought: ${stats.totalBought}\n` +
    `USDC sold: ${stats.totalSold}\n` +
    `Avg buy: ₦${stats.avgBuy}\n` +
    `Avg sell: ₦${stats.avgSell}\n` +
    `Profit: ₦${stats.profit}`;
  return send(config.telegram.chatId, text);
}

// ── Monthly report ────────────────────────────────────────
async function sendMonthlyReport(stats) {
  const text =
    `📊 Monthly Report - ${stats.month}\n\n` +
    `Trades: ${stats.totalTrades}\n` +
    `USDC bought: ${stats.totalBought}\n` +
    `USDC sold: ${stats.totalSold}\n` +
    `Avg buy: ₦${stats.avgBuy}\n` +
    `Avg sell: ₦${stats.avgSell}\n` +
    `Profit: ₦${stats.profit}`;
  return send(config.telegram.chatId, text);
}

// ── Launch ────────────────────────────────────────────────
async function startPollingWithRetry() {
  try {
    await bot.launch({ dropPendingUpdates: true });
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    console.error('[telegram] polling stopped:', msg);
    if (msg.includes('409') || msg.toLowerCase().includes('conflict')) {
      setTimeout(() => {
        startPollingWithRetry();
      }, 5000);
    }
  }
}

let pollingStarted = false;
let panelSent = false;

// bot.launch() only resolves when the bot stops, so it must NOT be awaited.
async function launch() {
  if (!config.telegram.botToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is empty');
  }
  if (!config.telegram.chatId) {
    throw new Error('TELEGRAM_CHAT_ID is empty');
  }

  // Fails fast with a clear message if the token is wrong
  const me = await bot.telegram.getMe();
  console.log(`[telegram] token ok, bot @${me.username}`);

  // Safe to call again after a failure: polling starts once, the panel is sent once
  if (!pollingStarted) {
    pollingStarted = true;
    startPollingWithRetry();
  }

  if (!panelSent) {
    panelSent = true;
    try {
      await sendPanel();
    } catch (err) {
      panelSent = false; // try again on the next launch attempt
      throw err;
    }
  }
  console.log('[telegram] launched, panel sent');
}

function stop() {
  try { bot.stop('SIGTERM'); } catch (_) {}
}

module.exports = {
  bot,
  launch,
  stop,
  getMode,
  isManual,
  isSellPriceManual,
  isBuyManual,
  send,
  deleteMessage,
  sendPanel,
  sendProfitFloorWarning,
  clearProfitFloorWarning,
  sendFailureAlert,
  sendCancellationAlert,
  sendDailyReport,
  sendMonthlyReport,
};