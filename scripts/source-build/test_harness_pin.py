#!/usr/bin/env python3
"""Fail-closed tests for the shared Harness identity reader."""
from __future__ import annotations

import json
import pathlib
import shutil
import tempfile
import unittest

from harness_pin import candidate_lock, framework_packages, read_harness_identity

BASE = {
    "baseline": "9.9.9-rc.9",
    "upstream": {
        "commit": "0123456789abcdef0123456789abcdef01234567",
        "rootVersion": "9.9.9-rc.9",
        "packageManager": "pnpm@9.9.9",
        "enginesNode": "^22.19.0 || >=24.0.0",
    },
}


class HarnessPinTest(unittest.TestCase):
    def test_current_framework_matches_upstream(self):
        lock = candidate_lock("0.4.0-rc.1")
        self.assertEqual(lock, candidate_lock(None))
        self.assertEqual(lock["commit"], "a27af8b2726eccfcbdbffc1c79b5100248bb81bc")
        self.assertEqual(lock["piAi"], "1.11.0")
        self.assertEqual(lock["components"]["node-addon-require-builtin"], "0.1.10")
        self.assertEqual(framework_packages(lock), {
            "@deepseek-ai/cordis": "4.3.0", "@deepseek-ai/schemastery": "3.21.0",
            "@deepseek-ai/cosmokit": "1.11.0", "@deepseek-ai/cordis-plugin-timer": "1.4.0",
            **{"@deepseek-ai/cordis-plugin-" + name: "1.3.0" for name in ("group", "hmr", "include", "loader")},
        })
        self.assertEqual(set(lock["terminalAssets"]), {"tool-pwsh/lib/index.js", "client-ui-tool/lib/client.js"})

    def test_archived_pins_are_evidence_only(self):
        current = candidate_lock(None)
        self.assertEqual(current["version"], read_harness_identity().version)
        self.assertEqual(current["commit"], read_harness_identity().commit)
        for code in (1, 2, 4, 5):
            archived = json.loads(pathlib.Path(__file__).with_name(f"harness-rc{code}.json").read_bytes())
            self.assertEqual(archived["version"], f"0.3.0-rc.{code}")
            self.assertNotEqual(archived["commit"], current["commit"])
            with self.assertRaisesRegex(ValueError, "unsupported candidate"):
                candidate_lock(archived["version"])
        for version in ("", "latest", "0.4.0", "0.4.0-rc.2", "0.3.0-rc.3", "../harness-rc4.json"):
            with self.assertRaisesRegex(ValueError, "unsupported candidate"):
                candidate_lock(version)

    def write(self, overrides: dict[str, object] | None = None) -> pathlib.Path:
        contract = json.loads(json.dumps(BASE))
        for key, value in (overrides or {}).items():
            if key == "baseline":
                contract["baseline"] = value
            else:
                contract["upstream"][key] = value
        directory = pathlib.Path(tempfile.mkdtemp(prefix="harness-pin-"))
        self.addCleanup(shutil.rmtree, directory, True)
        path = directory / "contract.json"
        path.write_text(json.dumps(contract), encoding="utf-8")
        return path

    def test_returns_exact_identity(self) -> None:
        identity = read_harness_identity(self.write())
        self.assertEqual(identity.commit, BASE["upstream"]["commit"])
        self.assertEqual(identity.version, BASE["baseline"])
        self.assertEqual(identity.package_manager, "pnpm@9.9.9")

    def test_rejects_abbreviated_commit(self) -> None:
        with self.assertRaisesRegex(ValueError, "full lowercase Git commit"):
            read_harness_identity(self.write({"commit": "0123456"}))

    def test_rejects_moving_or_mismatched_version(self) -> None:
        with self.assertRaisesRegex(ValueError, "exact -rc release version"):
            read_harness_identity(self.write({"baseline": "9.9.9"}))
        with self.assertRaisesRegex(ValueError, "disagrees with upstream.rootVersion"):
            read_harness_identity(self.write({"rootVersion": "9.9.9-rc.8"}))

    def test_rejects_unpinned_toolchain(self) -> None:
        with self.assertRaisesRegex(ValueError, "exact pnpm version"):
            read_harness_identity(self.write({"packageManager": "pnpm"}))
        with self.assertRaisesRegex(ValueError, "enginesNode"):
            read_harness_identity(self.write({"enginesNode": ""}))


if __name__ == "__main__":
    unittest.main()
