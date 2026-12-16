"""ECS deployment lifecycle hook (POST_TEST_TRAFFIC_SHIFT).

Calls the green revision through the internal test listener. Returning
hookStatus FAILED makes ECS roll back before any production traffic moves.
"""
import os
import urllib.request

ATTEMPTS = 5


def handler(event, _context):
    url = os.environ["TEST_URL"]
    ok = 0
    for _ in range(ATTEMPTS):
        try:
            with urllib.request.urlopen(url, timeout=5) as resp:  # noqa: S310 - internal test listener
                ok += 1 if resp.status == 200 else 0
        except Exception as exc:  # noqa: BLE001 - any failure counts as a failed probe
            print(f"probe failed: {exc}")
    status = "SUCCEEDED" if ok == ATTEMPTS else "FAILED"
    print({"probes_ok": ok, "attempts": ATTEMPTS, "status": status})
    return {"hookStatus": status}
