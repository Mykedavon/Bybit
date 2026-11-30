// src/managers/limitFilter.js
// Shared by the sell bot and the auto-buy bot.
// An ad is NOT real competition when its order limits are too narrow:
//   max limit - min limit  <  MIN_LIMIT_SPREAD_NGN   (default 15000, in naira)
// Example: min ₦50,000 and max ₦60,000 -> spread ₦10,000 -> ignored.
// Set MIN_LIMIT_SPREAD_NGN=0 to turn the check off.
// If Bybit does not report a min or max limit for an ad, the ad is kept.

function spreadNeed() {
  const raw = process.env.MIN_LIMIT_SPREAD_NGN;
  if (raw === undefined || raw === '') return 15000;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : 15000;
}

function limitSpread(ad) {
  const min = Number(ad.minAmount);
  const max = Number(ad.maxAmount);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max <= 0) return null;
  return max - min;
}

function spreadOk(ad) {
  const need = spreadNeed();
  if (!need) return true;
  const spread = limitSpread(ad);
  if (spread === null) return true;
  return spread >= need;
}

const money = (n) => `₦${Math.round(Number(n)).toLocaleString('en-US')}`;

// Short text for a log line, e.g. "Mike ₦1455 (limits ₦50,000–₦60,000, spread ₦10,000)"
function describeNarrow(ad) {
  return (
    `${ad.nickName || 'unknown'} ₦${Number(ad.price)} ` +
    `(limits ${money(ad.minAmount)}–${money(ad.maxAmount)}, spread ${money(limitSpread(ad))})`
  );
}

module.exports = { spreadNeed, limitSpread, spreadOk, describeNarrow };