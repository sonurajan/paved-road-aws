import * as fs from 'fs';
import * as path from 'path';
import { CfnResource, Duration, Stack, StackProps, Stage, StageProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as codedeploy from 'aws-cdk-lib/aws-codedeploy';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { EnvName, ORG } from '../config';
import { AppStageContext } from '../platform/paved-road-pipeline';

export interface LambdaArtifactManifest {
  readonly bucket: string; // signed artifacts bucket in the Artifacts account
  readonly key: string; // signed zip written by the Signer job
  readonly objectVersion: string;
  readonly commit: string;
  readonly sbomUri: string;
}

export const LAMBDA_CANARY_DEFAULTS = {
  config: codedeploy.LambdaDeploymentConfig.CANARY_10PERCENT_5MINUTES,
  maxErrorRatePercent: 0.5,
  maxThrottles: 0,
  maxP99DurationMs: 800,
} as const;

export interface LambdaCanaryFunctionProps extends StackProps {
  readonly service: string;
  readonly envName: EnvName;
  readonly manifest: LambdaArtifactManifest;
}

/**
 * Lambda with enforced code signing and CodeDeploy alias traffic shifting:
 * 10% of invocations go to the new version for 5 minutes, then 100%.
 * Any alarm in ALARM state, or a failed pre-traffic hook, rolls the alias back.
 */
export class LambdaCanaryFunctionStack extends Stack {
  constructor(scope: Construct, id: string, props: LambdaCanaryFunctionProps) {
    super(scope, id, props);

    // The signing profile lives in the Artifacts account; workload accounts only trust its version ARN.
    const cfnCsc = new lambda.CfnCodeSigningConfig(this, 'CodeSigning', {
      allowedPublishers: { signingProfileVersionArns: [`${ORG.signerProfileArn}/v1abc2def3`] },
      // Enforce: Lambda rejects any package not signed by the trusted profile.
      codeSigningPolicies: { untrustedArtifactOnDeployment: 'Enforce' },
      description: 'Acme paved road: release-signed code only',
    });
    const codeSigning = lambda.CodeSigningConfig.fromCodeSigningConfigArn(this, 'CodeSigningRef', cfnCsc.attrCodeSigningConfigArn);

    const bucket = s3.Bucket.fromBucketName(this, 'Artifacts', props.manifest.bucket);
    const fn = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromBucketV2(bucket, props.manifest.key, { objectVersion: props.manifest.objectVersion }),
      codeSigningConfig: codeSigning,
      memorySize: 512,
      timeout: Duration.seconds(10),
      tracing: lambda.Tracing.ACTIVE,
      environment: { GIT_COMMIT: props.manifest.commit },
    });
    const alias = new lambda.Alias(this, 'Live', { aliasName: 'live', version: fn.currentVersion });

    const period = Duration.minutes(1);
    const errorRate = new cloudwatch.Alarm(this, 'ErrorRate', {
      alarmName: `${props.service}-${props.envName}-error-rate`,
      metric: new cloudwatch.MathExpression({
        expression: 'IF(inv > 20, 100 * err / inv, 0)',
        usingMetrics: { err: alias.metricErrors({ period }), inv: alias.metricInvocations({ period }) },
        period,
      }),
      threshold: LAMBDA_CANARY_DEFAULTS.maxErrorRatePercent,
      evaluationPeriods: 2, datapointsToAlarm: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    const throttles = new cloudwatch.Alarm(this, 'Throttles', {
      alarmName: `${props.service}-${props.envName}-throttles`,
      metric: alias.metricThrottles({ period }),
      threshold: LAMBDA_CANARY_DEFAULTS.maxThrottles,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    const latency = new cloudwatch.Alarm(this, 'P99Duration', {
      alarmName: `${props.service}-${props.envName}-p99-duration`,
      metric: alias.metricDuration({ period, statistic: 'p99' }),
      threshold: LAMBDA_CANARY_DEFAULTS.maxP99DurationMs,
      evaluationPeriods: 3, datapointsToAlarm: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const preTraffic = new lambda.Function(this, 'PreTrafficHook', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'lambda_pre_traffic.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', '..', 'lambda', 'hooks')),
      timeout: Duration.minutes(2),
      environment: { TARGET_FUNCTION: fn.functionName, TARGET_VERSION: fn.currentVersion.version },
    });
    fn.grantInvoke(preTraffic);
    (preTraffic.node.defaultChild as CfnResource).addMetadata('acme:signing-exempt', 'platform-owned deployment hook from the pinned paved-road library');

    new codedeploy.LambdaDeploymentGroup(this, 'Canary', {
      alias,
      deploymentConfig: props.envName === 'prod' ? LAMBDA_CANARY_DEFAULTS.config : codedeploy.LambdaDeploymentConfig.ALL_AT_ONCE,
      alarms: [errorRate, throttles, latency],
      preHook: preTraffic,
      autoRollback: { failedDeployment: true, deploymentInAlarm: true, stoppedDeployment: true },
    });

    // Evidence: the deployed package must come from the platform's signed-artifacts bucket.
    if (!props.manifest.bucket.startsWith('acme-signed-artifacts-')) {
      throw new Error(`Lambda package must come from the signed artifacts bucket, got ${props.manifest.bucket}`);
    }
  }
}

export class LambdaServiceStage extends Stage {
  constructor(scope: Construct, id: string, props: StageProps & { service: string; ctx: AppStageContext }) {
    super(scope, id, props);
    const manifest = JSON.parse(fs.readFileSync(path.resolve(props.ctx.artifactManifestPath), 'utf8')) as LambdaArtifactManifest;
    new LambdaCanaryFunctionStack(this, 'Function', { service: props.service, envName: props.ctx.envName, manifest });
  }
}
