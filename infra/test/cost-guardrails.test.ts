// Run with: npm run test:infra (from infra/) — tsc compiles it to dist/test/, node:test runs the JS.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as sns from 'aws-cdk-lib/aws-sns';
import {
  ANOMALY_MONITOR_NAME,
  ANOMALY_SUBSCRIPTION_NAME,
  CostGuardrails,
  CostGuardrailsProps,
  ESTIMATED_CHARGES_ALARM_PREFIX,
  MONTHLY_BUDGET_NAME,
} from '../constructs/cost-guardrails';

const ACCOUNT = '111111111111';

function synth(
  props: Omit<CostGuardrailsProps, 'alertsTopic'> = {},
  region = 'us-east-1',
): { template: Template; topicRef: unknown; guardrails: CostGuardrails } {
  const stack = new cdk.Stack(new cdk.App(), 'Test', { env: { account: ACCOUNT, region } });
  const topic = new sns.Topic(stack, 'Alerts', { topicName: 'duckstore-alerts' });
  const guardrails = new CostGuardrails(stack, 'CostGuardrails', { alertsTopic: topic, ...props });
  return { template: Template.fromStack(stack), topicRef: stack.resolve(topic.topicArn), guardrails };
}

test('the budget is US$ 5 a month of gross cost, notifying the topic at 80 and 100 % of actual and forecast', () => {
  const { template, topicRef } = synth();
  const notification = (type: string, threshold: number) => ({
    Notification: {
      NotificationType: type,
      ComparisonOperator: 'GREATER_THAN',
      Threshold: threshold,
      ThresholdType: 'PERCENTAGE',
    },
    Subscribers: [{ SubscriptionType: 'SNS', Address: topicRef }],
  });

  template.resourceCountIs('AWS::Budgets::Budget', 1);
  template.hasResourceProperties('AWS::Budgets::Budget', {
    Budget: {
      BudgetName: MONTHLY_BUDGET_NAME,
      BudgetType: 'COST',
      TimeUnit: 'MONTHLY',
      BudgetLimit: { Amount: 5, Unit: 'USD' },
      CostTypes: { IncludeCredit: false, IncludeRefund: false },
    },
    NotificationsWithSubscribers: [
      notification('ACTUAL', 80),
      notification('ACTUAL', 100),
      notification('FORECASTED', 80),
      notification('FORECASTED', 100),
    ],
  });
});

test('one SERVICE anomaly monitor, with an IMMEDIATE subscription to the topic from US$ 1 of impact', () => {
  const { template, topicRef } = synth();

  template.resourceCountIs('AWS::CE::AnomalyMonitor', 1);
  template.hasResourceProperties('AWS::CE::AnomalyMonitor', {
    MonitorName: ANOMALY_MONITOR_NAME,
    MonitorType: 'DIMENSIONAL',
    MonitorDimension: 'SERVICE',
  });

  const [monitorId] = Object.keys(template.findResources('AWS::CE::AnomalyMonitor'));
  template.hasResourceProperties('AWS::CE::AnomalySubscription', {
    SubscriptionName: ANOMALY_SUBSCRIPTION_NAME,
    Frequency: 'IMMEDIATE',
    MonitorArnList: [{ 'Fn::GetAtt': [monitorId, 'MonitorArn'] }],
    Subscribers: [{ Type: 'SNS', Address: topicRef }],
    ThresholdExpression: JSON.stringify({
      Dimensions: {
        Key: 'ANOMALY_TOTAL_IMPACT_ABSOLUTE',
        MatchOptions: ['GREATER_THAN_OR_EQUAL'],
        Values: ['1'],
      },
    }),
  });
});

test('the topic policy lets Budgets and Cost Anomaly Detection publish for this account only', () => {
  const { template } = synth();

  for (const service of ['budgets.amazonaws.com', 'costalerts.amazonaws.com']) {
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Allow',
            Principal: { Service: service },
            Action: 'sns:Publish',
            Condition: Match.objectLike({ StringEquals: { 'aws:SourceAccount': ACCOUNT } }),
          }),
        ]),
      },
    });
  }
});

test('the budget and the anomaly subscription wait for the topic policy', () => {
  const { template } = synth();
  const [policyId] = Object.keys(template.findResources('AWS::SNS::TopicPolicy'));

  for (const type of ['AWS::Budgets::Budget', 'AWS::CE::AnomalySubscription']) {
    template.hasResource(type, { DependsOn: Match.arrayWith([policyId]) });
  }
});

test('the estimated charges alarm at 80 and 100 % of the budget, into the topic', () => {
  const { template, topicRef, guardrails } = synth();

  template.resourceCountIs('AWS::CloudWatch::Alarm', 2);
  for (const [percent, threshold] of [[80, 4], [100, 5]]) {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: `${ESTIMATED_CHARGES_ALARM_PREFIX}-${percent}pct`,
      Namespace: 'AWS/Billing',
      MetricName: 'EstimatedCharges',
      Dimensions: [{ Name: 'Currency', Value: 'USD' }],
      Statistic: 'Maximum',
      Threshold: threshold,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      AlarmActions: [topicRef],
    });
  }
  assert.deepEqual(guardrails.alarmNames, [
    `${ESTIMATED_CHARGES_ALARM_PREFIX}-80pct`,
    `${ESTIMATED_CHARGES_ALARM_PREFIX}-100pct`,
  ]);
});

test('outside us-east-1 there is no billing metric, so no estimated-charges alarm', () => {
  const { template, guardrails } = synth({}, 'sa-east-1');

  template.resourceCountIs('AWS::CloudWatch::Alarm', 0);
  assert.deepEqual(guardrails.alarmNames, []);
});

test('the limits can be overridden', () => {
  const { template, guardrails } = synth({ monthlyBudgetUsd: 50, anomalyThresholdUsd: 10 });

  template.hasResourceProperties('AWS::Budgets::Budget', {
    Budget: Match.objectLike({ BudgetLimit: { Amount: 50, Unit: 'USD' } }),
  });
  template.hasResourceProperties('AWS::CE::AnomalySubscription', {
    ThresholdExpression: Match.stringLikeRegexp('"Values":\\["10"\\]'),
  });
  template.hasResourceProperties('AWS::CloudWatch::Alarm', { Threshold: 50 });
  assert.equal(guardrails.anomalyThresholdUsd, 10);
});

test('a limit that is not a positive number fails the synth', () => {
  for (const bad of [0, -1, Number.NaN]) {
    assert.throws(() => synth({ monthlyBudgetUsd: bad }), /monthlyBudgetUsd must be a positive number/);
    assert.throws(() => synth({ anomalyThresholdUsd: bad }), /anomalyThresholdUsd must be a positive number/);
  }
});
