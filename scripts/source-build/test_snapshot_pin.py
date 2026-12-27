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

from harness_pin import CURRENT_VERSION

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

    def test_only_one_embedded_snapshot_is_accepted(self):
        data = snapshot(self.entries).getvalue()
        for count in [0, 1, 2]:
            blob = io.BytesIO()
            with zipfile.ZipFile(blob, "w") as archive, warnings.catch_warnings():
                warnings.filterwarnings("ignore", "Duplicate name:", UserWarning)
                for _ in range(count):
                    archive.writestr(gate["SNAPSHOT"], data)
            blob.seek(0)
            if count == 1:
                self.assertEqual(gate["check_apk"](blob, "arm64", CURRENT_VERSION), 1)
            else:
                with self.assertRaisesRegex(ValueError, "ambiguous"):
                    gate["check_apk"](blob, "arm64", CURRENT_VERSION)
