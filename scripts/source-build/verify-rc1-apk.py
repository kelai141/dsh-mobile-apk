"""Validate the delivered APK, then emit one APK plus one proof. Never publish."""
from hashlib import file_digest
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import zipfile


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def check_manifest(text):
    package = next((line for line in text.splitlines() if line.startswith("package: ")), "")
    for field in ("name='com.dsharnessmobile.shell'", "versionCode='87'", "versionName='0.15.0-preview-test2'"):
        require(field in package.split(), "wrong APK identity: " + field)
    require(re.search("^minSdkVersion:'28'$", text, re.M), "Koffi requires API 28 on this candidate")
    require("application-debuggable" not in text, "unexpected debuggable candidate")


def check_engine(tar, abi, version, assets):
    prefix = "usr/lib/node_modules/@deepseek-ai/dsh/"
    native = "android_arm64" if abi == "arm64" else "android_x64"
    koffi = "@koromix/koffi-" + native.replace("_", "-")
    targets = {"package.json": ("@deepseek-ai/dsh", version)}
    for pkg, pin in {
        "@deepseek-ai/dsh-client-ui-react": version, "@deepseek-ai/dsh-session-store": version,
        "@deepseek-ai/dsh-web-frontend": version, "@earendil-works/pi-ai": "1.9.0",
        "sharp": "0.35.5", "@img/sharp-wasm32": "0.35.5", "koffi": "3.2.1", koffi: "3.2.1",
    }.items():
        targets[f"node_modules/{pkg}/package.json"] = (pkg, pin)
    cua_patch = "node_modules/@deepseek-ai/dsh-web-app/cua.patch.yml"
    if version == "0.3.0-rc.2":
        for name in ["web-app", "computer-use", "cua", "agent-loop", "client-ui-session-panel"]:
            key = "@deepseek-ai/dsh-" + name
            targets[f"node_modules/{key}/package.json"] = (key, version)
    files = {f"node_modules/{koffi}/{native}/koffi.node",
             "node_modules/@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.wasm"}
    if version == "0.3.0-rc.2":
        files.add(cua_patch)
    for key in assets:
        if key.startswith("package/lib/"):
            files.add("node_modules/@deepseek-ai/dsh-client-ui-react/" + key[len("package/"):])
        elif key.startswith("assets/"):
            files.add("node_modules/@deepseek-ai/dsh-web-frontend/dist/" + key)
    require(len(files) >= 10, "missing shipped React and web asset inventory")
    checked = {}
    for entry in tar:
        name = entry.name.removeprefix("./")
        if not name.startswith(prefix):
            continue
        relative = name[len(prefix):]
        if relative not in targets and relative not in files:
            continue
        require(entry.isfile() and entry.size and relative not in checked, "missing or duplicate entry: " + name)
        stream = tar.extractfile(entry)
        if relative in targets:
            pkg = json.load(stream)
            require((pkg["name"], pkg["version"]) == targets[relative], "wrong package: " + name)
            checked[relative] = pkg["version"]
        else:
            checked[relative] = file_digest(stream, "sha256").hexdigest()
    require(set(checked) == set(targets) | files, "incomplete engine: " + str((set(targets) | files) - set(checked)))
    if version == "0.3.0-rc.2":
        require(checked[cua_patch] == assets.get("cua.patch.yml"), "wrong embedded CUA patch")
    return checked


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


def check_licenses(archive, root):
    # Compare against the generator output and source texts. The Gradle assets
    # directory can contain the same stale copy as the final APK.
    texts = sorted((root / "LICENSES").glob("*.txt"))
    require(texts, "no license texts in the build inputs")
    entries = archive.namelist()
    hashes = {}
    for source in [root / "THIRD_PARTY_NOTICES.md", *texts]:
        path = "assets/licenses/" + source.name
        require(source.is_file() and source.stat().st_size, "missing or empty license input: " + source.name)
        require(entries.count(path) == 1, "missing or duplicate license asset: " + path)
        with archive.open(path) as stream:
            sha = file_digest(stream, "sha256").hexdigest()
        require(sha == digest(source), "stale license asset: " + path)
        hashes[path] = sha
    return hashes


def main():
    apk, abi, source, out = sys.argv[1:]
    apk, out = Path(apk), Path(out)
    proof = json.loads(Path(".deploy-tmp/rc1-inputs.json").read_text())
    lock = json.loads(Path("scripts/source-build/harness-rc1.json").read_text())
    if os.environ.get("DSH_CANDIDATE_VERSION") == "0.3.0-rc.2":
        lock.update(json.loads(Path("scripts/source-build/harness-rc2.json").read_text()))
    require(os.environ.get("DSH_CANDIDATE_VERSION", lock["version"]) == lock["version"], "unsupported candidate")
    require((proof["source"], proof["abi"], proof["version"], proof["commit"]) ==
            (source, abi, lock["version"], lock["commit"]), "stale candidate provenance")
    require(proof["overlay"] == digest(Path("scripts/snapshot-config/engine-overlay.json"))
            and proof["contract"] == digest(Path("scripts/contract.json")), "inputs changed after verification")
    tools = Path(os.environ["ANDROID_HOME"]) / "build-tools"
    aapt = max((p for p in tools.glob("*/aapt2") if re.fullmatch(r"\d+\.\d+\.\d+", p.parent.name)),
               key=lambda p: tuple(map(int, p.parent.name.split("."))))
    check_manifest(subprocess.check_output([aapt, "dump", "badging", apk], text=True))
    node = json.loads(Path(f".deploy-tmp/{'arm64' if abi == 'arm64' else 'x64'}-base/node-candidate.json").read_text())
    require(node["apkSha256"] == digest(apk) and node["version"] == "24.24.0" and node["abi"] == abi,
            "wrong Node proof or APK digest")
    assets = json.loads(Path(".deploy-tmp/rc1-assets.json").read_text())
    if "cuaPatchSha256" in lock:
        require(assets["assets"].get("cua.patch.yml") == lock["cuaPatchSha256"], "unreviewed CUA patch")
    with zipfile.ZipFile(apk) as archive:
        native = check_native(archive, abi, lock["bionilux"])
        licenses = check_licenses(archive, Path.cwd())
        for kind, sha in lock["runtimeAssets"].items():
            path = f"assets/patched/{kind}-index.js"
            require(archive.namelist().count(path) == 1, "missing or duplicate runtime asset " + path)
            with archive.open(path) as stream:
                require(file_digest(stream, "sha256").hexdigest() == sha, "stale runtime override " + path)
        require(archive.namelist().count("assets/snapshot.tar.xz") == 1, "missing or ambiguous snapshot")
        with archive.open("assets/snapshot.tar.xz") as raw, tarfile.open(fileobj=raw, mode="r|xz") as tar:
            engine = check_engine(tar, abi, lock["version"], assets["assets"])
    proof.update(stage="apk-not-device-tested", apkSha256=node["apkSha256"], nodeVersion=node["version"],
                 node=node, engine=engine, native=native, licenseAssets=licenses, minSdk=28,
                 upstreamAssets=assets["assets"])
    out.mkdir()
    shutil.copyfile(apk, out / apk.name)
    require(digest(out / apk.name) == proof["apkSha256"], "copy changed")
    (out / "rc1-proof.json").write_text(json.dumps(proof, indent=2) + "\n")


if __name__ == "__main__":
    main()
