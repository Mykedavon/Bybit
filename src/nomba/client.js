// src/nomba/client.js
// Small Nomba API client: token, bank list, account lookup, bank transfer, requery.
// Keys come from the env only (NOMBA_ACCOUNT_ID, NOMBA_CLIENT_ID, NOMBA_CLIENT_SECRET).
// NOMBA_PROXY_URL (optional): fixed-IP proxy. With an IP whitelist on, Nomba rejects
// calls from any other address, so every Nomba request goes through it.

const http_ = require('http');
const https = require('https');
const tls = require('tls');

const BASE = () => process.env.NOMBA_BASE_URL || 'https://api.nomba.com';
const TIMEOUT_MS = 30000;

let token = null; // { value, until }
let banksCache = null;

// Failed before the request left: nothing can have been sent
const notSent = (message) => Object.assign(new Error(message), { notSent: true });

// Open a tunnel through the proxy, then speak TLS to Nomba inside it (the proxy cannot read it)
function tunnel(proxyUrl, target) {
  return new Promise((resolve, reject) => {
    let proxy;
    try { proxy = new URL(proxyUrl); } catch (_) { return reject(notSent('NOMBA_PROXY_URL is not a valid URL')); }
    const port = Number(target.port || 443);
    const headers = { Host: `${target.hostname}:${port}` };
    if (proxy.username) {
      const login = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(login).toString('base64')}`;
    }
    const secure = proxy.protocol === 'https:';
    const req = (secure ? https : http_).request({
      host: proxy.hostname,
      port: Number(proxy.port || (secure ? 443 : 80)),
      method: 'CONNECT',
      path: `${target.hostname}:${port}`,
      headers,
      agent: false,
      // without this Node would check the proxy's certificate against the Host header (Nomba)
      ...(secure ? { servername: proxy.hostname } : {}),
    });
    const timer = setTimeout(() => req.destroy(new Error('timed out')), TIMEOUT_MS);
    const fail = (why) => { clearTimeout(timer); reject(notSent(`could not connect through the proxy (${why})`)); };
    req.on('error', (err) => fail(err.code || err.message));
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return fail(`proxy HTTP ${res.statusCode}`); }
      const secured = tls.connect({ socket, servername: target.hostname }, () => {
        clearTimeout(timer);
        resolve(secured);
      });
      secured.on('error', (err) => fail(err.code || err.message));
    });
    req.end();
  });
}

async function viaProxy(proxyUrl, url, method, headers, body) {
  const target = new URL(url);
  const socket = await tunnel(proxyUrl, target);
  return new Promise((resolve, reject) => {
    const req = https.request(
      target,
      { method, headers: { ...headers, 'Content-Length': Buffer.byteLength(body || '') }, createConnection: () => socket },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          clearTimeout(timer);
          socket.destroy();
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, json: async () => JSON.parse(text) });
        });
      }
    );
    const timer = setTimeout(() => req.destroy(new Error('Nomba timed out')), TIMEOUT_MS);
    req.on('error', (err) => { clearTimeout(timer); socket.destroy(); reject(err); });
    req.end(body);
  });
}

const configured = () =>
  ['NOMBA_ACCOUNT_ID', 'NOMBA_CLIENT_ID', 'NOMBA_CLIENT_SECRET'].every((k) => String(process.env[k] || '').trim());

async function http(method, path, body, auth = true) {
  const headers = { accountId: String(process.env.NOMBA_ACCOUNT_ID || '').trim() };
  if (auth) {
    try {
      headers.Authorization = `Bearer ${await getToken()}`;
    } catch (err) {
      err.notSent = true;
      throw err;
    }
  }
  if (body) headers['Content-Type'] = 'application/json';
  const payload = body ? JSON.stringify(body) : undefined;
  const proxyUrl = String(process.env.NOMBA_PROXY_URL || '').trim();
  const res = proxyUrl
    ? await viaProxy(proxyUrl, BASE() + path, method, headers, payload)
    : await fetch(BASE() + path, { method, headers, body: payload, signal: AbortSignal.timeout(TIMEOUT_MS) });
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

async function balance() {
  const json = await http('GET', '/v1/accounts/balance');
  const raw = json.data && json.data.amount;
  const amount = Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(amount)) {
    throw new Error(`no balance in Nomba's answer: ${json.description || 'empty'}`);
  }
  return amount;
}

// Newest transactions on the account (money in and out)
async function transactions(limit = 20) {
  const json = await http('GET', `/v1/transactions/accounts?limit=${limit}`);
  return (json.data && json.data.results) || [];
}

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

module.exports = { configured, banks, lookup, transfer, statusOf, balance, transactions };
