# Debug playbook

| Symptom or log | Likely cause | Fix |
|---|---|---|
| 504 on a route | over the 10 s call limit, usually a Ratio call loop | move work to a job; page the Ratio call |
| `handler failed` with `PlatformError 403` on fetch | host not in `manifest.fetch` or resolves to a private address | add the exact host (bigger risk change) |
| `PlatformError 403` on ratio | path outside `/api/v1/` or missing scope | correct path; scope change is a bigger risk |
| 429 `rate_limited` | over app rps or (target) 25 writes a second | batch writes, shard counters |
| 400 `doc above 64 KB` | settings or list grew | split into entities, add ttlDays |
| Counts too low | get-then-put race in the MySQL shape | target `increment`; now: accept and note |
| Counted twice | webhook not idempotent; gateway dedupe is in memory only | store event ids, `putIf` in target |
| Widget not showing | `active: false`, config not republished after save, public route cached 30 s | check config.json, wait 30 s, check `saveSettings` publishes |
| Wrong merchant data | never expected: tickets scope every call to one mid | escalate as a platform incident, do not patch the app |
| Dead letters for a topic | handler throws on an unexpected payload shape | `clean()` the payload, ignore unknown shapes with a `warn` log |
