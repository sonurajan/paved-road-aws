# Acme paved-road delivery platform on AWS

Submission for the **DevOps Engineer Senior (DO-SR)** technical assessment.
**Selected cloud: AWS.** All account IDs, names and ARNs are fictitious.

- **Read first:** [`docs/submission.pdf`](docs/submission.pdf) (source: [`docs/submission.md`](docs/submission.md))
- **Architecture diagram:** [`diagrams/architecture.svg`](diagrams/architecture.svg) (animated flows, open in a browser) / [`.png`](diagrams/architecture.png) (static, used in the PDF). Editable source: [`diagrams/architecture.drawio`](diagrams/architecture.drawio) (draw.io / diagrams.net, official AWS icon set)

[![Architecture: animated flows](diagrams/architecture.svg)](diagrams/architecture.svg)

## Deliverables map

| Brief deliverable | Where |
| --- | --- |
| Reference pipeline architecture | `docs/submission.md` §2–3, `cdk/lib/platform/paved-road-pipeline.ts` |
| Template or policy examples | `cdk/lib/` (CDK construct library), `policies/` (SCPs, IAM, cfn-guard, Kyverno), `pipelines/` (build gates, vuln policy) |
| Progressive delivery runbook | `docs/runbooks/progressive-delivery.md`, ECS/Lambda blueprints, `pipelines/eks/rollout.yaml` |
| Emergency change workflow | `docs/runbooks/emergency-change.md`, `pipelines/emergency/` |
| Metrics and adoption plan | `docs/submission.md` §7–8, `metrics/athena/*.sql`, `metrics/eventbridge/` |
| Mandatory architecture diagram | `diagrams/` |
| Calculations (cost, rollback thresholds) | `docs/calculations.md`, `tools/cost_estimate.py` |
| DevSecOps view (threat model, risk policy, compromise response) | `docs/submission.md` §9, `docs/runbooks/compromised-dependency.md`, `pipelines/security/` |

## Repository layout

```
cdk/                  @acme-platform/paved-road (CDK v2, TypeScript)
  lib/platform/       PavedRoadPipeline, mandatory gates, evidence stack
  lib/blueprints/     ECS canary service, Lambda canary function, EKS rollout service
  lambda/hooks/       deployment hooks (ECS smoke test, Lambda pre-traffic)
  test/               CDK assertion tests
  sample/             sample artifact manifests (what BuildAndAttest produces)
policies/
  scp/                service control policies (+ README with attachment points)
  iam/                break-glass trust, deploy permission boundary, Identity Center permission sets
  guard/              cfn-guard rules + rule unit tests
  kyverno/            EKS admission policies + tests
pipelines/
  buildspecs/         build-and-attest.sh (all build gates), separation-of-duties check
  security/           vulnerability gate, policy, expiring exceptions, tests
  eks/                Argo Rollouts canary + CloudWatch analysis, deploy script
  emergency/          expedited-path policy, break-glass alert rule
metrics/              EventBridge forwarding rule, Athena tables, DORA and control queries
docs/                 submission + runbooks
diagrams/             architecture diagram (draw.io source + animated SVG + static PNG)
tools/validate.sh     runs every local check
```

## Validation (offline, no AWS account needed)

Prerequisites: Node.js 20+, Python 3.11+ with `pyyaml`, [cfn-guard v3](https://github.com/aws-cloudformation/cloudformation-guard), [Kyverno CLI](https://github.com/kyverno/kyverno) 1.16+.

```bash
./tools/validate.sh            # set CFN_GUARD=/path/to/cfn-guard KYVERNO=/path/to/kyverno if not on PATH
```

What it checks, and the result at submission time:

| Check | Command | Result |
| --- | --- | --- |
| TypeScript compiles | `npx tsc --noEmit` | OK |
| CDK assertion tests (canary config, alarm rollback, digest pinning, code signing, stage order, Object Lock) | `npx jest` | 9/9 pass |
| CDK synth, offline (4 stacks + 9 application stages) | `npx cdk synth` | OK |
| cfn-guard rule unit tests | `cfn-guard test` | 9/9 pass |
| cfn-guard against every synthesised template | `cfn-guard validate --data cdk.out` | 10 pass, 3 skip (no matching resources), 0 fail |
| Kyverno policy tests | `kyverno test policies/kyverno/tests` | 6/6 pass |
| Vulnerability gate (KEV, fix availability, per-service and expiring exceptions) | `python3 -m unittest` | 6/6 pass |
| Shell, Python, JSON, YAML syntax | see script | OK |

Edit the diagram in [diagrams.net](https://app.diagrams.net) or the VS Code "Draw.io Integration" extension by opening `diagrams/architecture.drawio`. Export it again with the draw.io desktop CLI:

```bash
cd diagrams
drawio -x -f svg --svg-theme light -o architecture.svg architecture.drawio   # animated flows
drawio -x -f png -s 2 -o architecture.png architecture.drawio                 # static, for the PDF
```

The PNG for the PDF is exported with the flow animation switched off (Edit Style, remove `flowAnimation=1`), so lines print as solid and dashed exactly as in the legend.

To try a single blueprint:

```bash
cd cdk && npm ci
npx cdk synth Orders-OrdersApi-Pipeline/Prod/Service   # ECS canary service template
npx cdk synth Payments-PaymentsFn-Pipeline/Prod/Function
```

## Deploying for real (not done here)

1. Landing zone: Control Tower with the OUs in `docs/submission.md` §3.1; attach the SCPs in `policies/scp/` (detect-only first, see §8).
2. Bootstrap each workload account: `cdk bootstrap aws://<acct>/ap-southeast-1 --trust 111111111111 --cloudformation-execution-policies <boundary-scoped policy>`.
3. Deploy `Platform-Evidence` to Log Archive, then each `*-Pipeline` stack to Delivery. Pipelines self-mutate from then on.
4. Register `policies/guard/acme-paved-road.guard` as a CloudFormation Guard Hook (account-level, all workload accounts) through StackSets.

## Omitted boilerplate

These belong to each team's own repository, so they are deliberately not included here:

- Application code, `Dockerfile` and the `Makefile` targets the gates call (`make test`, `make package`, `make contract-test`, `make integration-test`).
- `package.json` and lockfiles of the team apps. `check_lockfile_sources.py` skips projects that have no `package-lock.json`.
- Tool installation inside the CodeBuild image (gitleaks, inspector-sbomgen, kubectl, the Argo Rollouts plugin). In a real setup these are baked into a platform-owned CodeBuild image pinned by digest.

## Known limitations

- AWS API calls in `pipelines/buildspecs/build-and-attest.sh` (Inspector, ECR signing status, Signer) were written against current AWS docs but not executed.
- The Kyverno signature-verification rule needs a live registry and Signer certificate, so it is not covered by the offline tests (the baseline rules are).
- Athena SQL targets engine v3 and has not been run. Some referenced tables (`commit_events`, `incidents`, `running_digests`) come from integrations described in the doc.
- Single region. Multi-region is described as an extension.

## Authorship and AI use

Designed and written by **Sonu Rajan**. I made the architecture decisions and trade-offs, and I used an AI assistant (Anthropic Claude) to move faster on drafting, code and policy scaffolding, and local validation runs. I reviewed and own all of it. See `docs/submission.md` §12.
