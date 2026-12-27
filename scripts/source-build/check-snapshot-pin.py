"""Reject stale engine or Android Node bytes in a local snapshot or final APK."""
import argparse
from hashlib import file_digest
import json
from pathlib import Path, PurePosixPath
import re
import tarfile
import zipfile

from harness_pin import candidate_lock

ANDROID = json.loads(Path(__file__).with_name("android-node-candidate.json").read_bytes())
NODE = "usr/bin/node"
ENGINE = "usr/lib/node_modules/@deepseek-ai/dsh/"
SNAPSHOT = "assets/snapshot.tar.xz"
HARD_MANIFEST = "assets/plugin-hard-manifest.json"


def check_snapshot(stream, abi, version):
    expected = ANDROID["runtime"][abi][NODE]
    root = ENGINE + "package.json"
    seen = set()
    with tarfile.open(fileobj=stream, mode="r|xz") as archive:
        for entry in archive:
            path = PurePosixPath(entry.name)
            if path.is_absolute() or ".." in path.parts:
                raise ValueError(f"unsafe snapshot path: {entry.name}")
            name = str(path)
            if name == NODE or name == root:
                package = "@deepseek-ai/dsh"
            else:
                if not name.startswith(ENGINE) or not name.endswith("/package.json"):
                    continue
                match = re.search(r"/node_modules/(@deepseek-ai/dsh(?:-[^/]+)?)/package\.json$", name)
                if not match:
                    continue
                package = match[1]
            if not entry.isfile() or not entry.size or name in seen:
                raise ValueError(f"invalid or duplicate runtime entry: {name}")
            seen.add(name)
            data = archive.extractfile(entry)
            if name == NODE:
                if file_digest(data, "sha256").hexdigest() != expected:
                    raise ValueError(f"unreviewed Android Node for {abi}")
            else:
                pkg = json.load(data)
                if (pkg.get("name"), pkg.get("version")) != (package, version):
                    raise ValueError(f"wrong Harness package: {name}")
    if not {NODE, root} <= seen:
        raise ValueError("missing Android Node or Harness manifest")
    return len(seen) - 1


def check_apk(path, abi, version):
    with zipfile.ZipFile(path) as apk:
        if apk.namelist().count(SNAPSHOT) != 1:
            raise ValueError("missing or ambiguous APK snapshot")
        if apk.namelist().count(HARD_MANIFEST) != 1:
            raise ValueError("missing or ambiguous APK hard manifest")
        hard = json.loads(apk.read(HARD_MANIFEST))
        pin = candidate_lock(version)
        expected = {k: pin[k] for k in ("version", "commit", "lockSha256", "packagesSha256")}
        if hard.get("schema") != 2 or hard.get("complete") is not True or hard.get("harness") != expected:
            raise ValueError("wrong Harness hard manifest")
        with apk.open(SNAPSHOT) as stream:
            if file_digest(stream, "sha256").hexdigest() != hard.get("fingerprint"):
                raise ValueError("hard manifest snapshot fingerprint mismatch")
        with apk.open(SNAPSHOT) as stream:
            return check_snapshot(stream, abi, version)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--abi", required=True, choices=ANDROID["runtime"])
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--snapshot", type=Path)
    group.add_argument("--apk", type=Path)
    args = parser.parse_args()
    version = candidate_lock(None)["version"]
    if args.apk:
        packages = check_apk(args.apk, args.abi, version)
    else:
        with args.snapshot.open("rb") as stream:
            packages = check_snapshot(stream, args.abi, version)
    print(f"{args.abi}: verified Android Node {ANDROID['packages']['nodejs-lts']['version']} and "
          f"{packages} Harness {version} manifests")


if __name__ == "__main__":
    main()
