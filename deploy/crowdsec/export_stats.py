"""Publish only aggregate counters. No Docker socket in the shop or worker."""
import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


ROOT = Path("/opt/3dprinta/shared/security")
POLICY = Path(__file__).with_name("policy") / "geo.json"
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


def flags(value):
    if not isinstance(value, dict) or set(value) != {"denyCN", "denyUA"} or any(
            type(v) is not bool for v in value.values()):
        raise ValueError("Invalid GeoIP settings")
    return value


def publish(target, payload):
    with tempfile.NamedTemporaryFile(mode="w", dir=target.parent, delete=False) as out:
        try:
            json.dump(payload, out, separators=(",", ":"), allow_nan=False)
            os.fchmod(out.fileno(), 0o644)
            out.close()
            os.replace(out.name, target)
        finally:
            Path(out.name).unlink(missing_ok=True)


def sync_policy():
    # Fixed read-only query under the shop's runtime role. The web application
    # has neither a writable policy mount nor access to the Docker socket.
    sql = """SET ROLE sidzen_runtime; SET default_transaction_read_only TO on;
        SET statement_timeout TO '2s';
        SELECT COALESCE((SELECT value FROM public."SiteSetting"
                         WHERE key='security.waf_geo'), '{"denyCN":true,"denyUA":true}'::jsonb)::text;"""
    raw = docker("exec", "3dprinta-db-1", "psql", "-X", "-Aqt", "-v", "ON_ERROR_STOP=1",
                 "-U", "3dprinta", "-d", "3dprinta", "-c", sql)
    if len(raw) > 512:
        raise ValueError("Invalid policy length")
    desired = flags(json.loads(raw))
    if not POLICY.exists() or POLICY.read_text() != json.dumps(desired, separators=(",", ":")):
        publish(POLICY, desired)


def geo_summary(geo):
    month = geo["database"]
    if (type(geo["policyReady"]) is not bool
            or not re.fullmatch(r"(?:20[0-9]{2}-(?:0[1-9]|1[0-2]))?", month)):
        raise ValueError("Invalid GeoIP status")
    result = flags({k: geo[k] for k in ("denyCN", "denyUA")})
    result.update(database=month, policyReady=geo["policyReady"], blocked=count(geo["blocked"]))
    for field, pattern in (("requestsByCountry", "[A-Z]{2}"), ("blockedByCountry", "CN|UA")):
        values = geo[field]
        if not isinstance(values, dict) or len(values) > 260 or not all(re.fullmatch(pattern, k) for k in values):
            raise ValueError("Invalid country counters")
        result[field] = {k: count(v) for k, v in values.items()}
    return result


def history(data):
    if data["mode"] == "offline":
        return []
    now = datetime.datetime.fromisoformat(data["updatedAt"])
    denied = data["blocked"] + data["scannerDenied"] + data["rateLimited"] + data.get("geo", {}).get("blocked", 0)
    current = dict(at=data["updatedAt"], requests=data["requests"], denied=denied)
    points = []
    try:
        path = ROOT / "waf.json"
        if path.stat().st_size <= 32768:
            previous = json.loads(path.read_bytes())
            elapsed = (now - datetime.datetime.fromisoformat(previous["updatedAt"])).total_seconds()
            # Discard gaps and restarts, including a restart with higher counters.
            if (0 < elapsed < 180 and previous["mode"] != "offline" and
                    abs(data["uptimeSeconds"] - previous["uptimeSeconds"] - elapsed) < 5):
                for point in previous["history"][-59:]:
                    when = datetime.datetime.fromisoformat(point["at"])
                    if 0 < (now - when).total_seconds() <= 3600:
                        points.append(dict(at=when.isoformat(), requests=count(point["requests"]),
                                           denied=count(point["denied"])))
    except (OSError, KeyError, TypeError, ValueError, OverflowError):
        points = []
    if points and (points[-1]["requests"] > current["requests"] or points[-1]["denied"] > denied):
        points = []
    return points + [current]


def summarize(stats):
    if stats["mode"] not in ("monitor", "enforce") or stats["crs"] not in ("monitor", "canary", "enforce"):
        raise ValueError("Invalid mode")
    result = dict({name: count(stats[name]) for name in FIELDS},
                  mode=stats["mode"], crs=stats["crs"], engineErrors=count(stats["engine_errors"]),
                  rateByGroup={name: count(stats["rateByGroup"][name]) for name in GROUPS})
    if "geo" in stats:
        result["geo"] = geo_summary(stats["geo"])
    return result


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


def export(dashboard):
    if dashboard:
        try:
            sync_policy()
        except (OSError, ValueError, TypeError, subprocess.SubprocessError):
            print("GeoIP policy sync failed. Keeping the last valid policy.", file=sys.stderr)
    data = snapshot()
    data.update(version=1, updatedAt=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"))
    # Preserve the strict v1 format for alert workers during upgrades and rollback.
    publish(ROOT / "stats.json", {k: v for k, v in data.items() if k != "geo"})
    if dashboard:
        publish(ROOT / "waf.json", dict(data, history=history(data)))


if __name__ == "__main__":
    export("--waf" in sys.argv)
