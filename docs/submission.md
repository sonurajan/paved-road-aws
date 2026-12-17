---
title: "Paved-Road Delivery Platform — DevOps Engineer Senior (DO-SR)"
subtitle: "Selected cloud: **Amazon Web Services (AWS)** — used consistently throughout"
author: "Sonu Rajan"
date: "December 2026"
---

**Selected cloud: AWS.** Every service, policy and code example in this submission is AWS-native. No other provider is used.

**Scope:** DO-SR paved-road delivery platform for 40 teams on ECS, EKS and Lambda. Section 9 adds the supply-chain security view (threat model, risk policy, compromise response), because a delivery platform is also the organisation's software supply chain.

All account IDs, names, ARNs, certificates and e-mail addresses are fictitious (organisation "Acme", accounts `111111111111`–`600000000003`).

# 1. Summary

The platform puts **controls in AWS** and **convenience in versioned templates**:

- **Controls in AWS**: account isolation, SCPs, federated time-bound access, pipeline-only deploy roles, enforced code signing, admission policies, server-side CloudFormation Guard Hooks and an Object Lock evidence store. These hold even for a team still on its old CI tool, so adoption can be gradual without leaving gaps.
- **Convenience in templates**: a semver-versioned CDK construct library (`@acme-platform/paved-road`) gives each compute type a ready pipeline with every mandatory gate, progressive delivery and evidence capture. Teams add steps through typed extension points. They cannot remove or reorder gates.
- **Teams keep ownership** of their application code, their CDK stage (the resources their service needs), their tests, their alarm thresholds (they can tighten but not loosen them) and their on-call.

| Requirement (from brief) | Where it is met |
| --- | --- |
| Central standards reusable and versioned | §3.2 construct library + pinned policy repo tag (`policy-v1.0.0`) |
| Production access federated, least privilege, auditable | §3.4 Identity Center, SCP `02`, break-glass alerting, CloudTrail → Object Lock |
| Critical services: progressive delivery + automated rollback | §5 ECS built-in canary, CodeDeploy Lambda canary, Argo Rollouts on EKS; Guard rule `ECS_PROGRESSIVE_WITH_ROLLBACK` |
| Teams retain application ownership | §3.3 extension points, §10 RACI |
| Tests not bypassed for urgent changes | §6 expedited path keeps a minimum gate set; nothing skips silently |

# 2. Reference architecture

::: {.diagram-page}
![Mandatory architecture diagram. Animated version: `diagrams/architecture.svg`; editable source: `diagrams/architecture.drawio` (draw.io, official AWS icons).](../diagrams/architecture.png)
:::

**Trust boundaries (box borders).** (1) The external source host sits outside AWS. Its only path in is CodeConnections into the Delivery account. (2) The AWS Organization. (3) Each OU has its own SCPs. (4) Each account is a hard IAM boundary. Workload accounts trust only the Delivery account's CDK roles for deployment. (5) Inside a workload account, the VPC separates the internet-facing ALB from private tasks, and the test listener is reachable only from inside the VPC.

**Traffic direction.** Customer ingress: Internet → ALB :443 (TLS 1.2+, WAF optional) → ECS tasks in private subnets → Aurora. Egress: tasks reach AWS APIs only through VPC endpoints (ECR, S3, Logs, STS). Internet egress goes through one NAT gateway per AZ and AWS Network Firewall with a domain allow-list. Deployment traffic flows one way, from Delivery into workload accounts. Workload accounts never call back into Delivery.

**Failure domains.**

| Domain | Blast radius | Mitigation |
| --- | --- | --- |
| AZ | 1/3 of tasks | 3 AZs, NAT GW per AZ in prod, ALB cross-zone, ECS spreads tasks |
| Account | one team, one environment | per-team per-env accounts; SCP limits what a compromised role can do |
| Region (ap-southeast-1) | everything | out of scope for this brief. ECR replication and CDK stages are region-parameterised so a second region (e.g. ap-southeast-5, Malaysia) is a stage addition |
| Delivery account / CodePipeline | no deployments (running services unaffected) | pipelines are code (redeployable). Emergency path can run from a standby pipeline in a second region (§6) |
| Shared registry | no new deployments; running tasks keep cached images | ECR cross-region replication; pull-through only from org |

**Ownership** is marked on every cluster: Platform team (Infrastructure OU, templates, guardrails), Security (Security OU, policies, risk acceptance), product teams (their workload accounts' application stages).

# 3. Task 1 — Platform design (25%)

## 3.1 Accounts and roles

| OU / account | Purpose | Who can change it |
| --- | --- | --- |
| Security / Log Archive `333333333333` | Org CloudTrail, evidence bucket (Object Lock), delivery event bus, Athena | Security, via IaC only |
| Security / Audit `444444444444` | Security Hub, GuardDuty, Config aggregator, Inspector delegated admin | Security |
| Infrastructure / Delivery `111111111111` | All CodePipelines and CodeBuild projects | Platform (pipeline stacks are generated from team repos but self-mutate only through the template) |
| Infrastructure / Artifacts `222222222222` | ECR (immutable, managed signing), CodeArtifact, signed Lambda bucket, Signer profile | Platform; pushes only from `BuildAndAttest` roles (SCP `03`) |
| Workloads NonProd / `<team>-dev`, `<team>-staging` | Team environments | Pipeline; developers have write in dev only |
| Workloads Prod / `<team>-prod` | Production | Pipeline only. Humans get read, except time-bound `EmergencyChange` |
| Sandbox | Experiments, no prod data, budget alarms | Teams |

Accounts are vended by **Control Tower Account Factory**. CDK bootstrap in each workload account uses `--trust 111111111111` and a scoped `--cloudformation-execution-policies` with the permission boundary (`policies/iam/deploy-permission-boundary.json`). A team's CloudFormation can create roles only if they carry that boundary, which blocks privilege escalation through IaC.

## 3.2 Reusable pipeline templates

`cdk/lib/platform/paved-road-pipeline.ts` defines `PavedRoadPipeline` (CodePipeline **V2**, CDK Pipelines, cross-account KMS keys with rotation). Fixed stage order:

1. **Source**: CodeConnections, branch `main` (protected, reviewed PRs).
2. **BuildAndAttest**: the *only* build. Secret scan, unit tests (CodeBuild report group), dependency-source check (CodeArtifact only), container or zip build, SBOM (Inspector SBOM Generator), Inspector `scan-sbom` against the vulnerability policy, publish by digest, and signature check (ECR managed signing / AWS Signer). It writes `artifact-manifest.json` and a provenance record.
3. **Synth**: `cdk synth -c artifactManifest=…`, so the digest is baked into the templates.
4. **Dev**: pre-step **IaCPolicyGate** (cfn-guard rules from the *platform* repo at a pinned tag, so a team PR cannot weaken them), plus team build checks, then deploy, then team tests.
5. **Staging**: deploy the **same digest**, then team tests.
6. **Prod**: **ProdApproval** (manual approval) then **SeparationOfDutiesCheck** (approver ≠ commit author), then progressive deploy.

Blueprints (each one synthesises offline and is covered by tests):

| Blueprint | File | Progressive delivery |
| --- | --- | --- |
| ECS on Fargate | `cdk/lib/blueprints/ecs-canary-service.ts` | ECS built-in `CANARY` strategy, blue/green target groups, lifecycle hook |
| Lambda | `cdk/lib/blueprints/lambda-canary-function.ts` | CodeDeploy `Canary10Percent5Minutes`, pre-traffic hook, code signing **Enforce** |
| EKS | `cdk/lib/blueprints/eks-rollout-service.ts` + `pipelines/eks/` | Argo Rollouts canary with CloudWatch-backed analysis |

**Versioning.** The library is published to CodeArtifact with semver. Minor and patch versions arrive as automated upgrade PRs to team repos. A major version gets a 90-day deprecation window, and the Guard rule set carries the same version tag (`GATE_VERSION`). Every stack is tagged `acme:paved-road-version`, so we can see who runs which version.

**Why CodePipeline/CodeBuild and not something else.** IAM-native identity (no long-lived CI secrets), CloudTrail-recorded approvals, cross-account roles out of the box, and events on EventBridge for evidence. Trade-off: weaker developer UX than GitHub Actions and fewer marketplace integrations. If the company standardises on GitHub Actions, it assumes the *same* deploy roles through OIDC. Controls don't change because they live in AWS, not in the CI tool. We avoid AWS Proton because AWS has deprecated it.

## 3.3 Team extension points

```ts
extensions: {
  extraBuildChecks: (src) => [new ShellStep('ContractTests', { input: src, commands: ['make contract-test'] })],
  postDeployTests: (env, src) => [new ShellStep(`Integration-${env}`, { input: src, commands: [`make integration-test ENV=${env}`] })],
  extraNonProdEnvs: [{ name: 'Perf', account: '400000000004' }],
}
```

Teams **may**: add checks and tests, add non-prod environments, tighten alarm thresholds, choose CPU/memory/scaling, and own everything inside their `appStage`. Teams **may not**: remove gates, deploy mutable tags, disable rollback or loosen thresholds. Loosening needs a time-boxed platform exception (§9.3), which the Guard Hook also blocks server-side.

## 3.4 Production access

- **IAM Identity Center** federated with the corporate IdP (SAML + SCIM). No IAM users exist (SCP `01`).
- Permission sets: see `policies/iam/identity-center-permission-sets.md`. In prod, humans get `ReadOnlyOps` by default. Write access comes only through `EmergencyChange` (granted by the TEAM broker for at most 2 h, with an incident ID and a second approver) or the **break-glass** role (MFA, incident tag, 1 h, pages Security on every use).
- **SCP `02-prod-changes-via-pipeline-only.json`** denies production writes to every principal except CDK deploy and exec roles, the EKS deployer role, `EmergencyChange` and break-glass.
- Audit: org CloudTrail plus EventBridge, written to an Object Lock bucket. Approver identity uses `sts:SourceIdentity`, which survives role chaining.

# 4. Task 2 — Controls as code (20%)

| Gate | AWS-native mechanism | Blocks on | Evidence | Artifact in repo |
| --- | --- | --- | --- | --- |
| Tests | CodeBuild + report group | any failing unit/contract test | report group, JUnit XML | `build-and-attest.sh` |
| IaC policy | cfn-guard in pipeline **and** CloudFormation Guard Hook (server-side) | unencrypted/public S3, `Action:*`, writable root FS, ECS without progressive+rollback, unsigned Lambda, mutable ECR | guard JUnit output | `policies/guard/*.guard` + 9 tests |
| Secrets | gitleaks in CodeBuild; runtime secrets in Secrets Manager; no static keys (OIDC/roles) | any detected secret | SARIF to evidence bucket | `build-and-attest.sh` |
| Dependencies | CodeArtifact single upstream; lockfile host check | package from unapproved host | decision log | `check_lockfile_sources.py` |
| Vulnerabilities / SBOM | Inspector SBOM Generator (CycloneDX) + `inspector-scan scan-sbom`; Inspector enhanced scanning on ECR (continuous) | Critical; High with fix; CISA KEV; exploit available with fix; expired exception | `vuln-decision.json`, SBOM | `check_vulns.py` + 6 tests |
| Signing | ECR managed signing (AWS Signer); Lambda code signing **Enforce**; Kyverno Notary verify on EKS | unsigned image (pipeline waits for `COMPLETE`); unsigned zip rejected by Lambda; unsigned pod rejected | Signer job, ECR signing status | `lambda-canary-function.ts`, `kyverno/verify-images.yaml` |
| Prod approval | CodePipeline manual approval (IAM-scoped) + SoD step | no approval; approver = author | CloudTrail `PutApprovalResult` | `check_sod.py` |
| Admission (runtime) | Kyverno on EKS; SCP + deploy role on ECS/Lambda | non-ECR registry, tag instead of digest, root/privileged | policy reports | `kyverno/` + 6 tests |

**Honest gaps and how we cover them**

- *ECS has no admission controller.* Signature and digest are enforced earlier instead: only `BuildAndAttest` can push (SCP `03`), tags are immutable, prod writes come only from pipeline roles (SCP `02`), and the pipeline synthesises task definitions only from the attested manifest (digest, never a tag). AWS Config checks running task definitions against attested digests (§7 control query).
- *CodePipeline cannot stop self-approval.* The SoD step fails the run after approval if approver = author.
- *Platform deployment hooks* (smoke test and pre-traffic Lambdas) are exempted from the code-signing rule through explicit metadata (`acme:signing-exempt`) because they ship inside the pinned library. The next step is to sign them too.

# 5. Task 3 — Progressive delivery (20%)

Full runbook: `docs/runbooks/progressive-delivery.md`. Two compute types are shown in depth (ECS, Lambda). EKS uses the same signals.

| | ECS on Fargate (orders-api) | Lambda (payments-fn) |
| --- | --- | --- |
| Mechanism | ECS built-in `CANARY` (deployment controller ECS), ALB weighted forward, blue/green target groups | CodeDeploy alias traffic shifting |
| Steps | test traffic → lifecycle hook smoke test → 10% for 10 min → 100% → 15 min bake | pre-traffic hook → 10% for 5 min → 100% |
| Rollback signals | per-target-group 5xx rate > 1% (2 of 3 one-minute periods, ≥20 req/min); p99 > 1.2 s; circuit breaker | error rate > 0.5% (2 of 2); any throttle; p99 duration > 800 ms |
| Automatic action | ECS `ROLLBACK_ON_ALARM`: traffic returns to blue, green scaled in | CodeDeploy auto-rollback on alarm/failure: alias back to previous version |
| Why these numbers | 99.9% SLO → 1% is a 10× error-budget burn; 20 req/min floor stops single-error trips on idle traffic (worked numbers in `docs/calculations.md`) | same reasoning; throttles indicate concurrency misconfig |

Alarms are evaluated **per target group**, so a 10% canary failing 100% is not hidden by 90% healthy traffic (unit-tested).

**Database changes: expand/contract.** (1) *Expand*: an additive, backward-compatible migration (new nullable column, new table, new index created concurrently) runs as its own pipeline step before the code deploys. (2) Deploy code that writes both shapes and reads the new one behind an **AppConfig** feature flag (AppConfig deployment strategy with a CloudWatch alarm rollback). (3) Backfill. (4) *Contract*: the destructive step (drop the old column) ships in a **later** release, after one full release cycle with no rollback. Rolling back code therefore never needs a schema rollback. Aurora backtrack / PITR is the last resort.

# 6. Task 4 — Emergency change (15%)

Full workflow: `docs/runbooks/emergency-change.md`, policy `pipelines/emergency/expedite-policy.yaml`.

1. **Trigger**: a SEV1/SEV2 incident ID. The pipeline is started with `CHANGE_TYPE=emergency` and `INCIDENT_ID=INC-####`, which is validated against the incident tool.
2. **Minimum gates (never skipped)**: secret scan, smoke unit tests, SBOM, critical + KEV vulnerability block, signing, IaC policy, prod approval (incident commander + an engineer from the owning team who is not the author). Deferred: integration/e2e/perf suites and staging soak.
3. **Still progressive**: ECS canary 25% / 3 min, Lambda unchanged. Rollback alarms stay on.
4. **Time-bound access (if a manual action is unavoidable)**: `EmergencyChange` permission set through the AWS TEAM broker, max 2 h, auto-expiry. Break-glass only if Identity Center is down. Both page Security (`pipelines/emergency/break-glass-alert.eventbridge.json`).
5. **Evidence**: incident ID on the pipeline execution, approvals, CloudTrail, and session records, all in the Object Lock bucket.
6. **Reconciliation within 48 h**: full pipeline on the same commit; CloudFormation drift detection + Config to find manual changes, which are codified or reverted; post-incident review. An unreconciled emergency change is a **control metric** reviewed weekly (Athena query in `metrics/athena/20_controls.sql`).

# 7. Task 5 — Metrics (10%)

**DORA** (per team, 30-day trailing): deployment frequency, lead time for changes (first commit → prod success), change failure rate (failed or rolled-back deploys, plus hotfixes within 24 h, plus incident-linked deploys), failed deployment recovery time.

**Control metrics**: paved-road coverage (share of prod writes made by pipeline roles), human writes in prod, prod digests without attestation, emergency changes unreconciled after 48 h, exceptions past expiry, gate bypass attempts (denied by SCP/Guard Hook), template version lag.

**Collection**: CodePipeline/CodeBuild/CodeDeploy/ECS/Inspector events → per-account EventBridge rule (StackSets) → central bus in Log Archive → Firehose → Object Lock S3 → Athena (partition projection) → dashboards. Commit timestamps come from source webhooks. Incidents come from the incident tool's API. SQL: `metrics/athena/`.

**Safeguards against gaming**

- Metrics come only from system events, never from self-reported spreadsheets.
- Speed is always shown next to stability: deploy frequency appears with change failure rate, never alone.
- Rollbacks and hotfixes count as failures, so splitting one change into many small "successful" deploys followed by fixes does not help.
- Reporting is per team and per service, never per individual, and metrics are not tied to compensation.
- Definitions are fixed centrally and versioned. Changing one needs platform plus engineering leadership sign-off.
- A quarterly sample audit compares the dashboard with CloudTrail.

# 8. Task 6 — Migration without a big-bang rewrite (10%)

| Wave | Weeks | What happens | Exit criteria |
| --- | --- | --- | --- |
| 0. See the baseline | 1–3 | Org trail, evidence bus, Config rules and Security Hub in **detect-only** mode. Measure current DORA and control metrics for all 40 teams. | Baseline dashboard published |
| 1. Pilot | 3–8 | 3 volunteer teams (one each for ECS, Lambda, EKS) adopt the full template. Platform pairs with them. | Pilot DORA no worse; ≥2 teams would recommend; template v1.0 cut |
| 2. Strangler steps for everyone else | 6–20 | (a) Existing pipelines switch prod deploys to the pipeline deploy roles, which removes broad human prod access early. (b) Add the evidence step (manifest + provenance event) to existing pipelines. (c) Adopt the template service by service, critical services first. | ≥80% of prod deploys through pipeline roles |
| 3. Enforce | 16–26 | Turn detect-only rules into SCPs (per OU), Guard Hooks and Kyverno `Enforce`. Teams outside the template get expiring exceptions. | ≥95% paved-road coverage; no human prod writes outside emergency |

Support model: the platform is run as a product with office hours, a migration scorecard per team, docs, and a template PR bot. Teams can keep their existing CI during wave 2 because controls are enforced in AWS (deploy roles, SCPs, signing), not in the CI tool.

# 9. DevSecOps view (supply chain)

## 9.1 Threat model (STRIDE over the delivery path)

| Asset / step | Threat | Control | Residual risk |
| --- | --- | --- | --- |
| Source | Tampering: unreviewed commit to main | branch protection, required review, CODEOWNERS on pipeline files, signed commits | compromised reviewer account → IdP MFA, anomaly alerts |
| Pipeline definition | Elevation: team edits its pipeline to skip gates | gates in the library; policy from platform repo tag; Guard Hook server-side; SCP restricts who can deploy | template bug affects all teams → canary releases of the template itself |
| Dependencies | Tampering / spoofing: typosquat, dependency confusion, compromised package | CodeArtifact single upstream with package-origin controls; lockfile host check; Inspector `is_malicious` and CVE gate | zero-day in a trusted package → §9.4 response |
| Build runner | Tampering: poisoned runner or cache | ephemeral CodeBuild containers, no shared caches for release builds, least-privilege build role | CodeBuild image supply chain → pinned image versions |
| CI identity | Spoofing: stolen long-lived keys | no static keys; roles and OIDC only; SCP denies access-key creation | session token theft within 1 h → short sessions, GuardDuty |
| Artifacts | Tampering: image replaced after scan | immutable tags, push only from BuildAndAttest, digest pinning, managed signing, verification at admission | ECS lacks admission → Config digest reconciliation |
| Deployment identity | Elevation: deploy role used to create admin role | permission boundary required on all created roles; SCP protects platform roles | boundary misconfig → Access Analyzer checks |
| Production admission | Unsigned / unknown workload | Lambda code signing Enforce, Kyverno verify, SCP prod-write limits | out-of-band console change → break-glass alerts + drift |
| Evidence | Repudiation: logs deleted | Object Lock compliance mode, separate Security OU, KMS key with restricted admins | none material |

## 9.2 Provenance

Every artifact gets a provenance record (`acme.provenance/v1`: source repo, commit, builder ARN, gate version, digest, SBOM URI). It is written to the evidence bucket and emitted as an `ArtifactAttested` event. That gives a prod digest → commit → build → SBOM trace in one Athena query. A high-risk release can require that this record exists before admission. Generating SLSA-format attestations is the next maturity step.

## 9.3 Risk policy and exceptions

`pipelines/security/vuln-policy.yaml`: block Critical; block High with a fix; block CISA KEV and exploit-available-with-fix; warn High without a fix and Medium. Remediation SLAs are 7, 30 and 90 days. Exceptions (`exceptions.yaml`) are **per service**, require a reason, a compensating control and a named approver (Critical needs the risk acceptance board), and last **at most 30 days**. An expired exception stops matching, so the build fails again on its own. Each exception decision is recorded in `vuln-decision.json`. All of this is unit-tested. **Legacy baseline**: at onboarding, existing findings are imported as time-boxed exceptions with SLA dates, so teams can adopt without a big-bang fix while new findings block immediately. Findings are de-duplicated in Security Hub by package + CVE + resource.

## 9.4 Compromised dependency response (summary)

Full runbook: `docs/runbooks/compromised-dependency.md`. **Investigate**: query SBOMs in Athena for the package and versions to find every affected digest, service and environment. **Contain**: block the version in CodeArtifact (package version status `Unlisted`/`Archived`, origin control), add a Kyverno/Config deny for affected digests, and scale down or isolate affected tasks if the package is actively exploited. **Eradicate and rebuild**: pin a clean version, rebuild through the normal pipeline (new digest, new signature, new SBOM), and run the expedited path if prod is affected. **Revoke**: rotate any secrets reachable by affected workloads (Secrets Manager rotation) and revoke Signer signatures for affected images. **Assure**: Athena shows zero running digests containing the package. Close with GuardDuty/CloudTrail review for indicators of compromise.

# 10. Reliability, cost and operational ownership

**RACI**

| Activity | Platform | Security | Product team | Risk board |
| --- | --- | --- | --- | --- |
| Template and gate changes | A/R | C | C | – |
| Policy rules (Guard, Kyverno, vuln policy) | R | A | C | I |
| Application code, stage, tests, alarms | C | I | A/R | – |
| Prod approval | I | I | A/R (non-author) | – |
| Exceptions (High) / (Critical) | I | R | R | – / A |
| Emergency change | C | I (paged) | A/R | – |
| Evidence store and metrics | R | A | I | I |

**Day-two.** Platform on-call covers pipelines and templates. Pipeline failures caused by the platform are tracked as platform incidents. Templates are released through the paved road themselves (canary to pilot teams first).

**Cost.** CI/CD layer is about **$2.9k/month** for 60 services and about 7,900 pipeline runs a month: CodeBuild about $1.7k and CodePipeline V2 about $1.2k. The calculation and its assumptions are in `docs/calculations.md` and `tools/cost_estimate.py` (us-east-1 list prices; verify for ap-southeast-1). Inspector, ECR storage, Firehose and S3 evidence are smaller lines. The largest platform-driven cost is per-AZ NAT gateways in prod, which is a deliberate resilience trade-off (non-prod uses one). Evidence moves to Glacier Instant Retrieval after 90 days.

# 11. Validation, assumptions, limitations

**Validation steps (all run offline, no AWS account needed).** See `README.md`. Results at submission time: CDK synth OK for 4 pipeline/platform stacks and 9 application stages; **9/9** CDK assertion tests; cfn-guard **9/9** rule tests and **10/10** synthesised templates PASS (3 skipped because no rule applies); Kyverno **6/6**; vulnerability gate **6/6**.

**Assumptions.** One primary region. The source host is external (GitHub/GitLab) and connected through CodeConnections. The corporate IdP supports SCIM. Teams use CDK for their stage (teams on Terraform can consume the same deploy roles and gates; out of scope here). "Critical service" is a tag set by the service owner and reviewed by the platform team.

**Not validated here.** Deploying to real accounts; Inspector/Signer/ECR API calls in `build-and-attest.sh` (written against current API docs but not executed); Kyverno signature verification (needs a live registry); Athena SQL (written for Athena engine v3, not run).

**AWS-specific risks.**

- ECS built-in canary (October 2025) and ECR managed signing (November 2025) are recent. Check regional availability and CloudFormation coverage before rollout. The fallback is CodeDeploy blue/green for ECS and Notation + Signer in the pipeline.
- SCPs have no audit mode, which is why §8 waves 0–2 run detect-only first.
- SCP size limits (5,120 characters) mean splitting by concern.
- CodePipeline V2 bills per action-execution minute. Bake periods run inside ECS and CodeDeploy, not as CodeBuild waits, so they don't add build minutes.

**Trade-offs chosen.** Account per team per environment (more accounts, clear blast radius) instead of shared accounts. CDK library instead of Service Catalog (better developer ergonomics; Service Catalog would suit non-CDK teams). Argo Rollouts on EKS (not AWS-native, but EKS has no native traffic shifting).

# 12. Sources and authorship

- Amazon ECS built-in linear and canary deployments: <https://aws.amazon.com/about-aws/whats-new/2025/10/amazon-ecs-built-in-linear-canary-deployments>
- Amazon ECS canary deployment docs: <https://docs.aws.amazon.com/AmazonECS/latest/developerguide/canary-deployment.html>
- Amazon ECR managed signing: <https://docs.aws.amazon.com/AmazonECR/latest/userguide/managed-signing.html>; `describe-image-signing-status`: <https://docs.aws.amazon.com/cli/latest/reference/ecr/describe-image-signing-status.html>
- Amazon Inspector CycloneDX namespace (SBOM scan properties): <https://docs.aws.amazon.com/inspector/latest/user/cyclonedx-namespace.html>
- AWS Proton deprecation: <https://docs.aws.amazon.com/proton/latest/userguide/proton-end-of-support.html>
- AWS CodePipeline pricing: <https://aws.amazon.com/codepipeline/pricing>; AWS CodeBuild pricing: <https://aws.amazon.com/codebuild/pricing>
- AWS CDK v2 (`aws-cdk-lib` 2.279.0) API reference; AWS CloudFormation Guard v3; Kyverno 1.16; Argo Rollouts CloudWatch metric provider; DORA metric definitions (dora.dev).

**Authorship and AI use.** I designed this platform and made its architecture decisions and trade-offs. I used an AI assistant (Anthropic Claude) to move faster on drafting, code and policy scaffolding, and local validation runs. I reviewed every part of it, I own it, and I can walk through any decision in it.
