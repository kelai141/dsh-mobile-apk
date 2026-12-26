"""Produce an isolated Android Node candidate; never rewrite a checked-in base."""
import argparse
import gzip
import hashlib
import io
import json
import lzma
import os
import shutil
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import zipfile
from importlib.util import module_from_spec, spec_from_file_location

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
spec = spec_from_file_location("termux", HERE / "prepare-termux-signed-repo.py")
termux = module_from_spec(spec)
spec.loader.exec_module(termux)
LOCK = json.loads((HERE / "android-node-candidate.json").read_text())
ARCH = {"arm64": ("aarch64", 183), "x86_64": ("x86_64", 62)}
NODE_VERSION = LOCK["packages"]["nodejs-lts"]["version"].partition("-")[0]
NODE = "usr/bin/node"
CPP = "usr/lib/libc++_shared.so"
ICU = {f"usr/lib/libicu{part}.so.79" for part in ("data", "uc", "i18n")}
OPENSSL = {"usr/lib/libcrypto.so.4", "usr/lib/libssl.so.4"}
SYSTEM = {"libc.so", "libdl.so", "libm.so", "liblog.so", "libandroid.so"}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def pinned_record(records, pkg, abi, pin):
    arch = ARCH[abi][0]
    matches = [row for row in records if row["Package"] == pkg
               and row["Architecture"] == arch and row["Version"] == pin["version"]]
    require(len(matches) == 1, f"{pkg} {pin['version']} ({arch}): expected one record, found {len(matches)}")
    row = matches[0]
    require(row["SHA256"] == pin[abi], f"{pkg} differs from reviewed digest")
    return row


def inputs(abi, cache, report):
    arch = ARCH[abi][0]

    def read(name, url):
        # An explicit cache is offline-only. Cached bytes receive the same checks.
        return (cache / name).read_bytes() if cache else termux.fetch(url)

    bootstrap = read("bootstrap-aarch64.zip", LOCK["bootstrap"])
    require(sha(bootstrap) == LOCK["bootstrapSha256"], "wrong bootstrap keyring source")
    url = termux.REPOSITORY + "/dists/stable/"
    signed = read("InRelease", url + "InRelease")
    with tempfile.TemporaryDirectory() as tmp:
        # Only the official keyring is shared across architectures, never ELF bytes.
        key = zipfile.ZipFile(io.BytesIO(bootstrap)).read("share/termux-keyring/termux-autobuilds.gpg")
        gpg = ["gpg", "--no-options", "--homedir", tmp, "--batch", "--no-auto-key-retrieve"]
        ring = Path(tmp) / "termux.gpg"
        ring.write_bytes(key)
        gpg += ["--no-default-keyring", "--keyring", str(ring)]
        verified = subprocess.run(gpg + ["--status-fd", "2", "--decrypt"], input=signed,
                                  capture_output=True, check=True)
        require(b"[GNUPG:] VALIDSIG " + LOCK["fingerprint"].encode() + b" " in verified.stderr,
                "unexpected InRelease signer")
    name = f"main/binary-{arch}/Packages.gz"
    digest, size = termux.signed_sha256(verified.stdout.decode(), name)
    index = read(name.replace("/", "+"), url + name)
    require(len(index) == size and sha(index) == digest, "index differs from signed metadata")
    records = list(termux.parse_stanzas(gzip.decompress(index).decode()))
    report.update(signedReleaseSha256=sha(signed), indexSha256=digest, packages={})
    for pkg, pin in LOCK["packages"].items():
        row = pinned_record(records, pkg, abi, pin)
        rel = row["Filename"]
        require(rel.startswith("pool/") and ".." not in rel.split("/"), "invalid Termux filename")
        deb = read(Path(rel).name.replace(":", "_"), termux.REPOSITORY + "/" + rel)
        require(sha(deb) == pin[abi] and len(deb) == int(row["Size"]), f"{pkg} digest mismatch")
        report["packages"][pkg] = {"file": rel, "sha256": sha(deb)}
        yield pkg, deb


def filesystem_tar(deb):
    # Some dpkg-deb versions compare the ar member end against stdin's
    # st_size (zero for pipes). Supply the verified bytes as a regular file.
    with tempfile.NamedTemporaryFile(suffix=".deb") as package:
        package.write(deb)
        package.flush()
        return subprocess.check_output(["dpkg-deb", "--fsys-tarfile", package.name])


def payload(abi, cache, report):
    result = {}
    for pkg, deb in inputs(abi, cache, report):
        # No package scripts or arbitrary extraction: only the reviewed regular ELF members.
        data = filesystem_tar(deb)
        with tarfile.open(fileobj=io.BytesIO(data)) as package:
            if pkg == "nodejs-lts":
                header = package.extractfile("./data/data/com.termux/files/usr/include/node/node_version.h").read()
                require(b"#define NODE_MODULE_VERSION 137\n" in header, "unexpected Node addon ABI")
                report["nodeModuleVersion"] = 137
            names = {"libc++": [CPP], "nodejs-lts": [NODE],
                     "libicu": sorted(ICU), "openssl": sorted(OPENSSL)}[pkg]
            for name in names:
                src = "./data/data/com.termux/files/" + name + (".1" if name in ICU else "")
                item = package.getmember(src)
                require(item.isfile(), f"{src} not a file")
                result[name] = package.extractfile(item).read()
    require(NODE_VERSION.encode("ascii") + b"\0" in result[NODE], "unexpected embedded Node version")
    report["runtime"] = {k: sha(v) for k, v in result.items()}
    require(report["runtime"] == LOCK["runtime"][abi], "runtime files differ from reviewed package members")
    return result


def elf(data, machine):
    require(data[:6] == b"\x7fELF\x02\x01" and int.from_bytes(data[18:20], "little") == machine,
            "unexpected Android ELF ABI")
    with tempfile.NamedTemporaryFile() as tmp:
        tmp.write(data)
        tmp.flush()
        out = subprocess.check_output(["readelf", "-W", "-d", "--dyn-syms", tmp.name], text=True)
    libs = set(re.findall(r"\(NEEDED\).*?\[(.*?)\]", out))
    needs, exports = set(), set()
    for line in out.splitlines():
        fields = line.split()
        if len(fields) < 8 or fields[4] not in ("GLOBAL", "WEAK"):
            continue
        if fields[6] == "UND" and fields[4] == "WEAK":
            continue
        (needs if fields[6] == "UND" else exports).add(fields[7].split("@")[0])
    return libs, needs, exports


def check_closure(files, machine):
    # Check the actual SONAME graph, not every file with a similar basename.
    queue = [NODE]
    seen, needs, exports = set(), set(), set()
    while queue:
        path = queue.pop()
        if path in seen:
            continue
        require(path in files, f"unresolved Android dependency: {path}")
        seen.add(path)
        libs, used, provided = elf(files[path], machine)
        needs.update(used)
        exports.update(provided)
        queue.extend("usr/lib/" + name for name in libs - SYSTEM)
    require({NODE, CPP, *ICU, *OPENSSL} <= seen, "Node/ICU/OpenSSL dependency graph incomplete")
    missing = sorted(s for s in needs - exports if s.startswith(("_Z", "sqlite3_", "ares_", "SSL_", "OPENSSL_")) or s.endswith("_79"))
    require(not missing, f"unresolved non-system symbols: {missing[:6]}")
    return sorted(seen)


def file_set(archive, machine, removed):
    # Resolve only paths within usr/lib. Never follow an archive link on the host.
    files, links = {}, {}
    for m in archive:
        path = m.name.removeprefix("./")
        if path != NODE and not re.fullmatch(r"usr/lib/[^/]+\.so(?:\.[^/]*)?", path):
            # libC++ 30 supplies std::__ndk1::__hash_memory but drops some older
            # exports. Reject consumers of those exports anywhere in this ABI.
            if removed and m.isfile() and m.size >= 20:
                stream = archive.extractfile(m)
                head = stream.read(20)
                if head[:4] == b"\x7fELF" and int.from_bytes(head[18:20], "little") == machine:
                    check_removed(head + stream.read(), machine, removed, path)
            continue
        require(path not in files and path not in links, f"duplicate runtime path: {path}")
        if m.isfile():
            files[path] = archive.extractfile(m).read()
            check_removed(files[path], machine, removed, path)
        elif m.issym() and "/" not in m.linkname:
            links[path] = "usr/lib/" + m.linkname
    for path, target in links.items():
        if target in files:
            files[path] = files[target]
    return files


def check_removed(data, machine, removed, path):
    if any(symbol.encode() + b"\0" in data for symbol in removed):
        used = elf(data, machine)[1]
        require(not used.intersection(removed), f"{path} uses removed libc++ exports")


def verify(source, abi, report):
    with tarfile.open(fileobj=source, mode="r|xz") as tar:
        files = file_set(tar, ARCH[abi][1], report.get("removedCppExports", []))
    for name, digest in report["runtime"].items():
        require(name in files and sha(files[name]) == digest, f"candidate member changed: {name}")
    report["dependencies"] = check_closure(files, ARCH[abi][1])


def stage(abi, source, out, cache, report):
    expected = json.loads((ROOT / "scripts/snapshot-config/snapshot-runtime.json").read_text())
    report["baseSha256"] = file_sha(source)
    require(report["baseSha256"] == expected["baseTarballs"][abi]["sha256"], "incorrect production base")
    require(source.resolve() != out.resolve() and not out.exists(), "refuse to overwrite an existing base")
    # The production base already includes the reviewed runtime. Re-verify its
    # actual ELF graph and bytes instead of injecting Node a second time.
    if expected["nodeVersion"] == NODE_VERSION:
        report["runtime"] = LOCK["runtime"][abi]
        with source.open("rb") as stream:
            verify(stream, abi, report)
        with source.open("rb") as src, out.open("xb") as dest:
            shutil.copyfileobj(src, dest)
        report["candidateSha256"] = file_sha(out)
        require(report["candidateSha256"] == report["baseSha256"], "base changed during copy")
        return
    values = payload(abi, cache, report)
    seen = set()
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        candidate = Path(tmp) / "base.tar.xz"
        with tarfile.open(source, "r:xz") as src, lzma.open(candidate, "wb", preset=1) as xz, tarfile.open(fileobj=xz, mode="w|") as dst:
            for m in src:
                name = m.name.removeprefix("./")
                if name in values:
                    require(m.isfile() and name in (NODE, CPP) and name not in seen, f"collision: {name}")
                    if name == CPP:
                        old = elf(src.extractfile(m).read(), ARCH[abi][1])[2]
                        new = elf(values[name], ARCH[abi][1])[2]
                        report["removedCppExports"] = sorted(old - new)
                    seen.add(name)
                    continue
                dst.addfile(m, src.extractfile(m) if m.isfile() else None)
            require(seen == {NODE, CPP}, "missing original Node or libc++")
            for name, data in sorted(values.items()):
                m = tarfile.TarInfo(name)
                m.size, m.mode = len(data), 0o755
                dst.addfile(m, io.BytesIO(data))
        with candidate.open("rb") as f:
            verify(f, abi, report)
        report["candidateSha256"] = file_sha(candidate)
        os.replace(candidate, out)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("abi", choices=ARCH)
    parser.add_argument("report", type=Path)
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--base", type=Path)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--stage", type=Path)
    group.add_argument("--check-apk", type=Path)
    args = parser.parse_args()
    if args.stage:
        report = {"abi": args.abi, "version": NODE_VERSION}
        stage(args.abi, args.base or ROOT / f"base/base-usr-{args.abi}.tar.xz", args.stage, args.cache, report)
    else:
        report = json.loads(args.report.read_text())
        require(report["abi"] == args.abi and report["runtime"] == LOCK["runtime"][args.abi], "wrong candidate report")
        with zipfile.ZipFile(args.check_apk) as apk:
            member = "assets/snapshot.tar.xz"
            require(apk.namelist().count(member) == 1, "missing or ambiguous APK snapshot")
            with apk.open(member) as f:
                verify(f, args.abi, report)
        report["apkSha256"] = file_sha(args.check_apk)
    args.report.write_text(json.dumps(report, indent=2) + "\n")
    print(args.report.read_text())


if __name__ == "__main__":
    main()
