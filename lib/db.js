'use strict';
/*
 * DropSync database layer — @libsql/client (local file for dev via
 * DB_PATH / DATABASE_URL=file:..., Turso via DATABASE_URL=libsql://...
 * + DATABASE_AUTH_TOKEN). All access goes through q/one/run helpers.
 */
const path = require('path');
const fs = require('fs');
const { createClient } = require('@libsql/client');
const { MIGRATIONS } = require('./migrations');
const { uuid, hashPassword } = require('./crypto');

let client = null;

function getClient() {
  if (client) return client;
  const url = process.env.DATABASE_URL
    || ('file:' + (process.env.DB_PATH || path.join(__dirname, '..', 'data', 'dropsync.db')));
  if (url.startsWith('file:')) {
    const file = url.slice('file:'.length);
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  client = createClient({ url, authToken: process.env.DATABASE_AUTH_TOKEN || undefined });
  return client;
}

async function q(sql, args) {
  const rs = await getClient().execute({ sql, args: args || [] });
  return rs.rows;
}
async function one(sql, args) {
  const rows = await q(sql, args);
  return rows.length ? rows[0] : null;
}
async function run(sql, args) {
  const rs = await getClient().execute({ sql, args: args || [] });
  return { rowsAffected: rs.rowsAffected, lastInsertRowid: rs.lastInsertRowid };
}

async function migrate() {
  const c = getClient();
  await c.execute(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  for (const m of MIGRATIONS) {
    const done = await one('SELECT id FROM schema_migrations WHERE id = ?', [m.id]);
    if (done) continue;
    for (const stmt of m.statements) await c.execute(stmt);
    await c.execute({ sql: 'INSERT INTO schema_migrations (id) VALUES (?)', args: [m.id] });
  }
}

/* Seed: owner account (env), one default store, the four plans, and the
 * default store's subscription + store_users row. Idempotent. */
async function seed() {
  const email = (process.env.ADMIN_EMAIL || 'admin@dropsync.local').toLowerCase();
  let user = await one('SELECT * FROM users WHERE email = ?', [email]);
  if (!user) {
    const id = uuid();
    await run('INSERT INTO users (id, email, password_hash, name, email_verified_at) VALUES (?, ?, ?, ?, datetime(\'now\'))',
      [id, email, hashPassword(process.env.ADMIN_PASSWORD || 'change-me-now'), 'Owner']);
    user = await one('SELECT * FROM users WHERE id = ?', [id]);
  }

  const planSeeds = [
    ['Free', 0, 20, 50, 1],
    ['Starter', 19, 500, 500, 1],
    ['Growth', 49, 5000, 5000, 3],
    ['Pro', 99, null, null, null],
  ];
  for (const [name, price, pl, ol, sl] of planSeeds) {
    const existing = await one('SELECT id FROM plans WHERE name = ?', [name]);
    if (!existing) {
      await run('INSERT INTO plans (id, name, price_monthly, product_limit, order_limit, store_limit, features) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [uuid(), name, price, pl, ol, sl, JSON.stringify({ auto_order: name !== 'Free', bulk_order: name === 'Growth' || name === 'Pro' })]);
    }
  }

  let store = await one('SELECT * FROM stores ORDER BY created_at ASC LIMIT 1');
  if (!store) {
    const id = uuid();
    await run(`INSERT INTO stores (id, owner_user_id, shop_domain, shop_name, currency, timezone, status, settings)
               VALUES (?, ?, ?, ?, 'USD', 'America/New_York', 'active', ?)`,
      [id, user.id, 'default.myshopify.com', 'My Store',
       JSON.stringify({ live_orders: false, price_tolerance_pct: 5, price_flag_threshold_pct: 5 })]);
    store = await one('SELECT * FROM stores WHERE id = ?', [id]);
    const growth = await one('SELECT id FROM plans WHERE name = ?', ['Growth']);
    await run('INSERT INTO subscriptions (id, store_id, plan_id, status) VALUES (?, ?, ?, \'active\')',
      [uuid(), id, growth.id]);
  }
  const link = await one('SELECT * FROM store_users WHERE store_id = ? AND user_id = ?', [store.id, user.id]);
  if (!link) {
    await run('INSERT INTO store_users (store_id, user_id, role) VALUES (?, ?, \'owner\')', [store.id, user.id]);
  }
  return { user, store };
}

async function init() {
  await migrate();
  const seeded = await seed();
  return seeded;
}

function parseSettings(store) {
  try { return JSON.parse((store && store.settings) || '{}'); } catch (e) { return {}; }
}

async function bumpUsage(storeId, column) {
  const period = new Date().toISOString().slice(0, 7); // YYYY-MM
  await run(`INSERT INTO usage_counters (store_id, period_month, ${column}) VALUES (?, ?, 1)
             ON CONFLICT (store_id, period_month) DO UPDATE SET ${column} = ${column} + 1, updated_at = datetime('now')`,
    [storeId, period]);
}

async function audit(userId, storeId, action, entity, entityId, meta) {
  await run('INSERT INTO audit_logs (user_id, store_id, action, entity, entity_id, meta) VALUES (?, ?, ?, ?, ?, ?)',
    [userId || null, storeId || null, action || null, entity || null, entityId || null, JSON.stringify(meta || {})]);
}

async function logSync(storeId, entityType, entityId, action, result, detail) {
  await run('INSERT INTO sync_logs (store_id, entity_type, entity_id, action, result, detail) VALUES (?, ?, ?, ?, ?, ?)',
    [storeId || null, entityType || null, entityId || null, action || null, result || null, JSON.stringify(detail || {})]);
}

async function logApiCall(supplier, endpoint, storeId, statusCode, latencyMs) {
  await run('INSERT INTO api_call_logs (supplier, endpoint, store_id, status_code, latency_ms) VALUES (?, ?, ?, ?, ?)',
    [supplier || null, endpoint || null, storeId || null, statusCode == null ? null : statusCode, latencyMs == null ? null : Math.round(latencyMs)]);
}

module.exports = { getClient, q, one, run, migrate, seed, init, parseSettings, bumpUsage, audit, logSync, logApiCall };
