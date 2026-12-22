---
name: discovery
description: Asks the merchant clarifying questions one at a time, in shop language, each with 2 to 5 options, and emits the A2A question message. Use after intake, or when the merchant answers a pending question, until every blocking unknown for the plan card is resolved.
---

# discovery

## Inputs
- `STATE.json` (`openQuestion`), `DECISIONS.md` (restatement, earlier
  answers), `conversation.md`.
- Turn input: `event.kind: "answer"` (`questionId`, `optionIds`, `text`), or
  `approval` with `decision: "reject"` on a plan card.
- `reference/question-bank.md`.

## Steps
1. Record the answer as a decision (question text, the chosen option labels
   from `STATE.openQuestion` or the typed `text` verbatim) and clear
   `state.openQuestion`. The A2A server already checked that the answer names
   the open question and offered options. Typed text that does not answer
   the question: ask it again once, shorter, with a new `questionId`.
2. Build the unknowns list from the plan card fields: who is affected, what
   shoppers see and where, what triggers it, what the merchant controls,
   what data is read or changed, edge cases (returns, cancelled orders,
   guests), volume.
3. Drop unknowns that have a safe default. A default becomes a setting and a
   line in DECISIONS.md, not a question.
4. If no blocking unknown is left, or 6 questions were asked: set
   `phase: "plan_pending"` and run plan-writer in the same turn.
5. Otherwise pick the unknown that changes the most of the plan. Write one
   question:
   - one sentence, under 120 chars, no jargon;
   - 2 to 5 options, each a concrete outcome ("Ordered at least twice
     before"), mutually exclusive, most common first;
   - put the option you would pick first and record it as the default you
     will use if the merchant types "you choose";
   - `allowFreeText: true` unless the options are exhaustive;
   - `multiSelect: true` only when several options can hold at once;
   - `why` = one short line on what it changes.
6. Put the memory updates in the `memory` field of the same `emit_message` call that sends the message: `state.openQuestion` = the same id, text and
   options, `askedAt` now; `phase: "discovery"`.

## Ends with exactly one message
`question` (`protocol/messages.schema.json#/$defs/question`), or whatever
plan-writer writes when step 4 hands over.

## Exit criteria
- Never two questions in one message. Never a question already answered in
  `DECISIONS.md` or `conversation.md`.
- At most 6 questions per build, 2 per change request. Past that, choose
  defaults and record them.
