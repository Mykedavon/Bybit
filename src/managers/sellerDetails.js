// src/managers/sellerDetails.js
// BUY orders with auto pay: before the order is marked paid, check the seller's payment
// details. If the bank, account number or account name is wrong, ask the seller in the Bybit
// chat, read the reply and try again with what they sent.
//
// Safety: an account number typed in the chat is used only when Nomba's account name matches
// the seller's Bybit verified name.
// Name mismatch on the account that is ON THE ORDER: the seller is asked which name will show;
// if they answer with the name Nomba gives for that account, it is paid.
// SELLER_CONFIRM_NAME=off leaves mismatches to you (Proceed button).
//
// SELLER_REPLY_WAIT_MINUTES (default 10), SELLER_MAX_QUESTIONS (default 3)

const autoPay = require('./autoPay');
const nomba = require('../nomba/client');
const messaging = require('./buyerMessaging');
const { p2pPost } = require('../bybit/p2pRaw');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (key, fallback) => {
  const n = Number(process.env[key]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const questions = (realName) => ({
  bank: 'Hello, the bank name is missing or not recognised on your payment details. Please what is the name of your bank?',
  account: 'Hello, your account number is invalid. Please send the correct 10-digit account number and the name of your bank.',
  name:
    `Hello, name mismatch: the name on that account does not match your Bybit verified name${realName ? ` (${realName})` : ''}. ` +
    'Which name will I see on the account?',
});

const confirmByName = () => String(process.env.SELLER_CONFIRM_NAME || '').trim().toLowerCase() !== 'off';

// Words that are never a bank name on their own
const PLAIN = new Set(
  ('a an and the is it its my your of to in on for am i me we u use this that here please pls kindly pay send sent ' +
    'bank banks name number account acct no mfb microfinance plc ltd limited hello hi ok okay boss sir ma yes good ' +
    'morning evening afternoon thanks thank digital services').split(' ')
);

// Banks mentioned in a chat message (longest wording first, at most 3)
function banksIn(list, text) {
  const words = String(text).toLowerCase().replace(/money\s*point/g, 'moniepoint').split(/[^a-z0-9]+/).filter(Boolean);
  const hits = [];
  for (let size = 4; size >= 1; size--) {
    for (let i = 0; i + size <= words.length; i++) {
      const part = words.slice(i, i + size);
      if (part.every((w) => PLAIN.has(w) || /^\d+$/.test(w))) continue;
      const bank = autoPay.findBank(list, part.filter((w) => !/^\d{5,}$/.test(w)).join(' '));
      if (bank && !hits.some((h) => h.code === bank.code)) hits.push(bank);
    }
  }
  return hits.slice(0, 3);
}

// Latest account number and latest bank(s) the seller typed
function fromChat(list, texts) {
  let accountNumber = null;
  let banks = [];
  for (const t of texts) { // oldest first, so newer values replace older ones
    accountNumber = autoPay.accountNumberOf(t) || accountNumber;
    const found = banksIn(list, t);
    if (found.length) banks = found;
  }
  return { accountNumber, banks };
}

function sellerTexts(messages, sellerNick, ours, after = 0) {
  return messages
    .filter((m) => !after || m.createDate > after)
    .filter((m) => (sellerNick ? m.nick === sellerNick : true))
    .filter((m) => m.content && !ours.has(m.content.trim()))
    .sort((a, b) => a.createDate - b.createDate)
    .map((m) => m.content);
}

async function stillUnpaidOrder(id) {
  try {
    const d = await p2pPost('/v5/p2p/order/info', { orderId: id });
    return !d || d.status === undefined || String(d.status) === '10';
  } catch (_) {
    return true;
  }
}

// -> { term, approved }        details are good, go on and pay
//    { passThrough: true }     nothing the seller can fix (limits, Nomba down): old behaviour
//    { gaveUp: true, reason, mismatch }
//    { gone: true }            order cancelled or handled by hand meanwhile
async function collect({ order, detail, term, onAsk }) {
  const id = String(order.id);
  let check = await autoPay.precheck({ detail, term });
  if (check.ok) return { term, approved: check.found };
  if (!check.need) return { passThrough: true };

  // Proceed may only ever pay the account on the order itself, never one typed in the chat
  const onOrder = check.mismatch;
  const sellerNick = detail.targetNickName || order.targetNickName || null;
  const realName = term.realName || '';
  const text = questions(realName);
  const ours = new Set(Object.values(text).map((t) => t.trim()));

  const end = Date.now() + num('SELLER_REPLY_WAIT_MINUTES', 10) * 60000;
  const maxAsks = num('SELLER_MAX_QUESTIONS', 3);
  const tried = new Set();
  let asks = 0;
  let pending = true; // a question is owed for the current problem
  let list = null;

  while (Date.now() < end) {
    try {
      list = list || (await nomba.banks());
      const messages = await messaging.readMessages(order);
      const texts = sellerTexts(messages, sellerNick, ours);
      // The seller names what the account on the order will show
      const m = check.mismatch;
      if (confirmByName() && sellerNick && m && m.accountNumber === autoPay.accountNumberOf(term.accountNo)) {
        const askedAt = messages.find((x) => x.nick !== sellerNick && x.content.trim() === text.name.trim());
        if (askedAt && sellerTexts(messages, sellerNick, ours, askedAt.createDate).some((t) => autoPay.sameName(t, m.accountName))) {
          console.log(`[sellerDetails] order ${id}: the seller confirmed the account name "${m.accountName}" — paying`);
          return { term: { ...term, bankName: m.bank.name }, approved: m };
        }
      }
      const said = fromChat(list, texts);
      const accountNumber = said.accountNumber || autoPay.accountNumberOf(term.accountNo);
      const banks = said.banks.length ? said.banks : [null];
      if (accountNumber && (said.accountNumber || said.banks.length)) {
        for (const bank of banks) {
          const key = `${accountNumber}|${bank ? bank.code : ''}`;
          if (tried.has(key)) continue;
          const next = {
            ...term,
            accountNo: accountNumber,
            ...(bank ? { bankName: bank.name, paymentName: bank.name, paymentConfigVo: null } : {}),
          };
          const result = await autoPay.precheck({ detail, term: next });
          if (result.ok) return { term: next, approved: result.found };
          if (!result.need) continue; // Nomba trouble: try this one again later
          tried.add(key);
          check = result;
          pending = true;
        }
      }
      if (!(await stillUnpaidOrder(id))) return { gone: true };
      if (pending && asks < maxAsks) {
        const q = text[check.need];
        // after a restart the question may already be in the chat
        const already = asks === 0 && (await messaging.chatHasText(order, q));
        if (!already) {
          if (!(await messaging.sendChatText(order, q, `ask_${check.need}`))) break; // chat messages are off
          console.log(`[sellerDetails] order ${id}: asked the seller (${check.need}) — ${check.reason}`);
          if (onAsk) await onAsk(check.need, check.reason).catch(() => {});
        }
        asks += 1;
        pending = false;
      }
    } catch (err) {
      console.log(`[sellerDetails] order ${id}: ${err.message}`);
    }
    await sleep(num('SELLER_REPLY_POLL_SECONDS', 6) * 1000);
  }
  return { gaveUp: true, reason: check.reason, mismatch: onOrder };
}

module.exports = { collect, banksIn, fromChat };
