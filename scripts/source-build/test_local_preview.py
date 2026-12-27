"""Local preview routing, receipt and Linux result-file contracts. No SDK or external services."""
from hashlib import sha256
import io
import json
import lzma
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

import test_verify_rc1_apk as fixtures

verify = fixtures.verifier
launcher = Path(__file__).with_name("build-managed-cua-local.sh")


def inputs_for(abi, lock):
    proof, env = fixtures.preview3_inputs(abi, lock)
    del env["DSH_PREVIEW_3"]
    env.update(DSH_LOCAL_PREVIEW_3="true", DSH_CANDIDATE_VERSION=lock["version"])
    return proof | {"localPreview": True}, env


class LocalPreviewTest(unittest.TestCase):
    def test_receipts_are_exclusive_and_never_use_tagged_release_authority(self):
        lock = verify["candidate_lock"](None)
        check = verify["check_local_preview3_source"]
        proof, env = inputs_for("x86_64", lock)
        tagged, release_env = fixtures.preview3_inputs("x86_64", lock)
        source = proof["source"]
        with mock.patch.object(subprocess, "run") as release:
            check(proof, source, env)
            for key in ("GITHUB_ACTIONS", "GITHUB_RUN_ID", "DSH_PREVIEW_3", "DSH_RC2_CUA_LOCAL", "DSH_RC2_CUA95",
                        "DSH_RC2_PREVIEW_2", "DSH_RC2_CUA92", "DSH_CUA95_EXPECTED_SHA", "ORG_GRADLE_PROJECT_versionCode"):
                with self.subTest(key=key), self.assertRaises(ValueError):
                    check(proof, source, env | {key: "true"})
            for flags in ({"DSH_CANDIDATE_VERSION": "0.4.0"}, {"ORG_GRADLE_PROJECT_phoneControlCua": "false"},
                          {"DSH_CUA_EXPECTED_SCREEN": ""}, {"DSH_CUA_EXPECTED_TIMINGS": "true"}):
                with self.assertRaises(ValueError):
                    check(proof, source, env | flags)
            for invalid in (tagged, proof | {"localPreview": 1}, proof | {"dispatch": {}},
                            proof | {"source": "b"*40}, proof | {"versionName": "0.15.0-preview-cua-local95"}):
                with self.assertRaises(ValueError):
                    check(invalid, source, env)
            with self.assertRaises(ValueError):
                verify["check_preview3_source"](proof, release_env)
            with self.assertRaises(ValueError):
                verify["check_preview3_source"](tagged, release_env | {"DSH_LOCAL_PREVIEW_3": "true"})
            with self.assertRaises(ValueError):
                verify["check_local_cua_source"]("x86_64", lock["version"], source, source, env)
            release.assert_not_called()

    def run_fixture(self, abi, *, filename=None, xml=fixtures.MANAGED_XML, **drift):
        # Use the real streamed engine and manifest checks. Replace only external
        # tools, the upstream replay and build files with the existing tiny fixture.
        lock = verify["candidate_lock"](None)
        lock.update(assetsSha256={abi: sha256(b"").hexdigest()}, runtimeAssets={})
        proof, env = inputs_for(abi, lock)
        source, digest = proof["source"], proof["overlay"]
        identity = {k: proof[k] for k in ("versionName", "versionCode")}
        name = filename or f'dsh-mobile-apk-v{identity["versionName"]}-{abi}.apk'
        data, expected, compiled = fixtures.CuaInventoryTest().inventory(
            abi, lock["version"], True, "virtual-1", False, packaged_managed=True, **drift)
        assets = {"base": lock["basePatchSha256"], "web-app": lock["webPatchSha256"],
                  "cua.patch.yml": lock["cuaPatchSha256"], "presets/chat.patch.yml": lock["chatPatchSha256"],
                  "tool-bash/lib/index.js": lock["bashToolSha256"], **lock["terminalAssets"]}
        files = {"rc1-inputs.json": proof, "rc1-assets.json": dict(assets=assets, sha256={}),
                 "node-candidate.json": dict(apkSha256=digest, version="24.24.0", abi=abi)}
        archive = mock.MagicMock()
        archive.__enter__.return_value = archive
        archive.namelist.return_value = ["assets/snapshot.tar.xz"]
        archive.open.return_value = io.BytesIO(lzma.compress(data, preset=0))
        badging = "package: name='com.dsharnessmobile.shell' versionCode='95' versionName='0.15.0-preview-3'\nminSdkVersion:'28'\n"
        replay = mock.Mock(return_value=({p: {"replayed": h} for p, h in expected.items()}, {}))
        cli = verify["main"]
        written = {}
        with (
            mock.patch.object(os, "environ", env),
            mock.patch.object(sys, "argv", ["verify", name, abi, source, "out"]),
            mock.patch.object(subprocess, "run", side_effect=AssertionError("unexpected release dispatch")),
            mock.patch.object(subprocess, "check_output", side_effect=[source, badging, json.dumps(identity), xml]) as dump,
            mock.patch.object(Path, "glob", return_value=[Path("sdk/build-tools/35.0.0/aapt2")]),
            mock.patch.object(Path, "read_text", lambda p: json.dumps(files[p.name])),
            mock.patch.object(Path, "mkdir"),
            mock.patch.object(Path, "write_text", lambda p, text: written.update({p.name: text})),
            mock.patch.object(zipfile, "ZipFile", return_value=archive),
            mock.patch.dict(cli.__globals__, candidate_lock=lambda version: lock, digest=lambda p: digest,
                            replay_assets=replay, managed_inputs=lambda root: compiled, shutil=mock.Mock(),
                            check_native=lambda *args: {}, check_licenses=lambda *args: {}),
        ):
            cli()
        self.assertEqual(dump.call_args_list[0].args[0], ["git", "rev-parse", "HEAD"])
        replay.assert_called_once_with(Path.cwd(), abi, lock, files["rc1-assets.json"], True)
        self.assertEqual(written["SHA256SUMS"], f"{digest}  {name}\n")
        return json.loads(written["rc1-proof.json"])

    def test_each_abi_requires_actual_managed_bytes_and_emits_only_local_proof(self):
        for abi in ("arm64", "x86_64"):
            proof = self.run_fixture(abi)
            self.assertEqual(proof["abi"], abi)
            self.assertEqual(proof["stage"], "apk-not-device-tested")
            self.assertIs(proof["localPreview"], True)
            self.assertIs(proof["managedAndroidFlag"], True)
            self.assertNotIn("dispatch", proof)
            self.assertEqual(proof["engine"]["androidCua"]["mode"], "managed-rc2")
            for invalid in (dict(filename="other.apk"), dict(xml=""), dict(bad_capture="late"),
                            dict(omit="lib/native-client.js"), dict(stale_runtime="lib/android-cua-production.mjs")):
                with self.subTest(abi=abi, invalid=invalid), self.assertRaises(ValueError):
                    self.run_fixture(abi, **invalid)


@unittest.skipUnless(sys.platform == "linux", "Linux/WSL launcher")
class LauncherTest(unittest.TestCase):
    def test_arguments_and_exclusive_success_file(self):
        # Run the actual parsing, source guards and final file creation around a
        # no-build boundary. Neither the SDK nor the network path is included.
        script = launcher.read_text()
        preflight, build = script.split(': "${ANDROID_HOME:?', 1)
        finish = build.split("); done\n", 1)[1]
        self.assertNotIn("git clone", preflight + finish)
        self.assertIn('node scripts/build-apk.mjs --abi "$target" --suffix "$suffix"', build)
        self.assertIn('export DSH_LOCAL_PREVIEW_3=true', build)
        self.assertLess(build.index('check-koffi-candidate.cjs'), build.index('verify-rc1-apk.py'))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = root / "repo"
            (repo / "scripts/source-build").mkdir(parents=True)
            subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
            subprocess.run(["git", "-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
                            "commit", "-qm", "fixture", "--allow-empty", "--no-gpg-sign"], cwd=repo, check=True)
            result = root / "result path"
            args = ["--local-preview", "true", "--result-file", str(result)]
            work = root / "work"
            out = work / "fixture/out"
            out.mkdir(parents=True)

            def run(options, extra=None, race=""):
                stub = "node() { echo 0.4.0-rc.1; }\n" + preflight
                stub += 'run="$work/fixture"\n[[ -z "$suffix" && "${targets[*]}" == "x86_64 arm64" ]]\n'
                return subprocess.run(["bash", "-c", stub + race + finish, repo / "scripts/source-build/launcher.sh",
                                       "--work-dir", work, *options], env={"PATH": os.environ["PATH"], **(extra or {})},
                                      capture_output=True, text=True)

            for invalid in (args[:2], args[2:], args[:-1] + ["relative"], args + args):
                self.assertNotEqual(run(invalid).returncode, 0)
            for key in ("GITHUB_ACTIONS", "DSH_RC2_CUA_LOCAL", "DSH_RC2_CUA95", "DSH_PREVIEW_3", "DSH_RC2_UNKNOWN"):
                self.assertNotEqual(run(args, {key: "true"}).returncode, 0)
            dirty = repo / "untracked"
            dirty.touch()
            self.assertIn("clean committed", run(args).stderr)
            dirty.unlink()
            self.assertFalse(result.exists())
            self.assertNotEqual(run(args, race='echo concurrent > "$result_file"\n').returncode, 0)
            self.assertEqual(result.read_text(), "concurrent\n")
            result.unlink()
            success = run(args)
            self.assertEqual(success.returncode, 0, success.stderr)
            self.assertEqual(result.read_bytes(), (str(out) + "\n").encode())
            self.assertNotEqual(run(args).returncode, 0)
            self.assertEqual(result.read_bytes(), (str(out) + "\n").encode())


if __name__ == "__main__":
    unittest.main()
