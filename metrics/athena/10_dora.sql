-- DORA metrics per team, trailing 30 days. Definitions are fixed centrally (see docs/05-metrics.md).

-- 1. Deployment frequency: successful prod deployments per team per week.
SELECT team, date_trunc('week', finished_at) AS week, count(*) AS prod_deploys
FROM prod_deployments
WHERE state = 'SUCCEEDED' AND finished_at > current_timestamp - interval '30' day
GROUP BY 1, 2 ORDER BY 1, 2;

-- 2. Lead time for changes: first commit in the change (from source webhook events) to prod success.
--    commit_events is loaded from the source host's push webhooks (acme.source events).
SELECT d.team,
       approx_percentile(date_diff('minute', c.first_commit_at, d.finished_at), 0.5) AS p50_lead_time_min,
       approx_percentile(date_diff('minute', c.first_commit_at, d.finished_at), 0.9) AS p90_lead_time_min
FROM prod_deployments d
JOIN commit_events c ON c.execution_id = d.execution_id
WHERE d.state = 'SUCCEEDED' AND d.finished_at > current_timestamp - interval '30' day
GROUP BY 1;

-- 3. Change failure rate: prod deployments that rolled back automatically, were followed by
--    a hotfix/emergency change within 24h, or were linked to an incident. Rollbacks count as failures.
WITH failures AS (
  SELECT execution_id FROM prod_deployments WHERE state = 'FAILED'
  UNION SELECT execution_id FROM deployment_rollbacks         -- ECS/CodeDeploy/Argo rollback events
  UNION SELECT caused_by_execution_id FROM incidents WHERE caused_by_execution_id IS NOT NULL
)
SELECT d.team,
       count(*) AS deploys,
       count(f.execution_id) AS failed,
       round(100.0 * count(f.execution_id) / count(*), 1) AS change_failure_rate_pct
FROM prod_deployments d LEFT JOIN failures f ON f.execution_id = d.execution_id
WHERE d.finished_at > current_timestamp - interval '30' day
GROUP BY 1;

-- 4. Failed deployment recovery time: failed change to the next healthy prod state.
SELECT team, approx_percentile(date_diff('minute', failed_at, recovered_at), 0.5) AS p50_recovery_min
FROM deployment_recoveries
WHERE failed_at > current_timestamp - interval '30' day
GROUP BY 1;
