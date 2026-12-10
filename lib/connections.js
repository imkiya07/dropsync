'use strict';
/*
 * Supplier connection access. Credentials live ONLY as AES-256-GCM
 * ciphertext in supplier_connections.credentials_enc. getCredentials()
 * decrypts server-side for API calls; publicStatus() returns masked hints
 * (last 4) and never any secret value.
 */
const db = require('./db');
const { encryptJSON, decryptJSON, maskHint } = require('./crypto');

const SUPPLIERS = {
  cj: {
    name: 'CJ Dropshipping',
    fields: [
      { key: 'apiKey', label: 'CJ API Key', secret: true },
      { key: 'accessToken', label: 'CJ Access Token (optional — paste instead of API key)', secret: true, optional: true },
    ],
  },
  aliexpress: {
    name: 'AliExpress',
    fields: [
      { key: 'appKey', label: 'App Key', secret: false },
      { key: 'appSecret', label: 'App Secret', secret: true },
      { key: 'trackingId', label: 'Affiliate Tracking ID (optional)', secret: false, optional: true },
      { key: 'accessToken', label: 'Dropshipper Access Token (optional — needed for DS order API)', secret: true, optional: true },
    ],
  },
};

async function getConnectionRow(storeId, supplier) {
  return db.one('SELECT * FROM supplier_connections WHERE store_id = ? AND supplier = ?', [storeId, supplier]);
}

async function getCredentials(storeId, supplier) {
  const row = await getConnectionRow(storeId, supplier);
  if (!row || !row.credentials_enc) return null;
  const creds = decryptJSON(row.credentials_enc);
  if (creds) creds._storeId = storeId;
  return creds;
}

async function saveCredentials(storeId, supplier, creds, userId) {
  const clean = {};
  for (const f of SUPPLIERS[supplier].fields) {
    const v = creds[f.key];
    if (typeof v === 'string' && v.trim() !== '') clean[f.key] = v.trim();
  }
  const enc = encryptJSON(clean);
  const existing = await getConnectionRow(storeId, supplier);
  if (existing) {
    await db.run('UPDATE supplier_connections SET credentials_enc = ?, status = \'connected\', updated_at = datetime(\'now\') WHERE id = ?',
      [enc, existing.id]);
  } else {
    const { uuid } = require('./crypto');
    await db.run('INSERT INTO supplier_connections (id, store_id, supplier, credentials_enc, status) VALUES (?, ?, ?, ?, \'connected\')',
      [uuid(), storeId, supplier, enc]);
  }
  await db.audit(userId, storeId, 'credentials_updated', 'supplier_connection', supplier, { fields: Object.keys(clean) });
  return publicStatus(storeId, supplier);
}

/* Status safe for API responses: configured flag + masked hints only. */
async function publicStatus(storeId, supplier) {
  const def = SUPPLIERS[supplier];
  const row = await getConnectionRow(storeId, supplier);
  let creds = null;
  if (row && row.credentials_enc) {
    try { creds = decryptJSON(row.credentials_enc); } catch (e) { creds = null; }
  }
  const fields = {};
  for (const f of def.fields) {
    const v = creds ? creds[f.key] : null;
    fields[f.key] = {
      label: f.label,
      secret: !!f.secret,
      optional: !!f.optional,
      set: typeof v === 'string' && v.length > 0,
      hint: f.secret ? maskHint(v) : (v || null),
    };
  }
  const required = def.fields.filter((f) => !f.optional);
  return {
    supplier,
    name: def.name,
    configured: !!creds && required.some((f) => fields[f.key].set),
    status: row ? row.status : 'not_connected',
    lastTestAt: row ? row.last_test_at : null,
    fields,
  };
}

module.exports = { SUPPLIERS, getConnectionRow, getCredentials, saveCredentials, publicStatus };
