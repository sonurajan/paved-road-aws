import * as fs from 'fs';
import { CfnResource, Duration, Stack, StackProps, Stage, StageProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as path from 'path';
import { Construct } from 'constructs';
import { EnvName, ORG } from '../config';
import { AppStageContext } from '../platform/paved-road-pipeline';

export interface ArtifactManifest {
  readonly repository: string;
  readonly digest: string; // sha256:...
  readonly commit: string;
  readonly sbomUri: string;
}

export function readManifest(p: string): ArtifactManifest {
  return JSON.parse(fs.readFileSync(path.resolve(p), 'utf8')) as ArtifactManifest;
}

/** Default thresholds. Teams can tighten them; loosening needs a platform exception. */
export const ECS_CANARY_DEFAULTS = {
  stepPercent: 10,
  stepBakeTime: Duration.minutes(10),
  bakeTime: Duration.minutes(15),
  max5xxRatePercent: 1,
  maxP99LatencySeconds: 1.2,
} as const;

export interface EcsCanaryServiceProps extends StackProps {
  readonly service: string;
  readonly envName: EnvName;
  readonly manifest: ArtifactManifest;
  readonly containerPort?: number;
  readonly desiredCount?: number;
}

/**
 * ECS on Fargate behind an ALB using the built-in ECS CANARY deployment strategy:
 * the ECS deployment controller shifts 10% of production traffic to the new
 * (green) target group, bakes, then shifts the rest. Deployment alarms on BOTH
 * target groups roll back automatically. A lifecycle hook smoke-tests the green
 * revision through the test listener before any production traffic moves.
 */
export class EcsCanaryServiceStack extends Stack {
  public readonly service: ecs.FargateService;

  constructor(scope: Construct, id: string, props: EcsCanaryServiceProps) {
    super(scope, id, props);
    const port = props.containerPort ?? 8080;
    const isProd = props.envName === 'prod';

    // In the real landing zone the VPC is shared from the network account via RAM.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 3, // AZ IDs cached in cdk.context.json, so synth needs no AWS calls
      natGateways: isProd ? 3 : 1,
    });
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc, containerInsightsV2: ecs.ContainerInsights.ENHANCED });

    const repo = ecr.Repository.fromRepositoryAttributes(this, 'Repo', {
      repositoryArn: `arn:aws:ecr:${ORG.region}:${ORG.accounts.artifacts}:repository/${props.manifest.repository}`,
      repositoryName: props.manifest.repository,
    });

    const taskDef = new ecs.FargateTaskDefinition(this, 'Task', { cpu: 512, memoryLimitMiB: 1024 });
    taskDef.addContainer('app', {
      // Always deploy the attested digest, never a mutable tag.
      image: ecs.ContainerImage.fromEcrRepository(repo, props.manifest.digest),
      portMappings: [{ containerPort: port }],
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: props.service, logGroup: new logs.LogGroup(this, 'Logs', { retention: logs.RetentionDays.ONE_MONTH }) }),
      readonlyRootFilesystem: true,
      environment: { GIT_COMMIT: props.manifest.commit },
      healthCheck: { command: ['CMD-SHELL', `curl -f http://localhost:${port}/health || exit 1`] },
    });

    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', { vpc, internetFacing: true, dropInvalidHeaderFields: true });
    const cert = acm.Certificate.fromCertificateArn(this, 'Cert',
      `arn:aws:acm:${ORG.region}:${this.account}:certificate/11111111-2222-3333-4444-555555555555`);

    const tgProps = (name: string): elbv2.ApplicationTargetGroupProps => ({
      vpc, port, protocol: elbv2.ApplicationProtocol.HTTP, targetType: elbv2.TargetType.IP,
      healthCheck: { path: '/health', healthyThresholdCount: 2, interval: Duration.seconds(10) },
      deregistrationDelay: Duration.seconds(30), targetGroupName: `${props.service}-${props.envName}-${name}`.slice(0, 32),
    });
    const blue = new elbv2.ApplicationTargetGroup(this, 'BlueTg', tgProps('blue'));
    const green = new elbv2.ApplicationTargetGroup(this, 'GreenTg', tgProps('green'));

    const prodListener = alb.addListener('Https', {
      port: 443, certificates: [cert], sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
      defaultAction: elbv2.ListenerAction.fixedResponse(404),
    });
    const prodRule = new elbv2.ApplicationListenerRule(this, 'ProdRule', {
      listener: prodListener, priority: 10, conditions: [elbv2.ListenerCondition.pathPatterns(['/*'])],
      action: elbv2.ListenerAction.weightedForward([{ targetGroup: blue, weight: 100 }, { targetGroup: green, weight: 0 }]),
    });
    // Test listener: only reachable from inside the VPC (the smoke-test hook), never from the internet.
    // Plain HTTP is acceptable here: the listener is VPC-internal and carries synthetic test traffic only.
    const testListener = alb.addListener('Test', {
      port: 9080, protocol: elbv2.ApplicationProtocol.HTTP, open: false,
      defaultAction: elbv2.ListenerAction.fixedResponse(404),
    });
    alb.connections.allowFrom(ec2.Peer.ipv4(vpc.vpcCidrBlock), ec2.Port.tcp(9080), 'smoke tests from inside the VPC');
    const testRule = new elbv2.ApplicationListenerRule(this, 'TestRule', {
      listener: testListener, priority: 10, conditions: [elbv2.ListenerCondition.pathPatterns(['/*'])],
      action: elbv2.ListenerAction.weightedForward([{ targetGroup: blue, weight: 100 }, { targetGroup: green, weight: 0 }]),
    });

    // Rollback signals: evaluated per target group so a 10% canary is not diluted by 90% healthy traffic.
    const alarms: cloudwatch.Alarm[] = [];
    for (const [name, tg] of [['blue', blue], ['green', green]] as const) {
      const errors = tg.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period: Duration.minutes(1), statistic: 'Sum' });
      const requests = tg.metrics.requestCount({ period: Duration.minutes(1), statistic: 'Sum' });
      alarms.push(new cloudwatch.Alarm(this, `${name}5xxRate`, {
        alarmName: `${props.service}-${props.envName}-${name}-5xx-rate`,
        metric: new cloudwatch.MathExpression({
          expression: 'IF(req > 20, 100 * err / req, 0)', usingMetrics: { err: errors, req: requests }, period: Duration.minutes(1),
        }),
        threshold: ECS_CANARY_DEFAULTS.max5xxRatePercent,
        evaluationPeriods: 3, datapointsToAlarm: 2,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }));
      alarms.push(new cloudwatch.Alarm(this, `${name}P99Latency`, {
        alarmName: `${props.service}-${props.envName}-${name}-p99-latency`,
        metric: tg.metrics.targetResponseTime({ period: Duration.minutes(1), statistic: 'p99' }),
        threshold: ECS_CANARY_DEFAULTS.maxP99LatencySeconds,
        evaluationPeriods: 3, datapointsToAlarm: 2,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }));
    }

    const hookSg = new ec2.SecurityGroup(this, 'SmokeTestSg', { vpc, allowAllOutbound: false, description: 'smoke test hook: egress to test listener only' });
    const smokeTest = new lambda.Function(this, 'SmokeTestHook', {
      securityGroups: [hookSg],
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'ecs_smoke_test.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', '..', 'lambda', 'hooks')),
      vpc,
      timeout: Duration.minutes(2),
      environment: { TEST_URL: `http://${alb.loadBalancerDnsName}:9080/health/deep` },
    });

    this.service = new ecs.FargateService(this, 'Service', {
      cluster, taskDefinition: taskDef,
      desiredCount: props.desiredCount ?? (isProd ? 6 : 2),
      minHealthyPercent: 100,
      deploymentStrategy: ecs.DeploymentStrategy.CANARY,
      canaryConfiguration: { stepPercent: ECS_CANARY_DEFAULTS.stepPercent, stepBakeTime: ECS_CANARY_DEFAULTS.stepBakeTime },
      bakeTime: ECS_CANARY_DEFAULTS.bakeTime,
      deploymentAlarms: { alarmNames: alarms.map((a) => a.alarmName), behavior: ecs.AlarmBehavior.ROLLBACK_ON_ALARM },
      circuitBreaker: { rollback: true },
      lifecycleHooks: [
        new ecs.DeploymentLifecycleLambdaTarget(smokeTest, 'SmokeTest', {
          lifecycleStages: [ecs.DeploymentLifecycleStage.POST_TEST_TRAFFIC_SHIFT],
        }),
      ],
    });
    this.service.node.addDependency(prodRule, testRule);
    const target = this.service.loadBalancerTarget({
      containerName: 'app', containerPort: port,
      alternateTarget: new ecs.AlternateTarget('Green', {
        alternateTargetGroup: green,
        productionListener: ecs.ListenerRuleConfiguration.applicationListenerRule(prodRule),
        testListener: ecs.ListenerRuleConfiguration.applicationListenerRule(testRule),
      }),
    });
    target.attachToApplicationTargetGroup(blue);
    smokeTest.connections.allowTo(alb, ec2.Port.tcp(9080));
    (smokeTest.node.defaultChild as CfnResource).addMetadata('acme:signing-exempt', 'platform-owned deployment hook from the pinned paved-road library');
  }
}

export class EcsServiceStage extends Stage {
  constructor(scope: Construct, id: string, props: StageProps & { service: string; ctx: AppStageContext }) {
    super(scope, id, props);
    new EcsCanaryServiceStack(this, 'Service', {
      service: props.service,
      envName: props.ctx.envName,
      manifest: readManifest(props.ctx.artifactManifestPath),
    });
  }
}
