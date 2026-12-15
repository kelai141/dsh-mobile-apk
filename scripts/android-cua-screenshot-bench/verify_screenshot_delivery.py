#!/usr/bin/env python3
"""Check exported tool/model/preview files from ONE authorized Android capture."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import struct
import zlib

PNG = b"\x89PNG\r\n\x1a\n"
MAX_SIZE = 32 * 1024 * 1024


def inspect_png(path):
    with path.open("rb") as file:
        data = file.read(MAX_SIZE + 1)
    if len(data) > MAX_SIZE or not data.startswith(PNG):
        raise ValueError(f"{path}: not a bounded PNG payload")
    pos = len(PNG)
    width = height = 0
    pixel_data = False
    while pos + 12 <= len(data):
        n, = struct.unpack_from(">I", data, pos)
        kind = data[pos+4:pos+8]
        end = pos + 8 + n
        if end + 4 > len(data):
            break
        crc, = struct.unpack_from(">I", data, end)
        if zlib.crc32(data[pos+4:end]) != crc:
            raise ValueError(f"{path}: invalid PNG chunk CRC")
        if pos == len(PNG):
            if kind != b"IHDR" or n != 13:
                raise ValueError(f"{path}: missing PNG dimensions")
            width, height = struct.unpack_from(">II", data, pos+8)
        pixel_data |= kind == b"IDAT" and n > 0
        if kind == b"IEND" and n == 0 and end + 4 == len(data) and width and height and pixel_data:
            return {"width": width, "height": height, "sha256": sha256(data).hexdigest()}
        pos = end + 4
    raise ValueError(f"{path}: incomplete or invalid PNG")


def verify(manifest, directory):
    if type(manifest.get("capture_count")) is not int or manifest["capture_count"] != 1:
        raise ValueError("expected exactly one native capture for the tested action")
    capture_id = manifest.get("capture_id")
    if not isinstance(capture_id, str) or not capture_id:
        raise ValueError("missing native capture ID")
    results = {}
    for stage in ("tool", "model", "preview"):
        record = manifest.get(stage, {})
        if record.get("capture_id") != capture_id or record.get("mime") != "image/png":
            raise ValueError(f"{stage}: capture ID mismatch or MIME is not image/png")
        results[stage] = inspect_png(directory / record["file"])
    if results["tool"] != results["model"] or results["tool"] != results["preview"]:
        raise ValueError("tool, actual outgoing model payload and preview differ")
    return results["tool"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(verify(json.loads(args.manifest.read_text(encoding="utf-8")),
                                args.manifest.parent)))
    except (ValueError, OSError, KeyError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
