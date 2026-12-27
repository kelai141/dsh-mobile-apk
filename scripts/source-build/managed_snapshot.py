"""Managed Code 95 payload checks, independent of a source-build staging tree."""
from hashlib import sha256
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import runpy
import shutil
import subprocess

from harness_pin import CURRENT_VERSION

ROOT = Path(__file__).resolve().parents[2]
VERIFY = runpy.run_path(str(Path(__file__).with_name("verify-rc1-apk.py")))
ENGINE = VERIFY["ENGINE"]
LOOP = ENGINE + VERIFY["LOOP"]
PROFILES = "home/.dsh/profiles/"
PLUGIN = "@dsh-android/dsh-android-phone-control"
ENTRY = "lib/android-cua-production.mjs"
PEERS = {PROFILES + "node_modules/@deepseek-ai/dsh-" + p: ENGINE + "node_modules/@deepseek-ai/dsh-" + p
         for p in ("cua", "computer-use")}

# Independent reference bytes for the ordinary checkout (no lib/, npm or
# temporary stage). Reproduce with cua-rc2/stage.mjs --managed --screen virtual-1
# then the plugin's locked tsc 5.9.3. The loop is the locked 0.4.0-rc.1 npm
# lib/index.js after patchManagedAgentLoopSource. Pin the entire preStep body,
# not just the occurrence of the marker or names of the hooks.
COMPILED = {
    ENTRY: "f618380270af99b54aec3c058abcf4ea281a0f2b879ed20293513f75f6272eab",
    "lib/android-cua.mjs": "5897098dead0303782691c980b35aec1dd101943417b43c645fa8901cb5bfea5",
    "lib/virtual.mjs": "47e1139dff78fe3c667411781cbb5a9642a16679df290fa6baaf1fe9d8f601c6",
    "lib/native-bridge.js": "81317c92a3f258da72bccbabf0b21d391151188e2504260adec6704fbb7163c0",
    "lib/native-client.js": "82b35adb72669d051466c3349176bf109099b1ee62a8fd8c878a476f9df11c4f",
}
LOOP_SHA256 = "4f08ba793a624e64cd292cb6f3dedb75e74188d813e03c5bb94d1e099c9cf5b6"

PHONE = "    - id: android-phone-control\n      name: '@dsh-android/dsh-android-phone-control'\n"
CONFIG = "      config:\n        androidCuaProfile: managed-rc2\n        screenId: virtual-1\n\n"
DISABLED = ("\n# The composite owns activation and the exclusive registry. No desktop providers.\n"
            "- id: ui-cua\n  disabled: true\n- id: cua-runtime\n  disabled: true\n")


def managed_profile(template):
    # Use the same source slot as stage.mjs, or its already prepared output.
    slot = re.compile(r"      # BEGIN RC2 CUA\n(?:      # [^\n]+\n){2}      # END RC2 CUA\n")
    if slot.search(template):
        template = slot.sub(CONFIG, template, count=1) + DISABLED
    if (template.count(PHONE + CONFIG) != 1 or not template.endswith(DISABLED)
            or re.findall(r"^\s*(?:- )?id: (android-phone-control|ui-cua|cua-runtime)\s*$", template, re.M)
            != ["android-phone-control", "ui-cua", "cua-runtime"]
            or re.findall(r"^\s*(androidCuaProfile|screenId|traceTimings):", template, re.M)
            != ["androidCuaProfile", "screenId"]):
        raise ValueError("expected a single managed-rc2 virtual-1 profile without timings or desktop providers")
    return template.encode()


def managed_package(package):
    if (package.get("name") != PLUGIN or package.get("type") != "module"
            or package.get("main") not in ("lib/index.js", ENTRY)
            or package.get("exports") != {".": "./" + package["main"], "./package.json": "./package.json"}):
        raise ValueError("unexpected phone-control package template")
    package = {**package, "main": ENTRY, "exports": {**package["exports"], ".": "./" + ENTRY}}
    return (json.dumps(package, indent=2, ensure_ascii=False) + "\n").encode()


class ManagedSnapshot:
    """Observe only managed entries while the existing Node/Harness scan streams the tar."""

    def __init__(self, version):
        if version != CURRENT_VERSION or version != "0.4.0-rc.1":
            raise ValueError("managed Code 95 needs the current Harness pin")
        if set(VERIFY["MANAGED_RUNTIME"]) != set(COMPILED) | {"package.json"}:
            raise ValueError("managed runtime pin set changed")
        profile = managed_profile((ROOT / "scripts/profile-web.cordis.patch.yml").read_text(encoding="utf-8"))
        package = managed_package(json.loads((ROOT / "plugins/dsh-android-phone-control/package.json").read_bytes()))
        self.pending = {LOOP: LOOP_SHA256}
        for kind in ("web", "headless"):
            root = PROFILES + kind + "/"
            plugin = root + "node_modules/" + PLUGIN + "/"
            self.pending[root + "cordis.patch.yml"] = sha256(profile).hexdigest()
            self.pending[plugin + "package.json"] = sha256(package).hexdigest()
            self.pending[plugin + "lib/index.js"] = None  # Retained for legacy tests, never the active export.
            self.pending.update({plugin + path: digest for path, digest in COMPILED.items()})
        self.packages = {p + "/package.json" for p in PEERS.values()} | {LOOP.removesuffix("lib/index.js") + "package.json"}
        self.required = set(self.pending) | set(PEERS)
        self.parents = {str(p) for name in self.required | self.packages for p in PurePosixPath(name).parents}
        self.links = set(PEERS)

    def observe(self, archive, entry, name):
        if name in self.parents and not entry.isdir():
            raise ValueError("invalid managed CUA parent: " + name)
        if name not in self.required:
            return
        if name in PEERS:
            if (name not in self.links or not entry.issym() or entry.linkname.startswith("/")
                    or posixpath.normpath(posixpath.join(posixpath.dirname(name), entry.linkname)) != PEERS[name]):
                raise ValueError("invalid or duplicate managed CUA peer link: " + name)
            self.links.remove(name)
            return
        if name not in self.pending or not entry.isfile() or not 0 < entry.size < 1 << 20:
            raise ValueError("invalid or duplicate managed CUA file: " + name)
        expected = self.pending.pop(name)
        if expected is not None and sha256(archive.extractfile(entry).read()).hexdigest() != expected:
            raise ValueError("wrong managed CUA capture hook" if name == LOOP else "stale managed CUA file: " + name)

    def finish(self, manifests):
        missing = set(self.pending) | self.links | (self.packages - manifests)
        if missing:
            raise ValueError("missing managed CUA inputs: " + ", ".join(sorted(missing)))


def aapt2():
    name = "aapt2.exe" if os.name == "nt" else "aapt2"
    for var in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        if os.environ.get(var):
            tools = Path(os.environ[var]) / "build-tools"
            versions = [p for p in tools.glob("*/" + name) if re.fullmatch(r"\d+\.\d+\.\d+", p.parent.name)]
            if versions:
                return max(versions, key=lambda p: tuple(map(int, p.parent.name.split("."))))
    if found := shutil.which(name):
        return found
    raise ValueError("managed APK verification requires Android SDK aapt2")


def check_managed_apk(path):
    # The actual application-level metadata must be a typed, unique boolean.
    tool = aapt2()
    badging = subprocess.check_output([tool, "dump", "badging", path], text=True, encoding="utf-8")
    local = "versionName='0.15.0-preview-cua-local95'" in badging
    identity = VERIFY["check_manifest"](badging, preview3=not local, local_cua=local)
    if identity not in ((95, "0.15.0-preview-3"), (95, "0.15.0-preview-cua-local95")):
        raise ValueError("wrong managed Code 95 APK identity")
    xml = subprocess.check_output([tool, "dump", "xmltree", "--file", "AndroidManifest.xml", path],
                                  text=True, encoding="utf-8")
    VERIFY["check_managed_manifest"](xml)
