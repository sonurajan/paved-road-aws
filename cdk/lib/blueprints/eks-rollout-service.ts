import { Stack, StackProps, Stage, StageProps } from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as pipelines from 'aws-cdk-lib/pipelines';
import { Construct } from 'constructs';
import { EnvName } from '../config';
import { AppStageContext } from '../platform/paved-road-pipeline';

/**
 * EKS blueprint. EKS has no AWS-native traffic-shifting controller, so the
 * paved road standardises on Argo Rollouts (canary with a CloudWatch-backed
 * AnalysisTemplate). The team stage owns the AWS side (workload IAM via EKS Pod
 * Identity); the Kubernetes side is applied by a pipeline step that uses an EKS
 * access entry scoped to the team's namespace only.
 */
export class EksWorkloadStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps & { service: string; envName: EnvName; clusterName: string; namespace: string }) {
    super(scope, id, props);
    const workloadRole = new iam.Role(this, 'WorkloadRole', {
      assumedBy: new iam.ServicePrincipal('pods.eks.amazonaws.com'),
      description: `${props.service} pod identity (${props.envName})`,
    });
    workloadRole.assumeRolePolicy?.addStatements(new iam.PolicyStatement({
      actions: ['sts:TagSession'],
      principals: [new iam.ServicePrincipal('pods.eks.amazonaws.com')],
    }));
    new eks.CfnPodIdentityAssociation(this, 'PodIdentity', {
      clusterName: props.clusterName,
      namespace: props.namespace,
      serviceAccount: props.service,
      roleArn: workloadRole.roleArn,
    });
  }
}

export class EksServiceStage extends Stage {
  constructor(scope: Construct, id: string, props: StageProps & { service: string; ctx: AppStageContext }) {
    super(scope, id, props);
    new EksWorkloadStack(this, 'Workload', {
      service: props.service, envName: props.ctx.envName,
      clusterName: `acme-shared-${props.ctx.envName}`, namespace: props.service,
    });
  }
}

/** Pipeline step that applies the Rollout and waits for the canary analysis to pass. */
export function eksRolloutStep(service: string, envName: EnvName, account: string, source: pipelines.IFileSetProducer): pipelines.CodeBuildStep {
  return new pipelines.CodeBuildStep(`EksRollout-${envName}`, {
    input: source,
    buildEnvironment: { buildImage: codebuild.LinuxBuildImage.STANDARD_7_0 },
    env: { SERVICE: service, ENV_NAME: envName, CLUSTER: `acme-shared-${envName}`, DEPLOY_ROLE: `arn:aws:iam::${account}:role/acme-eks-deployer-${service}` },
    commands: ['bash pipelines/eks/deploy-rollout.sh'],
    rolePolicyStatements: [new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [`arn:aws:iam::${account}:role/acme-eks-deployer-${service}`] })],
  });
}
