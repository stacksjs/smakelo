CREATE TABLE IF NOT EXISTS "taster_follows" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "follower_user_id" INTEGER NOT NULL,
  "followed_user_id" INTEGER NOT NULL,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE("follower_user_id", "followed_user_id")
);
CREATE INDEX IF NOT EXISTS "taster_follows_follower_idx" ON "taster_follows" ("follower_user_id");
CREATE INDEX IF NOT EXISTS "taster_follows_followed_idx" ON "taster_follows" ("followed_user_id");

CREATE TABLE IF NOT EXISTS "curated_lists" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "user_id" INTEGER NOT NULL,
  "slug" TEXT NOT NULL UNIQUE,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "city" TEXT NOT NULL DEFAULT '',
  "is_public" INTEGER NOT NULL DEFAULT 1,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "curated_lists_user_id_idx" ON "curated_lists" ("user_id");

CREATE TABLE IF NOT EXISTS "curated_list_items" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "curated_list_id" INTEGER NOT NULL,
  "business_id" INTEGER NOT NULL,
  "note" TEXT NOT NULL DEFAULT '',
  "recommended_dish" TEXT NOT NULL DEFAULT '',
  "position" INTEGER NOT NULL DEFAULT 0,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE("curated_list_id", "business_id")
);
CREATE INDEX IF NOT EXISTS "curated_list_items_list_idx" ON "curated_list_items" ("curated_list_id");

CREATE TABLE IF NOT EXISTS "waitlist_entries" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "business_id" INTEGER NOT NULL,
  "customer_id" INTEGER,
  "guest_name" TEXT NOT NULL,
  "party_size" INTEGER NOT NULL DEFAULT 2,
  "contact_phone" TEXT NOT NULL DEFAULT '',
  "quoted_wait_minutes" INTEGER NOT NULL DEFAULT 15,
  "status" TEXT NOT NULL DEFAULT 'waiting',
  "table_id" INTEGER,
  "notified_at" TEXT,
  "seated_at" TEXT,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "waitlist_entries_business_status_idx" ON "waitlist_entries" ("business_id", "status");

CREATE TABLE IF NOT EXISTS "loyalty_cards" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "business_id" INTEGER NOT NULL,
  "customer_id" INTEGER NOT NULL,
  "stamps" INTEGER NOT NULL DEFAULT 0,
  "lifetime_redemptions" INTEGER NOT NULL DEFAULT 0,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE("business_id", "customer_id")
);

CREATE TABLE IF NOT EXISTS "store_credits" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "customer_id" INTEGER NOT NULL,
  "business_id" INTEGER,
  "amount_cents" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'usd',
  "reason" TEXT NOT NULL DEFAULT '',
  "order_id" INTEGER,
  "expires_at" TEXT,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "store_credits_customer_idx" ON "store_credits" ("customer_id", "currency");

CREATE TABLE IF NOT EXISTS "membership_passes" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "user_id" INTEGER NOT NULL,
  "customer_id" INTEGER,
  "plan_code" TEXT NOT NULL DEFAULT 'local_coop_monthly',
  "status" TEXT NOT NULL DEFAULT 'active',
  "currency" TEXT NOT NULL DEFAULT 'usd',
  "monthly_cents" INTEGER NOT NULL DEFAULT 799,
  "waive_service_fee" INTEGER NOT NULL DEFAULT 1,
  "waive_priority_fee" INTEGER NOT NULL DEFAULT 1,
  "current_period_end" TEXT,
  "stripe_subscription_id" TEXT,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "membership_passes_user_status_idx" ON "membership_passes" ("user_id", "status");

CREATE TABLE IF NOT EXISTS "referrals" (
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

CREATE TABLE IF NOT EXISTS "push_devices" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "user_id" INTEGER,
  "customer_id" INTEGER,
  "courier_id" INTEGER,
  "business_id" INTEGER,
  "platform" TEXT NOT NULL DEFAULT 'ios',
  "token" TEXT NOT NULL,
  "locale" TEXT NOT NULL DEFAULT 'en',
  "active" INTEGER NOT NULL DEFAULT 1,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE("platform", "token")
);
CREATE INDEX IF NOT EXISTS "push_devices_courier_idx" ON "push_devices" ("courier_id", "active");
CREATE INDEX IF NOT EXISTS "push_devices_business_idx" ON "push_devices" ("business_id", "active");
CREATE INDEX IF NOT EXISTS "push_devices_user_idx" ON "push_devices" ("user_id", "active");
