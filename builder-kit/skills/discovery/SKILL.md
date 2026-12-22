---
name: discovery
description: Asks the merchant clarifying questions one at a time, in shop language, each with 2 to 5 options, and emits the A2A question message. Use after intake, or when the merchant answers a pending question, until every blocking unknown for the plan card is resolved.
---

# discovery

## Inputs
- `STATE.json` (`intake`, `questions`), `conversation.md`.
- Turn input: `answer` (`question_id`, `option_id` or `free_text`) or text.
- `reference/question-bank.md`.

## Steps
1. Record the answer: set `answer` on `STATE.questions.asked[<pending>]`,
   clear `pending`. Free text that does not answer the question: keep the
   question pending and re-ask it once, shorter.
2. Build the unknowns list from the plan card fields: who is affected, what
   shoppers see and where, what triggers it, what the merchant controls,
   what data is read or changed, edge cases (returns, cancelled orders,
   guests), volume.
3. Drop unknowns that have a safe default. A default becomes a setting and a
   line in DECISIONS.md, not a question.
4. If no blocking unknown is left, or 6 questions were asked: set
   `phase: "plan"` and run plan-writer in the same turn.
5. Otherwise pick the unknown that changes the most of the plan. Write one
   question:
   - one sentence, under 120 chars, no jargon;
   - 2 to 5 options, each a concrete outcome ("Ordered at least twice
     before"), mutually exclusive, most common first;
   - `default_option_id` = the option you would pick;
   - `allow_free_text: true` unless the options are exhaustive;
   - `why` = one short line on what it changes.
6. Write memory: `questions.pending`, `questions.asked[]` with `topic`.

## Ends with exactly one message
`question` (`messages.schema.json#/$defs/question`), or whatever plan-writer
emits when step 4 hands over.

## Exit criteria
- Never two questions in one message. Never a question already answered in
  `conversation.md`.
- At most 6 questions per build, 2 per change request. Past that, choose
  defaults and record them.
