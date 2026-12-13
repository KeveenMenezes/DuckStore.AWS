// SecurityStack's template (ADR-0054). Type-checked by `npm run build`, run by `npm run test:infra`.
import { test } from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import {
  ACCESS_ANALYZER_FINDINGS_RULE_NAME,
  EXTERNAL_ACCESS_ANALYZER_NAME,
  MANAGEMENT_ACCOUNT_ID,
  SecurityStack,
} from '../stacks/security-stack';

const ACCOUNT = '111111111111';

function synth(): Template {
  const app = new cdk.App();
  const stack = new SecurityStack(app, 'TestSecurityStack', {
    env: { account: ACCOUNT, region: 'us-east-1' },
  });
  return Template.fromStack(stack);
}

type ArchiveRule = { RuleName: string; Filter: Array<{ Property: string }> };

function archiveRules(template: Template): ArchiveRule[] {
  const analyzers = Object.values(template.findResources('AWS::AccessAnalyzer::Analyzer'));
  return analyzers[0].Properties.ArchiveRules as ArchiveRule[];
}

test('one external access analyzer, zone of trust the account, no unused access', () => {
  const template = synth();
  template.resourceCountIs('AWS::AccessAnalyzer::Analyzer', 1);
  template.hasResourceProperties('AWS::AccessAnalyzer::Analyzer', {
    AnalyzerName: EXTERNAL_ACCESS_ANALYZER_NAME,
    Type: 'ACCOUNT',
    AnalyzerConfiguration: Match.absent(),
  });
});

test('every archive rule names both the resource and the principal', () => {
  const rules = archiveRules(synth());
  assertEqual(
    rules.map((r) => r.RuleName).sort(),
    ['github-actions-oidc-deploy-roles', 'identity-center-sso-roles', 'organization-account-access-role'],
  );
  for (const rule of rules) {
    const properties = rule.Filter.map((f) => f.Property);
    if (!properties.includes('resource')) throw new Error(`${rule.RuleName} does not filter on the resource`);
    if (!properties.some((p) => p.startsWith('principal.'))) {
      throw new Error(`${rule.RuleName} does not filter on the principal`);
    }
  }
});

test('the management account is archived only for OrganizationAccountAccessRole', () => {
  synth().hasResourceProperties('AWS::AccessAnalyzer::Analyzer', {
    ArchiveRules: Match.arrayWith([
      {
        RuleName: 'organization-account-access-role',
        Filter: [
          { Property: 'resource', Eq: [Match.objectLike({ 'Fn::Join': Match.anyValue() })] },
          { Property: 'principal.AWS', Eq: [MANAGEMENT_ACCOUNT_ID] },
        ],
      },
    ]),
  });
});

test('ACTIVE findings of this analyzer go to duckstore-alerts through a role', () => {
  const template = synth();
  template.hasResourceProperties('AWS::Events::Rule', {
    Name: ACCESS_ANALYZER_FINDINGS_RULE_NAME,
    EventPattern: {
      source: ['aws.access-analyzer'],
      'detail-type': ['Access Analyzer Finding'],
      resources: [{ 'Fn::GetAtt': [Match.stringLikeRegexp('ExternalAccessAnalyzer'), 'Arn'] }],
      detail: { status: ['ACTIVE'] },
    },
    Targets: [
      Match.objectLike({
        Arn: Match.objectLike({ 'Fn::Join': ['', Match.arrayWith([Match.stringLikeRegexp(':duckstore-alerts$')])] }),
        RoleArn: Match.anyValue(),
        InputTransformer: Match.objectLike({
          InputPathsMap: Match.objectLike({
            'detail-resource': '$.detail.resource',
            'detail-principal': '$.detail.principal',
            'detail-isPublic': '$.detail.isPublic',
          }),
        }),
      }),
    ],
  });
  // The topic is MonitoringStack's: this stack must never write its resource policy.
  template.resourceCountIs('AWS::SNS::TopicPolicy', 0);
});

function assertEqual(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
