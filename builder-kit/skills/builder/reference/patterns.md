# Code patterns

Reference implementation: `runtime/apps/promobar/app.ts`. Another entity
example: `builder-kit/checks/test/fixtures/winback-target/`.

## Settings
```ts
export async function saveSettings(ctx: Ctx, body: unknown) {
  const settings = clean(body);
  await ctx.db.Settings.put(settings);
  await ctx.storefront.publishConfig(settings.active ? publicView(settings) : { active: false });
  return { ok: true, settings };
}
```

## Idempotent webhook
`putIf({v: 1, eventId}, {ifNotExists: true})` on `SeenEvent` (`ttlDays: 7`),
return early when `ok` is false. The handler sees only the body: build the id
from the topic and a stable payload id (`order:<id>`). Topics that fire many
times per record need the updated-at or version in the id. Ratio expects a 200
within 5 s and retries up to 5 times; the gateway already acks at once, so
keep the handler short and move heavy work to a job.

## Counters
`ctx.db.Count.increment({day}, "n", 1)`; never get-then-put.

## Errors
`throw new HttpError(400, "Discount must be 1 to 90 percent")`. Shop
language, says how to fix.

## Ratio calls
`ctx.ratio.request({ path: "/api/v1/orders", query: { customer_id, limit: 2 } })`.
Check `status`; on non-2xx log `warn` with status only and degrade (show
nothing) rather than throw on a public route.

## Widget
Reads `<app>/<mid>/config.json`. Renders nothing when `active` is false or
the config is missing. No shopper data in the config.
