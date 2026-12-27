"""Validate the delivered APK, then emit one APK plus one proof. Never publish."""
from hashlib import file_digest, sha256
import io
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile

from apk_native import check_native
from harness_pin import CURRENT_VERSION, candidate_lock, framework_packages


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def check_cua91_source(abi, version, source, env):
    require(env.get("DSH_LOCAL_PREVIEW_3") != "true" and abi == "arm64" and version == CURRENT_VERSION
            and env.get("GITHUB_REF") == "refs/heads/main"
            and env.get("GITHUB_EVENT_NAME") in ("workflow_dispatch", "push")
            and re.fullmatch("[a-f0-9]{40}", source) and source == env.get("GITHUB_SHA") == env.get("DSH_CUA91_EXPECTED_SHA")
            and env.get("DSH_CUA_EXPECTED_SCREEN") == "virtual-1" and env.get("DSH_CUA_EXPECTED_TIMINGS") == "false",
            "invalid official CUA91 provenance or configuration")


def check_cua92_source(abi, version, source, env):
    require(env.get("DSH_LOCAL_PREVIEW_3") != "true" and abi == "arm64" and version == CURRENT_VERSION
            and env.get("GITHUB_REF") == "refs/heads/main"
            and env.get("GITHUB_EVENT_NAME") in ("workflow_dispatch", "push")
            and re.fullmatch("[a-f0-9]{40}", source) and source == env.get("GITHUB_SHA") == env.get("DSH_CUA92_EXPECTED_SHA")
            and env.get("DSH_CUA_EXPECTED_SCREEN") == "virtual-1" and env.get("DSH_CUA_EXPECTED_TIMINGS") == "false",
            "invalid managed CUA92 provenance or configuration")


def check_cua93_source(abi, version, source, env):
    require(env.get("DSH_LOCAL_PREVIEW_3") != "true" and abi == "arm64" and version == CURRENT_VERSION
            and env.get("GITHUB_REF") == "refs/heads/main"
            and env.get("GITHUB_EVENT_NAME") == "push"
            and re.fullmatch("[a-f0-9]{40}", source) and source == env.get("GITHUB_SHA") == env.get("DSH_CUA93_EXPECTED_SHA")
            and env.get("DSH_CUA_EXPECTED_SCREEN") == "virtual-1" and env.get("DSH_CUA_EXPECTED_TIMINGS") == "false",
            "invalid managed CUA93 provenance or configuration")


def check_local_cua_source(abi, version, source, head, env):
    require(env.get("DSH_LOCAL_PREVIEW_3") != "true" and env.get("DSH_PREVIEW_3") != "true"
            and abi in ("arm64", "x86_64") and version == CURRENT_VERSION and env.get("GITHUB_ACTIONS") != "true"
            and re.fullmatch("[a-f0-9]{40}", source) and source == head
            and env.get("DSH_CUA_EXPECTED_SCREEN") == "virtual-1" and env.get("DSH_CUA_EXPECTED_TIMINGS") == "false",
            "invalid local managed CUA provenance or configuration")


def check_preview3_inputs(proof, env, *, local):
    # Local receipts cannot become release proofs, even with the same version and ABI.
    fields = {"stage", "versionName", "versionCode", "source", "version", "commit",
              "overlay", "contract", "lock", "bases", "assets", "abi"}
    selector = "DSH_LOCAL_PREVIEW_3" if local else "DSH_PREVIEW_3"
    if local:
        fields.add("localPreview")
    require(set(proof) == fields and proof["stage"] == "inputs-only"
            and (not local or proof["localPreview"] is True), "unexpected preview-3 inputs")
    require(proof["abi"] in ("arm64", "x86_64") and proof["version"] == CURRENT_VERSION
            and proof["versionName"] == "0.15.0-preview-3"
            and type(proof["versionCode"]) is int and proof["versionCode"] == 95
            and env.get(selector) == "true"
            and env.get("DSH_CUA_EXPECTED_SCREEN") == "virtual-1"
            and env.get("DSH_CUA_EXPECTED_TIMINGS") == "false"
            and env.get("ORG_GRADLE_PROJECT_phoneControlCua") == "true", "invalid preview-3 target")
    require(not any(key.startswith(("DSH_RC2_CUA", "DSH_RC2_PREVIEW")) and env[key] == "true" for key in env),
            "mixed preview-3 and test switches")


def check_local_preview3_source(proof, head, env):
    check_preview3_inputs(proof, env, local=True)
    require(env.get("GITHUB_ACTIONS") != "true" and not env.get("DSH_PREVIEW_3")
            and not any(env.get(key) for key in ("GITHUB_WORKFLOW_REF", "GITHUB_RUN_ID", "GITHUB_SHA",
                                                 "ORG_GRADLE_PROJECT_versionCode", "ORG_GRADLE_PROJECT_versionNameSuffix"))
            and not any(re.match(r"DSH_(RC2_|CUA\d)", key) and env[key] for key in env)
            and env.get("DSH_CANDIDATE_VERSION") == CURRENT_VERSION
            and re.fullmatch("[a-f0-9]{40}", head) and proof["source"] == head, "invalid local preview-3 source")


def check_preview3_source(proof, env):
    require(env.get("DSH_LOCAL_PREVIEW_3") != "true", "mixed preview-3 sources")
    check_preview3_inputs(proof, env, local=False)
    subprocess.run(["node", Path(__file__).with_name("shell-identity.mjs"), "--release", proof["source"]],
                   env=env, check=True)


def check_manifest(text, preview3=False, cua91=False, cua92=False, cua93=False, local_cua=False):
    require(sum((preview3, cua91, cua92, cua93, local_cua)) <= 1, "mixed candidate identity")
    suffix = "-cua-local95" if local_cua else "-cua-test93" if cua93 else "-cua-test92" if cua92 else "-cua-test91" if cua91 else "-test2"
    if preview3:
        identity = json.loads(subprocess.check_output(["node", Path(__file__).with_name("shell-identity.mjs")]))
    else:
        identity = json.loads(Path(__file__).with_name("shell-test-profiles.json").read_bytes())[suffix]
    code, name = identity["versionCode"], identity["versionName"]
    packages = [line.split() for line in text.splitlines() if line.startswith("package: ")]
    require(len(packages) == 1, "wrong APK identity: expected one package")
    for field in ("name='com.dsharnessmobile.shell'", f"versionCode='{code}'", f"versionName='{name}'"):
        key = field.split("=", 1)[0] + "="
        require([item for item in packages[0] if item.startswith(key)] == [field], "wrong APK identity: " + field)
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


ENGINE = "usr/lib/node_modules/@deepseek-ai/dsh/"
DSH = "node_modules/@deepseek-ai/dsh-"
LOOP = DSH + "agent-loop/lib/index.js"
HOOK = b'const androidCuaReady = await this.loopCtx.get("androidCuaBeforeToolCapture")?.refresh();'
CAPTURE = b'const toolStep = ToolStep.capture(androidCuaReady === false ? { getAll: agent => this.loopCtx.tools.getAll(agent).filter(tool => tool.name !== "cua") } : this.loopCtx.tools, this);'
MARKER = f"// dsh-mobile managed CUA before tool capture ({CURRENT_VERSION})".encode()


def raw_asset_paths(lock, index):
    # Derive the complete inventory from reviewed packages, never from the
    # mutable list of files in the input receipt, stage or APK.
    paths = {"base": DSH + "base/cordis.patch.yml", "web-app": DSH + "web-app/cordis.patch.yml",
             "cua.patch.yml": DSH + "web-app/cua.patch.yml",
             "presets/chat.patch.yml": DSH + "web-app/presets/chat.patch.yml"}
    for key in ["tool-bash/lib/index.js", *lock["terminalAssets"]]:
        paths[key] = DSH + key
    for suffix in ("", ".react", ".react-dom", ".react-dom-client", ".react-jsx-runtime",
                   ".react-virtual", ".rolldown-runtime"):
        lib = f"lib/client{suffix}.js"
        paths["package/" + lib] = DSH + "client-ui-react/" + lib
    web = set(re.findall(rb"assets/[\w.-]+\.(?:js|css)", index))
    require(any(name.endswith(b".js") for name in web), "missing upstream web entry")
    for name in sorted(web):
        paths[name.decode()] = DSH + "web-frontend/dist/" + name.decode()
    return paths


def locked_members(cache, filename, hashes):
    require(re.fullmatch(r"[a-z0-9._-]+\.tgz", filename) and filename in hashes,
            "unapproved npm archive: " + filename)
    data = (cache / filename).read_bytes()
    require(sha256(data).hexdigest() == hashes[filename], "wrong npm archive: " + filename)
    # Parse the exact bytes hashed above. Never unpack tar paths or links.
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for member in archive:
            if not member.isfile():
                continue
            name = member.name.removeprefix("package/")
            require(member.name == "package/" + name and "\\" not in name
                    and not {"", ".", ".."}.intersection(name.split("/")), "invalid npm path: " + name)
            yield name, archive.extractfile(member).read()


def restore_sources(root, engine, lock, assets):
    registry = json.loads((root / "scripts/patches/registry.json").read_bytes())
    patches = {path.removeprefix(ENGINE) for patch in registry["patches"] if patch.get("scope") == "engine"
               for path in [patch["target"], *patch.get("additionalTargets", [])]}
    overlay = json.loads((root / "scripts/snapshot-config/engine-overlay.json").read_bytes())
    packages = {**overlay["packages"], **overlay["pins"], "@deepseek-ai/dsh": lock["version"]}
    require({name.lstrip("@").replace("/", "-") + "-" + version + ".tgz"
             for name, version in packages.items() if name.startswith("@deepseek-ai/dsh")} ==
            {name for name in assets["sha256"] if name.startswith("deepseek-ai-dsh-")},
            "incomplete first-party replay inventory")
    cache = root / ".deploy-tmp/engine-overlay"
    sources = {}
    fixed = {LOOP, DSH + "base/cordis.patch.yml", DSH + "web-app/cordis.patch.yml",
             DSH + "web-app/cua.patch.yml", DSH + "web-app/presets/chat.patch.yml",
             DSH + "tool-bash/lib/index.js", *(DSH + key for key in lock["terminalAssets"])}
    for package, version in packages.items():
        require(re.fullmatch(r"(?:@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._-]*", package),
                "invalid replay package: " + package)
        prefix = "" if package == "@deepseek-ai/dsh" else "node_modules/" + package + "/"
        first_party = not prefix or prefix.startswith(DSH)
        if not first_party and not any(path.startswith(prefix) for path in patches):
            continue
        require(not first_party or version == lock["version"], "mixed replay package: " + package)
        filename = package.lstrip("@").replace("/", "-") + "-" + version + ".tgz"
        for name, data in locked_members(cache, filename, assets["sha256"]):
            path = prefix + name
            # Include every engine browser bundle/chunk and script that can
            # undergo a shebang rewrite, even if it has no individual pin.
            browser = (re.fullmatch(r"lib/client(?:\.[^/]+)?\.js", name) or
                       (path.startswith(DSH + "web-frontend/dist/") and name.endswith((".html", ".js", ".css"))))
            script = data.startswith(b"#!/usr/bin/env ") and not name.endswith(".d.ts")
            if name == "package.json":
                if not any(target.startswith(prefix) for target in patches):
                    continue
                pkg = json.loads(data)
                require((pkg["name"], pkg["version"]) == (package, version), "wrong replay package: " + package)
            elif path in fixed or path in patches or (first_party and (browser or script)):
                require(data and path not in sources, "empty or duplicate upstream file: " + path)
                sources[path] = sha256(data).hexdigest()
            else:
                continue
            dest = engine / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open("xb") as stream:
                stream.write(data)
    require(patches | fixed <= sources.keys(), "missing engine patch or pin input")
    paths = raw_asset_paths(lock, (engine / (DSH + "web-frontend/dist/index.html")).read_bytes())
    require({key: sources[path] for key, path in paths.items()} == assets["assets"],
            "upstream asset inventory differs from locked npm archives")
    return sources, paths


def restore_web_seed(root, base, replay):
    # app-boot records the package names in the seed before the build replaces
    # that profile. Reading the final stage here would recreate the wrong list.
    name = "home/.dsh/profiles/web/cordis.patch.yml"
    seed = json.loads((root / "scripts/snapshot-config/slim.json").read_bytes())["retiredWebSeed"]
    require(digest(base) == seed["sha256"], "wrong web seed archive")
    with tarfile.open(base, "r|xz") as archive:
        for entry in archive:
            if entry.name.removeprefix("./") == name:
                require(entry.isfile() and entry.size, "invalid web seed")
                dest = replay / name
                dest.parent.mkdir(parents=True)
                dest.write_bytes(archive.extractfile(entry).read())
                return
    raise ValueError("missing web seed")


def check_replay(engine, stage, sources, patched, paths):
    evidence = {}
    for path, raw in sorted(sources.items()):
        expected = digest(engine / path)
        actual = stage / path
        require(actual.is_file() and not actual.is_symlink(), "missing staged engine asset: " + path)
        staged = digest(actual)
        require(staged == expected, "wrong staged engine asset: " + path)
        evidence[path] = {"upstream": raw, "patched": patched[path], "replayed": expected, "stage": staged}
    # RC1 has exactly these transformations among its reviewed assets. A
    # no-op lowerer, or a patch to a previously verbatim pin, must fail even
    # if the production build and independent replay agree with each other.
    for key, path in paths.items():
        web_entry = key.startswith("assets/") and key.endswith(".js")
        lower = web_entry or key in ("client-ui-tool/lib/client.js", "package/lib/client.react-dom-client.js")
        require((sources[path] != patched[path]) == web_entry
                and (patched[path] != evidence[path]["replayed"]) == lower,
                "unexpected RC asset transformation: " + key)
    return evidence


def replay_assets(root, abi, lock, assets, managed):
    work = root / ".deploy-tmp"
    stage = work / "snapshot-013" / abi / "stage/root" / ENGINE
    base = work / ("arm64-base" if abi == "arm64" else "x64-base")
    with tempfile.TemporaryDirectory(prefix="rc1-replay-", dir=work) as temp:
        replay = Path(temp)
        engine = replay / ENGINE
        sources, paths = restore_sources(root, engine, lock, assets)
        restore_web_seed(root, base / "base-dsh.tar.xz", replay)
        # Apply the reviewed transforms once, in build order, on pristine inputs.
        # Neither the stage nor any APK bytes are inputs to this computation.
        runner = ["node", "scripts/patches/apply-patches.mjs", replay, "--scope", "engine"]
        for mode in ("--apply", "--check"):
            subprocess.run([*runner, mode], cwd=root, check=True, stdout=subprocess.DEVNULL)
        if managed:
            anchor = b"const toolStep = ToolStep.capture(this.loopCtx.tools, this);"
            code = (engine / LOOP).read_bytes()
            require(code.count(anchor) == 1 and MARKER not in code and HOOK not in code,
                    "ambiguous upstream managed CUA capture")
            block = b"\n\t\t".join((MARKER, HOOK, b"signal.throwIfAborted();", CAPTURE))
            (engine / LOOP).write_bytes(code.replace(anchor, block))
        patched = {path: digest(engine / path) for path in sources}
        subprocess.run(["node", "scripts/check-browser-syntax-floor.mjs", "--degrade", "--stage", replay],
                       cwd=root, check=True)
        subprocess.run([sys.executable, "scripts/fix-shebang.py", replay / "usr",
                        "/data/user/0/com.dsharnessmobile.shell/files/usr"], cwd=root, check=True)
        return check_replay(engine, stage, sources, patched, paths), paths


def check_engine(tar, abi, version, expected_files, cua_screen="", cua_timings=False, managed=False, compiled=None):
    require(abi in ("arm64", "x86_64"), "unsupported APK ABI")
    prefix = ENGINE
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
    for name in ["web-app", "computer-use", "cua", "agent-loop", "client-ui-session-panel"]:
        key = "@deepseek-ai/dsh-" + name
        targets[f"node_modules/{key}/package.json"] = (key, version)
    for key, pin in framework_packages(lock).items():
        targets[f"node_modules/{key}/package.json"] = (key, pin)
    for name in ("tool-bash", "working-directory-context", "tool-registry-native"):
        key = "@deepseek-ai/dsh-" + name
        targets[f"node_modules/{key}/package.json"] = (key, version)
    for key in lock["terminalAssets"]:
        pkg = "@deepseek-ai/dsh-" + key.split("/", 1)[0]
        targets[f"node_modules/{pkg}/package.json"] = (pkg, version)
    files = {f"node_modules/{koffi}/{native}/koffi.node",
             "node_modules/@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.wasm", *expected_files}
    require(len(files) >= 10, "missing shipped React and web asset inventory")
    if managed:
        require(version == CURRENT_VERSION and LOOP in files, "managed capture hook requires the current pin")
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
        elif managed and relative == LOOP:
            code = stream.read()
            marker, hook, capture = MARKER, HOOK, CAPTURE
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
    for path, expected in expected_files.items():
        require(checked[path] == expected, "wrong embedded " + path)
    return checked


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
    require(os.environ.get("DSH_RC2_PREVIEW_2") != "true", "retired preview-2 switch")
    local_preview = os.environ.get("DSH_LOCAL_PREVIEW_3") == "true"
    preview3 = os.environ.get("DSH_PREVIEW_3") == "true"
    require(local_preview == ("localPreview" in proof), "mismatched local preview receipt")
    if local_preview:
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        check_local_preview3_source(proof, head, os.environ)
        require(apk.name == f'dsh-mobile-apk-v{proof["versionName"]}-{abi}.apk', "wrong local preview APK name")
    if preview3:
        check_preview3_source(proof, os.environ)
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
    # Compiled support is independent of user consent and device acceptance.
    managed = preview3 or local_preview or cua92 or cua93 or local_cua or hosted_cua
    identity = check_manifest(subprocess.check_output([aapt, "dump", "badging", apk], text=True),
                              preview3 or local_preview, cua91, cua92, cua93, local_cua or hosted_cua)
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
    evidence, paths = replay_assets(Path.cwd(), abi, lock, assets, managed)
    expected = {path: row["replayed"] for path, row in evidence.items()}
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
            engine = check_engine(tar, abi, lock["version"], expected,
                                  os.environ.get("DSH_CUA_EXPECTED_SCREEN", ""),
                                  os.environ.get("DSH_CUA_EXPECTED_TIMINGS") == "true", managed=managed,
                                  compiled=managed_inputs(Path.cwd()) if managed else None)
    for path, row in evidence.items():
        row["embedded"] = engine[path]
    proof.update(stage="apk-not-device-tested", apkSha256=node["apkSha256"], nodeVersion=node["version"],
                 node=node, engine=engine, native=native, licenseAssets=licenses, minSdk=28,
                 upstreamAssets=assets["assets"], upstreamPaths=paths, engineAssetReplay=evidence)
    out.mkdir()
    shutil.copyfile(apk, out / apk.name)
    require(digest(out / apk.name) == proof["apkSha256"], "copy changed")
    if cua91 or managed:
        (out / "SHA256SUMS").write_text(f'{proof["apkSha256"]}  {apk.name}\n')
    (out / "rc1-proof.json").write_text(json.dumps(proof, indent=2) + "\n")


if __name__ == "__main__":
    main()
