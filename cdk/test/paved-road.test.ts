import { App, Stage } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { EcsCanaryServiceStack, readManifest } from '../lib/blueprints/ecs-canary-service';
import { LambdaCanaryFunctionStack } from '../lib/blueprints/lambda-canary-function';
import { PavedRoadPipeline } from '../lib/platform/paved-road-pipeline';
import { EvidenceStack } from '../lib/platform/evidence-stack';
import { TEAMS } from '../lib/config';
import * as fs from 'fs';

const env = { account: '400000000003', region: 'ap-southeast-1' };

function appWithContext(): App {
  return new App({ context: JSON.parse(fs.readFileSync('cdk.context.json', 'utf8')) });
}

describe('ECS canary blueprint', () => {
  const app = appWithContext();
  const stack = new EcsCanaryServiceStack(app, 'Ecs', { env, service: 'orders-api', envName: 'prod', manifest: readManifest('sample/orders-api.manifest.json') });
  const t = Template.fromStack(stack);

  test('uses built-in CANARY strategy with alarm rollback and circuit breaker', () => {
    t.hasResourceProperties('AWS::ECS::Service', {
      DeploymentConfiguration: Match.objectLike({
        Strategy: 'CANARY',
        CanaryConfiguration: { CanaryPercent: 10, CanaryBakeTimeInMinutes: 10 },
        Alarms: Match.objectLike({ Enable: true, Rollback: true }),
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      }),
    });
  });

  test('deploys an immutable digest from the shared registry', () => {
    const json = JSON.stringify(t.toJSON());
    expect(json).toContain('@sha256:');
    expect(json).toContain('222222222222.dkr.ecr');
  });

  test('alarms exist for both target groups (canary is not diluted)', () => {
    t.resourceCountIs('AWS::CloudWatch::Alarm', 4);
  });

  test('test listener is not open to the internet', () => {
    t.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', { Port: 9080 });
    const sgs = t.findResources('AWS::EC2::SecurityGroup');
    const open9080 = JSON.stringify(sgs).match(/"CidrIp":"0\.0\.0\.0\/0"[^}]*"FromPort":9080/);
    expect(open9080).toBeNull();
  });
});

describe('Lambda canary blueprint', () => {
  const app = new App();
  const manifest = JSON.parse(fs.readFileSync('sample/payments-fn.manifest.json', 'utf8'));
  const t = Template.fromStack(new LambdaCanaryFunctionStack(app, 'Fn', { env, service: 'payments-fn', envName: 'prod', manifest }));

  test('enforces code signing from the Artifacts account profile', () => {
    t.hasResourceProperties('AWS::Lambda::CodeSigningConfig', {
      CodeSigningPolicies: { UntrustedArtifactOnDeployment: 'Enforce' },
      AllowedPublishers: { SigningProfileVersionArns: [Match.stringLikeRegexp('^arn:aws:signer:ap-southeast-1:222222222222:')] },
    });
  });

  test('prod uses CodeDeploy canary with alarm-driven rollback', () => {
    t.hasResourceProperties('AWS::CodeDeploy::DeploymentGroup', {
      DeploymentConfigName: 'CodeDeployDefault.LambdaCanary10Percent5Minutes',
      AutoRollbackConfiguration: Match.objectLike({ Enabled: true, Events: Match.arrayWith(['DEPLOYMENT_STOP_ON_ALARM']) }),
    });
  });

  test('rejects packages from outside the signed artifacts bucket', () => {
    expect(() => new LambdaCanaryFunctionStack(new App(), 'Bad', { env, service: 'x', envName: 'prod', manifest: { ...manifest, bucket: 'random-bucket' } }))
      .toThrow(/signed artifacts bucket/);
  });
});

describe('Paved-road pipeline', () => {
  const app = appWithContext();
  const pipe = new PavedRoadPipeline(app, 'Pipe', {
    team: 'orders', service: 'orders-api', repository: 'acme-orders/orders-api', kind: 'ecs', critical: true,
    accounts: TEAMS.orders,
    appStage: (scope, id, e) => {
      const s = new Stage(scope, id, { env: e });
      new EcsCanaryServiceStack(s, 'Svc', { service: 'orders-api', envName: 'prod', manifest: readManifest('sample/orders-api.manifest.json') });
      return s;
    },
  });
  const t = Template.fromStack(pipe);

  test('is a V2 pipeline in the Delivery account with mandatory stages in order', () => {
    expect(pipe.account).toBe('111111111111');
    const pipelines = t.findResources('AWS::CodePipeline::Pipeline');
    const [p] = Object.values(pipelines) as any[];
    expect(p.Properties.PipelineType).toBe('V2');
    const names: string[] = p.Properties.Stages.map((s: any) => s.Name);
    expect(names.indexOf('Build')).toBeLessThan(names.indexOf('Dev'));
    expect(names.indexOf('Dev')).toBeLessThan(names.indexOf('Staging'));
    expect(names.indexOf('Staging')).toBeLessThan(names.indexOf('Prod'));
    const prodActions = p.Properties.Stages.find((s: any) => s.Name === 'Prod').Actions.map((a: any) => a.Name);
    expect(prodActions).toEqual(expect.arrayContaining(['ProdApproval', 'SeparationOfDutiesCheck']));
    const devActions = p.Properties.Stages.find((s: any) => s.Name === 'Dev').Actions.map((a: any) => a.Name);
    expect(devActions).toContain('IaCPolicyGate');
  });
});

describe('Evidence store', () => {
  test('bucket uses Object Lock in compliance mode', () => {
    const t = Template.fromStack(new EvidenceStack(new App(), 'Ev'));
    t.hasResourceProperties('AWS::S3::Bucket', {
      ObjectLockEnabled: true,
      ObjectLockConfiguration: Match.objectLike({ Rule: { DefaultRetention: Match.objectLike({ Mode: 'COMPLIANCE' }) } }),
    });
  });
});
