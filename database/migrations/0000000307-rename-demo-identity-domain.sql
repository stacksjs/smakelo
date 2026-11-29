-- The app is Tipami. A buyer without an account is kept as a customer whose
-- address is derived from their browser token, under a reserved .invalid
-- domain that still carried the old name. Lookups now use the new domain, so
-- the rows move with them and every visitor keeps their orders and addresses.
UPDATE customers
SET email = replace(email, '@demo.smakelo.invalid', '@demo.tipami.invalid')
WHERE email LIKE '%@demo.smakelo.invalid';

UPDATE campaigns
SET from_address = replace(from_address, '@demo.smakelo.invalid', '@demo.tipami.invalid')
WHERE from_address LIKE '%@demo.smakelo.invalid';

UPDATE email_lists
SET slug = 'tipami-weekly'
WHERE slug = 'smakelo-weekly'
  AND NOT EXISTS (SELECT 1 FROM email_lists AS taken WHERE taken.slug = 'tipami-weekly');
