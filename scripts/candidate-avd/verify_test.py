import io
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from zipfile import ZipFile
from verify import ARTIFACT, REPO, COMMIT, VERSION, check_runtime, validate_source, verify_proof, verify_lineage

sha, digest = 'c' * 40, 'e' * 64
repo = dict(full_name=REPO, id=123)
run = dict(repository=repo, head_repository=repo, head_branch='main', head_sha=sha,
           id=100, path='.github/workflows/build-apk.yml', event='workflow_dispatch',
           status='completed', conclusion='success')
art = dict(id=200, name=ARTIFACT, expired=False, digest='sha256:' + digest,
           workflow_run=dict(id=100, head_sha=sha, repository_id=123, head_repository_id=123))


class History(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(['git', *args], cwd=self.root, text=True).strip()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.name', 'Smoke')
        self.git('config', 'user.email', 'smoke@example.invalid')
        self.build = self.commit('app/source', 'v1')
        self.path = 'scripts/candidate-avd/emulator.sh'
        self.smoke = self.commit(self.path, 'test')

    def commit(self, path, value):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(value)
        self.git('add', path)
        self.git('commit', '-qm', 'fixture')
        return self.git('rev-parse', 'HEAD')

    def test_smoke_only(self):
        self.assertEqual(verify_lineage(self.smoke, self.smoke, self.root), [])
        self.assertEqual(verify_lineage(self.build, self.smoke, self.root), [self.path])

    def test_changed_product_even_if_reverted(self):
        for version in ['v2', 'v1']:
            head = self.commit('app/source', version)
            with self.assertRaisesRegex(ValueError, 'non-smoke'):
                verify_lineage(self.build, head, self.root)

    def test_unknown_smoke_path(self):
        head = self.commit('scripts/candidate-avd/other', 'test')
        with self.assertRaisesRegex(ValueError, 'non-smoke'):
            verify_lineage(self.build, head, self.root)

    def test_unknown_and_diverged_commits(self):
        with self.assertRaises(subprocess.CalledProcessError):
            verify_lineage('f' * 40, self.smoke, self.root)
        self.git('switch', '-q', '-c', 'other', self.build)
        head = self.commit(self.path, 'different')
        with self.assertRaises(subprocess.CalledProcessError):
            verify_lineage(self.smoke, head, self.root)

    def test_shallow_history(self):
        clone = self.root / 'partial'
        self.git('clone', '-q', '--depth=1', self.root.as_uri(), str(clone))
        with self.assertRaisesRegex(ValueError, 'incomplete'):
            verify_lineage(self.build, self.smoke, clone)


class Origin(unittest.TestCase):
    def test_only_successful_manual_main(self):
        validate_source(run, art, sha, 100, 200)
        for change in [dict(head_branch='other'), dict(event='pull_request'), dict(path='release.yml'),
                       dict(head_repository=dict(full_name='fork')), dict(head_sha='d' * 40),
                       dict(conclusion='failure'), dict(id=99)]:
            with self.assertRaises(ValueError):
                validate_source(run | change, art, sha, 100, 200)

    def test_reject_artifact_substitution(self):
        for change in [dict(name='node-candidate-apk-x86_64-node24-test'), dict(expired=True),
                       dict(id=1), dict(digest=''), dict(workflow_run=art['workflow_run'] | dict(id=11))]:
            with self.assertRaises(ValueError):
                validate_source(run, art | change, sha, 100, 200)

    def test_no_node_only_or_other_preview(self):
        proof = dict(source=sha, apkSha256=digest, abi='x86_64', version='0.3.0-rc.1',
                     commit=COMMIT, nodeVersion='24.24.0', versionName=VERSION, versionCode=87)
        verify_proof(proof, sha, digest)
        for field in proof:
            with self.assertRaises(ValueError):
                verify_proof(proof | {field: 'wrong'}, sha, digest)

    def test_rc2_version_and_commit_must_travel_together(self):
        proof = dict(source=sha, apkSha256=digest, abi='x86_64', version='0.3.0-rc.2',
                     commit='3c8592f5417a5cb74e52832ac656260f3a3b58ee',
                     nodeVersion='24.24.0', versionName=VERSION, versionCode=87)
        verify_proof(proof, sha, digest)
        for change in [dict(version='0.3.0-rc.1'), dict(commit=COMMIT), dict(version='latest'),
                       dict(nodeVersion='24.23.0'), dict(nodeVersion='24.24.0-1')]:
            with self.assertRaises(ValueError):
                verify_proof(proof | change, sha, digest)

    def test_rc4_rejects_an_rc2_proof_or_a_preview_release(self):
        proof = dict(source=sha, apkSha256=digest, abi='x86_64', version='0.3.0-rc.4',
                     commit='22a53e17f6b4c38096bfa655da76c46f2f9887b3',
                     nodeVersion='24.24.0', versionName=VERSION, versionCode=87)
        verify_proof(proof, sha, digest)
        for change in [dict(version='0.3.0-rc.2'), dict(commit='3c8592f5417a5cb74e52832ac656260f3a3b58ee'),
                       dict(versionCode=90), dict(versionName='0.15.0-preview-2')]:
            with self.assertRaises(ValueError):
                verify_proof(proof | change, sha, digest)

    def test_rc5_requires_its_own_source_and_test_package(self):
        proof = dict(source=sha, apkSha256=digest, abi='x86_64', version='0.3.0-rc.5',
                     commit='42235f1263a2e7bd2e07617d27f498dcbb77a261',
                     nodeVersion='24.24.0', versionName=VERSION, versionCode=87)
        verify_proof(proof, sha, digest)
        for change in [dict(version='0.3.0-rc.4'), dict(commit='22a53e17f6b4c38096bfa655da76c46f2f9887b3'),
                       dict(versionCode=93), dict(versionName='0.15.0-preview-2')]:
            with self.assertRaises(ValueError):
                verify_proof(proof | change, sha, digest)

    def test_old_embedded_engine_rejected_even_with_correct_proof(self):
        with tempfile.TemporaryDirectory() as tmp:
            apk = Path(tmp) / 'sample.zip'
            body = json.dumps(dict(name='@deepseek-ai/dsh', version='0.2.2-rc.3')).encode()
            stream = io.BytesIO()
            with tarfile.open(fileobj=stream, mode='w:xz') as tar:
                member = tarfile.TarInfo('usr/lib/node_modules/@deepseek-ai/dsh/package.json')
                member.size = len(body)
                tar.addfile(member, io.BytesIO(body))
            with ZipFile(apk, 'w') as z:
                z.writestr('assets/snapshot.tar.xz', stream.getvalue())
            with self.assertRaisesRegex(ValueError, 'wrong embedded DSH'):
                check_runtime(apk)


if __name__ == '__main__':
    unittest.main()
