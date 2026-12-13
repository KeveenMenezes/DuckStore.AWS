import * as cdk from 'aws-cdk-lib';
import * as accessanalyzer from 'aws-cdk-lib/aws-accessanalyzer';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import { Construct } from 'constructs';
import { ALERTS_TOPIC_NAME, importAlertsTopic } from '../constructs/context-dlq';

/** The external access analyzer's name: fixed, so the CLI and the alert rule can name it. */
export const EXTERNAL_ACCESS_ANALYZER_NAME = 'duckstore-external-access';

/** The EventBridge rule that sends the analyzer's ACTIVE findings to duckstore-alerts. */
export const ACCESS_ANALYZER_FINDINGS_RULE_NAME = 'duckstore-access-analyzer-findings';

/**
 * The organization's management account. Outside this account's zone of trust: its
 * OrganizationAccountAccessRole trust is a finding, archived on purpose (ADR-0054).
 */
export const MANAGEMENT_ACCOUNT_ID = '060795932274';

/** The GitHub Actions roles the deploy workflows assume through OIDC (created by hand, not by CDK). */
export const GITHUB_ACTIONS_ROLE_NAMES = ['GitHubActionsDeployRole', 'GitHubActionsSpaDeployRole'];

/**
 * Account security posture (ADR-0054): the IAM Access Analyzer external access analyzer, and the
 * alert on its findings.
 *
 * The zone of trust is this account (type ACCOUNT): an organization analyzer can only be created
 * in the management account or a delegated administrator, which this repository does not deploy
 * to. One Region is enough: every DuckStore resource lives in it, and IAM roles are global, so any
 * Region's analyzer sees them. The analyzer of unused access is a paid feature and stays off.
 *
 * Each archive rule covers one access that is there on purpose, and names both the resource and
 * the principal: a rule on the resource type or the principal alone would also archive the next
 * role that trusts the same provider with a looser condition. Whatever stays ACTIVE is a real
 * exposure and goes to duckstore-alerts.
 *
 * Archive rules apply to findings created after them. A rule added to an analyzer that already
 * has findings needs one `aws accessanalyzer apply-archive-rule` to archive the old ones.
 */
export class SecurityStack extends cdk.Stack {
  public readonly analyzer: accessanalyzer.CfnAnalyzer;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const roleArn = (name: string) =>
      this.formatArn({ service: 'iam', region: '', resource: 'role', resourceName: name });

    this.analyzer = new accessanalyzer.CfnAnalyzer(this, 'ExternalAccessAnalyzer', {
      analyzerName: EXTERNAL_ACCESS_ANALYZER_NAME,
      type: 'ACCOUNT',
      archiveRules: [
        {
          // IAM Identity Center permission sets: the account's human sign-in, through the
          // Identity Center SAML provider. AWS owns these roles under the aws-reserved path.
          ruleName: 'identity-center-sso-roles',
          filter: [
            { property: 'resourceType', eq: ['AWS::IAM::Role'] },
            { property: 'resource', contains: [':role/aws-reserved/sso.amazonaws.com/'] },
            { property: 'principal.Federated', contains: [':saml-provider/AWSSSO_'] },
          ],
        },
        {
          // The deploy workflows' roles: GitHub's OIDC provider. Their trust policy's `sub` condition limits
          // them to this repository, but the analyzer does not see `sub` (the finding has no condition), so
          // this rule also archives a looser `sub` on these two roles (ADR-0054, Negative / Costs).
          ruleName: 'github-actions-oidc-deploy-roles',
          filter: [
            { property: 'resource', eq: GITHUB_ACTIONS_ROLE_NAMES.map(roleArn) },
            {
              property: 'principal.Federated',
              eq: [
                this.formatArn({
                  service: 'iam',
                  region: '',
                  resource: 'oidc-provider',
                  resourceName: 'token.actions.githubusercontent.com',
                }),
              ],
            },
          ],
        },
        {
          // Created by AWS Organizations when it made this account: the management account's
          // way in. Outside a type ACCOUNT zone of trust, inside the organization's.
          ruleName: 'organization-account-access-role',
          filter: [
            { property: 'resource', eq: [roleArn('OrganizationAccountAccessRole')] },
            { property: 'principal.AWS', eq: [MANAGEMENT_ACCOUNT_ID] },
          ],
        },
      ],
    });

    this.addFindingAlert();

    new cdk.CfnOutput(this, 'ExternalAccessAnalyzerArn', { value: this.analyzer.attrArn });
  }

  /**
   * Every finding that is (or becomes) ACTIVE: a resource someone outside the account can reach
   * and no archive rule covers. Archived findings never alert.
   *
   * The target publishes through a role (authorizeUsingRole) instead of the topic's resource
   * policy. The topic is MonitoringStack's, imported by name, so its policy can't be changed from
   * here; and changing it from MonitoringStack would replace the topic's default policy with one
   * that only lets EventBridge in.
   */
  private addFindingAlert(): void {
    const field = (path: string) => events.EventField.fromPath(path);
    const analyzerArn = this.analyzer.attrArn;

    new events.Rule(this, 'AccessAnalyzerFindingsRule', {
      ruleName: ACCESS_ANALYZER_FINDINGS_RULE_NAME,
      description: `ACTIVE findings of the ${EXTERNAL_ACCESS_ANALYZER_NAME} IAM Access Analyzer → ${ALERTS_TOPIC_NAME} (ADR-0054)`,
      eventPattern: {
        source: ['aws.access-analyzer'],
        detailType: ['Access Analyzer Finding'],
        resources: [analyzerArn],
        detail: { status: ['ACTIVE'] },
      },
      targets: [
        new targets.SnsTopic(importAlertsTopic(this), {
          authorizeUsingRole: true,
          message: events.RuleTargetInput.fromObject({
            alert: `IAM Access Analyzer (${EXTERNAL_ACCESS_ANALYZER_NAME}): a resource is reachable from outside the account. Fix it, or archive it with a rule in SecurityStack if it is intended (ADR-0054).`,
            resourceType: field('$.detail.resourceType'),
            resource: field('$.detail.resource'),
            principal: field('$.detail.principal'),
            action: field('$.detail.action'),
            condition: field('$.detail.condition'),
            isPublic: field('$.detail.isPublic'),
            findingId: field('$.detail.id'),
            details: `aws accessanalyzer get-finding-v2 --region ${field('$.region')} --analyzer-arn ${analyzerArn} --id ${field('$.detail.id')}`,
          }),
        }),
      ],
    });
  }
}
