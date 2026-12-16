#!/usr/bin/env bash
# Runs every local check. No AWS account or credentials needed.
# Requires: node 20+, python 3.11+ (pyyaml), cfn-guard v3, kyverno CLI, graphviz + `pip install diagrams` (diagram only).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GUARD="${CFN_GUARD:-cfn-guard}"
KYVERNO="${KYVERNO:-kyverno}"
export CDK_DISABLE_CLI_TELEMETRY=true

echo "== 1. CDK: type-check, unit tests, synth (offline)"
cd "$ROOT/cdk"
npm ci --no-audit --no-fund >/dev/null
npx tsc --noEmit -p .
npx jest --silent
npx cdk synth --quiet >/dev/null && echo "synth OK"

echo "== 2. cfn-guard: rule unit tests + synthesised templates"
"$GUARD" test --rules-file "$ROOT/policies/guard/acme-paved-road.guard" --test-data "$ROOT/policies/guard/tests/acme-paved-road_tests.yaml" >/dev/null && echo "guard rule tests OK"
"$GUARD" validate --data "$ROOT/cdk/cdk.out" --rules "$ROOT/policies/guard/acme-paved-road.guard" --show-summary fail

echo "== 3. Kyverno policy tests"
"$KYVERNO" test "$ROOT/policies/kyverno/tests"

echo "== 4. Vulnerability gate (expiring exceptions)"
cd "$ROOT" && python3 -m unittest discover -s pipelines/security/tests

echo "== 5. Syntax: shell, Python, JSON, YAML"
bash -n pipelines/buildspecs/build-and-attest.sh pipelines/eks/deploy-rollout.sh
python3 -m py_compile pipelines/buildspecs/check_sod.py pipelines/security/*.py cdk/lambda/hooks/*.py
python3 - <<'PY'
import glob, json, yaml
for f in glob.glob("**/*.json", recursive=True):
    if "node_modules" in f or "cdk.out" in f:
        continue
    json.load(open(f))
for f in glob.glob("pipelines/**/*.yaml", recursive=True) + glob.glob("policies/**/*.yaml", recursive=True):
    list(yaml.safe_load_all(open(f)))
print("json/yaml OK")
PY
echo "ALL CHECKS PASSED"
