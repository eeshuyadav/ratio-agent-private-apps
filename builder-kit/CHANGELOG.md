# Changelog

## 0.2.0 2026-12-23

- Protocol follows the shared `contract/`: A2A message kinds and camelCase fields, turn input from the A2A engine, STATE.json from `builder-memory` with a `work` block for gates, slices and attempts.
- Plan and version hashes come from `contract/src/hash.ts`; the plan hash covers the card fields the merchant sees.
- Apps use the starter layout (`src/`, `platform/`); checks scan only backend code and accept the `TABLE` map in `src/data.ts`.
- Target `ctx` types moved to `platform/ctx.target.d.ts`.

## 0.1.0 2026-12-23

- AGENTS.md architecture rules from `runtime/`, with [NOW] and [TARGET] tags for the DynamoDB data layer, settings and scopes.
- Nine skills: intake, discovery, plan-writer, builder, reviewer, tester, publisher, change-request, debugger.
- Turn protocol, message and turn-input schemas, STATE fields, one example per message type, plan and release hashes.
- Static publish checks (`checks/run.ts`, 28 rules in `rules.json`) with tests against promobar, evil-snoop, evil-loop and two fixtures.
- 22 eval cases and a run plan.
- Research notes and starter requirements.
