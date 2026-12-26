"""Trust only one immutable preview-test2 artifact from a successful main build with no intervening product changes."""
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
RC2 = json.loads((Path(__file__).resolve().parents[1] / 'source-build/harness-rc2.json').read_text())
RC4 = json.loads((Path(__file__).resolve().parents[1] / 'source-build/harness-rc4.json').read_text())
RC5 = json.loads((Path(__file__).resolve().parents[1] / 'source-build/harness-rc5.json').read_text())
CANDIDATES = {'0.3.0-rc.1': COMMIT, **{pin['version']: pin['commit'] for pin in (RC2, RC4, RC5)}}
PKG = 'com.dsharnessmobile.shell'
LOCK = Path(__file__).resolve().parents[1] / 'source-build/android-node-candidate.json'


def check(ok, message):
    if not ok:
        raise ValueError(message)


# Explicit, not a directory glob: adding a file requires a fresh build.
SMOKE_FILES = {
    '.github/workflows/candidate-avd.yml',
    'scripts/candidate-avd/emulator.sh',
    'scripts/candidate-avd/verify.py',
    'scripts/candidate-avd/verify_test.py',
    'scripts/candidate-avd/run.mjs',
    'scripts/candidate-avd/provider.mjs',
    'scripts/candidate-avd/session.mjs',
    'scripts/candidate-avd/session.test.mjs',
    'scripts/candidate-avd/Smoke.java',
    'scripts/candidate-avd/AndroidManifest.xml',
}


def verify_lineage(producer, smoke, cwd=None):
    def git(*args):
        cmd = ['git', '--no-replace-objects', *args]
        return subprocess.check_output(cmd, cwd=cwd, stderr=subprocess.PIPE).decode('utf-8')

    check(all(re.fullmatch('[0-9a-f]{40}', sha) for sha in (producer, smoke)), 'invalid commit')
    check(git('rev-parse', 'HEAD').strip() == smoke, 'unexpected smoke checkout')
    if producer == smoke:
        return []
    check(git('rev-parse', '--is-shallow-repository').strip() == 'false', 'incomplete history')
    git('merge-base', '--is-ancestor', producer, smoke)
    # Inspect every edge, including merged branches and changes later reverted.
    changed = set()
    visited = {producer}
    for row in git('rev-list', '--reverse', '--topo-order', '--parents', producer + '..' + smoke).splitlines():
        commit, *parents = row.split()
        check(parents and visited.issuperset(parents), 'incomplete or divergent history')
        for parent in parents:
            diff = git('diff-tree', '-r', '--no-renames', '--name-only', '-z', parent, commit)
            changed.update(filter(None, diff.split(chr(0))))
            check(changed <= SMOKE_FILES, 'non-smoke change since build: rebuild required')
        visited.add(commit)
    check(smoke in visited and changed, 'no verifiable smoke changes')
    return sorted(changed)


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
    version = proof.get('version')
    check(version in CANDIDATES, 'wrong candidate proof')
    required = dict(source=sha, apkSha256=digest, abi='x86_64', version=version,
                    commit=CANDIDATES[version], nodeVersion='24.24.0', versionName=VERSION, versionCode=87)
    check(all(proof.get(k) == v for k, v in required.items()), 'wrong candidate proof')


def check_runtime(apk, version='0.3.0-rc.1'):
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
                    check(value['name'] == '@deepseek-ai/dsh' and value['version'] == version,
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
    producer = run['head_sha']
    validate_source(run, art, producer, build, artifact)
    changed = verify_lineage(producer, sha)
    identity = dict(commit=producer, buildSha=producer, smokeSha=sha, changedFiles=changed)
    print(json.dumps(identity))
    folder = Path('.deploy-tmp/avd')
    folder.mkdir(parents=True, exist_ok=False)
    archive, apk = folder / 'input.zip', folder / 'candidate.apk'
    with archive.open('xb') as out:
        api(f'artifacts/{artifact}/zip', out)
    check('sha256:' + digest(archive) == art['digest'], 'archive SHA-256 mismatch')
    with zipfile.ZipFile(archive) as z:
        proof, = [f for f in z.infolist() if Path(f.filename).name == 'rc1-proof.json']
        candidate = json.loads(z.read(proof))
        verify_proof(candidate, producer, expected)
        member, = [f for f in z.infolist() if f.filename.endswith('.apk')]
        with z.open(member) as src, apk.open('xb') as dst:
            shutil.copyfileobj(src, dst)
    check(digest(apk) == expected, 'APK SHA-256 mismatch')
    badging = subprocess.check_output(['aapt2', 'dump', 'badging', apk], text=True)
    check(f"package: name='{PKG}' versionCode='87' versionName='{VERSION}'" in badging
          and 'application-debuggable' not in badging, 'wrong install identity or variant')
    check_runtime(apk, candidate['version'])
    output = folder / 'evidence'
    output.mkdir()
    (output / 'identity.json').write_text(json.dumps(dict(**identity, run=build, artifact=artifact,
        apkSha256=expected, archiveSha256=art['digest'], engine=candidate['version'], versionName=VERSION,
        versionCode=87, abi='x86_64', node='24.24.0'), indent=2))


if __name__ == '__main__':
    main()
