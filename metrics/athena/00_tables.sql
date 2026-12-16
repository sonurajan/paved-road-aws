-- Glue/Athena tables over the evidence bucket (Log Archive account).
-- Raw EventBridge envelopes written by Firehose; partition projection avoids crawler drift.
CREATE EXTERNAL TABLE IF NOT EXISTS delivery_events (
  `id` string,
  `detail-type` string,
  `source` string,
  `account` string,
  `time` string,
  `region` string,
  `detail` string
)
PARTITIONED BY (dt string)
ROW FORMAT SERDE 'org.openx.data.jsonserde.JsonSerDe'
LOCATION 's3://acme-delivery-evidence-333333333333/events/'
TBLPROPERTIES (
  'projection.enabled' = 'true',
  'projection.dt.type' = 'date',
  'projection.dt.format' = 'yyyy-MM-dd',
  'projection.dt.range' = '2026-01-01,NOW',
  'storage.location.template' = 's3://acme-delivery-evidence-333333333333/events/dt=${dt}/'
);

-- One row per production deployment attempt, joined from pipeline + attestation events.
CREATE OR REPLACE VIEW prod_deployments AS
SELECT
  json_extract_scalar(detail, '$.pipeline')                     AS pipeline,
  json_extract_scalar(detail, '$.execution-id')                 AS execution_id,
  split_part(json_extract_scalar(detail, '$.pipeline'), '-', 1) AS team,
  from_iso8601_timestamp(time)                                  AS finished_at,
  json_extract_scalar(detail, '$.state')                        AS state,
  coalesce(json_extract_scalar(detail, '$.execution-trigger.trigger-detail'), '') AS trigger_detail,
  coalesce(json_extract_scalar(detail, '$.variables.CHANGE_TYPE'), 'standard') AS change_type
FROM delivery_events
WHERE source = 'aws.codepipeline'
  AND "detail-type" = 'CodePipeline Action Execution State Change'
  AND json_extract_scalar(detail, '$.stage') = 'Prod'
  AND json_extract_scalar(detail, '$.state') IN ('SUCCEEDED', 'FAILED');

CREATE OR REPLACE VIEW attested_artifacts AS
SELECT
  json_extract_scalar(detail, '$.service')        AS service,
  json_extract_scalar(detail, '$.source.commit')  AS commit_sha,
  json_extract_scalar(detail, '$.artifact.digest') AS digest,
  from_iso8601_timestamp(json_extract_scalar(detail, '$.builtAt')) AS built_at
FROM delivery_events
WHERE source = 'acme.paved-road' AND "detail-type" = 'ArtifactAttested';
