# What the starter template must contain

The starter is a separate task. These are the requirements the skills assume.
The existing `~/Desktop/ratio-app-starter` (packed by
`npm run starter:pack`) is the ratio-apps NestJS, Kysely and MySQL stack; it
does not match the runtime contract in `runtime/` and should not be the base.

## Files

| Path | Contents |
|---|---|
| `manifest.json` | slug placeholder, `data` block with `Settings` entity (target) or `tables: ["app_settings"]` (now), `settings` with `active`, routes `getSettings`, `saveSettings`, `config`, `onInstall` |
| `app.ts` | `getSettings`, `saveSettings`, `config`, `onInstall` exactly like `builder-kit/checks/test/fixtures/winback-target/app.ts` |
| `lib/settings.ts` | `DEFAULTS`, `clean()` |
| `lib/shapes.ts` | empty `SHAPES` map and `upgrade(entity, item)` |
| `admin/` | a settings form generated from `manifest.settings` (one component per setting type), a stats card slot. Runs inside the dashboard; calls `/<app>/api/<route>` |
| `widget/` | a script that loads `<app>/<mid>/config.json`, renders nothing when `active` is false, and mounts into a named slot. Size budget 30 KB gzipped |
| `test/fake-ctx.ts` | in-memory `ctx` implementing both `ctx.db` shapes, `publishConfig`, `queue`, `fetch` (allowlist), `ratio` (canned responses), `log` capture |
| `test/app.test.ts` | example tests for `clean()` and `saveSettings` with `node --test` |
| `package.json` | scripts: `typecheck`, `test`, `check` (`builder-kit/checks/run.ts .`), `bundle` |
| `tsconfig.json` | same flags as `runtime/tsconfig.json` |

## Requirements

1. Passes `node builder-kit/checks/run.ts <starter> --target` with zero
   findings, and in now mode with no blocking findings.
2. Provides the `@ratio/app` types package (`builder-kit/contract/ctx.target.d.ts`
   is the draft) plus `HttpError` at runtime, so app code never imports the
   shim by relative path.
3. No dependencies beyond the admin and widget build tools; the handler
   bundle has zero runtime dependencies.
4. Contains no `TEMPLATE` markers after the builder's first slice (same rule
   as ratio-apps `house-conventions`).
5. Includes a `CLAUDE.md` that points to `builder-kit/AGENTS.md` and the
   skills, kept under 50 lines.
