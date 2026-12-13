import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as ce from 'aws-cdk-lib/aws-ce';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

/** Roughly 3.5x the account's usual bill (about US$ 1.40 a month in late 2026). */
export const DEFAULT_MONTHLY_BUDGET_USD = 5;
/** An anomaly worth a message at this bill's scale: more than half a month's spend. */
export const DEFAULT_ANOMALY_THRESHOLD_USD = 1;

export const MONTHLY_BUDGET_NAME = 'duckstore-monthly-cost';
export const ANOMALY_MONITOR_NAME = 'duckstore-services';
export const ANOMALY_SUBSCRIPTION_NAME = 'duckstore-cost-anomalies';

/** Percentages of the budget that notify, for both the actual and the forecasted spend. */
const BUDGET_THRESHOLDS_PERCENT = [80, 100];

export interface CostGuardrailsProps {
  /** Where the budget and anomaly alerts go (duckstore-alerts). */
  readonly alertsTopic: sns.Topic;
  /** Monthly cost budget, in USD. Defaults to DEFAULT_MONTHLY_BUDGET_USD. */
  readonly monthlyBudgetUsd?: number;
  /** Smallest total impact, in USD, of an anomaly that notifies. Defaults to DEFAULT_ANOMALY_THRESHOLD_USD. */
  readonly anomalyThresholdUsd?: number;
}

/**
 * The account's cost guardrails (ADR-0055): a monthly AWS Budget and a Cost Anomaly Detection
 * monitor per service, both notifying duckstore-alerts. They cover the account the stack deploys
 * to, not the organization. Both are free: the budget has no actions, and anomaly detection costs
 * nothing.
 *
 * The anomaly subscription is IMMEDIATE because an SNS subscriber accepts no other frequency
 * (DAILY and WEEKLY are e-mail only).
 */
export class CostGuardrails extends Construct {
  constructor(scope: Construct, id: string, props: CostGuardrailsProps) {
    super(scope, id);

    const monthlyBudgetUsd = positiveUsd('monthlyBudgetUsd', props.monthlyBudgetUsd ?? DEFAULT_MONTHLY_BUDGET_USD);
    const anomalyThresholdUsd = positiveUsd(
      'anomalyThresholdUsd',
      props.anomalyThresholdUsd ?? DEFAULT_ANOMALY_THRESHOLD_USD,
    );
    const topic = props.alertsTopic;
    const account = cdk.Stack.of(this).account;

    // AWS Budgets and Cost Anomaly Detection check that they can publish when the notification is
    // created, so both wait for the topic policy.
    const budgetsGrant = topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowBudgetsPublish',
        principals: [new iam.ServicePrincipal('budgets.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [topic.topicArn],
        conditions: {
          StringEquals: { 'aws:SourceAccount': account },
          ArnLike: { 'aws:SourceArn': `arn:${cdk.Aws.PARTITION}:budgets::${account}:*` },
        },
      }),
    );
    const anomalyGrant = topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCostAnomalyDetectionPublish',
        principals: [new iam.ServicePrincipal('costalerts.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [topic.topicArn],
        conditions: { StringEquals: { 'aws:SourceAccount': account } },
      }),
    );

    const snsSubscriber = { subscriptionType: 'SNS', address: topic.topicArn };
    const budget = new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName: MONTHLY_BUDGET_NAME,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: monthlyBudgetUsd, unit: 'USD' },
        // Gross spend: a credit or a refund must not hide a resource left running.
        costTypes: { includeCredit: false, includeRefund: false },
      },
      notificationsWithSubscribers: (['ACTUAL', 'FORECASTED'] as const).flatMap((notificationType) =>
        BUDGET_THRESHOLDS_PERCENT.map((threshold) => ({
          notification: {
            notificationType,
            comparisonOperator: 'GREATER_THAN',
            threshold,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [snsSubscriber],
        })),
      ),
    });
    if (budgetsGrant.policyDependable) budget.node.addDependency(budgetsGrant.policyDependable);

    // An account holds one SERVICE monitor at most: deploying where one already exists (AWS creates
    // a Default-Services-Monitor in some accounts) fails until that one is deleted.
    const monitor = new ce.CfnAnomalyMonitor(this, 'ServicesMonitor', {
      monitorName: ANOMALY_MONITOR_NAME,
      monitorType: 'DIMENSIONAL',
      monitorDimension: 'SERVICE',
    });

    const subscription = new ce.CfnAnomalySubscription(this, 'AnomalySubscription', {
      subscriptionName: ANOMALY_SUBSCRIPTION_NAME,
      frequency: 'IMMEDIATE',
      monitorArnList: [monitor.attrMonitorArn],
      subscribers: [{ type: 'SNS', address: topic.topicArn }],
      thresholdExpression: JSON.stringify({
        Dimensions: {
          Key: 'ANOMALY_TOTAL_IMPACT_ABSOLUTE',
          MatchOptions: ['GREATER_THAN_OR_EQUAL'],
          Values: [String(anomalyThresholdUsd)],
        },
      }),
    });
    if (anomalyGrant.policyDependable) subscription.node.addDependency(anomalyGrant.policyDependable);
  }
}

function positiveUsd(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`CostGuardrails: ${name} must be a positive number of USD, got ${value}`);
  }
  return value;
}
