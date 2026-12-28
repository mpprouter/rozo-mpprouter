-- Values: 'x402', 'mpp_charge', 'mpp_session' (see PaymentProtocol in
-- src/services/order-ledger.ts).
--
-- Add-only: a nullable column. Existing writers that do not name it keep
-- working and leave NULL. Rows written before this migration stay NULL and
-- are reported as 'unknown'; there is no backfill, because the old KV rows do
-- not say which protocol paid for them and a guess would be worse than a gap.
ALTER TABLE order_ledger_stats ADD COLUMN protocol TEXT;
