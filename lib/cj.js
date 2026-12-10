'use strict';
/*
 * CJ Dropshipping Open API 2.0 client.
 * Facts (verified against developers.cjdropshipping.com, same as DropScout):
 *   Base: https://developers.cjdropshipping.com/api2.0/v1
 *   Auth: POST /authentication/getAccessToken {apiKey} -> data.accessToken;
 *         every other call carries header CJ-Access-Token.
 *         A pre-issued access token can also be pasted directly (cfg.accessToken).
 *   Envelope: {code, result, message, data, success}; success ⇔ code 200.
 *   Search: GET /product/listV2 · Detail: GET /product/query?pid=
 *   Variants: GET /product/variant/query?pid=
 *   Freight: POST /logistic/freightCalculate
 *   Order (live mode only): POST /order/createOrderV2
 * Every call is written to api_call_logs by the caller-facing wrapper when a
 * storeId is supplied via cfg._storeId.
 */
const { fetchJson, money, intOrNull } = require('./http');
const db = require('./db');

function base() { return process.env.CJ_API_BASE || 'https://developers.cjdropshipping.com/api2.0/v1'; }

const tokenCache = new Map(); // apiKey -> { token, expiresAt }
async function getToken(cfg) {
  if (cfg.accessToken) return cfg.accessToken;
  if (!cfg.apiKey) throw new Error('CJ is not configured: save an API key (or access token) in Admin → Providers.');
  const cached = tokenCache.get(cfg.apiKey);
  if (cached && cached.expiresAt > Date.now() + 60 * 1000) return cached.token;
  const started = Date.now();
  let json;
  try {
    json = await fetchJson(`${base()}/authentication/getAccessToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: cfg.apiKey }),
    });
  } catch (e) {
    await db.logApiCall('cj', 'POST /authentication/getAccessToken', cfg._storeId, e.statusCode || null, Date.now() - started);
    throw e;
  }
  await db.logApiCall('cj', 'POST /authentication/getAccessToken', cfg._storeId, 200, Date.now() - started);
  if (!json || json.code !== 200 || !json.data || !json.data.accessToken) {
    throw new Error('CJ token request failed: ' + ((json && json.message) || 'unexpected response'));
  }
  let expiresAt = Date.now() + 24 * 60 * 60 * 1000;
  const exp = json.data.accessTokenExpiryDate ? Date.parse(json.data.accessTokenExpiryDate) : NaN;
  if (Number.isFinite(exp) && exp > Date.now()) expiresAt = exp;
  tokenCache.set(cfg.apiKey, { token: json.data.accessToken, expiresAt });
  return json.data.accessToken;
}

async function call(cfg, method, pathname, { query, body } = {}) {
  const token = await getToken(cfg);
  const url = new URL(base() + pathname);
  if (query) for (const [k, v] of Object.entries(query)) if (v != null && v !== '') url.searchParams.set(k, String(v));
  const started = Date.now();
  let json;
  try {
    json = await fetchJson(url.toString(), {
      method,
      headers: { 'CJ-Access-Token': token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    await db.logApiCall('cj', `${method} ${pathname}`, cfg._storeId, e.statusCode || null, Date.now() - started);
    throw e;
  }
  await db.logApiCall('cj', `${method} ${pathname}`, cfg._storeId, json && json.code ? json.code : 200, Date.now() - started);
  if (!json || json.code !== 200) {
    throw new Error('CJ API error: ' + ((json && json.message) || `code ${json && json.code}`));
  }
  return json.data;
}

function normalizeVariant(v) {
  return {
    vid: v.vid != null ? String(v.vid) : null,
    name: v.variantNameEn || v.variantKey || '',
    sku: v.variantSku || null,
    imageUrl: v.variantImage || null,
    price: money(v.variantSellPrice),
    weightGrams: v.variantWeight != null ? Number(v.variantWeight) : null,
    stock: intOrNull(v.variantInventory != null ? v.variantInventory : (v.inventory != null ? v.inventory : v.stock)),
  };
}

async function search(cfg, opts) {
  const data = await call(cfg, 'GET', '/product/listV2', {
    query: {
      keyWord: opts.keyword || undefined,
      page: opts.page || 1,
      size: Math.min(100, Math.max(1, opts.pageSize || 20)),
      countryCode: 'US',
    },
  });
  const groups = Array.isArray(data && data.content) ? data.content : [];
  const items = [];
  for (const g of groups) {
    for (const p of (g && g.productList) || []) {
      items.push({
        supplier: 'cj',
        supplierProductId: String(p.id),
        title: p.nameEn || '',
        imageUrl: p.bigImage || null,
        price: money(p.sellPrice != null ? p.sellPrice : p.nowPrice),
        category: p.threeCategoryName || p.oneCategoryName || null,
        stock: intOrNull(p.warehouseInventoryNum),
      });
    }
  }
  return { items, total: intOrNull(data && data.totalRecords), page: opts.page || 1, totalPages: intOrNull(data && data.totalPages) };
}

async function detail(cfg, pid) {
  const data = await call(cfg, 'GET', '/product/query', { query: { pid } });
  if (!data) throw new Error('CJ returned no product for that id.');
  let variants = [];
  try {
    const vdata = await call(cfg, 'GET', '/product/variant/query', { query: { pid } });
    const vlist = Array.isArray(vdata) ? vdata : (vdata && vdata.variants) || [];
    variants = vlist.map(normalizeVariant);
  } catch (e) { /* fall back to embedded variants */ }
  if (!variants.length && Array.isArray(data.variants)) variants = data.variants.map(normalizeVariant);
  if (!variants.length) {
    variants = [{
      vid: null, name: data.productNameEn || 'Default', sku: data.productSku || null,
      imageUrl: data.bigImage || null, price: money(data.sellPrice),
      weightGrams: data.productWeight != null ? Number(data.productWeight) : null,
      stock: intOrNull(data.warehouseInventoryNum),
    }];
  }
  const productStock = intOrNull(data.warehouseInventoryNum);
  for (const v of variants) if (v.stock == null) v.stock = productStock;
  return {
    supplier: 'cj',
    supplierProductId: String(data.pid || pid),
    title: data.productNameEn || '',
    descriptionHtml: data.description || null,
    imageUrl: data.bigImage || null,
    images: Array.isArray(data.productImageSet) ? data.productImageSet : (data.bigImage ? [data.bigImage] : []),
    category: data.categoryName || null,
    sourceUrl: `https://cjdropshipping.com/product/${data.pid || pid}`,
    variants,
  };
}

/* Cheapest freight option for one variant to a country (default US). */
async function freight(cfg, vid, quantity, countryCode) {
  if (!vid) return null;
  const data = await call(cfg, 'POST', '/logistic/freightCalculate', {
    body: { countryCode: countryCode || 'US', products: [{ vid: String(vid), quantity: Math.max(1, quantity || 1) }] },
  });
  const list = Array.isArray(data) ? data : (data && (data.freightList || data.list)) || [];
  const opts = list.map((f) => ({
    name: f.logisticName || f.name || '',
    price: money(f.logisticPrice != null ? f.logisticPrice : f.price),
    aging: f.logisticAging || f.aging || null,
  })).filter((f) => f.price != null);
  if (!opts.length) return null;
  opts.sort((a, b) => a.price - b.price);
  return opts[0];
}

function parseDays(aging) {
  if (!aging) return { min: null, max: null };
  const nums = String(aging).match(/\d+/g);
  if (!nums) return { min: null, max: null };
  if (nums.length === 1) return { min: Number(nums[0]), max: Number(nums[0]) };
  return { min: Number(nums[0]), max: Number(nums[1]) };
}

/* LIVE order placement — only called when the store's live_orders setting
 * is ON. Payload shape per CJ createOrderV2 docs. */
async function createOrder(cfg, order, items) {
  const addr = order.shipAddress || {};
  const body = {
    orderNumber: order.id,
    shippingCountryCode: addr.countryCode || 'US',
    shippingCountry: addr.country || 'United States',
    shippingProvince: addr.province || '',
    shippingCity: addr.city || '',
    shippingAddress: addr.address1 || '',
    shippingAddress2: addr.address2 || '',
    shippingCustomerName: order.customer_name || addr.name || '',
    shippingZip: addr.zip || '',
    shippingPhone: order.customer_phone || addr.phone || '',
    remark: 'DropSync order ' + (order.order_number || order.id),
    products: items.map((it) => ({ vid: it.supplierVid, quantity: it.quantity })),
  };
  const data = await call(cfg, 'POST', '/order/createOrderV2', { body });
  return { supplierOrderId: data && (data.orderId || data.orderNumber) ? String(data.orderId || data.orderNumber) : null, raw: data };
}

async function test(cfg) {
  const token = await getToken(cfg);
  return { ok: true, detail: 'CJ access token received (…' + String(token).slice(-4) + ').' };
}

module.exports = { search, detail, freight, parseDays, createOrder, test, getToken, _tokenCache: tokenCache };
