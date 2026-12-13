// Run with: npm run test:infra (from infra/) — tsc compiles it to dist/test/, node:test runs the JS.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { MonitoringStack, MonitoringStackProps } from '../stacks/monitoring-stack';

const ACCOUNT = '111111111111';

// No storefrontUrl: the canary (and its esbuild bundle) stays out of these tests.
function synth(props: MonitoringStackProps = {}): Template {
  const stack = new MonitoringStack(new cdk.App(), 'Monitoring', {
    env: { account: ACCOUNT, region: 'us-east-1' },
    ...props,
  });
  return Template.fromStack(stack);
}

function pushRule(template: Template, source: string): { EventType: string; Regions: string[]; pattern: any } {
  const rules = Object.values(template.findResources('AWS::Notifications::EventRule', { Properties: { Source: source } }));
  assert.equal(rules.length, 1, `one ${source} push rule`);
  const props = rules[0].Properties;
  return { EventType: props.EventType, Regions: props.Regions, pattern: JSON.parse(props.EventPattern) };
}

test('duckstore-alerts has one topic policy, and it still lets the CloudWatch alarms of this account publish', () => {
  const template = synth();

  // The policy replaces SNS's default one, which is what let the alarms publish before ADR-0055.
  template.resourceCountIs('AWS::SNS::TopicPolicy', 1);
  template.hasResourceProperties('AWS::SNS::TopicPolicy', {
    PolicyDocument: {
      Statement: Match.arrayWith([
        Match.objectLike({
          Effect: 'Allow',
          Principal: { Service: 'cloudwatch.amazonaws.com' },
          Action: 'sns:Publish',
          Condition: { StringEquals: { 'aws:SourceAccount': ACCOUNT } },
        }),
      ]),
    },
  });
});

test('the stack carries the cost guardrails', () => {
  const template = synth();

  template.resourceCountIs('AWS::Budgets::Budget', 1);
  template.resourceCountIs('AWS::CE::AnomalyMonitor', 1);
  template.resourceCountIs('AWS::CE::AnomalySubscription', 1);
});

test('duckstore-alerts has no subscription: alerts reach a person only as a push', () => {
  const template = synth();

  template.resourceCountIs('AWS::SNS::Subscription', 0);
  template.resourceCountIs('AWS::Notifications::NotificationConfiguration', 1);
  template.hasResourceProperties('AWS::Notifications::NotificationConfiguration', {
    Name: 'duckstore-storefront-alarms',
  });
});

test('the alarm push covers the DLQ, checkout saga and estimated-charges alarms, on ALARM and OK', () => {
  const rule = pushRule(synth(), 'aws.cloudwatch');

  assert.equal(rule.EventType, 'CloudWatch Alarm State Change');
  assert.deepEqual(rule.pattern.detail.state, { value: ['ALARM', 'OK'] });
  assert.deepEqual(rule.pattern.detail.alarmName, [
    'checkout-saga-failed',
    'checkout-saga-timed-out',
    'duckstore-estimated-charges-80pct',
    'duckstore-estimated-charges-100pct',
    { suffix: '-dlq-not-empty' },
  ]);
});

test('cost anomalies of the duckstore-services monitor from the subscription threshold are pushed', () => {
  const rule = pushRule(synth({ costAnomalyThresholdUsd: 3 }), 'aws.ce');

  assert.equal(rule.EventType, 'Anomaly Detected');
  assert.deepEqual(rule.Regions, ['us-east-1']);
  assert.deepEqual(rule.pattern, {
    detail: { monitorName: ['duckstore-services'], impact: { totalImpact: [{ numeric: ['>=', 3] }] } },
  });
});

test('ACTIVE Access Analyzer findings are pushed', () => {
  const rule = pushRule(synth(), 'aws.access-analyzer');

  assert.equal(rule.EventType, 'Access Analyzer Finding');
  assert.deepEqual(rule.pattern, { detail: { status: ['ACTIVE'] } });
});

test('the device joins the configuration only when its ARN is passed', () => {
  synth().resourceCountIs('AWS::Notifications::ChannelAssociation', 0);
  synth({ alertsMobileDeviceArn: `arn:aws:consoleapp::${ACCOUNT}:device/test` }).resourceCountIs(
    'AWS::Notifications::ChannelAssociation',
    1,
  );
});
