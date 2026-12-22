# Test matrix

| Area | Step | Evidence |
|---|---|---|
| Install | Fresh install on the sandbox store | `onInstall` log line, settings equal defaults, storefront config `active: false` |
| Admin | Open every admin screen | screenshot per screen, no console errors |
| Settings | For each setting: save a valid value, reload, value persists | screenshot before and after reload |
| Settings | For each bounded setting: save an out-of-range value | 400 with a shop-language message shown in the UI |
| Widget | With `active: true`: visit each page in the card's `shopperSees` | screenshot per page, desktop and mobile width |
| Widget | With `active: false` | widget absent on every page |
| Webhook | Send a test event per topic through the gateway (`POST /<app>/webhook`), body `{"event_type": "<topic>", "merchant_id": "<mid>", ...}`, header `x-gokwik-signature: t=<unix>,v1=<HMAC-SHA256 of t.body>` | 200, handler log line, expected data change |
| Webhook | Send the same event twice, once with a changed body (as a Ratio retry may) | data changed once |
| Webhook | Make the handler throw once | gateway retries, data changed once, no dead letter |
| Job | Trigger the admin route that enqueues it | job log line, result visible |
| Cron | Call `POST /internal/cron` for the schedule name | handler ran once for the sandbox merchant |
| Isolation | Call an admin route as a second sandbox merchant | sees only its own data |
| Limits | Fire 30 webhook events in 1 s | no 5xx; 429s retried; final counts match |
| Logs | Scan the test window | no `level: "error"`, no personal data |

Map each acceptance item to one or more rows; an item passes when all its
rows pass. The local stack routes are in `runtime/README.md`.
