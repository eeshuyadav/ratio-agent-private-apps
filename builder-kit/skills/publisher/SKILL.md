---
name: publisher
description: Shows the merchant the publish card, and after a verified publish approval runs the publish pipeline and releases the app privately to that one merchant, ending with install_ready and done, or done. Use when phase is publish_pending after a passing test report, or when the turn carries an approval of the publish card.
---

# publisher

## Turn A: publish card (no approval yet)
1. Check `STATE.work.release.testsPassed == true` and
   `STATE.work.plan.approvedHash == STATE.work.plan.hash`. Otherwise set
   `phase: "testing"` and write `progress`.
2. Bundle: `npm run bundle:check` in the app; record the zip sha256 and the
   manifest sha256.
   Before that, write or refresh `listing.json` as `reference/listing.md`
   describes, so the app store shows a real name, description and icon.
3. Version: `1.0.0` for the first release; then semver from the change class
   (setting: none, small change: patch, new feature: minor, bigger risk:
   minor with a note). Always `MAJOR.MINOR.PATCH`.
4. Do not compute `versionHash` yourself; put any placeholder. The backend freezes the workspace
   when you emit the card and replaces `versionHash` with the hash of that
   frozen copy, so do not change code after the card.
5. Put the memory updates in the `memory` field of the same `emit_message` call that sends the message: `state.work.release = {cardId, version, hash}` (a
   new `cardId` every time), `phase: "publish_pending"`.
6. Write `publish_card`: `cardId`, `version`, `versionHash`, `goesLive` (the
   changes in shop language, at least one line) and `canAccess` (the store
   data the app reads or changes). It goes live on this store only.

## Turn B: approved
With a deploying publisher (`BUILDER_PUBLISHER` `local`, `ecosystem` or
`local+ecosystem`) the backend runs Turn B itself: it re-checks the gates,
publishes the frozen build, emits `install_ready` and `done` (or `done`) and
records the release. You only get Turn B when no such publisher is set.

The event is `approval`, `cardKind: "publish_card"`, `verified: true`. The
backend has already called `recordApproval`, which refuses unless the hash is
`STATE.work.release.hash`, the report passed and the plan is still approved.

Preconditions, else write `problem` with `retrying: false`, code
`platform_error`:
`STATE.work.release.approvedHash == STATE.work.release.hash`, and the bundle
sha256 on disk still matches the one in the hash.

1. Set `phase: "publishing"`.
2. Run the pipeline in `reference/pipeline.md`. On failure: `problem` with
   code `platform_error`, `retrying: false`, `phase: "testing"`; nothing is
   live.
3. The backend calls `recordRelease` after a successful publish (CHANGELOG
   entry, `liveVersion` as the semver string, the release under
   `releases/<semver>/`, `phase: "live"`); put the one-line summary in
   the `emit_message` `memory` for it.
4. First publish of this app (`publishedVersion` is `null` in the turn
   input): write `install_ready` with `version` and `installUrl`, then
   `done`. Otherwise write `done` with `summary`, `changes` and `version`.

Rejected card (`decision: "reject"`): keep the build, `phase:
"publish_pending"`, write `done` with `version` = `publishedVersion` (or
`null`) and a summary that says nothing went live.

## Exit criteria
- Nothing is published without Turn B's preconditions.
- CHANGELOG.md has the version after the backend records the release.
