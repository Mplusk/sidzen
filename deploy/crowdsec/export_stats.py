"""Publish only aggregate counters. No Docker socket in the shop or worker."""
import datetime
import json
import os
from pathlib import Path
import subprocess
import tempfile


ROOT = Path("/opt/3dprinta/shared/security")
GATEWAY = "sidzen-waf-gateway-1"
ENGINE = "sidzen-waf-engine-1"
FIELDS = ("uptimeSeconds", "requests", "blocked", "crsBlocked", "crsObserved",
          "scannerSignals", "scannerBans", "scannerDenied", "rateLimited", "timeouts", "saturated")
GROUPS = ("catalog", "search", "auth", "cart", "api", "dynamic", "maps", "pickup", "images", "static")


def docker(*args):
    return subprocess.check_output(["docker", *args], timeout=6, stdin=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL)


def count(value):
    if type(value) is not int or not 0 <= value < 2 ** 53:
        raise ValueError("Invalid counter")
    return value


def summarize(stats):
    if stats["mode"] not in ("monitor", "enforce") or stats["crs"] not in ("monitor", "canary", "enforce"):
        raise ValueError("Invalid mode")
    return dict({name: count(stats[name]) for name in FIELDS},
                mode=stats["mode"], crs=stats["crs"], engineErrors=count(stats["engine_errors"]),
                rateByGroup={name: count(stats["rateByGroup"][name]) for name in GROUPS})


def snapshot():
    try:
        stats = summarize(json.loads(docker("exec", GATEWAY, "/gateway", "stats")))
        active = docker("exec", "3dprinta-proxy-1", "wget", "-qO-", "http://127.0.0.1:2019/config/")
        health = docker("inspect", "-f", "{{.State.Health.Status}}", ENGINE, GATEWAY)
        if (health.split() != [b"healthy", b"healthy"] or b"sidzen-waf-gateway:8080" not in active
                or b"sidzen-waf-gateway:8081" not in active):
            stats["mode"] = "offline"
        return stats
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        return dict.fromkeys(FIELDS, 0) | dict(mode="offline", crs="monitor", engineErrors=0, rateByGroup={})


if __name__ == "__main__":
    data = snapshot()
    data.update(version=1, updatedAt=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"))
    with tempfile.NamedTemporaryFile(mode="w", dir=ROOT, delete=False) as out:
        json.dump(data, out)
        os.fchmod(out.fileno(), 0o644)
    os.replace(out.name, ROOT / "stats.json")
