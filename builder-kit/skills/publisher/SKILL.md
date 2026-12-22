---
name: publisher
description: Shows the merchant the publish card, and after a verified confirm_publish tap runs the publish pipeline and releases the app privately to that one merchant, ending with install_ready or done. Use when phase is publish_confirm after a passing test report, or when the turn carries a confirm_publish signed action.
---

# publisher

## Turn A: publish card (no tap yet)
1. Check `STATE.release.passed == true` and the test report id matches
   `.builder/test_report.json`. Otherwise `phase: "test"` and emit
   `progress`.
2. Bundle: `npm run bundle -- <slug>` in `runtime/`; record the zip sha256
   and the manifest sha256.
3. Version: `1.0.0` for the first release; then semver from the change class
   (setting: none, small change: patch, new feature: minor, bigger risk:
   minor with a note).
4. `release_hash = releaseHash({plan_hash, manifest_sha256, bundle_sha256,
   test_report_id})` (`protocol/hash.ts`). Save to `STATE.release` and
   `STATE.gates.publish = {status: "pending", hash}`.
5. Emit `publish_card` with `changes` in shop language (from CHANGELOG draft),
   `visible_to: "this_store_only"`, `actions: ["confirm_publish", "not_now"]`.

## Turn B: confirmed
Preconditions, else `problem` `gate_mismatch`: `signed_action.action ==
"confirm_publish"`, `verified`, `release_hash == STATE.release.hash`, new
`action_id`, and the bundle sha256 on disk still matches.

1. Set `STATE.gates.publish` approved, `phase: "publishing"`.
2. Run the pipeline in `reference/pipeline.md`. On failure: `problem`
   `publish_failed`, `phase: "test"`; nothing is live.
3. Append CHANGELOG.md: `## <version> <date>` + the card's `changes`.
4. First release, not installed: emit `install_ready`. Already installed:
   the live alias moves, emit `done` with `outcome: "updated"`.
5. Install event later (`event.install_result.ok`): set `phase: "live"`,
   `STATE.live`, emit `done` with `outcome: "published"`.

`not_now` tap: keep `phase: "publish_confirm"`, emit `done` with
`outcome: "answered"`, text says the build is saved.

## Exit criteria
- Nothing is published without Turn B's preconditions.
- CHANGELOG.md has the version; `STATE.live.version` set after install.
