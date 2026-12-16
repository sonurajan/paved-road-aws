/**
 * Organisation-wide constants for the fictitious "Acme" organisation.
 * Every account ID, ARN and name in this repository is made up.
 */
export const ORG = {
  orgId: 'o-acme0example',
  region: 'ap-southeast-1',
  accounts: {
    delivery: '111111111111', // Infrastructure OU: pipelines live here
    artifacts: '222222222222', // Infrastructure OU: ECR, CodeArtifact, evidence buckets
    logArchive: '333333333333', // Security OU: org CloudTrail, evidence (Object Lock)
    audit: '444444444444', // Security OU: Security Hub / GuardDuty delegated admin
  },
  /** CodeConnections (formerly CodeStar Connections) link to the source host. */
  sourceConnectionArn:
    'arn:aws:codeconnections:ap-southeast-1:111111111111:connection/00000000-0000-0000-0000-000000000000',
  evidenceBucket: 'acme-delivery-evidence-333333333333',
  signerProfileArn:
    'arn:aws:signer:ap-southeast-1:222222222222:/signing-profiles/acme_release_signing',
} as const;

export type EnvName = 'dev' | 'staging' | 'prod';

export interface TeamAccounts {
  readonly dev: string;
  readonly staging: string;
  readonly prod: string;
}

/** Team account vending output (Control Tower Account Factory). */
export const TEAMS: Record<string, TeamAccounts> = {
  orders: { dev: '400000000001', staging: '400000000002', prod: '400000000003' },
  payments: { dev: '500000000001', staging: '500000000002', prod: '500000000003' },
  catalog: { dev: '600000000001', staging: '600000000002', prod: '600000000003' },
};
