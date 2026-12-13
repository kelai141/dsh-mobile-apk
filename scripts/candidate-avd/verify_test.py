import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from zipfile import ZipFile
from verify import ARTIFACT, REPO, COMMIT, VERSION, check_runtime, validate_source, verify_proof

sha, digest = 'c' * 40, 'e' * 64
repo = dict(full_name=REPO, id=123)
run = dict(repository=repo, head_repository=repo, head_branch='main', head_sha=sha,
           id=100, path='.github/workflows/build-apk.yml', event='workflow_dispatch',
           status='completed', conclusion='success')
art = dict(id=200, name=ARTIFACT, expired=False, digest='sha256:' + digest,
           workflow_run=dict(id=100, head_sha=sha, repository_id=123, head_repository_id=123))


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
                     commit=COMMIT, nodeVersion='24.23.0', versionName=VERSION, versionCode=87)
        verify_proof(proof, sha, digest)
        for field in proof:
            with self.assertRaises(ValueError):
                verify_proof(proof | {field: 'wrong'}, sha, digest)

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
