"""Validate the delivered APK, then emit one APK plus one proof. Never publish."""
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import subprocess
import sys
import tarfile
import zipfile

from harness_pin import CURRENT_VERSION, candidate_lock, framework_packages


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def check_cua91_source(abi, version, source, env):
    require(abi == "arm64" and version == CURRENT_VERSION and env.get("GITHUB_REF") == "refs/heads/main"
            and env.get("GITHUB_EVENT_NAME") in ("workflow_dispatch", "push")
            and re.fullmatch("[a-f0-9]{40}", source) and source == env.get("GITHUB_SHA") == env.get("DSH_CUA91_EXPECTED_SHA")
            and env.get("DSH_CUA_EXPECTED_SCREEN") == "virtual-1" and env.get("DSH_CUA_EXPECTED_TIMINGS") == "false",
            "invalid official CUA91 provenance or configuration")


def check_cua92_source(abi, version, source, env):
    require(abi == "arm64" and version == CURRENT_VERSION and env.get("GITHUB_REF") == "refs/heads/main"
            and env.get("GITHUB_EVENT_NAME") in ("workflow_dispatch", "push")
            and re.fullmatch("[a-f0-9]{40}", source) and source == env.get("GITHUB_SHA") == env.get("DSH_CUA92_EXPECTED_SHA")
            and env.get("DSH_CUA_EXPECTED_SCREEN") == "virtual-1" and env.get("DSH_CUA_EXPECTED_TIMINGS") == "false",
            "invalid managed CUA92 provenance or configuration")


def check_cua93_source(abi, version, source, env):
    require(abi == "arm64" and version == CURRENT_VERSION and env.get("GITHUB_REF") == "refs/heads/main"
            and env.get("GITHUB_EVENT_NAME") == "push"
            and re.fullmatch("[a-f0-9]{40}", source) and source == env.get("GITHUB_SHA") == env.get("DSH_CUA93_EXPECTED_SHA")
            and env.get("DSH_CUA_EXPECTED_SCREEN") == "virtual-1" and env.get("DSH_CUA_EXPECTED_TIMINGS") == "false",
            "invalid managed CUA93 provenance or configuration")


def check_local_cua_source(abi, version, source, head, env):
    require(abi in ("arm64", "x86_64") and version == CURRENT_VERSION and env.get("GITHUB_ACTIONS") != "true"
            and re.fullmatch("[a-f0-9]{40}", source) and source == head
            and env.get("DSH_CUA_EXPECTED_SCREEN") == "virtual-1" and env.get("DSH_CUA_EXPECTED_TIMINGS") == "false",
            "invalid local managed CUA provenance or configuration")


def check_manifest(text, preview2=False, cua91=False, cua92=False, cua93=False, local_cua=False):
    require(sum((preview2, cua91, cua92, cua93, local_cua)) <= 1, "mixed candidate identity")
    code, name = (90, "0.15.0-preview-2") if preview2 else (87, "0.15.0-preview-test2")
    if cua92:
        code, name = 92, "0.15.0-preview-cua-test92"
    if cua93:
        code, name = 93, "0.15.0-preview-cua-test93"
    if cua91:
        code, name = 91, "0.15.0-preview-cua-test91"
    if local_cua:
        code, name = 95, "0.15.0-preview-cua-local95"
    package = next((line for line in text.splitlines() if line.startswith("package: ")), "")
    for field in ("name='com.dsharnessmobile.shell'", f"versionCode='{code}'", f"versionName='{name}'"):
        require(field in package.split(), "wrong APK identity: " + field)
    require(re.search("^minSdkVersion:'28'$", text, re.M), "Koffi requires API 28 on this candidate")
    require("application-debuggable" not in text, "unexpected debuggable candidate")
    return code, name


def check_managed_manifest(xmltree):
    # AAPT2 XmlPrinter emits the full resource namespace and a typed boolean
    # as bare true (not the quoted string "true"). Track XML ancestry by
    # element indentation, not adjacency; nested component metadata is not
    # application metadata.
    uri = r"http://schemas\.android\.com/apk/res/android:"
    key = "com.dsharnessmobile.shell.PHONE_CONTROL_CUA"
    name = re.compile(r'A: ' + uri + r'name\(0x01010003\)="([^"]*)"(?: \(Raw: "[^"]*"\))?')
    value = re.compile(r"A: " + uri + r"value\(0x01010024\)=true")
    stack = []
    rows = []
    for line in xmltree.splitlines():
        stripped = line.strip()
        indent = len(line) - len(line.lstrip())
        if stripped.startswith("E: "):
            element = stripped[3:].split()[0]
            while stack and stack[-1][0] >= indent:
                stack.pop()
            parent_path = tuple(node[1] for node in stack)
            attrs = []
            stack.append((indent, element, attrs))
            if element == "meta-data":
                rows.append((parent_path, attrs))
        elif stripped.startswith("A: ") and stack and indent > stack[-1][0]:
            stack[-1][2].append(stripped)
    matches = []
    for ancestry, attrs in rows:
        names = [match.group(1) for line in attrs if (match := name.fullmatch(line))]
        if key in names:
            require(names == [key], "ambiguous managed CUA manifest name")
            matches.append((ancestry, attrs))
    require(len(matches) == 1, "missing or duplicate managed CUA manifest flag")
    ancestry, attrs = matches[0]
    require(ancestry == ("manifest", "application"), "managed CUA flag is not application metadata")
    values = [line for line in attrs if line.startswith("A: http://schemas.android.com/apk/res/android:value(")]
    require(len(values) == 1 and value.fullmatch(values[0]), "managed CUA Android flag is not true")


MANAGED_RUNTIME = ("package.json", "lib/android-cua-production.mjs", "lib/android-cua.mjs",
                   "lib/virtual.mjs", "lib/native-bridge.js", "lib/native-client.js")


def managed_inputs(root):
    # These are the compiled entry and its local imports. A package manifest
    # alone does not ensure that both profiles can actually load the provider.
    plugin = root / "plugins/dsh-android-phone-control"
    return {name: digest(plugin / name) for name in MANAGED_RUNTIME} | {
        "cordis.patch.yml": digest(root / "scripts/profile-web.cordis.patch.yml")}


def check_engine(tar, abi, version, assets, cua_screen="", cua_timings=False, managed=False, compiled=None):
    prefix = "usr/lib/node_modules/@deepseek-ai/dsh/"
    native = "android_arm64" if abi == "arm64" else "android_x64"
    koffi = "@koromix/koffi-" + native.replace("_", "-")
    lock = candidate_lock(version)
    targets = {"package.json": ("@deepseek-ai/dsh", version)}
    for pkg, pin in {
        "@deepseek-ai/dsh-client-ui-react": version, "@deepseek-ai/dsh-session-store": version,
        "@deepseek-ai/dsh-web-frontend": version, "@earendil-works/pi-ai": lock["piAi"],
        **lock["vendor"], koffi: lock["vendor"]["koffi"],
    }.items():
        targets[f"node_modules/{pkg}/package.json"] = (pkg, pin)
    pinned_files = {}
    pinned_files["node_modules/@deepseek-ai/dsh-web-app/cua.patch.yml"] = "cua.patch.yml"
    for name in ["web-app", "computer-use", "cua", "agent-loop", "client-ui-session-panel"]:
        key = "@deepseek-ai/dsh-" + name
        targets[f"node_modules/{key}/package.json"] = (key, version)
    for key, pin in framework_packages(lock).items():
        targets[f"node_modules/{key}/package.json"] = (key, pin)
    for name in ("tool-bash", "working-directory-context", "tool-registry-native"):
        key = "@deepseek-ai/dsh-" + name
        targets[f"node_modules/{key}/package.json"] = (key, version)
    pinned_files["node_modules/@deepseek-ai/dsh-web-app/presets/chat.patch.yml"] = "presets/chat.patch.yml"
    pinned_files["node_modules/@deepseek-ai/dsh-tool-bash/lib/index.js"] = "tool-bash/lib/index.js"
    for key in lock["terminalAssets"]:
        package, path = key.split("/", 1)
        pkg = "@deepseek-ai/dsh-" + package
        targets[f"node_modules/{pkg}/package.json"] = (pkg, version)
        pinned_files[f"node_modules/{pkg}/{path}"] = key
    files = {f"node_modules/{koffi}/{native}/koffi.node",
             "node_modules/@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.wasm"}
    files.update(pinned_files)
    managed_loop = "node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js"
    if managed:
        require(version == CURRENT_VERSION, "managed capture hook requires the current pin")
        files.add(managed_loop)
    for key in assets:
        if key.startswith("package/lib/"):
            files.add("node_modules/@deepseek-ai/dsh-client-ui-react/" + key[len("package/"):])
        elif key.startswith("assets/"):
            files.add("node_modules/@deepseek-ai/dsh-web-frontend/dist/" + key)
    require(len(files) >= 10, "missing shipped React and web asset inventory")
    checked = {}
    profile_root = "home/.dsh/profiles/"
    profiles = {f"{profile_root}{kind}/cordis.patch.yml" for kind in ("web", "headless")}
    phone_packages = {f"{profile_root}{kind}/node_modules/@dsh-android/dsh-android-phone-control/"
                      for kind in ("web", "headless")}
    phone_manifests = {pkg + "package.json" for pkg in phone_packages}
    legacy_entries = {pkg + "lib/index.js" for pkg in phone_packages}
    cua_entries = {pkg + "lib/android-cua.mjs" for pkg in phone_packages}
    managed_entries = {pkg + "lib/android-cua-production.mjs" for pkg in phone_packages}
    cua_members = cua_entries | managed_entries | {pkg + "lib/virtual.mjs" for pkg in phone_packages}
    managed_files = {}
    if managed:
        require(compiled and set(compiled) == set(MANAGED_RUNTIME) | {"cordis.patch.yml"}, "missing managed build inputs")
        managed_files = {pkg + name: compiled[name] for pkg in phone_packages for name in MANAGED_RUNTIME}
        cua_members.update(managed_files)
    cua_peers = {f"{profile_root}node_modules/@deepseek-ai/dsh-{kind}":
                 f"{prefix}node_modules/@deepseek-ai/dsh-{kind}" for kind in ("cua", "computer-use")}
    seen_cua = set()
    profile_digests = {}
    require(not managed or (cua_screen == "virtual-1" and not cua_timings), "invalid managed CUA profile")
    if cua_screen:
        require(version == CURRENT_VERSION and re.fullmatch(r"virtual-[1-9][0-9]{0,19}", cua_screen)
                and int(cua_screen[8:]) <= 2**64 - 1, "invalid Android CUA candidate")
    for entry in tar:
        name = entry.name.removeprefix("./")
        if name in profiles:
            require(entry.isfile() and name not in profile_digests and entry.size < 1 << 20, "invalid profile")
            content = tar.extractfile(entry).read()
            text = content.decode("utf-8")
            expected = re.findall(r"^ +androidCuaProfile: (\S+)$", text, re.M)
            require(expected == (["managed-rc2" if managed else "virtual-rc2"] if cua_screen else []), "unexpected Android CUA profile")
            if cua_screen:
                require(re.findall(r"^ +screenId: (virtual-\d+)$", text, re.M) == [cua_screen] and
                        re.findall(r"^ +traceTimings: (\S+)$", text, re.M) == (["true"] if cua_timings else []),
                        "wrong Android CUA screen or timing flag")
                for row in ("ui-cua", "cua-runtime"):
                    require(f"- id: {row}\n  disabled: true" in text, "desktop CUA not disabled")
            profile_digests[name] = sha256(content).hexdigest()
            if managed:
                row = ("    - id: android-phone-control\n      name: '@dsh-android/dsh-android-phone-control'\n"
                       "      config:\n        androidCuaProfile: managed-rc2\n        screenId: virtual-1\n")
                require(text.count(row) == 1 and profile_digests[name] == compiled["cordis.patch.yml"],
                        "wrong managed CUA configuration or profile: " + name)
        if name in phone_manifests | legacy_entries | cua_members | set(cua_peers):
            require(name not in seen_cua, "duplicate Android CUA entry")
            seen_cua.add(name)
            if name in cua_peers and cua_screen:
                require(entry.issym() and not entry.linkname.startswith("/") and
                        posixpath.normpath(posixpath.join(posixpath.dirname(name), entry.linkname)) == cua_peers[name],
                        "wrong Android CUA peer link")
            elif name not in cua_peers:
                require(entry.isfile() and 0 < entry.size < 1 << 20, "invalid Android CUA provider entry")
                code = tar.extractfile(entry).read()
                if name in managed_files:
                    require(sha256(code).hexdigest() == managed_files[name], "stale managed CUA file: " + name)
                if name in phone_manifests:
                    pkg = json.loads(code)
                    active = "lib/android-cua-production.mjs" if managed else "lib/android-cua.mjs" if cua_screen else "lib/index.js"
                    require(pkg.get("name") == "@dsh-android/dsh-android-phone-control"
                            and pkg.get("type") == "module" and pkg.get("main") == active
                            and pkg.get("exports") == {".": "./" + active, "./package.json": "./package.json"},
                            "wrong active Android provider manifest: " + name)
                elif name in managed_entries:
                    require(managed and b"registerPhoneControlTools" not in code and b"./index.js" not in code
                            and b"./android-cua.mjs" in code, "wrong managed Android CUA entry: " + name)
                elif name in cua_entries:
                    require(b"registerPhoneControlTools" not in code and b"./index.js" not in code
                            and b"@deepseek-ai/dsh-cua" in code and b"android:private-native-control" in code,
                            "wrong Android CUA implementation: " + name)
        if not name.startswith(prefix):
            continue
        relative = name[len(prefix):]
        if relative not in targets and relative not in files:
            package = re.fullmatch(r"node_modules/(@deepseek-ai/dsh(?:-[^/]+)?)/package\.json", relative)
            if not package:
                continue
            # A stale first-party package outside the minimum proof set must
            # not silently survive in the snapshot either.
            targets[relative] = (package.group(1), version)
        require(entry.isfile() and entry.size and relative not in checked, "missing or duplicate entry: " + name)
        stream = tar.extractfile(entry)
        if relative in targets:
            pkg = json.load(stream)
            require((pkg["name"], pkg["version"]) == targets[relative], "wrong package: " + name)
            checked[relative] = pkg["version"]
        elif managed and relative == managed_loop:
            code = stream.read()
            hook = b'const androidCuaReady = await this.loopCtx.get("androidCuaBeforeToolCapture")?.refresh();'
            capture = b'const toolStep = ToolStep.capture(androidCuaReady === false ? { getAll: agent => this.loopCtx.tools.getAll(agent).filter(tool => tool.name !== "cua") } : this.loopCtx.tools, this);'
            marker = f"// dsh-mobile managed CUA before tool capture ({version})".encode()
            require(code.count(marker) == 1 and code.count(hook) == 1 and code.count(capture) == 1 and
                    re.search(re.escape(marker) + rb"\s+" + re.escape(hook) + rb"\s+signal\.throwIfAborted\(\);\s+" + re.escape(capture), code) is not None,
                    "missing managed CUA pre-capture lifecycle seam")
            require(0 <= code.find(b"async preStep(target, position) {") < code.find(marker) <
                    code.find(b"const assembly = await this.loopCtx.systemPrompt.assemble(") <
                    code.find(b'this.dispatch.waterfall("agent/pre-step"'), "wrong managed CUA capture order")
            checked[relative] = sha256(code).hexdigest()
        else:
            checked[relative] = file_digest(stream, "sha256").hexdigest()
    require(set(checked) == set(targets) | files, "incomplete engine: " + str((set(targets) | files) - set(checked)))
    require(phone_manifests | legacy_entries <= seen_cua, "missing Android phone-control package entry")
    if cua_screen:
        require(set(profile_digests) == profiles and seen_cua == phone_manifests | legacy_entries | (cua_members if managed else cua_members - managed_entries) | set(cua_peers),
                "missing Android CUA profile, provider files, or peer links")
        checked["androidCua"] = {"screenId": cua_screen, "traceTimings": cua_timings, "profiles": profile_digests, "mode": "managed-rc2" if managed else "virtual-rc2"}
        if managed:
            checked["androidCua"]["compiled"] = compiled
    else:
        require(not any(name.endswith(("/android-cua.mjs", "/android-cua-production.mjs", "/virtual.mjs")) for name in seen_cua),
                "unexpected Android CUA provider files")
    for path, key in pinned_files.items():
        require(checked[path] == assets.get(key), "wrong embedded " + key)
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
    lock = candidate_lock(os.environ.get("DSH_CANDIDATE_VERSION"))
    require(proof["stage"] == "inputs-only", "expected prepared inputs")
    require((proof["source"], proof["abi"], proof["version"], proof["commit"]) ==
            (source, abi, lock["version"], lock["commit"]), "stale candidate provenance")
    require(proof["overlay"] == digest(Path("scripts/snapshot-config/engine-overlay.json"))
            and proof["contract"] == digest(Path("scripts/contract.json")), "inputs changed after verification")
    require(proof["lock"] == lock["lockSha256"] and proof["bases"] == lock["nodeBases"]
            and proof["assets"] == lock["assetsSha256"][abi], "unreviewed source, bases or npm inputs")
    tools = Path(os.environ["ANDROID_HOME"]) / "build-tools"
    aapt = max((p for p in tools.glob("*/aapt2.exe" if os.name == "nt" else "*/aapt2") if re.fullmatch(r"\d+\.\d+\.\d+", p.parent.name)),
               key=lambda p: tuple(map(int, p.parent.name.split("."))))
    preview2 = os.environ.get("DSH_RC2_PREVIEW_2") == "true"
    if preview2:
        require(abi in ("arm64", "x86_64") and lock["version"] == CURRENT_VERSION
                and os.environ.get("GITHUB_REF") in ("refs/heads/main", "refs/tags/v0.15.0-preview-2")
                and os.environ.get("DSH_CUA_EXPECTED_SCREEN") == ""
                and os.environ.get("DSH_CUA_EXPECTED_TIMINGS") == "false", "invalid preview-2 target")
    cua91 = os.environ.get("DSH_RC2_CUA91") == "true"
    if cua91:
        check_cua91_source(abi, lock["version"], source, os.environ)
    cua92 = os.environ.get("DSH_RC2_CUA92") == "true"
    if cua92:
        check_cua92_source(abi, lock["version"], source, os.environ)
    cua93 = os.environ.get("DSH_RC2_CUA93") == "true"
    if cua93:
        check_cua93_source(abi, lock["version"], source, os.environ)
    local_cua = os.environ.get("DSH_RC2_CUA_LOCAL") == "true"
    if local_cua:
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        check_local_cua_source(abi, lock["version"], source, head, os.environ)
    hosted_cua = os.environ.get("DSH_RC2_CUA95") == "true"
    if hosted_cua:
        require(lock["version"] == CURRENT_VERSION and os.environ.get("DSH_CUA_EXPECTED_SCREEN") == "virtual-1"
                and os.environ.get("DSH_CUA_EXPECTED_TIMINGS") == "false", "invalid CUA95 configuration")
        subprocess.run(["node", "scripts/source-build/check-cua95-dispatch.mjs", abi, source], check=True)
        proof["dispatch"] = {"expectedSha": os.environ["DSH_CUA95_EXPECTED_SHA"],
                             "workflow": os.environ["GITHUB_WORKFLOW_REF"], "runId": os.environ["GITHUB_RUN_ID"]}
    require(os.environ.get("DSH_RC2_CUA94") != "true", "obsolete CUA94 switch")
    managed = cua92 or cua93 or local_cua or hosted_cua
    identity = check_manifest(subprocess.check_output([aapt, "dump", "badging", apk], text=True),
                              preview2, cua91, cua92, cua93, local_cua or hosted_cua)
    require(identity == (proof["versionCode"], proof["versionName"]), "wrong candidate version proof")
    if managed:
        check_managed_manifest(subprocess.check_output([aapt, "dump", "xmltree", "--file", "AndroidManifest.xml", apk], text=True))
        proof["managedAndroidFlag"] = True
    node = json.loads(Path(f".deploy-tmp/{'arm64' if abi == 'arm64' else 'x64'}-base/node-candidate.json").read_text())
    require(node["apkSha256"] == digest(apk) and node["version"] == "24.24.0" and node["abi"] == abi,
            "wrong Node proof or APK digest")
    assets = json.loads(Path(".deploy-tmp/rc1-assets.json").read_text())
    npm_digest = sha256("".join(f"{name} {value}\n" for name, value in sorted(assets["sha256"].items())).encode()).hexdigest()
    require(npm_digest == proof["assets"], "npm package evidence changed")
    require(assets["assets"].get("base") == lock["basePatchSha256"]
            and assets["assets"].get("web-app") == lock["webPatchSha256"], "unreviewed profile patch")
    require(assets["assets"].get("cua.patch.yml") == lock["cuaPatchSha256"], "unreviewed CUA patch")
    require(assets["assets"].get("presets/chat.patch.yml") == lock["chatPatchSha256"], "unreviewed chat preset")
    require(assets["assets"].get("tool-bash/lib/index.js") == lock["bashToolSha256"], "unreviewed Bash tool")
    for key, expected_digest in lock["terminalAssets"].items():
        require(assets["assets"].get(key) == expected_digest, "unreviewed terminal asset: " + key)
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
            engine = check_engine(tar, abi, lock["version"], assets["assets"],
                                  os.environ.get("DSH_CUA_EXPECTED_SCREEN", ""),
                                  os.environ.get("DSH_CUA_EXPECTED_TIMINGS") == "true", managed=managed,
                                  compiled=managed_inputs(Path.cwd()) if managed else None)
    proof.update(stage="apk-not-device-tested", apkSha256=node["apkSha256"], nodeVersion=node["version"],
                 node=node, engine=engine, native=native, licenseAssets=licenses, minSdk=28,
                 upstreamAssets=assets["assets"])
    out.mkdir()
    shutil.copyfile(apk, out / apk.name)
    require(digest(out / apk.name) == proof["apkSha256"], "copy changed")
    if cua91 or managed:
        (out / "SHA256SUMS").write_text(f'{proof["apkSha256"]}  {apk.name}\n')
    (out / "rc1-proof.json").write_text(json.dumps(proof, indent=2) + "\n")


if __name__ == "__main__":
    main()
