-- Partner & merchant onboarding inquiries submitted from /partner
CREATE TABLE IF NOT EXISTS "partner_inquiries" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "business_name" TEXT NOT NULL,
  "business_type" TEXT NOT NULL DEFAULT 'restaurant',
  "city" TEXT NOT NULL DEFAULT '',
  "contact_name" TEXT NOT NULL,
  "contact_email" TEXT NOT NULL,
  "monthly_orders" INTEGER NOT NULL DEFAULT 0,
  "notes" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'new',
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "idx_partner_inquiries_status_created"
  ON "partner_inquiries" ("status", "created_at" DESC);
