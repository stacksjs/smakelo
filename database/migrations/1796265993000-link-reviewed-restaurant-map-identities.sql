-- The reviewed operator addresses agree with the provider nodes for these existing listings.
UPDATE businesses AS listing
SET source = 'osm',
    source_id = reviewed.source_id,
    source_name = reviewed.source_name,
    updated_at = CURRENT_TIMESTAMP
FROM (
  SELECT 'sushistop-sawtelle-north' AS slug, 'SushiStop Sawtelle North' AS name, '2053 Sawtelle Boulevard' AS address,
         'los-angeles' AS market_slug, 34.039686 AS latitude, -118.442761 AS longitude,
         'node/6655857187' AS source_id, 'SushiStop' AS source_name
  UNION ALL
  SELECT 'tsujita-ramen', 'Tsujita Ramen', '2057 Sawtelle Boulevard', 'los-angeles', 34.039579, -118.442684,
         'node/8356232919', 'Tsujita Artisan Noodle'
  UNION ALL
  SELECT 'wuppertal-cafe-moritz', 'Café Moritz', 'Höhne 22', 'nordrhein-westfalen', 51.269962, 7.199906,
         'node/898866916', 'Café Moritz'
) AS reviewed
WHERE listing.slug = reviewed.slug
  AND listing.name = reviewed.name
  AND listing.address = reviewed.address
  AND ABS(listing.latitude - reviewed.latitude) < 0.0001
  AND ABS(listing.longitude - reviewed.longitude) < 0.0001
  AND listing.market_id = (SELECT id FROM markets WHERE slug = reviewed.market_slug)
  AND listing.source IN ('curated', 'osm')
  AND COALESCE(listing.source_id, '') IN ('', reviewed.source_id)
  AND COALESCE(listing.source_name, '') IN ('', reviewed.name, reviewed.source_name)
  AND (listing.source <> 'osm' OR COALESCE(listing.source_id, '') <> reviewed.source_id
       OR COALESCE(listing.source_name, '') <> reviewed.source_name)
  AND listing.is_partner = 0
  AND listing.is_claimed = 0
  AND listing.team_id IS NULL
  AND listing.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM businesses AS other
    WHERE other.id <> listing.id AND other.source = 'osm' AND other.source_id = reviewed.source_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM claims
    WHERE claims.business_id = listing.id AND claims.status = 'pending'
  )
  AND NOT EXISTS (
    SELECT 1 FROM listing_merges
    WHERE listing_merges.source_business_id = listing.id OR listing_merges.target_business_id = listing.id
  );
