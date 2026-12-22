import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import * as cdk from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as codedeploy from "aws-cdk-lib/aws-codedeploy";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as signer from "aws-cdk-lib/aws-signer";
import * as sqs from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import type { Manifest } from "../shim/src/types.ts";

export interface AppsStackProps extends cdk.StackProps {
  runtimeDir: string;
  platformUrl: string;
  platformPort: number;
  vpcId?: string;
  platformSecurityGroupId?: string;
}

export function loadManifests(runtimeDir: string): Manifest[] {
  const appsDir = path.join(runtimeDir, "apps");
  return readdirSync(appsDir)
    .filter((d) => existsSync(path.join(appsDir, d, "manifest.json")) && existsSync(path.join(runtimeDir, "dist", `${d}.zip`)))
    .map((d) => JSON.parse(readFileSync(path.join(appsDir, d, "manifest.json"), "utf8")) as Manifest);
}

export const LOG_ACTIONS = ["logs:CreateLogStream", "logs:PutLogEvents"];
export const VPC_ENI_ACTIONS = [
  "ec2:CreateNetworkInterface",
  "ec2:DescribeNetworkInterfaces",
  "ec2:DescribeSubnets",
  "ec2:DeleteNetworkInterface",
  "ec2:AssignPrivateIpAddresses",
  "ec2:UnassignPrivateIpAddresses",
];

export function executionPolicy(logGroup: logs.ILogGroup, functionArn: string): iam.PolicyDocument {
  return new iam.PolicyDocument({
    statements: [
      new iam.PolicyStatement({
        sid: "OwnLogGroupOnly",
        actions: LOG_ACTIONS,
        resources: [logGroup.logGroupArn],
      }),
      new iam.PolicyStatement({
        sid: "LambdaManagedVpcEnis",
        actions: VPC_ENI_ACTIONS,
        resources: ["*"],
      }),
      new iam.PolicyStatement({
        sid: "DenyEniCallsFromFunctionCode",
        effect: iam.Effect.DENY,
        actions: [...VPC_ENI_ACTIONS, "ec2:DetachNetworkInterface"],
        resources: ["*"],
        conditions: { ArnLike: { "lambda:SourceFunctionArn": [functionArn, `${functionArn}:*`] } },
      }),
      new iam.PolicyStatement({
        sid: "DenyEverythingElse",
        effect: iam.Effect.DENY,
        notActions: [...LOG_ACTIONS, ...VPC_ENI_ACTIONS],
        resources: ["*"],
      }),
    ],
  });
}

export class AppsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AppsStackProps) {
    super(scope, id, props);

    const vpc = props.vpcId
      ? ec2.Vpc.fromLookup(this, "Vpc", { vpcId: props.vpcId })
      : new ec2.Vpc(this, "Vpc", {
          maxAzs: 2,
          natGateways: 0,
          subnetConfiguration: [
            { name: "apps", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 22 },
            { name: "platform", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
          ],
        });

    const platformSg = props.platformSecurityGroupId
      ? ec2.SecurityGroup.fromSecurityGroupId(this, "PlatformSg", props.platformSecurityGroupId)
      : new ec2.SecurityGroup(this, "PlatformSg", { vpc, description: "Platform API pods", allowAllOutbound: true });

    const appSg = new ec2.SecurityGroup(this, "AppSg", {
      vpc,
      description: "Merchant app functions: may only reach the Platform API",
      allowAllOutbound: false,
    });
    appSg.addEgressRule(platformSg, ec2.Port.tcp(props.platformPort), "Platform API only");
    platformSg.addIngressRule(appSg, ec2.Port.tcp(props.platformPort), "From merchant app functions");

    const signingProfile = new signer.SigningProfile(this, "SigningProfile", {
      platform: signer.Platform.AWS_LAMBDA_SHA384_ECDSA,
      signatureValidity: cdk.Duration.days(365),
    });
    const codeSigning = new lambda.CodeSigningConfig(this, "CodeSigning", {
      signingProfiles: [signingProfile],
      untrustedArtifactOnDeployment: lambda.UntrustedArtifactOnDeployment.ENFORCE,
    });

    const storefront = new s3.Bucket(this, "Storefront", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
    });

    const cronQueue = new sqs.Queue(this, "CronQueue", {
      retentionPeriod: cdk.Duration.days(1),
      deadLetterQueue: { maxReceiveCount: 3, queue: new sqs.Queue(this, "CronDlq", { retentionPeriod: cdk.Duration.days(14) }) },
    });
    const schedulerRole = new iam.Role(this, "SchedulerRole", { assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com") });
    cronQueue.grantSendMessages(schedulerRole);

    const gatewayInvoke = new iam.ManagedPolicy(this, "GatewayInvokePolicy", {
      description: "Attach to the gateway's pod role: it may only invoke the live alias of merchant app functions",
      statements: [
        new iam.PolicyStatement({
          actions: ["lambda:InvokeFunction"],
          resources: [`arn:${this.partition}:lambda:${this.region}:${this.account}:function:ratio-app-*:live`],
        }),
        new iam.PolicyStatement({ actions: ["sqs:ReceiveMessage", "sqs:DeleteMessage"], resources: [cronQueue.queueArn] }),
      ],
    });

    const platformStorage = new iam.ManagedPolicy(this, "PlatformStoragePolicy", {
      description: "Attach to the Platform API's pod role: storefront config writes",
      statements: [new iam.PolicyStatement({ actions: ["s3:PutObject"], resources: [storefront.arnForObjects("*/config.json")] })],
    });

    for (const m of loadManifests(props.runtimeDir)) {
      const id = m.slug.replace(/(^|-)([a-z])/g, (_x, _d, c: string) => c.toUpperCase());
      const functionName = `ratio-app-${m.slug}`;
      const logGroup = new logs.LogGroup(this, `${id}Logs`, {
        logGroupName: `/aws/lambda/${functionName}`,
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
      const functionArn = `arn:${this.partition}:lambda:${this.region}:${this.account}:function:${functionName}`;
      const role = new iam.Role(this, `${id}Role`, {
        assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
        description: `${functionName}: own log group and Lambda-managed VPC network interfaces only`,
        inlinePolicies: { [`${functionName}-runtime`]: executionPolicy(logGroup, functionArn) },
      });
      const fn = new lambda.Function(this, `${id}Fn`, {
        functionName,
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: "index.handler",
        code: lambda.Code.fromAsset(path.join(props.runtimeDir, "dist", `${m.slug}.zip`)),
        memorySize: Math.max(128, m.limits?.memoryMb ?? 256),
        timeout: cdk.Duration.millis(m.limits?.timeoutMs ?? 10_000),
        environment: { PLATFORM_URL: props.platformUrl, NODE_OPTIONS: "--enable-source-maps" },
        role,
        logGroup,
        vpc,
        vpcSubnets: props.vpcId ? { subnetType: ec2.SubnetType.PRIVATE_ISOLATED } : { subnetGroupName: "apps" },
        securityGroups: [appSg],
        codeSigningConfig: codeSigning,
        retryAttempts: 0,
        reservedConcurrentExecutions: (m.limits as { reserved?: number } | undefined)?.reserved,
        tracing: lambda.Tracing.DISABLED,
      });
      const alias = new lambda.Alias(this, `${id}Live`, { aliasName: "live", version: fn.currentVersion });
      const errors = new cloudwatch.Alarm(this, `${id}Errors`, {
        alarmName: `ratio-app-${m.slug}-canary-errors`,
        metric: alias.metricErrors({ period: cdk.Duration.minutes(1) }),
        threshold: 3,
        evaluationPeriods: 2,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      const slow = new cloudwatch.Alarm(this, `${id}Duration`, {
        alarmName: `ratio-app-${m.slug}-canary-duration`,
        metric: alias.metricDuration({ period: cdk.Duration.minutes(1), statistic: "p95" }),
        threshold: (m.limits?.timeoutMs ?? 10_000) * 0.8,
        evaluationPeriods: 3,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      new codedeploy.LambdaDeploymentGroup(this, `${id}Deploy`, {
        alias,
        deploymentConfig: codedeploy.LambdaDeploymentConfig.CANARY_10PERCENT_10MINUTES,
        alarms: [errors, slow],
        autoRollback: { failedDeployment: true, stoppedDeployment: true, deploymentInAlarm: true },
      });
      for (const [name, cron] of Object.entries(m.cron ?? {})) {
        new scheduler.CfnSchedule(this, `${id}Cron${name.replace(/[^A-Za-z0-9]/g, "")}`, {
          name: `ratio-app-${m.slug}-${name}`.slice(0, 64),
          scheduleExpression: cron.schedule,
          flexibleTimeWindow: { mode: "FLEXIBLE", maximumWindowInMinutes: 15 },
          target: { arn: cronQueue.queueArn, roleArn: schedulerRole.roleArn, input: JSON.stringify({ app: m.slug, name }) },
        });
      }
      new cdk.CfnOutput(this, `${id}Alias`, { value: alias.functionArn });
    }

    const dataTable = (id: string, tableName: string, gsi1: boolean) =>
      new dynamodb.TableV2(this, id, {
        tableName,
        partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
        sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
        billing: dynamodb.Billing.onDemand({ maxReadRequestUnits: 50, maxWriteRequestUnits: 25 }),
        globalSecondaryIndexes: gsi1
          ? [
              {
                indexName: "GSI1",
                partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
                sortKey: { name: "GSI1SK", type: dynamodb.AttributeType.STRING },
                maxReadRequestUnits: 50,
                maxWriteRequestUnits: 25,
              },
            ]
          : [],
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        deletionProtection: true,
        timeToLiveAttribute: "ttl",
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
    const platformTable = dataTable("PlatformTable", "pa-platform", false);
    for (const m of loadManifests(props.runtimeDir)) {
      const id = m.slug.replace(/(^|-)([a-z])/g, (_x, _d, c: string) => c.toUpperCase());
      const table = dataTable(`${id}Table`, `pa-${m.slug}`, true);
      new cdk.CfnOutput(this, `${id}TableName`, { value: table.tableName });
    }
    const tableArn = (suffix: string) => `arn:${this.partition}:dynamodb:${this.region}:${this.account}:table/pa-${suffix}`;
    const platformData = new iam.ManagedPolicy(this, "PlatformDataPolicy", {
      description: "Attach to the Platform API's pod role: item access to pa-* DynamoDB tables only, no Scan",
      statements: [
        new iam.PolicyStatement({
          actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query", "dynamodb:DescribeTable"],
          resources: [tableArn("*"), tableArn("*/index/*")],
        }),
      ],
    });

    new cdk.CfnOutput(this, "GatewayInvokePolicyArn", { value: gatewayInvoke.managedPolicyArn });
    new cdk.CfnOutput(this, "PlatformStoragePolicyArn", { value: platformStorage.managedPolicyArn });
    new cdk.CfnOutput(this, "PlatformDataPolicyArn", { value: platformData.managedPolicyArn });
    new cdk.CfnOutput(this, "PlatformTableName", { value: platformTable.tableName });
    new cdk.CfnOutput(this, "SigningProfileName", { value: signingProfile.signingProfileName });
    new cdk.CfnOutput(this, "StorefrontBucket", { value: storefront.bucketName });
    new cdk.CfnOutput(this, "CronQueueUrl", { value: cronQueue.queueUrl });
  }
}
