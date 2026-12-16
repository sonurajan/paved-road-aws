import { Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { ORG } from '../config';

/**
 * Lives in the Log Archive account. Every delivery event from every account
 * (pipeline, CodeBuild, CodeDeploy, ECS deployment, approval) lands on a
 * central event bus and is written to an Object Lock (compliance mode) bucket.
 * This is the single source for audit evidence and for DORA/control metrics.
 */
export class EvidenceStack extends Stack {
  public readonly bus: events.EventBus;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, { ...props, env: { account: ORG.accounts.logArchive, region: ORG.region } });

    const key = new kms.Key(this, 'EvidenceKey', { enableKeyRotation: true, alias: 'alias/acme-delivery-evidence' });
    const bucket = new s3.Bucket(this, 'Evidence', {
      bucketName: ORG.evidenceBucket,
      encryption: s3.BucketEncryption.KMS, encryptionKey: key, bucketKeyEnabled: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true, versioned: true,
      objectLockEnabled: true,
      objectLockDefaultRetention: s3.ObjectLockRetention.compliance(Duration.days(400)),
      lifecycleRules: [{ transitions: [{ storageClass: s3.StorageClass.GLACIER_INSTANT_RETRIEVAL, transitionAfter: Duration.days(90) }] }],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    this.bus = new events.EventBus(this, 'DeliveryBus', { eventBusName: 'acme-delivery-events' });
    // Only accounts inside the organisation may put events.
    this.bus.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'OrgPutEvents',
      actions: ['events:PutEvents'],
      principals: [new iam.AnyPrincipal()],
      resources: [this.bus.eventBusArn],
      conditions: { StringEquals: { 'aws:PrincipalOrgID': ORG.orgId } },
    }));

    const stream = new firehose.DeliveryStream(this, 'ToS3', {
      destination: new firehose.S3Bucket(bucket, {
        dataOutputPrefix: 'events/dt=!{timestamp:yyyy-MM-dd}/',
        errorOutputPrefix: 'errors/!{firehose:error-output-type}/dt=!{timestamp:yyyy-MM-dd}/',
        bufferingInterval: Duration.seconds(60),
      }),
      encryption: firehose.StreamEncryption.awsOwnedKey(),
    });

    new events.Rule(this, 'AllDeliveryEvents', {
      eventBus: this.bus,
      eventPattern: {
        source: ['aws.codepipeline', 'aws.codebuild', 'aws.codedeploy', 'aws.ecs', 'acme.paved-road', 'aws.signer', 'aws.inspector2'],
      },
      targets: [new targets.FirehoseDeliveryStream(stream)],
    });
  }
}
