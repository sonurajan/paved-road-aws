# Runbook: progressive delivery (ECS, Lambda, EKS)

**Owner:** the service's product team (on-call engineer). **Escalation:** platform on-call for pipeline or template faults.
**Applies to:** every production deployment through the paved road. Critical services (`acme:critical=true`) must use it, and Guard rule `ECS_PROGRESSIVE_WITH_ROLLBACK` enforces that.

## 1. Before you approve production

| Check | Where | Go / no-go |
| --- | --- | --- |
| Same digest deployed and tested in staging | Pipeline execution → artifact manifest | Digest matches |
| Staging tests green | CodeBuild report groups | All green |
| No active incident on this service or its dependencies | Incident tool | None open at SEV1/SEV2 |
| DB migration (if any) is additive only | PR label `db:expand` and migration diff | No `DROP`, `RENAME`, `NOT NULL` without default |
| Alarms healthy right now | CloudWatch → `<service>-prod-*` | All `OK` |
| You are not the commit author | Approval screen | Otherwise ask a teammate (SoD step will fail anyway) |

## 2. What happens automatically

### ECS (built-in canary)
1. ECS starts green tasks in the alternate target group (`<service>-prod-green`).
2. **Test traffic shift**: the VPC-only test listener (:9080) sends traffic to green.
3. **Lifecycle hook `POST_TEST_TRAFFIC_SHIFT`** runs the smoke-test Lambda (5 probes of `/health/deep`). If any probe fails, the hook returns `FAILED` and ECS rolls back before customers see green.
4. **10% of production traffic for 10 minutes** (`CanaryPercent 10`, `CanaryBakeTimeInMinutes 10`).
5. 100% shift, then a **15-minute bake** with blue kept warm.
6. Throughout steps 3–5, any alarm in ALARM triggers `ROLLBACK_ON_ALARM`: traffic goes back to blue and green is drained.

### Lambda (CodeDeploy)
1. New version published (signature checked by Lambda: `Enforce`).
2. **BeforeAllowTraffic hook** invokes the new version with a synthetic request.
3. Alias `live` sends **10% to the new version for 5 minutes**, then 100%.
4. Any alarm triggers CodeDeploy auto-rollback, and the alias returns to the previous version.

### EKS (Argo Rollouts)
1. Rollout steps: 10% for 10 min, 50% for 10 min, 100%.
2. `acme-cloudwatch-golden-signals` analysis queries CloudWatch every minute. Two failures abort the rollout and return traffic to stable.
3. The pipeline step `kubectl argo rollouts status` fails the pipeline if the rollout aborts.

## 3. Thresholds

| Signal | ECS | Lambda | EKS | Rationale |
| --- | --- | --- | --- | --- |
| Error rate | 5xx > 1% per target group, 2 of 3 min, ≥20 req/min | errors > 0.5%, 2 of 2 min, ≥20 inv/min | 5xx > 1% on canary TG | 10× burn of a 99.9% SLO; volume floor avoids false trips |
| Latency | p99 > 1.2 s, 2 of 3 min | p99 duration > 800 ms | p99 > 1.2 s | Per-service SLO; teams may tighten |
| Saturation | circuit breaker (tasks failing to start) | any throttle | pod readiness | Fails fast on capacity or config errors |

Teams can **tighten** these values in their stage. **Loosening** them needs a platform exception with an expiry date.

## 4. Watching a deployment

- ECS console → Service → Deployments shows the current step and percentage. CloudWatch dashboard `<service>-prod` shows blue and green panels side by side.
- Lambda: CodeDeploy console → Deployment, with traffic-shift progress and alarm state.
- EKS: `kubectl argo rollouts get rollout <service> -n <service> --watch`.
- Evidence: every state change lands on `acme-delivery-events`. Nothing needs to be captured by hand.

## 5. Manual rollback (when alarms did not fire but you see a problem)

| Platform | Action | Expected time |
| --- | --- | --- |
| ECS | During the canary or bake: `aws ecs stop-service-deployment --service-deployment-arn <arn> --stop-type ROLLBACK`. After bake: re-run the last good pipeline execution (same digest as before) | ≤ 10 min |
| Lambda | `aws deploy stop-deployment --deployment-id <id> --auto-rollback-enabled` | ≤ 1 min |
| EKS | `kubectl argo rollouts abort <service> -n <service>` | ≤ 1 min |

Manual rollback goes through the pipeline role or the `EmergencyChange` permission set. Both are recorded in CloudTrail. Open an incident if customers were affected.

## 6. Database changes (expand / contract)

1. **Expand** (release N): an additive migration runs in its own pipeline step *before* code deploys. It must be safe for the currently running version.
2. **Migrate** (release N): code writes old and new shapes and reads the new one behind an AppConfig flag. AppConfig rolls the flag back on alarm.
3. **Backfill**: a background job, idempotent and resumable.
4. **Contract** (release N+1 or later, after a full release with no rollback): drop the old column or table.

Rollback rule: code can always roll back to N-1 without touching the schema. The last resort is Aurora PITR or backtrack, which needs an incident and a DBA.

## 7. After the deployment

- Pipeline success emits an event, and DORA metrics update automatically.
- If the deployment was rolled back, it counts as a failed change (change failure rate). Write a short note in the PR.
