# Runbook: compromised third-party dependency

**Owner:** Security (incident lead) with Platform and affected product teams. **Severity:** SEV1 if known-exploited or reached prod; SEV2 otherwise.
**Scenario:** a package version in our dependency graph is reported malicious or compromised (for example a hijacked maintainer account publishes a backdoored release).

## 0. First 15 minutes

- Declare the incident and open a channel. Assign an incident lead (Security), a platform lead and a comms owner.
- Record the package, ecosystem, bad versions, IOCs (domains, hashes) and the source of the report.

## 1. Investigate: where is it?

Every artifact has an SBOM and a provenance record in the evidence bucket, so blast radius takes a query, not a guess.

```sql
-- Which attested artifacts contain the package?
SELECT a.service, a.digest, a.commit_sha, a.built_at
FROM attested_artifacts a
JOIN sbom_components c ON c.digest = a.digest       -- SBOM components table over evidence/sbom/
WHERE c.name = '<package>' AND c.version IN ('<bad-1>', '<bad-2>');

-- Which of those are running now, and where?
SELECT r.account, r.service, r.digest
FROM running_digests r
WHERE r.digest IN (<digests from above>);
```

Also check CodeArtifact (which repositories cached the bad version and when), CodeBuild logs (which builds fetched it) and Inspector findings (`is_malicious`).

## 2. Contain

| Action | How | Owner |
| --- | --- | --- |
| Stop new builds pulling it | CodeArtifact: set the bad package versions to `Unlisted`/`Archived` and block the origin (package origin controls). Add a deny entry to `check_lockfile_sources.py`'s policy | Platform |
| Stop new deployments of affected images | Add the affected digests to a Kyverno deny list (EKS). Pipelines fail on a `denied-digests` check (ECS and Lambda) | Platform |
| Limit running exposure (if exploited or reached prod) | Isolate egress through a Network Firewall rule for IOC domains. Scale down or replace affected tasks, or roll back to the last digest without the package | Product team + Security |
| Protect credentials | Assume any secret reachable by affected workloads is exposed (see step 4) | Security |

## 3. Eradicate and rebuild

1. Pin a known-good version (or remove the dependency) in each affected repo.
2. Rebuild **through the normal pipeline**, so the new digest is scanned, signed and has a fresh SBOM. Use the expedited path for prod-affected services; minimum gates still apply.
3. Purge cached bad versions from CodeArtifact and confirm no lockfile references them.
4. Rebuild base images if the package was in a base layer.

## 4. Revoke

- Rotate secrets reachable by affected workloads (Secrets Manager rotation, database credentials, third-party API keys).
- Revoke AWS Signer signatures for affected images or zips, so they cannot be redeployed even by mistake.
- Invalidate sessions of roles used by affected workloads (revoke older sessions on the IAM role).
- If CI or build identity may be compromised: rotate the CodeConnections connection and review the CodeBuild role's CloudTrail activity.

## 5. Redeploy and assure

- Deploy clean digests with progressive delivery. Watch the canary alarms.
- **Assurance query:** no running digest contains the package (the step 1 query returns zero rows).
- GuardDuty, CloudTrail and VPC Flow Logs review for IOC activity during the exposure window.
- Security Hub: close the related findings with links to evidence.

## 6. Close and learn

- Timeline, root cause, exposure window and data impact go into the post-incident review (and to Legal/Privacy if data may be affected).
- Improve controls, for example: add package-age quarantine (block versions published under 72 hours) in CodeArtifact, tighten egress allow-lists, and add the IOC to detection rules.
- Track MTTR for supply-chain incidents as a control metric.
