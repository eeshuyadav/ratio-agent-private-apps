# Builder kit

Rules, skills, protocol, checks and evals for the private-app Builder agent.
Research behind the choices: `docs/RESEARCH.md`.

| Path | What |
|---|---|
| `AGENTS.md` | architecture rules every app follows; loaded every turn |
| `docs/runtime-status.md` | what `runtime/` implements today vs the DynamoDB target |
| `docs/data-model.md` | entity and key design for the target |
| `skills/<name>/SKILL.md` | the nine skills, each with `reference/` files |
| `protocol/` | turn protocol, message and turn-input schemas, STATE fields, examples, `hash.ts` |
| `contract/ctx.target.d.ts` | target `ctx` types (`@ratio/app`) |
| `checks/` | `rules.json` and `run.ts`, the static publish checks |
| `evals/` | merchant requests with expected outcomes |
| `starter-notes.md` | what the starter must contain |

## How it is installed in the sandbox

The harness copies `AGENTS.md` to the app root as `CLAUDE.md` content (or
imports it), and `skills/*` to `.claude/skills/`. Claude Code loads skill
names and descriptions at start and each body only when used.

## Commands

```bash
npm install
npm test                                  # checks, protocol and eval-file tests
npm run typecheck
node checks/run.ts ../runtime/apps/promobar            # now mode
node checks/run.ts ../runtime/apps/promobar --target   # DynamoDB target
```

## Changes from the requested layout

- `docs/runtime-status.md` and `docs/data-model.md` keep AGENTS.md short
  (OpenAI and Claude Code guidance: the always-loaded file is a map).
- `contract/` gives the target `ctx.db` a typed shape so fixtures typecheck.
- `protocol/` has tests: examples validate against the schema, plan hash
  changes on any edit.
