"""Exercise the candidate APK inventories without an Android SDK."""
from hashlib import sha256
import io
import lzma
import json
import os
import subprocess
import posixpath
import tarfile
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest import mock
import warnings
import zipfile

verifier = runpy.run_path(str(Path(__file__).with_name("verify-rc1-apk.py")))
check_engine = verifier["check_engine"]


# AAPT2 2.19-12006047: compiled manifest from link, then dump xmltree.
MANAGED_XML = ('N: android=http://schemas.android.com/apk/res/android (line=1)\n'
               '  E: manifest (line=1)\n'
               '    A: package="com.dsharnessmobile.shell" (Raw: "com.dsharnessmobile.shell")\n'
               '      E: application (line=1)\n'
               '          E: meta-data (line=1)\n'
               '            A: http://schemas.android.com/apk/res/android:name(0x01010003)="com.dsharnessmobile.shell.PHONE_CONTROL_CUA" (Raw: "com.dsharnessmobile.shell.PHONE_CONTROL_CUA")\n'
               '            A: http://schemas.android.com/apk/res/android:value(0x01010024)=true\n')


def preview3_inputs(abi, lock):
    identity = dict(versionName="0.15.0-preview-3", versionCode=95)
    env = dict(ANDROID_HOME="sdk", DSH_PREVIEW_3="true", DSH_CUA_EXPECTED_SCREEN="virtual-1",
               DSH_CUA_EXPECTED_TIMINGS="false", ORG_GRADLE_PROJECT_phoneControlCua="true")
    inputs = dict(stage="inputs-only", **identity, source="a" * 40, abi=abi, version=lock["version"],
                  commit=lock["commit"], overlay="b" * 64, contract="b" * 64, bases=lock["nodeBases"],
                  lock=lock["lockSha256"], assets=lock["assetsSha256"][abi])
    return inputs, env


def apk(entries):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive, warnings.catch_warnings():
        warnings.filterwarnings("ignore", "Duplicate name:", UserWarning)
        for name, data in entries:
            archive.writestr(name, data)
    return zipfile.ZipFile(buf)


class CandidateIdentityTest(unittest.TestCase):
    def test_cli_rechecks_each_input_digest_before_reading_the_apk(self):
        script = Path(__file__).resolve().with_name("verify-rc1-apk.py")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".deploy-tmp").mkdir()
            (root / "scripts/snapshot-config").mkdir(parents=True)
            files = {"overlay": root / "scripts/snapshot-config/engine-overlay.json",
                     "contract": root / "scripts/contract.json"}
            for key, path in files.items():
                path.write_bytes(json.dumps({key: True}).encode())
            pin = json.loads(script.with_name("harness-040rc1.json").read_bytes())
            proof = dict(stage="inputs-only", source="a" * 40, abi="arm64", version=pin["version"],
                         commit=pin["commit"], lock=pin["lockSha256"], bases=pin["nodeBases"],
                         assets=pin["assetsSha256"]["arm64"])
            proof.update({k: sha256(p.read_bytes()).hexdigest() for k, p in files.items()})
            for changed, expected in {
                "stage": "expected prepared inputs",
                "version": "stale candidate provenance",
                "commit": "stale candidate provenance",
                "overlay": "inputs changed after verification",
                "contract": "inputs changed after verification",
                "lock": "unreviewed source, bases or npm inputs",
                "bases": "unreviewed source, bases or npm inputs",
                "assets": "unreviewed source, bases or npm inputs",
            }.items():
                with self.subTest(changed=changed):
                    (root / ".deploy-tmp/rc1-inputs.json").write_text(
                        json.dumps({**proof, changed: "0" * 64}), encoding="utf-8")
                    result = subprocess.run(
                        [sys.executable, "-B", str(script), "unused.apk", "arm64", proof["source"], "out"],
                        cwd=root, env={**os.environ, "DSH_CANDIDATE_VERSION": pin["version"]},
                        capture_output=True, text=True)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("ValueError: " + expected, result.stderr)
                    self.assertFalse((root / "out").exists())

    def test_local_dual_abi_cache_adds_only_the_missing_package_and_rechecks_existing_bytes(self):
        assets = runpy.run_path(str(Path(__file__).with_name("check-rc1-assets.py")))
        expected = {"common.tgz": ("common", "1.0"), "arm64.tgz": ("koffi-arm64", "3.2.1")}
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / "npm"
            cache.mkdir()
            (cache / "common.tgz").write_bytes(b"common")
            (cache / "x64.tgz").write_bytes(b"other ABI")
            calls = []

            def download(job):
                target, spec = job
                calls.append(spec)
                target.write_bytes(b"arm64")

            assets["populate_assets"](cache, expected, download=download)
            self.assertEqual(calls, [])
            assets["populate_assets"](cache, expected, fill_missing=True, download=download)
            self.assertEqual(calls, [expected["arm64.tgz"]])
            self.assertEqual((cache / "x64.tgz").read_bytes(), b"other ABI")
            approved = sha256("".join(f"{name} {sha256((cache / name).read_bytes()).hexdigest()}\n"
                                      for name in sorted(expected)).encode()).hexdigest()
            hashes = assets["stage"](cache, expected, approved, Path(tmp) / "first")
            self.assertEqual(set(hashes), set(expected))
            (cache / "common.tgz").write_bytes(b"stale")
            assets["populate_assets"](cache, expected, fill_missing=True, download=download)
            self.assertEqual(len(calls), 1)
            with self.assertRaisesRegex(ValueError, "asset set changed"):
                assets["stage"](cache, expected, approved, Path(tmp) / "second")

    def test_local_managed_cua_is_dual_abi_and_distinct_from_ci(self):
        source = "a" * 40
        env = dict(DSH_CUA_EXPECTED_SCREEN="virtual-1", DSH_CUA_EXPECTED_TIMINGS="false")
        check = verifier["check_local_cua_source"]
        for abi in ("arm64", "x86_64"):
            check(abi, "0.4.0-rc.1", source, source, env)
        for abi, version, head, overrides in [
            ("x64", "0.4.0-rc.1", source, {}), ("arm64", "0.3.0-rc.4", source, {}),
            ("arm64", "0.4.0-rc.1", "b" * 40, {}), ("x86_64", "0.4.0-rc.1", source, {"GITHUB_ACTIONS": "true"}),
            ("arm64", "0.4.0-rc.1", source, {"DSH_CUA_EXPECTED_SCREEN": "real"}),
            ("arm64", "0.4.0-rc.1", source, {"DSH_CUA_EXPECTED_TIMINGS": "true"}),
        ]:
            with self.subTest(abi=abi, version=version, head=head, overrides=overrides), self.assertRaises(ValueError):
                check(abi, version, source, head, env | overrides)
        text = ("package: name='com.dsharnessmobile.shell' versionCode='95' "
                "versionName='0.15.0-preview-cua-local95'\nminSdkVersion:'28'\n")
        manifest = verifier["check_manifest"]
        self.assertEqual(manifest(text, local_cua=True), (95, "0.15.0-preview-cua-local95"))
        with self.assertRaises(ValueError):
            manifest(text)
        for key in ["preview3", "cua91", "cua92", "cua93"]:
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "mixed candidate"):
                manifest(text, local_cua=True, **{key: True})
        for bad in [text.replace("95'", "94'"), text.replace("local95", "test93"), text.replace("'28'", "'26'"),
                    text + "application-debuggable\n"]:
            with self.subTest(text=bad), self.assertRaises(ValueError):
                manifest(bad, local_cua=True)

    def test_managed_flag_is_a_compiled_boolean_attribute(self):
        xml = MANAGED_XML
        check = verifier["check_managed_manifest"]
        check(xml)
        block = xml[xml.index("          E: meta-data"):]
        nested = xml[:xml.index(block)] + "          E: activity (line=1)\n" + "".join("    " + line + "\n" for line in block.splitlines())
        for bad in ("", xml + xml, xml + block, xml.replace("=true", "=false"),
                    xml.replace("=true", '="true" (Raw: "true")'),
                    xml.replace("0x01010024", "0x01010003"),
                    xml.replace("0x01010003", "0x01010024"),
                    xml.replace("http://schemas.android.com/apk/res/android:value", "wrong:value"),
                    nested, xml.replace("E: application", "E: activity"),
                    xml + "            A: http://schemas.android.com/apk/res/android:value(0x01010024)=false\n"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                check(bad)

    def test_preview3_pins_inputs_and_refuses_test_switches(self):
        inputs, env = preview3_inputs("x86_64", verifier["candidate_lock"](None))
        check = verifier["check_preview3_source"]
        with mock.patch.object(subprocess, "run") as release:
            for field, wrong in (("DSH_PREVIEW_3", "false"), ("DSH_CUA_EXPECTED_SCREEN", ""),
                                 ("DSH_CUA_EXPECTED_SCREEN", "virtual-2"), ("DSH_CUA_EXPECTED_TIMINGS", "true"),
                                 ("DSH_CUA_EXPECTED_TIMINGS", "False"), ("ORG_GRADLE_PROJECT_phoneControlCua", "false"),
                                 ("ORG_GRADLE_PROJECT_phoneControlCua", "1")):
                for invalid in ({k: v for k, v in env.items() if k != field}, env | {field: wrong}):
                    with self.subTest(env=invalid), self.assertRaisesRegex(ValueError, "invalid preview-3"):
                        check(inputs, invalid)
            for flag in ("PREVIEW_2", "CUA91", "CUA92", "CUA93", "CUA94", "CUA95", "CUA_LOCAL"):
                with self.subTest(flag=flag), self.assertRaisesRegex(ValueError, "mixed preview-3"):
                    check(inputs, env | {"DSH_RC2_" + flag: "true"})
            for invalid in (dict(abi="x64"), dict(version="0.3.0-rc.2"), dict(versionCode=96),
                            dict(versionCode=95.0), dict(versionName="0.15.0-preview-cua-local95"), dict(stage="device-tested"),
                            dict(dispatch={}), dict(managedAndroidFlag=True), dict(deviceTested=True)):
                with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, "preview-3"):
                    check(inputs | invalid, env)
            release.assert_not_called()

    def test_preview3_tag_gate_failure_is_fatal(self):
        inputs, env = preview3_inputs("arm64", verifier["candidate_lock"](None))
        with mock.patch.object(subprocess, "run", side_effect=subprocess.CalledProcessError(1, "node")) as release:
            with self.assertRaises(subprocess.CalledProcessError):
                verifier["check_preview3_source"](inputs, env)
        release.assert_called_once_with(["node", Path(__file__).with_name("shell-identity.mjs"),
                                         "--release", inputs["source"]], env=env, check=True)

    def test_distinct_preview_versions(self):
        for mode, code, name in [(False, 87, "0.15.0-preview-test2"), (True, 95, "0.15.0-preview-3")]:
            text = (f"package: name='com.dsharnessmobile.shell' versionCode='{code}' "
                    f"versionName='{name}'\nminSdkVersion:'28'\n")
            self.assertEqual(verifier["check_manifest"](text, mode), (code, name))
            with self.assertRaisesRegex(ValueError, "wrong APK identity"):
                verifier["check_manifest"](text, not mode)


    def test_retired_or_double_suffix_is_never_a_release(self):
        for code, name in [(90, "0.15.0-preview-2"), (95, "0.15.0-preview-3-3"), (96, "0.15.0-preview-3"), (95, "0.15.0-preview-cua-local95")]:
            text = (f"package: name='com.dsharnessmobile.shell' versionCode='{code}' "
                    f"versionName='{name}'\nminSdkVersion:'28'\n")
            with self.assertRaisesRegex(ValueError, "wrong APK identity"):
                verifier["check_manifest"](text, preview3=True)

    def test_official_cua91_manifest_disjoint(self):
        text = "package: name='com.dsharnessmobile.shell' versionCode='91' versionName='0.15.0-preview-cua-test91'\nminSdkVersion:'28'\n"
        self.assertEqual(verifier["check_manifest"](text, cua91=True), (91, "0.15.0-preview-cua-test91"))
        for kwargs in ({}, {"preview3": True}, {"preview3": True, "cua91": True}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                verifier["check_manifest"](text, **kwargs)
        for bad in (text.replace("'91'", "'87'"), text.replace("cua-test91", "2"), text.replace("'28'", "'26'")):
            with self.assertRaises(ValueError):
                verifier["check_manifest"](bad, cua91=True)

    def test_cua91_provenance_rejects_wrong_screen_head_branch_abi_or_version(self):
        source = "a" * 40
        env = dict(GITHUB_REF="refs/heads/main", GITHUB_EVENT_NAME="push", GITHUB_SHA=source,
                   DSH_CUA91_EXPECTED_SHA=source, DSH_CUA_EXPECTED_SCREEN="virtual-1", DSH_CUA_EXPECTED_TIMINGS="false")
        check = verifier["check_cua91_source"]
        check("arm64", "0.4.0-rc.1", source, env)
        check("arm64", "0.4.0-rc.1", source, dict(env, GITHUB_EVENT_NAME="workflow_dispatch"))
        for key, value in [("GITHUB_REF", "refs/tags/v0.15.0-preview-2"), ("GITHUB_EVENT_NAME", "pull_request"),
                           ("GITHUB_SHA", "b" * 40), ("DSH_CUA91_EXPECTED_SHA", ""), ("DSH_CUA_EXPECTED_SCREEN", ""),
                           ("DSH_CUA_EXPECTED_SCREEN", "virtual-2"), ("DSH_CUA_EXPECTED_TIMINGS", "true")]:
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                check("arm64", "0.4.0-rc.1", source, {**env, key: value})
        for abi, version in [("x86_64", "0.4.0-rc.1"), ("arm64", "0.3.0-rc.4"), ("arm64", "0.3.0-rc.5")]:
            with self.assertRaises(ValueError):
                check(abi, version, source, env)

    def test_official_cua92_manifest_disjoint(self):
        text = "package: name='com.dsharnessmobile.shell' versionCode='92' versionName='0.15.0-preview-cua-test92'\nminSdkVersion:'28'\n"
        self.assertEqual(verifier["check_manifest"](text, cua92=True), (92, "0.15.0-preview-cua-test92"))
        for kwargs in ({}, {"preview3": True}, {"preview3": True, "cua92": True}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                verifier["check_manifest"](text, **kwargs)
        for bad in (text.replace("'92'", "'87'"), text.replace("cua-test92", "2"), text.replace("'28'", "'26'")):
            with self.assertRaises(ValueError):
                verifier["check_manifest"](bad, cua92=True)

    def test_cua92_provenance_rejects_wrong_screen_head_branch_abi_or_version(self):
        source = "a" * 40
        env = dict(GITHUB_REF="refs/heads/main", GITHUB_EVENT_NAME="push", GITHUB_SHA=source,
                   DSH_CUA92_EXPECTED_SHA=source, DSH_CUA_EXPECTED_SCREEN="virtual-1", DSH_CUA_EXPECTED_TIMINGS="false")
        check = verifier["check_cua92_source"]
        check("arm64", "0.4.0-rc.1", source, env)
        check("arm64", "0.4.0-rc.1", source, dict(env, GITHUB_EVENT_NAME="workflow_dispatch"))
        for key, value in [("GITHUB_REF", "refs/tags/v0.15.0-preview-2"), ("GITHUB_EVENT_NAME", "pull_request"),
                           ("GITHUB_SHA", "b" * 40), ("DSH_CUA92_EXPECTED_SHA", ""), ("DSH_CUA_EXPECTED_SCREEN", ""),
                           ("DSH_CUA_EXPECTED_SCREEN", "virtual-2"), ("DSH_CUA_EXPECTED_TIMINGS", "true")]:
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                check("arm64", "0.4.0-rc.1", source, {**env, key: value})
        for abi, version in [("x86_64", "0.4.0-rc.1"), ("arm64", "0.3.0-rc.4"), ("arm64", "0.3.0-rc.5")]:
            with self.assertRaises(ValueError):
                check(abi, version, source, env)


    def test_official_cua93_manifest_disjoint(self):
        text = "package: name='com.dsharnessmobile.shell' versionCode='93' versionName='0.15.0-preview-cua-test93'\nminSdkVersion:'28'\n"
        self.assertEqual(verifier["check_manifest"](text, cua93=True), (93, "0.15.0-preview-cua-test93"))
        for kwargs in ({}, {"preview3": True}, {"preview3": True, "cua93": True}, {"cua92": True, "cua93": True}, {"cua91": True, "cua93": True}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                verifier["check_manifest"](text, **kwargs)
        for bad in (text.replace("'93'", "'87'"), text.replace("cua-test93", "2"), text.replace("'28'", "'26'")):
            with self.assertRaises(ValueError):
                verifier["check_manifest"](bad, cua93=True)

    def test_cua93_provenance_rejects_wrong_screen_head_branch_abi_or_version(self):
        source = "a" * 40
        env = dict(GITHUB_REF="refs/heads/main", GITHUB_EVENT_NAME="push", GITHUB_SHA=source,
                   DSH_CUA93_EXPECTED_SHA=source, DSH_CUA_EXPECTED_SCREEN="virtual-1", DSH_CUA_EXPECTED_TIMINGS="false")
        check = verifier["check_cua93_source"]
        check("arm64", "0.4.0-rc.1", source, env)
        with self.assertRaises(ValueError):
            check("arm64", "0.4.0-rc.1", source, dict(env, GITHUB_EVENT_NAME="workflow_dispatch"))
        for key, value in [("GITHUB_REF", "refs/tags/v0.15.0-preview-2"), ("GITHUB_EVENT_NAME", "pull_request"),
                           ("GITHUB_SHA", "b" * 40), ("DSH_CUA93_EXPECTED_SHA", ""), ("DSH_CUA_EXPECTED_SCREEN", ""),
                           ("DSH_CUA_EXPECTED_SCREEN", "virtual-2"), ("DSH_CUA_EXPECTED_TIMINGS", "true")]:
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                check("arm64", "0.4.0-rc.1", source, {**env, key: value})
        for abi, version in [("x86_64", "0.4.0-rc.1"), ("arm64", "0.3.0-rc.4"), ("arm64", "0.3.0-rc.5")]:
            with self.assertRaises(ValueError):
                check(abi, version, source, env)


class CandidateRequestTest(unittest.TestCase):
    def test_first_add_stale_manual_sha_and_replay(self):
        script = Path(__file__).with_name("check-cua91-request.sh").resolve()
        with tempfile.TemporaryDirectory() as tmp:
            def git(*args):
                return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                                                "-c", "commit.gpgsign=false", *args], cwd=tmp, text=True).strip()
            def commit():
                git("add", "-A")
                git("commit", "--allow-empty", "-qm", "fixture")
                return git("rev-parse", "HEAD")
            def run(event, head, previous, **overrides):
                env = {**os.environ, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": event, "GITHUB_SHA": head,
                       "DSH_CUA91_EXPECTED_SHA": head, "BEFORE": previous, **overrides}
                return subprocess.run(["bash", str(script)], cwd=tmp, env=env, capture_output=True).returncode

            git("init", "-q")
            base = commit()
            request = Path(tmp) / "ci/candidates/rc2-arm64-cua-v91.request"
            request.parent.mkdir(parents=True)
            request.write_text("rc2-arm64-virtual-1-code91\n")
            head = commit()
            self.assertEqual(run("push", head, base), 0)
            self.assertEqual(run("workflow_dispatch", head, base), 0)
            for overrides in ({"GITHUB_REF": "refs/heads/topic"}, {"DSH_CUA91_EXPECTED_SHA": base}, {"GITHUB_SHA": base}):
                self.assertNotEqual(run("workflow_dispatch", head, base, **overrides), 0)
            self.assertNotEqual(run("pull_request", head, base), 0)
            normal = commit()
            self.assertNotEqual(run("push", normal, head), 0)
            request.unlink()
            removed = commit()
            self.assertNotEqual(run("push", removed, normal), 0)
            request.write_text("rc2-arm64-virtual-1-code91\n")
            self.assertNotEqual(run("push", commit(), removed), 0)
            git("checkout", "-q", base)
            request.parent.mkdir(parents=True, exist_ok=True)
            request.write_text("wrong config\n")
            self.assertNotEqual(run("push", commit(), base), 0)

    def test_managed_first_add_stale_manual_sha_and_replay(self):
        script = Path(__file__).with_name("check-cua92-request.sh").resolve()
        with tempfile.TemporaryDirectory() as tmp:
            def git(*args):
                return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                                                "-c", "commit.gpgsign=false", *args], cwd=tmp, text=True).strip()
            def commit():
                git("add", "-A")
                git("commit", "--allow-empty", "-qm", "fixture")
                return git("rev-parse", "HEAD")
            def run(event, head, previous, **overrides):
                env = {**os.environ, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": event, "GITHUB_SHA": head,
                       "DSH_CUA92_EXPECTED_SHA": head, "BEFORE": previous, **overrides}
                return subprocess.run(["bash", str(script)], cwd=tmp, env=env, capture_output=True).returncode

            git("init", "-q")
            base = commit()
            request = Path(tmp) / "ci/candidates/rc2-arm64-cua-v92.request"
            request.parent.mkdir(parents=True)
            request.write_text("rc2-arm64-managed-code92\n")
            head = commit()
            self.assertEqual(run("push", head, base), 0)
            self.assertEqual(run("workflow_dispatch", head, base), 0)
            for overrides in ({"GITHUB_REF": "refs/heads/topic"}, {"DSH_CUA92_EXPECTED_SHA": base}, {"GITHUB_SHA": base}):
                self.assertNotEqual(run("workflow_dispatch", head, base, **overrides), 0)
            self.assertNotEqual(run("pull_request", head, base), 0)
            normal = commit()
            self.assertNotEqual(run("push", normal, head), 0)
            request.unlink()
            removed = commit()
            self.assertNotEqual(run("push", removed, normal), 0)
            request.write_text("rc2-arm64-managed-code92\n")
            self.assertNotEqual(run("push", commit(), removed), 0)
            git("checkout", "-q", base)
            request.parent.mkdir(parents=True, exist_ok=True)
            request.write_text("wrong config\n")
            self.assertNotEqual(run("push", commit(), base), 0)


    def test_managed_code93_exact_first_parent_and_replay(self):
        script = Path(__file__).with_name("check-cua93-request.sh").resolve()
        with tempfile.TemporaryDirectory() as tmp:
            def git(*args):
                return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                                                "-c", "commit.gpgsign=false", *args], cwd=tmp, text=True).strip()
            def commit():
                git("add", "-A")
                git("commit", "--allow-empty", "-qm", "fixture")
                return git("rev-parse", "HEAD")
            def run(event, head, previous, **overrides):
                env = {**os.environ, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": event, "GITHUB_SHA": head,
                       "DSH_CUA93_EXPECTED_SHA": head, "BEFORE": previous, "GITHUB_RUN_ATTEMPT": "1", **overrides}
                return subprocess.run(["bash", str(script)], cwd=tmp, env=env, capture_output=True).returncode

            git("init", "-q")
            base = commit()
            request = Path(tmp) / "ci/candidates/rc2-arm64-cua-v93.request"
            request.parent.mkdir(parents=True)
            request.write_text("rc2-arm64-managed-code93\n")
            head = commit()
            self.assertEqual(run("push", head, base), 0)
            self.assertNotEqual(run("push", head, base, GITHUB_RUN_ATTEMPT="2"), 0)
            self.assertNotEqual(run("push", head, base, GITHUB_RUN_ATTEMPT=""), 0)
            self.assertNotEqual(run("workflow_dispatch", head, base), 0)
            for overrides in ({"GITHUB_REF": "refs/heads/topic"}, {"DSH_CUA93_EXPECTED_SHA": base}, {"GITHUB_SHA": base}):
                self.assertNotEqual(run("push", head, base, **overrides), 0)
            self.assertNotEqual(run("pull_request", head, base), 0)
            normal = commit()
            self.assertNotEqual(run("push", normal, base), 0)
            self.assertNotEqual(run("push", normal, head), 0)
            request.unlink()
            removed = commit()
            self.assertNotEqual(run("push", removed, normal), 0)
            request.write_text("rc2-arm64-managed-code93\n")
            self.assertNotEqual(run("push", commit(), removed), 0)
            git("checkout", "-q", base)
            request.parent.mkdir(parents=True, exist_ok=True)
            request.write_text("wrong config\n")
            self.assertNotEqual(run("push", commit(), base), 0)


    def test_managed_code93_merge_commit_requires_exact_first_parent(self):
        script = Path(__file__).with_name("check-cua93-request.sh").resolve()
        with tempfile.TemporaryDirectory() as tmp:
            def git(*args):
                return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                                                "-c", "commit.gpgsign=false", *args], cwd=tmp, text=True).strip()
            def commit():
                git("add", "-A")
                git("commit", "--allow-empty", "-qm", "fixture")
                return git("rev-parse", "HEAD")
            def run(head, before, attempt="1"):
                env = {**os.environ, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": "push",
                       "GITHUB_SHA": head, "DSH_CUA93_EXPECTED_SHA": head, "BEFORE": before, "GITHUB_RUN_ATTEMPT": attempt}
                return subprocess.run(["bash", str(script)], cwd=tmp, env=env, capture_output=True).returncode
            git("init", "-q")
            base = commit()
            # Both parents have the same marker-free tree. Add the request in
            # the merge itself so either parent passes every diff/replay check.
            git("checkout", "-qb", "empty-side", base)
            side = commit()
            git("checkout", "-qb", "main-fixture", base)
            git("merge", "--no-ff", "--no-commit", "-q", "empty-side")
            request = Path(tmp) / "ci/candidates/rc2-arm64-cua-v93.request"
            request.parent.mkdir(parents=True)
            request.write_text("rc2-arm64-managed-code93\n")
            head = commit()
            self.assertEqual(git("rev-parse", head + "^1"), base)
            self.assertEqual(git("rev-parse", head + "^2"), side)
            self.assertEqual(git("rev-parse", base + "^{tree}"), git("rev-parse", side + "^{tree}"))
            self.assertEqual(run(head, base), 0)
            self.assertNotEqual(run(head, side), 0)
            self.assertNotEqual(run(head, base, attempt="2"), 0)
            git("checkout", "-qb", "other-side", base)
            request.parent.mkdir(parents=True, exist_ok=True)
            request.write_text("rc2-arm64-managed-code93\n")
            (Path(tmp) / "unrelated.txt").write_text("not a marker")
            commit()
            git("checkout", "-qb", "bad-main", base)
            git("merge", "--no-ff", "-qm", "mixed marker", "other-side")
            self.assertNotEqual(run(git("rev-parse", "HEAD"), base), 0)


    def test_managed_recovery_requires_consumed_original_and_new_exact_single_file(self):
        script = Path(__file__).with_name("check-cua92-request.sh").resolve()
        with tempfile.TemporaryDirectory() as tmp:
            def git(*args):
                return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                                                "-c", "commit.gpgsign=false", *args], cwd=tmp, text=True).strip()
            def commit():
                git("add", "-A")
                git("commit", "--allow-empty", "-qm", "fixture")
                return git("rev-parse", "HEAD")
            def run(head, previous):
                env = {**os.environ, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": "push", "GITHUB_SHA": head,
                       "DSH_CUA92_EXPECTED_SHA": head, "BEFORE": previous}
                return subprocess.run(["bash", str(script)], cwd=tmp, env=env, capture_output=True).returncode
            git("init", "-q")
            base = commit()
            original = Path(tmp) / "ci/candidates/rc2-arm64-cua-v92.request"
            recovery = original.with_name("rc2-arm64-cua-v92-recovery-51576492538.request")
            recovery.parent.mkdir(parents=True)
            content = "rc2-arm64-managed-code92-recovery-51576492538\n"
            recovery.write_text(content)
            self.assertNotEqual(run(commit(), base), 0)
            git("checkout", "-q", base)
            original.parent.mkdir(parents=True, exist_ok=True)
            original.write_text("rc2-arm64-managed-code92\n")
            first = commit()
            self.assertEqual(run(first, base), 0)
            recovery.write_text(content)
            head = commit()
            self.assertEqual(run(head, first), 0)
            recovery.unlink()
            deleted = commit()
            recovery.write_text(content)
            self.assertNotEqual(run(commit(), deleted), 0)
            git("checkout", "-q", first)
            recovery.write_text("wrong\n")
            self.assertNotEqual(run(commit(), first), 0)
            git("checkout", "-q", first)
            recovery.write_text(content)
            (Path(tmp) / "extraneous").write_text("not a one-file request")
            self.assertNotEqual(run(commit(), first), 0)


class LicenseInventoryTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "LICENSES").mkdir()
        self.notice = self.root / "THIRD_PARTY_NOTICES.md"
        self.notice.write_bytes(b"current notice")
        self.text = self.root / "LICENSES" / "GPL-3.0.txt"
        self.text.write_bytes(b"license text")
        self.entries = [("assets/licenses/" + p.name, p.read_bytes()) for p in (self.notice, self.text)]

    def check(self, entries):
        with apk(entries) as archive:
            return verifier["check_licenses"](archive, self.root)

    def test_proof_covers_generated_notice_and_license_texts(self):
        self.assertEqual(self.check(self.entries), {
            name: sha256(data).hexdigest() for name, data in self.entries
        })

    def test_missing_duplicate_and_stale_assets(self):
        for i, (name, data) in enumerate(self.entries):
            with self.subTest(name=name):
                with self.assertRaisesRegex(ValueError, "missing"):
                    self.check(self.entries[:i] + self.entries[i + 1:])
                with self.assertRaisesRegex(ValueError, "duplicate"):
                    self.check(self.entries + [(name, data)])
                stale = self.entries.copy()
                stale[i] = (name, b"x" * len(data))
                with self.assertRaisesRegex(ValueError, "stale"):
                    self.check(stale)

    def test_staged_copy_cannot_override_generated_notice(self):
        staged = self.root / "app/src/main/assets/licenses"
        staged.mkdir(parents=True)
        (staged / self.notice.name).write_bytes(b"old notice")
        with self.assertRaisesRegex(ValueError, "stale"):
            self.check([(self.entries[0][0], b"old notice"), self.entries[1]])

    def test_empty_inputs_are_not_evidence(self):
        self.text.unlink()
        with self.assertRaisesRegex(ValueError, "no license texts"):
            self.check(self.entries[:1])
        self.text.write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "empty"):
            self.check([self.entries[0], (self.entries[1][0], b"")])


class NativeInventoryTest(unittest.TestCase):
    def setUp(self):
        self.arm = b"\x7fELF\x02\x01\x01" + bytes(11) + b"\xb7\x00" + bytes(44)
        self.x64 = self.arm[:18] + b"\x3e\x00" + bytes(44)
        self.pin = {"tag": "v1.2.3", "source": "a" * 40, "sha256": {
            "bionilux-loader-aarch64.so": sha256(self.arm).hexdigest(),
            "bionilux-loader-x86_64.so": sha256(self.x64).hexdigest(),
            "linux-release.json": sha256(b"manifest").hexdigest(),
        }}
        self.entries = [("lib/arm64-v8a/" + name, self.arm) for name in (
            "libdsh_phone_control_core.so", "libdsh_linux_xz.so",
            "libdsh_rootfs_verify.so", "libbionilux-loader.so")]
        self.entries.append(("assets/linux-release.json", b"manifest"))

    def check(self, entries, abi="arm64"):
        with apk(entries) as archive:
            return verifier["check_native"](archive, abi, self.pin)

    def test_both_abis(self):
        x64 = [(n.replace("arm64-v8a", "x86_64"), self.x64 if data == self.arm else data)
               for n, data in self.entries]
        for result in (self.check(self.entries), self.check(x64, "x86_64")):
            self.assertEqual(len(result["libraries"]), 4)
            self.assertEqual(result["manifestSha256"], self.pin["sha256"]["linux-release.json"])

    def test_missing_duplicate_or_mixed(self):
        for i, (name, data) in enumerate(self.entries):
            with self.subTest(name=name):
                with self.assertRaisesRegex(ValueError, "missing"):
                    self.check(self.entries[:i] + self.entries[i+1:])
                with self.assertRaisesRegex(ValueError, "duplicate"):
                    self.check(self.entries + [(name, data)])
                if name.startswith("lib/"):
                    with self.assertRaisesRegex(ValueError, "mixed ABI"):
                        self.check(self.entries + [(name.replace("arm64-v8a", "x86_64"), self.x64)])

    def test_wrong_elf_or_stale_assets(self):
        for i, (name, data) in enumerate(self.entries):
            entries = self.entries.copy()
            if name.startswith("lib/"):
                entries[i] = (name, self.x64)
                with self.assertRaisesRegex(ValueError, "wrong ELF"):
                    self.check(entries)
            if name.endswith(("loader.so", ".json")):
                entries[i] = (name, data + b"drift")
                with self.assertRaisesRegex(ValueError, "wrong loader digest|wrong Bionilux manifest"):
                    self.check(entries)


class ReplayAssetTest(unittest.TestCase):
    def test_original_bytes_and_inventory_must_match_locked_archives(self):
        lock = verifier["candidate_lock"](None)
        index = b"assets/main.js assets/style.css"
        paths = verifier["raw_asset_paths"](lock, index)
        raw = {path: key.encode() for key, path in paths.items()}
        raw[verifier["LOOP"]] = b"loop"
        raw[verifier["DSH"] + "web-frontend/dist/index.html"] = index
        assets = {"assets": {key: sha256(raw[path]).hexdigest() for key, path in paths.items()}, "sha256": {}}
        packages = {}
        for path, data in raw.items():
            _, scope, name, member = path.split("/", 3)
            packages.setdefault(scope + "/" + name, {})[member] = data
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / ".deploy-tmp/engine-overlay"
            cache.mkdir(parents=True)
            (root / "scripts/patches").mkdir(parents=True)
            (root / "scripts/patches/registry.json").write_text('{"patches":[]}')
            (root / "scripts/snapshot-config").mkdir()
            overlay = {"packages": dict.fromkeys(packages, lock["version"]), "pins": {}}
            (root / "scripts/snapshot-config/engine-overlay.json").write_text(json.dumps(overlay))
            for name, files in {**packages, "@deepseek-ai/dsh": {}}.items():
                filename = name[1:].replace("/", "-") + "-" + lock["version"] + ".tgz"
                with tarfile.open(cache / filename, "w:gz") as archive:
                    for member, data in files.items():
                        entry = tarfile.TarInfo("package/" + member)
                        entry.size = len(data)
                        archive.addfile(entry, io.BytesIO(data))
                assets["sha256"][filename] = verifier["digest"](cache / filename)
            restore = verifier["restore_sources"]
            sources, actual = restore(root, root / "valid", lock, assets)
            self.assertEqual(actual, paths)
            self.assertEqual(set(sources), set(raw))
            for key in ["client-ui-tool/lib/client.js", "package/lib/client.react-dom-client.js", "assets/main.js"]:
                for change in ["missing", "forged"]:
                    other = assets["assets"].copy()
                    if change == "missing":
                        del other[key]
                    else:
                        other[key] = sha256(b"rewritten").hexdigest()
                    with self.subTest(key=key, change=change), self.assertRaisesRegex(ValueError, "upstream asset"):
                        restore(root, root / (change + key.replace("/", "-")), lock, {**assets, "assets": other})
            archive = next(cache.glob("deepseek-ai-dsh-client-ui-tool-*.tgz"))
            archive.write_bytes(b"wrong archive")
            with self.assertRaisesRegex(ValueError, "wrong npm archive"):
                restore(root, root / "bad", lock, assets)

    def test_stage_must_match_replay_and_required_transforms_cannot_be_noops(self):
        check = verifier["check_replay"]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stage, engine = root / "stage", root / "replay"
            stage.mkdir()
            engine.mkdir()
            raw = {"file": sha256(b"raw").hexdigest()}
            patched = {"file": sha256(b"patched").hexdigest()}
            for key, patch, data in [("client-ui-tool/lib/client.js", raw, b"lowered"),
                                     ("package/lib/client.react-dom-client.js", raw, b"lowered"),
                                     ("assets/main.js", patched, b"patched then lowered"),
                                     ("tool-pwsh/lib/index.js", raw, b"raw")]:
                paths = {key: "file"}
                (engine / "file").write_bytes(data)
                with self.subTest(key=key, case="missing"), self.assertRaisesRegex(ValueError, "missing staged"):
                    check(engine, stage, raw, patch, paths)
                (stage / "file").write_bytes(b"tampered")
                with self.subTest(key=key, case="altered"), self.assertRaisesRegex(ValueError, "wrong staged"):
                    check(engine, stage, raw, patch, paths)
                (stage / "file").write_bytes(data)
                result = check(engine, stage, raw, patch, paths)
                self.assertEqual(result["file"]["replayed"], sha256(data).hexdigest())
                wrong = b"raw" if data != b"raw" else b"unreviewed"
                (stage / "file").write_bytes(wrong)
                (engine / "file").write_bytes(wrong)
                with self.subTest(key=key, case="no-op or extra"), self.assertRaisesRegex(ValueError, "transformation"):
                    check(engine, stage, raw, raw, paths)
                (stage / "file").unlink()


class CuaInventoryTest(unittest.TestCase):
    def inventory(self, abi, version, managed, packaged, timings, bad_peer=False, bad_main=False, bad_exports=False,
                  bad_impl=False, stale="", packaged_managed=False, bad_capture="", omit="", stale_runtime="",
                  wrong_row=False, legacy_profile=False):
        arch = {"arm64": "arm64", "x86_64": "x64"}[abi]
        base = "usr/lib/node_modules/@deepseek-ai/dsh/"
        home = "home/.dsh/profiles/"
        package_names = ["dsh-client-ui-react", "dsh-session-store", "dsh-web-frontend",
                         "dsh-web-app", "dsh-computer-use", "dsh-cua", "dsh-agent-loop",
                         "dsh-client-ui-session-panel"]
        package_names.extend(["dsh-tool-bash", "dsh-working-directory-context", "dsh-tool-registry-native",
                              "dsh-tool-pwsh", "dsh-client-ui-tool", "dsh-session"])
        pkgs = {f"@deepseek-ai/{p}": version for p in package_names}
        pkgs.update({"@deepseek-ai/cordis": "4.3.0", "@deepseek-ai/schemastery": "3.21.0",
                     "@deepseek-ai/cosmokit": "1.11.0", "@deepseek-ai/cordis-plugin-timer": "1.4.0"})
        for plugin in ("group", "hmr", "include", "loader"):
            pkgs["@deepseek-ai/cordis-plugin-" + plugin] = "1.3.0"
        pkgs |= {"@earendil-works/pi-ai": "1.11.0", "@earendil-works/pi-telemetry": "1.11.0",
                 "@earendil-works/pi-schema": "1.11.0", "sharp": "0.35.5", "@img/sharp-wasm32": "0.35.5",
                 "koffi": "3.2.1", f"@koromix/koffi-android-{arch}": "3.2.1"}
        def manifest(name, v):
            return json.dumps({"name": name, "version": v}).encode()
        compiled = {}
        def add(tar, name, data):
            for profile in ("web", "headless"):
                prefix = f"{home}{profile}/"
                if name.startswith(prefix):
                    rel = name.removeprefix(prefix).removeprefix("node_modules/@dsh-android/dsh-android-phone-control/")
                    if rel == "cordis.patch.yml" or rel in verifier["MANAGED_RUNTIME"]:
                        compiled[rel] = sha256(data).hexdigest()
                        if profile == "headless" and rel == omit:
                            return
                        if profile == "headless" and rel == stale_runtime:
                            data += b"\n"
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            tar.addfile(entry, io.BytesIO(data))
        lock = verifier["candidate_lock"](version)
        paths = verifier["raw_asset_paths"](lock, b"assets/main.js assets/style.css")
        expected = {}
        files = [f"@koromix/koffi-android-{arch}/android_{arch}/koffi.node",
                 "@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.wasm"]
        bytes_ = io.BytesIO()
        with tarfile.open(fileobj=bytes_, mode="w") as tar:
            add(tar, base + "package.json", manifest("@deepseek-ai/dsh", version))
            for pkg, v in pkgs.items():
                add(tar, f"{base}node_modules/{pkg}/package.json", manifest(pkg, "0.3.0-rc.2" if stale == pkg else v))
            for path in files:
                add(tar, f"{base}node_modules/{path}", b"fixture")
            for key, path in paths.items():
                data = ("replayed " + key).encode()
                expected[path] = sha256(data).hexdigest()
                add(tar, base + path, b"stale" if stale == key else data)
            if managed:
                expected[verifier["LOOP"]] = sha256(b"unpatched").hexdigest()
            if packaged_managed and bad_capture != "missing":
                code = (b'async preStep(target, position) {\n'
                        b'// dsh-mobile managed CUA before tool capture (0.4.0-rc.1)\n'
                        b'const androidCuaReady = await this.loopCtx.get("androidCuaBeforeToolCapture")?.refresh();\n'
                        b'signal.throwIfAborted();\n'
                        b'const toolStep = ToolStep.capture(androidCuaReady === false ? { getAll: agent => this.loopCtx.tools.getAll(agent).filter(tool => tool.name !== "cua") } : this.loopCtx.tools, this);\n'
                        b'const assembly = await this.loopCtx.systemPrompt.assemble({});\n'
                        b'this.dispatch.waterfall("agent/pre-step", {}); }')
                expected[verifier["LOOP"]] = sha256(code).hexdigest()
                if bad_capture == "changed":
                    code += b"// unreviewed edit outside the hook"
                if bad_capture == "stale":
                    code = code.replace(b"(0.4.0-rc.1)", b"(RC2)")
                if bad_capture == "late":
                    before, tail = code.split(b'const toolStep', 1)
                    code = before.split(b'// dsh-mobile managed')[0] + b'const toolStep' + tail + before[before.index(b'// dsh-mobile managed'):]
                add(tar, base + "node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js", code)
            for profile in ("web", "headless"):
                config = ("- insert:\n    - id: android-phone-control\n"
                          "      name: '@dsh-android/dsh-android-phone-control'\n      config:\n")
                if wrong_row:
                    config = config.replace("id: android-phone-control", "id: dummy")
                plugin = f"{home}{profile}/node_modules/@dsh-android/dsh-android-phone-control/"
                active = "lib/android-cua-production.mjs" if packaged_managed else "lib/android-cua.mjs" if packaged else "lib/index.js"
                pkg = {"name": "@dsh-android/dsh-android-phone-control", "type": "module",
                       "main": "lib/index.js" if bad_main else active,
                       "exports": {".": "./lib/index.js" if bad_exports else "./" + active,
                                   "./package.json": "./package.json"}}
                add(tar, plugin + "package.json", json.dumps(pkg).encode())
                add(tar, plugin + "lib/index.js", b"export * from './legacy.js'")
                if packaged:
                    mode = "managed-rc2" if packaged_managed and not legacy_profile else "virtual-rc2"
                    config += f"        androidCuaProfile: {mode}\n        screenId: {packaged}\n"
                    if timings:
                        config += "        traceTimings: true\n"
                    config += "- id: ui-cua\n  disabled: true\n- id: cua-runtime\n  disabled: true\n"
                    implementation = b"@deepseek-ai/dsh-cua android:private-native-control"
                    if bad_impl:
                        implementation += b" import './index.js'"
                    add(tar, plugin + "lib/android-cua.mjs", implementation)
                    add(tar, plugin + "lib/virtual.mjs", b"fixture")
                    if packaged_managed:
                        add(tar, plugin + "lib/android-cua-production.mjs", b"import './android-cua.mjs'")
                        add(tar, plugin + "lib/native-bridge.js", b"import './native-client.js'")
                        add(tar, plugin + "lib/native-client.js", b"fixture")
                add(tar, f"{home}{profile}/cordis.patch.yml", config.encode())
            if packaged:
                for peer in ("dsh-cua", "dsh-computer-use"):
                    entry = tarfile.TarInfo(f"{home}node_modules/@deepseek-ai/{peer}")
                    entry.type = tarfile.SYMTYPE
                    entry.linkname = posixpath.relpath(f"{base}node_modules/@deepseek-ai/{peer}",
                                                      posixpath.dirname(entry.name))
                    if bad_peer:
                        entry.linkname = "/wrong"
                    tar.addfile(entry)
        return bytes_.getvalue(), expected, compiled

    def check(self, target="virtual-4", packaged="virtual-4", timings=True, version="0.4.0-rc.1",
              managed=False, abi="arm64", **options):
        data, expected, compiled = self.inventory(abi, version, managed, packaged, timings, **options)
        with tarfile.open(fileobj=io.BytesIO(data), mode="r|") as tar:
            return check_engine(tar, abi, version, expected, target, timings, managed=managed, compiled=compiled)

    def preview3(self, abi, *, xml=MANAGED_XML, package_abi=None, name="0.15.0-preview-3", timings=False, **inventory):
        # Exercise main's real mode selection, AAPT parsers, streamed engine scan
        # and proof output. No SDK, real CI credentials, APK or disk writes.
        lock = verifier["candidate_lock"](None)
        lock.update(assetsSha256={abi: sha256(b"").hexdigest()}, runtimeAssets={})
        inputs, env = preview3_inputs(abi, lock)
        source, digest = inputs["source"], inputs["overlay"]
        identity = {k: inputs[k] for k in ("versionName", "versionCode")}
        assets = {"base": lock["basePatchSha256"], "web-app": lock["webPatchSha256"],
                  "cua.patch.yml": lock["cuaPatchSha256"], "presets/chat.patch.yml": lock["chatPatchSha256"],
                  "tool-bash/lib/index.js": lock["bashToolSha256"], **lock["terminalAssets"]}
        files = {"rc1-inputs.json": inputs, "rc1-assets.json": dict(assets=assets, sha256={}),
                 "node-candidate.json": dict(apkSha256=digest, version="24.24.0", abi=abi)}
        data, expected, compiled = self.inventory(package_abi or abi, lock["version"], True, "virtual-1",
                                                  timings, **(dict(packaged_managed=True) | inventory))
        replay = mock.Mock(return_value=({p: {"replayed": h} for p, h in expected.items()}, {}))
        compiled_inputs = mock.Mock(return_value=compiled)
        archive = mock.MagicMock()
        archive.__enter__.return_value = archive
        archive.namelist.return_value = ["assets/snapshot.tar.xz"]
        archive.open.return_value = io.BytesIO(lzma.compress(data, preset=0))
        aapt = Path("sdk/build-tools/35.0.0/aapt2")
        badging = (f"package: name='com.dsharnessmobile.shell' versionCode='95' versionName='{name}'\n"
                   "minSdkVersion:'28'\n")
        cli = verifier["main"]
        written = {}
        with (
            mock.patch.object(os, "environ", env),
            mock.patch.object(sys, "argv", ["verify", "fixture.apk", abi, source, "out"]),
            mock.patch.object(subprocess, "run") as release,
            mock.patch.object(subprocess, "check_output", side_effect=[badging, json.dumps(identity), xml]) as dump,
            mock.patch.object(Path, "glob", return_value=[aapt]),
            mock.patch.object(Path, "read_text", lambda p: json.dumps(files[p.name])),
            mock.patch.object(Path, "mkdir"),
            mock.patch.object(Path, "write_text", lambda p, text: written.update({p.name: text})),
            mock.patch.object(zipfile, "ZipFile", return_value=archive),
            mock.patch.dict(cli.__globals__, candidate_lock=lambda version: lock, digest=lambda p: digest,
                            replay_assets=replay, managed_inputs=compiled_inputs, shutil=mock.Mock(),
                            check_native=mock.Mock(return_value={}), check_licenses=mock.Mock(return_value={})),
        ):
            cli()
        release.assert_called_once_with(["node", Path(__file__).with_name("shell-identity.mjs"), "--release", source],
                                        env=env, check=True)
        dump.assert_called_with([aapt, "dump", "xmltree", "--file", "AndroidManifest.xml", Path("fixture.apk")], text=True)
        replay.assert_called_once_with(Path.cwd(), abi, lock, files["rc1-assets.json"], True)
        compiled_inputs.assert_called_once_with(Path.cwd())
        self.assertEqual(written["SHA256SUMS"], f"{digest}  fixture.apk\n")
        return json.loads(written["rc1-proof.json"])

    def test_preview3_proof_requires_managed_cua_on_both_abis(self):
        for abi in ("arm64", "x86_64"):
            with self.subTest(abi=abi):
                proof = self.preview3(abi)
                self.assertEqual((proof["abi"], proof["versionName"], proof["versionCode"]),
                                 (abi, "0.15.0-preview-3", 95))
                self.assertEqual(proof["stage"], "apk-not-device-tested")
                self.assertNotIn("dispatch", proof)
                self.assertIs(proof["managedAndroidFlag"], True)
                cua = proof["engine"]["androidCua"]
                self.assertEqual((cua["mode"], cua["screenId"]), ("managed-rc2", "virtual-1"))
                self.assertIs(cua["traceTimings"], False)
                self.assertEqual(set(cua["compiled"]), set(verifier["MANAGED_RUNTIME"]) | {"cordis.patch.yml"})
                self.assertEqual(cua["profiles"], {f"home/.dsh/profiles/{p}/cordis.patch.yml":
                                                  cua["compiled"]["cordis.patch.yml"] for p in ("web", "headless")})

    def test_preview3_rejects_test_identity_disabled_flag_or_wrong_payload(self):
        for abi, other in (("arm64", "x86_64"), ("x86_64", "arm64")):
            for invalid, error in [
                (dict(name="0.15.0-preview-cua-local95"), "wrong APK identity"),
                (dict(name="0.15.0-preview-3' versionName='0.15.0-preview-cua-local95"), "wrong APK identity"),
                (dict(xml=""), "missing or duplicate managed CUA"),
                (dict(xml=MANAGED_XML.replace("=true", "=false")), "Android flag is not true"),
                (dict(package_abi=other), "incomplete engine"),
                (dict(packaged_managed=False), "missing managed build inputs"),
                (dict(legacy_profile=True), "unexpected Android CUA profile"),
                (dict(timings=True), "wrong Android CUA screen or timing"),
                (dict(omit="cordis.patch.yml"), "missing Android CUA profile"),
                (dict(stale_runtime="lib/android-cua-production.mjs"), "stale managed"),
                (dict(bad_exports=True), "wrong active Android provider"),
                (dict(bad_capture="missing"), "incomplete engine"),
            ]:
                with self.subTest(abi=abi, case=error), self.assertRaisesRegex(ValueError, error):
                    self.preview3(abi, **invalid)

    def test_engine_rejects_unknown_abi(self):
        with self.assertRaisesRegex(ValueError, "unsupported APK ABI"):
            check_engine([], "x64", verifier["CURRENT_VERSION"], {})

    def test_current_terminal_code_and_mixed_packages(self):
        args = dict(target="", packaged="", timings=False)
        self.assertNotIn("androidCua", self.check(**args))
        paths = verifier["raw_asset_paths"](verifier["candidate_lock"](None), b"assets/main.js assets/style.css")
        self.assertEqual(len(paths), 16)
        for key in paths:
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "wrong embedded"):
                self.check(**args, stale=key)
        for key in ("cordis", "dsh-client-ui-tool", "dsh-tool-pwsh", "dsh-agent-loop", "dsh-session"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "wrong package"):
                self.check(**args, stale="@deepseek-ai/" + key)
        with self.assertRaisesRegex(ValueError, "unsupported candidate"):
            self.check(version="0.3.0-rc.5")

    def test_current_framework_and_tools_with_standard_phone_control(self):
        args = dict(target="", packaged="", timings=False)
        self.assertNotIn("androidCua", self.check(**args))
        for key in ("presets/chat.patch.yml", "tool-bash/lib/index.js"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "wrong embedded"):
                self.check(**args, stale=key)
        for key in ("cordis", "schemastery", "cosmokit", "cordis-plugin-loader", "cordis-plugin-timer"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "wrong package"):
                self.check(**args, stale="@deepseek-ai/" + key)
        for key in ("tool-bash", "tool-registry-native", "working-directory-context", "cua"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "wrong package"):
                self.check(**args, stale="@deepseek-ai/dsh-" + key)
        with self.assertRaisesRegex(ValueError, "unsupported candidate"):
            self.check(version="0.3.0-rc.4")

    def test_explicit_cua_keeps_both_profile_proofs(self):
        proof = self.check()["androidCua"]
        self.assertEqual(proof["screenId"], "virtual-4")
        self.assertEqual(len(proof["profiles"]), 2)
        self.assertNotIn("androidCua", self.check(target="", packaged="", timings=False))

    def test_cua_cannot_leak_to_baseline_or_mismatch_target_or_peers(self):
        with self.assertRaisesRegex(ValueError, "unexpected Android CUA profile|wrong active Android provider"):
            self.check(target="")
        with self.assertRaisesRegex(ValueError, "wrong Android CUA screen"):
            self.check(packaged="virtual-5")
        with self.assertRaisesRegex(ValueError, "wrong Android CUA peer link"):
            self.check(bad_peer=True)

    def test_managed_profile_distinct_from_isolated_candidate(self):
        args = dict(target="virtual-1", packaged="virtual-1", timings=False)
        self.assertEqual(self.check(**args, managed=True, packaged_managed=True)["androidCua"]["mode"], "managed-rc2")
        for invalid in ("missing", "late", "stale", "changed"):
            with self.subTest(bad_capture=invalid), self.assertRaises(ValueError):
                self.check(**args, managed=True, packaged_managed=True, bad_capture=invalid)
        for modes in (dict(managed=True), dict(packaged_managed=True)):
            with self.assertRaises(ValueError):
                self.check(**args, **modes)
        with self.assertRaisesRegex(ValueError, "wrong active Android provider"):
            self.check(**args, managed=True, packaged_managed=True, bad_exports=True)

    def test_managed_both_profiles_have_current_compiled_imports_and_bound_config(self):
        args = dict(target="virtual-1", packaged="virtual-1", timings=False, managed=True, packaged_managed=True)
        expected = set(verifier["MANAGED_RUNTIME"]) | {"cordis.patch.yml"}
        self.assertEqual(set(self.check(**args)["androidCua"]["compiled"]), expected)
        with self.assertRaisesRegex(ValueError, "configuration"):
            self.check(**args, wrong_row=True)
        for path in expected:
            with self.subTest(path=path, case="stale"), self.assertRaisesRegex(ValueError, "stale managed|configuration"):
                self.check(**args, stale_runtime=path)
            with self.subTest(path=path, case="missing"), self.assertRaisesRegex(ValueError, "missing"):
                self.check(**args, omit=path)

    def test_cua_manifest_cannot_point_back_to_legacy_or_import_it(self):
        for wrong in ("bad_main", "bad_exports"):
            with self.subTest(wrong=wrong), self.assertRaisesRegex(ValueError, "wrong active Android provider manifest"):
                self.check(**{wrong: True})
        with self.assertRaisesRegex(ValueError, "wrong Android CUA implementation"):
            self.check(bad_impl=True)


if __name__ == "__main__":
    unittest.main()
