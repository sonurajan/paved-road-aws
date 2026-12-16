# Workflow: emergency (expedited) change

**Purpose:** ship an urgent fix fast without skipping the controls that matter, and leave a complete trail.
**Policy as code:** `pipelines/emergency/expedite-policy.yaml`. **Alerting:** `pipelines/emergency/break-glass-alert.eventbridge.json`.

## Who can start it

Only for a **SEV1/SEV2 incident** with an incident ID (`INC-####`). The incident commander (IC) decides to use the expedited path.

## Flow

```
Incident declared (SEV1/2)
  └─ IC approves expedited path, records INC id
       └─ Engineer opens PR (label: emergency, INC id in title) → 1 reviewer from owning team
            └─ Merge → start pipeline with CHANGE_TYPE=emergency, INCIDENT_ID=INC-####
                 ├─ BuildAndAttest (minimum gates, see table)
                 ├─ Synth + IaC policy gate
                 ├─ Dev deploy + smoke (staging soak deferred)
                 ├─ ProdApproval: IC + non-author engineer → SoD check
                 └─ Prod: canary 25% / 3 min with alarm rollback
  └─ Only if a manual action is unavoidable: request EmergencyChange via TEAM (≤2 h)
  └─ Within 48 h: reconciliation (below)
```

## Gates

| Gate | Standard | Emergency |
| --- | --- | --- |
| Secret scan | block | **block** |
| Unit tests | full suite | smoke suite (`@smoke`, < 5 min) |
| SBOM + Inspector | block Critical, High-with-fix, KEV | block Critical + KEV; High-with-fix → warn + ticket |
| Signing | required | **required** |
| IaC policy (cfn-guard + Guard Hook) | block | **block** |
| Integration / e2e / perf | required | deferred to reconciliation |
| Staging soak | required | deferred |
| Prod approval | non-author teammate | IC + non-author engineer |
| Progressive delivery | ECS 10%/10 min, Lambda 10%/5 min | ECS 25%/3 min, Lambda 10%/5 min, **alarms still on** |

Nothing is skipped silently. Every deferred gate creates a reconciliation task, and the pipeline execution carries `CHANGE_TYPE=emergency`.

## Time-bound access

1. The engineer requests the `EmergencyChange` permission set for the team's prod account in **TEAM** (AWS Temporary Elevated Access Management) with the incident ID and justification.
2. A second approver (IC or team lead) approves. Duration is at most 2 hours, and access expires automatically.
3. EventBridge pages Security when the session starts. The session is scoped to the team's services: rollback, scale and AppConfig only, with no IAM or data deletion.
4. **Break-glass** (`acme-break-glass`) only if Identity Center or the IdP is down: MFA, `incident-id` session tag, 1 hour, assumed from the Security account broker, pages Security every time.

## Evidence (captured automatically)

- The pipeline execution has the incident ID, approvals (with `SourceIdentity`), gate outputs and digest.
- CloudTrail has every API call by `EmergencyChange` or break-glass sessions.
- TEAM records the request, approver and duration.
- All of it goes to the Object Lock evidence bucket (`acme-delivery-evidence-333333333333`).

## Reconciliation (deadline: 48 hours)

1. Run the **full** pipeline on the same commit (all deferred gates). If it fails, fix forward as a normal change.
2. Run **CloudFormation drift detection** and AWS Config history on affected stacks. Any manual change is either codified in the team's CDK stage or reverted.
3. File tickets for any High-with-fix findings that were downgraded to warnings (SLA 30 days).
4. Hold a post-incident review covering why the expedited path was needed and whether it should have been.
5. Close the reconciliation task. **Unreconciled after 48 hours** shows on the weekly control report (`metrics/athena/20_controls.sql`) and is escalated to the engineering manager.

## Abuse safeguards

- Requires a SEV1/SEV2 incident ID that is validated against the incident tool.
- Emergency share of prod deploys per team is reported. More than 10% in a month triggers a review with the team.
