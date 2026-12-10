'use strict';
/*
 * Orders — manual test orders + the place-to-supplier flow.
 *
 * Placement is safety-first, per the approved design:
 *   1. Every item's live supplier price/stock is re-checked first.
 *   2. No primary mapping, out of stock, or a live price that rose beyond
 *      the store's tolerance (settings.price_tolerance_pct, default 5%)
 *      -> a failed_order_reviews row is created and NOTHING is ordered.
 *   3. Placement only touches the real supplier order API when the store
 *      setting live_orders is ON. While OFF (default) it writes
 *      supplier_orders rows with status 'simulated'.
 */
const db = require('./db');
const { uuid } = require('./crypto');
const { round2 } = require('./http');
const connections = require('./connections');
const cj = require('./cj');
const ae = require('./aliexpress');

async function createTestOrder(store, input, userId) {
  const items = (input.items || []).filter((i) => i.variantId && Number(i.quantity) > 0);
  if (!items.length) throw new Error('Add at least one item.');
  const orderId = uuid();
  let total = 0;
  const rows = [];
  for (const it of items) {
    const variant = await db.one(
      `SELECT pv.*, p.title AS product_title FROM product_variants pv
         JOIN products p ON p.id = pv.product_id WHERE pv.id = ? AND p.store_id = ?`,
      [it.variantId, store.id]);
    if (!variant) throw new Error('Variant not found: ' + it.variantId);
    const offer = await db.one('SELECT * FROM supplier_offers WHERE variant_id = ? ORDER BY is_available DESC LIMIT 1', [variant.id]);
    const unit = variant.sell_price != null ? variant.sell_price : (offer ? offer.cost_price : 0);
    total += unit * Number(it.quantity);
    rows.push({ variant, offer, quantity: Number(it.quantity), unit });
  }
  const count = (await db.one('SELECT COUNT(*) AS c FROM orders WHERE store_id = ?', [store.id])).c;
  const orderNumber = '#' + (1001 + Number(count));
  await db.run(`INSERT INTO orders (id, store_id, order_number, customer_name, customer_email, customer_phone,
                  ship_address, financial_status, total_price, currency, supplier_status)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, 'unplaced')`,
    [orderId, store.id, orderNumber, input.customerName || '', input.customerEmail || '', input.customerPhone || '',
     JSON.stringify(input.shipAddress || {}), round2(total), store.currency || 'USD']);
  for (const r of rows) {
    await db.run(`INSERT INTO order_items (id, order_id, variant_id, title, sku, quantity, unit_price, cost_price_snapshot)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [uuid(), orderId, r.variant.id, `${r.variant.product_title} — ${r.variant.title}`, r.variant.sku,
       r.quantity, r.unit, r.offer ? r.offer.cost_price : null]);
  }
  await db.audit(userId, store.id, 'order_created', 'order', orderId, { orderNumber, total: round2(total) });
  return db.one('SELECT * FROM orders WHERE id = ?', [orderId]);
}

async function primaryMapping(variantId) {
  return db.one(
    `SELECT sm.*, sc.supplier FROM supplier_mappings sm
       JOIN supplier_connections sc ON sc.id = sm.connection_id
      WHERE sm.variant_id = ? ORDER BY sm.is_primary DESC, sm.priority ASC LIMIT 1`,
    [variantId]);
}

async function liveCheck(supplier, creds, product, variantId) {
  /* Returns { cost, stock } from a fresh supplier fetch for one variant. */
  if (supplier === 'cj') {
    const detail = await cj.detail(creds, product.supplier_product_id);
    const offer = await db.one('SELECT * FROM supplier_offers WHERE variant_id = ? AND supplier = ?', [variantId, 'cj']);
    const match = detail.variants.find((v) => offer && (v.vid === offer.supplier_sku || v.sku === offer.supplier_sku))
      || detail.variants[0];
    return { cost: match ? match.price : null, stock: match ? match.stock : null, vid: match ? match.vid : null };
  }
  const detail = await ae.detail(creds, product.supplier_product_id);
  const v = detail.variants[0];
  return { cost: v ? v.price : null, stock: v ? v.stock : null, vid: null };
}

async function toReview(store, order, reason, detail, userId) {
  await db.run('INSERT INTO failed_order_reviews (id, order_id, reason, detail, status) VALUES (?, ?, ?, ?, \'open\')',
    [uuid(), order.id, reason, JSON.stringify(detail || {})]);
  await db.run('UPDATE orders SET supplier_status = \'review\', updated_at = datetime(\'now\') WHERE id = ?', [order.id]);
  await db.run(`INSERT INTO notifications (id, store_id, type, title, body) VALUES (?, ?, 'order_failed', ?, ?)`,
    [uuid(), store.id, `Order ${order.order_number || order.id} needs review`, `Reason: ${reason}`]);
  await db.audit(userId, store.id, 'order_to_review', 'order', order.id, { reason });
  return { status: 'review', reason };
}

async function placeOrder(store, orderId, userId) {
  const order = await db.one('SELECT * FROM orders WHERE id = ? AND store_id = ?', [orderId, store.id]);
  if (!order) throw new Error('Order not found.');
  if (order.supplier_status === 'placed') throw new Error('Order already placed.');
  const items = await db.q('SELECT * FROM order_items WHERE order_id = ?', [orderId]);
  if (!items.length) throw new Error('Order has no items.');
  const settings = db.parseSettings(store);
  const tolerance = settings.price_tolerance_pct != null ? Number(settings.price_tolerance_pct) : 5;
  const live = !!settings.live_orders;
  const shipAddress = JSON.parse(order.ship_address || '{}');
  const orderView = { ...order, shipAddress };

  /* Phase 1: re-check everything before spending anything. */
  const checked = [];
  for (const item of items) {
    if (!item.variant_id) return toReview(store, order, 'no_mapping', { item: item.title, issue: 'Item has no variant link.' }, userId);
    const mapping = await primaryMapping(item.variant_id);
    if (!mapping) return toReview(store, order, 'no_mapping', { item: item.title, issue: 'No primary supplier mapping.' }, userId);
    const product = await db.one(
      `SELECT p.* FROM products p JOIN product_variants pv ON pv.product_id = p.id WHERE pv.id = ?`, [item.variant_id]);
    const creds = await connections.getCredentials(store.id, mapping.supplier);
    if (!creds) return toReview(store, order, 'api_error', { item: item.title, issue: `${mapping.supplier} is not connected.` }, userId);
    let liveData;
    try {
      liveData = await liveCheck(mapping.supplier, creds, product, item.variant_id);
    } catch (e) {
      return toReview(store, order, 'api_error', { item: item.title, issue: e.message }, userId);
    }
    if (liveData.cost == null) return toReview(store, order, 'api_error', { item: item.title, issue: 'Supplier returned no live price.' }, userId);
    if (liveData.stock != null && liveData.stock < item.quantity) {
      return toReview(store, order, 'out_of_stock', { item: item.title, needed: item.quantity, available: liveData.stock }, userId);
    }
    const snapshot = item.cost_price_snapshot;
    if (snapshot != null && liveData.cost > snapshot * (1 + tolerance / 100)) {
      return toReview(store, order, 'price_changed',
        { item: item.title, oldCost: snapshot, newCost: liveData.cost, tolerancePct: tolerance }, userId);
    }
    checked.push({ item, mapping, product, creds, liveData });
  }

  /* Phase 2: group by supplier and place (or simulate). */
  const bySupplier = new Map();
  for (const c of checked) {
    if (!bySupplier.has(c.mapping.supplier)) bySupplier.set(c.mapping.supplier, []);
    bySupplier.get(c.mapping.supplier).push(c);
  }
  const placed = [];
  for (const [supplier, group] of bySupplier.entries()) {
    const totalCost = round2(group.reduce((s, c) => s + (c.liveData.cost || 0) * c.item.quantity, 0));
    const idem = `${order.id}:${supplier}`;
    const existing = await db.one('SELECT * FROM supplier_orders WHERE idempotency_key = ?', [idem]);
    if (existing) { placed.push(existing); continue; }
    if (!live) {
      const id = uuid();
      await db.run(`INSERT INTO supplier_orders (id, order_id, supplier, supplier_order_id, idempotency_key,
                      status, total_cost, currency, placed_at, raw_response)
                    VALUES (?, ?, ?, NULL, ?, 'simulated', ?, ?, datetime('now'), ?)`,
        [id, order.id, supplier, idem, totalCost, order.currency || 'USD',
         JSON.stringify({ simulated: true, note: 'live_orders is OFF — no supplier API order call was made.', items: group.map((c) => ({ title: c.item.title, qty: c.item.quantity, liveCost: c.liveData.cost })) })]);
      placed.push(await db.one('SELECT * FROM supplier_orders WHERE id = ?', [id]));
    } else {
      try {
        const apiItems = group.map((c) => ({
          supplierVid: c.liveData.vid || c.mapping.supplier_sku,
          supplierSku: c.mapping.supplier_sku,
          supplierProductId: c.product.supplier_product_id,
          quantity: c.item.quantity,
        }));
        const res = supplier === 'cj'
          ? await cj.createOrder(group[0].creds, orderView, apiItems)
          : await ae.dsCreateOrder(group[0].creds, orderView, apiItems);
        const id = uuid();
        await db.run(`INSERT INTO supplier_orders (id, order_id, supplier, supplier_order_id, idempotency_key,
                        status, total_cost, currency, placed_at, raw_response)
                      VALUES (?, ?, ?, ?, ?, 'placed', ?, ?, datetime('now'), ?)`,
          [id, order.id, supplier, res.supplierOrderId, idem, totalCost, order.currency || 'USD', JSON.stringify(res.raw || {})]);
        placed.push(await db.one('SELECT * FROM supplier_orders WHERE id = ?', [id]));
      } catch (e) {
        return toReview(store, order, 'api_error', { supplier, issue: e.message }, userId);
      }
    }
  }
  await db.run('UPDATE orders SET supplier_status = \'placed\', placed_at = datetime(\'now\'), updated_at = datetime(\'now\') WHERE id = ?', [order.id]);
  await db.bumpUsage(store.id, 'orders_placed');
  await db.audit(userId, store.id, live ? 'order_placed_live' : 'order_placed_simulated', 'order', order.id,
    { supplierOrders: placed.map((p) => p.id) });
  return { status: 'placed', simulated: !live, supplierOrders: placed };
}

module.exports = { createTestOrder, placeOrder, primaryMapping };
