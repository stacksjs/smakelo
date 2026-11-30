ALTER TABLE "businesses" ADD COLUMN "orders_paused_until" TEXT;
ALTER TABLE "businesses" ADD COLUMN "busy_prep_bump_minutes" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "businesses" ADD COLUMN "printer_host" TEXT;
ALTER TABLE "businesses" ADD COLUMN "printer_port" INTEGER NOT NULL DEFAULT 9100;
ALTER TABLE "businesses" ADD COLUMN "loyalty_target_stamps" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "businesses" ADD COLUMN "loyalty_reward_cents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "businesses" ADD COLUMN "loyalty_min_order_cents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "businesses" ADD COLUMN "accepts_waitlist" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "orders" ADD COLUMN "kitchen_acknowledged_at" TEXT;
ALTER TABLE "orders" ADD COLUMN "dropoff_pin_code" TEXT;
ALTER TABLE "orders" ADD COLUMN "age_verification_required" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "orders" ADD COLUMN "age_verified_at" TEXT;
ALTER TABLE "orders" ADD COLUMN "loyalty_discount_cents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "orders" ADD COLUMN "membership_waived_cents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "orders" ADD COLUMN "bundle_parent_order_id" INTEGER;

ALTER TABLE "delivery_offers" ADD COLUMN "peak_incentive_cents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "delivery_offers" ADD COLUMN "is_batched" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "couriers" ADD COLUMN "stripe_account_id" TEXT;
ALTER TABLE "couriers" ADD COLUMN "stripe_payouts_enabled" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "products" ADD COLUMN "dietary_tags" TEXT;
ALTER TABLE "products" ADD COLUMN "age_restricted" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "group_orders" ADD COLUMN "payment_mode" TEXT NOT NULL DEFAULT 'host';

ALTER TABLE "business_photos" ADD COLUMN "product_id" INTEGER;
ALTER TABLE "business_photos" ADD COLUMN "storage_path" TEXT;
ALTER TABLE "business_photos" ADD COLUMN "blur_hash" TEXT;
ALTER TABLE "business_photos" ADD COLUMN "width" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "business_photos" ADD COLUMN "height" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "review_photos" ADD COLUMN "product_id" INTEGER;
ALTER TABLE "review_photos" ADD COLUMN "storage_path" TEXT;
ALTER TABLE "review_photos" ADD COLUMN "blur_hash" TEXT;
ALTER TABLE "review_photos" ADD COLUMN "width" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "review_photos" ADD COLUMN "height" INTEGER NOT NULL DEFAULT 0;
