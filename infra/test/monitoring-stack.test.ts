// Run with: npm run test:infra (from infra/) — tsc compiles it to dist/test/, node:test runs the JS.
import test from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { MonitoringStack } from '../stacks/monitoring-stack';

const ACCOUNT = '111111111111';

// No storefrontUrl: the canary (and its esbuild bundle) stays out of these tests.
function synth(): Template {
  const stack = new MonitoringStack(new cdk.App(), 'Monitoring', { env: { account: ACCOUNT, region: 'us-east-1' } });
  return Template.fromStack(stack);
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
