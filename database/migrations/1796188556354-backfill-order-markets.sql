-- Before orders stored a market, their business was the source of market context.
UPDATE orders
SET market_id = (
  SELECT businesses.market_id
  FROM businesses
  JOIN markets ON markets.id = businesses.market_id
  WHERE businesses.id = orders.business_id
)
WHERE market_id IS NULL AND business_id IS NOT NULL;
