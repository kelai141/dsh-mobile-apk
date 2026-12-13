"""Exercise the RC1 APK native inventory without an Android SDK."""
from hashlib import sha256
import io
from pathlib import Path
import runpy
import unittest
import warnings
import zipfile

check_native = runpy.run_path(str(Path(__file__).with_name("verify-rc1-apk.py")))["check_native"]


class NativeInventoryTest(unittest.TestCase):
    def setUp(self):
        self.arm = b"\x7fELF\x02\x01\x01" + bytes(11) + b"\xb7\x00" + bytes(44)
        self.x64 = self.arm[:18] + b"\x3e\x00" + bytes(44)
        self.pin = {"tag": "v1.2.3", "source": "a" * 40, "sha256": {
            "bionilux-loader-aarch64.so": sha256(self.arm).hexdigest(),
            "bionilux-loader-x86_64.so": sha256(self.x64).hexdigest(),
            "linux-release.json": sha256(b"manifest").hexdigest(),
        }}
        self.entries = [("lib/arm64-v8a/" + name, self.arm) for name in (
            "libdsh_phone_control_core.so", "libdsh_linux_xz.so",
            "libdsh_rootfs_verify.so", "libbionilux-loader.so")]
        self.entries.append(("assets/linux-release.json", b"manifest"))

    def check(self, entries, abi="arm64"):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as archive, warnings.catch_warnings():
            warnings.filterwarnings("ignore", "Duplicate name:", UserWarning)
            for name, data in entries:
                archive.writestr(name, data)
        with zipfile.ZipFile(buf) as archive:
            return check_native(archive, abi, self.pin)

    def test_both_abis(self):
        x64 = [(n.replace("arm64-v8a", "x86_64"), self.x64 if data == self.arm else data)
               for n, data in self.entries]
        for result in (self.check(self.entries), self.check(x64, "x86_64")):
            self.assertEqual(len(result["libraries"]), 4)
            self.assertEqual(result["manifestSha256"], self.pin["sha256"]["linux-release.json"])

    def test_missing_duplicate_or_mixed(self):
        for i, (name, data) in enumerate(self.entries):
            with self.subTest(name=name):
                with self.assertRaisesRegex(ValueError, "missing"):
                    self.check(self.entries[:i] + self.entries[i+1:])
                with self.assertRaisesRegex(ValueError, "duplicate"):
                    self.check(self.entries + [(name, data)])
                if name.startswith("lib/"):
                    with self.assertRaisesRegex(ValueError, "mixed ABI"):
                        self.check(self.entries + [(name.replace("arm64-v8a", "x86_64"), self.x64)])

    def test_wrong_elf_or_stale_assets(self):
        for i, (name, data) in enumerate(self.entries):
            entries = self.entries.copy()
            if name.startswith("lib/"):
                entries[i] = (name, self.x64)
                with self.assertRaisesRegex(ValueError, "wrong ELF"):
                    self.check(entries)
            if name.endswith(("loader.so", ".json")):
                entries[i] = (name, data + b"drift")
                with self.assertRaisesRegex(ValueError, "wrong loader digest|wrong Bionilux manifest"):
                    self.check(entries)


if __name__ == "__main__":
    unittest.main()
