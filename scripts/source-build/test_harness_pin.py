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
    def test_rc4_framework_overrides_preserve_shared_dependencies(self):
        lock = candidate_lock("0.3.0-rc.4")
        self.assertEqual(lock["components"]["node-addon-require-builtin"], "0.1.10")
        self.assertEqual(lock["vendor"]["undici"], "8.12.4")
        self.assertEqual(framework_packages(lock), {
            "@deepseek-ai/cordis": "4.2.1", "@deepseek-ai/schemastery": "3.20.1",
            "@deepseek-ai/cosmokit": "1.10.1", "@deepseek-ai/cordis-plugin-timer": "1.3.1",
            **{"@deepseek-ai/cordis-plugin-" + name: "1.2.1" for name in ("group", "hmr", "include", "loader")},
        })

    def test_only_reviewed_candidates_share_the_android_base(self) -> None:
        default = candidate_lock(None)
        self.assertEqual(default["version"], read_harness_identity().version)
        self.assertEqual(default["commit"], read_harness_identity().commit)
        self.assertEqual(candidate_lock("0.3.0-rc.1")["version"], "0.3.0-rc.1")
        rc2 = candidate_lock("0.3.0-rc.2")
        rc4 = candidate_lock("0.3.0-rc.4")
        self.assertEqual(rc4["commit"], "22a53e17f6b4c38096bfa655da76c46f2f9887b3")
        self.assertEqual(rc4["nodeBases"], default["nodeBases"])
        for abi in ("arm64", "x86_64"):
            self.assertNotEqual(rc4["assetsSha256"][abi], rc2["assetsSha256"][abi])
        rc5 = candidate_lock("0.3.0-rc.5")
        self.assertEqual(rc5["commit"], "42235f1263a2e7bd2e07617d27f498dcbb77a261")
        self.assertEqual(rc5["nodeBases"], default["nodeBases"])
        self.assertEqual(framework_packages(rc5), framework_packages(rc4))
        self.assertEqual(set(rc5["terminalAssets"]), {"tool-pwsh/lib/index.js", "client-ui-tool/lib/client.js"})
        for abi in ("arm64", "x86_64"):
            self.assertNotEqual(rc5["assetsSha256"][abi], rc4["assetsSha256"][abi])
        for version in ("", "latest", "0.3.0-rc.3", "../harness-rc4.json"):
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
