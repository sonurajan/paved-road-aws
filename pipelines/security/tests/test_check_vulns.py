import json
import pathlib
import subprocess
import sys
import unittest

HERE = pathlib.Path(__file__).parent
ROOT = HERE.parent
SCRIPT = ROOT / "check_vulns.py"


def run(today, service="orders-api"):
    out = HERE / f"decision-{today}.json"
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), "--scan", str(HERE / "sample-scan.json"), "--policy", str(ROOT / "vuln-policy.yaml"),
         "--exceptions", str(ROOT / "exceptions.yaml"), "--service", service, "--today", today, "--out", str(out)],
        capture_output=True, text=True)
    decision = json.loads(out.read_text())
    out.unlink()
    return proc.returncode, decision


class VulnGateTest(unittest.TestCase):
    def test_expired_exception_blocks_again(self):
        code, d = run("2026-12-16")
        self.assertEqual(code, 1)
        blocked = {f["id"] for f in d["blocked"]}
        # CVE-2026-22222's exception expired on 2026-11-30, so it blocks again.
        self.assertIn("CVE-2026-22222", blocked)
        self.assertIn("EXC-2026-0098", d["expired_exceptions"])

    def test_active_exception_is_recorded_not_silent(self):
        _, d = run("2026-12-16")
        self.assertEqual([f["id"] for f in d["excepted"]], ["CVE-2026-11111"])
        self.assertEqual(d["excepted"][0]["exception"], "EXC-2026-0142")

    def test_known_exploited_blocks_even_when_low(self):
        _, d = run("2026-12-16")
        self.assertIn("CVE-2026-44444", {f["id"] for f in d["blocked"]})

    def test_high_without_fix_only_warns(self):
        _, d = run("2026-12-16")
        self.assertIn("CVE-2026-33333", {f["id"] for f in d["warned"]})

    def test_exceptions_do_not_leak_across_services(self):
        _, d = run("2026-12-16", service="payments-fn")
        self.assertIn("CVE-2026-11111", {f["id"] for f in d["blocked"]})

    def test_after_expiry_everything_blocks(self):
        _, d = run("2027-02-01")
        self.assertEqual(d["excepted"], [])


if __name__ == "__main__":
    unittest.main()
