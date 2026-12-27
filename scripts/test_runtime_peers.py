import json
from pathlib import Path
import unittest
from unittest.mock import patch

import runtime_peers


class RuntimePeerTest(unittest.TestCase):
    def test_registered_plugins_are_injected_verbatim(self):
        root = Path(__file__).resolve().parents[1]
        contract = json.loads((root / 'scripts/contract.json').read_text(encoding='utf-8'))
        for row in contract['inserted']:
            path = root / row["repo"] / "package.json"
            with self.subTest(plugin=row['pkg']):
                original = path.read_bytes()
                self.assertEqual(json.loads(original)['name'], row['pkg'])
                self.assertIs(runtime_peers.runtime_manifest(original), original)
                self.assertEqual(path.read_bytes(), original)

    def test_reject_drift_in_every_dependency_section(self):
        packages, baseline, _ = runtime_peers._policy()
        original = {"name": sorted(packages)[0]}
        for section in ("peerDependencies", "dependencies", "optionalDependencies", "devDependencies"):
            for name, version in [("@deepseek-ai/dsh", "0.4.0"), ("@deepseek-ai/dsh-tools", "0.3.0-rc.2"),
                                  ("@deepseek-ai/dsh-agent", "^" + baseline), ("@deepseek-ai/cordis", "*"),
                                  ("@deepseek-ai/schemastery", "latest")]:
                with self.subTest(section=section, name=name), self.assertRaisesRegex(ValueError, 'wrong ' + section):
                    runtime_peers.runtime_manifest(json.dumps({**original, section: {name: version}}).encode())

    def test_runtime_override_cannot_hide_version_drift(self):
        runtime_peers._policy.cache_clear()
        self.addCleanup(runtime_peers._policy.cache_clear)
        gaps = json.dumps({"gaps": [{"runtimePeers": {"@deepseek-ai/dsh": {"to": "latest"}}}]})
        with patch.object(Path, 'read_text', side_effect=['{}', gaps]):
            with self.assertRaisesRegex(ValueError, 'rewrites are retired'):
                runtime_peers._policy()

    def test_unregistered_manifest_bytes_stay_verbatim(self):
        raw = b'{ "name": "@dsh-android/unchanged" }\r\n'
        self.assertIs(runtime_peers.runtime_manifest(raw), raw)


if __name__ == "__main__":
    unittest.main()
