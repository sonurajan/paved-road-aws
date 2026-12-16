-- Control metrics (weekly). These are reported next to DORA so speed is never shown without safety.

-- Paved-road coverage: share of prod changes made by a pipeline role (vs anything else in CloudTrail).
SELECT account,
       round(100.0 * sum(CASE WHEN principal LIKE '%cdk-hnb659fds-%' OR principal LIKE '%acme-eks-deployer-%' THEN 1 ELSE 0 END) / count(*), 1) AS paved_road_pct,
       sum(CASE WHEN principal LIKE '%EmergencyChange%' OR principal LIKE '%acme-break-glass%' THEN 1 ELSE 0 END) AS human_prod_writes
FROM prod_write_events              -- CloudTrail Lake / org trail, write events in Prod OU
WHERE event_time > current_timestamp - interval '7' day
GROUP BY 1;

-- Supply-chain integrity: every prod digest must have an attestation (signed + SBOM).
SELECT r.service, r.digest, a.commit_sha IS NOT NULL AS attested
FROM running_digests r              -- from ECS/EKS/Lambda inventory (AWS Config)
LEFT JOIN attested_artifacts a ON a.digest = r.digest
WHERE a.commit_sha IS NULL;

-- Emergency changes not reconciled within 48 hours.
SELECT team, execution_id, finished_at
FROM prod_deployments d
WHERE change_type = 'emergency'
  AND NOT EXISTS (
    SELECT 1 FROM prod_deployments s
    WHERE s.team = d.team AND s.change_type = 'standard' AND s.state = 'SUCCEEDED'
      AND s.finished_at BETWEEN d.finished_at AND d.finished_at + interval '48' hour)
  AND finished_at < current_timestamp - interval '48' hour;
