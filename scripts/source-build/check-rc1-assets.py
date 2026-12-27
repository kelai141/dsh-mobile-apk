"""Verify the complete, review-pinned RC overlay before seeding the snapshot cache."""
import base64
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256, sha512
import json
import os
from pathlib import Path
import re
import sys
import tarfile
import time
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[2]
DSH = "@deepseek-ai/dsh"


def require(test, message):
    if not test:
        raise ValueError(message)


def inventory(overlay, abi):
    specs = [(DSH, overlay["engineVersion"])]
    for source in [overlay["packages"], overlay["vendorTop"], overlay["pins"], *overlay["nested"].values()]:
        specs.extend(source.items())
    if "vendorByAbi" in overlay:
        expected = "@koromix/koffi-android-" + {"arm64": "arm64", "x86_64": "x64"}[abi]
        require(overlay["vendorByAbi"][abi] == {expected: overlay["vendorTop"]["koffi"]}, "wrong Koffi ABI")
        specs.extend(overlay["vendorByAbi"][abi].items())
    inventory = {}
    for name, version in specs:
        filename = f"{name.lstrip('@').replace('/', '-')}-{version}.tgz"
        require(inventory.setdefault(filename, (name, version)) == (name, version), "asset name collision")
    return inventory


def fetch(job):
    target, (name, version) = job
    require(re.fullmatch(r"(?:@[a-z0-9._-]+/)?[a-z0-9._-]+", name)
            and re.fullmatch(r"[0-9][0-9a-z.-]+", version), f"invalid package spec: {name}@{version}")
    url = f"https://registry.npmjs.org/{name}/-/{name.split('/')[-1]}-{version}.tgz"
    for delay in (1, 3, None):
        try:
            with urlopen(url, timeout=60) as response:
                payload = response.read()
            break
        except OSError:
            if delay is None:
                raise
            time.sleep(delay)
    with target.open("xb") as stream:
        stream.write(payload)


def populate_assets(assets, expected, *, fill_missing=False, download=fetch):
    # Existing caches are offline by default. Local dual-ABI builds can fill in
    # the other Koffi package, but never replace or silently repair stale bytes.
    if assets.exists() and not fill_missing:
        return
    assets.mkdir(exist_ok=True)
    missing = [(assets / file, spec) for file, spec in expected.items() if not (assets / file).exists()]
    if missing:
        with ThreadPoolExecutor(6) as pool:
            list(pool.map(download, missing))


def stage(assets, expected, approved, cache):
    # Materialize only in a fresh cache. Verify the set digest before parsing
    # even one tar member or writing cache-hit sidecars.
    cache.mkdir()
    hashes = {}
    for file in sorted(expected):
        data = (assets / file).read_bytes()
        hashes[file] = sha256(data).hexdigest()
        (cache / file).write_bytes(data)
    digest = sha256("".join(f"{f} {h}\n" for f, h in hashes.items()).encode()).hexdigest()
    require(digest == approved, f"npm asset set changed: {digest}")
    return hashes


def inspect(cache, expected, source, lock):
    packages, roots, evidence = {}, set(), {}
    from harness_pin import framework_packages
    inventory_pins = set(expected.values())
    for name, version in framework_packages(lock).items():
        directory = name.removeprefix("@deepseek-ai/").removeprefix("cordis-plugin-")
        upstream = json.loads((source / "vendor" / directory / "package.json").read_bytes())
        require((upstream["name"], upstream["version"]) == (name, version)
                and (name, version) in inventory_pins, f"framework drift: {name}@{version}")
    for file, (name, version) in expected.items():
        with tarfile.open(cache / file) as tar:
            member = next(m for m in tar if m.name.count("/") == 1 and m.name.endswith("/package.json"))
            pkg = json.load(tar.extractfile(member))
            require((pkg["name"], pkg["version"]) == (name, version), f"wrong asset identity: {file}")
            packages[name, version] = pkg
            if name == DSH:
                require(pkg["engines"]["node"] == lock["enginesNode"], "wrong DSH Node requirement")
            if name in (DSH + "-web-app", DSH + "-base"):
                bundle = name.removeprefix(DSH + "-")
                payload = tar.extractfile("package/cordis.patch.yml").read()
                require(payload == (source / "packages/bundle" / bundle / "cordis.patch.yml").read_bytes(),
                        f"{bundle}: official package and source do not match")
                evidence[bundle] = sha256(payload).hexdigest()
                require(evidence[bundle] == lock["basePatchSha256" if bundle == "base" else "webPatchSha256"],
                        f"{bundle}: unreviewed bundle manifest")
                refs = set(re.findall(r"@deepseek-ai/dsh-[a-z0-9-]+", payload.decode()))
                require(refs, f"empty {bundle} profile")
                roots.update(refs)
                if bundle == "web-app":
                    cua = tar.extractfile("package/cua.patch.yml").read()
                    require(sha256(cua).hexdigest() == lock["cuaPatchSha256"]
                            and cua == (source / "packages/bundle/web-app/cua.patch.yml").read_bytes(),
                            "unreviewed CUA bundle patch")
                    require("./cua.patch.yml" in pkg["dsh"]["bundle"]["patch"], "missing CUA patch registration")
                    evidence["cua.patch.yml"] = lock["cuaPatchSha256"]
                    chat = tar.extractfile("package/presets/chat.patch.yml").read()
                    require(sha256(chat).hexdigest() == lock["chatPatchSha256"]
                            and chat == (source / "packages/bundle/web-app/presets/chat.patch.yml").read_bytes(),
                            "unreviewed chat preset")
                    evidence["presets/chat.patch.yml"] = lock["chatPatchSha256"]
            if name == DSH + "-tool-bash":
                bash = tar.extractfile("package/lib/index.js").read()
                require(sha256(bash).hexdigest() == lock["bashToolSha256"], "unreviewed Bash tool")
                evidence["tool-bash/lib/index.js"] = lock["bashToolSha256"]
            for key, digest in lock["terminalAssets"].items():
                package, path = key.split("/", 1)
                if name == DSH + "-" + package:
                    data = tar.extractfile("package/" + path).read()
                    require(sha256(data).hexdigest() == digest, f"unreviewed terminal asset: {key}")
                    evidence[key] = digest
            if name == DSH + "-client-ui-react":
                for suffix in ["", ".react", ".react-dom", ".react-dom-client", ".react-jsx-runtime",
                               ".react-virtual", ".rolldown-runtime"]:
                    key = f"package/lib/client{suffix}.js"
                    asset = tar.extractfile(key).read()
                    require(asset, f"missing React asset: {key}")
                    evidence[key] = sha256(asset).hexdigest()
            if name == DSH + "-web-frontend":
                index = tar.extractfile("package/dist/index.html").read()
                files = set(re.findall(rb"assets/[\w.-]+\.(?:js|css)", index))
                require(any(f.endswith(b".js") for f in files), "no frontend entry")
                for key in files:
                    data = tar.extractfile("package/dist/" + key.decode()).read()
                    require(data, f"empty frontend asset: {key}")
                    evidence[key.decode()] = sha256(data).hexdigest()
    require({"base", "web-app", "cua.patch.yml", "presets/chat.patch.yml", "tool-bash/lib/index.js"}
            <= evidence.keys(), "incomplete profiles or tool evidence")
    # Resolve all direct + transitive DSH dependencies from actual npm manifests,
    # including packages outside the production row list.
    queue = roots | {DSH, DSH + "-web-frontend", DSH + "-client-ui-react"}
    visited = set()
    while queue:
        name = queue.pop()
        if name in visited:
            continue
        visited.add(name)
        pkg = packages.get((name, lock["version"]))
        require(pkg, f"missing first-party profile dependency: {name}")
        for dep, version in pkg.get("dependencies", {}).items():
            if dep.startswith(DSH + "-"):
                require(version == lock["version"], f"cross-version dependency: {name} -> {dep}@{version}")
                queue.add(dep)
    require(lock["terminalAssets"].keys() <= evidence.keys(), "missing terminal assets")
    return {"mounts": len(roots), "dshPackages": len(visited), "assets": evidence}


def main():
    from harness_pin import candidate_lock
    lock = candidate_lock(os.environ.get("DSH_CANDIDATE_VERSION"))
    overlay = json.loads((ROOT / "scripts/snapshot-config/engine-overlay.json").read_text())
    require(overlay["engineVersion"] == lock["version"], "overlay and Harness pin disagree")
    contract = json.loads((ROOT / "scripts/contract.json").read_text())
    expected = inventory(overlay, sys.argv[2])
    assets = Path(sys.argv[1])
    populate_assets(assets, expected, fill_missing=os.environ.get("DSH_RC2_CUA_LOCAL") == "true")
    cache = ROOT / ".deploy-tmp/engine-overlay"
    hashes = stage(assets, expected, lock["assetsSha256"][sys.argv[2]], cache)
    report = inspect(cache, expected, ROOT / contract["upstreamRepo"], lock)
    for file in expected:
        digest = base64.b64encode(sha512((cache / file).read_bytes()).digest())
        (cache / (file + ".sha512")).write_bytes(digest)
    print("Verified RC packages:", len(hashes), "profile references:", report["mounts"],
          "first-party closure:", report["dshPackages"])
    (cache.parent / "rc1-assets.json").write_text(json.dumps({**report, "sha256": hashes}, indent=2) + "\n")


if __name__ == "__main__":
    main()
