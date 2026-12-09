// src/db.js
// Small SQLite store (better-sqlite3) for things that must survive a restart:
//   - the Ad 2 "Follow" switch and the one username being followed
//   - per-order flags (e.g. "post-payment messages already sent")
// File location: DB_PATH (default ./data/bot.db).
//
// IMPORTANT (Render): on Render's free plan the disk is erased on every restart and
// redeploy. The file only survives if DB_PATH points at a Render persistent disk
// (for example DB_PATH=/var/data/bot.db with a disk mounted at /var/data).
// If SQLite cannot be opened, the bot keeps working with a memory-only store and
// says so in the log; follow then resets to OFF on restart (the safe default).

const fs = require('fs');
const path = require('path');

let db = null;
let opened = false;
const mem = {
  follow: { USDC: { enabled: false, username: '' }, USDT: { enabled: false, username: '' } },
  flags: new Map(), // `${orderId}:${kind}` -> timestamp
};

function open() {
  if (opened) return db;
  opened = true;

  const file = path.resolve(process.env.DB_PATH || './data/bot.db');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const Database = require('better-sqlite3');
    db = new Database(file);
    try { db.pragma('journal_mode = WAL'); } catch (_) {}
    db.exec(`
      CREATE TABLE IF NOT EXISTS follow (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        enabled    INTEGER NOT NULL DEFAULT 0,
        username   TEXT    NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS follow_coin (
        coin       TEXT    PRIMARY KEY,
        enabled    INTEGER NOT NULL DEFAULT 0,
        username   TEXT    NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS order_flags (
        order_id TEXT    NOT NULL,
        kind     TEXT    NOT NULL,
        at       INTEGER NOT NULL,
        PRIMARY KEY (order_id, kind)
      );
    `);
    // Flags are only useful while an order is open: drop the ones older than 14 days
    db.prepare('DELETE FROM order_flags WHERE at < ?').run(Date.now() - 14 * 24 * 60 * 60 * 1000);

    console.log(`[db] SQLite ready at ${file}`);
    if (process.env.RENDER && !process.env.DB_PATH) {
      console.log(
        '[db] NOTE: running on Render without DB_PATH — the file is erased on every restart/redeploy ' +
          'unless it sits on a persistent disk (set DB_PATH, e.g. /var/data/bot.db)'
      );
    }
  } catch (err) {
    db = null;
    console.log(
      `[db] SQLite unavailable (${err.message}) — using memory only: the Follow setting will reset to OFF on restart`
    );
  }
  return db;
}

// ── Follow (one username, one switch, PER COIN) ───────────
const activeCoin = () => require('./coins').active();

function getFollow(coin = activeCoin()) {
  if (!open()) return { ...(mem.follow[coin] || { enabled: false, username: '' }) };
  const row = db.prepare('SELECT enabled, username FROM follow_coin WHERE coin = ?').get(coin);
  if (!row) return { enabled: false, username: '' };
  return { enabled: Boolean(row.enabled), username: String(row.username || '') };
}

// setFollow({ enabled, username }, coin): either field may be left out to keep its old value.
// One row per coin, so a new username always overwrites the old one.
function setFollow({ enabled, username }, coin = activeCoin()) {
  const cur = getFollow(coin);
  const next = {
    enabled: enabled === undefined ? cur.enabled : Boolean(enabled),
    username: username === undefined ? cur.username : String(username).trim(),
  };
  if (!open()) {
    mem.follow[coin] = next;
    return { ...next };
  }
  db.prepare(
    `INSERT INTO follow_coin (coin, enabled, username, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(coin) DO UPDATE SET enabled = excluded.enabled, username = excluded.username, updated_at = excluded.updated_at`
  ).run(coin, next.enabled ? 1 : 0, next.username, Date.now());
  return { ...next };
}

// ── Per-order flags ───────────────────────────────────────
function setFlag(orderId, kind, at = Date.now()) {
  const key = `${orderId}:${kind}`;
  if (!open()) {
    mem.flags.set(key, at);
    return;
  }
  db.prepare(
    `INSERT INTO order_flags (order_id, kind, at) VALUES (?, ?, ?)
     ON CONFLICT(order_id, kind) DO UPDATE SET at = excluded.at`
  ).run(String(orderId), String(kind), at);
}

// Returns the timestamp the flag was set, or null
function getFlag(orderId, kind) {
  if (!open()) return mem.flags.get(`${orderId}:${kind}`) ?? null;
  const row = db.prepare('SELECT at FROM order_flags WHERE order_id = ? AND kind = ?').get(String(orderId), String(kind));
  return row ? Number(row.at) : null;
}

module.exports = { getFollow, setFollow, setFlag, getFlag };
