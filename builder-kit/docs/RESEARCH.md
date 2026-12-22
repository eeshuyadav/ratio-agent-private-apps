# Research: how AI app builders work at scale

Collected 2026-12-23 from primary sources. VERIFIED means read on the fetched
page. UNVERIFIED means from search snippets, secondary sources or memory.
Pages that failed: admin.salesforce.com (403), docs.base44.com security scan
guide (404, a sibling page was used). Retool's current Assist docs and
Shopify Functions generation were not found first-party.

Also reused: the ratio-apps agent workflow (`.agents/skills/build-app`,
`prd-architect`, `trd-architect`, `tdd-author`, `context-keeper`, `deployer`,
`house-conventions`, `docs/agent/*.template.md`), read from the working tree
of the read-only checkout because git commands outside this worktree were
blocked for this agent. The working tree may differ from
`origin/develop-deploy`.

## 1. Structure of prompts, rules and skills

| # | Source | What they do | We adopt or reject |
|---|---|---|---|
| 1 | https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills (VERIFIED) | Skill = folder with `SKILL.md` (`name`, `description`). Three levels: name and description always loaded, body when relevant, linked files when needed. Scripts run without loading their code. | **Adopt.** Nine skills, each body short, long material in `reference/`. The static checks are a script, not prose. |
| 2 | https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices (VERIFIED) | `name` at most 64 chars, lowercase and hyphens. `description` at most 1,024 chars, third person, what and when. Body under 500 lines, references one level deep. Checklists and validate-fix-repeat loops. Evals before docs. | **Adopt** all limits; every description says what and when; references are one level deep; builder and reviewer use the validate-fix loop with `checks/run.ts`. |
| 3 | https://code.claude.com/docs/en/skills (VERIFIED) | Listing truncates description plus `when_to_use` at 1,536 chars. `disable-model-invocation`, `context: fork`, `allowed-tools`. Loaded skills stay in context. | **Adopt** key use case first in each description. **Reject** `disable-model-invocation` for publisher: our gate is the signed tap checked by the harness, which is stronger than a skill flag. |
| 4 | https://code.claude.com/docs/en/best-practices (VERIFIED) | CLAUDE.md and skills are guidance; hooks and deny rules are enforced. Keep CLAUDE.md under 200 lines. Ask for evidence, not "tests pass". Separate reviewer subagent. | **Adopt.** Gates are enforced by hash checks, not prose. AGENTS.md is about 250 lines with detail pushed to `docs/`. Tester must attach screenshots or responses. Reviewer runs in a fresh context. |
| 5 | https://openai.com/index/harness-engineering/ (VERIFIED) | AGENTS.md is a ~100-line map into `docs/`. Architecture enforced by custom linters whose messages say how to fix. Anything not in the repo does not exist for the agent. | **Adopt.** Every rule in `checks/rules.json` has a `fix` string printed with the finding. Memory lives in `.builder/` files, not the transcript. |
| 6 | https://learn.chatgpt.com/docs/agent-configuration/agents-md (VERIFIED) and https://agents.md/ (VERIFIED) | Nearest AGENTS.md wins; Codex caps combined size at 32 KiB. | **Adopt** the AGENTS.md name so it works with any agent; kept far under 32 KiB. |
| 7 | https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents (VERIFIED) | Smallest high-signal context. Few canonical examples over long rule lists. Just-in-time loading. Structured notes for long tasks. | **Adopt.** One reference app (promobar) and one target fixture (winback-target) instead of many rules. Phase-specific memory loading table in `protocol/README.md`. |
| 8 | https://frontier.replit.com/decision-time-guidance/ (VERIFIED) | A classifier injects short situational reminders at the end of the trace each step; system prompt stays fixed for caching (90% cheaper). More than 3 to 4 reminders hurts. | **Defer.** Good for later, once we have production failures. Noted for the harness: keep AGENTS.md stable to keep the prompt cache. |
| 9 | https://raw.githubusercontent.com/stackblitz/bolt.new/main/app/lib/.server/llm/prompts.ts (VERIFIED) | `<system_constraints>` spells out the sandbox (no pip, no native binaries, allowed commands). Full file contents, no placeholders. | **Adopt** as AGENTS.md section 2 and 6: an explicit list of what the runtime allows and blocks, copied from `runtime/scripts/bundle.ts`. |
| 10 | https://docs.lovable.dev/features/knowledge (VERIFIED) | Instructions at workspace, project, personal level, 10,000 chars each. Root AGENTS.md or CLAUDE.md read every message. Rules in instructions, playbooks in skills. | **Adopt** the split: AGENTS.md is rules, skills are playbooks. |
| 11 | https://vercel.com/blog/how-we-made-v0-an-effective-coding-agent (VERIFIED) | Intent-detected knowledge injection, curated read-only code samples, deterministic autofixers under 250 ms. | **Adopt** curated samples (fixtures) and deterministic checks. **Reject** streaming rewrites: out of scope for Claude Code sessions. |
| 12 | ratio-apps `house-conventions`, `build-app` (VERIFIED, local) | Golden template copied, never hand-rolled; `TEMPLATE` markers must be zero after build; five human gates. | **Adopt** golden starter and marker rule (`starter-notes.md`). **Reduce** five gates to two (plan, publish): PRD, TRD and TDD are merged into one plan card plus PRD.md for a non-technical merchant; PR review is replaced by the reviewer skill and static checks. |

## 2. Constraining the generated architecture

| # | Source | What they do | We adopt or reject |
|---|---|---|---|
| 13 | https://help.shopify.com/en/manual/ai-powered-tools/sidekick/generate-apps (VERIFIED) | Sidekick builds admin-only apps limited to Admin API areas (orders, products, customers, discounts, content, analytics). No themes, checkout or customer-facing apps. Merchant installs explicitly; each edit is a version. | **Adopt** a hard scope list (AGENTS.md section 8) and explicit install (`install_ready`). We allow a storefront widget because the runtime has `publishConfig`; Shopify does not. |
| 14 | https://retool.com/blog/assist-ai-product-principles (VERIFIED) | "Constrain the solution space intentionally": org components first; destructive queries reviewed; states limitations rather than attempt likely failures. | **Adopt.** Starter components only; Ratio writes named on the plan card; intake refuses what usually fails. |
| 15 | https://www.anthropic.com/engineering/harness-design-long-running-apps (VERIFIED) | Fixed stack (React, Vite, FastAPI, SQLite). Planner kept even on stronger models because the generator under-scoped without it. | **Adopt** the fixed runtime and an explicit plan step. |
| 16 | https://docs.base44.com/Setting-up-your-app/running-a-security-scan (VERIFIED) | Scan checks table permissions, private fields readable in public apps, exposed secrets, unauthenticated backend functions, AI-credit abuse, dependencies. Fixes never auto-applied. | **Adopt** the mapping to our checks: public route exposure (R11), secrets (code.secrets), unauthenticated handlers (manifest.routes auth). Our multi-tenant isolation is enforced by tickets, not app rules. |
| 17 | https://shopify.dev/docs/apps/build/devmcp (VERIFIED) | Agents get current docs and schemas instead of model memory; code validated against schemas. | **Adopt** in spirit: architecture rules cite real runtime files. **Gap:** we have no live Ratio API schema source; scope names are marked UNVERIFIED. |
| 18 | Lovable default stack React, Vite, Tailwind, shadcn (UNVERIFIED); v0 on shadcn and Tailwind (UNVERIFIED) | Fixed component library. | **Adopt** for the starter's admin and widget (`starter-notes.md`), not decided which library. |

## 3. Planning before code

| # | Source | What they do | We adopt or reject |
|---|---|---|---|
| 19 | https://docs.lovable.dev/features/plan-mode.md (VERIFIED) | Plan mode is read-only, asks clarifying questions, writes `.lovable/plan.md`; on approval the plan is filed and Build mode starts. | **Adopt.** Discovery and plan-writer never write code; PLAN.md is the approved artifact; builder starts only after approval. |
| 20 | https://docs.replit.com/learn/plan-vs-build-mode.md (VERIFIED) | Plan lists scope, changes, risks and a test plan; "plan first and wait". | **Adopt** acceptance items inside the plan card, mapped to slices and to tests. |
| 21 | https://learn.chatgpt.com/guides/best-practices.md (VERIFIED) | Goal, context, constraints, "done when"; let the agent interview you. | **Adopt** one question at a time with options (discovery); each skill has exit criteria. |
| 22 | https://www.anthropic.com/engineering/harness-design-long-running-apps (VERIFIED) | Sprint contracts: generator and evaluator agree on "done" and how to verify before each sprint. | **Adopt** in reduced form: acceptance items are agreed at plan approval and the tester grades exactly those. |
| 23 | ratio-apps `prd-architect`, `trd-architect`, `tdd-author` and templates (VERIFIED, local) | PRD, TRD and TDD each human-approved. Acceptance criteria to test mapping, no orphans. | **Adopt** PRD template (access patterns, handlers, scopes, acceptance) and the no-orphan mapping. **Reject** separate TRD and TDD approvals: merchants cannot review them. |

## 4. Context across sessions

| # | Source | What they do | We adopt or reject |
|---|---|---|---|
| 24 | https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents (VERIFIED) | Feature list in JSON (less likely to be overwritten than Markdown), progress file, git. Each session reads progress, runs a smoke test, does one feature, commits, updates progress. | **Adopt.** STATE.json is JSON; one slice per builder turn; read memory first, write memory last. |
| 25 | ratio-apps `context-keeper` (VERIFIED, local) | STATE.json is the source of truth; read-modify-write whole object; append-only history; gates recorded so restarts do not re-ask; trust disk over phase on conflict. | **Adopt** directly (`protocol/state.md`). |
| 26 | https://cognition.com/blog/dont-build-multi-agents (VERIFIED) | Share full context; parallel subagents make conflicting implicit decisions. Prefer one linear agent. | **Adopt.** One linear builder; subagents only for review and testing, which read files and return a verdict. DECISIONS.md records implicit choices so later turns inherit them. |

## 5. Testing and fix loops

| # | Source | What they do | We adopt or reject |
|---|---|---|---|
| 27 | https://frontier.replit.com/automated-self-testing/ (VERIFIED) | "Potemkin interfaces": UI renders, handlers missing. Playwright in a REPL with ARIA DOM, read-only DB queries, logs. Testing in a subagent; median test session about $0.20. | **Adopt** the Potemkin check (R20), tester as a subagent, logs read as part of the test. |
| 28 | https://docs.replit.com/features/agent/app-testing.md (VERIFIED) | Real browser, video replay, human take-over for logins and CAPTCHAs. | **Adopt** screenshots per step; `skip` allowed only with a reason such as a CAPTCHA. |
| 29 | https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents (VERIFIED) | Agents marked features done after unit tests or curl; browser testing "as a human user would" fixed much of it. | **Adopt.** Tester drives the sandbox store, not just handler tests. |
| 30 | https://www.anthropic.com/engineering/harness-design-long-running-apps (VERIFIED) | Separate evaluator because self-grading is lenient; Claude is a weak QA agent out of the box. | **Adopt** separation; expect to tune the tester skill from eval failures. |
| 31 | https://vercel.com/blog/v0-composite-model-family (VERIFIED) | AutoFix plus final linter pass; error-free generation 93.87% for v0-1.5-md vs 78.43% claude-4-opus. | **Adopt** deterministic checks after every slice. |
| 32 | https://docs.lovable.dev/tips-tricks/best-practice (VERIFIED) and decision-time guidance (VERIFIED) | After a couple of failed fixes, switch to plan mode or a fresh-context model. | **Adopt** a cap of 3 fix attempts per failing item, then `problem` `stuck` with options. |
| 33 | https://www.anthropic.com/engineering/building-effective-agents (VERIFIED) | Stopping conditions, human checkpoints, poka-yoke tools. | **Adopt** 20-turn cap per task and hash-checked gates that make the wrong action impossible rather than discouraged. |

## 6. Refusal and safety

| # | Source | What they do | We adopt or reject |
|---|---|---|---|
| 34 | https://docs.lovable.dev/features/security.md (VERIFIED) | Checks after every change and before publish; workspaces can block publish on critical findings; disclaims a guarantee. | **Adopt** checks after every slice and at publish; blocking findings stop publish. |
| 35 | Sidekick scope (VERIFIED, row 13) and Retool (VERIFIED, row 14) | Fixed list of what can be built; states limitations. | **Adopt** the refuse list and redirect list with alternatives. |
| 36 | https://trailhead.salesforce.com/content/learn/modules/agentforce-agent-testing/trust-your-agents (VERIFIED) | Tests run in a sandbox only because they can modify data. | **Adopt.** Tester never touches the live store. |

## 7. Measuring quality

| # | Source | What they do | We adopt or reject |
|---|---|---|---|
| 37 | https://cognition.com/blog/evaluating-coding-agents (VERIFIED) | Real-use benchmark with typo-laden prompts, simulated users answering clarifying questions, evaluator agents scoring 0 to 1, averaged over runs; evaluators checked against ground truth; held-out split. | **Adopt** simulated merchant, 0-or-1 acceptance grading, 3 runs per case, 5 held-out cases (`evals/README.md`). |
| 38 | https://www.anthropic.com/engineering/writing-tools-for-agents (VERIFIED) | Evals of realistic multi-step tasks; track accuracy, runtime, tool calls, tokens, errors; held-out sets. | **Adopt** cost metrics per case. |
| 39 | https://vercel.com/blog/how-we-made-v0-an-effective-coding-agent (VERIFIED) | Key metric: share of generations with a working preview. | **Adopt** "share of builds reaching a passing test report" as a headline metric. |
| 40 | Agentforce Testing Center (VERIFIED, row 36) | Utterance plus expected response; batch runs; up to 1,000 cases per test. | **Adopt** the case shape (request plus expected class, questions, plan elements, acceptance). |

## Not adopted, and why

- **Multi-agent parallel builders** (UNVERIFIED Replit claims; Cognition
  argues against): our apps are small; one linear builder avoids conflicting
  decisions.
- **Context resets every N steps**: each turn is already a fresh session.
- **Auto-applying security fixes**: Base44 does not, and our fixes must go
  through review and test anyway.
- **Merchant-visible code editor** (Sidekick, Lovable): merchants on Ratio
  approve outcomes, not code.
