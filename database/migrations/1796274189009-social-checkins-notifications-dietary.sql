-- Lightweight social check-ins and a read watermark for derived social notifications.
CREATE TABLE IF NOT EXISTS "place_checkins" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "business_id" INTEGER NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
  "dish_name" TEXT NOT NULL DEFAULT '',
  "note" TEXT NOT NULL DEFAULT '',
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "place_checkins_business_idx" ON "place_checkins" ("business_id", "created_at");
CREATE INDEX IF NOT EXISTS "place_checkins_user_idx" ON "place_checkins" ("user_id", "created_at");

CREATE TABLE IF NOT EXISTS "social_notifications_read" (
  "user_id" INTEGER PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
  "last_read_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
