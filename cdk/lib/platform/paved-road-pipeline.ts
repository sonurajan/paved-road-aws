import { Stack, StackProps, Stage, Tags } from 'aws-cdk-lib';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as pipelines from 'aws-cdk-lib/pipelines';
import { Construct } from 'constructs';
import { EnvName, ORG, TeamAccounts } from '../config';
import { GATE_VERSION, buildAndAttestStep, iacPolicyStep, prodApprovalSteps } from './gates';

export type WorkloadKind = 'ecs' | 'lambda' | 'eks';

/** What a team's application stage receives from the platform. */
export interface AppStageContext {
  readonly envName: EnvName;
  readonly artifactManifestPath: string;
}

/**
 * Team extension points. Everything here is additive: a team can add steps
 * but cannot remove or reorder the mandatory gates.
 */
export interface PavedRoadExtensions {
  /** Extra checks that run right after BuildAndAttest (e.g. contract tests, lint). */
  readonly extraBuildChecks?: (source: pipelines.IFileSetProducer) => pipelines.Step[];
  /** Tests after deployment to an environment (integration, e2e, performance). */
  readonly postDeployTests?: (envName: EnvName, source: pipelines.IFileSetProducer) => pipelines.Step[];
  /** Extra non-production environments (e.g. a performance environment) inserted before staging. */
  readonly extraNonProdEnvs?: { name: string; account: string }[];
}

export interface PavedRoadPipelineProps extends StackProps {
  readonly team: string;
  readonly service: string;
  /** owner/repo on the connected source host. */
  readonly repository: string;
  readonly branch?: string;
  readonly kind: WorkloadKind;
  readonly accounts: TeamAccounts;
  /** Factory for the team-owned application stage. Teams own everything in here. */
  readonly appStage: (scope: Construct, id: string, env: { account: string; region: string }, ctx: AppStageContext) => Stage;
  readonly extensions?: PavedRoadExtensions;
  /** Critical services must use progressive delivery in prod (enforced by synth-time check). */
  readonly critical?: boolean;
}

/**
 * Paved-road pipeline: CodePipeline V2 + CodeBuild, hosted in the Delivery account,
 * deploying cross-account through CDK bootstrap roles that are trusted only by this
 * account and constrained by SCPs.
 *
 * Fixed stage order:
 *   Source -> BuildAndAttest -> Synth -> IaCPolicyGate + [team checks]
 *   -> Dev -> [team tests] -> Staging -> [team tests] -> ProdApproval + SoD -> Prod (progressive)
 */
export class PavedRoadPipeline extends Stack {
  public readonly pipeline: pipelines.CodePipeline;

  constructor(scope: Construct, id: string, props: PavedRoadPipelineProps) {
    super(scope, id, { ...props, env: { account: ORG.accounts.delivery, region: ORG.region } });

    const source = pipelines.CodePipelineSource.connection(props.repository, props.branch ?? 'main', {
      connectionArn: ORG.sourceConnectionArn,
    });

    const attest = buildAndAttestStep(source, props.kind === 'lambda' ? 'lambda-zip' : 'container');
    const extraChecks = props.extensions?.extraBuildChecks?.(source) ?? [];

    const synth = new pipelines.ShellStep('Synth', {
      input: attest,
      commands: [
        'cd cdk',
        'npm ci',
        'npx cdk synth -c artifactManifest=../artifact-manifest.json',
      ],
      primaryOutputDirectory: 'cdk/cdk.out',
    });

    this.pipeline = new pipelines.CodePipeline(this, 'Pipeline', {
      pipelineName: `${props.team}-${props.service}`,
      pipelineType: codepipeline.PipelineType.V2,
      synth,
      crossAccountKeys: true,
      enableKeyRotation: true,
      selfMutation: true,
      publishAssetsInParallel: false,
    });

    const ctx = (envName: EnvName): AppStageContext => ({ envName, artifactManifestPath: '../artifact-manifest.json' });
    const env = (account: string) => ({ account, region: ORG.region });
    const tests = (e: EnvName) => props.extensions?.postDeployTests?.(e, source) ?? [];

    const dev = props.appStage(this, 'Dev', env(props.accounts.dev), ctx('dev'));
    this.pipeline.addStage(dev, {
      pre: [iacPolicyStep(synth), ...extraChecks],
      post: tests('dev'),
    });

    for (const extra of props.extensions?.extraNonProdEnvs ?? []) {
      this.pipeline.addStage(props.appStage(this, extra.name, env(extra.account), ctx('dev')));
    }

    const staging = props.appStage(this, 'Staging', env(props.accounts.staging), ctx('staging'));
    this.pipeline.addStage(staging, { post: tests('staging') });

    const prod = props.appStage(this, 'Prod', env(props.accounts.prod), ctx('prod'));
    this.pipeline.addStage(prod, { pre: prodApprovalSteps(`${props.team}/${props.service}`, source) });

    Tags.of(this).add('acme:team', props.team);
    Tags.of(this).add('acme:service', props.service);
    Tags.of(this).add('acme:paved-road-version', GATE_VERSION);
    Tags.of(this).add('acme:critical', String(props.critical ?? false));
  }
}
