"""Acme paved-road delivery platform on AWS: mandatory architecture diagram.

Render:  pip install diagrams  &&  (graphviz installed)  &&  python3 architecture.py
Output:  architecture.png (and architecture.svg via the second render)

Legend (edge colours):
  black solid   = source / build / artifact flow
  blue solid    = cross-account deployment (assume deploy role)
  green solid   = production user traffic (ingress)
  orange dashed = evidence and telemetry
  red dashed    = preventive control applied (SCP, admission, code signing, Guard Hook)
Cluster borders are trust boundaries. Ownership is in each cluster label.
"""
import sys

from diagrams import Cluster, Diagram, Edge
from diagrams.aws.compute import ECR, ECS, EKS, Fargate, Lambda
from diagrams.aws.devtools import Codebuild, Codepipeline, Codedeploy
from diagrams.aws.general import Users, User
from diagrams.aws.integration import Eventbridge
from diagrams.aws.management import Cloudtrail, Cloudwatch, Config, ControlTower, Organizations, Cloudformation
from diagrams.aws.network import ELB, NATGateway, Endpoint
from diagrams.aws.security import IAM, KMS, SecurityHub, Inspector, SingleSignOn, Guardduty
from diagrams.aws.storage import S3
from diagrams.aws.analytics import Athena, KinesisDataFirehose, Quicksight
from diagrams.aws.database import Aurora
from diagrams.onprem.vcs import Git

fmt = sys.argv[1] if len(sys.argv) > 1 else "png"
graph_attr = {"label": "Acme paved-road delivery platform on AWS (ap-southeast-1)\nLegend: black = build/artifact flow | blue = cross-account deploy (assume role) | green = customer ingress | grey = egress | orange dashed = evidence/telemetry | red dashed = preventive control | cluster border = trust boundary, label = owner", "labelloc": "t", "fontsize": "22", "splines": "spline", "pad": "0.4", "nodesep": "0.45", "ranksep": "0.9", "compound": "true", "fontname": "Sans-Serif"}

CL = {"fontsize": "20", "fontname": "Sans-Serif bold"}
build = Edge(color="black")
deploy = Edge(color="#1f5fbf", style="bold")
traffic = Edge(color="#2e8b57", style="bold")
evidence = Edge(color="#e08a00", style="dashed")
control = Edge(color="#c0392b", style="dashed")

with Diagram("Acme paved-road delivery platform on AWS (ap-southeast-1)", filename="architecture", outformat=fmt,
             show=False, direction="LR", graph_attr=graph_attr,
             node_attr={"fontsize": "17"}, edge_attr={"fontsize": "15"}):
    devs = Users("40 product teams\n(own app code + stage)")
    idp = User("Corporate IdP\n(SAML + SCIM)")
    customers = Users("Customers\n(internet)")

    with Cluster("External source host  [trust boundary: outside AWS]", graph_attr=CL):
        git = Git("Team repos +\nplatform repo\n(branch protection,\nreviewed PRs)")

    with Cluster("AWS Organization  o-acme0example   [owner: Platform + Security]", graph_attr=CL):
        org = Organizations("Organizations\n+ SCPs")
        ct = ControlTower("Control Tower\nAccount Factory")
        sso = SingleSignOn("IAM Identity Center\nDeveloper / ReadOnlyOps /\nEmergencyChange (TEAM, 2h)")

        with Cluster("Security OU   [owner: Security]", graph_attr=CL):
            with Cluster("Log Archive 333333333333", graph_attr=CL):
                trail = Cloudtrail("Org CloudTrail")
                bus = Eventbridge("acme-delivery-events\n(org-only bus)")
                fh = KinesisDataFirehose("Firehose")
                ev = S3("Evidence bucket\nObject Lock (compliance)\n400-day retention")
                kms = KMS("KMS CMK")
                ath = Athena("Athena\nDORA + control metrics")
                qs = Quicksight("Dashboards")
            with Cluster("Audit 444444444444", graph_attr=CL):
                sh = SecurityHub("Security Hub")
                gd = Guardduty("GuardDuty")
                cfg = Config("Config\n(drift + rules)")

        with Cluster("Infrastructure OU   [owner: Platform]", graph_attr=CL):
            with Cluster("Delivery 111111111111", graph_attr=CL):
                cp = Codepipeline("CodePipeline V2\n(paved-road template v1.x)")
                cb = Codebuild("BuildAndAttest\ntests, secrets, SBOM,\nInspector scan, sign")
                gate = Cloudformation("IaCPolicyGate\ncfn-guard + approval\n+ SoD check")
            with Cluster("Artifacts 222222222222", graph_attr=CL):
                ecr = ECR("ECR (immutable)\n+ managed signing\n(AWS Signer)")
                insp = Inspector("Inspector\nenhanced scanning")
                s3a = S3("Signed Lambda\nzips")
                ca = S3("CodeArtifact\n(approved upstreams)")

        with Cluster("Workloads Prod OU   [team owns app; platform owns guardrails]", graph_attr=CL):
            with Cluster("orders-prod 400000000003  (ECS)", graph_attr=CL):
                with Cluster("Region ap-southeast-1: 3 AZs = failure domains", graph_attr=CL):
                    alb = ELB("ALB :443\nprod rule (blue/green TGs)\n+ VPC-only test rule")
                    ecs = Fargate("ECS Fargate\nCANARY 10% / 10 min\nalarm rollback")
                    db = Aurora("Aurora\n(expand/contract\nmigrations)")
                    nat = NATGateway("Egress: NAT GW per AZ\n+ Network Firewall\nallow-list")
                    vpce = Endpoint("VPC endpoints\nECR, S3, logs, STS\n(no internet path)")
                cw = Cloudwatch("CloudWatch alarms\n5xx rate, p99, per TG")
            with Cluster("payments-prod 500000000003  (Lambda)", graph_attr=CL):
                lam = Lambda("Lambda alias 'live'\ncode signing ENFORCE")
                cdd = Codedeploy("CodeDeploy\nCanary10Percent5Minutes")
            with Cluster("catalog-prod 600000000003  (EKS)", graph_attr=CL):
                eks = EKS("EKS + Argo Rollouts\nKyverno: signature,\ndigest, non-root")

        with Cluster("Workloads NonProd OU  (dev / staging per team: same templates)", graph_attr=CL):
            nonprod = ECS("dev + staging\naccounts")

    # Identity
    idp >> Edge(label="federation") >> sso
    devs >> Edge(label="PR") >> git
    sso >> Edge(label="read-only prod;\ntime-bound elevation", style="dotted") >> alb

    # Build and artifact flow
    git >> Edge(label="CodeConnections\nwebhook") >> cp >> build >> cb
    cb >> Edge(label="deps only via") >> ca
    cb >> Edge(label="push by digest") >> ecr
    cb >> build >> s3a
    ecr >> insp
    cb >> build >> gate

    # Deployment (cross-account roles, build once / promote same digest)
    gate >> Edge(color="#1f5fbf", style="bold", label="assume cdk deploy role\n(trusts 111111111111 only)") >> nonprod
    gate >> deploy >> ecs
    gate >> deploy >> cdd >> lam
    gate >> deploy >> eks
    ecr >> Edge(color="#1f5fbf", label="pull by digest\n(org-only policy)") >> ecs

    # Production traffic
    customers >> Edge(color="#2e8b57", style="bold", label="HTTPS") >> alb >> traffic >> ecs >> db
    ecs >> Edge(color="#7f8c8d", label="egress (allow-listed)") >> nat
    ecs >> Edge(color="#7f8c8d", style="dotted", label="private AWS APIs") >> vpce
    cw >> Edge(color="#c0392b", style="dashed", label="ALARM -> rollback") >> ecs

    # Controls
    org >> Edge(color="#c0392b", style="dashed", label="SCP: prod writes only\nby pipeline / break-glass") >> ecs
    ct >> Edge(style="dotted") >> org

    # Evidence and telemetry
    for src in (cp, cb, cdd, ecs, eks):
        src >> evidence >> bus
    trail >> evidence >> ev
    bus >> evidence >> fh >> evidence >> ev
    kms >> Edge(style="dotted") >> ev
    ev >> evidence >> ath >> qs
    insp >> evidence >> sh
    gd >> evidence >> sh
    cfg >> evidence >> sh
