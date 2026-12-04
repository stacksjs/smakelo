-- Surplus rescue bags (Too Good To Go style), restaurant stories, 5-stamp percentage loyalty, and restaurant-to-restaurant referrals.

CREATE TABLE IF NOT EXISTS "surplus_bags" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "business_id" INTEGER NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "original_price_cents" INTEGER NOT NULL,
  "rescue_price_cents" INTEGER NOT NULL,
  "quantity_total" INTEGER NOT NULL DEFAULT 1,
  "quantity_remaining" INTEGER NOT NULL DEFAULT 1,
  "pickup_start" TEXT NOT NULL DEFAULT '19:30',
  "pickup_end" TEXT NOT NULL DEFAULT '21:00',
  "dietary_tags" TEXT NOT NULL DEFAULT '[]',
  "is_active" INTEGER NOT NULL DEFAULT 1,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "surplus_bags_active_idx"
  ON "surplus_bags" ("is_active", "quantity_remaining", "business_id");

CREATE TABLE IF NOT EXISTS "surplus_reservations" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "surplus_bag_id" INTEGER NOT NULL,
  "customer_id" INTEGER NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 1,
  "total_cents" INTEGER NOT NULL,
  "pickup_code" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'reserved',
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "surplus_reservations_bag_idx"
  ON "surplus_reservations" ("surplus_bag_id", "customer_id");

CREATE TABLE IF NOT EXISTS "merchant_referrals" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "referrer_business_id" INTEGER NOT NULL,
  "code" TEXT NOT NULL UNIQUE,
  "referred_business_name" TEXT NOT NULL DEFAULT '',
  "referred_business_id" INTEGER,
  "bonus_cents" INTEGER NOT NULL DEFAULT 5000,
  "currency" TEXT NOT NULL DEFAULT 'usd',
  "status" TEXT NOT NULL DEFAULT 'open',
  "qualified_order_id" INTEGER,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "qualified_at" TEXT
);

CREATE INDEX IF NOT EXISTS "merchant_referrals_referrer_idx"
  ON "merchant_referrals" ("referrer_business_id", "status");

ALTER TABLE "businesses" ADD COLUMN "loyalty_reward_percent" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "businesses" ADD COLUMN "story_headline" TEXT NOT NULL DEFAULT '';
ALTER TABLE "businesses" ADD COLUMN "story_body" TEXT NOT NULL DEFAULT '';
ALTER TABLE "businesses" ADD COLUMN "owner_name" TEXT NOT NULL DEFAULT '';
ALTER TABLE "businesses" ADD COLUMN "team_photo_url" TEXT NOT NULL DEFAULT '';
ALTER TABLE "businesses" ADD COLUMN "owner_favorite_dish" TEXT NOT NULL DEFAULT '';

ALTER TABLE "partner_inquiries" ADD COLUMN "referral_code" TEXT NOT NULL DEFAULT '';
