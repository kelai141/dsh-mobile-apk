"""Reject stale engine or Android Node bytes in a local snapshot or final APK."""
import argparse
from hashlib import file_digest, sha256
import json
from pathlib import Path, PurePosixPath
import re
import tarfile
import zipfile

from apk_native import check_native
from harness_pin import candidate_lock

ANDROID = json.loads(Path(__file__).with_name("android-node-candidate.json").read_bytes())
NODE = "usr/bin/node"
ENGINE = "usr/lib/node_modules/@deepseek-ai/dsh/"
SNAPSHOT = "assets/snapshot.tar.xz"
HARD_MANIFEST = "assets/plugin-hard-manifest.json"


def check_snapshot(stream, abi, version, managed_cua=False):
    managed = None
    if managed_cua:
        from managed_snapshot import ManagedSnapshot
        managed = ManagedSnapshot(version)
    expected = ANDROID["runtime"][abi][NODE]
    root = ENGINE + "package.json"
    seen = set()
    with tarfile.open(fileobj=stream, mode="r|xz") as archive:
        for entry in archive:
            path = PurePosixPath(entry.name)
            if path.is_absolute() or ".." in path.parts:
                raise ValueError(f"unsafe snapshot path: {entry.name}")
            name = str(path)
            if managed:
                managed.observe(archive, entry, name)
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
    if managed:
        managed.finish(seen)
    return len(seen) - 1


class FingerprintReader:
    """Hash the same compressed bytes consumed by the streaming tar reader."""

    def __init__(self, stream):
        self.stream = stream
        self.digest = sha256()

    def read(self, size=-1):
        data = self.stream.read(size)
        self.digest.update(data)
        return data

    def fingerprint(self):
        # tarfile stops at the tar terminator. Include trailing XZ bytes and
        # exhaust the ZipExtFile so its CRC is checked as well.
        while self.read(1 << 16):
            pass
        return self.digest.hexdigest()


def check_apk(path, abi, version, managed_cua=False):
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
        if managed_cua:
            from managed_snapshot import check_managed_apk
            if apk.namelist().count("AndroidManifest.xml") != 1:
                raise ValueError("missing or ambiguous managed APK manifest")
            check_managed_apk(path)
        check_native(apk, abi, pin["bionilux"])
        with apk.open(SNAPSHOT) as stream:
            reader = FingerprintReader(stream)
            packages = check_snapshot(reader, abi, version, managed_cua)
            if reader.fingerprint() != hard.get("fingerprint"):
                raise ValueError("hard manifest snapshot fingerprint mismatch")
            return packages


def check_staged_bionilux(abi, loader_dir, manifest_dir, pin):
    jni, asset = {"arm64": ("arm64-v8a", "bionilux-loader-aarch64.so"),
                  "x86_64": ("x86_64", "bionilux-loader-x86_64.so")}[abi]
    loader = loader_dir / jni / "libbionilux-loader.so"
    manifest = manifest_dir / "linux-release.json"
    if list(loader_dir.rglob("libbionilux-loader.so")) != [loader] or list(manifest_dir.iterdir()) != [manifest]:
        raise ValueError("missing or mixed Bionilux stage")
    for path, name in [(loader, asset), (manifest, "linux-release.json")]:
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"invalid staged asset: {name}")
        with path.open("rb") as stream:
            if file_digest(stream, "sha256").hexdigest() != pin["sha256"][name]:
                raise ValueError(f"unreviewed staged asset: {name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--abi", required=True, choices=ANDROID["runtime"])
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--snapshot", type=Path)
    group.add_argument("--apk", type=Path)
    parser.add_argument("--managed-cua", action="store_true",
                        help="require Code 95 managed CUA in both profiles and the compiled flag for APKs")
    parser.add_argument("--loader-dir", type=Path)
    parser.add_argument("--manifest-dir", type=Path)
    args = parser.parse_args()
    pin = candidate_lock(None)
    version = pin["version"]
    if args.loader_dir or args.manifest_dir:
        if not (args.snapshot and args.loader_dir and args.manifest_dir):
            parser.error("Gradle input validation requires a snapshot, loader stage and manifest directory")
        check_staged_bionilux(args.abi, args.loader_dir, args.manifest_dir, pin["bionilux"])
    if args.apk:
        packages = check_apk(args.apk, args.abi, version, args.managed_cua)
    else:
        with args.snapshot.open("rb") as stream:
            packages = check_snapshot(stream, args.abi, version, args.managed_cua)
    print(f"{args.abi}: verified Android Node {ANDROID['packages']['nodejs-lts']['version']} and "
          f"{packages} Harness {version} manifests" + (" with managed CUA" if args.managed_cua else ""))


if __name__ == "__main__":
    main()
