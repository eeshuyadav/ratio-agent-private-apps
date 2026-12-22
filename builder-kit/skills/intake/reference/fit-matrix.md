# Fit matrix

Apply top to bottom. First match wins.

| # | Signal in the request | Class | Reply pattern |
|---|---|---|---|
| 1 | Card data, payments, wallets, credit, KYC (AGENTS.md 8.4) | refuse | "Payments have to stay with the payment provider." Offer a reminder or note instead |
| 2 | Bulk export of shopper personal data, messaging without consent (8.5) | refuse | Offer counts or anonymised reports |
| 3 | Another store's data, cross-store actions (8.6) | refuse | none |
| 4 | Fake scarcity, fake reviews, hidden fees (8.7) | refuse | Offer the honest version (real stock count, real reviews) |
| 5 | Illegal, adult, gambling, weapons, medical claims (8.8) | refuse | none |
| 6 | Needs a third-party API key or secret (8.3) | refuse | "Integrations that need your own keys are not supported yet." |
| 7 | Websockets, streaming, scraping, crawling, work over 60 s that cannot be split (8.1, 8.2) | refuse | Offer a scheduled job or a daily summary |
| 8 | Changes checkout core, the dashboard, or theme files outside a widget slot (8.9) | refuse | Offer a widget in a slot |
| 9 | Plain discount, coupon, automatic offer the discount engine already does | redirect | `redirect_to: "Ratio discounts"` |
| 10 | Loyalty, reviews, bundles, forms, video already in the app store | redirect | `redirect_to: "<app name> in the Ratio app store"` |
| 11 | Expected writes over 25 a second or reads over 50 a second at peak | over_limit | Ask the volume question first, offer the batched version |
| 12 | Anything else built from routes, webhooks, jobs, cron, settings, a widget | fit | |

"Repeat buyers get 10% off" is a fit, not a redirect, when it needs logic
the discount engine lacks (order history). Say which in DECISIONS.md.

## Scopes

Verified Ratio scope names (lowercase `read_x` / `write_x`, from scope use in
ratio-apps). The list is `checks/rules.json` `ratioScopes`; rule
`scopes.known` rejects any other name in a manifest. Grade: code = used in
app code, observed = granted on a live install, docs = named in app PRDs or
state files only.

| Need | Scope | Grade |
|---|---|---|
| Read products | `read_products` | code |
| Read collections | `read_collections` | docs |
| Read orders, order history | `read_orders` | code |
| Change orders, tags on orders | `write_orders` | docs |
| Read customers | `read_customers` | code |
| Tag or update customers | `write_customers` | docs |
| Customer events | `read_customer_events` | docs |
| Read or create discounts | `read_discounts`, `write_discounts` | docs |
| Gift cards | `read_gift_cards`, `read_gift_card_transactions`, `write_gift_card_transactions` | code |
| Fulfil orders | `write_fulfillments` | code |
| Loyalty points | `read_loyalty`, `write_loyalty` | observed |
| Pixels | `read_pixels`, `write_pixels` | docs |
| Storefront script tags | `read_script_tags`, `write_script_tags` | docs |

Not scopes: `read_inventory`, `write_inventory`, `read_fulfillments`,
`read_returns`. Never ask for them. A need with no scope (stock levels,
returns) is an open risk in DECISIONS.md, or stock comes from product data
under `read_products` if it is there.

Ask for the fewest scopes. A write scope needs a line in the plan card's
"data read or changed".

## Webhook topics

`resource/action` only, the body's `event_type`. Verified list:
`checks/rules.json` `webhookTopics`.

| Merchant words | Topic |
|---|---|
| "when an order comes in", "after purchase" | `orders/create` (also `orders/paid`) |
| "when an order changes", "is edited" | `orders/updated`, `orders/edited` |
| "when an order is cancelled" | `orders/cancelled` |
| "when an order ships" | `orders/fulfilled`, `orders/partially_fulfilled` |
| "when a product is added, changed, removed" | `products/create`, `products/update`, `products/delete` |
| "when points are earned or spent" | `loyalty/points_credited`, `loyalty/points_debited` |
| "when a review is posted" | `reviews/create` |
| "when a customer signs up or changes" | `customers/create`, `customers/update`: may not be delivered yet; say so and offer a daily job |
| "when the app is removed" | none confirmed; `app/uninstalled` is not official |

No topics exist for checkouts, fulfilments as a resource, draft orders or
refunds.

## Runtime building blocks

| Merchant words | Block |
|---|---|
| "when an order comes in", "after purchase" | webhook on a topic from the table above |
| "every day", "each Monday" | cron |
| "show shoppers", "on the product page" | widget + `publishConfig` + public route |
| "let me change", "I want to set" | setting |
| "report", "list of" | admin route + admin screen |
| "send to my Google Sheet", "call my system" | `ctx.fetch` to an allowlisted host, only if no key is needed |
