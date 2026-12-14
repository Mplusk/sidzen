"""Tests run without Docker, the host filesystem, or network access."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest import mock


PATH = Path(__file__).with_name("export_stats.py")
spec = importlib.util.spec_from_file_location("sidzen_export_stats", PATH)
exporter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(exporter)


def input_stats():
    result = {name: index for index, name in enumerate(exporter.FIELDS, 1)}
    result.update(mode="enforce", crs="canary", engine_errors=12,
                  rateByGroup={name: index for index, name in enumerate(exporter.GROUPS, 1)})
    return result


ACTIVE = b'{"upstreams": ["sidzen-waf-gateway:8080", "sidzen-waf-gateway:8081"]}'
HEALTHY = b"healthy\nhealthy\n"


class ExportStatsTests(unittest.TestCase):
    def test_geo_rules_are_two_booleans_only_and_bad_updates_keep_the_last_policy(self):
        desired = {"denyCN": True, "denyUA": False}
        with tempfile.TemporaryDirectory() as d, mock.patch.object(exporter, "POLICY", Path(d) / "policy.json"), \
                mock.patch.object(exporter, "docker") as docker, mock.patch("os.fchmod", create=True):
            docker.return_value = json.dumps(desired).encode()
            exporter.sync_policy()
            self.assertIn("SET ROLE sidzen_runtime", docker.call_args.args[-1])
            self.assertIn("security.waf_geo", docker.call_args.args[-1])
            for bad in ({"denyCN": True}, desired | {"mode": "monitor"}, desired | {"denyUA": 1}, []):
                docker.return_value = json.dumps(bad).encode()
                with self.assertRaises(ValueError):
                    exporter.sync_policy()
                self.assertEqual(json.loads(exporter.POLICY.read_bytes()), desired)

    def test_only_aggregate_data_in_dashboard_and_no_change_to_legacy_stats(self):
        raw = input_stats()
        raw.update(geo=dict(denyCN=True, denyUA=True, policyReady=True, blocked=6, database="2026-12",
                            requestsByCountry={"CN": 6, "RU": 100}, blockedByCountry={"CN": 6, "UA": 0},
                            ip="192.0.2.1"))
        with tempfile.TemporaryDirectory() as d, mock.patch.object(exporter, "ROOT", Path(d)), \
                mock.patch.object(exporter, "sync_policy"), mock.patch("os.fchmod", create=True), \
                mock.patch.object(exporter, "docker", side_effect=[json.dumps(raw).encode(), ACTIVE, HEALTHY]):
            exporter.export(True)
            data = json.loads((Path(d) / "waf.json").read_bytes())
            expected = raw["blocked"] + raw["scannerDenied"] + raw["rateLimited"] + 6
            self.assertEqual(data["history"][0]["denied"], expected)
            self.assertEqual(data["geo"]["blockedByCountry"]["CN"], 6)
            self.assertNotIn("192.0.2.1", json.dumps(data))
            self.assertNotIn("geo", json.loads((Path(d) / "stats.json").read_bytes()))
        for field in ("requestsByCountry", "blockedByCountry"):
            with self.assertRaises(ValueError):
                exporter.geo_summary(raw["geo"] | {field: {"192.0.2.1": 1}})

    def test_history_resets_on_restart_or_outage(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(exporter, "ROOT", Path(d)):
            data = exporter.summarize(input_stats())
            data.update(updatedAt="2026-12-01T10:00:00+00:00", uptimeSeconds=500)
            data["history"] = exporter.history(data)
            (Path(d) / "waf.json").write_text(json.dumps(data))
            data.update(updatedAt="2026-12-01T10:01:00+00:00", uptimeSeconds=560)
            self.assertEqual(len(exporter.history(data)), 2)
            self.assertEqual(len(exporter.history(data | {"uptimeSeconds": 1})), 1)
            self.assertEqual(exporter.history(data | {"mode": "offline"}), [])

    def test_summarize_allows_only_bounded_aggregate_fields(self):
        raw = input_stats()
        raw.update(ip="192.0.2.1", uri="/private")
        raw["rateByGroup"]["unknown"] = 999
        data = exporter.summarize(raw)
        self.assertEqual(set(data), set(exporter.FIELDS) | {"mode", "crs", "engineErrors", "rateByGroup"})
        self.assertEqual(data["engineErrors"], 12)
        self.assertEqual(data["rateByGroup"], {name: raw["rateByGroup"][name] for name in exporter.GROUPS})
        self.assertNotIn("192.0.2.1", json.dumps(data))
        self.assertNotIn("unknown", data["rateByGroup"])

    def test_rejects_bad_counters_modes_and_missing_groups(self):
        for value in (True, False, -1, 2 ** 53, 1.5, "1", None):
            for name in ("requests", "engine_errors"):
                with self.subTest(value=value, field=name):
                    raw = input_stats()
                    raw[name] = value
                    with self.assertRaises(ValueError):
                        exporter.summarize(raw)
        for key, value in (("mode", "offline"), ("crs", "unknown")):
            raw = input_stats()
            raw[key] = value
            with self.assertRaises(ValueError):
                exporter.summarize(raw)
        raw = input_stats()
        del raw["rateByGroup"]["auth"]
        with self.assertRaises(KeyError):
            exporter.summarize(raw)
        raw = input_stats()
        raw["rateByGroup"]["auth"] = -1
        with self.assertRaises(ValueError):
            exporter.summarize(raw)

    def test_healthy_stats_and_explicit_docker_arguments(self):
        output = [json.dumps(input_stats()).encode(), ACTIVE, HEALTHY]
        with mock.patch.object(exporter.subprocess, "check_output", side_effect=output) as docker:
            data = exporter.snapshot()
        self.assertEqual(data["mode"], "enforce")
        self.assertEqual(data["crs"], "canary")
        self.assertEqual(data["requests"], input_stats()["requests"])
        self.assertEqual(docker.call_count, 3)
        for call in docker.call_args_list:
            self.assertEqual(call.args[0][0], "docker")
            self.assertEqual(call.kwargs["timeout"], 6)
            self.assertEqual(call.kwargs["stdin"], subprocess.DEVNULL)
            self.assertEqual(call.kwargs["stderr"], subprocess.DEVNULL)

    def test_unhealthy_or_proxy_without_each_upstream_is_offline(self):
        for active, health in ((ACTIVE, b"unhealthy\nhealthy"), (ACTIVE, b"healthy"),
                               (b"sidzen-waf-gateway:8080", HEALTHY),
                               (b"sidzen-waf-gateway:8081", HEALTHY)):
            with self.subTest(active=active, health=health):
                with mock.patch.object(exporter, "docker", side_effect=[json.dumps(input_stats()).encode(), active, health]):
                    self.assertEqual(exporter.snapshot()["mode"], "offline")

    def test_errors_fail_closed_to_offline_and_do_not_leak_input(self):
        broken = copy.deepcopy(input_stats())
        broken["requests"] = -1
        failures = [b"not json", json.dumps(broken).encode(), OSError("private data"),
                    subprocess.TimeoutExpired("docker", 6), subprocess.CalledProcessError(1, "docker")]
        for bad in failures:
            with self.subTest(bad=type(bad).__name__):
                with mock.patch.object(exporter, "docker", side_effect=[bad]):
                    data = exporter.snapshot()
                self.assertEqual(data["mode"], "offline")
                self.assertEqual(data["requests"], 0)
                self.assertEqual(data["rateByGroup"], {})
                self.assertNotIn("private data", json.dumps(data))

    def test_proxy_or_health_errors_also_fall_back_to_offline(self):
        raw = json.dumps(input_stats()).encode()
        for replies in ([raw, subprocess.TimeoutExpired("docker", 6)],
                        [raw, ACTIVE, subprocess.CalledProcessError(1, "docker")]):
            with self.subTest(stage=len(replies)):
                with mock.patch.object(exporter, "docker", side_effect=replies):
                    result = exporter.snapshot()
                self.assertEqual(result["mode"], "offline")
                self.assertEqual(result["blocked"], 0)

    def test_main_writes_restricted_atomic_json(self):
        original_named = tempfile.NamedTemporaryFile
        original_replace = os.replace
        with tempfile.TemporaryDirectory() as directory:
            calls = []
            def named(*args, **kwargs):
                self.assertEqual(kwargs["dir"], exporter.ROOT)
                kwargs["dir"] = directory
                return original_named(*args, **kwargs)
            def replace(source, target):
                calls.append((source, target))
                original_replace(source, Path(directory) / "stats.json")
            with mock.patch("subprocess.check_output", side_effect=[json.dumps(input_stats()).encode(), ACTIVE, HEALTHY]), \
                 mock.patch("tempfile.NamedTemporaryFile", side_effect=named), \
                 mock.patch("os.fchmod", create=True) as chmod, mock.patch("os.replace", side_effect=replace):
                runpy.run_path(str(PATH), run_name="__main__")
            data = json.loads((Path(directory) / "stats.json").read_text())
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][1], exporter.ROOT / "stats.json")
            chmod.assert_called_once()
            self.assertEqual(chmod.call_args.args[1], 0o644)
            self.assertEqual(data["version"], 1)
            self.assertTrue(data["updatedAt"].endswith("+00:00"))
            self.assertEqual(data["mode"], "enforce")


if __name__ == "__main__":
    unittest.main()
