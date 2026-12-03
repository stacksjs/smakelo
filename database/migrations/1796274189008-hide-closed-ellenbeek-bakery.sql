-- Retain the former bakery's identity and references while hiding it from the directory.
UPDATE businesses AS listing
SET deleted_at = CURRENT_TIMESTAMP,
    updated_at = CURRENT_TIMESTAMP
WHERE listing.slug = 'wuppertal-richrather-muhle'
  AND listing.name = 'Richrather Mühle'
  AND listing.type = 'bakery'
  AND listing.address = 'Ellenbeek 4'
  AND listing.city = 'Wülfrath'
  AND listing.postal_code = '42489'
  AND ABS(listing.latitude - 51.284769) < 0.0001
  AND ABS(listing.longitude - 7.049407) < 0.0001
  AND listing.market_id = (SELECT id FROM markets WHERE slug = 'nordrhein-westfalen')
  AND listing.source IN ('curated', 'osm')
  AND COALESCE(listing.source_id, '') = ''
  AND COALESCE(listing.source_name, '') = ''
  AND listing.is_partner = 0
  AND listing.is_claimed = 0
  AND listing.team_id IS NULL
  AND listing.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM claims
    WHERE claims.business_id = listing.id AND claims.status = 'pending'
  )
  AND NOT EXISTS (
    SELECT 1 FROM listing_merges
    WHERE listing_merges.source_business_id = listing.id OR listing_merges.target_business_id = listing.id
  );
