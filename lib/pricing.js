'use strict';
/*
 * Pricing engine.
 * sell = base × markup -> rounding -> min-margin floor, where
 *   base = cost + (rule.add_shipping ? shipping : 0)
 *   multiplier: base * value · percent: base * (1 + value/100) · fixed: base + value
 * Rounding modes: 'none' | '.99' | '.95' | 'nearest' (whole dollar).
 * Min margin: margin = sell - cost - shipping (true landed margin, shipping
 * counted whether or not it was baked into the price); if margin <
 * min_margin, sell is raised to cost + shipping + min_margin.
 */
const { round2 } = require('./http');

function applyRounding(price, mode) {
  if (price == null) return null;
  switch (mode) {
    case '.99': return Math.floor(price) + 0.99;
    case '.95': return Math.floor(price) + 0.95;
    case 'nearest': return Math.round(price);
    default: return round2(price);
  }
}

function computeSellPrice(rule, cost, shipping) {
  const c = Number(cost) || 0;
  const s = Number(shipping) || 0;
  const base = c + (rule.add_shipping ? s : 0);
  let sell;
  if (rule.markup_type === 'percent') sell = base * (1 + Number(rule.markup_value) / 100);
  else if (rule.markup_type === 'fixed') sell = base + Number(rule.markup_value);
  else sell = base * Number(rule.markup_value); // multiplier
  sell = applyRounding(sell, rule.rounding || 'none');
  const minMargin = rule.min_margin != null ? Number(rule.min_margin) : null;
  if (minMargin != null && sell - c - s < minMargin) {
    sell = round2(c + s + minMargin);
  }
  return round2(sell);
}

function marginOf(sell, cost, shipping) {
  if (sell == null) return null;
  return round2(Number(sell) - (Number(cost) || 0) - (Number(shipping) || 0));
}
function marginPct(sell, cost, shipping) {
  const m = marginOf(sell, cost, shipping);
  if (m == null || !sell) return null;
  return Math.round((m / Number(sell)) * 1000) / 10;
}

/* Rule selection: product scope beats category beats global; inside a
 * scope, the lowest priority number wins. Only active rules apply. */
function pickRule(rules, product) {
  const active = (rules || []).filter((r) => Number(r.is_active) === 1);
  const byPriority = (a, b) => (a.priority - b.priority) || String(a.id).localeCompare(String(b.id));
  const productRule = active.filter((r) => r.scope === 'product' && product && r.scope_ref === product.id).sort(byPriority)[0];
  if (productRule) return productRule;
  const categoryRule = active.filter((r) => r.scope === 'category' && product && r.scope_ref && product.category && r.scope_ref === product.category).sort(byPriority)[0];
  if (categoryRule) return categoryRule;
  return active.filter((r) => r.scope === 'global').sort(byPriority)[0] || null;
}

module.exports = { computeSellPrice, applyRounding, marginOf, marginPct, pickRule };
