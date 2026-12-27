"""Tiny in-memory Code 95 inventories; no SDK, plugin installation or staging."""
from hashlib import sha256
import io
import json
from pathlib import Path
import posixpath
import sys
import tarfile
import unittest
from unittest.mock import Mock, patch
import zipfile

import managed_snapshot as cua
from harness_pin import CURRENT_VERSION, candidate_lock
from test_snapshot_pin import gate, manifest, node, root
from test_verify_rc1_apk import MANAGED_XML


def digest(data):
    return sha256(data).hexdigest()


def snapshot(entries):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:xz", preset=0) as archive:
        for name, value in entries:
            item = tarfile.TarInfo(name)
            if isinstance(value, str):
                item.type, item.linkname = tarfile.SYMTYPE, value
                archive.addfile(item)
            else:
                item.size = len(value)
                archive.addfile(item, io.BytesIO(value))
    stream.seek(0)
    return stream


def inventory(abi, runtime, loop):
    files = {node: abi.encode(), root: manifest(CURRENT_VERSION), cua.LOOP: loop}
    for peer, target in cua.PEERS.items():
        files[peer] = posixpath.relpath(target, posixpath.dirname(peer))
    for name in ("cua", "computer-use", "agent-loop"):
        pkg = "@deepseek-ai/dsh-" + name
        files[cua.ENGINE + "node_modules/" + pkg + "/package.json"] = manifest(CURRENT_VERSION, pkg)
    template = (cua.ROOT / "scripts/profile-web.cordis.patch.yml").read_text(encoding="utf-8")
    pkg = json.loads((cua.ROOT / "plugins/dsh-android-phone-control/package.json").read_bytes())
    for kind in ("web", "headless"):
        path = cua.PROFILES + kind + "/"
        plugin = path + "node_modules/" + cua.PLUGIN + "/"
        files[path + "cordis.patch.yml"] = cua.managed_profile(template)
        files[plugin + "package.json"] = cua.managed_package(pkg)
        files[plugin + "lib/index.js"] = b"legacy"
        files.update({plugin + n: data for n, data in runtime.items()})
    return files


class ManagedSnapshotTest(unittest.TestCase):
    def setUp(self):
        # Substitute only the fixture digests, never the reader or validators.
        self.runtime = {path: path.encode() for path in cua.COMPILED}
        self.loop = b"refresh then capture"
        for abi in ("arm64", "x86_64"):
            self.enterContext(patch.dict(gate["ANDROID"]["runtime"][abi], {node: digest(abi.encode())}))
        self.enterContext(patch.dict(cua.COMPILED, {path: digest(data) for path, data in self.runtime.items()}))
        self.enterContext(patch.object(cua, "LOOP_SHA256", digest(self.loop)))
        self.files = inventory("arm64", self.runtime, self.loop)

    def check(self, files, abi="arm64", managed=True):
        return gate["check_snapshot"](snapshot(files.items()), abi, CURRENT_VERSION, managed)

    def test_both_abis_without_staging_and_existing_node_and_engine_checks(self):
        for abi in ("arm64", "x86_64"):
            self.assertEqual(self.check(inventory(abi, self.runtime, self.loop), abi), 4)
        with self.assertRaisesRegex(ValueError, "Android Node"):
            self.check(self.files, "x86_64")
        with self.assertRaisesRegex(ValueError, "wrong Harness"):
            self.check(self.files | {root: manifest("0.3.0-rc.2")})
        plain = {k: self.files[k] for k in (node, root)}
        self.assertEqual(self.check(plain, managed=False), 1)
        with self.assertRaisesRegex(ValueError, "missing managed"):
            self.check(plain)

    def test_template_staged_and_ordinary_are_equivalent(self):
        profile = self.files[cua.PROFILES + "web/cordis.patch.yml"].decode()
        self.assertEqual(cua.managed_profile(profile), profile.encode())
        for bad in (profile.replace("managed-rc2", "virtual-rc2"), profile.replace("virtual-1", "virtual-2"),
                    profile.replace("virtual-1", "virtual-1\n        traceTimings: true"),
                    profile + cua.DISABLED, profile.replace("disabled: true", "disabled: false")):
            with self.subTest(bad=len(bad)), self.assertRaises(ValueError):
                cua.managed_profile(bad)

    def test_missing_duplicate_aliased_and_replaced_files(self):
        for name, data in self.files.items():
            if name in (node, root):
                continue
            with self.subTest(missing=name), self.assertRaises(ValueError):
                self.check({k: v for k, v in self.files.items() if k != name})
            with self.subTest(duplicate=name), self.assertRaises(ValueError):
                self.check(self.files | {"./" + name: data})
            if not name.endswith("lib/index.js") or name == cua.LOOP:
                with self.subTest(changed=name), self.assertRaises(ValueError):
                    self.check(self.files | {name: b"stale"})
        for name in cua.PEERS:
            for wrong in ("/" + cua.PEERS[name], "../old", b"not a symlink"):
                with self.subTest(peer=name, target=wrong), self.assertRaisesRegex(ValueError, "peer link"):
                    self.check(self.files | {name: wrong})
        with self.assertRaisesRegex(ValueError, "managed CUA parent"):
            self.check(self.files | {cua.PROFILES + "web/node_modules": "../other"})

    def test_matching_stale_profiles_and_code_are_not_the_reference(self):
        for suffix in ("cordis.patch.yml", cua.PLUGIN + "/package.json", *self.runtime):
            altered = {k: v + b"\n" for k, v in self.files.items() if k.endswith(suffix)}
            self.assertEqual(len(altered), 2)
            with self.subTest(file=suffix), self.assertRaisesRegex(ValueError, "stale managed"):
                self.check(self.files | altered)
        with self.assertRaisesRegex(ValueError, "capture hook"):
            self.check(self.files | {cua.LOOP: b"capture then refresh"})

    def test_apk_checks_actual_typed_flag_and_snapshot_in_one_pass(self):
        pin = candidate_lock(None)
        data = snapshot(self.files.items()).getvalue()
        hard = dict(schema=2, complete=True, fingerprint=digest(data),
                    harness={k: pin[k] for k in ("version", "commit", "lockSha256", "packagesSha256")})

        def check(xml, *, name="0.15.0-preview-3", include=True, fingerprint=hard["fingerprint"]):
            stream = io.BytesIO()
            with zipfile.ZipFile(stream, "w") as apk:
                apk.writestr(gate["SNAPSHOT"], data)
                apk.writestr(gate["HARD_MANIFEST"], json.dumps(hard | {"fingerprint": fingerprint}))
                if include:
                    apk.writestr("AndroidManifest.xml", b"binary manifest fixture")
            badging = (f"package: name='com.dsharnessmobile.shell' versionCode='95' versionName='{name}'\n"
                       "minSdkVersion:'28'\n")
            opened = []
            original = zipfile.ZipFile.open

            def track(archive, path, *args, **kwargs):
                opened.append(path)
                return original(archive, path, *args, **kwargs)

            def dump(command, **kwargs):
                if command[0] == "node":
                    return json.dumps(dict(versionCode=95, versionName="0.15.0-preview-3"))
                self.assertIs(command[-1], stream)
                if command[2] == "badging":
                    return badging
                self.assertEqual(command[:-1], ["aapt2", "dump", "xmltree", "--file", "AndroidManifest.xml"])
                return xml

            with (patch.object(cua, "aapt2", return_value="aapt2"),
                  patch.object(cua.subprocess, "check_output", side_effect=dump),
                  patch.object(zipfile.ZipFile, "open", track),
                  patch.dict(gate["check_apk"].__globals__, check_native=lambda *args: None)):
                self.assertEqual(gate["check_apk"](stream, "arm64", CURRENT_VERSION, True), 4)
            self.assertEqual(opened.count(gate["SNAPSHOT"]), 1)

        for name in ("0.15.0-preview-3", "0.15.0-preview-cua-local95"):
            check(MANAGED_XML, name=name)
        for bad in ("", MANAGED_XML * 2, MANAGED_XML.replace("=true", "=false"),
                    MANAGED_XML.replace("=true", '="true"'), MANAGED_XML.replace("E: application", "E: activity")):
            with self.subTest(xml=len(bad)), self.assertRaises(ValueError):
                check(bad)
        with self.assertRaisesRegex(ValueError, "APK identity"):
            check(MANAGED_XML, name="0.15.0-preview-test2")
        with self.assertRaisesRegex(ValueError, "APK manifest"):
            check(MANAGED_XML, include=False)
        with self.assertRaisesRegex(ValueError, "fingerprint"):
            check(MANAGED_XML, fingerprint="0" * 64)

    def test_cli_flag_is_opt_in_for_both_inputs(self):
        for mode in ("--apk", "--snapshot"):
            for managed in (True, False):
                argv = ["gate", "--abi", "x86_64", mode, "fixture"] + (["--managed-cua"] if managed else [])
                func = "check_apk" if mode == "--apk" else "check_snapshot"
                verify = Mock(return_value=4)
                stream = io.BytesIO()
                with (patch.object(sys, "argv", argv), patch.object(Path, "open", return_value=stream),
                      patch.dict(gate["main"].__globals__, {func: verify},
                                 candidate_lock=lambda _: {"version": CURRENT_VERSION}),
                      patch("builtins.print")):
                    gate["main"]()
                verify.assert_called_once_with(Path("fixture") if mode == "--apk" else stream,
                                               "x86_64", CURRENT_VERSION, managed)

    def test_fingerprint_includes_bytes_after_tar_end(self):
        data = snapshot(self.files.items()).getvalue() + bytes(1 << 17)
        reader = gate["FingerprintReader"](io.BytesIO(data))
        self.assertEqual(gate["check_snapshot"](reader, "arm64", CURRENT_VERSION, True), 4)
        self.assertEqual(reader.fingerprint(), digest(data))


if __name__ == "__main__":
    unittest.main()
