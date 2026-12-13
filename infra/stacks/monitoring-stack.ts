import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as notifications from 'aws-cdk-lib/aws-notifications';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as synthetics from 'aws-cdk-lib/aws-synthetics';
import { Construct } from 'constructs';
import { CANARY_RUNTIME, canaryCode } from '../constructs/canary-code';
import { ALERTS_TOPIC_NAME } from '../constructs/context-dlq';

export interface MonitoringStackProps extends cdk.StackProps {
  /** E-mail subscribed to duckstore-alerts. Optional so synth/deploy of other stacks never blocks on it. */
  readonly alertsEmail?: string;
  /**
   * The storefront the duckstore-storefront canary checks (e.g. https://duckstore.dev.keveenmenezes.com).
   * Optional so a stack without a deployed storefront still synthesizes; no canary is created then.
   */
  readonly storefrontUrl?: string;
  /**
   * The AWS Console Mobile Application device that gets the canary's alarms as push notifications
   * (arn:aws:consoleapp::<account>:device/...). Optional: the device exists only after push is
   * enabled in the app, and without it the alarms still reach duckstore-alerts.
   */
  readonly alertsMobileDeviceArn?: string;
}

const STOREFRONT_CANARY_NAME = 'duckstore-storefront';
const FAILED_ALARM_NAME = `${STOREFRONT_CANARY_NAME}-failed`;
const NOT_RUNNING_ALARM_NAME = `${STOREFRONT_CANARY_NAME}-not-running`;

/**
 * Shared alerting: the duckstore-alerts SNS topic every CloudWatch alarm
 * (per-context DLQ alarms, product-images DLQ alarm) publishes to. Other stacks
 * import the topic by its fixed name (importAlertsTopic), so this stack must be
 * deployed before them — same convention as duckstore-event-bus.
 *
 * Also the storefront's synthetic check (ADR-0022 §5): a CloudWatch Synthetics canary
 * that opens the home and a product page four times each weekday and fails when the page's
 * price or stock disagrees with the live catalog, alarmed into the same topic and, as a push,
 * to the AWS Console Mobile Application.
 */
export class MonitoringStack extends cdk.Stack {
  public readonly alertsTopic: sns.Topic;

  constructor(scope: Construct, id: string, props: MonitoringStackProps = {}) {
    super(scope, id, props);

    this.alertsTopic = new sns.Topic(this, 'AlertsTopic', {
      topicName: ALERTS_TOPIC_NAME,
    });

    if (props.alertsEmail) {
      // The subscription stays pending until the address confirms it (SNS e-mail opt-in).
      this.alertsTopic.addSubscription(new subscriptions.EmailSubscription(props.alertsEmail));
    } else {
      cdk.Annotations.of(this).addWarningV2(
        'duckstore:monitoring:no-alerts-email',
        'duckstore-alerts has no e-mail subscription — pass -c alertsEmail=<address> or set ALERTS_EMAIL to receive alarm notifications.',
      );
    }

    if (props.storefrontUrl) {
      this.addStorefrontCanary(props.storefrontUrl);
      this.addAlarmPush(props.alertsMobileDeviceArn);
    }
  }

  private addStorefrontCanary(storefrontUrl: string): void {
    // Screenshots, HAR and logs of each run. Nobody reads them after a few days, so they
    // expire; DESTROY + autoDeleteObjects like the stack's other buckets (ManagementStack,
    // ProductImagesStack).
    const artifactsBucket = new s3.Bucket(this, 'StorefrontCanaryArtifacts', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [{ expiration: cdk.Duration.days(7) }],
    });

    const canary = new synthetics.Canary(this, 'StorefrontCanary', {
      canaryName: STOREFRONT_CANARY_NAME,
      runtime: CANARY_RUNTIME,
      test: synthetics.Test.custom({ handler: 'index.handler', code: canaryCode('storefront') }),
      environmentVariables: { SITE_URL: storefrontUrl },
      // 08:00, 12:00, 16:00 and 20:00 in Brasília (UTC-3, no DST), Monday to Friday: at most
      // 92 runs a month, inside the 100 free ones.
      schedule: synthetics.Schedule.cron({ minute: '0', hour: '11-23/4', weekDay: 'MON-FRI' }),
      timeout: cdk.Duration.minutes(2),
      artifactsBucketLocation: { bucket: artifactsBucket },
      successRetentionPeriod: cdk.Duration.days(7),
      failureRetentionPeriod: cdk.Duration.days(14),
      provisionedResourceCleanup: true,
    });

    // One failed run is enough: the canary already reloads a stale page once before failing.
    // A period without a run (nights, weekends) is not a failure.
    const alarm = new cloudwatch.Alarm(this, 'StorefrontCanaryAlarm', {
      alarmName: FAILED_ALARM_NAME,
      alarmDescription: `The ${STOREFRONT_CANARY_NAME} canary failed: the storefront home or a product page is down, or a product page shows a stale price or stock (${storefrontUrl}).`,
      metric: canary.metricSuccessPercent({ period: cdk.Duration.hours(4), statistic: 'Minimum' }),
      threshold: 100,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertsTopic));

    // The failure alarm can't see a canary that stopped running (stopped, ERROR after a failed
    // update, a deprecated runtime): it simply gets no data. The longest normal gap is a weekend
    // (Friday 20:00 to Monday 08:00 BRT, two days without a run), so four days without one means
    // the canary is not checking the storefront any more.
    // Created with no history, it goes to ALARM on the stack's first deploy and stays there until
    // the first scheduled run publishes; it notifies on OK too, so whoever got that alert sees it
    // cleared.
    const notRunningAlarm = new cloudwatch.Alarm(this, 'StorefrontCanaryNotRunningAlarm', {
      alarmName: NOT_RUNNING_ALARM_NAME,
      alarmDescription: `The ${STOREFRONT_CANARY_NAME} canary has not run for 4 days: the storefront (${storefrontUrl}) is not being checked. See its state in the CloudWatch Synthetics console.`,
      metric: canary.metricSuccessPercent({ period: cdk.Duration.days(1), statistic: 'SampleCount' }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 4,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    notRunningAlarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertsTopic));
    notRunningAlarm.addOkAction(new cloudwatchActions.SnsAction(this.alertsTopic));
  }

  /**
   * The canary's alarms as push notifications on the AWS Console Mobile Application, through AWS
   * User Notifications (free): the same transitions the duckstore-alerts e-mail gets — ALARM for
   * both alarms, and OK for -not-running. The app's device joins as a channel when its ARN is
   * passed; picking this configuration in the app's Notifications tab works too.
   */
  private addAlarmPush(mobileDeviceArn: string | undefined): void {
    // A notification configuration needs a hub in the Region its events come from. The account
    // had none, so this stack owns it. A hub is one per Region and account-wide: deploy this stack
    // before creating any notification in the console or the mobile app (a hub registered there
    // first makes this create fail and the deploy roll back), and keep console-made
    // configurations out of this account, since deleting the stack deregisters the hub.
    const hub = new notifications.CfnNotificationHub(this, 'NotificationHub', { region: this.region });

    const config = new notifications.CfnNotificationConfiguration(this, 'StorefrontAlarmPush', {
      name: `${STOREFRONT_CANARY_NAME}-alarms`,
      description: `${STOREFRONT_CANARY_NAME} canary alarms`,
      aggregationDuration: 'NONE',
    });
    config.node.addDependency(hub);

    const rules: Record<string, { alarmName: string; states: string[] }> = {
      StorefrontFailedPush: { alarmName: FAILED_ALARM_NAME, states: ['ALARM'] },
      StorefrontNotRunningPush: { alarmName: NOT_RUNNING_ALARM_NAME, states: ['ALARM', 'OK'] },
    };
    for (const [id, { alarmName, states }] of Object.entries(rules)) {
      new notifications.CfnEventRule(this, id, {
        notificationConfigurationArn: config.attrArn,
        source: 'aws.cloudwatch',
        eventType: 'CloudWatch Alarm State Change',
        regions: [this.region],
        eventPattern: JSON.stringify({ detail: { alarmName: [alarmName], state: { value: states } } }),
      });
    }

    if (mobileDeviceArn) {
      new notifications.CfnChannelAssociation(this, 'StorefrontAlarmPushDevice', {
        arn: mobileDeviceArn,
        notificationConfigurationArn: config.attrArn,
      });
    } else {
      cdk.Annotations.of(this).addInfo(
        `${STOREFRONT_CANARY_NAME}-alarms has no mobile device — pass -c alertsMobileDeviceArn=<arn> or set ALERTS_MOBILE_DEVICE_ARN, or pick it in the AWS Console Mobile Application.`,
      );
    }
  }
}
