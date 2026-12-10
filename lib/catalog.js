'use strict';
/*
 * Catalog write path — one function turns a normalized supplier detail
 * payload into products / product_images / product_variants /
 * supplier_offers / supplier_mappings rows. Used by BOTH import (first
 * save) and Sync Now (refresh), so the two paths can never drift.
 *
 * Rules enforced here:
 *  - Dedupe on UNIQUE (store_id, supplier, supplier_product_id): a second
 *    import of the same product refreshes it instead of duplicating.
 *  - Every offer create/change appends price_history and the refresh path
 *    appends a sync_logs row (old -> new).
 *  - For CJ, supplier_sku on offers/mappings stores the CJ variant id
 *    (vid) — the operative identifier CJ freight and order APIs key on.
 *  - sell_price is (re)computed by the pricing engine whenever a variant
 *    is created or its cost/shipping changes.
 */
const db = require('./db');
const { uuid } = require('./crypto');
const { round2 } = require('./http');
const pricing = require('./pricing');
const connections = require('./connections');
const cj = require('./cj');
const ae = require('./aliexpress');

async function fetchDetail(store, supplier, supplierProductId, creds) {
  if (supplier === 'cj') {
    const detail = await cj.detail(creds, supplierProductId);
    // Freight per variant (cheapest option). Failures are tolerated — the
    // offer simply keeps shipping_cost null and pricing skips shipping.
    for (const v of detail.variants) {
      if (v.vid) {
        try {
          const f = await cj.freight(creds, v.vid, 1, 'US');
          if (f) {
            v.shippingCost = f.price;
            const days = cj.parseDays(f.aging);
            v.shipDaysMin = days.min; v.shipDaysMax = days.max;
          }
        } catch (e) { /* shipping stays null */ }
      }
    }
    return detail;
  }
  return ae.detail(creds, supplierProductId);
}

async function applyPricingToVariant(storeId, product, variantId, offer) {
  const rules = await db.q('SELECT * FROM pricing_rules WHERE store_id = ? AND is_active = 1', [storeId]);
  const rule = pricing.pickRule(rules, product);
  if (!rule || !offer) return null;
  const sell = pricing.computeSellPrice(rule, offer.cost_price, offer.shipping_cost);
  await db.run('UPDATE product_variants SET sell_price = ?, updated_at = datetime(\'now\') WHERE id = ?', [sell, variantId]);
  return sell;
}

async function saveFromDetail(store, detail, userId, { isImport } = {}) {
  const storeId = store.id;
  const creds = await connections.getCredentials(storeId, detail.supplier);
  if (!creds) throw new Error(`${detail.supplier} is not connected for this store.`);
  const connRow = await connections.getConnectionRow(storeId, detail.supplier);

  let product = await db.one(
    'SELECT * FROM products WHERE store_id = ? AND supplier = ? AND supplier_product_id = ?',
    [storeId, detail.supplier, detail.supplierProductId]);
  const deduped = !!product;
  const tags = detail.category ? [detail.category] : [];
  const productForRules = { id: product ? product.id : null, category: detail.category || null };

  if (!product) {
    const id = uuid();
    await db.run(`INSERT INTO products (id, store_id, supplier, supplier_product_id, title, source_title,
                    description_html, status, image_url, source_url, tags, last_synced_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, datetime('now'))`,
      [id, storeId, detail.supplier, detail.supplierProductId, detail.title, detail.title,
       detail.descriptionHtml || null, detail.imageUrl || null, detail.sourceUrl || null, JSON.stringify(tags)]);
    product = await db.one('SELECT * FROM products WHERE id = ?', [id]);
    productForRules.id = id;
    for (let i = 0; i < (detail.images || []).length; i++) {
      await db.run('INSERT INTO product_images (product_id, url, position) VALUES (?, ?, ?)', [id, detail.images[i], i]);
    }
  } else {
    await db.run(`UPDATE products SET title = ?, image_url = ?, source_url = ?, tags = ?,
                    last_synced_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
      [detail.title || product.title, detail.imageUrl || product.image_url, detail.sourceUrl || product.source_url,
       JSON.stringify(tags.length ? tags : JSON.parse(product.tags || '[]')), product.id]);
    product = await db.one('SELECT * FROM products WHERE id = ?', [product.id]);
  }

  const changes = [];
  for (const v of detail.variants) {
    const supplierSku = detail.supplier === 'cj' ? (v.vid || v.sku || null) : (v.sku || v.vid || null);
    let variant = null;
    if (supplierSku) {
      variant = await db.one(
        `SELECT pv.* FROM product_variants pv
           JOIN supplier_offers so ON so.variant_id = pv.id AND so.supplier = ?
          WHERE pv.product_id = ? AND so.supplier_sku = ?`,
        [detail.supplier, product.id, supplierSku]);
    }
    if (!variant) {
      variant = await db.one('SELECT * FROM product_variants WHERE product_id = ? AND title = ?', [product.id, v.name || '']);
    }
    if (!variant) {
      const vid = uuid();
      await db.run(`INSERT INTO product_variants (id, product_id, title, options, sku, weight_grams)
                    VALUES (?, ?, ?, '{}', ?, ?)`,
        [vid, product.id, v.name || 'Default', v.sku || null, v.weightGrams || null]);
      variant = await db.one('SELECT * FROM product_variants WHERE id = ?', [vid]);
    } else if (v.weightGrams != null) {
      await db.run('UPDATE product_variants SET weight_grams = ?, updated_at = datetime(\'now\') WHERE id = ?',
        [v.weightGrams, variant.id]);
    }

    let offer = await db.one('SELECT * FROM supplier_offers WHERE variant_id = ? AND supplier = ?', [variant.id, detail.supplier]);
    const newCost = v.price != null ? round2(v.price) : (offer ? offer.cost_price : 0);
    const newStock = v.stock != null ? v.stock : (offer ? offer.stock_qty : null);
    const newShipping = v.shippingCost != null ? round2(v.shippingCost) : (offer ? offer.shipping_cost : null);
    if (!offer) {
      const oid = uuid();
      await db.run(`INSERT INTO supplier_offers (id, variant_id, supplier, supplier_sku, cost_price, currency,
                      stock_qty, shipping_cost, ship_days_min, ship_days_max, is_available)
                    VALUES (?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, ?)`,
        [oid, variant.id, detail.supplier, supplierSku, newCost, newStock, newShipping,
         v.shipDaysMin || null, v.shipDaysMax || null, newStock == null || newStock > 0 ? 1 : 0]);
      offer = await db.one('SELECT * FROM supplier_offers WHERE id = ?', [oid]);
      await db.run('INSERT INTO price_history (offer_id, cost_price, stock_qty) VALUES (?, ?, ?)', [oid, newCost, newStock]);
      await applyPricingToVariant(storeId, productForRules, variant.id, offer);
    } else {
      const changed = Number(offer.cost_price) !== Number(newCost) || offer.stock_qty !== newStock;
      if (changed) {
        changes.push({
          variantId: variant.id, title: variant.title,
          oldCost: offer.cost_price, newCost, oldStock: offer.stock_qty, newStock,
          pct: offer.cost_price ? round2(((newCost - offer.cost_price) / offer.cost_price) * 100) : null,
        });
        await db.run(`UPDATE supplier_offers SET cost_price = ?, stock_qty = ?, shipping_cost = ?,
                        supplier_sku = COALESCE(?, supplier_sku), is_available = ?,
                        last_checked_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
          [newCost, newStock, newShipping, supplierSku, newStock == null || newStock > 0 ? 1 : 0, offer.id]);
        await db.run('INSERT INTO price_history (offer_id, cost_price, stock_qty) VALUES (?, ?, ?)', [offer.id, newCost, newStock]);
        offer = await db.one('SELECT * FROM supplier_offers WHERE id = ?', [offer.id]);
        await applyPricingToVariant(storeId, productForRules, variant.id, offer);
      } else {
        await db.run('UPDATE supplier_offers SET last_checked_at = datetime(\'now\') WHERE id = ?', [offer.id]);
      }
    }

    if (connRow) {
      const mapping = await db.one('SELECT * FROM supplier_mappings WHERE variant_id = ? AND connection_id = ?', [variant.id, connRow.id]);
      if (!mapping) {
        await db.run(`INSERT INTO supplier_mappings (id, store_id, variant_id, connection_id, supplier_sku, is_primary, priority)
                      VALUES (?, ?, ?, ?, ?, 1, 0)`,
          [uuid(), storeId, variant.id, connRow.id, supplierSku]);
      }
    }
  }

  if (!isImport) {
    await db.logSync(storeId, 'product', product.id, 'price_check', changes.length ? 'changed' : 'success',
      { changes: changes.map((c) => ({ variant: c.title, oldCost: c.oldCost, newCost: c.newCost, oldStock: c.oldStock, newStock: c.newStock })) });
    await db.bumpUsage(storeId, 'sync_calls');
  }
  return { product, deduped, changes, variantCount: detail.variants.length };
}

async function importProduct(store, supplier, supplierProductId, userId) {
  const creds = await connections.getCredentials(store.id, supplier);
  if (!creds) throw new Error(`${supplier} is not connected. Add it in Admin → Providers first.`);
  const batchId = uuid();
  await db.run('INSERT INTO import_batches (id, store_id, source, status, total) VALUES (?, ?, \'url_list\', \'running\', 1)', [batchId, store.id]);
  try {
    const detail = await fetchDetail(store, supplier, supplierProductId, creds);
    const result = await saveFromDetail(store, detail, userId, { isImport: true });
    await db.run('UPDATE import_batches SET status = \'done\', done = 1, updated_at = datetime(\'now\') WHERE id = ?', [batchId]);
    if (!result.deduped) await db.bumpUsage(store.id, 'products_imported');
    await db.audit(userId, store.id, result.deduped ? 'product_reimported' : 'product_imported', 'product', result.product.id,
      { supplier, supplierProductId });
    return { ...result, batchId };
  } catch (e) {
    await db.run('UPDATE import_batches SET status = \'failed\', failed = 1, updated_at = datetime(\'now\') WHERE id = ?', [batchId]);
    throw e;
  }
}

async function syncProduct(store, product, userId) {
  const creds = await connections.getCredentials(store.id, product.supplier);
  if (!creds) throw new Error(`${product.supplier} is not connected.`);
  const detail = await fetchDetail(store, product.supplier, product.supplier_product_id, creds);
  const result = await saveFromDetail(store, detail, userId, { isImport: false });
  const settings = db.parseSettings(store);
  const threshold = settings.price_flag_threshold_pct != null ? Number(settings.price_flag_threshold_pct) : 5;
  const flagged = result.changes.filter((c) => c.pct != null && Math.abs(c.pct) > threshold);
  if (flagged.length) {
    await db.run(`INSERT INTO notifications (id, store_id, type, title, body) VALUES (?, ?, 'price_spike', ?, ?)`,
      [uuid(), store.id, `Price moved > ${threshold}%: ${product.title}`,
       flagged.map((c) => `${c.title}: $${c.oldCost} → $${c.newCost} (${c.pct}%)`).join('; ')]);
  }
  return { ...result, flagged };
}

/* Extract a supplier product id from a pasted ID or URL. */
function extractSupplierId(supplier, input) {
  const s = String(input || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) return s; // raw ID pasted as-is
  try {
    const u = new URL(s);
    const seg = (u.pathname.split('/').filter(Boolean).pop() || '').replace(/\.html?$/i, '');
    if (supplier === 'aliexpress') {
      const m = seg.match(/(\d{6,})/) || s.match(/[?&]productId=(\d+)/i) || s.match(/(\d{10,})/);
      return m ? m[1] : null;
    }
    // CJ: the pid is the last path segment (numeric or alphanumeric).
    if (seg && seg.length >= 4 && !/^(product|detail|item|list)$/i.test(seg)) return seg;
    const m = s.match(/(\d{10,})/);
    return m ? m[1] : null;
  } catch (e) { return null; }
}

module.exports = { fetchDetail, saveFromDetail, importProduct, syncProduct, extractSupplierId };
