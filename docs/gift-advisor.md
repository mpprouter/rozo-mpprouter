# Gift Card Advisor supplier lookup

The Checkout Agent calls `GET /v1/gift-advisor` over HTTPS. Configure the same private `GIFT_ADVISOR_KEY` on both services and send it in `x-gift-advisor-key`. The route defaults to 404 when this secret is absent. Catalog access uses the Router's existing read-only Bitrefill credential, or its existing Bitrefill credential if the read-only one is absent. Cryptorefills catalog and pricing work without a partner credential.

| Category | Example query |
| --- | --- |
| Netflix | `country=US&category=gift_card&brand=Netflix&coin=USDC&network=BASE` |
| eSIM | `country=JP&category=esim&days=30&gb=10` or `country=TH&category=esim&days=30&gb=5,10` |
| Prepaid airtime | `country=CN&category=airtime&brand=China+Mobile&face=100` |

Each supplier status is independent. A failed supplier request or FX lookup leaves other results available. The server only makes GET requests to fixed supplier catalog/price endpoints and the public Coinbase BTC exchange-rate endpoint. Return amounts as decimal strings. The `fx` object's `checked_at` is the UTC time the exchange rate was retrieved. `indicative_price_usdc` is an indicative product-price conversion. Buyer totals, fees, and provider expiry stay null when unknown. A listed coin, inventory flag or converted price cannot establish a settlement rail. Provider loyalty points are kept separate from amounts. Only comparable verified buyer totals can enter `comparison`. Finite data packages match the selected country, volume and validity. Coverage/carriers, hotspot permission and activation conditions may still differ.

Each offer's `checked_at` records when the Router read the catalog. The provider's price generation time is unknown (`price_as_of: null`). The observed Bitrefill response included an HTTP Date and a dynamic CDN response, but no product-price timestamp or expiry. Upstream caches or pricing schedules may make a catalog price older than its retrieval time.

The returned identifiers select a product for the existing purchase service. Before that service can issue a payable quote it must apply its own buyer, recipient, country, SKU, payment-method, limits and admission checks. For Cryptorefills this includes reading the exact SKU again and verifying the provider's returned method. A request for USDC on Base can return USDC on Morph. Such an offer is for reference and cannot enter the Base purchase flow.

## Read-only verification

On 2026-12-10 at 15:56 UTC the local handler called the live APIs with the production checkout flow disabled. Bitrefill returned catalog prices in BTC; the time-stamped Coinbase rate was about 47,418.35 USDC per BTC. Cryptorefills returned USDC on Morph. All values here are provider catalog estimates; fees at payment time remain unknown.

| Country and specification | Bitrefill (approximate USDC) | Cryptorefills (USDC) |
| --- | ---: | ---: |
| Japan, 10 GB, 30 days | 16.4366 | 12.19 |
| Thailand, 5 GB, 30 days | 9.1228 | 5.85 |
| Thailand, 10 GB, 30 days | 15.7970 | 9.45 |
| China Mobile, 100 CNY | Access restricted | 17.43 |
| US Netflix, 30 USD | 30.1334 | 30.03 |
| US Netflix, 60 USD | 59.8552 | 59.79 |

Cryptorefills' smallest US Netflix card was 15 USD for 15.74 USDC; Bitrefill's was 30 USD. These observations do not establish buyer fees, sale eligibility, checkout delivery or future availability. The inquiry made no order calls.
