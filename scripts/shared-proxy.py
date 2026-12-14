"""Check the running shared Caddy before deploying a shop-only release."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys


ROOT = Path("/opt/3dprinta")
PROXY = "3dprinta-proxy-1"
BASE = "/etc/caddy/base/Caddyfile"
MAIN = "/etc/caddy/Caddyfile"
SITE = "/etc/caddy/kontorka/site.caddy"
CADDYFILE = "deploy/caddy/Caddyfile"


def docker(*args, env=None):
    # Never print inspect, environment, rendered Compose or live Caddy data.
    return subprocess.check_output(
        ["docker", *args], env=env, stdin=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, timeout=20,
    )


def pinned(mounts):
    """Protect the actual bind source even when the proxy is stopped or changed."""
    for mount in mounts:
        if mount["Destination"] == BASE:
            relative = Path(mount["Source"]).relative_to(ROOT / "releases")
            if not re.fullmatch(r"[a-zA-Z0-9_-]+", relative.parts[0]):
                raise ValueError("unexpected base mount")
            return ROOT / "releases" / relative.parts[0]
    return None


def proxy_section(release):
    # Conservative guard for our two-space services layout, including fields
    # masked by host overrides. Unsupported layouts use the normal deployment.
    content = (release / "compose.yaml").read_bytes()
    matches = re.findall(rb"(?m)^  proxy:\r?\n(?:^    .*\n|^\r?\n)+", content)
    if len(matches) != 1:
        raise ValueError("unexpected proxy section")
    return matches[0]


def compose_config(release, directory, *options):
    shared = ROOT / "shared"
    args = ["compose", "--project-name", "3dprinta", "--project-directory", str(directory),
            "--env-file", str(shared / ".env.production"), "--file", str(release / "compose.yaml")]
    for overlay in (shared / "compose.override.yaml", release / ".compose-proxy-networks.yaml"):
        if overlay.is_file():
            args.extend(["--file", str(overlay)])
    return docker(*args, "config", *options, env={**os.environ, "SHOP_IMAGE_TAG": release.name})


def reusable(info, release):
    old = pinned(info["Mounts"])
    if not old or info["State"]["Status"] != "running" or info["State"].get("Paused"):
        return False
    if proxy_section(old) != proxy_section(release):
        return False
    # Normalize only the release directory for Compose's service hash. The
    # candidate's real bind sources and physical network names are checked below.
    expected = info["Config"]["Labels"]["com.docker.compose.config-hash"]
    if compose_config(release, old, "--hash=proxy").decode().split() != ["proxy", expected]:
        return False
    model = json.loads(compose_config(release, release, "--format", "json"))
    proxy = model["services"]["proxy"]
    networks = {model["networks"][key]["name"] for key in proxy["networks"]}
    if not networks or networks != set(info["NetworkSettings"]["Networks"]):
        return False
    shared = ROOT / "shared/kontorka-gateway"
    mounted = {m["Destination"]: m for m in info["Mounts"]}
    desired = {m["target"]: m for m in proxy["volumes"]}
    for dest, source in ((BASE, old / CADDYFILE), (MAIN, shared / "Caddyfile"), (SITE, shared / "site.caddy")):
        current, target = mounted[dest], desired[dest]
        candidate = release / CADDYFILE if dest == BASE else source
        if (current["Type"] != "bind" or current["RW"] or Path(current["Source"]) != source
                or target["type"] != "bind" or not target.get("read_only") or Path(target["source"]) != candidate):
            return False
        # A file replaced by rename can leave a bind mount on a stale inode.
        content = candidate.read_bytes()
        if source.read_bytes() != content or docker("exec", PROXY, "cat", dest) != content:
            return False
    # In-place edits share the inode but may not have been reloaded.
    adapted = docker("exec", PROXY, "caddy", "adapt", "--config", MAIN, "--adapter", "caddyfile")
    live = docker("exec", PROXY, "wget", "-qO-", "http://127.0.0.1:2019/config/")
    return json.loads(adapted) == json.loads(live)


def main(args):
    try:
        info = json.loads(docker("inspect", PROXY))[0]
    except subprocess.CalledProcessError:
        # A first installation can be retried before any proxy exists. Only
        # a successful independent inventory can distinguish that from an error.
        if args == ["pinned"] and not docker("ps", "-aq", "--filter", f"name=^/{PROXY}$").strip():
            return 0
        raise
    if args == ["pinned"]:
        print(pinned(info["Mounts"]) or "")
        return 0
    if len(args) == 2 and args[0] == "reuse":
        return 0 if reusable(info, Path(args[1])) else 1
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, KeyError, TypeError, IndexError, subprocess.SubprocessError):
        # A failed check means full deployment, or no release pruning.
        sys.exit(1)
