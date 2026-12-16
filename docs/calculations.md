# Calculations

## 1. CI/CD cost estimate

Source: [`tools/cost_estimate.py`](../tools/cost_estimate.py). Every input is a named, editable assumption at the top of the file. Run `python3 tools/cost_estimate.py` to reproduce it.

| Input | Value | Basis |
| --- | --- | --- |
| Services | 40 teams × 1.5 = 60 | assumption |
| Pipeline runs | 6 per service per working day × 22 days = 7,920 per month | assumption |
| Runs promoted to prod | 35% = 2,772 per month | assumption |
| CodePipeline V2 | $0.002 per action-execution minute, 100 free minutes | AWS pricing page (read 2026-12-15) |
| CodeBuild general1.small | $0.005 per minute | AWS pricing page example |
| CodeBuild general1.medium | $0.010 per minute | **assumed** 2× small |
| Build minutes per run | 31 (12 medium + 19 small) | step estimates in the script |
| Prod action minutes | 8 deploy + 30 canary/bake + 45 approval wait | conservative: assumes the approval wait is billed |

Result:

```
services: 60, pipeline runs/month: 7,920, prod promotions: 2,772
CodeBuild:    7,920 runs x $0.215            = $1,703/month
CodePipeline: 602,316 action-min x $0.002 = $1,204/month
CI/CD total:  $2,907/month (excludes Inspector, ECR storage, NAT, evidence storage)
```

What moves the number most: build minutes per run (caching and smaller images), and how long runs wait at the prod approval. Use regional prices for ap-southeast-1 from the AWS Pricing Calculator before using this for a budget.

## 2. Rollback thresholds

**Error-rate threshold (1%).** With a 99.9% availability SLO, the error budget is 0.1% of requests. A 1% error rate burns that budget 10× faster than allowed, the usual fast-burn signal. A canary that keeps it up for 2 of 3 minutes is rolled back.

**Why per target group.** If the green revision fails 100% of its requests while taking 10% of traffic, a load-balancer-wide 5xx rate would be 10%, which still trips. But a subtler 5% failure on green would show as only 0.5% overall and not trip. Measured on green's own target group it is 5%, which does. So the alarms are evaluated per target group.

**Minimum volume (20 requests/min).** Below 20 requests a minute the rate is set to 0, so a single error on near-idle traffic cannot trigger a rollback. The trade-off: at exactly 20 requests a minute, one error is already 5%. Low-traffic services should raise the floor or switch to an absolute error count. Teams can only tighten thresholds without an exception. Raising the volume floor is a tuning change the platform reviews.

**Latency (p99 1.2 s ECS, 800 ms Lambda).** These are example service SLO values. Teams set their own, below the platform ceiling.
