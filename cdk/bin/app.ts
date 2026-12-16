#!/usr/bin/env node
/**
 * Reference app: three teams on the paved road, one per compute type.
 * `npx cdk synth` works offline: no AWS credentials or lookups are needed.
 * In a real team repo the manifest comes from BuildAndAttest; locally we use samples.
 */
import { App } from 'aws-cdk-lib';
import * as pipelines from 'aws-cdk-lib/pipelines';
import { TEAMS } from '../lib/config';
import { EcsServiceStage } from '../lib/blueprints/ecs-canary-service';
import { LambdaServiceStage } from '../lib/blueprints/lambda-canary-function';
import { EksServiceStage, eksRolloutStep } from '../lib/blueprints/eks-rollout-service';
import { EvidenceStack } from '../lib/platform/evidence-stack';
import { PavedRoadPipeline } from '../lib/platform/paved-road-pipeline';

const app = new App();
const manifest = (name: string) => app.node.tryGetContext('artifactManifest') ?? `sample/${name}.manifest.json`;

new EvidenceStack(app, 'Platform-Evidence');

// ECS team: critical service, canary in prod, plus its own contract tests (extension point).
new PavedRoadPipeline(app, 'Orders-OrdersApi-Pipeline', {
  team: 'orders', service: 'orders-api', repository: 'acme-orders/orders-api', kind: 'ecs', critical: true,
  accounts: TEAMS.orders,
  appStage: (scope, id, env, ctx) => new EcsServiceStage(scope, id, { env, service: 'orders-api', ctx: { ...ctx, artifactManifestPath: manifest('orders-api') } }),
  extensions: {
    extraBuildChecks: (src) => [new pipelines.ShellStep('ContractTests', { input: src, commands: ['make contract-test'] })],
    postDeployTests: (envName, src) => [new pipelines.ShellStep(`Integration-${envName}`, { input: src, commands: [`make integration-test ENV=${envName}`] })],
  },
});

// Lambda team: signed zip + CodeDeploy canary.
new PavedRoadPipeline(app, 'Payments-PaymentsFn-Pipeline', {
  team: 'payments', service: 'payments-fn', repository: 'acme-payments/payments-fn', kind: 'lambda', critical: true,
  accounts: TEAMS.payments,
  appStage: (scope, id, env, ctx) => new LambdaServiceStage(scope, id, { env, service: 'payments-fn', ctx: { ...ctx, artifactManifestPath: manifest('payments-fn') } }),
});

// EKS team: Argo Rollouts canary applied by a pipeline step after the AWS-side stage.
new PavedRoadPipeline(app, 'Catalog-CatalogSvc-Pipeline', {
  team: 'catalog', service: 'catalog-svc', repository: 'acme-catalog/catalog-svc', kind: 'eks',
  accounts: TEAMS.catalog,
  appStage: (scope, id, env, ctx) => new EksServiceStage(scope, id, { env, service: 'catalog-svc', ctx: { ...ctx, artifactManifestPath: manifest('catalog-svc') } }),
  extensions: {
    postDeployTests: (envName, src) => [eksRolloutStep('catalog-svc', envName, TEAMS.catalog[envName], src)],
  },
});

app.synth();
