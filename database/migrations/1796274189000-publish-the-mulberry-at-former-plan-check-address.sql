-- OpenStreetMap node 8356082493 now identifies The Mulberry at the former Plan Check address.
UPDATE businesses AS listing
SET deleted_at = CURRENT_TIMESTAMP,
    updated_at = CURRENT_TIMESTAMP
WHERE listing.slug = 'plan-check'
  AND listing.name = 'Plan Check'
  AND listing.type = 'restaurant'
  AND listing.address = '1800 Sawtelle Boulevard'
  AND ABS(listing.latitude - 34.0439067) < 0.0001
  AND ABS(listing.longitude + 118.445993) < 0.0001
  AND listing.market_id = (SELECT id FROM markets WHERE slug = 'los-angeles')
  AND listing.source IN ('curated', 'osm')
  AND COALESCE(listing.source_id, '') = ''
  AND COALESCE(listing.source_name, '') IN ('', 'Plan Check')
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
  )
  AND NOT EXISTS (
    SELECT 1 FROM businesses AS other
    WHERE (other.slug = 'the-mulberry' OR (other.source = 'osm' AND other.source_id = 'node/8356082493'))
      AND NOT (other.slug = 'the-mulberry' AND other.source = 'osm' AND COALESCE(other.source_id, '') = 'node/8356082493'
        AND other.market_id IS listing.market_id AND other.deleted_at IS NULL)
  );

INSERT INTO businesses (
  uuid, market_id, name, slug, type, cuisine, address, city, postal_code, latitude, longitude,
  price_tier, source, source_id, source_name
)
SELECT
  LOWER(HEX(RANDOMBLOB(4)) || '-' || HEX(RANDOMBLOB(2)) || '-4' || SUBSTR(HEX(RANDOMBLOB(2)), 2)
    || '-8' || SUBSTR(HEX(RANDOMBLOB(2)), 2) || '-' || HEX(RANDOMBLOB(6))),
  market.id, 'The Mulberry', 'the-mulberry', 'restaurant', 'Korean', '1800 Sawtelle Boulevard',
  'Los Angeles', '90025', 34.0439067, -118.445993, 2, 'osm', 'node/8356082493', 'The Mulberry'
FROM markets AS market
WHERE market.slug = 'los-angeles'
  AND NOT EXISTS (
    SELECT 1 FROM businesses
    WHERE slug = 'the-mulberry' OR (source = 'osm' AND source_id = 'node/8356082493')
       OR (slug = 'plan-check' AND deleted_at IS NULL)
  );
