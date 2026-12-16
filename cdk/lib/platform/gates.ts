import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as pipelines from 'aws-cdk-lib/pipelines';
import { ORG } from '../config';

/**
 * Mandatory gates. These are owned by the platform team and versioned with this
 * library. Teams cannot remove or reorder them; they can only add steps through
 * the extension points on PavedRoadPipeline.
 */
export const GATE_VERSION = '1.0.0';

const LINUX = { buildImage: codebuild.LinuxBuildImage.STANDARD_7_0 };

/** Build once, test, scan, generate SBOM, publish by digest, verify signature. */
export function buildAndAttestStep(input: pipelines.IFileSetProducer, kind: 'container' | 'lambda-zip'): pipelines.CodeBuildStep {
  return new pipelines.CodeBuildStep('BuildAndAttest', {
    input,
    buildEnvironment: { ...LINUX, privileged: kind === 'container' },
    env: { ARTIFACT_KIND: kind, GATE_VERSION, EVIDENCE_BUCKET: ORG.evidenceBucket },
    commands: ['bash pipelines/buildspecs/build-and-attest.sh'],
    primaryOutputDirectory: '.',
    partialBuildSpec: codebuild.BuildSpec.fromObject({
      reports: {
        'unit-tests': { files: ['reports/junit/*.xml'], 'file-format': 'JUNITXML' },
      },
    }),
    rolePolicyStatements: [
      new iam.PolicyStatement({
        sid: 'PublishToSharedRegistry',
        actions: ['ecr:GetAuthorizationToken', 'ecr:BatchCheckLayerAvailability', 'ecr:InitiateLayerUpload',
          'ecr:UploadLayerPart', 'ecr:CompleteLayerUpload', 'ecr:PutImage', 'ecr:DescribeImages',
          'ecr:BatchGetImage', 'ecr:DescribeImageSigningStatus'],
        resources: ['*'],
        conditions: { StringEquals: { 'aws:ResourceAccount': ORG.accounts.artifacts } },
      }),
      new iam.PolicyStatement({
        sid: 'ScanSbom',
        actions: ['inspector-scan:ScanSbom'],
        resources: ['*'],
      }),
      new iam.PolicyStatement({
        sid: 'SignLambdaZip',
        actions: ['signer:StartSigningJob', 'signer:DescribeSigningJob', 'signer:GetSigningProfile'],
        resources: [ORG.signerProfileArn, `${ORG.signerProfileArn}/*`],
      }),
      new iam.PolicyStatement({
        sid: 'WriteEvidence',
        actions: ['s3:PutObject'],
        resources: [`arn:aws:s3:::${ORG.evidenceBucket}/*`],
      }),
    ],
  });
}

/** IaC policy gate: cfn-guard over the synthesised templates (also enforced server-side by Guard Hooks). */
export function iacPolicyStep(synth: pipelines.IFileSetProducer): pipelines.CodeBuildStep {
  return new pipelines.CodeBuildStep('IaCPolicyGate', {
    input: synth,
    buildEnvironment: LINUX,
    commands: [
      'curl -sSL https://github.com/aws-cloudformation/cloudformation-guard/releases/latest/download/cfn-guard-v3-x86_64-ubuntu-latest.tar.gz | tar xz',
      './cfn-guard-v3-x86_64-ubuntu-latest/cfn-guard validate --data cdk.out --rules policy/guard --show-summary fail --output-format junit > guard.xml',
    ],
    additionalInputs: { policy: platformPolicySource() },
  });
}

/**
 * Platform policies come from the platform repo at a pinned tag, not from the
 * team repo, so a team cannot weaken them in its own pull request.
 */
export function platformPolicySource(): pipelines.CodePipelineSource {
  return pipelines.CodePipelineSource.connection('acme-platform/paved-road-aws', `policy-v${GATE_VERSION}`, {
    connectionArn: ORG.sourceConnectionArn,
    triggerOnPush: false,
  });
}

/** Separation of duties: the approver may not be the commit author (CodePipeline cannot enforce this natively). */
export function prodApprovalSteps(service: string, source: pipelines.IFileSetProducer): pipelines.Step[] {
  const approval = new pipelines.ManualApprovalStep('ProdApproval', {
    comment: `Approve ${service} for production. Approver must not be the commit author; change record required.`,
  });
  const sod = new pipelines.CodeBuildStep('SeparationOfDutiesCheck', {
    input: source,
    buildEnvironment: LINUX,
    commands: ['python3 pipelines/buildspecs/check_sod.py'],
    rolePolicyStatements: [
      new iam.PolicyStatement({
        actions: ['codepipeline:GetPipelineExecution', 'codepipeline:ListActionExecutions'],
        resources: ['*'],
      }),
    ],
  });
  sod.addStepDependency(approval);
  return [approval, sod];
}
