"""CodeDeploy BeforeAllowTraffic hook for Lambda.

Invokes the new version directly with a synthetic request and reports the
result to CodeDeploy. Failed -> CodeDeploy stops and the alias never moves.
"""
import json
import os

import boto3

lam = boto3.client("lambda")
cd = boto3.client("codedeploy")


def handler(event, _context):
    status = "Failed"
    try:
        resp = lam.invoke(
            FunctionName=os.environ["TARGET_FUNCTION"],
            Qualifier=os.environ["TARGET_VERSION"],
            Payload=json.dumps({"synthetic": True, "path": "/health/deep"}).encode(),
        )
        body = json.loads(resp["Payload"].read() or b"{}")
        if resp.get("FunctionError") is None and body.get("statusCode") == 200:
            status = "Succeeded"
        print({"function_error": resp.get("FunctionError"), "body": body})
    finally:
        cd.put_lifecycle_event_hook_execution_status(
            deploymentId=event["DeploymentId"],
            lifecycleEventHookExecutionId=event["LifecycleEventHookExecutionId"],
            status=status,
        )
    return {"status": status}
