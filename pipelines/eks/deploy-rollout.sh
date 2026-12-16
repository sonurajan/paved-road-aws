#!/usr/bin/env bash
# Applies the Rollout with the attested digest and blocks until analysis passes or aborts.
# The deployer role maps to an EKS access entry scoped to the team namespace only.
set -euo pipefail
DIGEST=$(jq -r .digest artifact-manifest.json)
CREDS=$(aws sts assume-role --role-arn "$DEPLOY_ROLE" --role-session-name "pipeline-${SERVICE}-${ENV_NAME}" \
          --source-identity "pipeline-${CODEBUILD_BUILD_NUMBER}" --query Credentials --output json)
export AWS_ACCESS_KEY_ID=$(jq -r .AccessKeyId <<<"$CREDS") AWS_SECRET_ACCESS_KEY=$(jq -r .SecretAccessKey <<<"$CREDS") AWS_SESSION_TOKEN=$(jq -r .SessionToken <<<"$CREDS")
aws eks update-kubeconfig --name "$CLUSTER" --alias "$CLUSTER"
sed "s|IMAGE_DIGEST|${DIGEST}|" pipelines/eks/rollout.yaml | kubectl apply -n "$SERVICE" -f -
# Exit non-zero if the canary analysis fails; Argo Rollouts has already shifted traffic back to stable.
kubectl argo rollouts status "$SERVICE" -n "$SERVICE" --timeout 40m
