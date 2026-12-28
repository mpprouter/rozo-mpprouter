-- Count only settled commerce on /stats, and publish the rest separately.
--
-- Add-only: a new column with a default. Existing writers that do not name
-- the column keep working and get settled = 1.
ALTER TABLE order_ledger_stats ADD COLUMN settled INTEGER NOT NULL DEFAULT 1;
