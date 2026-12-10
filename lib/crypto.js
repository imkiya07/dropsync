'use strict';
/*
 * DropSync credential crypto.
 *
 * Supplier credentials and store tokens are stored AES-256-GCM encrypted.
 * The key comes from env APP_ENC_KEY: a 64-char hex string (32 bytes) or a
 * base64 32-byte value; any other string is treated as a passphrase and run
 * through SHA-256 to derive the key. Ciphertext format (single TEXT column):
 *   v1.<base64 iv>.<base64 authTag>.<base64 ciphertext>
 * Credentials are NEVER returned by any API — only masked hints (last 4).
 */
const crypto = require('crypto');

function encKey() {
  const raw = process.env.APP_ENC_KEY || '';
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const b = Buffer.from(raw, 'base64');
    if (b.length === 32) return b;
  } catch (e) { /* fall through */ }
  return crypto.createHash('sha256').update(String(raw), 'utf8').digest();
}

function encryptText(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join('.');
}

function decryptText(payload) {
  if (!payload) return null;
  const parts = String(payload).split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Unrecognized ciphertext format.');
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ct = Buffer.from(parts[3], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

function encryptJSON(obj) { return encryptText(JSON.stringify(obj || {})); }
function decryptJSON(payload) {
  const s = decryptText(payload);
  return s ? JSON.parse(s) : null;
}

/* Masked hint for UI display: never the value, only its tail. */
function maskHint(value) {
  if (value == null || value === '') return null;
  const s = String(value);
  if (s.length <= 4) return '••••';
  return '••••' + s.slice(-4);
}

/* Password hashing with built-in scrypt (no native deps).
 * Format: scrypt.<salt b64>.<hash b64> */
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return ['scrypt', salt.toString('base64'), hash.toString('base64')].join('.');
}
function verifyPassword(password, stored) {
  if (!stored) return false;
  const parts = String(stored).split('.');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'base64');
  const expected = Buffer.from(parts[2], 'base64');
  const actual = crypto.scryptSync(String(password), salt, expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

function uuid() { return crypto.randomUUID(); }
function nowIso() { return new Date().toISOString(); }

module.exports = {
  encryptText, decryptText, encryptJSON, decryptJSON,
  maskHint, hashPassword, verifyPassword, uuid, nowIso,
};
