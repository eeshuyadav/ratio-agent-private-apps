# Debug playbook

| Symptom or log | Likely cause | Fix |
|---|---|---|
| 504 on a route | over the 10 s call limit, usually a Ratio call loop | move work to a job; page the Ratio call |
| `handler failed` with `PlatformError 403` on fetch | host not in `manifest.fetch` or resolves to a private address | add the exact host (bigger risk change) |
| `PlatformError 403` on ratio | path outside `/api/v1/` or missing scope | correct path; scope change is a bigger risk |
| 429 `rate_limited` | over app rps or (target) 25 writes a second | batch writes, shard counters |
| 400 `doc above 64 KB` | settings or list grew | split into entities, add ttlDays |
| Counts too low | get-then-put race | `increment` |
| Counted twice | webhook not idempotent; Ratio retries up to 5 times and the gateway dedupe is best effort (event id, else body hash; in memory unless Redis) | `SeenEvent.firstTime(id)` with `putIf(ifNotExists)` keyed on a stable payload id |
| Same event arrives again and again | handler or Ratio call too slow for the 5 s window upstream, or the handler throws (3 gateway attempts, then a dead letter) | move heavy work to a job; fix the throw |
| 401 `bad_signature` on webhooks | missing or stale `x-gokwik-signature` (300 s tolerance), wrong client secret | check the secret and the sender clock; never relax the check in the app |
| Webhook never fires | topic not `resource/action`, not verified, or `customers/*` (may not be delivered) | use a verified topic from `checks/rules.json` |
| Widget not showing | `active: false`, config not republished after save, public route cached 30 s | check config.json, wait 30 s, check `saveSettings` publishes |
| Wrong merchant data | never expected: tickets scope every call to one mid | escalate as a platform incident, do not patch the app |
| Dead letters for a topic | handler throws on an unexpected payload shape | `clean()` the payload, ignore unknown shapes with a `warn` log |
