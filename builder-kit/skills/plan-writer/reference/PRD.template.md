# PRD: <title> (`<slug>`)

Plan hash: <hash> | Plan version: <n> | Runtime data: tables or dynamodb

## Problem
<One paragraph in the merchant's words.>

## What shoppers see
| Page | Change | Setting that controls it |
|---|---|---|

## Settings
| key | type | label | default | bounds |
|---|---|---|---|---|

## Access patterns
| # | Who reads | Question | Entity | Key used |
|---|---|---|---|---|

## Entities (target shape)
```json
"data": { "tier": "starter", "indexes": [], "entities": {} }
```
Current shape while data is `tables` (see `docs/runtime-status.md`): <table names and ids>.

## Handlers
| Handler | Kind | Trigger | Reads | Writes | Idempotent by |
|---|---|---|---|---|---|

## Ratio scopes
| Scope | Why |
|---|---|

## Limits
Writes per action x peak actions per second = <n> (cap 25). Reads <n> (cap 50).

## Acceptance
| ID | Check | Slice |
|---|---|---|

## Will not
- <item>
