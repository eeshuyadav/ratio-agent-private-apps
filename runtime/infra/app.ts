import path from "node:path";
import { fileURLToPath } from "node:url";
import * as cdk from "aws-cdk-lib";
import { AppsStack } from "./stack.ts";

const runtimeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = new cdk.App({ outdir: path.join(runtimeDir, "cdk.out") });
const ctx = (k: string) => app.node.tryGetContext(k) ?? process.env[k.toUpperCase().replace(/-/g, "_")];

new AppsStack(app, ctx("stack-name") ?? "RatioAppsDev", {
  runtimeDir,
  platformUrl: ctx("platform-url") ?? "http://platform-api.ratio.internal:4100",
  platformPort: Number(ctx("platform-port") ?? 4100),
  vpcId: ctx("vpc-id"),
  platformSecurityGroupId: ctx("platform-sg-id"),
  env: ctx("vpc-id") ? { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? "ap-south-1" } : undefined,
});
app.synth();
