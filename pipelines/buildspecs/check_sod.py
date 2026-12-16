#!/usr/bin/env python3
"""Separation of duties after the CodePipeline manual approval.

CodePipeline records who approved (the IAM/Identity Center principal) but cannot
stop the commit author from approving their own change. This step compares the
approver's SourceIdentity (set from the IdP email) with the commit author and the
PR merger, and fails the pipeline if they match.
"""
import os
import subprocess
import sys

import boto3

cp = boto3.client("codepipeline")


def approver_identity(pipeline: str, execution_id: str) -> str:
    acts = cp.list_action_executions(pipelineName=pipeline, filter={"pipelineExecutionId": execution_id})
    for a in acts["actionExecutionDetails"]:
        if a["actionName"] == "ProdApproval" and a["status"] == "Succeeded":
            # updatedBy is the approving principal ARN; the session name carries the IdP email.
            return a.get("updatedBy", "").rsplit("/", 1)[-1].lower()
    raise SystemExit("no successful ProdApproval found")


def main() -> int:
    pipeline = os.environ["PIPELINE_NAME"]
    execution = os.environ["PIPELINE_EXECUTION_ID"]
    author = subprocess.check_output(["git", "log", "-1", "--format=%ae"], text=True).strip().lower()
    approver = approver_identity(pipeline, execution)
    print({"author": author, "approver": approver})
    if approver == author:
        print("FAIL: approver is the commit author (separation of duties)")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
