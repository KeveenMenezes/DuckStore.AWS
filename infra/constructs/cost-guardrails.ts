import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as ce from 'aws-cdk-lib/aws-ce';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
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
/** One alarm per threshold: duckstore-estimated-charges-80pct, duckstore-estimated-charges-100pct. */
export const ESTIMATED_CHARGES_ALARM_PREFIX = 'duckstore-estimated-charges';

/** The only Region where CloudWatch publishes the AWS/Billing metrics. */
const BILLING_METRICS_REGION = 'us-east-1';

/** Percentages of the budget that notify: the budget's actual and forecasted spend, and the estimated-charges alarms. */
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
 * The account's cost guardrails (ADR-0055): a monthly AWS Budget, a Cost Anomaly Detection
 * monitor per service, and CloudWatch alarms on the account's estimated charges, all notifying
 * duckstore-alerts. They cover the account the stack deploys to, not the organization. All free:
 * the budget has no actions, anomaly detection costs nothing, and the alarms fit CloudWatch's
 * free tier.
 *
 * A person hears of them on the phone, not by e-mail (ADR-0055 §5): MonitoringStack pushes the
 * estimated-charges alarms and the anomaly events through AWS User Notifications. Budgets has no
 * event a push rule can match, which is why the alarms repeat its 80 % and 100 % of actual spend.
 *
 * The anomaly subscription is IMMEDIATE because an SNS subscriber accepts no other frequency
 * (DAILY and WEEKLY are e-mail only).
 */
export class CostGuardrails extends Construct {
  /** Smallest total impact, in USD, of an anomaly that notifies. */
  public readonly anomalyThresholdUsd: number;
  /** The estimated-charges alarms, empty outside us-east-1. */
  public readonly alarmNames: string[] = [];

  constructor(scope: Construct, id: string, props: CostGuardrailsProps) {
    super(scope, id);

    const monthlyBudgetUsd = positiveUsd('monthlyBudgetUsd', props.monthlyBudgetUsd ?? DEFAULT_MONTHLY_BUDGET_USD);
    const anomalyThresholdUsd = positiveUsd(
      'anomalyThresholdUsd',
      props.anomalyThresholdUsd ?? DEFAULT_ANOMALY_THRESHOLD_USD,
    );
    this.anomalyThresholdUsd = anomalyThresholdUsd;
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

    this.addEstimatedChargesAlarms(topic, monthlyBudgetUsd);
  }

  /**
   * The account's month-to-date bill (AWS/Billing EstimatedCharges) against the budget's
   * thresholds. CloudWatch publishes it only in us-east-1, a few times a day, and only once
   * "Receive CloudWatch Billing Alerts" is turned on in the Billing preferences of the account that
   * pays the bill: for a member of an AWS Organization (keveen.dev is one) that is the management
   * account, since a member's metrics are captured only if the payer enables it. Account setup, not
   * part of this stack, and it cannot be turned off once on. Until then the metric has no data and
   * the alarms stay in INSUFFICIENT_DATA, which pushes nothing.
   */
  private addEstimatedChargesAlarms(topic: sns.ITopic, monthlyBudgetUsd: number): void {
    const region = cdk.Stack.of(this).region;
    if (!cdk.Token.isUnresolved(region) && region !== BILLING_METRICS_REGION) {
      cdk.Annotations.of(this).addWarningV2(
        'duckstore:cost-guardrails:no-billing-metrics',
        `No estimated-charges alarms: the AWS/Billing metrics exist only in ${BILLING_METRICS_REGION}, and this stack deploys to ${region}.`,
      );
      return;
    }

    const estimatedCharges = new cloudwatch.Metric({
      namespace: 'AWS/Billing',
      metricName: 'EstimatedCharges',
      dimensionsMap: { Currency: 'USD' },
      statistic: cloudwatch.Stats.MAXIMUM,
      period: cdk.Duration.hours(6),
    });
    for (const percent of BUDGET_THRESHOLDS_PERCENT) {
      const alarmName = `${ESTIMATED_CHARGES_ALARM_PREFIX}-${percent}pct`;
      new cloudwatch.Alarm(this, `EstimatedCharges${percent}Alarm`, {
        alarmName,
        alarmDescription: `The account's estimated charges this month reached ${percent} % of the US$ ${monthlyBudgetUsd} budget (ADR-0055)`,
        metric: estimatedCharges,
        threshold: (monthlyBudgetUsd * percent) / 100,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        // The metric arrives a few times a day, so most periods are empty; the bill only grows
        // within a month, and it resets on the 1st, which is when the alarms return to OK.
        treatMissingData: cloudwatch.TreatMissingData.IGNORE,
      }).addAlarmAction(new cloudwatchActions.SnsAction(topic));
      this.alarmNames.push(alarmName);
    }
  }
}

function positiveUsd(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`CostGuardrails: ${name} must be a positive number of USD, got ${value}`);
  }
  return value;
}
