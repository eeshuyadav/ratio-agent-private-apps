# Builder kit

Rules, skills, protocol, checks and evals for the private-app Builder agent.
Research behind the choices: `docs/RESEARCH.md`.

| Path | What |
|---|---|
| `AGENTS.md` | architecture rules every app follows; loaded every turn |
| `docs/runtime-status.md` | what `runtime/` implements today vs the DynamoDB target |
| `docs/data-model.md` | entity and key design for the target |
| `skills/<name>/SKILL.md` | the nine skills, each with `reference/` files |
| `protocol/` | turn protocol, copies of the shared schemas from `contract/` (messages, turn input, STATE), STATE fields, examples, `hash.ts` |
| `platform/ctx.target.d.ts` | target `ctx` types (`@ratio/app`); the current types are the starter's `platform/` |
| `checks/` | `rules.json` and `run.ts`, the static publish checks |
| `evals/` | merchant requests with expected outcomes |
| `starter-notes.md` | what the skills rely on in `starter/` |

## How it is installed in the sandbox

The harness copies `AGENTS.md` to the app root as `CLAUDE.md` content (or
imports it), and `skills/*` to `.claude/skills/`. Claude Code loads skill
names and descriptions at start and each body only when the agent calls the
Skill tool with that name; the system prompt tells it to do that instead of
reading `SKILL.md` files. `protocol/` and
the repo's `contract/` folder (dependency-free) go with the kit, because
`protocol/hash.ts` imports `contract/src/hash.ts`.

Apps use the starter's layout (`app.ts`, `src/`, `platform/`, `admin/`,
`widget/`); the checks scan `app.ts` and every folder but `admin/`, `widget/`,
`scripts/`, `test/`, `build/` and `platform/` as backend code.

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
- `platform/ctx.target.d.ts` gives the target `ctx.db` a typed shape so
  fixtures typecheck.
- `protocol/` has tests: the schema copies match `contract/schema/`, examples
  validate, the plan hash changes on any edit, the `state.md` example
  validates. `contract/test/consistency.test.ts` checks the kit against
  `a2a/` and `builder-memory/`.
