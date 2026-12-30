// src/textFix.js
// Buyers pay into Nomba MicroFinance Bank. Any other wallet named in a message text
// (Opay, PalmPay, or a short "Nomba"), including texts kept in the env, goes out as that.

const BANK = 'Nomba MicroFinance Bank';
const NAME = String.raw`\b(?:o[\s-]?pay|palm[\s-]?pay|nomba(?:\s*(?:mf\s?bank|mfb|micro[\s-]?finance(?:\s+bank)?))?)\b`;
const ANY = new RegExp(NAME, 'gi');
// "Opay or PalmPay" would otherwise name the same bank twice
const TWICE = new RegExp(`${BANK}(?:\\s*(?:/|,|&|\\bor\\b|\\band\\b)\\s*${BANK})+`, 'g');

const bankName = (s) =>
  String(s === undefined || s === null ? '' : s).replace(ANY, BANK).replace(TWICE, BANK);

module.exports = { bankName };
