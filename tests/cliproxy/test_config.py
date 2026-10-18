#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.14"
# dependencies = ["pyyaml"]
# ///
"""Offline tests with temporary homes. Requires uv and chezmoi."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

import yaml

SOURCE = Path(__file__).resolve().parents[2]
MANAGED = ".chezmoitemplates/cliproxy/managed.yaml"
DATA = ('[data]\ndev = true\ndesktop = "none"\nprofile = "personal"\nhostname = "fixture"\n'
        'email = "fixture@example.invalid"\nform_factor = "server"\nosid = "arch"\n')


class CliproxyConfigTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="cliproxy-config-test-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.home = self.root / "home with spaces"
        self.target = self.home / ".config/cliproxy/config.yaml"
        self.target.parent.mkdir(parents=True)
        self.config = self.root / "chezmoi.toml"
        self.config.write_text(DATA)
        self.env = {"HOME": str(self.home), "PATH": os.environ["PATH"]}
        self.command = [shutil.which("chezmoi"), "--source", str(SOURCE),
                        "--destination", str(self.home), "--config", str(self.config),
                        "--persistent-state", str(self.root / "state.boltdb")]

    def chezmoi(self, *args, check=True):
        return subprocess.run(self.command + list(args), env=self.env, cwd=self.home,
                              text=True, capture_output=True, check=check)

    def render(self):
        return yaml.safe_load(self.chezmoi("cat", str(self.target)).stdout)

    def managed(self):
        return yaml.safe_load((SOURCE / MANAGED).read_text())

    def test_managed_keys_win_and_local_keys_survive(self):
        self.target.write_text("server:\n  host: 0.0.0.0\n  port: 8317\n  github-token: local\n"
                               "management:\n  allow-remote: true\n  secret-key: $2a$10$hash\n"
                               "access:\n  api-keys: [local-key]\n"
                               "routing:\n  session-affinity-subagents: true\n  retry:\n"
                               "    max-retry-credentials: 5\n"
                               "observability:\n  logs:\n    debug: true\n    error-logs-max-files: 7\n")
        value = self.render()
        managed = self.managed()
        self.assertEqual(value["server"]["host"], managed["server"]["host"])
        self.assertIs(value["management"]["allow-remote"], False)
        self.assertIs(value["routing"]["session-affinity-subagents"], False)
        self.assertEqual(value["routing"]["retry"]["max-retry-credentials"], 0)
        self.assertIs(value["observability"]["logs"]["debug"], False)
        self.assertEqual(value["server"]["github-token"], "local")
        self.assertEqual(value["management"]["secret-key"], "$2a$10$hash")
        self.assertEqual(value["access"]["api-keys"], ["local-key"])
        self.assertEqual(value["observability"]["logs"]["error-logs-max-files"], 7)

    def test_missing_destination_is_created_private(self):
        self.target.parent.rmdir()
        self.chezmoi("apply", "--exclude", "scripts", str(self.target.parent))
        self.assertEqual(yaml.safe_load(self.target.read_text()), self.managed())
        self.assertEqual(self.target.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.target.parent.stat().st_mode & 0o777, 0o700)

    def test_invalid_destination_yaml_aborts(self):
        self.target.write_text("server: [broken")
        result = self.chezmoi("apply", "--exclude", "scripts", str(self.target), check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.target.read_text(), "server: [broken")

    def test_dev_gate(self):
        self.config.write_text(DATA.replace("dev = true", "dev = false"))
        managed = self.chezmoi("managed").stdout.splitlines()
        for path in (".config/cliproxy/config.yaml", ".config/containers/systemd/cliproxy.container"):
            self.assertNotIn(path, managed)


if __name__ == "__main__":
    unittest.main()
