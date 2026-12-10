'use strict';
/* Shared HTTP + value helpers for supplier clients (adapted from the
 * proven DropScout adapters). Base URLs are env-overridable so tests can
 * point the clients at a local stub — no live call ever happens in tests. */

async function fetchJson(url, opts) {
  let r;
  try {
    r = await fetch(url, opts || {});
  } catch (e) {
    throw new Error(`Network error calling ${new URL(url).host}: ${e.message || e}`);
  }
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* leave null */ }
  if (!r.ok) {
    const msg = json && (json.message || (json.error_response && (json.error_response.sub_msg || json.error_response.msg)));
    const err = new Error(`Provider HTTP ${r.status}${msg ? ': ' + msg : ''}`);
    err.statusCode = r.status;
    throw err;
  }
  if (!json) throw new Error('Provider returned a non-JSON response.');
  return json;
}

/* Prices arrive as numbers or strings, sometimes ranges ("1.99 -- 3.99").
 * Take the first number; return dollars as a float rounded to 2dp. */
function money(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
  const m = String(v).replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}
function intOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n) : null;
}
function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }

module.exports = { fetchJson, money, intOrNull, round2 };
