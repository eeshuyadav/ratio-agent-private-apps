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

Scope names seen in ratio-apps (UNVERIFIED against the live Ratio scope list;
confirm before relying on one):

| Need | Scope |
|---|---|
| Read orders, order history | `read_orders` |
| Change orders, tags on orders | `write_orders` |
| Read customers | `read_customers` |
| Tag or update customers | `write_customers` |
| Read products, collections | `read_products`, `read_collections` |
| Create discounts | `write_discounts` |
| Inventory | `read_inventory`, `write_inventory` |
| Fulfilments, returns | `read_fulfillments`, `write_fulfillments`, `read_returns` |
| Gift cards | `read_gift_cards`, `write_gift_card_transactions` |
| Storefront script tags | `read_script_tags`, `write_script_tags` |

Ask for the fewest scopes. A write scope needs a line in the plan card's
"data read or changed".

## Runtime building blocks

| Merchant words | Block |
|---|---|
| "when an order comes in", "after purchase" | webhook (`order.created` in the runtime tests; real topic names UNVERIFIED) |
| "every day", "each Monday" | cron |
| "show shoppers", "on the product page" | widget + `publishConfig` + public route |
| "let me change", "I want to set" | setting |
| "report", "list of" | admin route + admin screen |
| "send to my Google Sheet", "call my system" | `ctx.fetch` to an allowlisted host, only if no key is needed |
