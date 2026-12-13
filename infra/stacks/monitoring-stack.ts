import * as cdk from 'aws-cdk-lib';
import * as applicationsignals from 'aws-cdk-lib/aws-applicationsignals';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as notifications from 'aws-cdk-lib/aws-notifications';
import * as rum from 'aws-cdk-lib/aws-rum';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as synthetics from 'aws-cdk-lib/aws-synthetics';
import { Construct } from 'constructs';
import { CANARY_RUNTIME, canaryCode } from '../constructs/canary-code';
import { CHECKOUT_SAGA_FAILED_ALARM_NAME, CHECKOUT_SAGA_TIMED_OUT_ALARM_NAME } from '../constructs/checkout-saga';
import { ALERTS_TOPIC_NAME, DLQ_ALARM_SUFFIX } from '../constructs/context-dlq';
import { ANOMALY_MONITOR_NAME, CostGuardrails } from '../constructs/cost-guardrails';

export interface MonitoringStackProps extends cdk.StackProps {
  /**
   * The storefront the duckstore-storefront canary checks (e.g. https://duckstore.dev.keveenmenezes.com).
   * Optional so a stack without a deployed storefront still synthesizes; no canary, RUM app monitor,
   * SLO or burn-rate alarm is created then (the SPA reads the RUM export, so without it the SPA
   * would not deploy anyway).
   */
  readonly storefrontUrl?: string;
  /**
   * The AWS Console Mobile Application device that gets the alerts as push notifications
   * (arn:aws:consoleapp::<account>:device/...). Optional: the device exists only after push is
   * enabled in the app, and it can also join by picking the configuration in the app. Pass it only
   * where the device is not associated yet: in dev it was associated by hand, and a second
   * association of the same device fails the deploy.
   */
  readonly alertsMobileDeviceArn?: string;
  /** Monthly AWS Budget of the account, in USD (ADR-0055). Defaults to DEFAULT_MONTHLY_BUDGET_USD. */
  readonly monthlyCostBudgetUsd?: number;
  /** Smallest cost anomaly, in USD of total impact, that notifies (ADR-0055). Defaults to DEFAULT_ANOMALY_THRESHOLD_USD. */
  readonly costAnomalyThresholdUsd?: number;
}

const STOREFRONT_CANARY_NAME = 'duckstore-storefront';
const FAILED_ALARM_NAME = `${STOREFRONT_CANARY_NAME}-failed`;
const NOT_RUNNING_ALARM_NAME = `${STOREFRONT_CANARY_NAME}-not-running`;

/** CloudWatch RUM app monitor of the storefront (ADR-0022 §6). sst.config.ts reads its id by this export. */
const RUM_APP_MONITOR_NAME = 'duckstore-storefront';
export const RUM_APP_MONITOR_ID_EXPORT = 'DuckStoreMonitoringStack-RumAppMonitorId';

/** The checkout saga's Express state machine (infra/constructs/checkout-saga.ts, ADR-0050). */
const CHECKOUT_SAGA_NAME = 'checkout-saga';

/** Every SLO here is judged over the last 30 days. */
const SLO_INTERVAL_DAYS = 30;
const SLO_INTERVAL_MINUTES = SLO_INTERVAL_DAYS * 24 * 60;

/**
 * An SLO and the one burn-rate alarm watching it. `budgetPercent` of the error budget burnt within
 * `windowMinutes` raises the alarm; the threshold follows from the SLO console's own formula,
 * burn rate threshold = budget% × interval / window.
 */
interface SloAlarmSpec {
  readonly sloName: string;
  readonly windowMinutes: number;
  readonly budgetPercent: number;
  readonly description: string;
  /**
   * For a low-volume SLO: the bad requests in the window and how many must be seen before the burn
   * counts. On a day of a dozen requests one fault is already a burst of burn, and a single fault
   * has its own per-event alarm; with a guard, a composite alarm (burn AND enough faults) is the
   * one that notifies.
   */
  readonly minBad?: { readonly metric: cloudwatch.IMetric; readonly count: number };
}

/**
 * Shared alerting: the duckstore-alerts SNS topic every CloudWatch alarm
 * (per-context DLQ alarms, product-images DLQ alarm) publishes to. Other stacks
 * import the topic by its fixed name (importAlertsTopic), so this stack must be
 * deployed before them — same convention as duckstore-event-bus.
 *
 * Also the storefront's synthetic check (ADR-0022 §5): a CloudWatch Synthetics canary
 * that opens the home and a product page four times each weekday and fails when the page's
 * price or stock disagrees with the live catalog, alarmed into the same topic.
 *
 * And the account's cost guardrails (ADR-0055): a monthly AWS Budget, a Cost Anomaly Detection
 * monitor and estimated-charges alarms, notifying the same topic.
 *
 * The topic has no subscriber: a person hears of an alert as a push on the AWS Console Mobile
 * Application, through AWS User Notifications (ADR-0055 §5), which matches the events themselves —
 * alarm state changes, cost anomalies, Access Analyzer findings — not the topic's messages.
 */
export class MonitoringStack extends cdk.Stack {
  public readonly alertsTopic: sns.Topic;

  constructor(scope: Construct, id: string, props: MonitoringStackProps = {}) {
    super(scope, id, props);

    this.alertsTopic = new sns.Topic(this, 'AlertsTopic', {
      topicName: ALERTS_TOPIC_NAME,
    });

    // The first statement added to the topic creates an AWS::SNS::TopicPolicy, and that policy
    // replaces SNS's default one, which let any principal of the account publish. Every alarm that
    // targets duckstore-alerts (DLQ alarms in each context stack, the checkout saga's, the canary's,
    // the SLOs' and the estimated-charges ones) publishes as CloudWatch, so CloudWatch gets its own
    // statement; IAM principals of the account keep their access through their identity policies,
    // which covers the SecurityStack's Access Analyzer rule (it publishes through an IAM role).
    // CostGuardrails adds Budgets and Cost Anomaly Detection.
    this.alertsTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchAlarmsPublish',
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.alertsTopic.topicArn],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );

    const costGuardrails = new CostGuardrails(this, 'CostGuardrails', {
      alertsTopic: this.alertsTopic,
      monthlyBudgetUsd: props.monthlyCostBudgetUsd,
      anomalyThresholdUsd: props.costAnomalyThresholdUsd,
    });

    // The alarms whose ALARM and OK reach the phone. Alarms another construct composes (the SLOs'
    // burn and fault alarms behind a composite) stay off the list.
    const pushedAlarmNames = [
      CHECKOUT_SAGA_FAILED_ALARM_NAME,
      CHECKOUT_SAGA_TIMED_OUT_ALARM_NAME,
      ...costGuardrails.alarmNames,
    ];
    if (props.storefrontUrl) {
      const canary = this.addStorefrontCanary(props.storefrontUrl);
      this.addStorefrontRum(props.storefrontUrl);
      const sloAlarms = this.addServiceLevelObjectives(canary);
      pushedAlarmNames.unshift(FAILED_ALARM_NAME, NOT_RUNNING_ALARM_NAME, ...sloAlarms);
    }
    this.addAlertPush(props.alertsMobileDeviceArn, pushedAlarmNames, costGuardrails.anomalyThresholdUsd);
  }

  private addStorefrontCanary(storefrontUrl: string): synthetics.Canary {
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

    return canary;
  }

  /**
   * CloudWatch RUM for the storefront (ADR-0022 §6): what real browsers meet — JS errors, Web Vitals,
   * page load times and the calls to the BFF. The web client lives in the SPA
   * (shared/layout/rum-monitor.tsx), which gets this monitor's id through the export below.
   */
  private addStorefrontRum(storefrontUrl: string): void {
    const appMonitorArn = this.formatArn({
      service: 'rum',
      resource: 'appmonitor',
      resourceName: RUM_APP_MONITOR_NAME,
    });

    const appMonitor = new rum.CfnAppMonitor(this, 'StorefrontRum', {
      name: RUM_APP_MONITOR_NAME,
      domain: new URL(storefrontUrl).hostname,
      // The web client takes its settings from the SPA's own config (lib/observability/rum-config.ts,
      // where the PII rules are tested); these mirror it for the console.
      appMonitorConfiguration: {
        allowCookies: false,
        enableXRay: false,
        sessionSampleRate: 1,
        telemetries: ['errors', 'performance', 'http'],
      },
      // Events stay in RUM only: no copy in CloudWatch Logs, so nothing else to retain or pay for.
      cwLogEnabled: false,
      // Lets the browser send events unsigned, with no Cognito identity pool: an unauthenticated
      // pool would only hand the same public write right to anyone, through more moving parts.
      // RUM drops events for other domains than the one above.
      resourcePolicy: {
        policyDocument: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'StorefrontBrowsersPutEvents',
              Effect: 'Allow',
              Principal: '*',
              Action: 'rum:PutRumEvents',
              Resource: appMonitorArn,
            },
          ],
        }),
      },
    });

    // Read by sst.config.ts (aws.cloudformation.getExportOutput), not by another CDK stack, so no
    // Fn.importValue lock is created; deploy this stack before the SPA.
    new cdk.CfnOutput(this, 'RumAppMonitorId', {
      value: appMonitor.attrId,
      exportName: RUM_APP_MONITOR_ID_EXPORT,
      description: `Id of the ${RUM_APP_MONITOR_NAME} CloudWatch RUM app monitor (NEXT_PUBLIC_RUM_APP_MONITOR_ID of the SPA)`,
    });
  }

  /**
   * Availability objectives in CloudWatch Application Signals (ADR-0022 §6), each watched by one
   * burn-rate alarm into duckstore-alerts instead of one more per-event alarm. Both are
   * request-based on plain CloudWatch metrics, so no Application Signals instrumentation is needed;
   * CloudFormation creates the service-linked role on the first SLO.
   *
   * Returns the burn-rate alarm names, for the push notification rule.
   */
  private addServiceLevelObjectives(canary: synthetics.Canary): string[] {
    const rollingInterval = { rollingInterval: { duration: SLO_INTERVAL_DAYS, durationUnit: 'DAY' } };
    const metricStat = (namespace: string, metricName: string, dimension: { name: string; value: string }, stat: string) => ({
      metric: { namespace, metricName, dimensions: [dimension] },
      period: 60,
      stat,
    });

    // Storefront: the share of green canary runs. ~92 runs a month, so 95% leaves a budget of about
    // 4 failed runs; at 99% a single failure would breach it, and the SLO would be one more
    // per-event alarm.
    const canaryDimension = { name: 'CanaryName', value: canary.canaryName };
    const storefront = new applicationsignals.CfnServiceLevelObjective(this, 'StorefrontAvailabilitySlo', {
      name: 'storefront-availability',
      description: `Share of green ${STOREFRONT_CANARY_NAME} canary runs: home and a product page up, with live price and stock.`,
      requestBasedSli: {
        requestBasedSliMetric: {
          // Each run publishes SuccessPercent once, 100 or 0: its count is the runs, its sum / 100 the green ones.
          totalRequestCountMetric: [
            { id: 'runs', metricStat: metricStat('CloudWatchSynthetics', 'SuccessPercent', canaryDimension, 'SampleCount'), returnData: true },
          ],
          monitoredRequestCountMetric: {
            goodCountMetric: [
              { id: 'green', metricStat: metricStat('CloudWatchSynthetics', 'SuccessPercent', canaryDimension, 'Sum'), returnData: false },
              { id: 'good', expression: 'green / 100', returnData: true },
            ],
          },
        },
      },
      goal: { attainmentGoal: 95, interval: rollingInterval },
      // Runs are sparse (four a weekday), so the window is a week, the longest allowed: two failed
      // runs in it burn more than a quarter of the budget, one alone does not (the -failed alarm
      // already reports single failures).
      burnRateConfigurations: [{ lookBackWindowMinutes: 7 * 24 * 60 }],
    });
    // The canary's metrics only exist once it has run; ordering the SLO after it keeps the first
    // deploy from validating a metric the stack is still creating.
    storefront.node.addDependency(canary);

    // Checkout: the share of checkout-saga executions that did not fail or time out. Refusals
    // (price changed, invalid card, cart changed…) end SUCCEEDED (ADR-0050 §8), so only real faults
    // count against it.
    const sagaArn = this.formatArn({
      service: 'states',
      resource: 'stateMachine',
      resourceName: CHECKOUT_SAGA_NAME,
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    });
    const sagaDimension = {
      name: 'StateMachineArn',
      value: sagaArn,
    };
    new applicationsignals.CfnServiceLevelObjective(this, 'CheckoutReliabilitySlo', {
      name: 'checkout-saga-reliability',
      description: `Share of ${CHECKOUT_SAGA_NAME} executions that did not fail or time out (refusals succeed and count as good).`,
      requestBasedSli: {
        requestBasedSliMetric: {
          totalRequestCountMetric: [
            { id: 'started', metricStat: metricStat('AWS/States', 'ExecutionsStarted', sagaDimension, 'Sum'), returnData: true },
          ],
          monitoredRequestCountMetric: {
            badCountMetric: [
              { id: 'failed', metricStat: metricStat('AWS/States', 'ExecutionsFailed', sagaDimension, 'Sum'), returnData: false },
              { id: 'timedOut', metricStat: metricStat('AWS/States', 'ExecutionsTimedOut', sagaDimension, 'Sum'), returnData: false },
              { id: 'bad', expression: 'FILL(failed, 0) + FILL(timedOut, 0)', returnData: true },
            ],
          },
        },
      },
      goal: { attainmentGoal: 99, interval: rollingInterval },
      // A day: with dev's handful of checkouts, a shorter window turns one fault into an alarm the
      // per-execution checkout-saga-failed alarm already raises.
      burnRateConfigurations: [{ lookBackWindowMinutes: 24 * 60 }],
    });

    return [
      this.addBurnRateAlarm({
        sloName: 'storefront-availability',
        windowMinutes: 7 * 24 * 60,
        budgetPercent: 25,
        description: `The storefront burnt over a quarter of its 30-day error budget in a week: two or more ${STOREFRONT_CANARY_NAME} runs failed in 7 days (SLO storefront-availability, 95%).`,
      }),
      this.addBurnRateAlarm({
        sloName: 'checkout-saga-reliability',
        windowMinutes: 24 * 60,
        budgetPercent: 10,
        description: `The checkout burnt over 10% of its 30-day error budget in a day: more than 3% of ${CHECKOUT_SAGA_NAME} executions, and at least two, failed or timed out (SLO checkout-saga-reliability, 99%).`,
        // Dev runs 1-15 checkouts a day, where one fault is over 3%: without this the burn alarm
        // would repeat checkout-saga-failed for every single fault.
        minBad: { metric: this.sagaFaults(sagaArn), count: 2 },
      }),
    ];
  }

  /** Failed plus timed-out executions of a state machine over the last day (the SLO's bad count). */
  private sagaFaults(stateMachineArn: string): cloudwatch.IMetric {
    const metric = (metricName: string) =>
      new cloudwatch.Metric({
        namespace: 'AWS/States',
        metricName,
        dimensionsMap: { StateMachineArn: stateMachineArn },
        statistic: 'Sum',
        period: cdk.Duration.days(1),
      });
    return new cloudwatch.MathExpression({
      expression: 'FILL(failed, 0) + FILL(timedOut, 0)',
      usingMetrics: { failed: metric('ExecutionsFailed'), timedOut: metric('ExecutionsTimedOut') },
      label: 'Failed or timed-out executions',
      period: cdk.Duration.days(1),
    });
  }

  /**
   * One alarm on the BurnRate metric Application Signals publishes for each look-back window of an
   * SLO (namespace AWS/ApplicationSignals, dimensions SloName and BurnRateWindowMinutes). The one
   * that notifies does so on OK too: a burn alarm can stay up for days, and the clear is news.
   *
   * Returns the name of the alarm that notifies: the burn-rate alarm itself, or with `minBad` the
   * composite `<slo>-budget-burn` (a new name, since an alarm name already deployed cannot be
   * reused by a composite in the same update).
   */
  private addBurnRateAlarm(spec: SloAlarmSpec): string {
    const alarmName = `${spec.sloName}-burn-rate`;
    const threshold = (spec.budgetPercent / 100) * (SLO_INTERVAL_MINUTES / spec.windowMinutes);
    const alarm = new cloudwatch.Alarm(this, `${spec.sloName}BurnRateAlarm`, {
      alarmName,
      alarmDescription: spec.description,
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ApplicationSignals',
        metricName: 'BurnRate',
        dimensionsMap: { SloName: spec.sloName, BurnRateWindowMinutes: String(spec.windowMinutes) },
        statistic: 'Maximum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: Math.round(threshold * 100) / 100,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    const notifying = spec.minBad ? this.addBurnGuard(spec, alarm) : alarm;
    notifying.addAlarmAction(new cloudwatchActions.SnsAction(this.alertsTopic));
    notifying.addOkAction(new cloudwatchActions.SnsAction(this.alertsTopic));
    return notifying.alarmName;
  }

  /** The burn alarm AND at least `minBad.count` bad requests in the window: the alarm that notifies. */
  private addBurnGuard(spec: SloAlarmSpec, burn: cloudwatch.Alarm): cloudwatch.CompositeAlarm {
    const minBad = spec.minBad!;
    const faults = new cloudwatch.Alarm(this, `${spec.sloName}FaultsAlarm`, {
      alarmName: `${spec.sloName}-faults`,
      alarmDescription: `At least ${minBad.count} bad requests of SLO ${spec.sloName} in its burn-rate window; no action of its own, it guards ${spec.sloName}-budget-burn.`,
      metric: minBad.metric,
      threshold: minBad.count,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    return new cloudwatch.CompositeAlarm(this, `${spec.sloName}BudgetBurnAlarm`, {
      compositeAlarmName: `${spec.sloName}-budget-burn`,
      alarmDescription: spec.description,
      alarmRule: cloudwatch.AlarmRule.allOf(
        cloudwatch.AlarmRule.fromAlarm(burn, cloudwatch.AlarmState.ALARM),
        cloudwatch.AlarmRule.fromAlarm(faults, cloudwatch.AlarmState.ALARM),
      ),
    });
  }

  /**
   * DuckStore's alerts as push notifications on the AWS Console Mobile Application, through AWS
   * User Notifications (free; ADR-0022 §5, ADR-0055 §5): every DLQ alarm, the checkout saga's, the
   * canary's, the SLOs' and the estimated-charges ones on ALARM and on OK, so the phone also hears
   * when one clears; every cost anomaly of at least the subscription's threshold; and every ACTIVE
   * IAM Access Analyzer finding (SecurityStack, ADR-0054). This is the only way an alert reaches a
   * person: duckstore-alerts has no subscriber.
   *
   * The configuration keeps the name and construct id it got for the canary: renaming the id would
   * replace it and drop the device associated with it.
   */
  private addAlertPush(mobileDeviceArn: string | undefined, alarmNames: string[], anomalyThresholdUsd: number): void {
    // A notification configuration needs a notification hub in the Region its events come from.
    // The hub is account setup, not part of this stack: one per Region, account-wide, and AWS
    // refuses to deregister the last active one, so a stack owning it could never delete or roll
    // it back (the first deploy did exactly that and left it registered). Register it once per
    // account: aws notifications register-notification-hub --notification-hub-region <region>.
    const config = new notifications.CfnNotificationConfiguration(this, 'StorefrontAlarmPush', {
      name: `${STOREFRONT_CANARY_NAME}-alarms`,
      description: 'DuckStore alerts: alarms, cost anomalies and Access Analyzer findings',
      aggregationDuration: 'NONE',
    });

    // One rule per source and event type: User Notifications identifies a rule by configuration,
    // source and event type, so a second aws.cloudwatch rule in this configuration collides with
    // the first. The DLQ alarms live in each context's stack, so they match by suffix.
    new notifications.CfnEventRule(this, 'StorefrontAlarmsPush', {
      notificationConfigurationArn: config.attrArn,
      source: 'aws.cloudwatch',
      eventType: 'CloudWatch Alarm State Change',
      regions: [this.region],
      eventPattern: JSON.stringify({
        detail: {
          alarmName: [...alarmNames, { suffix: DLQ_ALARM_SUFFIX }],
          state: { value: ['ALARM', 'OK'] },
        },
      }),
    });

    // Cost Anomaly Detection publishes its events in us-east-1, its home Region. The anomaly
    // subscription's threshold applies to its SNS message, not to the event, so the rule repeats it.
    new notifications.CfnEventRule(this, 'CostAnomalyPush', {
      notificationConfigurationArn: config.attrArn,
      source: 'aws.ce',
      eventType: 'Anomaly Detected',
      regions: ['us-east-1'],
      eventPattern: JSON.stringify({
        detail: {
          monitorName: [ANOMALY_MONITOR_NAME],
          impact: { totalImpact: [{ numeric: ['>=', anomalyThresholdUsd] }] },
        },
      }),
    });

    // The same findings SecurityStack's duckstore-access-analyzer-findings rule sends to
    // duckstore-alerts: ACTIVE ones, so an archived finding never notifies.
    new notifications.CfnEventRule(this, 'AccessAnalyzerFindingPush', {
      notificationConfigurationArn: config.attrArn,
      source: 'aws.access-analyzer',
      eventType: 'Access Analyzer Finding',
      regions: [this.region],
      eventPattern: JSON.stringify({ detail: { status: ['ACTIVE'] } }),
    });

    if (mobileDeviceArn) {
      new notifications.CfnChannelAssociation(this, 'StorefrontAlarmPushDevice', {
        arn: mobileDeviceArn,
        notificationConfigurationArn: config.attrArn,
      });
    } else {
      cdk.Annotations.of(this).addInfo(
        `${STOREFRONT_CANARY_NAME}-alarms has no mobile device from this stack — pass -c alertsMobileDeviceArn=<arn> or set ALERTS_MOBILE_DEVICE_ARN where the device is not associated yet, or pick the configuration in the AWS Console Mobile Application.`,
      );
    }
  }
}
