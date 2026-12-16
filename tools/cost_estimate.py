#!/usr/bin/env python3
"""Monthly delivery-platform cost estimate (CI/CD layer only).

Prices: AWS public pricing pages, read 2026-12-15 (us-east-1 list prices; verify for
ap-southeast-1 in the AWS Pricing Calculator before relying on them):
  - CodePipeline V2: $0.002 per action execution minute, 100 free minutes/month/account
  - CodeBuild general1.small (Linux, on-demand): $0.005 per build minute
  - CodeBuild general1.medium: ASSUMED 2x small = $0.010/min (not shown on the pricing page)
Everything else below is an explicit, editable assumption.
"""

PIPELINE_ACTION_MIN = 0.002
CB_SMALL_MIN = 0.005
CB_MEDIUM_MIN = 0.010  # assumption

TEAMS = 40
SERVICES_PER_TEAM = 1.5
RUNS_PER_SERVICE_PER_DAY = 6
WORKING_DAYS = 22
SHARE_REACHING_PROD = 0.35          # runs that pass staging and are promoted
APPROVAL_WAIT_MIN = 45              # conservative: approval wait billed as action minutes

# CodeBuild minutes per run (size, minutes)
BUILD_STEPS = {
    "BuildAndAttest (build, tests, SBOM, scan, sign)": ("medium", 12),
    "Synth": ("small", 4),
    "IaCPolicyGate": ("small", 2),
    "SelfMutate": ("small", 3),
    "Asset publishing": ("small", 2),
    "Team post-deploy tests (dev + staging)": ("small", 8),
}
DEPLOY_ACTION_MIN_PER_ENV = 8       # CloudFormation deploy action, incl. ECS/CodeDeploy canary bake
PROD_EXTRA_MIN = 30                 # prod canary + bake


def main() -> None:
    services = TEAMS * SERVICES_PER_TEAM
    runs = services * RUNS_PER_SERVICE_PER_DAY * WORKING_DAYS
    prod_runs = runs * SHARE_REACHING_PROD

    cb_cost_per_run = sum((CB_MEDIUM_MIN if size == "medium" else CB_SMALL_MIN) * m for size, m in BUILD_STEPS.values())
    cb_minutes_per_run = sum(m for _, m in BUILD_STEPS.values())
    nonprod_action_min = cb_minutes_per_run + 2 * DEPLOY_ACTION_MIN_PER_ENV
    prod_action_min = DEPLOY_ACTION_MIN_PER_ENV + PROD_EXTRA_MIN + APPROVAL_WAIT_MIN

    codebuild = runs * cb_cost_per_run
    action_minutes = runs * nonprod_action_min + prod_runs * prod_action_min
    codepipeline = max(0, action_minutes - 100) * PIPELINE_ACTION_MIN

    print(f"services: {services:.0f}, pipeline runs/month: {runs:,.0f}, prod promotions: {prod_runs:,.0f}")
    print(f"CodeBuild:    {runs:,.0f} runs x ${cb_cost_per_run:.3f}            = ${codebuild:,.0f}/month")
    print(f"CodePipeline: {action_minutes:,.0f} action-min x ${PIPELINE_ACTION_MIN} = ${codepipeline:,.0f}/month")
    print(f"CI/CD total:  ${codebuild + codepipeline:,.0f}/month (excludes Inspector, ECR storage, NAT, evidence storage)")


if __name__ == "__main__":
    main()
