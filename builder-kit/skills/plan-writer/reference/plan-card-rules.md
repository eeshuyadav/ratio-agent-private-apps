# Plan card rules

The card is the `plan_card` message (`protocol/messages.schema.json`). Every
list holds at most 20 lines of at most 500 characters.

| Field | Rule | Bad | Good |
|---|---|---|---|
| `title` | one line naming the app, at most 120 characters | "App" | "Welcome-back discount for returning shoppers" |
| `shopperSees` | each visible change, with the page; at least 1 | "UI updates" | "A note on the cart page: 'Welcome back, 10% off'" |
| `merchantControls` | every setting, with its default | missing on/off | "Turn the offer on or off (default off)" |
| `storeData.reads` | every read of store data, in shop words | "orders" | "Past orders of the signed-in shopper" |
| `storeData.changes` | every write to store data; empty when none | "discounts" | "A discount on the shopper's cart" |
| `wontDo` | the edges the merchant might assume; at least 1 | empty | "Apply to guest shoppers", "Stack with other codes" |
| `acceptance` | 1 to 20 `{id, text}`, ids `AC1..ACn`, each observable on the sandbox store | "Code is correct" | `{"id": "AC3", "text": "A guest shopper sees no note and no discount"}` |
| `scopes` | every Ratio scope the app may use, fewest possible, unique; empty when none | `["write_orders"]` for a read-only app | `["read_orders", "read_customers", "write_discounts"]` |

`planHash` covers every field above, so the merchant approves exactly what
the app may do: an added scope or acceptance item is a new card.

These go in `PLAN.md` as well as the card: the title, the acceptance items,
and the scope behind each read and write. Only in `PLAN.md`: the merchant's
goal in their words and a limits note when near a cap ("Handles up to about
20 checkouts a second").

Default `active: false` for anything shoppers see. The merchant switches it
on after publish.

Limits math for the limits note: writes per shopper action times peak
actions a second must stay under 25; reads under 50.
