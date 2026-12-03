-- Hide the former Surfside location while retaining its listing and buyer references.
UPDATE businesses AS listing
SET deleted_at = CURRENT_TIMESTAMP,
    updated_at = CURRENT_TIMESTAMP
WHERE listing.slug = 'surfside'
  AND listing.name = 'Surfside'
  AND listing.type = 'restaurant'
  AND ABS(listing.latitude - 33.987264) < 0.0001
  AND ABS(listing.longitude + 118.473258) < 0.0001
  AND listing.market_id = (SELECT id FROM markets WHERE slug = 'los-angeles')
  AND listing.source IN ('curated', 'osm')
  AND COALESCE(listing.source_id, '') IN ('', 'node/5646833317')
  AND COALESCE(listing.source_name, '') IN ('', 'Surfside')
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
