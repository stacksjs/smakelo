CREATE TABLE IF NOT EXISTS "order_referrals" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "referrer_customer_id" INTEGER NOT NULL,
  "referee_customer_id" INTEGER,
  "code" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "reward_cents" INTEGER NOT NULL DEFAULT 1000,
  "currency" TEXT NOT NULL DEFAULT 'usd',
  "order_id" INTEGER,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "order_referrals_referrer_idx" ON "order_referrals" ("referrer_customer_id");
