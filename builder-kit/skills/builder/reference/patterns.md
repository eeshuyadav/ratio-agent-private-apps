# Code patterns

Reference implementation: `runtime/apps/promobar/app.ts`. Target-shape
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
Now shape: `ctx.db.app_settings.put(settings, "main")`.

## Idempotent webhook
Target: `putIf({v: 1, eventId}, {ifNotExists: true})` on `Seen`, return early
when `ok` is false. Now: store the last processed event ids in one document
(bounded list of 200) and skip known ids.

## Counters
Target: `ctx.db.Count.increment({day}, "n", 1)`. Now: get-then-put; record
in DECISIONS.md that counts may undercount under concurrency.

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
