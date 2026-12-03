-- Remove the empty table created by the previous migration's unused scaffold.
CREATE TABLE IF NOT EXISTS "table_name" ("id" INTEGER PRIMARY KEY AUTOINCREMENT);
CREATE TEMP TABLE reviewed_map_migration_guard (safe INTEGER NOT NULL CHECK (safe = 1));
INSERT INTO reviewed_map_migration_guard (safe)
SELECT NOT EXISTS (SELECT 1 FROM "table_name")
  AND (SELECT COUNT(*) FROM pragma_table_info('table_name')) = 1
  AND EXISTS (SELECT 1 FROM pragma_table_info('table_name') WHERE name = 'id' AND type = 'INTEGER' AND pk = 1)
  AND NOT EXISTS (
    SELECT 1 FROM sqlite_schema
    WHERE name <> 'table_name' AND INSTR(LOWER(COALESCE(sql, '')), 'table_name') > 0
  );
DROP TABLE "table_name";
DROP TABLE reviewed_map_migration_guard;

-- The earliest directory seed marked these two OpenStreetMap listings as curated.
-- Apply the reviewed provider identities to the legacy rows while retaining their display data.
UPDATE businesses AS listing
SET source = 'osm',
    source_id = reviewed.source_id,
    source_name = reviewed.name,
    updated_at = CURRENT_TIMESTAMP
FROM (
  SELECT 'tsukiji-sushi' AS slug, 'Tsukiji Sushi' AS name, '2915 Main Street' AS address,
         33.9992738 AS latitude, -118.4806494 AS longitude, 'node/4259746596' AS source_id
  UNION ALL
  SELECT 'the-sidewalk-cafe', 'The Sidewalk Cafe', '1401 Ocean Front Walk',
         33.9879345, -118.4744366, 'node/4718972691'
) AS reviewed
WHERE listing.slug = reviewed.slug
  AND listing.name = reviewed.name
  AND listing.address = reviewed.address
  AND ABS(listing.latitude - reviewed.latitude) < 0.0001
  AND ABS(listing.longitude - reviewed.longitude) < 0.0001
  AND listing.market_id = (SELECT id FROM markets WHERE slug = 'los-angeles')
  AND listing.source = 'curated'
  AND COALESCE(listing.source_id, '') = ''
  AND COALESCE(listing.source_name, '') IN ('', reviewed.name)
  AND listing.is_partner = 0
  AND listing.is_claimed = 0
  AND listing.team_id IS NULL
  AND listing.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM businesses AS other
    WHERE other.source = 'osm' AND other.source_id = reviewed.source_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM claims
    WHERE claims.business_id = listing.id AND claims.status = 'pending'
  )
  AND NOT EXISTS (
    SELECT 1 FROM listing_merges
    WHERE listing_merges.source_business_id = listing.id OR listing_merges.target_business_id = listing.id
  );
