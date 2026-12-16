#!/usr/bin/env bash
# BuildAndAttest: the only place an artifact is built. Runs in CodeBuild in the
# Delivery account. Every step is a gate: any non-zero exit stops the pipeline.
# Output: artifact-manifest.json (digest or signed zip location) consumed by synth.
set -euo pipefail

: "${ARTIFACT_KIND:?}" "${EVIDENCE_BUCKET:?}" "${GATE_VERSION:?}"
SERVICE="${SERVICE:-$(basename "$CODEBUILD_SRC_DIR")}"
COMMIT="${CODEBUILD_RESOLVED_SOURCE_VERSION:?}"
REGISTRY="222222222222.dkr.ecr.${AWS_REGION}.amazonaws.com"
EVIDENCE_PREFIX="s3://${EVIDENCE_BUCKET}/builds/${SERVICE}/${COMMIT}"
mkdir -p reports/junit evidence

echo "== Gate 1: secret scan (fails on any finding; no allow-list without a security exception)"
gitleaks detect --source . --redact --report-format sarif --report-path evidence/secrets.sarif

echo "== Gate 2: unit tests with JUnit report (CodeBuild report group 'unit-tests')"
make test JUNIT_OUT=reports/junit/unit.xml

echo "== Gate 3: dependency source policy: packages only from CodeArtifact"
aws codeartifact login --tool npm --domain acme --domain-owner 222222222222 --repository approved-upstreams >/dev/null
python3 pipelines/security/check_lockfile_sources.py --allowed "acme-222222222222.d.codeartifact.${AWS_REGION}.amazonaws.com"

if [[ "$ARTIFACT_KIND" == "container" ]]; then
  REPO="${ECR_REPOSITORY:?}"
  echo "== Build container (BuildKit, pinned base image by digest)"
  docker build --pull --provenance=false -t "${REGISTRY}/${REPO}:${COMMIT}" .
  TARGET="${REGISTRY}/${REPO}:${COMMIT}"
  SBOM_ARGS=(container --image "$TARGET")
else
  echo "== Build Lambda zip"
  make package OUT=dist/function.zip
  SBOM_ARGS=(directory --path .)
fi

echo "== Gate 4: SBOM (CycloneDX) + vulnerability scan with Amazon Inspector"
inspector-sbomgen "${SBOM_ARGS[@]}" --outfile evidence/sbom.cdx.json
aws inspector-scan scan-sbom --sbom file://evidence/sbom.cdx.json --output-format CYCLONE_DX_1_5 > evidence/scan.json
python3 pipelines/security/check_vulns.py \
  --scan evidence/scan.json \
  --policy pipelines/security/vuln-policy.yaml \
  --exceptions pipelines/security/exceptions.yaml \
  --service "$SERVICE"

if [[ "$ARTIFACT_KIND" == "container" ]]; then
  echo "== Publish by digest. ECR managed signing (AWS Signer) signs on push."
  aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY"
  docker push "$TARGET"
  DIGEST=$(aws ecr describe-images --registry-id 222222222222 --repository-name "$REPO" \
             --image-ids imageTag="$COMMIT" --query 'imageDetails[0].imageDigest' --output text)
  echo "== Gate 5: signature must exist before anything can deploy"
  for i in $(seq 1 12); do
    STATUS=$(aws ecr describe-image-signing-status --registry-id 222222222222 --repository-name "$REPO" \
               --image-id imageDigest="$DIGEST" --query 'signingStatuses[0].status' --output text || true)
    [[ "$STATUS" == "COMPLETE" ]] && break
    sleep 5
  done
  [[ "$STATUS" == "COMPLETE" ]] || { echo "image not signed (status=$STATUS)"; exit 1; }
  jq -n --arg r "$REPO" --arg d "$DIGEST" --arg c "$COMMIT" --arg s "${EVIDENCE_PREFIX}/sbom.cdx.json" \
     '{repository:$r, digest:$d, commit:$c, sbomUri:$s}' > artifact-manifest.json
else
  echo "== Sign Lambda zip with AWS Signer"
  KEY="${SERVICE}/unsigned/${COMMIT}.zip"
  VER=$(aws s3api put-object --bucket acme-signed-artifacts-222222222222 --key "$KEY" --body dist/function.zip --query VersionId --output text)
  JOB=$(aws signer start-signing-job --profile-name acme_release_signing \
          --source "s3={bucketName=acme-signed-artifacts-222222222222,key=${KEY},version=${VER}}" \
          --destination "s3={bucketName=acme-signed-artifacts-222222222222,prefix=${SERVICE}/signed/}" \
          --query jobId --output text)
  aws signer wait successful-signing-job --job-id "$JOB"
  SIGNED_KEY=$(aws signer describe-signing-job --job-id "$JOB" --query 'signedObject.s3.key' --output text)
  SIGNED_VER=$(aws s3api head-object --bucket acme-signed-artifacts-222222222222 --key "$SIGNED_KEY" --query VersionId --output text)
  jq -n --arg k "$SIGNED_KEY" --arg v "$SIGNED_VER" --arg c "$COMMIT" --arg s "${EVIDENCE_PREFIX}/sbom.cdx.json" \
     '{bucket:"acme-signed-artifacts-222222222222", key:$k, objectVersion:$v, commit:$c, sbomUri:$s}' > artifact-manifest.json
fi

echo "== Evidence: provenance record (SLSA-style) + all gate outputs, written to Object Lock bucket"
jq -n --arg svc "$SERVICE" --arg c "$COMMIT" --arg b "$CODEBUILD_BUILD_ARN" --arg g "$GATE_VERSION" \
      --arg src "$CODEBUILD_SOURCE_REPO_URL" --slurpfile m artifact-manifest.json \
      '{_type:"acme.provenance/v1", service:$svc, source:{repo:$src, commit:$c}, builder:{id:$b, gateVersion:$g},
        artifact:$m[0], builtAt:(now|todate)}' > evidence/provenance.json
aws s3 cp evidence/ "${EVIDENCE_PREFIX}/" --recursive
aws events put-events --entries "$(jq -nc --arg d "$(cat evidence/provenance.json)" \
  '[{Source:"acme.paved-road", DetailType:"ArtifactAttested", Detail:$d, EventBusName:"arn:aws:events:ap-southeast-1:333333333333:event-bus/acme-delivery-events"}]')"
