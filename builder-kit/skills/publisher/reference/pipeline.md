# Publish pipeline

Status per step: `runtime/` today vs target.

| Step | Command or system | Status |
|---|---|---|
| 1 Static checks | `node builder-kit/checks/run.ts <app>` and `npm run check` in the app | implemented here and in the starter |
| 2 Bundle | `npm run bundle:check` in the app (stages the backend, runs `runtime/scripts/bundle.ts`: esbuild, blocked imports, 10 MB) | implemented |
| 3 Manifest load | gateway `Registry::load_dir` validation | implemented |
| 4 Code signing | CDK code signing config (`runtime/infra/stack.ts`) | synth only, not deployed |
| 5 Deploy function, alias `live`, canary with alarm rollback | `runtime/infra/stack.ts` | synth only |
| 6 Provision data | MySQL schema per app (`provision.rs`) today; DynamoDB table per app target | MySQL implemented, DynamoDB not |
| 7 Private release to one merchant | control plane registry entry scoped to the mid | not implemented |
| 8 Storefront assets | S3 writer for `config.json` and widget script | not implemented (local folder) |

The publisher calls the control plane's publish endpoint for steps 3 to 8
(contract owned by the control plane). Until it exists, the publisher stops
after step 2 and writes `problem` with `retrying: false` and `what` =
"Publishing is not switched on yet".
