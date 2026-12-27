import io
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import android_node_candidate as node


class CandidateTest(unittest.TestCase):
    def test_select_exact_package_revision_in_either_order(self):
        pin = {"version": "24.24.0", "arm64": "reviewed"}
        row = dict(Package="nodejs-lts", Architecture="aarch64", Version=pin["version"], SHA256="reviewed")
        other = [dict(row, Version="24.24.0-1"), dict(row, Architecture="x86_64"), dict(row, Package="other")]
        for records in ([row, *other], [*other, row]):
            self.assertIs(node.pinned_record(records, "nodejs-lts", "arm64", pin), row)
        with self.assertRaisesRegex(ValueError, "found 0"):
            node.pinned_record(other, "nodejs-lts", "arm64", pin)

    def test_signed_source_index_cannot_select_an_old_node_or_a_republished_build(self):
        pin = node.LOCK["packages"]["nodejs-lts"]
        row = dict(Package="nodejs-lts", Architecture="aarch64", Version="24.24.0-1", SHA256=pin["arm64"])
        old = dict(row, Version="24.18.0-1")
        for records in [[old, row], [row, old]]:
            self.assertIs(node.termux.source_records(records)["nodejs-lts"], row)
        for records in [[old], [dict(row, SHA256="wrong")], [row, row], [dict(row, Architecture="x86_64")]]:
            with self.assertRaises(ValueError):
                node.termux.source_records(records)

    def test_reject_duplicate_or_republished_revision(self):
        pin = {"version": "1", "x86_64": "reviewed"}
        row = dict(Package="libicu", Architecture="x86_64", Version="1", SHA256="reviewed")
        changed = dict(row, SHA256="changed")
        for duplicate in (row, changed):
            with self.assertRaisesRegex(ValueError, "found 2"):
                node.pinned_record([row, duplicate], "libicu", "x86_64", pin)
        with self.assertRaisesRegex(ValueError, "digest"):
            node.pinned_record([changed], "libicu", "x86_64", pin)

    def test_wrong_base_cannot_stage_or_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / "base"
            base.write_bytes(b"not a production archive")
            with self.assertRaisesRegex(ValueError, "production base"):
                node.stage("arm64", base, base, None, {})
            self.assertEqual(base.read_bytes(), b"not a production archive")

    def test_unsigned_package_bytes_rejected_before_extraction(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "bootstrap-aarch64.zip").write_bytes(b"forged")
            with self.assertRaisesRegex(ValueError, "keyring source"):
                node.payload("arm64", Path(tmp), {})

    def test_verified_deb_uses_private_regular_file_even_on_failure(self):
        paths = []

        def extract(command):
            self.assertEqual(command[:2], ["dpkg-deb", "--fsys-tarfile"])
            path = Path(command[2])
            self.assertTrue(path.is_file())
            self.assertEqual(path.stat().st_mode & 0o077, 0)
            self.assertEqual(path.read_bytes(), b"verified")
            paths.append(path)
            if len(paths) == 2:
                raise OSError("extraction failed")
            return b"tar contents"

        with patch.object(node.subprocess, "check_output", side_effect=extract):
            self.assertEqual(node.filesystem_tar(b"verified"), b"tar contents")
            with self.assertRaisesRegex(OSError, "extraction failed"):
                node.filesystem_tar(b"verified")
        self.assertFalse(any(path.exists() for path in paths))

    def test_wrong_machine(self):
        with self.assertRaisesRegex(ValueError, "ELF ABI"):
            node.elf(b"\x7fELF\x02\x01" + bytes(12) + b"\x3e\x00", 183)

    def test_link_closure_and_symbols(self):
        cxx = "_ZNSt6__ndk113__hash_memoryEPKvm"
        libs = {Path(p).name for p in node.ICU | node.OPENSSL | {node.CPP}}
        files = {p: p for p in node.ICU | node.OPENSSL | {node.NODE, node.CPP}}

        def elf(name, _machine):
            if name == node.NODE:
                return libs, {cxx}, set()
            return set(), set(), ({cxx} if name == node.CPP else set())

        with patch.object(node, "elf", side_effect=elf):
            self.assertEqual(node.check_closure(files, 62), sorted(files))
            with self.assertRaisesRegex(ValueError, "unresolved Android dependency"):
                node.check_closure({p: p for p in files if "icuuc" not in p}, 62)
            for library in node.OPENSSL:
                with self.assertRaisesRegex(ValueError, "unresolved Android dependency"):
                    node.check_closure({p: p for p in files if p != library}, 62)
            with self.assertRaisesRegex(ValueError, "non-system symbols"):
                node.check_closure({**files, node.CPP: "old libc++"}, 62)

    def test_duplicate_alias_and_tampered_content(self):
        for names in [[node.NODE, "./" + node.NODE], [node.NODE]]:
            stream = io.BytesIO()
            with tarfile.open(fileobj=stream, mode="w:xz") as archive:
                for name in names:
                    member = tarfile.TarInfo(name)
                    member.size = 3
                    archive.addfile(member, io.BytesIO(b"bad"))
            stream.seek(0)
            with self.assertRaisesRegex(ValueError, "duplicate" if len(names) > 1 else "changed"):
                node.verify(stream, "arm64", {"runtime": {node.NODE: node.sha(b"good")}})


if __name__ == "__main__":
    unittest.main()
