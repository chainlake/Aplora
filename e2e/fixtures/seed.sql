-- Chainlake E2E read-only test-DB seed (fake data only).
-- Apply to an EMPTY scratch database; never to production/staging.
CREATE TABLE IF NOT EXISTS e2e_orders (
  order_id   INTEGER PRIMARY KEY,
  region     TEXT NOT NULL,
  product    TEXT NOT NULL,
  amount     NUMERIC(10,2) NOT NULL,
  ordered_on DATE NOT NULL
);
INSERT INTO e2e_orders (order_id, region, product, amount, ordered_on) VALUES
  (1001, 'north', 'widget',   120.50, '2026-01-04'),
  (1002, 'south', 'gadget',    89.99, '2026-01-05'),
  (1003, 'north', 'widget',    45.00, '2026-01-06'),
  (1004, 'east',  'sprocket', 210.00, '2026-01-07'),
  (1005, 'west',  'gadget',    15.75, '2026-01-08'),
  (1006, 'south', 'widget',    55.50, '2026-01-09'),
  (1007, 'east',  'gadget',    75.25, '2026-01-10'),
  (1008, 'north', 'widget',    99.95, '2026-01-11')
ON CONFLICT (order_id) DO NOTHING;
-- Suggested read-only grant: REVOKE ALL ON e2e_orders FROM e2e_reader;
-- GRANT SELECT ON e2e_orders TO e2e_reader;
