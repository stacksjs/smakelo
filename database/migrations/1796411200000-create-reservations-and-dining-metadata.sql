-- Dine-out table reservations, menu photo cashback rewards, and structured dining metadata.
CREATE TABLE IF NOT EXISTS "table_reservations" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT not null,
  "business_id" INTEGER not null REFERENCES "businesses"("id") ON DELETE CASCADE,
  "customer_id" INTEGER REFERENCES "customers"("id") ON DELETE SET NULL,
  "guest_name" TEXT not null,
  "guest_phone" TEXT not null default '',
  "party_size" INTEGER not null default 2,
  "reserved_date" TEXT not null,
  "time_slot" TEXT not null,
  "status" TEXT not null default 'confirmed',
  "confirmation_code" TEXT not null,
  "cashback_percent" INTEGER not null default 0,
  "cashback_cap_cents" INTEGER not null default 0,
  "notes" TEXT not null default '',
  "created_at" TEXT not null default CURRENT_TIMESTAMP,
  "updated_at" TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS "table_reservations_uuid_unique" ON "table_reservations" ("uuid");
CREATE INDEX IF NOT EXISTS "table_reservations_business_slot_index" ON "table_reservations" ("business_id", "reserved_date", "time_slot");
CREATE INDEX IF NOT EXISTS "table_reservations_customer_index" ON "table_reservations" ("customer_id", "id");

CREATE TABLE IF NOT EXISTS "menu_photo_submissions" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT not null,
  "business_id" INTEGER not null REFERENCES "businesses"("id") ON DELETE CASCADE,
  "product_id" INTEGER not null REFERENCES "products"("id") ON DELETE CASCADE,
  "order_id" INTEGER REFERENCES "orders"("id") ON DELETE SET NULL,
  "customer_id" INTEGER REFERENCES "customers"("id") ON DELETE SET NULL,
  "photo_url" TEXT not null default '',
  "caption" TEXT not null default '',
  "status" TEXT not null default 'pending',
  "reward_cents" INTEGER not null default 300,
  "created_at" TEXT not null default CURRENT_TIMESTAMP,
  "updated_at" TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS "menu_photo_submissions_uuid_unique" ON "menu_photo_submissions" ("uuid");
CREATE INDEX IF NOT EXISTS "menu_photo_submissions_customer_product_index" ON "menu_photo_submissions" ("customer_id", "product_id");

ALTER TABLE "businesses" ADD COLUMN "dining_details_json" TEXT not null default '{}';
