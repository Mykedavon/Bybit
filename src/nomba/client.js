// src/nomba/client.js
// Small Nomba API client: token, bank list, account lookup, bank transfer, requery.
// Keys come from the env only (NOMBA_ACCOUNT_ID, NOMBA_CLIENT_ID, NOMBA_CLIENT_SECRET).

const BASE = () => process.env.NOMBA_BASE_URL || 'https://api.nomba.com';
const TIMEOUT_MS = 30000;

let token = null; // { value, until }
let banksCache = null;

const configured = () =>
  ['NOMBA_ACCOUNT_ID', 'NOMBA_CLIENT_ID', 'NOMBA_CLIENT_SECRET'].every((k) => String(process.env[k] || '').trim());

async function http(method, path, body, auth = true) {
  const headers = { accountId: String(process.env.NOMBA_ACCOUNT_ID || '').trim() };
  if (auth) headers.Authorization = `Bearer ${await getToken()}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE() + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let json = {};
  try { json = await res.json(); } catch (_) {}
  if (!res.ok) {
    if (res.status === 401) token = null;
    const err = new Error(`Nomba HTTP ${res.status}: ${json.description || json.message || 'error'}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

// Token lifetime is read from the JWT itself; renewed 2 minutes early
function expiryOf(jwt) {
  try {
    const exp = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).exp;
    if (exp) return exp * 1000 - 120000;
  } catch (_) {}
  return Date.now() + 10 * 60 * 1000;
}

async function getToken() {
  if (token && Date.now() < token.until) return token.value;
  const json = await http('POST', '/v1/auth/token/issue', {
    grant_type: 'client_credentials',
    client_id: String(process.env.NOMBA_CLIENT_ID || '').trim(),
    client_secret: String(process.env.NOMBA_CLIENT_SECRET || '').trim(),
  }, false);
  const value = json.data && json.data.access_token;
  if (!value) throw new Error(`Nomba login failed: ${json.description || 'no access token'}`);
  token = { value, until: expiryOf(value) };
  return value;
}

async function banks() {
  if (banksCache) return banksCache;
  const json = await http('GET', '/v1/transfers/banks');
  const list = Array.isArray(json.data) ? json.data : (json.data && json.data.results) || [];
  if (!list.length) throw new Error('Nomba returned an empty bank list');
  banksCache = list;
  return list;
}

async function lookup(accountNumber, bankCode) {
  const json = await http('POST', '/v1/transfers/bank/lookup', { accountNumber, bankCode });
  const name = json.data && json.data.accountName;
  if (!name) throw new Error(`Account lookup failed: ${json.description || 'no account name'}`);
  return name;
}

const transfer = (body) => http('POST', '/v2/transfers/bank', body);

// Returns the transaction status for our reference, or null if Nomba has no such record
async function statusOf(merchantTxRef) {
  try {
    const json = await http('GET', `/v1/transactions/accounts/single?merchantTxRef=${encodeURIComponent(merchantTxRef)}`);
    return String((json.data && json.data.status) || 'PENDING_BILLING').toUpperCase();
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

module.exports = { configured, banks, lookup, transfer, statusOf };
