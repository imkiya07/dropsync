'use strict';
/*
 * DropSync schema — SQLite dialect of the approved database design
 * (dsers-database-design.pdf v1.0). Same table names and field names as the
 * PostgreSQL design; dialect adaptations only:
 *   uuid PK        -> TEXT PRIMARY KEY (app-generated randomUUID)
 *   bigint identity-> INTEGER PRIMARY KEY AUTOINCREMENT
 *   numeric(12,2)  -> REAL (values always rounded to 2dp on write)
 *   jsonb / text[] -> TEXT holding JSON
 *   bytea (enc)    -> TEXT holding the v1.iv.tag.ct base64 envelope
 *   timestamptz    -> TEXT ISO-8601 (datetime('now'))
 * Partitioned tables in the PG design (price_history, sync_logs,
 * api_call_logs) are plain tables here with created_at indexes; monthly
 * partitioning arrives with the PostgreSQL move.
 */

const MIGRATIONS = [
  {
    id: '0001_initial_schema',
    statements: [
      /* ---------------- Group A · Accounts & Stores ---------------- */
      `CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        name TEXT,
        email_verified_at TEXT,
        last_login_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE stores (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL REFERENCES users(id),
        shop_domain TEXT NOT NULL UNIQUE,
        shop_name TEXT,
        access_token_enc TEXT,
        scopes TEXT,
        currency TEXT NOT NULL DEFAULT 'USD',
        timezone TEXT NOT NULL DEFAULT 'UTC',
        status TEXT NOT NULL DEFAULT 'active',
        settings TEXT NOT NULL DEFAULT '{}',
        installed_at TEXT NOT NULL DEFAULT (datetime('now')),
        uninstalled_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE store_users (
        store_id TEXT NOT NULL REFERENCES stores(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        role TEXT NOT NULL DEFAULT 'staff',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (store_id, user_id)
      )`,
      `CREATE TABLE supplier_connections (
        id TEXT PRIMARY KEY,
        store_id TEXT NOT NULL REFERENCES stores(id),
        supplier TEXT NOT NULL,
        external_account_id TEXT,
        credentials_enc TEXT,
        status TEXT NOT NULL DEFAULT 'connected',
        last_test_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (store_id, supplier)
      )`,
      `CREATE INDEX idx_connections_store ON supplier_connections (store_id)`,

      /* ---------------- Group B · Catalog ---------------- */
      `CREATE TABLE products (
        id TEXT PRIMARY KEY,
        store_id TEXT NOT NULL REFERENCES stores(id),
        shopify_product_id INTEGER,
        supplier TEXT NOT NULL,
        supplier_product_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        source_title TEXT,
        description_html TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        image_url TEXT,
        source_url TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        imported_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_synced_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (store_id, supplier, supplier_product_id)
      )`,
      `CREATE INDEX idx_products_store_status ON products (store_id, status)`,
      `CREATE INDEX idx_products_store_title ON products (store_id, title)`,
      `CREATE TABLE product_images (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        alt TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_images_product ON product_images (product_id, position)`,
      `CREATE TABLE product_variants (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        shopify_variant_id INTEGER,
        title TEXT NOT NULL DEFAULT '',
        options TEXT NOT NULL DEFAULT '{}',
        sku TEXT,
        weight_grams REAL,
        sell_price REAL,
        compare_at_price REAL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_variants_product ON product_variants (product_id)`,
      `CREATE TABLE supplier_offers (
        id TEXT PRIMARY KEY,
        variant_id TEXT NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
        supplier TEXT NOT NULL,
        supplier_sku TEXT,
        cost_price REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'USD',
        stock_qty INTEGER,
        shipping_cost REAL,
        ship_days_min INTEGER,
        ship_days_max INTEGER,
        warehouse_country TEXT,
        is_available INTEGER NOT NULL DEFAULT 1,
        last_checked_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (variant_id, supplier)
      )`,
      `CREATE INDEX idx_offers_stale ON supplier_offers (supplier, last_checked_at)`,
      `CREATE INDEX idx_offers_variant ON supplier_offers (variant_id)`,
      `CREATE TABLE supplier_mappings (
        id TEXT PRIMARY KEY,
        store_id TEXT NOT NULL REFERENCES stores(id),
        variant_id TEXT NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL REFERENCES supplier_connections(id),
        supplier_sku TEXT,
        is_primary INTEGER NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (variant_id, connection_id)
      )`,
      `CREATE INDEX idx_mappings_variant ON supplier_mappings (variant_id, is_primary, priority)`,
      `CREATE INDEX idx_mappings_store ON supplier_mappings (store_id)`,
      `CREATE TABLE price_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        offer_id TEXT NOT NULL REFERENCES supplier_offers(id) ON DELETE CASCADE,
        cost_price REAL NOT NULL,
        stock_qty INTEGER,
        recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_price_history_offer ON price_history (offer_id, recorded_at DESC)`,

      /* ---------------- Group C · Pricing ---------------- */
      `CREATE TABLE pricing_rules (
        id TEXT PRIMARY KEY,
        store_id TEXT NOT NULL REFERENCES stores(id),
        name TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'global',
        scope_ref TEXT,
        markup_type TEXT NOT NULL DEFAULT 'multiplier',
        markup_value REAL NOT NULL DEFAULT 1,
        min_margin REAL,
        add_shipping INTEGER NOT NULL DEFAULT 0,
        rounding TEXT NOT NULL DEFAULT 'none',
        priority INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_rules_store ON pricing_rules (store_id, is_active, priority)`,

      /* ---------------- Group D · Orders ---------------- */
      `CREATE TABLE orders (
        id TEXT PRIMARY KEY,
        store_id TEXT NOT NULL REFERENCES stores(id),
        shopify_order_id INTEGER,
        order_number TEXT,
        customer_name TEXT,
        customer_email TEXT,
        customer_phone TEXT,
        ship_address TEXT NOT NULL DEFAULT '{}',
        financial_status TEXT NOT NULL DEFAULT 'paid',
        fulfillment_status TEXT NOT NULL DEFAULT 'unfulfilled',
        total_price REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'USD',
        supplier_status TEXT NOT NULL DEFAULT 'unplaced',
        placed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (store_id, shopify_order_id)
      )`,
      `CREATE INDEX idx_orders_store_created ON orders (store_id, created_at DESC)`,
      `CREATE INDEX idx_orders_review ON orders (store_id, supplier_status) WHERE supplier_status IN ('failed','review')`,
      `CREATE TABLE order_items (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        variant_id TEXT REFERENCES product_variants(id),
        shopify_line_item_id INTEGER,
        title TEXT,
        sku TEXT,
        quantity INTEGER NOT NULL DEFAULT 1,
        unit_price REAL NOT NULL DEFAULT 0,
        cost_price_snapshot REAL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_items_order ON order_items (order_id)`,
      `CREATE TABLE supplier_orders (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        supplier TEXT NOT NULL,
        supplier_order_id TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'placed',
        total_cost REAL,
        currency TEXT NOT NULL DEFAULT 'USD',
        tracking_number TEXT,
        carrier TEXT,
        placed_at TEXT,
        shipped_at TEXT,
        delivered_at TEXT,
        raw_response TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (supplier, supplier_order_id)
      )`,
      `CREATE INDEX idx_supplier_orders_order ON supplier_orders (order_id)`,
      `CREATE INDEX idx_supplier_orders_tracking ON supplier_orders (tracking_number)`,
      `CREATE TABLE tracking_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_order_id TEXT NOT NULL REFERENCES supplier_orders(id) ON DELETE CASCADE,
        status TEXT,
        description TEXT,
        location TEXT,
        event_at TEXT,
        fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_tracking_supplier_order ON tracking_events (supplier_order_id, event_at DESC)`,
      `CREATE TABLE failed_order_reviews (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        reason TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'open',
        resolved_by TEXT REFERENCES users(id),
        resolved_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_reviews_order ON failed_order_reviews (order_id, status)`,

      /* ---------------- Group E · Sync & Jobs ---------------- */
      `CREATE TABLE webhook_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id TEXT REFERENCES stores(id),
        topic TEXT,
        shopify_event_id TEXT UNIQUE,
        payload TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'received',
        processed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE sync_jobs (
        id TEXT PRIMARY KEY,
        store_id TEXT REFERENCES stores(id),
        type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        payload TEXT NOT NULL DEFAULT '{}',
        attempts INTEGER NOT NULL DEFAULT 0,
        run_after TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_jobs_store_status ON sync_jobs (store_id, status, type)`,
      `CREATE TABLE sync_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id TEXT REFERENCES stores(id),
        job_id TEXT REFERENCES sync_jobs(id),
        entity_type TEXT,
        entity_id TEXT,
        action TEXT,
        result TEXT,
        detail TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_sync_logs_store ON sync_logs (store_id, created_at DESC)`,
      `CREATE INDEX idx_sync_logs_entity ON sync_logs (entity_type, entity_id)`,
      `CREATE TABLE api_call_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier TEXT,
        endpoint TEXT,
        store_id TEXT REFERENCES stores(id),
        status_code INTEGER,
        latency_ms INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_api_logs_supplier ON api_call_logs (supplier, created_at DESC)`,
      `CREATE TABLE import_batches (
        id TEXT PRIMARY KEY,
        store_id TEXT NOT NULL REFERENCES stores(id),
        source TEXT NOT NULL DEFAULT 'url_list',
        status TEXT NOT NULL DEFAULT 'running',
        total INTEGER NOT NULL DEFAULT 0,
        done INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_import_batches_store ON import_batches (store_id, created_at DESC)`,

      /* ---------------- Group F · Billing ---------------- */
      `CREATE TABLE plans (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        price_monthly REAL NOT NULL DEFAULT 0,
        product_limit INTEGER,
        order_limit INTEGER,
        store_limit INTEGER,
        features TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE subscriptions (
        id TEXT PRIMARY KEY,
        store_id TEXT NOT NULL UNIQUE REFERENCES stores(id),
        plan_id TEXT NOT NULL REFERENCES plans(id),
        status TEXT NOT NULL DEFAULT 'active',
        shopify_charge_id INTEGER,
        current_period_end TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE usage_counters (
        store_id TEXT NOT NULL REFERENCES stores(id),
        period_month TEXT NOT NULL,
        products_imported INTEGER NOT NULL DEFAULT 0,
        orders_placed INTEGER NOT NULL DEFAULT 0,
        sync_calls INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (store_id, period_month)
      )`,

      /* ---------------- Group G · System ---------------- */
      `CREATE TABLE notifications (
        id TEXT PRIMARY KEY,
        store_id TEXT REFERENCES stores(id),
        user_id TEXT REFERENCES users(id),
        type TEXT,
        title TEXT,
        body TEXT,
        read_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_notifications_store ON notifications (store_id, read_at)`,
      `CREATE TABLE audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT REFERENCES users(id),
        store_id TEXT REFERENCES stores(id),
        action TEXT,
        entity TEXT,
        entity_id TEXT,
        meta TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX idx_audit_store ON audit_logs (store_id, created_at DESC)`,
    ],
  },
];

module.exports = { MIGRATIONS };
