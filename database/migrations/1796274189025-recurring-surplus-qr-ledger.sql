-- Recurring daily rescue bags, custom bag photos, QR pickup redemption timestamps, and B2B referral ledger payout tracking.

ALTER TABLE "surplus_bags" ADD COLUMN "is_recurring" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "surplus_bags" ADD COLUMN "recurring_days" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "surplus_bags" ADD COLUMN "photo_url" TEXT NOT NULL DEFAULT '';

ALTER TABLE "surplus_reservations" ADD COLUMN "redeemed_at" TEXT;

ALTER TABLE "merchant_referrals" ADD COLUMN "ledger_credited_at" TEXT;
