import copy
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import runtime_peers


class RuntimePeerTest(unittest.TestCase):
    def setUp(self):
        self.version, self.policy = runtime_peers._policy()
        self.assertTrue(self.policy)

    def test_projection_changes_only_the_registered_peers_and_never_edits_source(self):
        for pkg, gap in self.policy.items():
            path = Path(__file__).resolve().parents[1] / gap["repo"] / "package.json"
            original = path.read_bytes()
            manifest = json.loads(original)
            self.assertEqual(manifest["name"], pkg)
            for peer, change in gap["runtimePeers"].items():
                self.assertEqual(manifest["peerDependencies"][peer], change["from"])
                manifest["peerDependencies"][peer] = "0.2.2-rc.3 || " + self.version
            projected = runtime_peers.runtime_manifest(original)
            self.assertEqual(json.loads(projected), manifest)
            self.assertEqual(path.read_bytes(), original)
            with self.assertRaises(ValueError):
                runtime_peers.runtime_manifest(projected)

    def test_unknown_source_or_target_and_unregistered_changes_are_rejected(self):
        pkg = next(iter(self.policy))
        gap = self.policy[pkg]
        peer = next(iter(gap["runtimePeers"]))
        path = Path(__file__).resolve().parents[1] / gap["repo"] / "package.json"
        for mutate in ("from", "to", "accepted"):
            policy = copy.deepcopy(self.policy)
            if mutate == "accepted":
                policy[pkg][mutate] = []
            else:
                policy[pkg]["runtimePeers"][peer][mutate] = "*"
            with patch.object(runtime_peers, "_policy", return_value=(self.version, policy)):
                with self.assertRaises(ValueError):
                    runtime_peers.runtime_manifest(path.read_bytes())

    def test_unregistered_manifest_bytes_stay_verbatim(self):
        raw = b'{ "name": "@dsh-android/unchanged" }\r\n'
        self.assertEqual(runtime_peers.runtime_manifest(raw), raw)


if __name__ == "__main__":
    unittest.main()
