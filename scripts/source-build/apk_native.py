"""Versioned native inventory shared by the normal APK and candidate checks."""
from hashlib import file_digest


def require(ok, message):
    if not ok:
        raise ValueError(message)


def check_native(archive, abi, pin):
    jni, machine, loader = {
        "arm64": ("arm64-v8a", 183, "bionilux-loader-aarch64.so"),
        "x86_64": ("x86_64", 62, "bionilux-loader-x86_64.so"),
    }[abi]
    entries = archive.namelist()
    libraries = {}
    for name in ("libdsh_phone_control_core.so", "libdsh_linux_xz.so",
                 "libdsh_rootfs_verify.so", "libbionilux-loader.so"):
        path = f"lib/{jni}/{name}"
        matches = [p for p in entries if p.startswith("lib/") and p.endswith("/" + name)]
        require(matches == [path], "missing, duplicate or mixed ABI: " + path)
        with archive.open(path) as stream:
            header = stream.read(64)
            require(len(header) == 64 and header[:7] == b"\x7fELF\x02\x01\x01"
                    and int.from_bytes(header[18:20], "little") == machine, "wrong ELF: " + path)
        with archive.open(path) as stream:
            libraries[path] = file_digest(stream, "sha256").hexdigest()
    require(libraries[f"lib/{jni}/libbionilux-loader.so"] == pin["sha256"][loader], "wrong loader digest")
    manifest = "assets/linux-release.json"
    require(entries.count(manifest) == 1, "missing or duplicate " + manifest)
    with archive.open(manifest) as stream:
        sha = file_digest(stream, "sha256").hexdigest()
    require(sha == pin["sha256"]["linux-release.json"], "wrong Bionilux manifest")
    return {"libraries": libraries, "bioniluxTag": pin["tag"], "bioniluxSource": pin["source"],
            "manifestSha256": sha}
