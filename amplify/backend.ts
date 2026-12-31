import { defineBackend } from "@aws-amplify/backend";
import { Aws, CfnOutput, CustomResource, RemovalPolicy, Stack, Tags } from "aws-cdk-lib";
import { CfnBucket } from "aws-cdk-lib/aws-s3";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import {
  AttributeType,
  BillingMode,
  ProjectionType,
  Table,
  TableEncryption,
} from "aws-cdk-lib/aws-dynamodb";
import {
  ApiMapping,
  CfnStage,
  DomainName,
  HttpApi,
  HttpMethod,
  CorsHttpMethod,
} from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import {
  Certificate,
  CertificateValidation,
} from "aws-cdk-lib/aws-certificatemanager";
import {
  ARecord,
  AaaaRecord,
  HostedZone,
  RecordTarget,
} from "aws-cdk-lib/aws-route53";
import { ApiGatewayv2DomainProperties } from "aws-cdk-lib/aws-route53-targets";
import { auth } from "./auth/resource";
import { data } from "./data/resource";
import { storage } from "./storage/resource";
import { dhcDesignStorageProxy } from "./functions/dhcDesignStorageProxy/resource";
import { postConfirmation } from "./functions/postConfirmation/resource";
import { createDigitalHome } from "./functions/createDigitalHome/resource";
import { edgeDeviceAuthz } from "./functions/edgeDeviceAuthz/resource";
import { edgeToken } from "./functions/edgeToken/resource";
import { edgeTelemetry } from "./functions/edgeTelemetry/resource";
import { edgeTokenRotate } from "./functions/edgeTokenRotate/resource";
import { edgeHomes } from "./functions/edgeHomes/resource";
import { edgeMarket } from "./functions/edgeMarket/resource";
import { market } from "./functions/market/resource";
import { templates } from "./functions/templates/resource";
import { terms } from "./functions/terms/resource";
import { edgeTemplates } from "./functions/edgeTemplates/resource";
import { configurations } from "./functions/configurations/resource";
import { edgeConfigurations } from "./functions/edgeConfigurations/resource";
import { homeVault } from "./functions/homeVault/resource";
import { inventory } from "./functions/inventory/resource";
import { labels } from "./functions/labels/resource";
import { organisations } from "./functions/organisations/resource";
import { edgeVault } from "./functions/edgeVault/resource";
import { edgeNetwork } from "./functions/edgeNetwork/resource";
import { edgeDeviceApproval } from "./functions/edgeDeviceApproval/resource";
import { adminDebug } from "./functions/adminDebug/resource";
import { adminMfaGate } from "./functions/adminMfaGate/resource";
import { mcp } from "./functions/mcp/resource";
import { capture } from "./functions/capture/resource";
import { CLAUDE_CALLBACKS } from "./functions/mcp/protocol";
import { Duration, Fn } from "aws-cdk-lib";
import { Rule, Schedule } from "aws-cdk-lib/aws-events";
import { LambdaFunction } from "aws-cdk-lib/aws-events-targets";
import { FunctionUrl, FunctionUrlAuthType, HttpMethod as UrlMethod } from "aws-cdk-lib/aws-lambda";
import { CfnManagedLoginBranding, CfnUserPoolClient, CfnUserPoolResourceServer } from "aws-cdk-lib/aws-cognito";

/** Each branch's Portal, for links back to it. */
const MCP_SITE_URL: Record<string, string> = { main: "https://portal.digitalhome.cloud/", stage: "https://stage-portal.digitalhome.cloud/" };

const backend = defineBackend({
  auth,
  data,
  storage,
  dhcDesignStorageProxy,
  postConfirmation,
  createDigitalHome,
  edgeDeviceAuthz,
  edgeToken,
  edgeTelemetry,
  edgeTokenRotate,
  edgeHomes,
  edgeMarket,
  market,
  templates,
  terms,
  edgeTemplates,
  configurations,
  edgeConfigurations,
  homeVault,
  inventory,
  labels,
  organisations,
  edgeVault,
  edgeNetwork,
  edgeDeviceApproval,
  adminDebug,
  adminMfaGate,
  mcp,
  capture,
});

// ─── dhcDesignStorageProxy IAM + env wiring (DH-SPEC-203, audit C-2 v2) ─────
// The Lambda needs:
//   1. S3 GetObject/PutObject/DeleteObject on the bucket (so it can sign URLs).
//   2. DDB Query on the SmartHomeDesign table (so it can verify ownership).
//   3. Two env vars resolving to the bucket name and table name.
// Gen 2 doesn't auto-grant cross-resource IAM when a function is attached as
// a custom-mutation handler, so we do it explicitly here.
const proxyLambda = backend.dhcDesignStorageProxy.resources.lambda;
const bucket = backend.storage.resources.bucket;

// ─── Storage hardening (every deployed branch alike) ───────────────────────
// Amplify creates the bucket with sandbox defaults: RemovalPolicy.DESTROY, an
// auto-delete custom resource that empties it when the stack goes, no
// versioning, CORS for every origin. The bucket holds each home's vault and
// configurations (ADRs 0018, 0019), so on a deployed branch (stage, main —
// identical on purpose) it is kept, versioned and closed. A personal sandbox
// (AWS_BRANCH unset) keeps the defaults and still cleans up after itself.
if (process.env.AWS_BRANCH) {
  const cfnBucket = backend.storage.resources.cfnResources.cfnBucket as CfnBucket;
  // Kept when the stack or the branch is removed. Written as a template
  // override: Amplify's auto-delete mixin validates that the bucket's own
  // removal policy stays DESTROY, so that option is left alone and the
  // rendered template says Retain.
  cfnBucket.addOverride("DeletionPolicy", "Retain");
  cfnBucket.addOverride("UpdateReplacePolicy", "Retain");
  // The auto-delete resource is left in the template (removing it would send
  // its handler a Delete event) but retained, so a stack deletion never calls
  // it; and its handler only empties a bucket that carries this tag.
  (bucket.node.findChild("AutoDeleteObjectsCustomResource") as CustomResource)
    .applyRemovalPolicy(RemovalPolicy.RETAIN);
  Tags.of(bucket).remove("aws-cdk:auto-delete-objects");
  // An overwritten or deleted file can be recovered for 90 days.
  cfnBucket.versioningConfiguration = { status: "Enabled" };
  cfnBucket.lifecycleConfiguration = {
    rules: [{
      id: "expire-old-versions",
      status: "Enabled",
      noncurrentVersionExpiration: { noncurrentDays: 90 },
      abortIncompleteMultipartUpload: { daysAfterInitiation: 7 },
      expiredObjectDeleteMarker: true,
    }],
  };
  // Stated, not left to S3's defaults: S3-managed keys (nothing of ours to
  // lose), no public access by ACL or bucket policy (public/* is read through
  // the Cognito guest role, which this does not affect), no ACLs at all.
  cfnBucket.bucketEncryption = {
    serverSideEncryptionConfiguration: [{ serverSideEncryptionByDefault: { sseAlgorithm: "AES256" }, bucketKeyEnabled: true }],
  };
  cfnBucket.publicAccessBlockConfiguration = {
    blockPublicAcls: true, blockPublicPolicy: true, ignorePublicAcls: true, restrictPublicBuckets: true,
  };
  cfnBucket.ownershipControls = { rules: [{ objectOwnership: "BucketOwnerEnforced" }] };
  // Browsers only from the platform's own apps (edges are no browsers). Not
  // an access control — every request needs a signed URL or Cognito — but
  // nothing else needs it.
  const apps = { portal: "d2996kz21l6s55", designer: "d32uewjxwze9ge", modeler: "d3dbklx3mmld1g" };
  const origins = [
    ...Object.entries(apps).flatMap(([name, id]) => [
      `https://${name}.digitalhome.cloud`, `https://stage-${name}.digitalhome.cloud`,
      `https://main.${id}.amplifyapp.com`, `https://stage.${id}.amplifyapp.com`,
    ]),
    "http://localhost:8000", "http://localhost:8001", "http://localhost:8002",
  ];
  cfnBucket.corsConfiguration = {
    corsRules: [{
      allowedOrigins: origins,
      allowedMethods: ["GET", "HEAD", "PUT", "POST", "DELETE"],
      allowedHeaders: ["*"],
      exposedHeaders: ["x-amz-server-side-encryption", "x-amz-request-id", "x-amz-id-2", "ETag"],
      maxAge: 3000,
    }],
  };
}

const smartHomeDesignTable = backend.data.resources.tables.SmartHomeDesign;
const digitalHomeTable = backend.data.resources.tables.DigitalHome;

proxyLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
    resources: [`${bucket.bucketArn}/*`],
  })
);

proxyLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: [
      "dynamodb:GetItem",
      "dynamodb:Query",
      "dynamodb:Scan",
      "dynamodb:BatchGetItem",
    ],
    resources: [
      smartHomeDesignTable.tableArn,
      `${smartHomeDesignTable.tableArn}/index/*`,
      digitalHomeTable.tableArn,
    ],
  })
);

backend.dhcDesignStorageProxy.addEnvironment(
  "STORAGE_BUCKET_NAME",
  bucket.bucketName
);
backend.dhcDesignStorageProxy.addEnvironment(
  "SMARTHOMEDESIGN_TABLE_NAME",
  smartHomeDesignTable.tableName
);
backend.dhcDesignStorageProxy.addEnvironment(
  "DIGITALHOME_TABLE_NAME",
  digitalHomeTable.tableName
);

// ─── DDB Point-in-Time Recovery (audit M-6) ────────────────────────────────
// Gen 2's data tables are wrapped by the AmplifyDynamoDbTable construct (not
// standard CfnTable), so the knob is exposed via cfnResources.amplifyDynamoDb
// Tables[name].pointInTimeRecoveryEnabled. PITR is free up to 35 days of
// recovery window and gives us a rollback path if a table is accidentally
// truncated.
const tablesNeedingPITR = [
  "UserProfile",
  "LibraryItem",
  "DigitalHome",
  "SmartHomeDesign",
  "DeviceInstance",
] as const;
for (const tableName of tablesNeedingPITR) {
  backend.data.resources.cfnResources.amplifyDynamoDbTables[
    tableName
  ].pointInTimeRecoveryEnabled = true;
}

// ─── postConfirmation IAM (Cognito group management) ────────────────────────
// The trigger needs to call cognito-idp:AdminAddUserToGroup, GetGroup, and
// CreateGroup. Gen 2's defineAuth({ triggers }) wires the Lambda invocation
// principal but does NOT auto-grant Cognito admin IAM, so we add it here.
//
// Important: scope to a wildcard userpool ARN, NOT backend.auth.resources
// .userPool.userPoolArn, to avoid a CFN circular dependency. The auth stack
// already references the postConfirmation Lambda (as a trigger), so adding
// a back-reference from the Lambda's role to the User Pool would close the
// cycle. The trigger event carries `event.userPoolId` at runtime — the
// Lambda uses that to address the actual pool — so a region+account-scoped
// wildcard is sufficient and keeps the IAM tight to this AWS account.
const proxyStack = Stack.of(backend.postConfirmation.resources.lambda);
const userPoolWildcardArn = `arn:aws:cognito-idp:${proxyStack.region}:${proxyStack.account}:userpool/*`;

backend.postConfirmation.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: [
      "cognito-idp:AdminAddUserToGroup",
      "cognito-idp:GetGroup",
      "cognito-idp:CreateGroup",
    ],
    resources: [userPoolWildcardArn],
  })
);

// ─── adminMfaGate IAM (pre-token-generation trigger) ────────────────────────
// Reads the user's MFA settings (AdminGetUser) to decide whether dhc-admins
// goes into the token. Same wildcard-userpool pattern as postConfirmation, for
// the same reason: the auth stack references this trigger, so pointing the
// role at the pool's ARN would close a CloudFormation cycle.
backend.adminMfaGate.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["cognito-idp:AdminGetUser"],
    resources: [userPoolWildcardArn],
  })
);

// ─── createDigitalHome IAM + env wiring (Step 1 / abox.md) ─────────────────
// The Lambda performs:
//   - S3 PutObject under Private/DigitalHomes/* and Public/DigitalHomes/*
//     for abox.ttl, graph.jsonld, and folder placeholders.
//   - DDB GetItem/PutItem on the DigitalHome table (uniqueness + persist).
//   - Cognito CreateGroup + AdminAddUserToGroup (per-home group named after
//     the smartHomeId).
//
// Same wildcard-userpool pattern as postConfirmation — createDigitalHome is
// not a Cognito trigger, so we *could* reference backend.auth.resources
// .userPool.userPoolArn directly, but the wildcard is symmetrical with the
// existing pattern and keeps the IAM language consistent. We do, however,
// pass the User Pool ID to the Lambda via env var (no circular dep — the
// dependency only flows Lambda → UserPool, not back).
const createDhLambda = backend.createDigitalHome.resources.lambda;

createDhLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["s3:PutObject"],
    resources: [
      `${bucket.bucketArn}/Private/DigitalHomes/*`,
      `${bucket.bucketArn}/Public/DigitalHomes/*`,
    ],
  })
);

createDhLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:PutItem"],
    resources: [digitalHomeTable.tableArn],
  })
);

createDhLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: [
      "cognito-idp:CreateGroup",
      "cognito-idp:AdminAddUserToGroup",
    ],
    resources: [userPoolWildcardArn],
  })
);

backend.createDigitalHome.addEnvironment(
  "STORAGE_BUCKET_NAME",
  bucket.bucketName
);
backend.createDigitalHome.addEnvironment(
  "DIGITALHOME_TABLE_NAME",
  digitalHomeTable.tableName
);
backend.createDigitalHome.addEnvironment(
  "USER_POOL_ID",
  backend.auth.resources.userPool.userPoolId
);

// ─── Edge ↔ Cloud registration (DH-SPEC-100) ──────────────────────────────
// The RFC 8628 device-flow endpoints for digitalhome-edge boxes. This is the
// repo's first API Gateway and first CDK-native DynamoDB tables — everything
// else is AppSync/Cognito. All of it lives in a dedicated "edge" nested stack;
// the Lambdas (in their own function stacks) reach it via cross-stack refs.
//
// Wire spec: digitalhome-edge/docs/specs/edge-cloud-api.md v0.2.
//
// The 4 HTTP Lambdas share resourceGroupName "edge", so they live in one nested
// stack; we build the tables + HTTP API into that SAME stack (Stack.of the
// grouped Lambda). Colocating the API (which references the Lambdas) with the
// tables (which the Lambdas reference) avoids the cross-stack circular
// dependency that a standalone createStack() would create. The AppSync approval
// Lambda stays in the "data" group and reads the edge tables one-directionally.
const edgeStack = Stack.of(backend.edgeDeviceAuthz.resources.lambda);

// DeviceCodes — short-lived pairing state (spec §5.1). Auto-expires 10 min
// after creation via the `expires_at` TTL attribute (unix epoch seconds).
// GSI `byUserCode` lets the Portal /link page (and the authz collision check)
// find a row by the human-typed user_code.
const deviceCodesTable = new Table(edgeStack, "DeviceCodes", {
  partitionKey: { name: "device_code", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  timeToLiveAttribute: "expires_at",
  pointInTimeRecovery: true,
  encryption: TableEncryption.AWS_MANAGED,
});
deviceCodesTable.addGlobalSecondaryIndex({
  indexName: "byUserCode",
  partitionKey: { name: "user_code", type: AttributeType.STRING },
  projectionType: ProjectionType.KEYS_ONLY,
});

// EdgeRegistry — durable per-edge record (spec §5.2). Rows land here only after
// a Cognito-approved token exchange. Stores sha256(device_token), never the
// raw token. GSIs: dedup on re-link by machine_id, admin list-per-home by
// home_id.
const edgeRegistryTable = new Table(edgeStack, "EdgeRegistry", {
  partitionKey: { name: "edge_id", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecovery: true,
  encryption: TableEncryption.AWS_MANAGED,
});
edgeRegistryTable.addGlobalSecondaryIndex({
  indexName: "byMachineId",
  partitionKey: { name: "machine_id", type: AttributeType.STRING },
  projectionType: ProjectionType.ALL,
});
edgeRegistryTable.addGlobalSecondaryIndex({
  indexName: "byHomeId",
  partitionKey: { name: "home_id", type: AttributeType.STRING },
  sortKey: { name: "edge_id", type: AttributeType.STRING },
  projectionType: ProjectionType.ALL,
});
// byOwner — the Portal "My Edges" view lists a user's registered edges.
edgeRegistryTable.addGlobalSecondaryIndex({
  indexName: "byOwner",
  partitionKey: { name: "linked_by_cognito_sub", type: AttributeType.STRING },
  sortKey: { name: "edge_id", type: AttributeType.STRING },
  projectionType: ProjectionType.ALL,
});

// Wire table names into every edge Lambda (the 4 HTTP handlers + the AppSync
// approval handler) and grant least-privilege DDB access per spec §8.1.
const edgeAuthzFn = backend.edgeDeviceAuthz.resources.lambda;
const edgeTokenFn = backend.edgeToken.resources.lambda;
const edgeTelemetryFn = backend.edgeTelemetry.resources.lambda;
const edgeRotateFn = backend.edgeTokenRotate.resources.lambda;
const edgeHomesFn = backend.edgeHomes.resources.lambda;
const edgeMarketFn = backend.edgeMarket.resources.lambda;
const edgeTemplatesFn = backend.edgeTemplates.resources.lambda;
const edgeApprovalFn = backend.edgeDeviceApproval.resources.lambda;

for (const fn of [
  backend.edgeDeviceAuthz,
  backend.edgeToken,
  backend.edgeTelemetry,
  backend.edgeTokenRotate,
  backend.edgeHomes,
  backend.edgeMarket,
  backend.edgeTemplates,
  backend.edgeConfigurations,
  backend.edgeVault,
  backend.edgeNetwork,
]) {
  fn.addEnvironment("DEVICE_CODES_TABLE_NAME", deviceCodesTable.tableName);
  fn.addEnvironment("EDGE_REGISTRY_TABLE_NAME", edgeRegistryTable.tableName);
}
// verification_uri the box shows (QR) points the user at the matching Portal
// per environment: stage → stage-portal, otherwise prod.
const deployBranch = process.env.AWS_BRANCH;
const portalLinkUrl =
  process.env.PORTAL_LINK_URL ||
  (deployBranch === "stage"
    ? "https://stage-portal.digitalhome.cloud/link"
    : "https://portal.digitalhome.cloud/link");
backend.edgeDeviceAuthz.addEnvironment("PORTAL_LINK_URL", portalLinkUrl);

// edgeDeviceAuthz: only writes pending DeviceCodes rows + reads the user_code
// GSI for collision avoidance.
edgeAuthzFn.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:PutItem", "dynamodb:Query"],
    resources: [
      deviceCodesTable.tableArn,
      `${deviceCodesTable.tableArn}/index/*`,
    ],
  })
);

// edgeToken: reads/updates/deletes DeviceCodes, queries the machine_id GSI for
// re-link dedup, and writes the durable EdgeRegistry row.
edgeTokenFn.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: [
      "dynamodb:GetItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
    ],
    resources: [deviceCodesTable.tableArn],
  })
);
edgeTokenFn.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:PutItem", "dynamodb:Query"],
    resources: [
      edgeRegistryTable.tableArn,
      `${edgeRegistryTable.tableArn}/index/*`,
    ],
  })
);

// edgeTelemetry + edgeTokenRotate: read/update the EdgeRegistry row by PK only.
for (const fn of [edgeTelemetryFn, edgeRotateFn]) {
  fn.addToRolePolicy(
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
      resources: [edgeRegistryTable.tableArn],
    })
  );
}

// edgeHomes: verifies the token (GetItem on EdgeRegistry), then reads the
// DigitalHome table (Scan filtered by owner, GetItem for the linked home).
edgeHomesFn.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem"],
    resources: [edgeRegistryTable.tableArn],
  })
);
edgeHomesFn.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    // UpdateItem: only to mint a missing homeId, once (home-id/ensureHomeId)
    actions: ["dynamodb:Scan", "dynamodb:GetItem", "dynamodb:UpdateItem"],
    resources: [digitalHomeTable.tableArn],
  })
);
backend.edgeHomes.addEnvironment("DIGITALHOME_TABLE_NAME", digitalHomeTable.tableName);

// ─── The marketplace (market for the Portal, edgeMarket for edges) ─────────
// One row per seller in MarketSeller (its catalogue's version and S3 key);
// the Turtle under market/graphs/ (Lambdas only), staging under
// market/staging/, images and datasheets under public/market/ (world-readable,
// written only through hash-bound presigned PUTs). The table lives in the
// DATA stack beside the market Lambda; edgeMarket (edge stack) reads it, which
// is the edge → data direction that is allowed (see edgeTablesParam below).
const marketFn = backend.market.resources.lambda;
const marketSellerTable = new Table(Stack.of(marketFn), "MarketSeller", {
  partitionKey: { name: "id", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecovery: true,
  encryption: TableEncryption.AWS_MANAGED,
});
for (const [fn, fnRes, write] of [
  [marketFn, backend.market, ["dynamodb:PutItem"]],
  [edgeMarketFn, backend.edgeMarket, []],
] as const) {
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:Scan", "dynamodb:UpdateItem", ...write],
    resources: [marketSellerTable.tableArn],
  }));
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
    resources: [`${bucket.bucketArn}/market/*`],
  }));
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["s3:GetObject", "s3:PutObject"],
    resources: [`${bucket.bucketArn}/public/market/*`],
  }));
  // HeadObject answers 404 (not 403) for a missing file only with ListBucket.
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["s3:ListBucket"],
    resources: [bucket.bucketArn],
    conditions: { StringLike: { "s3:prefix": ["public/market/*"] } },
  }));
  fnRes.addEnvironment("MARKET_SELLER_TABLE_NAME", marketSellerTable.tableName);
  fnRes.addEnvironment("STORAGE_BUCKET_NAME", bucket.bucketName);
  fnRes.addEnvironment("USER_POOL_ID", backend.auth.resources.userPool.userPoolId);
}
// edgeMarket: verify the token; ask Cognito about the linker on writes.
edgeMarketFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem"],
  resources: [edgeRegistryTable.tableArn],
}));
edgeMarketFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["cognito-idp:ListUsers", "cognito-idp:AdminListGroupsForUser", "cognito-idp:AdminGetUser"],
  resources: [userPoolWildcardArn],
}));
// market: dhc-admins create sellers (a Cognito group each) and their editors.
marketFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: [
    "cognito-idp:CreateGroup", "cognito-idp:AdminAddUserToGroup", "cognito-idp:AdminRemoveUserFromGroup",
    "cognito-idp:ListUsers", "cognito-idp:ListUsersInGroup",
  ],
  resources: [userPoolWildcardArn],
}));

// ─── Board templates (templates for the Portal, edgeTemplates for edges) ───
// One row per norm edition in NormTemplates (its graph's version and S3 key),
// the Turtle under templates/graphs/ (Lambdas only), staging under
// templates/staging/ (ADR-0017). As MarketSeller: the table lives in the DATA
// stack beside the templates Lambda; edgeTemplates (edge stack) only reads it.
const templatesFn = backend.templates.resources.lambda;
const normTemplatesTable = new Table(Stack.of(templatesFn), "NormTemplates", {
  partitionKey: { name: "id", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecovery: true,
  encryption: TableEncryption.AWS_MANAGED,
});
templatesFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem", "dynamodb:Scan", "dynamodb:UpdateItem", "dynamodb:PutItem"],
  resources: [normTemplatesTable.tableArn],
}));
templatesFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
  resources: [`${bucket.bucketArn}/templates/*`],
}));
// checkedBy: the verifier's e-mail when the token carries none (access tokens)
templatesFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["cognito-idp:AdminGetUser"],
  resources: [userPoolWildcardArn],
}));
backend.templates.addEnvironment("NORM_TEMPLATES_TABLE_NAME", normTemplatesTable.tableName);
backend.templates.addEnvironment("STORAGE_BUCKET_NAME", bucket.bucketName);
backend.templates.addEnvironment("USER_POOL_ID", backend.auth.resources.userPool.userPoolId);
// ─── Proposals of new T-Box terms (ADR 0026) ───────────────────────────────
// ontology/proposals/<id>.ttl + .json, written once (If-None-Match), listed.
const termsFn = backend.terms.resources.lambda;
termsFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["s3:GetObject", "s3:PutObject"],
  resources: [`${bucket.bucketArn}/ontology/proposals/*`],
}));
termsFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["s3:ListBucket"],
  resources: [bucket.bucketArn],
  conditions: { StringLike: { "s3:prefix": ["ontology/proposals/*"] } },
}));
backend.terms.addEnvironment("STORAGE_BUCKET_NAME", bucket.bucketName);
// edgeTemplates: verify the token, read the rows, sign GETs of the graphs.
edgeTemplatesFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem"],
  resources: [edgeRegistryTable.tableArn],
}));
edgeTemplatesFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem", "dynamodb:Scan"],
  resources: [normTemplatesTable.tableArn],
}));
edgeTemplatesFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["s3:GetObject"],
  resources: [`${bucket.bucketArn}/templates/graphs/*`],
}));
backend.edgeTemplates.addEnvironment("NORM_TEMPLATES_TABLE_NAME", normTemplatesTable.tableName);
backend.edgeTemplates.addEnvironment("STORAGE_BUCKET_NAME", bucket.bucketName);

// ─── A home's configurations (configurations for the Portal, edgeConfigurations for edges) ───
// darkfactory ADR 0018. HomeConfigVersions: one row per version (homeId,
// version) and a HEAD row naming the live one; the live configuration moves
// only by a transaction over it (and the option it closes). HomeConfigOptions:
// the planning options, graph-store rows. Turtle under configurations/
// (versions/ written once, graphs/ and staging/ for the options). Both tables
// live in the DATA stack beside the configurations Lambda; the edge Lambda
// gets the same rights on them.
const configurationsFn = backend.configurations.resources.lambda;
const edgeConfigurationsFn = backend.edgeConfigurations.resources.lambda;
const homeConfigVersionsTable = new Table(Stack.of(configurationsFn), "HomeConfigVersions", {
  partitionKey: { name: "homeId", type: AttributeType.STRING },
  sortKey: { name: "version", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecovery: true,
  encryption: TableEncryption.AWS_MANAGED,
});
const homeConfigOptionsTable = new Table(Stack.of(configurationsFn), "HomeConfigOptions", {
  partitionKey: { name: "id", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecovery: true,
  encryption: TableEncryption.AWS_MANAGED,
});
// HomeTags (ADR 0018 point 10): one row per blank QR tag, minted for a home
// and bound to one of its items on site. Same stack and rights as above.
const homeTagsTable = new Table(Stack.of(configurationsFn), "HomeTags", {
  partitionKey: { name: "tagId", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecovery: true,
  encryption: TableEncryption.AWS_MANAGED,
});
for (const [fn, def] of [[configurationsFn, backend.configurations], [edgeConfigurationsFn, backend.edgeConfigurations]] as const) {
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"],
    resources: [homeTagsTable.tableArn],
  }));
  def.addEnvironment("HOME_TAGS_TABLE_NAME", homeTagsTable.tableName);
}
// The boards (ADR 0027) read, never write: the sellers' catalogues for the
// search, the BOM and assigning an article, and the board templates.
configurationsFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem", "dynamodb:Scan"],
  resources: [marketSellerTable.tableArn, normTemplatesTable.tableArn],
}));
configurationsFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["s3:GetObject"],
  resources: [`${bucket.bucketArn}/market/graphs/*`, `${bucket.bucketArn}/templates/graphs/*`],
}));
backend.configurations.addEnvironment("MARKET_SELLER_TABLE_NAME", marketSellerTable.tableName);
backend.configurations.addEnvironment("NORM_TEMPLATES_TABLE_NAME", normTemplatesTable.tableName);
for (const [fn, def] of [[configurationsFn, backend.configurations], [edgeConfigurationsFn, backend.edgeConfigurations]] as const) {
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    // DeleteItem: only a withdrawn version that changed nothing (store.withdraw)
    actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:ConditionCheckItem"],
    resources: [homeConfigVersionsTable.tableArn],
  }));
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:Scan", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:ConditionCheckItem"],
    resources: [homeConfigOptionsTable.tableArn],
  }));
  // find the home by its homeId (Scan), mint a missing one (UpdateItem, once)
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:Scan", "dynamodb:UpdateItem"],
    resources: [digitalHomeTable.tableArn],
  }));
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
    resources: [`${bucket.bucketArn}/configurations/*`],
  }));
  def.addEnvironment("HOME_CONFIG_VERSIONS_TABLE_NAME", homeConfigVersionsTable.tableName);
  def.addEnvironment("HOME_CONFIG_OPTIONS_TABLE_NAME", homeConfigOptionsTable.tableName);
  def.addEnvironment("DIGITALHOME_TABLE_NAME", digitalHomeTable.tableName);
  def.addEnvironment("STORAGE_BUCKET_NAME", bucket.bucketName);
}
edgeConfigurationsFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem"],
  resources: [edgeRegistryTable.tableArn],
}));

// ─── A home's vault (homeVault for the Portal, edgeVault for edges) ─────────
// darkfactory ADR 0019. HomeVaultItems: one row per (homeId, sha256). The
// files under tenant/{homeId}/vault/ (tenant/ is granted to no Cognito role):
// originals written once through presigned PUTs with If-None-Match, a photo's
// thumbnail under derived/. No delete in v1. The configuration Lambdas
// re-group items when an option is promoted.
const homeVaultFn = backend.homeVault.resources.lambda;
const edgeVaultFn = backend.edgeVault.resources.lambda;
const homeVaultTable = new Table(Stack.of(homeVaultFn), "HomeVaultItems", {
  partitionKey: { name: "homeId", type: AttributeType.STRING },
  sortKey: { name: "sha256", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecovery: true,
  encryption: TableEncryption.AWS_MANAGED,
});
for (const [fn, def] of [[homeVaultFn, backend.homeVault], [edgeVaultFn, backend.edgeVault]] as const) {
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem"],
    resources: [homeVaultTable.tableArn],
  }));
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:Scan", "dynamodb:UpdateItem"],
    resources: [digitalHomeTable.tableArn],
  }));
  // signs GETs and PUTs (no delete); HeadObject is s3:GetObject
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["s3:GetObject", "s3:PutObject"],
    resources: [`${bucket.bucketArn}/tenant/*/vault/*`],
  }));
  def.addEnvironment("HOME_VAULT_TABLE_NAME", homeVaultTable.tableName);
  def.addEnvironment("DIGITALHOME_TABLE_NAME", digitalHomeTable.tableName);
  def.addEnvironment("STORAGE_BUCKET_NAME", bucket.bucketName);
}
edgeVaultFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem"],
  resources: [edgeRegistryTable.tableArn],
}));
for (const [fn, def] of [[configurationsFn, backend.configurations], [edgeConfigurationsFn, backend.edgeConfigurations]] as const) {
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem"],
    resources: [homeVaultTable.tableArn],
  }));
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["s3:GetObject"],
    resources: [`${bucket.bucketArn}/tenant/*/vault/derived/*`],
  }));
  def.addEnvironment("HOME_VAULT_TABLE_NAME", homeVaultTable.tableName);
}

// ─── A home's network for its devops edge (darkfactory ADR 0032) ────────────
// edgeNetwork reads the configurations (never writes them) and keeps the
// edge's latest LAN scan under configurations/scans/<homeId>/.
const edgeNetworkFn = backend.edgeNetwork.resources.lambda;
edgeNetworkFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem", "dynamodb:Query"],
  resources: [homeConfigVersionsTable.tableArn, homeConfigOptionsTable.tableArn],
}));
edgeNetworkFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem", "dynamodb:Scan", "dynamodb:UpdateItem"],
  resources: [digitalHomeTable.tableArn],
}));
edgeNetworkFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem"],
  resources: [edgeRegistryTable.tableArn],
}));
edgeNetworkFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["s3:GetObject"],
  resources: [`${bucket.bucketArn}/configurations/*`],
}));
edgeNetworkFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["s3:PutObject"],
  resources: [`${bucket.bucketArn}/configurations/scans/*`],
}));
// The Portal's /network and claude.ai's network tool read the latest scan
// (configurations function): with no scan yet, GetObject answers 404 (not
// 403) only with ListBucket on that prefix.
configurationsFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["s3:ListBucket"],
  resources: [bucket.bucketArn],
  conditions: { StringLike: { "s3:prefix": ["configurations/scans/*"] } },
}));
backend.edgeNetwork.addEnvironment("HOME_CONFIG_VERSIONS_TABLE_NAME", homeConfigVersionsTable.tableName);
backend.edgeNetwork.addEnvironment("HOME_CONFIG_OPTIONS_TABLE_NAME", homeConfigOptionsTable.tableName);
backend.edgeNetwork.addEnvironment("DIGITALHOME_TABLE_NAME", digitalHomeTable.tableName);
backend.edgeNetwork.addEnvironment("STORAGE_BUCKET_NAME", bucket.bucketName);

// ─── Recording a home's as-is on a phone (darkfactory ADR 0029) ──────────────
// CaptureLinks: one row per walk — its link (the token's hash, found by the
// byKey index), its home (byHome: the inbox), expiry, status and counts. The
// draft is JSON under configurations/<homeId>/capture/. The capture function
// sits behind a Function URL the phone calls with the token: it reads the
// live configuration, fills its draft and puts photos in the home's vault;
// it can write no version and no option. The configurations function (the
// desktop and claude.ai) makes and withdraws links, reads the drafts and
// their photos, comments and sets their status.
const captureFn = backend.capture.resources.lambda;
const captureLinksTable = new Table(Stack.of(configurationsFn), "CaptureLinks", {
  partitionKey: { name: "id", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecovery: true,
  encryption: TableEncryption.AWS_MANAGED,
});
captureLinksTable.addGlobalSecondaryIndex({ indexName: "byKey", partitionKey: { name: "keyHash", type: AttributeType.STRING }, projectionType: ProjectionType.KEYS_ONLY });
captureLinksTable.addGlobalSecondaryIndex({ indexName: "byHome", partitionKey: { name: "homeId", type: AttributeType.STRING }, sortKey: { name: "createdAt", type: AttributeType.STRING } });
for (const [fn, def, write] of [[captureFn, backend.capture, false], [configurationsFn, backend.configurations, true]] as const) {
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem", ...(write ? ["dynamodb:PutItem"] : [])],
    resources: [captureLinksTable.tableArn, `${captureLinksTable.tableArn}/index/*`],
  }));
  def.addEnvironment("CAPTURE_LINKS_TABLE_NAME", captureLinksTable.tableName);
}
// the phone's function: the live configuration (read), its drafts, the vault's photos
captureFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem", "dynamodb:Query"],
  resources: [homeConfigVersionsTable.tableArn, homeConfigOptionsTable.tableArn],
}));
captureFn.addToRolePolicy(new PolicyStatement({ effect: Effect.ALLOW, actions: ["s3:GetObject"], resources: [`${bucket.bucketArn}/configurations/*`] }));
captureFn.addToRolePolicy(new PolicyStatement({ effect: Effect.ALLOW, actions: ["s3:PutObject"], resources: [`${bucket.bucketArn}/configurations/*/capture/*`] }));
captureFn.addToRolePolicy(new PolicyStatement({ effect: Effect.ALLOW, actions: ["dynamodb:GetItem", "dynamodb:PutItem"], resources: [homeVaultTable.tableArn] }));
captureFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  // PutObject to sign the phone's upload; GetObject for the HEAD that checks it arrived
  actions: ["s3:PutObject", "s3:GetObject"],
  resources: [`${bucket.bucketArn}/tenant/*/vault/originals/*`, `${bucket.bucketArn}/tenant/*/vault/derived/*`],
}));
backend.capture.addEnvironment("HOME_CONFIG_VERSIONS_TABLE_NAME", homeConfigVersionsTable.tableName);
backend.capture.addEnvironment("HOME_CONFIG_OPTIONS_TABLE_NAME", homeConfigOptionsTable.tableName);
backend.capture.addEnvironment("HOME_VAULT_TABLE_NAME", homeVaultTable.tableName);
backend.capture.addEnvironment("STORAGE_BUCKET_NAME", bucket.bucketName);
// the desktop and claude.ai: a photo's 5-minute link (vault_image), the Portal's address for the QR code
configurationsFn.addToRolePolicy(new PolicyStatement({ effect: Effect.ALLOW, actions: ["s3:GetObject"], resources: [`${bucket.bucketArn}/tenant/*/vault/originals/*`] }));
backend.configurations.addEnvironment("SITE_URL", MCP_SITE_URL[process.env.AWS_BRANCH ?? ""] ?? "http://localhost:8000/");
const captureUrl = new FunctionUrl(Stack.of(captureFn), "CaptureUrl", {
  function: captureFn,
  authType: FunctionUrlAuthType.NONE,
  cors: {
    allowedOrigins: ["https://portal.digitalhome.cloud", "https://stage-portal.digitalhome.cloud", "http://localhost:8000"],
    allowedMethods: [UrlMethod.POST],
    allowedHeaders: ["content-type", "x-capture-key"],
    maxAge: Duration.hours(1),
  },
});

// ─── A home's inventory (darkfactory ADR 0021) ────────────────────────────────
// The tables of @dlab5/inventory (shared with Maker-5, whose store keys and
// indexes they follow), keyed by the homeId as its tenant. The function's
// files go under boxes/, intake/, docs/ and pictures/ of the bucket, which no
// Cognito role is granted: everything is reached through signed links.
const inventoryFn = backend.inventory.resources.lambda;
const invStack = Stack.of(inventoryFn);
const invTable = (id: string, pk: string, sortKey?: string) => new Table(invStack, id, {
  partitionKey: { name: pk, type: AttributeType.STRING },
  ...(sortKey ? { sortKey: { name: sortKey, type: AttributeType.STRING } } : {}),
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecovery: true,
  encryption: TableEncryption.AWS_MANAGED,
});
const invIndex = (t: Table, indexName: string, pk: string, sortKey: string) => t.addGlobalSecondaryIndex({
  indexName, partitionKey: { name: pk, type: AttributeType.STRING },
  sortKey: { name: sortKey, type: AttributeType.STRING }, projectionType: ProjectionType.ALL,
});
const invArticles = invTable("InvArticles", "tenantId", "id");
const invUnits = invTable("InvUnits", "tenantId", "id");
invIndex(invUnits, "byArticle", "articleId", "id");
invIndex(invUnits, "bySpace", "spaceId", "id");
invIndex(invUnits, "byParent", "parentId", "id");
invIndex(invUnits, "byBox", "boxId", "id");
const invAllocations = invTable("InvAllocations", "spaceId", "articleId");
invIndex(invAllocations, "byArticle", "articleId", "spaceId");
const invMovements = invTable("InvMovements", "tenantId", "sk");
invIndex(invMovements, "byArticle", "articleId", "sk");
invIndex(invMovements, "byUnit", "unitId", "sk");
invIndex(invMovements, "bySpace", "spaceId", "sk");
invIndex(invMovements, "byBox", "boxId", "sk");
const invCodes = invTable("InvCodes", "pk");
invIndex(invCodes, "byTarget", "target", "pk");
const invBoxes = invTable("InvBoxes", "tenantId", "id");
invIndex(invBoxes, "byParent", "parentId", "id");
invIndex(invBoxes, "bySpace", "spaceId", "id");
const invBoxStock = invTable("InvBoxStock", "boxId", "articleId");
invIndex(invBoxStock, "byArticle", "articleId", "boxId");
const invIntake = invTable("InvIntake", "tenantId", "id");
const invOrders = invTable("InvOrderLines", "tenantId", "id");
const invTables = {
  ARTICLES: invArticles, UNITS: invUnits, ALLOCATIONS: invAllocations, MOVEMENTS: invMovements, CODES: invCodes,
  BOXES: invBoxes, BOXSTOCK: invBoxStock, INTAKE: invIntake, ORDERS: invOrders,
};
for (const [k, t] of Object.entries(invTables)) backend.inventory.addEnvironment(`${k}_TABLE_NAME`, t.tableName);
inventoryFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem",
    "dynamodb:ConditionCheckItem", "dynamodb:DeleteItem"],
  resources: Object.values(invTables).flatMap((t) => [t.tableArn, `${t.tableArn}/index/*`]),
}));
inventoryFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem", "dynamodb:Scan"],
  resources: [digitalHomeTable.tableArn],
}));
inventoryFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
  resources: ["boxes", "intake", "docs", "pictures"].map((p) => `${bucket.bucketArn}/${p}/*`),
}));
backend.inventory.addEnvironment("DIGITALHOME_TABLE_NAME", digitalHomeTable.tableName);
backend.inventory.addEnvironment("OBJECT_BUCKET_NAME", bucket.bucketName);

// ─── Organisations (ADR 0021, amended 2026-12-08) ─────────────────────────────
// The rec:Organization that owns homes is the inventory's tenant. Organizations
// holds them; OrgMembers who is in one (sub, orgId → role), byOrg lists an
// organisation's members, and (sub, "personal") points at a person's own.
// DigitalHome.organizationId says which one owns a home: set lazily, once, by
// either function (orgOfHome), so both update DigitalHome.
const organisationsFn = backend.organisations.resources.lambda;
const orgsTable = invTable("Organizations", "orgId");
const orgMembersTable = invTable("OrgMembers", "sub", "orgId");
invIndex(orgMembersTable, "byOrg", "orgId", "sub");
for (const [fn, def] of [[inventoryFn, backend.inventory], [organisationsFn, backend.organisations], [backend.labels.resources.lambda, backend.labels]] as const) {
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:UpdateItem"],
    resources: [orgsTable.tableArn, orgMembersTable.tableArn, `${orgMembersTable.tableArn}/index/*`],
  }));
  fn.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:Scan", "dynamodb:UpdateItem"],
    resources: [digitalHomeTable.tableArn],
  }));
  def.addEnvironment("ORGANIZATIONS_TABLE_NAME", orgsTable.tableName);
  def.addEnvironment("ORG_MEMBERS_TABLE_NAME", orgMembersTable.tableName);
  def.addEnvironment("DIGITALHOME_TABLE_NAME", digitalHomeTable.tableName);
}
// organisations: is anything of a home in the inventory (before it moves), and
// who has signed up with an e-mail (adding a member).
organisationsFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:Query"],
  resources: [`${invUnits.tableArn}/index/bySpace`, `${invBoxes.tableArn}/index/bySpace`],
}));
organisationsFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["cognito-idp:ListUsers"],
  resources: [userPoolWildcardArn],
}));
// inventory: a home's old device list (DeviceInstance), brought over once (importDevices).
const deviceInstanceTable = backend.data.resources.tables.DeviceInstance;
inventoryFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:Query"],
  resources: [`${deviceInstanceTable.tableArn}/index/deviceInstancesBySmartHomeId`],
}));
backend.inventory.addEnvironment("DEVICEINSTANCE_TABLE_NAME", deviceInstanceTable.tableName);

// ─── A person's labels (darkfactory ADR 0024) ────────────────────────────────
// The print queue, folders and designed labels, keyed by the caller's sub; the
// labels function is the only reader and writer. It reads organisations and
// homes (organisations-shared) to check a code label's organisation and a
// folder's home.
const labelsFn = backend.labels.resources.lambda;
const labelsTable = invTable("Labels", "owner", "id");
backend.labels.addEnvironment("LABELS_TABLE_NAME", labelsTable.tableName);
labelsFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:DeleteItem"],
  resources: [labelsTable.tableArn],
}));

// ─── An organisation's catalogue kept in step with Maker-5 (darkfactory ADR 0023) ──
// The link's state in OrgLinks; Maker-5's device token in Secrets Manager under
// dhc/<branch>/orglink/<orgId>/maker5, never in DynamoDB. The inventory function
// runs the sync on "Sync now" and every 15 minutes (EventBridge).
const orgLinks = invTable("OrgLinks", "orgId", "system");
const MAKER5_EDGE: Record<string, string> = {
  main: "https://pgs1hz0z73.execute-api.eu-central-1.amazonaws.com",
  stage: "https://ny2bktequ7.execute-api.eu-central-1.amazonaws.com",
};
const linkBranch = process.env.AWS_BRANCH ?? "sandbox";
backend.inventory.addEnvironment("ORGLINKS_TABLE_NAME", orgLinks.tableName);
backend.inventory.addEnvironment("MAKER5_EDGE_URL", MAKER5_EDGE[linkBranch] ?? MAKER5_EDGE.stage);
backend.inventory.addEnvironment("SECRET_PREFIX", `dhc/${linkBranch}/orglink`);
backend.inventory.addEnvironment("SITE_URL", MCP_SITE_URL[linkBranch] ?? "http://localhost:8000/");
orgLinks.grantReadWriteData(inventoryFn);
inventoryFn.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["secretsmanager:CreateSecret", "secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue", "secretsmanager:DeleteSecret"],
  resources: [`arn:aws:secretsmanager:${invStack.region}:${invStack.account}:secret:dhc/${linkBranch}/orglink/*`],
}));
new Rule(invStack, "OrgLinkSync", {
  schedule: Schedule.rate(Duration.minutes(15)),
  targets: [new LambdaFunction(inventoryFn, { retryAttempts: 0 })],
});
backend.organisations.addEnvironment("UNITS_TABLE_NAME", invUnits.tableName);
backend.organisations.addEnvironment("BOXES_TABLE_NAME", invBoxes.tableName);
backend.organisations.addEnvironment("USER_POOL_ID", backend.auth.resources.userPool.userPoolId);

// edgeDeviceApproval (AppSync): queries the KEYS_ONLY user_code GSI, re-reads
// the base row (GetItem) for device_info, updates DeviceCodes, reads DigitalHome
// to verify home ownership, and (two-step) reads/updates EdgeRegistry to list
// and (re)assign the caller's edges.
//
// It lives in the "data" stack and the edge tables in the "edge" stack, while
// edge Lambdas (edgeHomes, edgeMarket) read data tables. Naming the edge
// tables here would make data → edge as well as edge → data: a CloudFormation
// cycle (stage job 17). So the edge stack publishes the two table names as
// SSM parameters, this Lambda reads them at run time, and its IAM names the
// tables by pattern: this app, this branch, the edge stack's tables.
const edgeTablesParam = `/dhc/${process.env.AWS_APP_ID || "sandbox"}/${deployBranch || `sandbox-${process.env.USER || "dev"}`}/edge-tables`;
new StringParameter(edgeStack, "DeviceCodesTableName", {
  parameterName: `${edgeTablesParam}/DeviceCodes`,
  stringValue: deviceCodesTable.tableName,
});
new StringParameter(edgeStack, "EdgeRegistryTableName", {
  parameterName: `${edgeTablesParam}/EdgeRegistry`,
  stringValue: edgeRegistryTable.tableName,
});
const approvalStack = Stack.of(edgeApprovalFn);
const edgeTableArn = (logical: string) =>
  `arn:${Aws.PARTITION}:dynamodb:${approvalStack.region}:${approvalStack.account}:table/amplify-` +
  (process.env.AWS_APP_ID && deployBranch ? `${process.env.AWS_APP_ID}-${deployBranch}-branch-` : "") +
  `*-edge*-${logical}*`;
edgeApprovalFn.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["ssm:GetParameters"],
    resources: [
      `arn:${Aws.PARTITION}:ssm:${approvalStack.region}:${approvalStack.account}:parameter${edgeTablesParam}/*`,
    ],
  })
);
edgeApprovalFn.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:Query", "dynamodb:GetItem", "dynamodb:UpdateItem"],
    resources: [edgeTableArn("DeviceCodes"), `${edgeTableArn("DeviceCodes")}/index/*`],
  })
);
edgeApprovalFn.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:Scan"],   // Scan: listMyEdges names a pro edge's homes (ADR 0020)
    resources: [digitalHomeTable.tableArn],
  })
);
edgeApprovalFn.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:Query"],
    resources: [edgeTableArn("EdgeRegistry"), `${edgeTableArn("EdgeRegistry")}/index/*`],
  })
);
backend.edgeDeviceApproval.addEnvironment("EDGE_TABLES_PARAM", edgeTablesParam);
backend.edgeDeviceApproval.addEnvironment(
  "DIGITALHOME_TABLE_NAME",
  digitalHomeTable.tableName
);

// HTTP API — POST routes under /edge/v1/*. The edge appends fixed paths to its
// configured base URL and ignores any cloud_endpoints we return, so these
// paths are load-bearing and must not move.
const edgeApi = new HttpApi(edgeStack, "EdgeHttpApi", {
  apiName: "dhc-edge-api",
  // CORS is irrelevant to the edge (server-to-server) but harmless; keep it
  // tight to the JSON POST surface.
  corsPreflight: {
    allowOrigins: ["*"],
    allowMethods: [CorsHttpMethod.POST],
    allowHeaders: ["content-type", "authorization"],
  },
});

const routes: Array<[string, typeof edgeAuthzFn]> = [
  ["/edge/v1/device_authorization", edgeAuthzFn],
  ["/edge/v1/token", edgeTokenFn],
  ["/edge/v1/telemetry", edgeTelemetryFn],
  ["/edge/v1/token/rotate", edgeRotateFn],
  ["/edge/v1/homes", edgeHomesFn],
  ["/edge/v1/market/sellers", edgeMarketFn],
  ["/edge/v1/market/graphs/get", edgeMarketFn],
  ["/edge/v1/market/graphs/put", edgeMarketFn],
  ["/edge/v1/market/uploads", edgeMarketFn],
  ["/edge/v1/templates/editions", edgeTemplatesFn],
  ["/edge/v1/templates/get", edgeTemplatesFn],
  ...["versions", "get", "option", "save-option", "promote", "seed", "minor", "withdraw", "tags", "tag-bind"].map(
    (r) => [`/edge/v1/configurations/${r}`, edgeConfigurationsFn] as [string, typeof edgeAuthzFn]
  ),
  ...["items", "upload", "commit", "url", "group", "tag"].map(
    (r) => [`/edge/v1/vault/${r}`, edgeVaultFn] as [string, typeof edgeAuthzFn]
  ),
  ["/edge/v1/network/scan", edgeNetworkFn],
  ["/edge/v1/network/get", edgeNetworkFn],
];
for (const [path, fn] of routes) {
  edgeApi.addRoutes({
    path,
    methods: [HttpMethod.POST],
    integration: new HttpLambdaIntegration(
      `EdgeIntegration${path.replace(/[^a-zA-Z0-9]/g, "")}`,
      fn
    ),
  });
}

// Stage-level throttling (spec §7.2). This is a coarse account-friendly cap on
// the whole edge surface; the precise per-device_code 12/min limit on /token is
// enforced in the edgeToken handler via poll_count/last_poll_at. Tighter
// IP-based limits (WAF) are a later hardening step.
const defaultStage = edgeApi.defaultStage?.node.defaultChild as CfnStage;
if (defaultStage) {
  defaultStage.defaultRouteSettings = {
    throttlingBurstLimit: 20,
    throttlingRateLimit: 10,
  };
}

// ─── Custom domain (branch-aware) ─────────────────────────────────────────
// Map the edge HTTP API onto a stable hostname per environment:
//   stage branch → stage-api.digitalhome.cloud
//   main  branch → api.digitalhome.cloud   (the edge client's hardcoded default)
// Only on the deployed pipeline branches — personal sandboxes keep the raw
// execute-api URL (AWS_BRANCH is unset there). DNS is Route53-hosted in this
// account, so the ACM cert (DNS-validated) and the alias record are created
// automatically. NOTE: the Amplify pipeline deploy role must have ACM +
// Route53 (ListHostedZonesByName / ChangeResourceRecordSets / GetChange)
// permissions, or the deploy will fail here.
const edgeApiDomain =
  deployBranch === "main"
    ? "api.digitalhome.cloud"
    : deployBranch === "stage"
    ? "stage-api.digitalhome.cloud"
    : null;

if (edgeApiDomain && edgeApi.defaultStage) {
  // fromHostedZoneAttributes (not fromLookup) — Amplify Gen2 stacks are
  // env-agnostic, so a context lookup fails; the zone id is stable, so pin it.
  const zone = HostedZone.fromHostedZoneAttributes(edgeStack, "DhcZone", {
    hostedZoneId: "Z07301791TDZ9RI2P98OL",
    zoneName: "digitalhome.cloud",
  });
  const cert = new Certificate(edgeStack, "EdgeApiCert", {
    domainName: edgeApiDomain,
    validation: CertificateValidation.fromDns(zone),
  });
  const dn = new DomainName(edgeStack, "EdgeApiDomain", {
    domainName: edgeApiDomain,
    certificate: cert,
  });
  // Root mapping → routes stay at /edge/v1/* (no base path).
  new ApiMapping(edgeStack, "EdgeApiMapping", {
    api: edgeApi,
    domainName: dn,
    stage: edgeApi.defaultStage,
  });
  const recordName = edgeApiDomain.replace(".digitalhome.cloud", "");
  const target = RecordTarget.fromAlias(
    new ApiGatewayv2DomainProperties(dn.regionalDomainName, dn.regionalHostedZoneId)
  );
  new ARecord(edgeStack, "EdgeApiARecord", { zone, recordName, target });
  new AaaaRecord(edgeStack, "EdgeApiAaaaRecord", { zone, recordName, target });

  new CfnOutput(edgeStack, "dhcEdgeApiCustomDomain", {
    value: `https://${edgeApiDomain}/edge/v1`,
    description: "Custom-domain base URL for the edge API (cloudApiUrl).",
  });
}

// Surface the invoke URL as a stack-scoped CloudFormation Output (NOT an
// exportValue — a named Export is global per account/region and would collide
// across the sandbox and stage stacks). Set the edge box's Node-RED
// cloudApiUrl to `<this>/edge/v1`.
new CfnOutput(edgeStack, "dhcEdgeApiEndpoint", {
  value: edgeApi.apiEndpoint,
  description:
    "Base URL of the edge HTTP API. Edge cloudApiUrl = <this>/edge/v1.",
});

// ─── adminDebug IAM + env (read-only AWS inspection for the /debug page) ────
// List/describe only — no GetObject, no writes. dhc-admins is enforced at the
// AppSync layer (allow.group) and re-checked in the handler. The userpool-wildcard
// ARN mirrors postConfirmation/createDigitalHome to avoid an auth→data CFN cycle.
const dbgLambda = backend.adminDebug.resources.lambda;
dbgLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["s3:ListBucket"],
    resources: [bucket.bucketArn],
  })
);
dbgLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:ListTables"],
    resources: ["*"],
  })
);
dbgLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:DescribeTable"],
    resources: [
      `arn:aws:dynamodb:${Stack.of(dbgLambda).region}:${Stack.of(dbgLambda).account}:table/*`,
    ],
  })
);
dbgLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: [
      "cognito-idp:ListGroups",
      "cognito-idp:ListUsersInGroup",
      "cognito-idp:ListUsers",
    ],
    resources: [userPoolWildcardArn],
  })
);
backend.adminDebug.addEnvironment("BUCKET_NAME", bucket.bucketName);
backend.adminDebug.addEnvironment(
  "USER_POOL_ID",
  backend.auth.resources.userPool.userPoolId
);

// ─── The MCP server for claude.ai (darkfactory ADR 0022) ─────────────────────
// Built as Maker-5's and OntoVibeShift's are. Everything here is in the
// function's own stack ("mcp") and points one way, at the auth and data
// stacks: the Function URL, the resource server named after it (`<url>mcp`,
// what a person enters in claude.ai and what claude.ai sends as the OAuth
// resource), and claude.ai's public app client, `dhc-claude`.
//
// The sign-in is the pool's own domain (ADR 0015: auth.digitalhome.cloud, and
// stage-auth.… on stage), attached in the console, so no domain is made here:
// a pool has one. The server checks a Cognito access token issued to
// `dhc-claude` with the resource's scope and calls AppSync with it, as the
// person; it holds no rights of its own.
const mcpLambda = backend.mcp.resources.lambda;
const mcpStack = Stack.of(mcpLambda);
const cfnPool = backend.auth.resources.cfnResources.cfnUserPool;
const mcpUrl = new FunctionUrl(mcpStack, "McpUrl", { function: mcpLambda, authType: FunctionUrlAuthType.NONE });

// A stable address on the deployed branches: mcp.digitalhome.cloud (main),
// stage-mcp.digitalhome.cloud (stage). The connector's URL is also its OAuth
// identity (the resource server and the scope are named after it), so it must
// not change when the function does. A Function URL takes no custom domain:
// an HTTP API carries every path to the same function (the event is the same
// payload 2.0, and the function names itself after the host it was called
// on). Certificate and records as for the edge API: Route 53 in this account.
// Sandboxes keep the Function URL.
const mcpDomain = deployBranch === "main" ? "mcp.digitalhome.cloud" : deployBranch === "stage" ? "stage-mcp.digitalhome.cloud" : null;
let mcpResource: string = Fn.join("", [mcpUrl.url, "mcp"]);
if (mcpDomain) {
  const mcpApi = new HttpApi(mcpStack, "McpHttpApi", {
    apiName: "dhc-mcp",
    defaultIntegration: new HttpLambdaIntegration("McpIntegration", mcpLambda),
  });
  const stage = mcpApi.defaultStage?.node.defaultChild as CfnStage | undefined;
  if (stage) stage.defaultRouteSettings = { throttlingBurstLimit: 20, throttlingRateLimit: 10 };
  const zone = HostedZone.fromHostedZoneAttributes(mcpStack, "DhcZone", { hostedZoneId: "Z07301791TDZ9RI2P98OL", zoneName: "digitalhome.cloud" });
  const cert = new Certificate(mcpStack, "McpCert", { domainName: mcpDomain, validation: CertificateValidation.fromDns(zone) });
  const dn = new DomainName(mcpStack, "McpDomain", { domainName: mcpDomain, certificate: cert });
  new ApiMapping(mcpStack, "McpApiMapping", { api: mcpApi, domainName: dn, stage: mcpApi.defaultStage! });
  const recordName = mcpDomain.replace(".digitalhome.cloud", "");
  const target = RecordTarget.fromAlias(new ApiGatewayv2DomainProperties(dn.regionalDomainName, dn.regionalHostedZoneId));
  new ARecord(mcpStack, "McpARecord", { zone, recordName, target });
  new AaaaRecord(mcpStack, "McpAaaaRecord", { zone, recordName, target });
  mcpResource = `https://${mcpDomain}/mcp`;
}

const mcpResourceServer = new CfnUserPoolResourceServer(mcpStack, "McpResourceServer", {
  userPoolId: cfnPool.ref,
  identifier: mcpResource,
  name: "digitalhome.cloud MCP",
  scopes: [{ scopeName: "use", scopeDescription: "Use your digital homes from claude.ai, as yourself" }],
});
const claudeClient = new CfnUserPoolClient(mcpStack, "ClaudeAppClient", {
  userPoolId: cfnPool.ref,
  clientName: "dhc-claude",
  // Public: PKCE (S256) instead of a secret, claude.ai's callbacks its only
  // ones. The function finds its id by this name at run time: naming it in
  // an environment variable would close a loop CloudFormation refuses.
  generateSecret: false,
  allowedOAuthFlowsUserPoolClient: true,
  allowedOAuthFlows: ["code"],
  allowedOAuthScopes: ["openid", "email", Fn.join("", [mcpResource, "/use"])],
  callbackUrLs: [...CLAUDE_CALLBACKS],
  supportedIdentityProviders: ["COGNITO"],
  explicitAuthFlows: ["ALLOW_REFRESH_TOKEN_AUTH"],
  // an hour's access, a month's refresh; a disabled person loses it at once
  accessTokenValidity: 60,
  idTokenValidity: 60,
  refreshTokenValidity: 30,
  tokenValidityUnits: { accessToken: "minutes", idToken: "minutes", refreshToken: "days" },
  enableTokenRevocation: true,
  preventUserExistenceErrors: "ENABLED",
});
claudeClient.addDependency(mcpResourceServer);
// Managed Login (ADR 0015) shows a client's sign-in page only with a style:
// Cognito's own look for this one.
new CfnManagedLoginBranding(mcpStack, "ClaudeLoginBranding", {
  userPoolId: cfnPool.ref,
  clientId: claudeClient.ref,
  useCognitoProvidedValues: true,
});

const MCP_AUTH: Record<string, string> = { main: "https://auth.digitalhome.cloud", stage: "https://stage-auth.digitalhome.cloud" };
backend.mcp.addEnvironment("USER_POOL_ID", cfnPool.ref);
backend.mcp.addEnvironment("AUTH_DOMAIN", MCP_AUTH[process.env.AWS_BRANCH ?? ""] ?? MCP_AUTH.stage);
backend.mcp.addEnvironment("APPSYNC_URL", backend.data.graphqlUrl);
backend.mcp.addEnvironment("SITE_URL", MCP_SITE_URL[process.env.AWS_BRANCH ?? ""] ?? "http://localhost:8000/");
mcpLambda.addToRolePolicy(new PolicyStatement({
  effect: Effect.ALLOW,
  actions: ["cognito-idp:DescribeUserPoolClient", "cognito-idp:ListUserPoolClients", "cognito-idp:AdminGetUser"],
  resources: [cfnPool.attrArn],
}));
// at most 10 at once: a flood on the public URL is cheap to refuse
backend.mcp.resources.cfnResources.cfnFunction.reservedConcurrentExecutions = 10;

// The second line (mcp-shared/clientName.ts): configurations, inventory and
// organisations allow a chat only what the tools do; the resolvers no tool
// uses refuse claude.ai's token outright. Each looks the token's client up.
for (const fn of [
  backend.configurations, backend.inventory, backend.organisations, backend.market, backend.templates, backend.terms,
  backend.homeVault, backend.createDigitalHome, backend.edgeDeviceApproval, backend.adminDebug, backend.dhcDesignStorageProxy,
  backend.labels,
]) {
  fn.resources.lambda.addToRolePolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["cognito-idp:DescribeUserPoolClient"],
    resources: [userPoolWildcardArn],
  }));
}

backend.addOutput({
  custom: {
    // the URL a person enters in claude.ai, and the client should claude.ai stop registering itself
    mcp_url: mcpResource,
    mcp_client_id: claudeClient.ref,
    // the phone's endpoint for recording a home's as-is (ADR 0029); a capture link's token is its credential
    capture_url: captureUrl.url,
  },
});

export default backend;
