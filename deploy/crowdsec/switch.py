"""Gracefully enable/disable only SIDZEN's gateway, under the shop deployment lock."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


ROOT = Path("/opt/3dprinta")
HERE = Path(__file__).resolve().parent
PROXY = "3dprinta-proxy-1"
GATEWAY = "sidzen-waf-gateway-1"
IMPORT = b"        import /config/sidzen-waf/*.caddy\n"
DIRECT = b"        reverse_proxy app:3000 {\n"
TEST = "/crowdsec-test-NtktlJHV4TfBSK3wvlhiOBnl"
ARGS = ("--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile")


def run(*args):
    return subprocess.check_output(args, timeout=25, stdin=subprocess.DEVNULL)


def check(ok, error):
    if not ok:
        raise RuntimeError(error)


def caddy(command):
    return run("docker", "exec", PROXY, "caddy", command, *ARGS)


def live():
    return json.loads(run("docker", "exec", PROXY, "wget", "-qO-", "http://127.0.0.1:2019/config/"))


def status(path):
    return run("curl", "--max-time", "10", "--silent", "--show-error", "--noproxy", "*",
               "--resolve", "sidzen.shop:443:127.0.0.1", "-o", "/dev/null", "-w",
               "%{http_code}", "https://sidzen.shop" + path).decode()


def stats():
    return json.loads(run("docker", "exec", GATEWAY, "/gateway", "stats"))


def write_rule(target, content):
    if content is None:
        target.unlink(missing_ok=True)
    else:
        tmp = target.with_suffix(".tmp")
        tmp.write_bytes(content)
        tmp.chmod(0o644)
        tmp.replace(target)


def switch(enable):
    mounts = json.loads(run("docker", "inspect", "-f", "{{json .Mounts}}", PROXY))
    paths = {v["Destination"]: Path(v["Source"]) for v in mounts}
    base = paths.get("/etc/caddy/base/Caddyfile", paths.get("/etc/caddy/Caddyfile"))
    current = (ROOT / "current/deploy/caddy/Caddyfile").resolve()
    check(base == current or (base.is_relative_to(ROOT / "releases") and
          base.parts[-3:] == ("deploy", "caddy", "Caddyfile") and
          base.read_bytes() == current.read_bytes()), "Unexpected active release")
    rules = paths["/config"] / "sidzen-waf"
    rules.mkdir(mode=0o755, exist_ok=True)
    target = rules / "active.caddy"
    signals = rules / "signals"
    signals.mkdir(mode=0o755, exist_ok=True)
    blocked = signals / "blocked.caddy"
    check(not any(p != blocked for p in signals.glob("*.caddy")), "Unexpected signal rule")
    check(not any(p != target for p in rules.glob("*.caddy")), "Unexpected SIDZEN rule")
    original = base.read_bytes()
    previous = target.read_bytes() if target.exists() else None
    previous_blocked = blocked.read_bytes() if blocked.exists() else None
    check(original.count(DIRECT) == 1 and original.startswith(b"sidzen.shop {\n"),
          "Unexpected Caddyfile, no changes made")
    check(json.loads(caddy("adapt")) == live(), "Running proxy differs from disk, refusing to reload")
    if enable:
        for name in (GATEWAY, "sidzen-waf-engine-1"):
            check(run("docker", "inspect", "-f", "{{.State.Health.Status}}", name).strip() == b"healthy",
                  name + " is not healthy")
        network = json.loads(run("docker", "inspect", "-f", "{{json .NetworkSettings.Networks}}", GATEWAY))
        check("3dprinta_default" in network, "Gateway is not on the shop network")
        check(status("/api/health/") == "200" and status("/") == "200", "Shop preflight failed")
    backup = Path(tempfile.mkdtemp(prefix="before-switch-", dir=HERE.parent))
    (backup / "Caddyfile").write_bytes(original)
    if previous is not None:
        (backup / "active.caddy").write_bytes(previous)
    if previous_blocked is not None:
        (backup / "blocked.caddy").write_bytes(previous_blocked)
    print("Snapshot", backup, flush=True)
    try:
        # A single-file Docker bind mount must keep its inode.
        if enable and IMPORT not in original:
            base.write_bytes(original.replace(DIRECT, IMPORT + DIRECT))
        write_rule(target, (HERE / "active.caddy").read_bytes() if enable else None)
        write_rule(blocked, (HERE / "signals.caddy").read_bytes() if enable else None)
        caddy("validate")
        candidate = json.loads(caddy("adapt"))
        if enable:
            check("sidzen-waf-gateway:8081" in json.dumps(candidate), "Missing scanner integration")
        caddy("reload")
        check(live() == candidate, "Reload did not apply")
        if enable:
            time.sleep(3)
            before = stats()
            check(status("/api/health/") == "200" and status("/") == "200", "Shop failed after reload")
            verdict = status(TEST)
            after = stats()
            mode = after["mode"]
            metric = "blocked" if mode == "enforce" else "observed"
            check(after[metric] > before[metric] and (verdict == "403") == (mode == "enforce"),
                  "AppSec self-test failed")
            print(mode, metric, verdict)
    except BaseException:
        if base.read_bytes() != original:
            base.write_bytes(original)
        write_rule(target, previous)
        write_rule(blocked, previous_blocked)
        caddy("validate")
        caddy("reload")
        raise


if __name__ == "__main__":
    if os.geteuid() or sys.argv[1:] not in (["on"], ["off"]):
        sys.exit("Run as root: python3 switch.py on|off")
    with (ROOT / "deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        switch(sys.argv[1] == "on")
