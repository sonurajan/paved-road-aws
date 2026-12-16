# IAM Identity Center permission sets

Federated from the corporate IdP (SAML + SCIM). No IAM users exist anywhere.

| Permission set | Non-prod accounts | Prod accounts | Session | How granted |
| --- | --- | --- | --- | --- |
| `Developer` | Team accounts: deploy to dev/sandbox, full read | not assigned | 8 h | IdP group `aws-<team>-dev` |
| `ReadOnlyOps` | read | read, CloudWatch, X-Ray, logs (no secrets values) | 8 h | IdP group `aws-<team>-ops` |
| `EmergencyChange` | - | scoped write to the team's services only (ECS/Lambda/AppConfig rollback, scale) | 1 h, max 2 h | Time-bound grant through the TEAM broker (incident ID + second approver) |
| `PlatformAdmin` | platform accounts | read in workload prod | 4 h | IdP group `aws-platform-admins`, MFA, quarterly review |
| `SecurityAudit` | read | read | 8 h | Security team |

Human write access to production exists only through `EmergencyChange` (time-bound) or the break-glass role (alarmed). Everything else goes through the pipeline.
