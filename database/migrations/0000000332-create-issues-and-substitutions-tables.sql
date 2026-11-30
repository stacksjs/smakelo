CREATE TABLE IF NOT EXISTS "order_issues" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "order_id" INTEGER NOT NULL,
  "customer_id" INTEGER NOT NULL,
  "category" TEXT NOT NULL,
  "affected_items_json" TEXT NOT NULL DEFAULT '[]',
  "description" TEXT NOT NULL DEFAULT '',
  "photo_uuid" TEXT,
  "requested_cents" INTEGER NOT NULL DEFAULT 0,
  "approved_cents" INTEGER NOT NULL DEFAULT 0,
  "tax_refund_cents" INTEGER NOT NULL DEFAULT 0,
  "fee_refund_cents" INTEGER NOT NULL DEFAULT 0,
  "fault_party" TEXT NOT NULL DEFAULT 'platform',
  "resolution_type" TEXT NOT NULL DEFAULT 'pending_review',
  "risk_score" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'open',
  "stripe_refund_id" TEXT,
  "resolved_at" TEXT,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "order_issues_order_id_idx" ON "order_issues" ("order_id");
CREATE INDEX IF NOT EXISTS "order_issues_customer_id_idx" ON "order_issues" ("customer_id");
CREATE INDEX IF NOT EXISTS "order_issues_status_idx" ON "order_issues" ("status");

CREATE TABLE IF NOT EXISTS "order_substitutions" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "order_id" INTEGER NOT NULL,
  "order_item_id" INTEGER NOT NULL,
  "replacement_product_id" INTEGER,
  "replacement_name" TEXT NOT NULL DEFAULT '',
  "delta_cents" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'proposed',
  "note" TEXT NOT NULL DEFAULT '',
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "order_substitutions_order_id_idx" ON "order_substitutions" ("order_id");

CREATE TABLE IF NOT EXISTS "review_flags" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "business_review_id" INTEGER NOT NULL,
  "customer_id" INTEGER NOT NULL,
  "reason" TEXT NOT NULL,
  "details" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'pending',
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "review_flags_review_id_idx" ON "review_flags" ("business_review_id");
CREATE INDEX IF NOT EXISTS "review_flags_status_idx" ON "review_flags" ("status");
