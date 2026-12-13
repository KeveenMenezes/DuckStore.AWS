---
tags:
  - status/accepted
  - domain/cross-cutting
---

# ADR-0055: Cost Guardrails — an AWS Budget and Cost Anomaly Detection in the Workload Account, as Code

## Status
**Accepted** — December 2026

---

## Context

The keveen.dev account (603767527989), where every DuckStore stack runs, had no AWS Budget and no Cost
Anomaly Detection monitor. Its bill is small — about US$ 1.10–1.40 a month from September to November
2026, with no credits — and that is exactly why a mistake would go unnoticed: a resource billed by the
hour left running (a NAT gateway, an instance, Lambda Managed Instances) or a Lambda in a loop would
only show up on the invoice at the end of the month. The question came up while evaluating new AWS
services for #224 and is tracked by #226.

What existed on 2026-12-13:

- **Management account (060795932274)**, which pays the organization's consolidated bill: a
  "My Monthly Cost Budget" of US$ 20 (actual 85 % and 100 %, forecast 100 %, by e-mail) and the
  `Default-Services-Monitor` AWS created, whose daily e-mail subscription fires only for an anomaly of
  **at least US$ 100 and at least 40 %**. At a total bill of about US$ 2 a month, that monitor can never
  notify.
- **keveen.dev**: nothing. The `duckstore-alerts` SNS topic (`MonitoringStack`) had SNS's default policy
  and no subscriber.

Three questions were open: which account holds the guardrails, whether they are code or console
settings, and the limits.

## Decision

### 1. In the workload account, deployed by `MonitoringStack`

The guardrails live in the account the stacks deploy to, as the `CostGuardrails` construct
(`infra/constructs/cost-guardrails.ts`) instantiated by `MonitoringStack`. A budget in a member account
covers that account's spend, which is the spend DuckStore causes; the management account keeps its own
consolidated US$ 20 budget as the organization-wide backstop. `MonitoringStack` already owns
`duckstore-alerts` and deploys before every other stack, so the guardrails exist from an environment's
first deploy and a future production account gets them with no manual step.

Code, not console: the limits are reviewed in a PR, and a new account cannot be forgotten.

### 2. What is created

- **AWS Budget `duckstore-monthly-cost`**: `COST`, `MONTHLY`, **US$ 5**, credits and refunds excluded
  (gross spend — a credit must not hide a resource left running). Four notifications: actual spend above
  80 % and 100 %, forecasted spend above 80 % and 100 %. No budget actions.
- **Cost Anomaly Detection monitor `duckstore-services`**: `DIMENSIONAL` by `SERVICE`.
- **Anomaly subscription `duckstore-cost-anomalies`**: `IMMEDIATE`, for an anomaly whose total impact is
  **at least US$ 1**.

US$ 5 is about 3.5 times the usual bill: a forgotten hourly resource crosses it within days, and normal
growth does not. US$ 1 of impact is more than half a month's spend. Both are context values
(`-c costBudgetUsd=…`, `-c costAnomalyThresholdUsd=…`) with these defaults, so a production account can
raise them without a code change.

### 3. Alerts go to `duckstore-alerts`

One channel for every alert. Because the subscriber is SNS, the anomaly subscription must be
`IMMEDIATE`: Cost Anomaly Detection accepts `DAILY` and `WEEKLY` only for e-mail subscribers.

Publishing to the topic needs a topic policy for `budgets.amazonaws.com` and
`costalerts.amazonaws.com`, both limited to the account (`aws:SourceAccount`; Budgets also by
`aws:SourceArn`). The first statement CDK adds creates an `AWS::SNS::TopicPolicy`, which **replaces**
SNS's default policy — the one that let any principal of the account publish, including the CloudWatch
alarms. So the policy also allows `cloudwatch.amazonaws.com` for the account: every alarm on the topic
(the DLQ alarms of each context, the checkout saga's, the storefront canary's) publishes as CloudWatch.
IAM principals of the account keep their access through their own identity policies. The budget and the
anomaly subscription depend on the policy, since both services check that they can publish when the
notification is created.

### 4. The management account's anomaly subscription stays as it is

Its US$ 100 threshold makes it useless at this scale, and lowering it to US$ 1 is one command
(`aws ce update-anomaly-subscription`). That is a console setting outside this repository, so it is left
to the account owner; this ADR records the recommendation.

## Consequences

### Positive

- A resource left running, or a runaway Lambda, reaches `duckstore-alerts` within a day instead of at
  the end of the month.
- Free: budgets without actions and Cost Anomaly Detection cost nothing.
- Versioned and tested: `infra/test/cost-guardrails.test.ts` asserts the limits, thresholds, subscribers
  and topic policy, and `infra/test/monitoring-stack.test.ts` that the CloudWatch alarms can still publish.

### Negative / Costs

- An alert reaches a person only if `duckstore-alerts` has a subscriber. `MonitoringStack` has no
  deploy workflow; it is deployed by hand, and only `-c alertsEmail=<address>` (or `ALERTS_EMAIL`)
  subscribes an e-mail. A deploy without it leaves the topic with no e-mail subscription.
- `duckstore-alerts` no longer has the default policy: a new AWS service that publishes as itself (S3, or an
  EventBridge target without a role) needs its own statement. A publisher with an IAM role, like the
  Access Analyzer rule of `SecurityStack` (ADR-0054), keeps working through that role.
- Budgets evaluates a few times a day and anomaly detection runs on cost data that lags by up to a day,
  so neither is real time.

### Mitigation Strategies

- Deploy `MonitoringStack` with `-c alertsEmail=<address>` and confirm the SNS opt-in e-mail.
- After a change to the topic policy, put one alarm in `ALARM` (`aws cloudwatch set-alarm-state`) and
  check that the topic published.

### Future Constraints

- An account holds at most one `SERVICE` dimensional monitor. In an account where AWS already created a
  `Default-Services-Monitor`, the deploy fails until that monitor is deleted (or the construct adopts it).
- Renaming the budget, the monitor or the subscription replaces it, and a replaced monitor restarts
  learning the account's spending pattern.

## Applies To

- `infra/constructs/cost-guardrails.ts` — the budget, the monitor, the subscription and their topic
  policy statements
- `infra/stacks/monitoring-stack.ts` — instantiates it; the CloudWatch statement of the topic policy
- `infra/bin/app.ts` — the `costBudgetUsd` and `costAnomalyThresholdUsd` context values
- `infra/test/` — the CDK assertion tests, run by `npm run test:infra` and by `pr-checks.yml`

## References

- Issue #226 (this decision) and #224 (where it came up)
- [ADR-0000](./0000-official-architecture-decisios-records-standard.md) — ADR standard
- [ADR-0015](./0015-sqs-dlq-for-cdc-publishers-and-eventbridge-consumers.md) — the DLQ alarms that share `duckstore-alerts`
- [ADR-0022](./0022-lambda-production-observability.md) §5 — the storefront canary, alarmed into the same topic
- [AWS Budgets pricing](https://aws.amazon.com/aws-cost-management/aws-budgets/pricing/)
- [AWS Cost Anomaly Detection FAQ](https://aws.amazon.com/aws-cost-management/aws-cost-anomaly-detection/faqs/)
- [Cost Anomaly Detection: SNS topic policy](https://docs.aws.amazon.com/cost-management/latest/userguide/ad-SNS.html)
- [AWS Budgets: SNS topic policy](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-sns-policy.html)
