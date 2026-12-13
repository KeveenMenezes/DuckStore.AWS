#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CatalogStack } from '../stacks/catalog-stack';
import { BasketStack } from '../stacks/basket-stack';
import { OrderingStack } from '../stacks/ordering-stack';
import { PaymentStack } from '../stacks/payment-stack';
import { PricingStack } from '../stacks/pricing-stack';
import { ReviewStack } from '../stacks/review-stack';
import { CatalogViewStack } from '../stacks/catalogview-stack';
import { UserStack } from '../stacks/user-stack';
import { ChallengesStack } from '../stacks/challenges-stack';
import { InventoryStack } from '../stacks/inventory-stack';
import { AppSyncStack } from '../stacks/appsync-stack';
import { ManagementStack } from '../stacks/management-stack';
import { ProductImagesStack } from '../stacks/product-images-stack';
import { MonitoringStack } from '../stacks/monitoring-stack';
import { FoundationStack } from '../stacks/foundation-stack';
import { SecurityStack } from '../stacks/security-stack';

const app = new cdk.App();

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

// Used by AppSyncStack (Cognito callback/logout allowlist). The SPA itself no
// longer deploys via CDK (see sst.config.ts in Shopping.Web.SPA.React) — this
// must still compute the exact same domain that app derives, so the deployed
// SPA's redirect_uri matches a registered Cognito callback URL.
const environmentName = app.node.tryGetContext('environmentName') ?? 'dev';

/** A numeric context value: `-c key=5` arrives as the string '5'; absent stays undefined. */
function numberContext(key: string): number | undefined {
  const value = app.node.tryGetContext(key);
  return value === undefined ? undefined : Number(value);
}
// The zone itself encodes the environment: dev.keveenmenezes.com is a delegated
// subdomain zone, split off so the apex (keveenmenezes.com) can be handed to a future
// production account. That's why the record labels below no longer repeat `dev-`.
const hostedZoneDomainName =
  app.node.tryGetContext('hostedZoneDomainName') ?? 'dev.keveenmenezes.com';
const spaDomainUrl = `https://duckstore.${hostedZoneDomainName}`;
// Blazor management app (Managment.Web.Blazor) — same deterministic-domain trick, so
// the Cognito management client's callback URL is known before anything deploys.
const managementDomainName = `management-duckstore.${hostedZoneDomainName}`;
const managementDomainUrl = `https://${managementDomainName}`;

// TEMPORARY — DNS migration to the dev.keveenmenezes.com zone. The previously deployed
// SPA/admin keep serving the old apex-zone domains until their own deploys land, and their
// redirect_uri is baked in at build time (NEXT_PUBLIC_SITE_URL). Registering both the old
// and new callback URLs for one deploy makes the cutover gapless for auth regardless of
// which deploy workflow finishes first. DELETE this block and its two usages below once the
// migration is verified end-to-end.
const legacySpaDomainUrl = 'https://dev-duckstore.keveenmenezes.com';
const legacyManagementDomainUrl = 'https://dev-management-duckstore.keveenmenezes.com';

// Project-wide tags — cascade to every resource in every stack (buckets, tables,
// Lambdas, ...). This is how DuckStore resources are identified across the AWS
// account (S3 console filter, Cost Explorer cost allocation, IAM conditions),
// independent of the auto-generated physical names.
cdk.Tags.of(app).add('Project', 'DuckStore');
cdk.Tags.of(app).add('ManagedBy', 'CDK');
cdk.Tags.of(app).add('Environment', environmentName);

// Deploy first: every DLQ alarm imports the duckstore-alerts topic by name
// (see importAlertsTopic in infra/constructs/context-dlq.ts).
new MonitoringStack(app, 'DuckStoreMonitoringStack', {
  env,
  alertsEmail: app.node.tryGetContext('alertsEmail') ?? process.env.ALERTS_EMAIL,
  storefrontUrl: spaDomainUrl,
  alertsMobileDeviceArn: app.node.tryGetContext('alertsMobileDeviceArn') ?? process.env.ALERTS_MOBILE_DEVICE_ARN,
  // Cost guardrails (ADR-0055); the defaults live in infra/constructs/cost-guardrails.ts.
  monthlyCostBudgetUsd: numberContext('costBudgetUsd'),
  costAnomalyThresholdUsd: numberContext('costAnomalyThresholdUsd'),
  description:
    'DuckStore shared alerting — duckstore-alerts SNS topic targeted by every CloudWatch alarm, the duckstore-storefront Synthetics canary and CloudWatch RUM app monitor, and the Application Signals SLOs with their burn-rate alarms, and the account cost guardrails (AWS Budget + Cost Anomaly Detection)',
});

// Deploy first (alongside Monitoring): every service stack below imports the
// duckstore-event-bus by fixed name (see EVENT_BUS_NAME in ../stacks/foundation-stack.ts).
new FoundationStack(app, 'DuckStoreFoundationStack', {
  env,
  description:
    'DuckStore shared foundation — duckstore-event-bus, the single EventBridge bus every service publishes to and consumes from',
});

// Account security posture (ADR-0055): the IAM Access Analyzer external access analyzer and its
// archive rules. Independent of every other stack; no deploy workflow, deploy it by hand.
new SecurityStack(app, 'DuckStoreSecurityStack', {
  env,
  description:
    'DuckStore account security — IAM Access Analyzer external access analyzer (zone of trust: the account) and its archive rules (ADR-0055)',
});

new CatalogStack(app, 'DuckStoreCatalogStack', {
  env,
  description:
    'DuckStore Catalog service — DynamoDB tables, Lambda functions, and EventBridge wiring',
});

new BasketStack(app, 'DuckStoreBasketStack', {
  env,
  description:
    'DuckStore Basket service — DynamoDB table (shopping-carts) and Lambda functions',
});

new OrderingStack(app, 'DuckStoreOrderingStack', {
  env,
  description:
    'DuckStore Ordering service — DynamoDB tables (ordering + GSI1, ordering-processed-events) and Lambda functions',
});

new PaymentStack(app, 'DuckStorePaymentStack', {
  env,
  description:
    'DuckStore Payment/PaymentGateway services — DynamoDB tables (payments + GSI1, payment-processed-events) and Lambda functions (ADR-0025)',
});

new PricingStack(app, 'DuckStorePricingStack', {
  env,
  description:
    'DuckStore Pricing service — DynamoDB tables (prices, campaigns, product-discounts, pricing-processed-events) and Lambda functions (ADR-0026)',
});

new ReviewStack(app, 'DuckStoreReviewStack', {
  env,
  description:
    'DuckStore Review service — DynamoDB table (reviews + GSI1) and CDC Lambda (ReviewCreatedEvent → EventBridge)',
});

new CatalogViewStack(app, 'DuckStoreCatalogViewStack', {
  env,
  description:
    'DuckStore CatalogView service — DynamoDB table (catalogview-products) and CDC consumer Lambdas (ADR-0030, supersedes ADR-0027)',
});

new UserStack(app, 'DuckStoreUserStack', {
  env,
  description:
    'DuckStore User service — DynamoDB table (user-profiles) and the lazy-provisioning GetProfile Lambda',
});

new ChallengesStack(app, 'DuckStoreChallengesStack', {
  env,
  description:
    'DuckStore Challenges service — DynamoDB tables (challenges + GSI1, challenge-progress) and Lambda functions (ADR-0045)',
});

new InventoryStack(app, 'DuckStoreInventoryStack', {
  env,
  description:
    'DuckStore Inventory service — warehouses, stock balances and the movements ledger (DynamoDB) and the movement Lambdas (ADR-0052)',
});

// The processor/presign Lambdas are Docker-bundled NodejsFunctions (sharp has no esbuild-safe
// path) — that bundling executes on every `cdk synth`/`cdk deploy` regardless of which stack
// is targeted, and requires QEMU on x86 CI runners to build the arm64 bundling image. Gated
// behind a context flag, same pattern as ManagementStack, so every other stack's deploy workflow
// (which doesn't set up QEMU) doesn't eagerly trigger this Docker build and fail.
if (app.node.tryGetContext('deployProductImages') === 'true') {
  new ProductImagesStack(app, 'DuckStoreProductImagesStack', {
    env,
    // Same deterministic-domain trick as the SPA/admin: the CDN base URL is known
    // before anything deploys, so clients can carry it in checked-in config.
    imageDomainName: `img-duckstore.${hostedZoneDomainName}`,
    hostedZoneDomainName,
    // Browser presigned-POST uploads come from the Blazor management app (dev server + deployed).
    // legacyManagementDomainUrl: temporary DNS-migration bridge, see its declaration above.
    uploadOrigins: ['https://localhost:7300', managementDomainUrl, legacyManagementDomainUrl],
    // Browser GETs of product images come from the Next.js SPA (dev server + deployed).
    // legacySpaDomainUrl: temporary DNS-migration bridge, see its declaration above.
    imageViewerOrigins: ['http://localhost:3000', spaDomainUrl, legacySpaDomainUrl],
    description:
      'DuckStore product image pipeline (ADR-0034) — originals/processed buckets, SQS + sharp processor, presign Lambda, image CDN',
  });
}

new AppSyncStack(app, 'DuckStoreAppSyncStack', {
  env,
  // Allow both the local dev server and the deployed CloudFront domain so the
  // same app client works in dev (pnpm dev) and prod without a redirect_mismatch.
  // legacySpaDomainUrl: temporary DNS-migration bridge, see its declaration above.
  spaBaseUrls: ['http://localhost:3000', spaDomainUrl, legacySpaDomainUrl],
  // Blazor dev server (fixed port in launchSettings.json) + the deployed static site.
  // Cognito allows https localhost callback URLs.
  // legacyManagementDomainUrl: temporary DNS-migration bridge, see its declaration above.
  managementBaseUrls: ['https://localhost:7300', managementDomainUrl, legacyManagementDomainUrl],
  // Social federation. Client IDs are public → committed in cdk.json context.
  // Client secrets enter as NoEcho CloudFormation parameters declared in
  // AppSyncStack, passed by the deploy workflow from GitHub Environment secrets
  // (see docs/one-time-account-setup.md). Absent context id = provider's button
  // is simply not rendered.
  googleClientId: app.node.tryGetContext('googleClientId'),
  amazonClientId: app.node.tryGetContext('amazonClientId'),
  description:
    'DuckStore AppSync API — Cognito UserPool (RBAC groups), DynamoDB direct resolvers, Lambda resolvers',
});

// The management app's stack embeds the Blazor `dotnet publish` output as an S3
// asset, which must exist at synth time — so it's only instantiated behind the
// `-c deployManagement=true` flag (passed by deploy-management-cdk.yml after
// publishing). Without the flag every other stack still synths on a machine with no
// .NET build.
if (app.node.tryGetContext('deployManagement') === 'true') {
  new ManagementStack(app, 'DuckStoreManagementStack', {
    env,
    managementDomainName,
    hostedZoneDomainName,
    description:
      'DuckStore management app (Managment.Web.Blazor) — S3 static site behind CloudFront with OAC',
  });
}

// The SPA (OpenNext/Next.js on Lambda + CloudFront) deploys via SST, not CDK
// — see src/WebApps/Shopping.Web.SPA.React/sst.config.ts (`sst deploy`). It
// reads DuckStoreAppSyncStack's CloudFormation exports directly
// (`aws.cloudformation.getExportOutput`) instead of `cdk.Fn.importValue`.
