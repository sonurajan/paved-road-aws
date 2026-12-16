#!/usr/bin/env python3
"""Vulnerability gate.

Reads an Amazon Inspector `scan-sbom` result (or the simplified sample format
used in tests), applies the severity/fix/KEV policy, honours unexpired
exceptions for this service only, and exits 1 if anything blocks.
Writes a JSON decision record so the evidence store shows *why* a build passed.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import sys

try:
    import yaml  # type: ignore
except ImportError:  # pragma: no cover
    sys.exit("PyYAML is required: pip install pyyaml")


NS = "amazon:inspector:sbom_scanner"


def load_findings(scan: dict) -> list[dict]:
    """Normalise Inspector CycloneDX vulnerabilities into simple dicts."""
    out = []
    for v in scan.get("sbom", scan).get("vulnerabilities", []):
        ratings = v.get("ratings") or [{}]
        props = {p["name"]: p["value"] for p in v.get("properties", [])}
        out.append({
            "id": v["id"],
            "severity": (ratings[0].get("severity") or "unknown").upper(),
            # Property names per Inspector's CycloneDX namespace documentation.
            "fix_available": any(k.startswith(f"{NS}:fixed_version:") and val for k, val in props.items()),
            "known_exploited": bool(props.get(f"{NS}:cisa_kev_date_added")),
            "exploit_available": str(props.get(f"{NS}:exploit_available", "")).lower() == "true",
            "affects": [a.get("ref") for a in v.get("affects", [])],
        })
    return out


def matches(rule: dict, f: dict) -> bool:
    return all(f.get(k) == val for k, val in rule.items())


def active_exceptions(exceptions: list[dict], service: str, today: dt.date) -> tuple[dict, list[dict]]:
    active, expired = {}, []
    for e in exceptions or []:
        if e.get("service") != service:
            continue
        expires = e["expires"] if isinstance(e["expires"], dt.date) else dt.date.fromisoformat(str(e["expires"]))
        (active.__setitem__(e["finding"], e) if expires >= today else expired.append(e))
    return active, expired


def decide(findings, policy, exceptions, service, today):
    active, expired = active_exceptions(exceptions, service, today)
    blocked, excepted, warned = [], [], []
    for f in findings:
        if any(matches(r, f) for r in policy["block"]):
            (excepted if f["id"] in active else blocked).append(f)
        elif any(matches(r, f) for r in policy.get("warn", [])):
            warned.append(f)
    return {
        "service": service, "date": today.isoformat(),
        "blocked": blocked, "excepted": [{**f, "exception": active[f["id"]]["id"]} for f in excepted],
        "warned": warned, "expired_exceptions": [e["id"] for e in expired],
        "decision": "FAIL" if blocked else "PASS",
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--scan", required=True)
    ap.add_argument("--policy", required=True)
    ap.add_argument("--exceptions", required=True)
    ap.add_argument("--service", required=True)
    ap.add_argument("--today", default=None, help="override date (tests)")
    ap.add_argument("--out", default="evidence/vuln-decision.json")
    a = ap.parse_args(argv)
    today = dt.date.fromisoformat(a.today) if a.today else dt.date.today()
    with open(a.scan) as fh:
        findings = load_findings(json.load(fh))
    with open(a.policy) as fh:
        policy = yaml.safe_load(fh)
    with open(a.exceptions) as fh:
        exceptions = yaml.safe_load(fh)
    result = decide(findings, policy, exceptions, a.service, today)
    try:
        with open(a.out, "w") as fh:
            json.dump(result, fh, indent=2)
    except FileNotFoundError:
        pass
    for f in result["blocked"]:
        print(f"BLOCK {f['id']} {f['severity']} fix={f['fix_available']} kev={f['known_exploited']}")
    for f in result["excepted"]:
        print(f"EXCEPTED {f['id']} via {f['exception']}")
    for e in result["expired_exceptions"]:
        print(f"EXPIRED exception {e} no longer applies")
    print(f"decision={result['decision']}")
    return 1 if result["blocked"] else 0


if __name__ == "__main__":
    sys.exit(main())
