"""Trust only one immutable preview-test2 artifact from a successful same-main build."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import zipfile

REPO = 'kelai141/dsh-mobile-apk'
ARTIFACT = 'dsh-mobile-apk-x86_64-preview-test2'
VERSION = '0.15.0-preview-test2'
COMMIT = 'bb6cdc38265d7e445b9ae6e18ff025cc918a9b87'
PKG = 'com.dsharnessmobile.shell'
LOCK = Path(__file__).resolve().parents[1] / 'source-build/android-node-candidate.json'


def check(ok, message):
    if not ok:
        raise ValueError(message)


def validate_source(run, art, sha, build_id, artifact_id):
    check(run['repository']['full_name'] == run['head_repository']['full_name'] == REPO
          and run['head_branch'] == 'main' and run['head_sha'] == sha
          and run['id'] == build_id and run['path'] == '.github/workflows/build-apk.yml'
          and run['event'] == 'workflow_dispatch' and run['status'] == 'completed'
          and run['conclusion'] == 'success', 'untrusted producer or different commit')
    source = art['workflow_run']
    check(art['id'] == artifact_id and art['name'] == ARTIFACT and art['expired'] is False
          and source['id'] == build_id and source['head_sha'] == sha
          and source['repository_id'] == source['head_repository_id'] == run['repository']['id']
          and re.fullmatch('sha256:[a-f0-9]{64}', art['digest']), 'artifact provenance mismatch')


def verify_proof(proof, sha, digest):
    required = dict(source=sha, apkSha256=digest, abi='x86_64', version='0.3.0-rc.1',
                    commit=COMMIT, nodeVersion='24.23.0', versionName=VERSION, versionCode=87)
    check(all(proof.get(k) == v for k, v in required.items()), 'wrong candidate proof')


def check_runtime(apk):
    expected = json.loads(LOCK.read_text())['runtime']['x86_64']
    engine = 'usr/lib/node_modules/@deepseek-ai/dsh/package.json'
    wanted = set(expected) | {engine}
    with zipfile.ZipFile(apk) as z:
        check(z.namelist().count('assets/snapshot.tar.xz') == 1, 'ambiguous snapshot')
        with z.open('assets/snapshot.tar.xz') as stream, tarfile.open(fileobj=stream, mode='r|xz') as tar:
            for member in tar:
                path = member.name.removeprefix('./')
                if path not in expected and path != engine:
                    continue
                check(member.isfile() and path in wanted, 'duplicate or nonregular runtime item')
                wanted.remove(path)
                data = tar.extractfile(member).read()
                if path == engine:
                    value = json.loads(data)
                    check(value['name'] == '@deepseek-ai/dsh' and value['version'] == '0.3.0-rc.1',
                          'wrong embedded DSH')
                else:
                    check(hashlib.sha256(data).hexdigest() == expected[path], 'wrong Android runtime')
    check(not wanted, 'missing embedded runtime')


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    sha = os.environ['GITHUB_SHA']
    check(os.environ['GITHUB_REPOSITORY'] == REPO and os.environ['GITHUB_REF'] == 'refs/heads/main'
          and re.fullmatch('[0-9a-f]{40}', sha), 'main only')
    build, artifact = (int(os.environ[k]) for k in ('BUILD_ID', 'ARTIFACT_ID'))
    expected = os.environ['APK_SHA256']
    check(re.fullmatch('[a-f0-9]{64}', expected), 'need the exact APK SHA-256, not the archive hash')

    def api(url, stream=None):
        return subprocess.run(['gh', 'api', 'repos/' + REPO + '/actions/' + url],
                              stdout=stream or subprocess.PIPE, check=True).stdout

    run = json.loads(api(f'runs/{build}'))
    art = json.loads(api(f'artifacts/{artifact}'))
    validate_source(run, art, sha, build, artifact)
    folder = Path('.deploy-tmp/avd')
    folder.mkdir(parents=True, exist_ok=False)
    archive, apk = folder / 'input.zip', folder / 'candidate.apk'
    with archive.open('xb') as out:
        api(f'artifacts/{artifact}/zip', out)
    check('sha256:' + digest(archive) == art['digest'], 'archive SHA-256 mismatch')
    with zipfile.ZipFile(archive) as z:
        proof, = [f for f in z.infolist() if Path(f.filename).name == 'rc1-proof.json']
        verify_proof(json.loads(z.read(proof)), sha, expected)
        member, = [f for f in z.infolist() if f.filename.endswith('.apk')]
        with z.open(member) as src, apk.open('xb') as dst:
            shutil.copyfileobj(src, dst)
    check(digest(apk) == expected, 'APK SHA-256 mismatch')
    badging = subprocess.check_output(['aapt2', 'dump', 'badging', apk], text=True)
    check(f"package: name='{PKG}' versionCode='87' versionName='{VERSION}'" in badging
          and 'application-debuggable' not in badging, 'wrong install identity or variant')
    check_runtime(apk)
    output = folder / 'evidence'
    output.mkdir()
    (output / 'identity.json').write_text(json.dumps(dict(commit=sha, run=build, artifact=artifact,
        apkSha256=expected, archiveSha256=art['digest'], engine='0.3.0-rc.1', versionName=VERSION,
        versionCode=87, abi='x86_64', node='24.23.0'), indent=2))


if __name__ == '__main__':
    main()
