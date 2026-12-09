// src/coins.js
// Which coin the bot is trading right now (USDC or USDT) and which ads belong to it.
//
// Only ONE coin is live at a time. The other coin's ads are taken offline by
// coinManager.js. Every part of the bot reads the active coin through config
// (config.market.coin, config.ads.*), so switching the coin here switches everything.
//
// Env names:
//   USDC (the original names): SELL_AD_1_ID, SELL_AD_2_ID, SELL_AD_3_ID, BUY_AD_1_ID,
//        MIN_PROFIT_PER_USDC, AD3_EXTRA_FLOOR_NGN, AD2_MARGIN_NGN, AD3_PAYMENT_TYPE_IDS
//   USDT: the same names with a USDT_ in front: USDT_SELL_AD_1_ID ... USDT_BUY_AD_3_ID,
//        USDT_AD3_EXTRA_FLOOR_NGN, USDT_AD2_MARGIN_NGN, USDT_AD3_PAYMENT_TYPE_IDS
//        (the USDT profit margin is MIN_PROFIT_PER_USDT)

require('dotenv').config();

const SUPPORTED = ['USDC', 'USDT'];

function clean(raw) {
  return String(raw || '').trim().replace(/^['"]|['"]$/g, '');
}

function startCoin() {
  const c = clean(process.env.COIN || 'USDC').toUpperCase();
  return SUPPORTED.includes(c) ? c : 'USDC';
}

let current = startCoin();

const active = () => current;
const other = (coin = current) => (coin === 'USDC' ? 'USDT' : 'USDC');
const supported = () => SUPPORTED.slice();

function setActive(coin) {
  const c = String(coin || '').toUpperCase();
  if (!SUPPORTED.includes(c)) throw new Error(`unsupported coin: ${coin}`);
  current = c;
  return current;
}

// Env variable for a coin: USDC keeps the original name, USDT gets a USDT_ prefix
function envName(name, coin = current) {
  return coin === 'USDC' ? name : `${coin}_${name}`;
}
function env(name, coin = current) {
  const v = process.env[envName(name, coin)];
  return v === undefined ? undefined : v;
}

function ids(coin = current) {
  return {
    sellAd1: clean(env('SELL_AD_1_ID', coin)),
    sellAd2: clean(env('SELL_AD_2_ID', coin)),
    sellAd3: clean(env('SELL_AD_3_ID', coin)),
    buyAd1: clean(env('BUY_AD_1_ID', coin)),
    buyAd2: clean(env('BUY_AD_2_ID', coin)),
    buyAd3: clean(env('BUY_AD_3_ID', coin)),
  };
}

// Every ad id of one coin: [{ id, label, side }]
function adList(coin = current) {
  const x = ids(coin);
  return [
    { id: x.sellAd1, label: 'sell ad 1', side: 'sell' },
    { id: x.sellAd2, label: 'sell ad 2', side: 'sell' },
    { id: x.sellAd3, label: 'sell ad 3', side: 'sell' },
    { id: x.buyAd1, label: 'buy ad 1', side: 'buy' },
    { id: x.buyAd2, label: 'buy ad 2', side: 'buy' },
    { id: x.buyAd3, label: 'buy ad 3', side: 'buy' },
  ].filter((a) => a.id);
}

// Ids of both coins (used to keep your own ads out of the competitor lists)
function allOwnIds() {
  return SUPPORTED.flatMap((c) => adList(c).map((a) => a.id));
}

// Minimum profit per coin: MIN_PROFIT_PER_USDC (default 10) / MIN_PROFIT_PER_USDT (default 8)
function minProfit(coin = current) {
  const raw = process.env[coin === 'USDC' ? 'MIN_PROFIT_PER_USDC' : 'MIN_PROFIT_PER_USDT'];
  const n = Number(raw);
  if (raw !== undefined && raw !== '' && Number.isFinite(n)) return n;
  return coin === 'USDC' ? 10 : 8;
}

// Extra margin of sell ad 3 (default 10 for USDC, 2 for USDT)
function ad3Extra(coin = current) {
  const raw = env('AD3_EXTRA_FLOOR_NGN', coin);
  const n = Number(raw);
  if (raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0) return n;
  return coin === 'USDC' ? 10 : 2;
}

// Is this coin fully set up (both sell ads)?
function ready(coin) {
  const x = ids(coin);
  return Boolean(x.sellAd1 && x.sellAd2);
}

module.exports = {
  active,
  other,
  supported,
  setActive,
  env,
  envName,
  ids,
  adList,
  allOwnIds,
  minProfit,
  ad3Extra,
  ready,
};
