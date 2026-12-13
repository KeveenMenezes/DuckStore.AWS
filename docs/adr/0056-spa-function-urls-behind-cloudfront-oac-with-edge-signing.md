---
tags:
  - status/accepted
  - domain/spa
  - domain/cross-cutting
---

# ADR-0056: SPA Function URLs Behind CloudFront OAC, with Request Signing at the Edge

## Status
**Accepted** — December 2026. Amends [ADR-0020](./0020-migrate-spa-deploy-to-sst.md) (how the SST
`Nextjs` component exposes its functions); closes the two exposures listed in
[ADR-0054](./0054-iam-access-analyzer-external-access-account-zone-of-trust.md) §5.

---

## Context

`sst.aws.Nextjs("Spa")` (SST 4.17.2, ADR-0020) serves the storefront from two Lambdas — the Next.js server
(pages, the BFF route handlers, sessions) and the image optimizer — each behind a **Function URL**. By default
SST creates both with `AuthType NONE` and a resource policy granting `lambda:InvokeFunctionUrl` and
`lambda:InvokeFunction` to principal `*`. CloudFront reaches them as a plain custom origin.

The first scan of the external access analyzer (ADR-0054, 13 December 2026) reported those two policies as
the only unintended ACTIVE findings in the account. Anyone who learns a `*.lambda-url.us-east-1.on.aws`
hostname can call the server and the optimizer without going through CloudFront, which means:

- no response headers policy: no `Strict-Transport-Security`, no `X-Robots-Tag` on dev, and whatever else
  the edge adds later;
- no cache: every request runs the Lambda and, through the BFF, DynamoDB and AppSync — cost an outsider can
  drive directly;
- no single entry point: any edge protection added later (WAF, rate limiting, geo rules) is bypassed.

CloudFront supports **Origin Access Control for Lambda Function URLs**: the URL becomes `AuthType AWS_IAM`,
CloudFront signs every origin request with SigV4, and the function's resource policy names only
`cloudfront.amazonaws.com` for one distribution. The catch is the body: a SigV4-signed `POST`/`PUT`/`PATCH`
to a Lambda URL is rejected unless the request carries `x-amz-content-sha256` with the SHA-256 of the body,
and CloudFront does not compute it. The client has to.

Every write the SPA receives comes from a client that does not compute it:

| Caller | Route | Method |
|---|---|---|
| The browser and Server Components (`api/graphql-client.ts`) | `/api/graphql` | `POST` |
| The `revalidator` Lambda (ADR-0020 §3) | `/api/webhooks/revalidate` | `POST` |

The `/api/auth/*` routes are all `GET`. The app has no Server Actions, and image uploads never pass through this distribution: they are presigned
`POST`s straight to the originals bucket (ADR-0034).

## Decision

### 1. `protection: "oac-with-edge-signing"` on the `Nextjs` component

SST 4.17.2 implements this natively in `SsrSite` (inherited by `Nextjs`), so the SPA uses that option rather
than `transform`s of its own:

```ts
// src/WebApps/Shopping.Web.SPA.React/sst.config.ts
new sst.aws.Nextjs("Spa", {
  // ...
  protection: "oac-with-edge-signing",
});
```

With it, SST:

- creates both Function URLs with `authorization: "iam"` (`AuthType AWS_IAM`);
- puts a Lambda-type OAC (`signingBehavior: always`, SigV4) on the server origin and the image origin it
  selects at the edge through its KeyValueStore metadata;
- replaces the `principal: "*"` permissions with `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction`
  (`InvokedViaFunctionUrl`) for `cloudfront.amazonaws.com`, conditioned on the distribution's ARN;
- deploys a Lambda@Edge (`SpaEdgeFunction`, `us-east-1`, 128 MB, 5 s) associated as **origin-request** with
  `includeBody`, which adds `x-amz-content-sha256` to `POST`/`PUT`/`PATCH` and returns `413` when the body
  exceeds 1 MB.

### 2. Why not plain `"oac"`

Plain `"oac"` would need every caller to send the hash. The browser's `fetch` can't be made to do it for
every request without changing the GraphQL client, and the revalidator would need it too — every future
`POST` caller would carry the same obligation. Signing at the edge keeps the rule in one place, outside the
app.

### 3. Rules

- The SPA's functions MUST be reachable only through the distribution. `protection` MUST NOT go back to
  `"none"`; a new SST version or component that drops the option has to keep an equivalent.
- A request body to the SPA MUST stay under 1 MB. Uploads go to S3 with presigned requests (ADR-0034).
- Nothing calls a `*.lambda-url.*` hostname directly — not the revalidator, not tests, not scripts. They use
  the site's domain.

## Applies To

- `src/WebApps/Shopping.Web.SPA.React/sst.config.ts`
- `GitHubActionsSpaDeployRole` (`docs/one-time-account-setup.md`)

## Consequences

### Positive
- The server and the optimizer answer only CloudFront: the edge headers, the cache and any future edge
  protection apply to every request. A direct call to the Function URL gets `403`.
- The two ACTIVE Access Analyzer findings of ADR-0054 §5 become RESOLVED without an archive rule — the
  exposure is gone, not accepted.
- No application code changed.

### Negative / Costs
- A Lambda@Edge runs on every origin request (cache misses, and every `POST`). It returns at once for
  `GET`/`HEAD`; on dev traffic the cost is cents a month. OAC itself is free.
- Request bodies are limited to 1 MB.
- Removing a stage takes 5–10 minutes longer while AWS deletes the edge replicas.
- Lambda@Edge logs land in CloudWatch in the Region of the edge location that ran it
  (`/aws/lambda/us-east-1.<function>`), not only in `us-east-1`.
- The first Lambda@Edge association in an account needs the `AWSServiceRoleForLambdaReplicator`
  service-linked role, which `GitHubActionsSpaDeployRole` can't create.

### Mitigation Strategies
- The service-linked role is created once by an administrator — by the first local `sst deploy`, or by hand
  (`docs/one-time-account-setup.md`). In keveen.dev it exists since this change's first deploy.
- The 1 MB limit is a rule of §3; an upload feature that needs more uses presigned S3 requests, as product
  images already do.

## References
- [ADR-0020: Migrate the SPA Deploy Layer from Hand-Rolled CDK to SST](./0020-migrate-spa-deploy-to-sst.md)
- [ADR-0034: Product image pipeline — presigned POST, SQS, Sharp, CloudFront](./0034-product-image-pipeline-presigned-post-sqs-sharp-cloudfront.md)
- [ADR-0054: IAM Access Analyzer for external access](./0054-iam-access-analyzer-external-access-account-zone-of-trust.md)
- [Issue #245](https://github.com/KeveenMenezes/DuckStore.AWS/issues/245)
- AWS: [Restrict access to an AWS Lambda function URL origin](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html)
