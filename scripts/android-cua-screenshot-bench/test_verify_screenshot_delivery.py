import json
from pathlib import Path
import struct
import tempfile
import unittest
import zlib

from verify_screenshot_delivery import PNG, verify


def chunk(kind, contents):
    return struct.pack(">I", len(contents)) + kind + contents + struct.pack(">I", zlib.crc32(kind + contents))


def pixel(value):
    return b"".join((PNG, chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)),
                     chunk(b"IDAT", zlib.compress(bytes([0, value, 0, 0]))), chunk(b"IEND", b"")))


class ScreenshotDeliveryTest(unittest.TestCase):
    def test_one_capture_and_identical_payloads(self):
        with tempfile.TemporaryDirectory() as name:
            path = Path(name)
            manifest = {"capture_count": 1, "capture_id": "synthetic-1"}
            for stage in ("tool", "model", "preview"):
                manifest[stage] = dict(capture_id="synthetic-1", mime="image/png", file=stage + ".png")
                (path / (stage + ".png")).write_bytes(pixel(13))
            self.assertEqual(verify(manifest, path)["width"], 1)
            manifest["capture_count"] = 2
            with self.assertRaisesRegex(ValueError, "exactly one"):
                verify(manifest, path)
            manifest["capture_count"] = 1
            manifest["model"]["mime"] = "image/jpeg"
            with self.assertRaisesRegex(ValueError, "MIME"):
                verify(manifest, path)
            manifest["model"]["mime"] = "image/png"
            (path / "model.png").write_bytes(pixel(14))
            with self.assertRaisesRegex(ValueError, "differ"):
                verify(manifest, path)
            (path / "model.png").write_bytes(pixel(13)[:-3])
            with self.assertRaisesRegex(ValueError, "incomplete"):
                verify(manifest, path)


if __name__ == "__main__":
    unittest.main()
