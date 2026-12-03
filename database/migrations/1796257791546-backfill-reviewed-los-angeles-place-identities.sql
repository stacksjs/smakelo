CREATE TABLE "table_name" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT
);
-- Record two reviewed OpenStreetMap identities without moving either listing.
UPDATE businesses AS listing
SET source_id = reviewed.source_id,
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
  AND listing.source = 'osm'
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
