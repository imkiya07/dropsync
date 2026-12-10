# DropSync — Phase 1

DSers/AutoDS-style dropshipping automation for a Shopify store, with **two
suppliers: CJ Dropshipping and AliExpress**. Built to the approved database
design (`dsers-database-design.pdf` v1.0): same table names and fields,
implemented in the SQLite dialect of `@libsql/client` (local file for dev,
Turso in production — the PostgreSQL move keeps the same schema).

## Run

```bash
npm install
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-strong-password' \
APP_ENC_KEY='a-long-random-secret' SESSION_SECRET='another-secret' \
npm start            # http://localhost:3000
npm test             # node:test suite against mocked supplier APIs
```

### Environment variables

| Var | Purpose |
|---|---|
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Owner account seeded on first boot |
| `APP_ENC_KEY` | AES-256-GCM key for stored supplier credentials (64-char hex, base64 32-byte, or any passphrase — SHA-256 derived) |
| `SESSION_SECRET` | Cookie-session HMAC secret |
| `DATABASE_URL` | `file:./data/dropsync.db` locally, or `libsql://…` (Turso) + `DATABASE_AUTH_TOKEN` |
| `DB_PATH` | Alternative local DB path when `DATABASE_URL` is unset |
| `PORT` | Default 3000 |
| `CJ_API_BASE` / `AE_API_BASE` | Supplier API base-URL overrides (tests point these at a stub) |

## What Phase 1 does

- **Auth** — single owner account, scrypt password hash, signed cookie session.
- **Admin → Providers** — CJ (API key, or a pasted access token) and
  AliExpress (App Key + App Secret, optional affiliate Tracking ID, optional
  dropshipper Access Token). Credentials are stored AES-256-GCM encrypted and
  are **write-only**: every API response shows masked hints (`••••9876`),
  never values. Each provider has a **Test** button that makes one harmless
  authenticated call (CJ: token exchange; AliExpress: a 1-item probe query).
- **Import** — paste a CJ or AliExpress product ID/URL, or keyword-search
  either supplier and import from results. Import saves product, images,
  variants, current offers, and a primary supplier mapping; progress lands in
  `import_batches`. Re-importing the same product **dedupes** on
  `UNIQUE (store_id, supplier, supplier_product_id)` and refreshes it.
- **Pricing rules** — multiplier / percent / fixed markup, optional
  add-shipping, rounding (`.99` / `.95` / nearest / none), min-margin floor,
  scope (product > category > global) with priority. *Apply* recomputes every
  variant's `sell_price`. Every supplier price refresh appends `price_history`
  and a `sync_logs` row.
- **Products** — list with cost range, stock, sell price and margin; product
  detail with variants, offers, mapping, and price history. **Sync Now**
  re-fetches the supplier offer; a cost move beyond the store's flag
  threshold creates a notification.
- **Orders** — manual test orders (Phase 1; Shopify webhook intake arrives
  with the Shopify app). *Place to supplier* first **re-checks live price and
  stock**: no mapping, out of stock, or a live price risen beyond the store
  tolerance (default 5%) sends the order to the **Review Queue**
  (`failed_order_reviews`) and orders nothing.

## Live vs simulated ordering — read this

`stores.settings.live_orders` defaults to **OFF**. While OFF, placement runs
the full re-check and then writes `supplier_orders` rows with status
**`simulated`** — *no real supplier order API is called*. Turn it ON in
Admin → Settings only when you mean it: placement then calls CJ
`createOrderV2` / AliExpress `ds.trade.order.create` for real. CJ order
calls key variants by CJ **vid**, so `supplier_offers.supplier_sku` /
`supplier_mappings.supplier_sku` store the vid for CJ.

## AliExpress API notes (facts + assumptions)

- **Search works with app-only auth** via the Affiliate API
  (`aliexpress.affiliate.product.query`), as does detail
  (`aliexpress.affiliate.productdetail.get`) — both are implemented and used
  for search + import.
- The Affiliate API returns **no SKU variants and no stock**, so an imported
  AliExpress product becomes a single "Default" variant with `stock_qty`
  NULL (unknown) — never invented. Order re-checks therefore skip the stock
  test for AliExpress items.
- The **DS (dropship) API** client is implemented too —
  `aliexpress.ds.product.get` and `aliexpress.ds.trade.order.create` — but
  DS calls require a dropshipper **access token** from seller OAuth (the
  optional connection field). Without it, DS calls raise a clear error.
- Signing is the TOP `/sync` gateway scheme: sort params, concatenate
  name+value, HMAC-SHA256 with the app secret, uppercase hex; the
  `access_token`/`session` parameter is excluded from the signature per TOP
  convention (**assumption**, to be confirmed against a live DS app).
- Timestamps are sent in GMT+8 (`yyyy-MM-dd HH:mm:ss`) per TOP docs.

## CJ API facts (from the official docs, via DropScout's verified adapter)

- Auth: `POST /authentication/getAccessToken {apiKey}` → `data.accessToken`;
  all other calls carry the `CJ-Access-Token` header. Tokens are cached
  in-process (the token endpoint is rate-limited).
- Envelope `{code, result, message, data}`; success ⇔ `code === 200`.
- Search `GET /product/listV2`, detail `GET /product/query`, variants
  `GET /product/variant/query`, freight `POST /logistic/freightCalculate`
  (cheapest option wins), order `POST /order/createOrderV2` (live mode only).
- Variant inventory is read from `variantInventory` (falling back to
  product-level `warehouseInventoryNum`) — field names vary across CJ API
  revisions, so both are read and absence stays NULL.

## Layout

```
server.js            entry point (migrate + seed + listen)
app.js               Express app: auth, pages, JSON APIs
lib/db.js            libsql client, migrations runner, seed, usage/audit/sync log helpers
lib/migrations.js    the approved schema (27 tables), SQLite dialect
lib/crypto.js        AES-256-GCM credential vault, scrypt passwords, masked hints
lib/connections.js   supplier credential storage (write-only) + masked status
lib/cj.js            CJ Dropshipping client
lib/aliexpress.js    AliExpress client (TOP signing; affiliate + DS methods)
lib/catalog.js       import + sync write path (dedupe, history, pricing on change)
lib/pricing.js       pricing engine (markup, rounding, min margin, rule precedence)
lib/orders.js        test orders + place-to-supplier flow with review queue
lib/views.js         navy UI shell (#14283F / #2684FF, Inter)
test/                node:test — stub supplier server; no live calls
```

## Not in Phase 1

Shopify OAuth + webhook order intake, BullMQ workers (sync is on-demand via
Sync Now; `sync_jobs` table is in place), tracking polling, bulk import,
multi-store UI (schema is multi-tenant already; one default store is seeded).
