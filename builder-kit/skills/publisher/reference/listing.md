# listing.json: how the app looks in the app store

Write `listing.json` at the app root before the first publish card, and update
it when the app changes in a way a shopper or merchant would notice. The
publisher sends it to the Ratio portal on every release where it changed.

```json
{
  "displayName": "Thank-you Coupon",
  "tagline": "Thank shoppers after checkout with a coupon for their next order.",
  "description": "## Bring shoppers back\n\nShow a warm thank-you note and a coupon code on the order confirmation page.\n\n### What you can do\n- Write your own note\n- Set the coupon code\n- Switch it on or off any time",
  "category": "Marketing",
  "keywords": ["coupon", "thank-you", "repeat-orders", "order-confirmation"],
  "icon": "gift",
  "accent": "#e8590c"
}
```

Rules:
- `displayName`: what the merchant sees. Title Case, 3 to 40 characters, shop
  words only. Never a slug, store id, version or "app". Use the manifest
  `name` when it already reads well.
- `tagline`: one sentence, 10 to 160 characters, about the result for the
  merchant ("Bring shoppers back with..."), not the mechanics.
- `description`: markdown, 40 to 4000 characters. A `##` heading with the
  benefit, a short paragraph, then a `### What you can do` list from the plan's
  merchant controls. No HTML, no links, no promises the plan does not make.
- `category`: one of Analytics, Communication, Finance, Marketing, Other,
  Payments, Productivity, Sales, Support.
- `keywords`: 2 to 12 lowercase words or hyphenated phrases a merchant would
  search for.
- `icon`: the glyph closest to the app's purpose: gift, tag, megaphone, chart,
  chat, cart, truck, star, bolt, sparkle, shield, clock.
- `accent`: a `#rrggbb` colour that suits the purpose and keeps white text
  readable (mid to dark tones).

The store page adds "Built for <store> with Ratio App Builder." itself; do not
repeat it.
