---
tags:
  - status/accepted
  - domain/cross-cutting
---

# ADR-0054: IAM Access Analyzer for External Access — the Account as the Zone of Trust

## Status
**Accepted** — December 2026

Builds on [ADR-0003](./0003-adoption-of-zero-trust-security-model.md) (zero trust): that ADR says who may
call a service; this one checks, continuously, which resources are reachable from outside the account at
all. Tracked by [#227](https://github.com/KeveenMenezes/DuckStore.AWS/issues/227), which came out of the
free-tier review in #224.

---

## Context

The keveen.dev account (the dev environment) had no IAM Access Analyzer analyzer. Nothing told us when a
bucket policy, a Lambda resource policy, a role trust or a queue policy let someone outside the account in.
The places where that is most likely are the ones the stack grew lately: the product-images bucket behind
CloudFront ([ADR-0034](./0034-product-image-pipeline-presigned-post-sqs-sharp-cloudfront.md)), the
management site's bucket, the SPA deployed by SST ([ADR-0020](./0020-migrate-spa-deploy-to-sst.md)) and the
GitHub Actions OIDC roles every deploy workflow assumes.

The facts that shape the decision:

- **The external access analyzer is free** ([pricing](https://aws.amazon.com/iam/access-analyzer/pricing/)).
  The *unused access* analyzer is billed per role and user analyzed each month.
- **An analyzer is regional, and its zone of trust is an account or an organization.** IAM roles are
  global, so any Region's analyzer reports them; buckets, functions, queues, topics and keys are reported
  by the analyzer in their own Region. Every DuckStore resource lives in `us-east-1`.
- **An organization analyzer can only be created in the management account or a delegated administrator.**
  The account belongs to an organization whose management account (060795932274) this repository never
  deploys to; no delegated administrator exists for Access Analyzer.
- **Archive rules apply to findings created after them.** A rule added later archives the findings that
  already exist only after `aws accessanalyzer apply-archive-rule`.

---

## Decision

### 1. One external access analyzer, zone of trust the account

`duckstore-external-access`, `type: ACCOUNT`, in `us-east-1`. Anything outside keveen.dev is external,
including the organization's management account. No other Region gets an analyzer while no DuckStore
resource lives there; a stack that adds one must add an analyzer in that Region too. The unused access
analyzer stays off.

### 2. In CDK, in its own stack

`DuckStoreSecurityStack` (`infra/stacks/security-stack.ts`) holds the analyzer, its archive rules and the
alert of §4. It has no deploy workflow, like `MonitoringStack` and `FoundationStack`: deploy it by hand
with `npx cdk deploy DuckStoreSecurityStack --exclusively`. It depends on nothing but the `duckstore-alerts`
topic, imported by name.

### 3. An archive rule per intended access, naming the resource and the principal

A finding is archived only when the access is there on purpose, and each archive rule MUST filter on the
resource **and** the principal. A rule on the principal alone (`principal.Federated` = GitHub's OIDC
provider) would also archive the next role that trusts GitHub with a looser `sub` condition; a rule on the
resource type alone would archive every role. Each rule carries its reason in a comment in
`security-stack.ts`, and a new one adds a row to the table below.

| Rule | Resource | Principal | Why it is intended |
|---|---|---|---|
| `identity-center-sso-roles` | roles under `role/aws-reserved/sso.amazonaws.com/` | the `AWSSSO_*` SAML provider | IAM Identity Center permission sets: how people sign in to the account. AWS owns these roles. |
| `github-actions-oidc-deploy-roles` | `GitHubActionsDeployRole`, `GitHubActionsSpaDeployRole` | the `token.actions.githubusercontent.com` OIDC provider | The deploy workflows' roles. Their trust policy's `sub` condition limits them to this repository, but the analyzer does not see that condition (see Negative / Costs). |
| `organization-account-access-role` | `OrganizationAccountAccessRole` | account 060795932274 | Created by AWS Organizations with the account: the management account's way in. Inside the organization, outside an `ACCOUNT` zone of trust. |

A finding that is not intended is never archived: it stays ACTIVE until the resource is fixed, so the
analyzer's ACTIVE list is the list of open exposures.

### 4. ACTIVE findings alert on `duckstore-alerts`

The EventBridge rule `duckstore-access-analyzer-findings` (default bus) matches `aws.access-analyzer` /
`Access Analyzer Finding` events of this analyzer with `status: ACTIVE` — a new finding, or one that
becomes ACTIVE again — and publishes to `duckstore-alerts` a JSON message with the resource, its type, the
principal, the actions, the conditions, `isPublic`, the finding id and the CLI command that shows it.
Archived findings never alert.

The target publishes **through an IAM role** (`authorizeUsingRole`), not through the topic's resource
policy. The topic belongs to `MonitoringStack`; an EventBridge target on it in that stack would replace the
topic's default policy with one that only lets `events.amazonaws.com` in, and from any other stack the
policy can't be written at all (the target would deploy and every delivery would fail).

### 5. Triage of the first findings

The first scan (13 December 2026, 232 resources analyzed) reported six findings:

| Resource | Access | Verdict | Action |
|---|---|---|---|
| `AWSReservedSSO_AdministratorAccess_*` | `sts:AssumeRoleWithSAML`, `sts:TagSession`, Identity Center SAML provider | Intended | Archived — `identity-center-sso-roles` |
| `GitHubActionsDeployRole` | `sts:AssumeRoleWithWebIdentity`, GitHub OIDC (the finding reports no condition) | Intended | Archived — `github-actions-oidc-deploy-roles` |
| `GitHubActionsSpaDeployRole` | same | Intended | Archived — `github-actions-oidc-deploy-roles` |
| `OrganizationAccountAccessRole` | `sts:AssumeRole`, management account | Intended | Archived — `organization-account-access-role` |
| `duckstore-spa-dev-SpaServerUseast1Function-*` | `lambda:InvokeFunctionUrl`/`InvokeFunction`, principal `*`: SST's Function URL with `AuthType NONE` | **Exposure** — the Next.js server (BFF, sessions) was reachable without CloudFront | RESOLVED by [ADR-0056](./0056-spa-function-urls-behind-cloudfront-oac-with-edge-signing.md) ([#245](https://github.com/KeveenMenezes/DuckStore.AWS/issues/245)): `AWS_IAM` URL behind CloudFront OAC |
| `duckstore-spa-dev-SpaImageOptimizerFunction-*` | same | **Exposure** — the image optimizer was reachable without CloudFront | RESOLVED by [ADR-0056](./0056-spa-function-urls-behind-cloudfront-oac-with-edge-signing.md) ([#245](https://github.com/KeveenMenezes/DuckStore.AWS/issues/245)) |

Not reported, as expected: the product-images, management-site and SPA-assets buckets, whose policies grant
`s3:GetObject` to `cloudfront.amazonaws.com` (the first two scoped to one distribution by `AWS:SourceArn`);
the `duckstore-alerts` topic; the CDK bootstrap roles, which trust the account itself.

---

## Consequences

### Positive
- A resource that becomes reachable from outside the account — a bucket policy with `"*"`, a new Function
  URL without auth, a role trusting another account — alerts within minutes, at no cost.
- The intended external accesses are written down, with their reason, in one place (§3), and the ACTIVE
  list is exactly the open exposures.

### Negative / Costs
- The `ACCOUNT` zone of trust reports the organization's management account as external; its one intended
  access needs an archive rule (§3), and any new one will alert.
- The analyzer covers `us-east-1` only. IAM is global and covered; a regional resource created elsewhere is
  not, until that Region gets an analyzer.
- The analyzer does not evaluate the `sub` condition of an OIDC trust: the GitHub roles' findings come with
  `condition: {}`, whatever `sub` says. Loosening or dropping `sub` on `GitHubActionsDeployRole` or
  `GitHubActionsSpaDeployRole` leaves the same finding, archived by `github-actions-oidc-deploy-roles`, and
  raises no alert. No archive filter can tell the difference, so the rule is not a guard on `sub`: a change to
  those trust policies is reviewed as an access change on its own.
- `duckstore-alerts` has no subscription: a person hears of a finding through the push rule on ACTIVE
  findings in `MonitoringStack` (ADR-0055 §5), on the AWS Console Mobile Application.

### Future Constraints
- A new intended external access (another OIDC role, a cross-account role) MUST come with a narrow archive
  rule in `security-stack.ts` and a row in §3, in the same change.
- A finding MUST NOT be archived by hand in the console: an archive outside CDK is invisible to review and
  is undone by nothing.
- Moving to an organization analyzer means deploying from the management account (or delegating
  administration to keveen.dev) and superseding §1.

---

## References
- [ADR-0003](./0003-adoption-of-zero-trust-security-model.md) — Zero Trust security model
- [ADR-0020](./0020-migrate-spa-deploy-to-sst.md) — SPA deploy with SST
- [ADR-0034](./0034-product-image-pipeline-presigned-post-sqs-sharp-cloudfront.md) — product image pipeline
- [IAM Access Analyzer — external access findings](https://docs.aws.amazon.com/IAM/latest/UserGuide/access-analyzer-concepts.html)
- [Archive rules](https://docs.aws.amazon.com/IAM/latest/UserGuide/access-analyzer-archive-rules.html)
- [#227](https://github.com/KeveenMenezes/DuckStore.AWS/issues/227)
