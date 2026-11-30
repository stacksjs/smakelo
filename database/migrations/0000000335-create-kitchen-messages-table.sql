CREATE TABLE IF NOT EXISTS "kitchen_messages" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "order_id" INTEGER NOT NULL,
  "sender" TEXT NOT NULL CHECK ("sender" IN ('buyer', 'merchant')),
  "body" TEXT NOT NULL,
  "read_at" TEXT,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY ("order_id") REFERENCES "orders" ("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_kitchen_messages_order_id" ON "kitchen_messages" ("order_id", "id");
