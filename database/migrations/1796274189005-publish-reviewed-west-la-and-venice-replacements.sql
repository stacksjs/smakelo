-- LA County records FA0165648 and FA0327317 are inactive. Their premises now
-- have independently registered occupants FA0354710 and FA0398467 respectively.
WITH reviewed(old_slug, old_name, type, old_address, lat, lon, new_slug, new_name, new_address, source_id) AS (
  VALUES
    ('green-olive', 'Green Olive', 'restaurant', '11086 Santa Monica Boulevard', 34.0474064, -118.44365,
     'bbq-rice-west-la', 'BBQ+Rice West LA', '11086 Santa Monica Boulevard', 'node/5444430428'),
    ('cafe-venice', 'Cafe Venice', 'cafe', '', 33.9907187, -118.4768844,
     'ministry-of-coffee-venice', 'Ministry of Coffee Venice', '827 Ocean Front Walk', 'node/5695534771')
)
UPDATE businesses AS listing
SET deleted_at = CURRENT_TIMESTAMP,
    updated_at = CURRENT_TIMESTAMP
FROM reviewed
WHERE listing.slug = reviewed.old_slug
  AND listing.name = reviewed.old_name
  AND listing.type = reviewed.type
  AND listing.address = reviewed.old_address
  AND ABS(listing.latitude - reviewed.lat) < 0.0001
  AND ABS(listing.longitude - reviewed.lon) < 0.0001
  AND listing.market_id = (SELECT id FROM markets WHERE slug = 'los-angeles')
  AND listing.source IN ('curated', 'osm')
  AND COALESCE(listing.source_id, '') = ''
  AND COALESCE(listing.source_name, '') IN ('', reviewed.old_name)
  AND listing.is_partner = 0
  AND listing.is_claimed = 0
  AND listing.team_id IS NULL
  AND listing.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM claims WHERE claims.business_id = listing.id AND claims.status = 'pending'
  )
  AND NOT EXISTS (
    SELECT 1 FROM listing_merges
    WHERE listing_merges.source_business_id = listing.id OR listing_merges.target_business_id = listing.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM businesses AS other
    WHERE (other.slug = reviewed.new_slug OR (other.source = 'osm' AND other.source_id = reviewed.source_id))
      AND NOT (other.slug = reviewed.new_slug AND other.name = reviewed.new_name AND other.type = reviewed.type
        AND other.source = 'osm' AND COALESCE(other.source_id, '') = reviewed.source_id
        AND other.address = reviewed.new_address AND ABS(other.latitude - reviewed.lat) < 0.0001
        AND ABS(other.longitude - reviewed.lon) < 0.0001
        AND other.market_id IS listing.market_id AND other.deleted_at IS NULL)
  );

WITH reviewed(old_slug, slug, name, type, cuisine, address, postal_code, lat, lon, source_id, source_name) AS (
  VALUES
    ('green-olive', 'bbq-rice-west-la', 'BBQ+Rice West LA', 'restaurant', 'Korean', '11086 Santa Monica Boulevard', '90025',
     34.0474064, -118.44365, 'node/5444430428', 'BBQ+Rice'),
    ('cafe-venice', 'ministry-of-coffee-venice', 'Ministry of Coffee Venice', 'cafe', 'Coffee', '827 Ocean Front Walk', '90291',
     33.9907187, -118.4768844, 'node/5695534771', 'Ministry of Coffee')
)
INSERT INTO businesses (
  uuid, market_id, name, slug, type, cuisine, address, city, postal_code, latitude, longitude,
  price_tier, source, source_id, source_name
)
SELECT
  LOWER(HEX(RANDOMBLOB(4)) || '-' || HEX(RANDOMBLOB(2)) || '-4' || SUBSTR(HEX(RANDOMBLOB(2)), 2)
    || '-8' || SUBSTR(HEX(RANDOMBLOB(2)), 2) || '-' || HEX(RANDOMBLOB(6))),
  market.id, reviewed.name, reviewed.slug, reviewed.type, reviewed.cuisine, reviewed.address, 'Los Angeles',
  reviewed.postal_code, reviewed.lat, reviewed.lon, 2, 'osm', reviewed.source_id, reviewed.source_name
FROM reviewed
CROSS JOIN markets AS market
WHERE market.slug = 'los-angeles'
  AND NOT EXISTS (
    SELECT 1 FROM businesses
    WHERE slug = reviewed.slug OR (source = 'osm' AND source_id = reviewed.source_id)
       OR (slug = reviewed.old_slug AND deleted_at IS NULL)
  );

-- The operators publish these local opening times on their venue pages.
WITH days(day) AS (VALUES (0), (1), (2), (3), (4), (5), (6))
INSERT INTO business_hours (uuid, business_id, day_of_week, opens_at, closes_at, is_closed)
SELECT
  LOWER(HEX(RANDOMBLOB(4)) || '-' || HEX(RANDOMBLOB(2)) || '-4' || SUBSTR(HEX(RANDOMBLOB(2)), 2)
    || '-8' || SUBSTR(HEX(RANDOMBLOB(2)), 2) || '-' || HEX(RANDOMBLOB(6))),
  business.id, days.day,
  CASE business.slug WHEN 'bbq-rice-west-la' THEN 660 ELSE 420 END,
  CASE WHEN business.slug = 'bbq-rice-west-la' AND days.day = 0 THEN 1230
       WHEN business.slug = 'bbq-rice-west-la' THEN 1260 ELSE 1020 END,
  0
FROM businesses AS business
CROSS JOIN days
WHERE business.market_id = (SELECT id FROM markets WHERE slug = 'los-angeles')
  AND business.source = 'osm'
  AND ((business.slug = 'bbq-rice-west-la' AND business.source_id = 'node/5444430428' AND business.address = '11086 Santa Monica Boulevard')
    OR (business.slug = 'ministry-of-coffee-venice' AND business.source_id = 'node/5695534771' AND business.address = '827 Ocean Front Walk'))
  AND business.deleted_at IS NULL
  AND business.is_partner = 0
  AND business.is_claimed = 0
  AND business.team_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM business_hours AS saved WHERE saved.business_id = business.id AND saved.day_of_week = days.day
  );
