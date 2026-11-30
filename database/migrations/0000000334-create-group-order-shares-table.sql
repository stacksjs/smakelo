CREATE TABLE IF NOT EXISTS "group_order_shares" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "group_order_id" INTEGER NOT NULL,
  "member_key" TEXT NOT NULL,
  "member_name" TEXT NOT NULL,
  "subtotal_cents" INTEGER NOT NULL DEFAULT 0,
  "fee_share_cents" INTEGER NOT NULL DEFAULT 0,
  "tax_share_cents" INTEGER NOT NULL DEFAULT 0,
  "tip_share_cents" INTEGER NOT NULL DEFAULT 0,
  "amount_cents" INTEGER NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'usd',
  "status" TEXT NOT NULL DEFAULT 'pending',
  "stripe_session_id" TEXT,
  "stripe_payment_intent_id" TEXT,
  "paid_at" TEXT,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE("group_order_id", "member_key")
);
CREATE INDEX IF NOT EXISTS "group_order_shares_group_idx" ON "group_order_shares" ("group_order_id");
