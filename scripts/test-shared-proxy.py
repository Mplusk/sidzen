"""Fixture-only tests for scripts/shared-proxy.py, without Docker or network access."""
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("proxy", Path(__file__).with_name("shared-proxy.py"))
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class SharedProxyTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        proxy.ROOT = Path(tmp.name)
        self.old = proxy.ROOT / "releases" / ("a" * 40)
        self.new = proxy.ROOT / "releases" / ("b" * 40)
        self.shared = proxy.ROOT / "shared/kontorka-gateway"
        self.shared.mkdir(parents=True)
        (self.shared.parent / "compose.override.yaml").touch()
        for release in (self.old, self.new):
            (release / "deploy/caddy").mkdir(parents=True)
            (release / "compose.yaml").write_bytes(
                b"services:\n  proxy:\n    image: caddy:2-alpine\n  app:\n    image: " + release.name.encode() + b"\n")
        (self.new / ".compose-proxy-networks.yaml").touch()
        self.mounted = {}
        self.info = {
            "Mounts": [], "State": {"Status": "running"},
            "Config": {"Labels": {"com.docker.compose.config-hash": "matching"}},
            "NetworkSettings": {"Networks": {"shop_default": {}, "external_one": {}}},
        }
        self.model = {
            "services": {"proxy": {"networks": {"default": {}, "other": {}}, "volumes": []}},
            "networks": {"default": {"name": "shop_default"}, "other": {"name": "external_one"}},
        }
        for dest, path in ((proxy.BASE, self.old / proxy.CADDYFILE), (proxy.MAIN, self.shared / "Caddyfile"),
                           (proxy.SITE, self.shared / "site.caddy")):
            path.write_bytes(dest.encode())
            self.mounted[dest] = path.read_bytes()
            self.info["Mounts"].append({"Destination": dest, "Source": str(path), "Type": "bind", "RW": False})
            candidate = self.new / proxy.CADDYFILE if dest == proxy.BASE else path
            candidate.write_bytes(path.read_bytes())
            self.model["services"]["proxy"]["volumes"].append(
                {"target": dest, "source": str(candidate), "type": "bind", "read_only": True})
        self.live = b'{"active":true}'
        mock = patch.object(proxy, "docker", self.docker)
        mock.start()
        self.addCleanup(mock.stop)

    def docker(self, *args, env=None):
        if args[0] == "compose":
            self.assertEqual(env["SHOP_IMAGE_TAG"], self.new.name)
            self.assertIn(str(self.new / "compose.yaml"), args)
            self.assertIn(str(self.shared.parent / "compose.override.yaml"), args)
            self.assertIn(str(self.new / ".compose-proxy-networks.yaml"), args)
            directory = args[args.index("--project-directory") + 1]
            if args[-1] == "--hash=proxy":
                self.assertEqual(directory, str(self.old))
                return b"proxy matching\n"
            self.assertEqual(directory, str(self.new))
            return json.dumps(self.model).encode()
        self.assertEqual(args[:2], ("exec", proxy.PROXY))
        if args[2] == "cat":
            return self.mounted[args[3]]
        if args[2] == "wget":
            return self.live
        self.assertEqual(args[2:4], ("caddy", "adapt"))
        return b'{"active": true}'

    def test_only_app_changed(self):
        self.assertTrue(proxy.reusable(self.info, self.new))
        self.assertEqual(proxy.pinned(self.info["Mounts"]), self.old)

    def test_proxy_stopped(self):
        self.info["State"]["Status"] = "exited"
        self.assertFalse(proxy.reusable(self.info, self.new))
        self.assertEqual(proxy.pinned(self.info["Mounts"]), self.old)

    def test_base_requires_exact_bytes(self):
        path = self.new / proxy.CADDYFILE
        path.write_bytes(path.read_bytes() + b"\n")
        self.assertFalse(proxy.reusable(self.info, self.new))

    def test_changed_shared_file_or_stale_inode(self):
        for dest in (proxy.MAIN, proxy.SITE, proxy.BASE):
            with self.subTest(dest=dest), patch.dict(self.mounted, {dest: b"different"}):
                self.assertFalse(proxy.reusable(self.info, self.new))

    def test_changed_live_config(self):
        self.live = b'{"active":false}'
        self.assertFalse(proxy.reusable(self.info, self.new))

    def test_changed_network(self):
        self.model["networks"]["other"]["name"] = "external_two"
        self.assertFalse(proxy.reusable(self.info, self.new))

    def test_changed_service(self):
        path = self.new / "compose.yaml"
        path.write_bytes(path.read_bytes().replace(b"caddy:2-alpine", b"other"))
        self.assertFalse(proxy.reusable(self.info, self.new))

    def test_changed_overlay(self):
        self.info["Config"]["Labels"]["com.docker.compose.config-hash"] = "different"
        self.assertFalse(proxy.reusable(self.info, self.new))

    def test_changed_mount(self):
        self.model["services"]["proxy"]["volumes"][1]["read_only"] = False
        self.assertFalse(proxy.reusable(self.info, self.new))

    def test_standalone_proxy(self):
        self.info["Mounts"].pop(0)
        self.assertIsNone(proxy.pinned(self.info["Mounts"]))
        self.assertFalse(proxy.reusable(self.info, self.new))

    def test_absence_distinguished_from_inspection_error(self):
        error = subprocess.CalledProcessError(1, ["docker", "inspect"])
        with patch.object(proxy, "docker", side_effect=[error, b""]):
            self.assertEqual(proxy.main(["pinned"]), 0)
        with patch.object(proxy, "docker", side_effect=[error, b"existing\n"]):
            with self.assertRaises(subprocess.CalledProcessError):
                proxy.main(["pinned"])


if __name__ == "__main__":
    unittest.main()
