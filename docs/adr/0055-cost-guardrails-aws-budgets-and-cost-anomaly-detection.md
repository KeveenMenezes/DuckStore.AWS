---
tags:
  - status/accepted
  - domain/cross-cutting
---

# ADR-0055: Cost Guardrails — an AWS Budget and Cost Anomaly Detection in the Workload Account, as Code

## Status
**Accepted** — December 2026. Amended the same month: alerts reach a person as a push on the phone, never by
e-mail (§5), and estimated-charges alarms join the guardrails (§2).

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
- **CloudWatch alarms `duckstore-estimated-charges-80pct` and `-100pct`**: the account's month-to-date
  `AWS/Billing` `EstimatedCharges` (maximum over 6 hours) at 80 % and 100 % of the budget. They repeat the
  budget's actual-spend thresholds because Budgets emits no event a push rule can match (§5). The metric
  exists only in `us-east-1` (elsewhere the construct skips the alarms with a warning) and only once
  *Receive CloudWatch Billing Alerts* is turned on in the Billing preferences of the **payer** account:
  keveen.dev is a member of the organization, and a member's billing metrics are captured only if the
  management account (060795932274) enables it, so turning it on in keveen.dev alone is not enough. It is
  a one-time console setting outside the stack (no API), and it cannot be turned off once on. Until
  then the alarms stay in `INSUFFICIENT_DATA`.

US$ 5 is about 3.5 times the usual bill: a forgotten hourly resource crosses it within days, and normal
growth does not. US$ 1 of impact is more than half a month's spend. The alarms follow the budget's
limit. Both are context values
(`-c costBudgetUsd=…`, `-c costAnomalyThresholdUsd=…`) with these defaults, so a production account can
raise them without a code change.

### 3. Alerts go to `duckstore-alerts`

One topic for every alert, as the target every alarm, budget and subscription points at. Because the subscriber is SNS, the anomaly subscription must be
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

### 5. A person hears of an alert as a push on the phone, never by e-mail

`duckstore-alerts` has **no subscriber**, and `MonitoringStack` no longer takes an alerts e-mail. Alerts
reach the AWS Console Mobile Application through **AWS User Notifications**, in the notification
configuration the storefront canary already used (`duckstore-storefront-alarms`, ADR-0022 §5), which
grows to three event rules — User Notifications allows one rule per source and event type in a
configuration:

- `aws.cloudwatch` / *CloudWatch Alarm State Change*, on `ALARM` and `OK`: the canary's and the SLOs'
  alarms, `checkout-saga-failed`, `checkout-saga-timed-out`, the estimated-charges alarms, and every
  DLQ alarm by the `-dlq-not-empty` suffix (they live in each context's stack, and a new context is
  covered without touching this one).
- `aws.ce` / *Anomaly Detected*: anomalies of the `duckstore-services` monitor whose total impact reaches
  the subscription's threshold. The threshold of the subscription applies only to its SNS message, so
  the rule repeats it.
- `aws.access-analyzer` / *Access Analyzer Finding*, `ACTIVE` only: the findings `SecurityStack` also
  sends to the topic (ADR-0054).

The rules match the events themselves, not the topic's messages, so the topic and its policy stay as the
alarms' target (and for a future subscriber), and nothing depends on SNS reaching a person. The budget
keeps its four notifications to the topic: they reach no one, and the budget stays for its forecast
and console view; the estimated-charges alarms are what notify on actual spend. The phone joins the
configuration once; in dev it was associated by hand, so the stack is deployed there without
`alertsMobileDeviceArn` (a second association of the same device fails the deploy).

## Consequences

### Positive

- A resource left running, or a runaway Lambda, reaches the phone within a day instead of at the end of
  the month.
- Free: budgets without actions, Cost Anomaly Detection and User Notifications cost nothing, and two
  more alarms fit CloudWatch's free tier.
- One place for every alert: the same push carries the DLQ, saga, canary, SLO, cost and Access Analyzer
  alerts.
- Versioned and tested: `infra/test/cost-guardrails.test.ts` asserts the limits, thresholds, subscribers,
  alarms and topic policy, and `infra/test/monitoring-stack.test.ts` that the CloudWatch alarms can still
  publish, that the topic has no subscription and what each push rule matches.

### Negative / Costs

- An alert reaches a person only through the phone: without the app, its push enabled and the device
  in the configuration, nobody hears of it. There is no e-mail fallback.
- The estimated-charges alarms need *Receive CloudWatch Billing Alerts* turned on in the paying
  account — the organization's management account for keveen.dev or any other member — a console
  setting no stack holds; without it the alarms are silent, and since the budget's notifications reach
  no one (§5), no actual-spend alert reaches the phone. Only the anomaly push covers spend then.
- An alert outside the three rules (a new alarm not named in `MonitoringStack` and not a DLQ alarm, or a
  new event source) is published to the topic and pushed nowhere until the rule names it.
- `duckstore-alerts` no longer has the default policy: a new AWS service that publishes as itself (S3, or an
  EventBridge target without a role) needs its own statement. A publisher with an IAM role, like the
  Access Analyzer rule of `SecurityStack` (ADR-0054), keeps working through that role.
- Budgets evaluates a few times a day and anomaly detection runs on cost data that lags by up to a day,
  so neither is real time.

### Mitigation Strategies

- After a change to the topic policy or the push rules, put one alarm in `ALARM`
  (`aws cloudwatch set-alarm-state`) and check that the topic published and the phone got the push.
- A new alarm that should reach the phone is added to `MonitoringStack`'s list (or named
  `*-dlq-not-empty`) in the same change.

### Future Constraints

- An account holds at most one `SERVICE` dimensional monitor. In an account where AWS already created a
  `Default-Services-Monitor`, the deploy fails until that monitor is deleted (or the construct adopts it).
- Renaming the budget, the monitor or the subscription replaces it, and a replaced monitor restarts
  learning the account's spending pattern.

## Applies To

- `infra/constructs/cost-guardrails.ts` — the budget, the monitor, the subscription, the estimated-charges
  alarms and their topic policy statements
- `infra/stacks/monitoring-stack.ts` — instantiates it; the CloudWatch statement of the topic policy; the
  User Notifications push rules
- `infra/bin/app.ts` — the `costBudgetUsd` and `costAnomalyThresholdUsd` context values
- `infra/test/` — the CDK assertion tests, run by `npm run test:infra` and by `pr-checks.yml`

## References

- Issue #226 (this decision) and #224 (where it came up)
- [ADR-0000](./0000-official-architecture-decisios-records-standard.md) — ADR standard
- [ADR-0015](./0015-sqs-dlq-for-cdc-publishers-and-eventbridge-consumers.md) — the DLQ alarms that share `duckstore-alerts`
- [ADR-0022](./0022-lambda-production-observability.md) §5 — the storefront canary, alarmed into the same topic,
  and the notification configuration §5 here extends
- [ADR-0054](./0054-iam-access-analyzer-external-access-account-zone-of-trust.md) — the Access Analyzer findings pushed by §5
- [Cost Anomaly Detection with AWS User Notifications](https://docs.aws.amazon.com/cost-management/latest/userguide/cad-user-notifications.html)
- [Creating a billing alarm](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/monitor_estimated_charges_with_cloudwatch.html)
- [AWS Budgets pricing](https://aws.amazon.com/aws-cost-management/aws-budgets/pricing/)
- [AWS Cost Anomaly Detection FAQ](https://aws.amazon.com/aws-cost-management/aws-cost-anomaly-detection/faqs/)
- [Cost Anomaly Detection: SNS topic policy](https://docs.aws.amazon.com/cost-management/latest/userguide/ad-SNS.html)
- [AWS Budgets: SNS topic policy](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-sns-policy.html)
