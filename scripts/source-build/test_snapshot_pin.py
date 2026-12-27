"""Snapshot lock tests use small in-memory inventories, no Android tools."""
from hashlib import sha256
import io
import json
from pathlib import Path
import runpy
import tarfile
import unittest
from unittest.mock import patch
import warnings
import zipfile

from harness_pin import CURRENT_VERSION, candidate_lock

gate = runpy.run_path(str(Path(__file__).with_name("check-snapshot-pin.py")))
root = gate["ENGINE"] + "package.json"
node = gate["NODE"]
nested = gate["ENGINE"] + "node_modules/@deepseek-ai/dsh-agent-loop/package.json"


def manifest(version, name="@deepseek-ai/dsh"):
    return json.dumps(dict(name=name, version=version)).encode()


def snapshot(entries):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:xz") as archive:
        for name, content in entries:
            entry = tarfile.TarInfo(name)
            entry.size = len(content)
            archive.addfile(entry, io.BytesIO(content))
    data.seek(0)
    return data


class SnapshotPinTest(unittest.TestCase):
    def setUp(self):
        runtime = gate["ANDROID"]["runtime"]
        patcher = patch.dict(runtime["arm64"], {node: sha256(b"reviewed").hexdigest()})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.entries = [(node, b"reviewed"), (root, manifest(CURRENT_VERSION))]

    def check(self, entries, abi="arm64"):
        return gate["check_snapshot"](snapshot(entries), abi, CURRENT_VERSION)

    def test_engine_and_node_must_both_match(self):
        self.assertEqual(self.check(self.entries), 1)
        for entries in [self.entries[:1], self.entries[1:], self.entries + [("./" + node, b"reviewed")],
                        [(node, b"v24.18.0"), self.entries[1]],
                        [self.entries[0], (root, manifest("0.4.0"))],
                        self.entries + [(nested, manifest("0.3.0-rc.2", "@deepseek-ai/dsh-agent-loop"))]]:
            with self.assertRaises(ValueError):
                self.check(entries)
        with self.assertRaisesRegex(ValueError, "Android Node"):
            self.check(self.entries, "x86_64")

    def test_only_the_current_hard_manifest_bound_to_the_actual_snapshot_is_accepted(self):
        data = snapshot(self.entries).getvalue()
        pin = candidate_lock(CURRENT_VERSION)
        identity = {k: pin[k] for k in ("version", "commit", "lockSha256", "packagesSha256")}
        hard = dict(schema=2, complete=True, fingerprint=sha256(data).hexdigest(), harness=identity)

        def check(snapshots=1, manifests=1, **changes):
            blob = io.BytesIO()
            with zipfile.ZipFile(blob, "w") as archive, warnings.catch_warnings():
                warnings.filterwarnings("ignore", "Duplicate name:", UserWarning)
                for _ in range(snapshots):
                    archive.writestr(gate["SNAPSHOT"], data)
                for _ in range(manifests):
                    archive.writestr(gate["HARD_MANIFEST"], json.dumps({**hard, **changes}))
            blob.seek(0)
            return gate["check_apk"](blob, "arm64", CURRENT_VERSION)

        self.assertEqual(check(), 1)
        for count in [0, 2]:
            for key in ["snapshots", "manifests"]:
                with self.assertRaisesRegex(ValueError, "ambiguous"):
                    check(**{key: count})
        for key in identity:
            with self.assertRaisesRegex(ValueError, "hard manifest"):
                check(harness={**identity, key: "unreviewed"})
        for changes in [dict(complete=False), dict(schema=1), dict(fingerprint="0" * 64)]:
            with self.assertRaisesRegex(ValueError, "hard manifest"):
                check(**changes)
