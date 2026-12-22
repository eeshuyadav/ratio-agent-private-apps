# Plan card rules

| Field | Rule | Bad | Good |
|---|---|---|---|
| `title` | under 60 chars, what it does | "Discount Engine v1" | "Repeat buyer discount" |
| `problem` | the merchant's goal in their words | "Implements order-history lookup" | "Shoppers who ordered before get 10% off" |
| `shoppers_see` | each visible change, with the page | "UI updates" | "A note on the cart page: 'Welcome back, 10% off'" |
| `merchant_controls` | every setting with label and default | missing on/off | `active`, default `false` |
| `data` | every read and write, source, scope | "orders" | "Past orders of the signed-in shopper, read, ratio, read_orders" |
| `will_not` | the edges the merchant might assume | empty | "Apply to guests", "Stack with other codes" |
| `acceptance` | observable on the sandbox store | "Code is correct" | "A first-time shopper sees no discount" |
| `limits_note` | only when near a cap | | "Handles up to about 20 checkouts a second" |

Default `active: false` for anything shoppers see. The merchant switches it
on after publish.

Limits math for `limits_note`: writes per shopper action times peak actions a
second must stay under 25; reads under 50.
