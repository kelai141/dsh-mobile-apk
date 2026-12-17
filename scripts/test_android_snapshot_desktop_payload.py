"""Verify Android packing excludes confirmed desktop binaries, not their interfaces."""

import io
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

from android_snapshot_desktop_payload import confirms_desktop_binary, desktop_binary_kind


ROOT = "usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/"
MAC = ROOT + "dsh-cua-macos/native/bin/darwin-arm64/" + "a" * 64 + "/DSH Computer Use.app/Contents/"
WIN = ROOT + "dsh-cua-windows/native/bin/win-x64/"
PE = b"MZ" + b"\0" * 58 + b"\x40\0\0\0PE\0\0fixture"
MACHO = b"\xcf\xfa\xed\xfefixture"
PDB = b"Microsoft C/C++ MSF 7.00 fixture"


class DesktopPayloadTest(unittest.TestCase):
    def test_exact_paths_and_magic(self):
        for path, payload, kind in (
            (MAC + "MacOS/dsh-cua-native", MACHO, "macho"),
            ("./" + MAC + "Helpers/dsh-app-cast-helper", MACHO, "macho"),
            (WIN + "dsh-cua-windows.exe", PE, "pe"),
            (WIN + "de/System.CommandLine.resources.dll", PE, "pe"),
            (WIN + "CuaProtocol.pdb", PDB, "pdb"),
        ):
            with self.subTest(path=path):
                self.assertEqual(desktop_binary_kind(path), kind)
                self.assertTrue(confirms_desktop_binary(kind, payload))
                self.assertFalse(confirms_desktop_binary(kind, b"\x7fELF"))
                self.assertFalse(confirms_desktop_binary(kind, b"not a binary"))
        for path in (
            MAC + "Resources/LICENSE.frame-forwarding",
            MAC + "Resources/DSHComputerUse.icns",
            WIN + "cua-helper.json",
            WIN + "dsh-cua-windows.exe.config",
            WIN + "nested/../unrelated.dll",
            WIN.replace("win-x64", "android-arm64") + "tool.exe",
            ROOT + "dsh-cua-windows-extended/native/bin/win-x64/app.exe",
            "home/.dsh/profiles/web/node_modules/other-tool/native/bin/win-x64/app.exe",
        ):
            self.assertIsNone(desktop_binary_kind(path), path)

    def test_real_inject_entry_licenses_links_and_android_code_unchanged(self):
        removed = {
            MAC + "MacOS/dsh-cua-native": MACHO,
            MAC + "Helpers/dsh-app-cast-helper": MACHO,
            WIN + "de/System.CommandLine.resources.dll": PE,
            WIN + "CuaProtocol.pdb": PDB,
        }
        kept = {
            MAC + "Resources/LICENSE.frame-forwarding": b"License bytes",
            WIN + "dsh-cua-windows.exe.config": b"Windows helper metadata",
            ROOT + "dsh-cua-windows/lib/index.js": b"export const driver = 'windows';",
            ROOT + "dsh-cua-macos/package.json": b'{"name":"@deepseek-ai/dsh-cua-macos"}',
            ROOT + "dsh-cua/lib/index.js": b"export const androidBridge = true;",
            WIN + "future-elf-binary.dll": b"\x7fELF not a Windows payload",
            "home/.dsh/profiles/web/node_modules/@dsh-android/phone-control/lib/index.js": b"export const useOldControl = true;",
        }
        protected_link = WIN + "unknown-link.dll"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            original, candidate = (path / name for name in ("base.tar.xz", "out.tar.xz"))
            patch = path / "cordis.patch.yml"
            patch.write_text("[]\n")
            with tarfile.open(original, "w:xz", preset=1) as archive:
                for name, payload in (kept | removed).items():
                    entry = tarfile.TarInfo(name)
                    entry.size = len(payload)
                    archive.addfile(entry, io.BytesIO(payload))
                entry = tarfile.TarInfo(protected_link)
                entry.type = tarfile.SYMTYPE
                entry.linkname = "other.so"
                archive.addfile(entry)
            result = subprocess.run(
                [sys.executable, str(Path(__file__).with_name("inject-all.py")), str(original), str(candidate), str(patch)],
                env={**os.environ, "DSH_INJECT_PRESET": "1"}, capture_output=True, text=True, check=True,
            )
            self.assertIn("4 desktop native/symbol files removed", result.stdout)
            with tarfile.open(candidate, "r:xz") as archive:
                self.assertEqual(set(archive.getnames()), set(kept) | {protected_link})
                self.assertEqual(archive.getmember(protected_link).linkname, "other.so")
                for name, payload in kept.items():
                    self.assertEqual(archive.extractfile(name).read(), payload)


if __name__ == "__main__":
    unittest.main()
