"""Round-trip the actual streaming injector, including format and failure boundaries."""

import io
import lzma
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

from android_snapshot_archive import rewriting_snapshot


class SnapshotArchiveTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.src, self.dst = self.root / "src.tar.xz", self.root / "dst.tar.xz"
        self.patch = self.root / "patch.yml"
        self.patch.write_bytes(b"[]\n")

    def inject(self):
        return subprocess.run(
            [sys.executable, str(Path(__file__).with_name("inject-all.py")),
             str(self.src), str(self.dst), str(self.patch)],
            env={**os.environ, "DSH_INJECT_PRESET": "0"}, capture_output=True,
        )

    def test_compact_paths_and_extended_metadata(self):
        prefix = "usr/lib/node_modules/" + "deep/" * 23
        compact = prefix + "entry.js"
        attrs = prefix + "extended.js"
        unicode_path = prefix + "原生.js"
        too_long = prefix + "long/" * 32 + "mod.js"
        link = prefix + "link"
        data = {
            compact: b"#!bin/node\n" + b"abcdef" * 100_000,
            attrs: b"attr",
            unicode_path: b"\x7fELF",
            too_long: b"",
            "home/.dsh/profiles/web/package.json": b'{"dependencies":{}}\n',
            "usr/short": b"#",
        }
        with tarfile.open(self.src, "w:xz", preset=0) as archive:
            folder = tarfile.TarInfo(prefix)
            folder.type = tarfile.DIRTYPE
            archive.addfile(folder)
            for name, body in data.items():
                item = tarfile.TarInfo(name)
                item.size = len(body)
                if name == attrs:
                    item.pax_headers = {"comment": "kept"}
                    item.mtime = 1234.125
                archive.addfile(item, io.BytesIO(body))
            item = tarfile.TarInfo(link)
            item.type, item.linkname = tarfile.SYMTYPE, too_long
            archive.addfile(item)
        result = self.inject()
        self.assertEqual(result.returncode, 0, result.stderr)
        with tarfile.open(self.dst, "r:xz") as archive:
            entries = {}
            for item in archive:
                entries[item.name] = item
                if item.isfile():
                    body = archive.extractfile(item).read()
                    self.assertEqual(body, data[item.name])
                    self.assertEqual(item.mode, 0o700 if body.startswith((b"#!", b"\x7fELF")) else 0o600)
            self.assertEqual(set(entries), set(data) | {prefix.rstrip("/"), link})
            self.assertEqual(entries[link].linkname, too_long)
            self.assertTrue(entries[prefix.rstrip("/")].isdir())
            self.assertEqual(entries[attrs].mtime, 1234.125)
            self.assertEqual(entries[attrs].pax_headers["comment"], "kept")
            self.assertEqual(entries[compact].offset_data - entries[compact].offset, 512)
            for name in (attrs, too_long, unicode_path, link):
                self.assertGreater(entries[name].offset_data - entries[name].offset, 512)
        first = self.dst.read_bytes()
        self.assertEqual(self.inject().returncode, 0)
        self.assertEqual(first, self.dst.read_bytes())

    def test_bad_xz_tail_never_publishes(self):
        raw = io.BytesIO()
        with tarfile.open(fileobj=raw, mode="w") as archive:
            archive.addfile(tarfile.TarInfo("usr/empty"))
        # Force the bad footer past the tar reader's look-ahead window.
        self.src.write_bytes(lzma.compress(raw.getvalue() + bytes(512 * 1024), preset=0)[:-5])
        self.dst.write_bytes(b"last successful output")
        self.assertNotEqual(self.inject().returncode, 0)
        self.assertEqual(self.dst.read_bytes(), b"last successful output")
        self.assertFalse(list(self.root.glob("*.part")))

    def test_aborted_rewrite_cleans_up(self):
        with tarfile.open(self.src, "w:xz", preset=0) as archive:
            archive.addfile(tarfile.TarInfo("usr/empty"))
        with self.assertRaisesRegex(OSError, "injection failure"):
            with rewriting_snapshot(self.src, self.dst, 0):
                raise OSError("injection failure")
        self.assertFalse(self.dst.exists())
        self.assertFalse(list(self.root.glob("*.part")))


if __name__ == "__main__":
    unittest.main()
