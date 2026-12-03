# Opt-in OpenClaw quote attribution

This is reporting only. Nothing here grants payment authority, changes pricing,
or modifies receipt validation, settlement or order reuse.

- A user may choose `utm_source=openclaw` to identify the payment entry, or
  `openclaw-first-touch` only to self-report their first discovery of ROZO.
- Direct HTTP callers use the exact lowercase source label. No source is inferred from a generic Skill client label. Without the existing
  valid anonymous install UUID, no quote-join event is written.
- On a successful OpenRouter quote, the existing Worker logs emit
  `openclaw_quote_accepted_v1`: a public `quote_id` derived from the existing
  signed receipt, a domain-separated hash of the random install UUID
  (`visitor_id`), `payment_entry`, and optional `reported_acquisition_source`. No
  payment link, receipt, wallet, email, account hash or key is in this event.
- A newly inserted Coinbase/OpenRouter order carrying the same explicit source
  and a verified receipt writes the same fields under
  `metadata.openclaw_analytics`. A reused order is not rewritten. A missing or
  invalid receipt is not claimed as a joined quote. This is not an additional
  receipt validation condition.

## Readout contract

Deduplicate accepted quote events on the tuple
`(quote_id, visitor_id, payment_entry, reported_acquisition_source-or-null)`. Count
distinct `visitor_id` in a fixed quote window. Join only an exact tuple to
order metadata and use backend terminal payout status, not browser success
events. Deduplicate orders by their immutable id; compare same-window cohorts.
The accepted-quote endpoint is public, so quote-only observations can be inflated. Report them separately as self-reported pseudonymous accepted quotes, not confirmed new customers. A verified payout and historical payer check are needed before calling an entity a new paid customer. Do not count arbitrary or unmatched quotes as conversions.

The quote ID alone is not an identity (receipts for the same invoice and
same second can match); a marker on an order without a matching accepted event
must remain unjoined. Self-report is not proof of a human identity or first
touch, and an install does not equal one person. Test invoices and untagged
requests are omitted. A missing marker is unknown, not evidence of no OpenClaw use.

The existing Worker observability stream is the first readout surface. A
30-day cohort requires authorized, privacy-reviewed aggregation before log
retention expires; this patch does not introduce a new data store, public
endpoint, telemetry destination, or consent for more collection. Treat the visitor pseudonym as linkable reporting data: anyone already holding an order install UUID can derive it, so do not widen log access beyond existing order analytics access. Opt-out stops future anonymous joins; this feature does not erase prior events. Landing
events have separate analytics identity; no automatic cross-device join is
claimed. No historical data can be recovered by deploying this feature.
