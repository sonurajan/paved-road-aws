#!/usr/bin/env python3
"""Fail if any npm lockfile entry resolves from a host other than the approved CodeArtifact domain.

CodeArtifact is the single upstream proxy: public packages enter only through its
upstream connection, where a package-origin control blocks newly published versions
from being mixed with internal names (dependency-confusion defence).
"""
import argparse
import json
import pathlib
import sys
from urllib.parse import urlparse


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--allowed", required=True)
    ap.add_argument("--lockfile", default="package-lock.json")
    a = ap.parse_args()
    path = pathlib.Path(a.lockfile)
    if not path.exists():
        print(f"no {a.lockfile}; skipping (non-npm project)")
        return 0
    bad = []
    for name, meta in json.loads(path.read_text()).get("packages", {}).items():
        url = meta.get("resolved")
        if url and urlparse(url).hostname != a.allowed:
            bad.append((name, url))
    for name, url in bad:
        print(f"UNAPPROVED SOURCE {name}: {url}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
