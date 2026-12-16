# Service control policies

| File | Attached to | Purpose |
| --- | --- | --- |
| `01-protect-security-baseline.json` | Root (all OUs except Security, which has its own) | Audit and detection cannot be switched off; no IAM users or access keys; approved regions only |
| `02-prod-changes-via-pipeline-only.json` | Workloads/Prod OU | Only CDK pipeline roles, the EKS deployer role, the monitored break-glass role and the time-bound `EmergencyChange` permission set can change production |
| `03-registry-and-signing-integrity.json` | Infrastructure OU (Artifacts account) | Only `BuildAndAttest` CodeBuild roles push images; only the platform signing admin changes Signer profiles |

Notes and trade-offs

- SCPs have no audit mode. During migration wave 0 the same intent runs as AWS Config rules and CloudTrail Lake queries in detect-only mode; SCPs are attached per OU once a wave reaches its exit criteria.
- `aws:ViaAWSService` keeps service-to-service calls working (for example, CloudFormation calling ECS on behalf of the exec role).
- The CDK bootstrap qualifier `hnb659fds` is the default; real organisations should use a custom qualifier and bootstrap with `--trust 111111111111 --cloudformation-execution-policies <boundary-scoped policy>`.
- SCP size limit is 5,120 characters per policy. These files stay well below it; split by concern rather than merging.
