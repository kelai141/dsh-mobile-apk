import io
import lzma
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest


SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "update-snapshot-patch.py")


def build_snapshot(path, entries):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.PAX_FORMAT) as tf:
        for name, data in entries:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            tf.addfile(info, io.BytesIO(data))
    with lzma.open(path, "wb") as f:
        f.write(buf.getvalue())


def read_snapshot(path):
    with lzma.open(path, "rb") as f:
        raw = f.read()
    out = {}
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:*") as tf:
        for m in tf:
            if m.isfile():
                out[m.name] = tf.extractfile(m).read()
    return out


class UpdateSnapshotPatchTests(unittest.TestCase):
    def test_preserves_non_web_profile_patch_when_not_all_profiles(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "src.tar.xz")
            dst = os.path.join(tmp, "dst.tar.xz")
            patch = os.path.join(tmp, "web.patch.yml")
            web_old = b"- id: old-web\n"
            headless_old = b"- id: headless-keep\n"
            web_new = b"- id: new-web\n"
            other_file = b"hello"
            build_snapshot(src, [
                ("home/.dsh/profiles/web/cordis.patch.yml", web_old),
                ("home/.dsh/profiles/headless/cordis.patch.yml", headless_old),
                ("home/.dsh/profiles/headless/node_modules/pkg/cordis.patch.yml", other_file),
            ])
            with open(patch, "wb") as f:
                f.write(web_new)

            res = subprocess.run([sys.executable, SCRIPT, src, dst, patch], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, res.stderr)

            got = read_snapshot(dst)
            self.assertEqual(got.get("home/.dsh/profiles/web/cordis.patch.yml"), web_new)
            self.assertEqual(
                got.get("home/.dsh/profiles/headless/cordis.patch.yml"),
                headless_old,
                "non-web profile cordis.patch.yml must be preserved verbatim, not deleted",
            )
            self.assertEqual(got.get("home/.dsh/profiles/headless/node_modules/pkg/cordis.patch.yml"), other_file)

    def test_all_profiles_overwrites_non_web_profile_patch(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "src.tar.xz")
            dst = os.path.join(tmp, "dst.tar.xz")
            patch = os.path.join(tmp, "web.patch.yml")
            web_new = b"- id: new-web\n"
            build_snapshot(src, [
                ("home/.dsh/profiles/web/cordis.patch.yml", b"old\n"),
                ("home/.dsh/profiles/headless/cordis.patch.yml", b"headless\n"),
            ])
            with open(patch, "wb") as f:
                f.write(web_new)

            res = subprocess.run([sys.executable, SCRIPT, src, dst, patch, "--all-profiles"], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, res.stderr)

            got = read_snapshot(dst)
            self.assertEqual(got.get("home/.dsh/profiles/web/cordis.patch.yml"), web_new)
            self.assertEqual(got.get("home/.dsh/profiles/headless/cordis.patch.yml"), web_new)


if __name__ == "__main__":
    unittest.main()
