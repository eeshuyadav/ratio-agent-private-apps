# Plan card rules

The card is the `plan_card` message (`protocol/messages.schema.json`). Every
list holds at most 20 lines of at most 500 characters.

| Field | Rule | Bad | Good |
|---|---|---|---|
| `shopperSees` | each visible change, with the page; at least 1 | "UI updates" | "A note on the cart page: 'Welcome back, 10% off'" |
| `merchantControls` | every setting, with its default | missing on/off | "Turn the offer on or off (default off)" |
| `storeData.reads` | every read of store data, in shop words | "orders" | "Past orders of the signed-in shopper" |
| `storeData.changes` | every write to store data; empty when none | "discounts" | "A discount on the shopper's cart" |
| `wontDo` | the edges the merchant might assume; at least 1 | empty | "Apply to guest shoppers", "Stack with other codes" |

These go in `PLAN.md`, not on the card: the title, the merchant's goal in
their words, the acceptance items `AC1..ACn` (observable on the sandbox store,
"A first-time shopper sees no discount", never "Code is correct"), the Ratio
scope behind each read and write, and a limits note when near a cap
("Handles up to about 20 checkouts a second").

Default `active: false` for anything shoppers see. The merchant switches it
on after publish.

Limits math for the limits note: writes per shopper action times peak
actions a second must stay under 25; reads under 50.
