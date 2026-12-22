# Changelog

## 0.1.0 2026-12-23

- AGENTS.md architecture rules from `runtime/`, with [NOW] and [TARGET] tags for the DynamoDB data layer, settings and scopes.
- Nine skills: intake, discovery, plan-writer, builder, reviewer, tester, publisher, change-request, debugger.
- Turn protocol, message and turn-input schemas, STATE fields, one example per message type, plan and release hashes.
- Static publish checks (`checks/run.ts`, 28 rules in `rules.json`) with tests against promobar, evil-snoop, evil-loop and two fixtures.
- 22 eval cases and a run plan.
- Research notes and starter requirements.
