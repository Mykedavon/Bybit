// src/textFix.js
// The bank named in the chat messages is now Opay. Any "Nomba" in a message text
// (including texts kept in the env) goes out as "Opay".

const bankName = (s) =>
  String(s === undefined || s === null ? '' : s).replace(/nomba(\s+(mfbank|mfb|microfinance\s+bank))?/gi, 'Opay');

module.exports = { bankName };
