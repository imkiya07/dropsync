'use strict';
/*
 * AliExpress Open Platform client — two API families behind one signer:
 *
 * 1) Affiliate API (app key + app secret ONLY — no user token):
 *      aliexpress.affiliate.product.query        (keyword search)
 *      aliexpress.affiliate.productdetail.get    (detail by product id)
 *    This is what powers search + import in Phase 1.
 *
 * 2) Dropship (DS) API (app key/secret + a dropshipper access_token from
 *    seller OAuth — the token is an optional connection field):
 *      aliexpress.ds.product.get                 (DS detail, incl. SKUs)
 *      aliexpress.ds.trade.order.create          (LIVE order placement)
 *
 * Gateway: POST https://api-sg.aliexpress.com/sync (TOP protocol).
 * Signature: HMAC-SHA256 — sort all params by name, concatenate name+value
 * with no separators, HMAC with the app secret, UPPERCASE hex. The
 * session/access_token parameter is excluded from the signature per TOP
 * convention. Timestamps are 'yyyy-MM-dd HH:mm:ss' in GMT+8.
 */
const crypto = require('crypto');
const { fetchJson, money, intOrNull } = require('./http');
const db = require('./db');

function base() { return process.env.AE_API_BASE || 'https://api-sg.aliexpress.com'; }

function sign(params, appSecret) {
  const keys = Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'access_token' && k !== 'session' && params[k] != null && params[k] !== '')
    .sort();
  const baseStr = keys.map((k) => k + String(params[k])).join('');
  return crypto.createHmac('sha256', appSecret).update(baseStr, 'utf8').digest('hex').toUpperCase();
}

function timestamp() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

async function call(cfg, method, biz, { useToken } = {}) {
  if (!cfg.appKey || !cfg.appSecret) throw new Error('AliExpress is not configured: save App Key + App Secret in Admin → Providers.');
  const params = {
    method,
    app_key: cfg.appKey,
    timestamp: timestamp(),
    format: 'json',
    v: '2.0',
    sign_method: 'hmac-sha256',
    ...(biz || {}),
  };
  if (useToken) {
    if (!cfg.accessToken) throw new Error('This AliExpress DS call needs a dropshipper access token (seller OAuth) — add it in Admin → Providers.');
    params.access_token = cfg.accessToken;
  }
  params.sign = sign(params, cfg.appSecret);
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) body.set(k, String(v));
  const started = Date.now();
  let json;
  try {
    json = await fetchJson(`${base()}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: body.toString(),
    });
  } catch (e) {
    await db.logApiCall('aliexpress', method, cfg._storeId, e.statusCode || null, Date.now() - started);
    throw e;
  }
  await db.logApiCall('aliexpress', method, cfg._storeId, 200, Date.now() - started);
  if (json && json.error_response) {
    const er = json.error_response;
    throw new Error('AliExpress API error: ' + (er.sub_msg || er.msg || ('code ' + er.code)));
  }
  const respKey = method.replace(/\./g, '_') + '_response';
  const resp = json && json[respKey];
  if (!resp) throw new Error('AliExpress returned an unexpected response shape.');
  if (resp.resp_code != null && Number(resp.resp_code) !== 200) {
    throw new Error('AliExpress API error: ' + (resp.resp_msg || ('resp_code ' + resp.resp_code)));
  }
  return resp.resp_result && resp.resp_result.result;
}

const FIELDS = 'product_id,product_title,product_main_image_url,target_sale_price,target_original_price,product_detail_url,shop_id,shop_title,first_level_category_name,second_level_category_name';

function normalizeAffiliate(p) {
  return {
    supplier: 'aliexpress',
    supplierProductId: String(p.product_id),
    title: p.product_title || '',
    imageUrl: p.product_main_image_url || null,
    price: money(p.target_sale_price),
    category: p.first_level_category_name || null,
    sourceUrl: p.product_detail_url || null,
    shopName: p.shop_title || null,
  };
}

async function search(cfg, opts) {
  const biz = {
    keywords: opts.keyword || undefined,
    page_no: String(opts.page || 1),
    page_size: String(Math.min(50, Math.max(1, opts.pageSize || 20))),
    fields: FIELDS,
    target_currency: 'USD',
    target_language: 'EN',
    ship_to_country: 'US',
  };
  if (cfg.trackingId) biz.tracking_id = cfg.trackingId;
  for (const k of Object.keys(biz)) if (biz[k] === undefined) delete biz[k];
  const result = await call(cfg, 'aliexpress.affiliate.product.query', biz);
  const products = (result && result.products && result.products.product) || [];
  return {
    items: products.map((p) => {
      const n = normalizeAffiliate(p);
      return { supplier: 'aliexpress', supplierProductId: n.supplierProductId, title: n.title, imageUrl: n.imageUrl, price: n.price, category: n.category, stock: null };
    }),
    total: intOrNull(result && result.total_record_count),
    page: opts.page || 1,
    totalPages: intOrNull(result && result.total_page_no),
  };
}

/* Detail for import. Affiliate detail has no SKU variants and no stock —
 * the product becomes a single "Default" variant with stock unknown (null).
 * Nothing is invented. */
async function detail(cfg, productId) {
  const result = await call(cfg, 'aliexpress.affiliate.productdetail.get', {
    product_id: String(productId),
    target_currency: 'USD',
    target_language: 'EN',
    country: 'US',
    ...(cfg.trackingId ? { tracking_id: cfg.trackingId } : {}),
    fields: FIELDS,
  });
  const p = result && result.product;
  if (!p) throw new Error('AliExpress returned no product for that id.');
  const n = normalizeAffiliate(p);
  return {
    supplier: 'aliexpress',
    supplierProductId: n.supplierProductId,
    title: n.title,
    descriptionHtml: null,
    imageUrl: n.imageUrl,
    images: n.imageUrl ? [n.imageUrl] : [],
    category: n.category,
    sourceUrl: n.sourceUrl || `https://www.aliexpress.com/item/${n.supplierProductId}.html`,
    variants: [{
      vid: n.supplierProductId, name: 'Default', sku: n.supplierProductId,
      imageUrl: n.imageUrl, price: n.price, weightGrams: null, stock: null,
    }],
  };
}

/* DS product detail — requires the dropshipper access token. Returns the
 * raw DS result (SKU-level data) for callers that have a token. */
async function dsProductGet(cfg, productId) {
  return call(cfg, 'aliexpress.ds.product.get', {
    product_id: String(productId),
    target_currency: 'USD',
    target_language: 'en_US',
    country_code: 'US',
  }, { useToken: true });
}

/* LIVE DS order placement — only called when live_orders is ON. */
async function dsCreateOrder(cfg, order, items) {
  const addr = order.shipAddress || {};
  const productItems = items.map((it) => ({
    product_id: Number(it.supplierProductId) || it.supplierProductId,
    product_count: it.quantity,
    sku_attr: it.supplierSku || undefined,
  }));
  const result = await call(cfg, 'aliexpress.ds.trade.order.create', {
    param_place_order_request4_open_api_d_t_o: JSON.stringify({
      logistics_address: {
        address: addr.address1 || '',
        city: addr.city || '',
        country: addr.countryCode || 'US',
        full_name: order.customer_name || addr.name || '',
        mobile_no: order.customer_phone || addr.phone || '',
        phone_country: '+1',
        province: addr.province || '',
        zip: addr.zip || '',
      },
      product_items: productItems,
    }),
  }, { useToken: true });
  const oid = result && (result.order_id || (result.result && result.result.order_id));
  return { supplierOrderId: oid != null ? String(oid) : null, raw: result };
}

async function test(cfg) {
  const r = await search(cfg, { keyword: 'phone case', page: 1, pageSize: 1 });
  return { ok: true, detail: `AliExpress affiliate query OK (${r.total != null ? r.total : '?'} matches for a probe keyword).` };
}

module.exports = { sign, timestamp, call, search, detail, dsProductGet, dsCreateOrder, test };
