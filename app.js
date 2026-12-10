'use strict';
/*
 * DropSync Phase 1 — Express app.
 * Single owner account (seeded from env), cookie session, server-rendered
 * pages + JSON APIs. Supplier credentials are write-only through the API:
 * GET endpoints return masked hints, never values.
 */
const express = require('express');
const crypto = require('crypto');
const db = require('./lib/db');
const { verifyPassword, uuid } = require('./lib/crypto');
const { esc, money, layout, loginPage } = require('./lib/views');
const connections = require('./lib/connections');
const catalog = require('./lib/catalog');
const orders = require('./lib/orders');
const pricing = require('./lib/pricing');
const cj = require('./lib/cj');
const ae = require('./lib/aliexpress');

/* ------------------------------ sessions ------------------------------ */
function sessionSecret() { return process.env.SESSION_SECRET || process.env.APP_ENC_KEY || 'dropsync-dev-secret'; }
function signSession(uid) {
  const payload = Buffer.from(JSON.stringify({ uid, exp: Date.now() + 7 * 24 * 3600 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function readSession(req) {
  const raw = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith('ds_session='));
  if (!raw) return null;
  const token = raw.slice('ds_session='.length);
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expect = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.exp < Date.now()) return null;
    return data;
  } catch (e) { return null; }
}

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use('/public', express.static(require('path').join(__dirname, 'public')));

  async function currentUser(req) {
    const s = readSession(req);
    if (!s) return null;
    return db.one('SELECT * FROM users WHERE id = ?', [s.uid]);
  }
  async function defaultStore() { return db.one('SELECT * FROM stores ORDER BY created_at ASC LIMIT 1'); }
  function requirePage(req, res, next) {
    currentUser(req).then((u) => {
      if (!u) return res.redirect('/login');
      req.user = u;
      next();
    }).catch(next);
  }
  function requireApi(req, res, next) {
    currentUser(req).then((u) => {
      if (!u) return res.status(401).json({ error: 'Not signed in.' });
      req.user = u;
      next();
    }).catch(next);
  }
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => res.status(400).json({ error: e.message || String(e) }));

  /* ------------------------------- auth ------------------------------- */
  app.get('/login', (req, res) => res.send(loginPage(req.query.e ? 'Invalid email or password.' : null)));
  app.post('/login', wrap(async (req, res) => {
    const email = String(req.body.email || '').toLowerCase().trim();
    const user = await db.one('SELECT * FROM users WHERE email = ?', [email]);
    if (!user || !verifyPassword(String(req.body.password || ''), user.password_hash)) {
      return res.redirect('/login?e=1');
    }
    await db.run('UPDATE users SET last_login_at = datetime(\'now\') WHERE id = ?', [user.id]);
    res.setHeader('Set-Cookie', `ds_session=${signSession(user.id)}; HttpOnly; Path=/; Max-Age=${7 * 24 * 3600}; SameSite=Lax`);
    res.redirect('/');
  }));
  app.post('/logout', (req, res) => {
    res.setHeader('Set-Cookie', 'ds_session=; HttpOnly; Path=/; Max-Age=0');
    res.redirect('/login');
  });

  /* ---------------------------- dashboard ----------------------------- */
  app.get('/api/dashboard', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const counts = {};
    counts.products = (await db.one('SELECT COUNT(*) c FROM products WHERE store_id = ?', [store.id])).c;
    counts.variants = (await db.one(
      `SELECT COUNT(*) c FROM product_variants pv JOIN products p ON p.id = pv.product_id WHERE p.store_id = ?`, [store.id])).c;
    counts.orders = (await db.one('SELECT COUNT(*) c FROM orders WHERE store_id = ?', [store.id])).c;
    counts.openReviews = (await db.one(
      `SELECT COUNT(*) c FROM failed_order_reviews r JOIN orders o ON o.id = r.order_id
        WHERE o.store_id = ? AND r.status = 'open'`, [store.id])).c;
    counts.imports = (await db.one('SELECT COUNT(*) c FROM import_batches WHERE store_id = ?', [store.id])).c;
    const recentSync = await db.q('SELECT * FROM sync_logs WHERE store_id = ? ORDER BY id DESC LIMIT 8', [store.id]);
    const notifications = await db.q('SELECT * FROM notifications WHERE store_id = ? AND read_at IS NULL ORDER BY created_at DESC LIMIT 5', [store.id]);
    res.json({ store: { id: store.id, name: store.shop_name, settings: db.parseSettings(store) }, counts, recentSync, notifications });
  }));

  app.get('/', requirePage, wrap(async (req, res) => {
    const store = await defaultStore();
    const d = {};
    d.products = (await db.one('SELECT COUNT(*) c FROM products WHERE store_id = ?', [store.id])).c;
    d.orders = (await db.one('SELECT COUNT(*) c FROM orders WHERE store_id = ?', [store.id])).c;
    d.reviews = (await db.one(
      `SELECT COUNT(*) c FROM failed_order_reviews r JOIN orders o ON o.id = r.order_id WHERE o.store_id = ? AND r.status = 'open'`, [store.id])).c;
    const sync = await db.q('SELECT * FROM sync_logs WHERE store_id = ? ORDER BY id DESC LIMIT 6', [store.id]);
    const settings = db.parseSettings(store);
    const body = `<h1>Dashboard</h1><p class="sub">${esc(store.shop_name)} · Live orders are <b>${settings.live_orders ? 'ON — real supplier orders will be placed' : 'OFF — placement is simulated'}</b></p>
    <div class="grid">
      <div class="stat"><div class="n">${d.products}</div><div class="l">Products imported</div></div>
      <div class="stat"><div class="n">${d.orders}</div><div class="l">Orders</div></div>
      <div class="stat"><div class="n">${d.reviews}</div><div class="l">Open review items</div></div>
    </div>
    <h2>Recent sync activity</h2><div class="card">${sync.length ? `<table><tr><th>When</th><th>Action</th><th>Result</th><th>Detail</th></tr>${sync.map((s) => `<tr><td>${esc(s.created_at)}</td><td>${esc(s.action)}</td><td><span class="chip ${s.result === 'success' ? 'ok' : s.result === 'changed' ? 'warn' : 'bad'}">${esc(s.result)}</span></td><td><code>${esc(s.detail)}</code></td></tr>`).join('')}</table>` : '<p class="sub">No syncs yet. Import a product, then use Sync Now on it.</p>'}</div>`;
    res.send(layout(req.user, 'dashboard', 'Dashboard', body));
  }));

  /* ---------------------------- products ------------------------------ */
  async function productRows(storeId, q) {
    const like = q ? `%${q}%` : null;
    return db.q(
      `SELECT p.*, COUNT(DISTINCT pv.id) AS variant_count,
              MIN(so.cost_price) AS min_cost, MAX(so.cost_price) AS max_cost,
              SUM(CASE WHEN so.stock_qty IS NOT NULL THEN so.stock_qty ELSE 0 END) AS total_stock,
              MIN(pv.sell_price) AS min_sell
         FROM products p
         LEFT JOIN product_variants pv ON pv.product_id = p.id
         LEFT JOIN supplier_offers so ON so.variant_id = pv.id
        WHERE p.store_id = ? ${like ? 'AND p.title LIKE ?' : ''}
        GROUP BY p.id ORDER BY p.created_at DESC LIMIT 200`,
      like ? [storeId, like] : [storeId]);
  }
  app.get('/api/products', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    res.json({ products: await productRows(store.id, req.query.q) });
  }));
  app.get('/products', requirePage, wrap(async (req, res) => {
    const store = await defaultStore();
    const rows = await productRows(store.id, req.query.q);
    const body = `<h1>Products</h1><p class="sub">Imported from CJ / AliExpress. Sync Now re-fetches live cost &amp; stock.</p>
    <form method="get" action="/products"><input name="q" placeholder="Search title…" value="${esc(req.query.q || '')}" style="max-width:320px;display:inline-block"> <button class="btn" type="submit">Search</button> <a class="btn gray" href="/import">+ Import</a></form>
    <div class="card"><table><tr><th></th><th>Title</th><th>Supplier</th><th>Variants</th><th>Cost</th><th>Stock</th><th>Sell from</th><th>Margin</th><th>Status</th><th></th></tr>
    ${rows.map((p) => {
      const margin = p.min_sell != null && p.min_cost != null ? pricing.marginPct(p.min_sell, p.min_cost, 0) : null;
      return `<tr><td>${p.image_url ? `<img class="thumb" src="${esc(p.image_url)}">` : ''}</td>
      <td><a href="/products/${p.id}">${esc(p.title)}</a></td><td>${esc(p.supplier)}</td><td>${p.variant_count}</td>
      <td>${p.min_cost != null ? money(p.min_cost) + (p.max_cost !== p.min_cost ? ' – ' + money(p.max_cost) : '') : '—'}</td>
      <td>${p.total_stock != null ? p.total_stock : '—'}</td><td>${money(p.min_sell)}</td>
      <td>${margin != null ? margin + '%' : '—'}</td><td><span class="chip mut">${esc(p.status)}</span></td>
      <td><button class="btn small gray" onclick="syncProduct('${p.id}',this)">Sync Now</button></td></tr>`;
    }).join('') || '<tr><td colspan="10">No products yet — import your first one.</td></tr>'}</table></div>
    <script>async function syncProduct(id,btn){btn.disabled=true;btn.textContent='Syncing…';
      const r=await fetch('/api/products/'+id+'/sync',{method:'POST'});const j=await r.json();
      if(!r.ok){alert(j.error||'Sync failed');btn.disabled=false;btn.textContent='Sync Now';return;}
      alert(j.flagged&&j.flagged.length?('Price moved beyond threshold on '+j.flagged.length+' variant(s).'):'Synced. '+(j.changes?j.changes.length:0)+' change(s).');
      location.reload();}</script>`;
    res.send(layout(req.user, 'products', 'Products', body));
  }));

  async function productDetailData(storeId, id) {
    const product = await db.one('SELECT * FROM products WHERE id = ? AND store_id = ?', [id, storeId]);
    if (!product) return null;
    const images = await db.q('SELECT * FROM product_images WHERE product_id = ? ORDER BY position', [id]);
    const variants = await db.q(
      `SELECT pv.*, so.id AS offer_id, so.supplier AS offer_supplier, so.supplier_sku, so.cost_price,
              so.shipping_cost, so.stock_qty, so.is_available, so.last_checked_at,
              sm.id AS mapping_id, sm.is_primary
         FROM product_variants pv
         LEFT JOIN supplier_offers so ON so.variant_id = pv.id
         LEFT JOIN supplier_mappings sm ON sm.variant_id = pv.id AND sm.is_primary = 1
        WHERE pv.product_id = ? ORDER BY pv.created_at`, [id]);
    const history = await db.q(
      `SELECT ph.* FROM price_history ph JOIN supplier_offers so ON so.id = ph.offer_id
        WHERE so.variant_id IN (SELECT id FROM product_variants WHERE product_id = ?)
        ORDER BY ph.id DESC LIMIT 20`, [id]);
    return { product, images, variants, history };
  }
  app.get('/api/products/:id', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const data = await productDetailData(store.id, req.params.id);
    if (!data) return res.status(404).json({ error: 'Product not found.' });
    res.json(data);
  }));
  app.get('/products/:id', requirePage, wrap(async (req, res) => {
    const store = await defaultStore();
    const data = await productDetailData(store.id, req.params.id);
    if (!data) return res.status(404).send('Product not found.');
    const { product, images, variants, history } = data;
    const body = `<h1>${esc(product.title)}</h1><p class="sub">${esc(product.supplier)} · ID ${esc(product.supplier_product_id)} · status ${esc(product.status)} ${product.source_url ? `· <a href="${esc(product.source_url)}" target="_blank" rel="noopener">supplier page</a>` : ''}</p>
    ${product.image_url ? `<div class="card"><img src="${esc(product.image_url)}" style="max-width:280px;border-radius:8px"> ${images.slice(1, 5).map((i) => `<img src="${esc(i.url)}" style="width:64px;height:64px;object-fit:cover;border-radius:6px">`).join('')}</div>` : ''}
    <div class="card"><h2 style="margin-top:0">Variants &amp; offers</h2><table><tr><th>Variant</th><th>Supplier SKU</th><th>Cost</th><th>Ship</th><th>Stock</th><th>Sell</th><th>Margin</th><th>Mapping</th><th>Checked</th></tr>
    ${variants.map((v) => `<tr><td>${esc(v.title)}</td><td><code>${esc(v.supplier_sku || '—')}</code></td><td>${money(v.cost_price)}</td><td>${money(v.shipping_cost)}</td><td>${v.stock_qty != null ? v.stock_qty : '—'}</td><td>${money(v.sell_price)}</td><td>${v.sell_price != null && v.cost_price != null ? pricing.marginPct(v.sell_price, v.cost_price, v.shipping_cost) + '%' : '—'}</td><td>${v.mapping_id ? '<span class="chip ok">primary</span>' : '<span class="chip bad">none</span>'}</td><td>${esc(v.last_checked_at || '—')}</td></tr>`).join('')}</table>
    <p style="margin-top:12px"><button class="btn" onclick="syncProduct('${product.id}',this)">Sync Now</button></p></div>
    <div class="card"><h2 style="margin-top:0">Price history (latest 20)</h2>${history.length ? `<table><tr><th>When</th><th>Cost</th><th>Stock</th></tr>${history.map((h) => `<tr><td>${esc(h.recorded_at)}</td><td>${money(h.cost_price)}</td><td>${h.stock_qty != null ? h.stock_qty : '—'}</td></tr>`).join('')}</table>` : '<p class="sub">No history yet.</p>'}</div>
    <script>async function syncProduct(id,btn){btn.disabled=true;const r=await fetch('/api/products/'+id+'/sync',{method:'POST'});const j=await r.json();if(!r.ok){alert(j.error);btn.disabled=false;return;}alert('Synced — '+(j.changes?j.changes.length:0)+' change(s)'+(j.flagged&&j.flagged.length?', '+j.flagged.length+' flagged over threshold.':'.'));location.reload();}</script>`;
    res.send(layout(req.user, 'products', product.title, body));
  }));
  app.post('/api/products/:id/sync', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const product = await db.one('SELECT * FROM products WHERE id = ? AND store_id = ?', [req.params.id, store.id]);
    if (!product) return res.status(404).json({ error: 'Product not found.' });
    const result = await catalog.syncProduct(store, product, req.user.id);
    res.json({ ok: true, changes: result.changes, flagged: result.flagged, deduped: result.deduped });
  }));

  /* ----------------------------- import ------------------------------- */
  app.get('/import', requirePage, wrap(async (req, res) => {
    const batches = await db.q('SELECT * FROM import_batches ORDER BY created_at DESC LIMIT 8');
    const body = `<h1>Import products</h1><p class="sub">Paste a product ID or URL, or search CJ / AliExpress by keyword.</p>
    <div class="row2">
      <div class="card"><h2 style="margin-top:0">Import by ID / URL</h2>
        <label>Supplier</label><select id="impSupplier"><option value="cj">CJ Dropshipping</option><option value="aliexpress">AliExpress</option></select>
        <label>Product ID or URL</label><input id="impInput" placeholder="e.g. CJ product id, or aliexpress.com/item/123456.html">
        <button class="btn" onclick="doImport(this)">Import</button><div id="impMsg" style="margin-top:10px"></div></div>
      <div class="card"><h2 style="margin-top:0">Keyword search</h2>
        <label>Supplier</label><select id="srcSupplier"><option value="cj">CJ Dropshipping</option><option value="aliexpress">AliExpress</option></select>
        <label>Keyword</label><input id="srcKeyword" placeholder="e.g. foldable warming mat">
        <button class="btn" onclick="doSearch(this)">Search</button><div id="srcResults" style="margin-top:10px"></div></div>
    </div>
    <div class="card"><h2 style="margin-top:0">Recent import batches</h2>${batches.length ? `<table><tr><th>When</th><th>Source</th><th>Status</th><th>Total</th><th>Done</th><th>Failed</th></tr>${batches.map((b) => `<tr><td>${esc(b.created_at)}</td><td>${esc(b.source)}</td><td>${esc(b.status)}</td><td>${b.total}</td><td>${b.done}</td><td>${b.failed}</td></tr>`).join('')}</table>` : '<p class="sub">No imports yet.</p>'}</div>
    <script>
    async function doImport(btn){btn.disabled=true;const msg=document.getElementById('impMsg');msg.textContent='Importing…';
      const r=await fetch('/api/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({supplier:document.getElementById('impSupplier').value,input:document.getElementById('impInput').value})});
      const j=await r.json();btn.disabled=false;
      if(!r.ok){msg.innerHTML='<span style="color:#B3261E">'+(j.error||'Import failed')+'</span>';return;}
      msg.innerHTML='Imported ✓ <a href="/products/'+j.product.id+'">View product</a>'+(j.deduped?' (already existed — refreshed)':'');}
    async function doSearch(btn){btn.disabled=true;const box=document.getElementById('srcResults');box.textContent='Searching…';
      const sup=document.getElementById('srcSupplier').value;
      const r=await fetch('/api/search?supplier='+sup+'&keyword='+encodeURIComponent(document.getElementById('srcKeyword').value));
      const j=await r.json();btn.disabled=false;
      if(!r.ok){box.innerHTML='<span style="color:#B3261E">'+(j.error||'Search failed')+'</span>';return;}
      box.innerHTML=j.items.map(function(it){return '<div style="display:flex;gap:10px;align-items:center;padding:6px 0;border-bottom:1px solid #EEF3F9">'+(it.imageUrl?'<img class="thumb" src="'+it.imageUrl+'">':'')+'<div style="flex:1"><b>'+it.title+'</b><br><span class="sub">'+(it.price!=null?'$'+Number(it.price).toFixed(2):'')+(it.stock!=null?' · stock '+it.stock:'')+'</span></div><button class="btn small" onclick="importId(\\''+sup+'\\',\\''+it.supplierProductId+'\\',this)">Import</button></div>';}).join('')||'No results.';}
    async function importId(sup,id,btn){btn.disabled=true;btn.textContent='…';
      const r=await fetch('/api/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({supplier:sup,input:id})});
      const j=await r.json();
      if(!r.ok){alert(j.error||'Import failed');btn.disabled=false;btn.textContent='Import';return;}
      btn.textContent='Imported ✓';}
    </script>`;
    res.send(layout(req.user, 'import', 'Import', body));
  }));
  app.get('/api/search', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const supplier = req.query.supplier === 'aliexpress' ? 'aliexpress' : 'cj';
    const creds = await connections.getCredentials(store.id, supplier);
    if (!creds) return res.status(400).json({ error: `${supplier} is not connected. Add it in Admin → Providers first.` });
    creds._storeId = store.id;
    const opts = { keyword: req.query.keyword || '', page: Number(req.query.page) || 1, pageSize: 20 };
    const result = supplier === 'cj' ? await cj.search(creds, opts) : await ae.search(creds, opts);
    res.json(result);
  }));
  app.post('/api/import', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const supplier = req.body.supplier === 'aliexpress' ? 'aliexpress' : 'cj';
    const id = catalog.extractSupplierId(supplier, req.body.input);
    if (!id) return res.status(400).json({ error: 'Could not read a product ID from that input.' });
    const result = await catalog.importProduct(store, supplier, id, req.user.id);
    res.json({ ok: true, product: { id: result.product.id, title: result.product.title }, deduped: result.deduped, variantCount: result.variantCount, batchId: result.batchId });
  }));

  /* ----------------------------- pricing ------------------------------ */
  app.get('/api/pricing-rules', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    res.json({ rules: await db.q('SELECT * FROM pricing_rules WHERE store_id = ? ORDER BY priority, created_at', [store.id]) });
  }));
  app.post('/api/pricing-rules', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const b = req.body;
    const id = uuid();
    await db.run(`INSERT INTO pricing_rules (id, store_id, name, scope, scope_ref, markup_type, markup_value,
                    min_margin, add_shipping, rounding, priority, is_active)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, store.id, String(b.name || 'Rule'), ['global', 'category', 'product'].includes(b.scope) ? b.scope : 'global',
       b.scopeRef || null, ['multiplier', 'percent', 'fixed'].includes(b.markupType) ? b.markupType : 'multiplier',
       Number(b.markupValue) || 1, b.minMargin === '' || b.minMargin == null ? null : Number(b.minMargin),
       b.addShipping ? 1 : 0, ['none', '.99', '.95', 'nearest'].includes(b.rounding) ? b.rounding : 'none',
       Number(b.priority) || 0, b.isActive === false ? 0 : 1]);
    await db.audit(req.user.id, store.id, 'rule_created', 'pricing_rule', id, b);
    res.json({ ok: true, id });
  }));
  app.put('/api/pricing-rules/:id', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const b = req.body;
    const cur = await db.one('SELECT * FROM pricing_rules WHERE id = ? AND store_id = ?', [req.params.id, store.id]);
    if (!cur) return res.status(404).json({ error: 'Rule not found.' });
    await db.run(`UPDATE pricing_rules SET name = ?, scope = ?, scope_ref = ?, markup_type = ?, markup_value = ?,
                    min_margin = ?, add_shipping = ?, rounding = ?, priority = ?, is_active = ?, updated_at = datetime('now')
                  WHERE id = ?`,
      [b.name != null ? String(b.name) : cur.name,
       ['global', 'category', 'product'].includes(b.scope) ? b.scope : cur.scope,
       b.scopeRef !== undefined ? (b.scopeRef || null) : cur.scope_ref,
       ['multiplier', 'percent', 'fixed'].includes(b.markupType) ? b.markupType : cur.markup_type,
       b.markupValue != null ? Number(b.markupValue) : cur.markup_value,
       b.minMargin !== undefined ? (b.minMargin === '' || b.minMargin == null ? null : Number(b.minMargin)) : cur.min_margin,
       b.addShipping !== undefined ? (b.addShipping ? 1 : 0) : cur.add_shipping,
       ['none', '.99', '.95', 'nearest'].includes(b.rounding) ? b.rounding : cur.rounding,
       b.priority != null ? Number(b.priority) : cur.priority,
       b.isActive !== undefined ? (b.isActive ? 1 : 0) : cur.is_active,
       req.params.id]);
    await db.audit(req.user.id, store.id, 'rule_updated', 'pricing_rule', req.params.id, b);
    res.json({ ok: true });
  }));
  app.delete('/api/pricing-rules/:id', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    await db.run('DELETE FROM pricing_rules WHERE id = ? AND store_id = ?', [req.params.id, store.id]);
    await db.audit(req.user.id, store.id, 'rule_deleted', 'pricing_rule', req.params.id, {});
    res.json({ ok: true });
  }));
  app.post('/api/pricing-rules/apply', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const rules = await db.q('SELECT * FROM pricing_rules WHERE store_id = ? AND is_active = 1', [store.id]);
    if (!rules.length) return res.status(400).json({ error: 'No active pricing rule. Create one first.' });
    const variants = await db.q(
      `SELECT pv.id AS variant_id, p.id AS product_id, p.title, pv.title AS vtitle, so.cost_price, so.shipping_cost
         FROM product_variants pv JOIN products p ON p.id = pv.product_id
         LEFT JOIN supplier_offers so ON so.variant_id = pv.id
        WHERE p.store_id = ?`, [store.id]);
    let updated = 0;
    for (const v of variants) {
      const product = await db.one('SELECT * FROM products WHERE id = ?', [v.product_id]);
      const rule = pricing.pickRule(rules, { id: product.id, category: (JSON.parse(product.tags || '[]')[0] || null) });
      if (!rule || v.cost_price == null) continue;
      const sell = pricing.computeSellPrice(rule, v.cost_price, v.shipping_cost);
      await db.run('UPDATE product_variants SET sell_price = ?, updated_at = datetime(\'now\') WHERE id = ?', [sell, v.variant_id]);
      updated++;
    }
    await db.audit(req.user.id, store.id, 'pricing_applied', 'pricing_rule', null, { updated });
    res.json({ ok: true, updated });
  }));
  app.get('/pricing', requirePage, wrap(async (req, res) => {
    const store = await defaultStore();
    const rules = await db.q('SELECT * FROM pricing_rules WHERE store_id = ? ORDER BY priority, created_at', [store.id]);
    const body = `<h1>Pricing rules</h1><p class="sub">sell = (cost + shipping if enabled) × markup → rounding → min-margin floor. Product scope beats category beats global; lowest priority wins.</p>
    <div class="card"><h2 style="margin-top:0">New rule</h2>
      <div class="row2"><div><label>Name</label><input id="rName" placeholder="Default 2.5x"></div>
      <div><label>Scope</label><select id="rScope"><option value="global">Global</option><option value="category">Category</option><option value="product">Product</option></select></div></div>
      <div class="row2"><div><label>Scope ref (category name or product id)</label><input id="rScopeRef"></div>
      <div><label>Markup type</label><select id="rType"><option value="multiplier">Multiplier (×)</option><option value="percent">Percent (+%)</option><option value="fixed">Fixed (+$)</option></select></div></div>
      <div class="row2"><div><label>Markup value</label><input id="rValue" type="number" step="0.01" value="2.5"></div>
      <div><label>Min margin ($, blank = none)</label><input id="rMin" type="number" step="0.01"></div></div>
      <div class="row2"><div><label>Rounding</label><select id="rRounding"><option value="none">None</option><option value=".99">.99</option><option value=".95">.95</option><option value="nearest">Nearest $</option></select></div>
      <div><label>Priority (lower wins)</label><input id="rPriority" type="number" value="0"></div></div>
      <label style="display:block;margin:6px 0 12px"><input type="checkbox" id="rShip" style="width:auto"> Add shipping cost into the price</label>
      <button class="btn" onclick="createRule(this)">Create rule</button>
      <button class="btn gray" onclick="applyRules(this)">Apply rules to all products</button> <span id="pMsg"></span></div>
    <div class="card"><h2 style="margin-top:0">Rules</h2>${rules.length ? `<table><tr><th>Name</th><th>Scope</th><th>Markup</th><th>Min margin</th><th>Ship in price</th><th>Rounding</th><th>Priority</th><th>Active</th><th></th></tr>
      ${rules.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.scope)}${r.scope_ref ? ' · ' + esc(r.scope_ref) : ''}</td><td>${esc(r.markup_type)} ${r.markup_value}</td><td>${r.min_margin != null ? money(r.min_margin) : '—'}</td><td>${Number(r.add_shipping) ? 'yes' : 'no'}</td><td>${esc(r.rounding)}</td><td>${r.priority}</td><td>${Number(r.is_active) ? '<span class="chip ok">active</span>' : '<span class="chip mut">off</span>'}</td>
      <td><button class="btn small gray" onclick="toggleRule('${r.id}',${Number(r.is_active) ? 'false' : 'true'})">${Number(r.is_active) ? 'Disable' : 'Enable'}</button> <button class="btn small danger" onclick="delRule('${r.id}')">Delete</button></td></tr>`).join('')}</table>` : '<p class="sub">No rules yet.</p>'}</div>
    <script>
    async function createRule(btn){btn.disabled=true;
      const body={name:document.getElementById('rName').value||'Rule',scope:document.getElementById('rScope').value,scopeRef:document.getElementById('rScopeRef').value||null,markupType:document.getElementById('rType').value,markupValue:parseFloat(document.getElementById('rValue').value),minMargin:document.getElementById('rMin').value===''?null:parseFloat(document.getElementById('rMin').value),rounding:document.getElementById('rRounding').value,priority:parseInt(document.getElementById('rPriority').value)||0,addShipping:document.getElementById('rShip').checked};
      const r=await fetch('/api/pricing-rules',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      if(!r.ok){alert((await r.json()).error);btn.disabled=false;return;} location.reload();}
    async function applyRules(btn){btn.disabled=true;const r=await fetch('/api/pricing-rules/apply',{method:'POST'});const j=await r.json();
      document.getElementById('pMsg').textContent=r.ok?('Applied — '+j.updated+' variant price(s) updated.'):(j.error||'Failed');btn.disabled=false;}
    async function toggleRule(id,on){await fetch('/api/pricing-rules/'+id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({isActive:on})});location.reload();}
    async function delRule(id){if(!confirm('Delete this rule?'))return;await fetch('/api/pricing-rules/'+id,{method:'DELETE'});location.reload();}
    </script>`;
    res.send(layout(req.user, 'pricing', 'Pricing Rules', body));
  }));

  /* ------------------------------ orders ------------------------------ */
  app.get('/api/orders', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    res.json({ orders: await db.q('SELECT * FROM orders WHERE store_id = ? ORDER BY created_at DESC LIMIT 200', [store.id]) });
  }));
  app.post('/api/orders', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const order = await orders.createTestOrder(store, req.body, req.user.id);
    res.json({ ok: true, order });
  }));
  app.post('/api/orders/:id/place', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const result = await orders.placeOrder(store, req.params.id, req.user.id);
    res.json({ ok: true, ...result });
  }));
  app.get('/orders', requirePage, wrap(async (req, res) => {
    const store = await defaultStore();
    const rows = await db.q('SELECT * FROM orders WHERE store_id = ? ORDER BY created_at DESC LIMIT 200', [store.id]);
    const body = `<h1>Orders</h1><p class="sub">Test orders are created manually in Phase 1 (Shopify webhook intake arrives with the Shopify app). Placement re-checks live price &amp; stock first.</p>
    <p><a class="btn" href="/orders/new">+ New test order</a></p>
    <div class="card"><table><tr><th>Order</th><th>Customer</th><th>Total</th><th>Financial</th><th>Supplier status</th><th>Created</th><th></th></tr>
    ${rows.map((o) => `<tr><td><a href="/orders/${o.id}">${esc(o.order_number || o.id)}</a></td><td>${esc(o.customer_name || '')}</td><td>${money(o.total_price)}</td><td>${esc(o.financial_status)}</td>
      <td><span class="chip ${o.supplier_status === 'placed' ? 'ok' : o.supplier_status === 'review' ? 'warn' : o.supplier_status === 'failed' ? 'bad' : 'mut'}">${esc(o.supplier_status)}</span></td><td>${esc(o.created_at)}</td>
      <td>${o.supplier_status === 'unplaced' ? `<button class="btn small" onclick="place('${o.id}',this)">Place to supplier</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7">No orders yet.</td></tr>'}</table></div>
    <script>async function place(id,btn){btn.disabled=true;btn.textContent='Checking…';
      const r=await fetch('/api/orders/'+id+'/place',{method:'POST'});const j=await r.json();
      if(!r.ok){alert(j.error||'Failed');btn.disabled=false;return;}
      if(j.status==='review'){alert('Sent to review queue: '+j.reason);}else{alert(j.simulated?'Placed (SIMULATED — live_orders is OFF).':'Placed with supplier ✓');}
      location.reload();}</script>`;
    res.send(layout(req.user, 'orders', 'Orders', body));
  }));
  app.get('/orders/new', requirePage, wrap(async (req, res) => {
    const store = await defaultStore();
    const variants = await db.q(
      `SELECT pv.id, pv.title AS vtitle, pv.sell_price, p.title AS ptitle FROM product_variants pv
         JOIN products p ON p.id = pv.product_id WHERE p.store_id = ? ORDER BY p.created_at DESC LIMIT 300`, [store.id]);
    const opts = variants.map((v) => `<option value="${v.id}">${esc(v.ptitle)} — ${esc(v.vtitle)} (${money(v.sell_price)})</option>`).join('');
    const body = `<h1>New test order</h1><p class="sub">Pick imported variants; prices snapshot at creation.</p>
    <div class="card"><div class="row2"><div><label>Customer name</label><input id="cName" value="Test Customer"></div>
    <div><label>Customer phone</label><input id="cPhone" value="+1 555 010 2030"></div></div>
    <label>Customer email</label><input id="cEmail" value="test@example.com">
    <div class="row2"><div><label>Address</label><input id="a1" value="123 Main St"></div><div><label>City</label><input id="aCity" value="New York"></div></div>
    <div class="row2"><div><label>Province / State</label><input id="aProv" value="NY"></div><div><label>ZIP</label><input id="aZip" value="10001"></div></div>
    <h2>Items</h2><div id="items">${[0, 1].map(() => `<div style="display:flex;gap:8px"><select class="itVar" style="flex:1">${opts}</select><input class="itQty" type="number" value="1" min="1" style="width:90px"></div>`).join('')}</div>
    <button class="btn" onclick="createOrder(this)">Create order</button></div>
    <script>async function createOrder(btn){btn.disabled=true;
      const items=[];document.querySelectorAll('#items > div').forEach(function(row){const v=row.querySelector('.itVar').value;const q=parseInt(row.querySelector('.itQty').value)||0;if(v&&q>0)items.push({variantId:v,quantity:q});});
      const body={customerName:document.getElementById('cName').value,customerPhone:document.getElementById('cPhone').value,customerEmail:document.getElementById('cEmail').value,
        shipAddress:{address1:document.getElementById('a1').value,city:document.getElementById('aCity').value,province:document.getElementById('aProv').value,zip:document.getElementById('aZip').value,country:'United States',countryCode:'US'},items:items};
      const r=await fetch('/api/orders',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const j=await r.json();
      if(!r.ok){alert(j.error||'Failed');btn.disabled=false;return;} location.href='/orders/'+j.order.id;}</script>`;
    res.send(layout(req.user, 'orders', 'New Order', body));
  }));
  app.get('/orders/:id', requirePage, wrap(async (req, res) => {
    const store = await defaultStore();
    const order = await db.one('SELECT * FROM orders WHERE id = ? AND store_id = ?', [req.params.id, store.id]);
    if (!order) return res.status(404).send('Order not found.');
    const items = await db.q('SELECT * FROM order_items WHERE order_id = ?', [order.id]);
    const sup = await db.q('SELECT * FROM supplier_orders WHERE order_id = ?', [order.id]);
    const reviews = await db.q('SELECT * FROM failed_order_reviews WHERE order_id = ? ORDER BY created_at DESC', [order.id]);
    const body = `<h1>Order ${esc(order.order_number || '')}</h1><p class="sub">${esc(order.customer_name || '')} · ${esc(order.customer_email || '')} · total ${money(order.total_price)} · supplier status <b>${esc(order.supplier_status)}</b></p>
    <div class="card"><h2 style="margin-top:0">Items</h2><table><tr><th>Item</th><th>Qty</th><th>Unit price</th><th>Cost snapshot</th></tr>
    ${items.map((i) => `<tr><td>${esc(i.title)}</td><td>${i.quantity}</td><td>${money(i.unit_price)}</td><td>${money(i.cost_price_snapshot)}</td></tr>`).join('')}</table>
    ${order.supplier_status === 'unplaced' ? '<p style="margin-top:12px"><button class="btn" onclick="place(this)">Place to supplier</button></p>' : ''}</div>
    ${sup.length ? `<div class="card"><h2 style="margin-top:0">Supplier orders</h2><table><tr><th>Supplier</th><th>Supplier order</th><th>Status</th><th>Total cost</th><th>Tracking</th></tr>${sup.map((s) => `<tr><td>${esc(s.supplier)}</td><td>${esc(s.supplier_order_id || '—')}</td><td><span class="chip ${s.status === 'simulated' ? 'warn' : 'ok'}">${esc(s.status)}</span></td><td>${money(s.total_cost)}</td><td>${esc(s.tracking_number || '—')}</td></tr>`).join('')}</table></div>` : ''}
    ${reviews.length ? `<div class="card"><h2 style="margin-top:0">Review history</h2>${reviews.map((r) => `<p><span class="chip warn">${esc(r.reason)}</span> <code>${esc(r.detail)}</code> — ${esc(r.status)}</p>`).join('')}</div>` : ''}
    <script>async function place(btn){btn.disabled=true;const r=await fetch('/api/orders/${order.id}/place',{method:'POST'});const j=await r.json();if(!r.ok){alert(j.error);btn.disabled=false;return;}if(j.status==='review'){alert('Sent to review queue: '+j.reason);}else{alert(j.simulated?'Placed (SIMULATED).':'Placed ✓');}location.reload();}</script>`;
    res.send(layout(req.user, 'orders', 'Order ' + (order.order_number || ''), body));
  }));

  /* ------------------------------ reviews ----------------------------- */
  app.get('/api/reviews', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const rows = await db.q(
      `SELECT r.*, o.order_number FROM failed_order_reviews r JOIN orders o ON o.id = r.order_id
        WHERE o.store_id = ? ORDER BY r.created_at DESC LIMIT 200`, [store.id]);
    res.json({ reviews: rows });
  }));
  app.post('/api/reviews/:id/resolve', requireApi, wrap(async (req, res) => {
    const status = req.body.status === 'ignored' ? 'ignored' : 'resolved';
    await db.run('UPDATE failed_order_reviews SET status = ?, resolved_by = ?, resolved_at = datetime(\'now\'), updated_at = datetime(\'now\') WHERE id = ?',
      [status, req.user.id, req.params.id]);
    res.json({ ok: true });
  }));
  app.get('/reviews', requirePage, wrap(async (req, res) => {
    const store = await defaultStore();
    const rows = await db.q(
      `SELECT r.*, o.order_number FROM failed_order_reviews r JOIN orders o ON o.id = r.order_id
        WHERE o.store_id = ? ORDER BY r.created_at DESC LIMIT 200`, [store.id]);
    const body = `<h1>Review queue</h1><p class="sub">Orders that were NOT sent to a supplier — price moved, stock ran out, or no mapping. Nothing is ordered silently.</p>
    <div class="card"><table><tr><th>When</th><th>Order</th><th>Reason</th><th>Detail</th><th>Status</th><th></th></tr>
    ${rows.map((r) => `<tr><td>${esc(r.created_at)}</td><td><a href="/orders/${r.order_id}">${esc(r.order_number || r.order_id)}</a></td><td><span class="chip warn">${esc(r.reason)}</span></td><td><code>${esc(r.detail)}</code></td><td>${esc(r.status)}</td>
      <td>${r.status === 'open' ? `<button class="btn small gray" onclick="resolveReview('${r.id}','resolved')">Resolve</button> <button class="btn small gray" onclick="resolveReview('${r.id}','ignored')">Ignore</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="6">Queue is empty 🎉</td></tr>'}</table></div>
    <script>async function resolveReview(id,st){await fetch('/api/reviews/'+id+'/resolve',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({status:st})});location.reload();}</script>`;
    res.send(layout(req.user, 'reviews', 'Review Queue', body));
  }));

  /* ------------------------------ admin ------------------------------- */
  app.get('/api/providers', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    res.json({
      cj: await connections.publicStatus(store.id, 'cj'),
      aliexpress: await connections.publicStatus(store.id, 'aliexpress'),
    });
  }));
  app.post('/api/providers/:supplier', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const supplier = req.params.supplier;
    if (!connections.SUPPLIERS[supplier]) return res.status(404).json({ error: 'Unknown supplier.' });
    const status = await connections.saveCredentials(store.id, supplier, req.body || {}, req.user.id);
    res.json({ ok: true, status });
  }));
  app.post('/api/providers/:supplier/test', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const supplier = req.params.supplier;
    const creds = await connections.getCredentials(store.id, supplier);
    if (!creds) return res.status(400).json({ error: 'Not connected yet — save credentials first.' });
    creds._storeId = store.id;
    try {
      const result = supplier === 'cj' ? await cj.test(creds) : await ae.test(creds);
      await db.run('UPDATE supplier_connections SET status = \'connected\', last_test_at = datetime(\'now\'), updated_at = datetime(\'now\') WHERE store_id = ? AND supplier = ?',
        [store.id, supplier]);
      res.json(result);
    } catch (e) {
      await db.run('UPDATE supplier_connections SET status = \'error\', updated_at = datetime(\'now\') WHERE store_id = ? AND supplier = ?',
        [store.id, supplier]);
      res.status(400).json({ ok: false, error: e.message });
    }
  }));
  app.get('/admin/providers', requirePage, wrap(async (req, res) => {
    const store = await defaultStore();
    const statuses = {
      cj: await connections.publicStatus(store.id, 'cj'),
      aliexpress: await connections.publicStatus(store.id, 'aliexpress'),
    };
    function providerCard(key) {
      const st = statuses[key];
      const fields = Object.entries(st.fields).map(([fk, f]) => `
        <label>${esc(f.label)} ${f.set ? `<span class="chip ok">saved ${f.secret && f.hint ? esc(f.hint) : ''}</span>` : '<span class="chip mut">not set</span>'}</label>
        <input id="${key}_${fk}" type="${f.secret ? 'password' : 'text'}" placeholder="${f.set ? 'Leave blank to keep current value' : ''}" autocomplete="off">`).join('');
      return `<div class="card"><h2 style="margin-top:0">${esc(st.name)}</h2>
        <p class="sub">Status: <b>${esc(st.status)}</b>${st.lastTestAt ? ' · last test ' + esc(st.lastTestAt) : ''}. Credentials are stored AES-256 encrypted and never shown back.</p>
        ${fields}
        <button class="btn" onclick="saveProvider('${key}',this)">Save</button>
        <button class="btn gray" onclick="testProvider('${key}',this)">Test connection</button> <span id="${key}_msg"></span></div>`;
    }
    const body = `<h1>Admin · Providers</h1><p class="sub">Connect CJ Dropshipping and AliExpress. One harmless authenticated call is made by Test.</p>
    ${providerCard('cj')}${providerCard('aliexpress')}
    <script>
    async function saveProvider(key,btn){btn.disabled=true;const body={};
      document.querySelectorAll('input[id^="'+key+'_"]').forEach(function(inp){const v=inp.value.trim();if(v)body[inp.id.slice(key.length+1)]=v;});
      const r=await fetch('/api/providers/'+key,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const j=await r.json();
      document.getElementById(key+'_msg').textContent=r.ok?'Saved ✓':(j.error||'Failed');btn.disabled=false;if(r.ok)setTimeout(()=>location.reload(),600);}
    async function testProvider(key,btn){btn.disabled=true;const m=document.getElementById(key+'_msg');m.textContent='Testing…';
      const r=await fetch('/api/providers/'+key+'/test',{method:'POST'});const j=await r.json();
      m.textContent=r.ok?('✓ '+j.detail):('✗ '+(j.error||'Failed'));btn.disabled=false;}
    </script>`;
    res.send(layout(req.user, 'providers', 'Providers', body));
  }));
  app.get('/api/settings', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    res.json({ settings: db.parseSettings(store) });
  }));
  app.post('/api/settings', requireApi, wrap(async (req, res) => {
    const store = await defaultStore();
    const cur = db.parseSettings(store);
    const next = {
      ...cur,
      live_orders: !!req.body.liveOrders,
      price_tolerance_pct: req.body.priceTolerancePct != null ? Number(req.body.priceTolerancePct) : cur.price_tolerance_pct,
      price_flag_threshold_pct: req.body.priceFlagThresholdPct != null ? Number(req.body.priceFlagThresholdPct) : cur.price_flag_threshold_pct,
    };
    await db.run('UPDATE stores SET settings = ?, updated_at = datetime(\'now\') WHERE id = ?', [JSON.stringify(next), store.id]);
    await db.audit(req.user.id, store.id, 'settings_updated', 'store', store.id, next);
    res.json({ ok: true, settings: next });
  }));
  app.get('/admin/settings', requirePage, wrap(async (req, res) => {
    const store = await defaultStore();
    const s = db.parseSettings(store);
    const body = `<h1>Admin · Settings</h1><p class="sub">Store: ${esc(store.shop_name)} (${esc(store.shop_domain)})</p>
    <div class="card"><label style="display:block;margin-bottom:12px"><input type="checkbox" id="sLive" style="width:auto" ${s.live_orders ? 'checked' : ''}> <b>Live orders</b> — when ON, "Place to supplier" calls the real supplier order API. When OFF (default), placement is simulated and no real order is created.</label>
    <div class="row2"><div><label>Price tolerance for ordering (%) — live price may rise at most this much vs the snapshot before the order goes to review</label><input id="sTol" type="number" step="0.5" value="${s.price_tolerance_pct != null ? s.price_tolerance_pct : 5}"></div>
    <div><label>Price-change flag threshold (%) — Sync Now flags variants whose cost moved more than this</label><input id="sFlag" type="number" step="0.5" value="${s.price_flag_threshold_pct != null ? s.price_flag_threshold_pct : 5}"></div></div>
    <button class="btn" onclick="saveSettings(this)">Save settings</button> <span id="sMsg"></span></div>
    <script>async function saveSettings(btn){btn.disabled=true;
      const body={liveOrders:document.getElementById('sLive').checked,priceTolerancePct:parseFloat(document.getElementById('sTol').value),priceFlagThresholdPct:parseFloat(document.getElementById('sFlag').value)};
      const r=await fetch('/api/settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const j=await r.json();
      document.getElementById('sMsg').textContent=r.ok?'Saved ✓':(j.error||'Failed');btn.disabled=false;}</script>`;
    res.send(layout(req.user, 'settings', 'Settings', body));
  }));

  app.get('/health', (req, res) => res.json({ ok: true, app: 'dropsync' }));
  return app;
}

module.exports = { buildApp, signSession };
