"""Verify exact original APK from successful build in run 51593774769."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import zipfile
from verify import ROOT, require, verify_artifact

SOURCE = 'fad381c5b42764fc5fe3c5210f372e70d4206fa9'
PRODUCT = '78a1397509b251ac8fb6cb7173edb9fd605453f8'
PRODUCT_TREE = '8cc3905a6a4382d7de257b782406a29fd78aa94f'
RUN_ID = '51593774769'
ARTIFACT_ID = 17772338310
ZIP_SHA = '22609b53f18f0534a05df95d262f9e9b325bc1cb5b4e1967f48b80a619a07ae3'
MARKER = 'ci/candidates/rc2-x86-managed-avd-smoke2.request'
MARKER3 = 'ci/candidates/rc2-x86-managed-avd-smoke3.request'
MARKER4 = 'ci/candidates/rc2-x86-managed-avd-smoke4.request'
MARKER5 = 'ci/candidates/rc2-x86-managed-avd-smoke5.request'
MARKER6 = 'ci/candidates/rc2-x86-managed-avd-smoke6.request'
ALLOWED = {MARKER,MARKER3,MARKER4,MARKER5,MARKER6,'.github/workflows/cua-managed-avd-smoke2.yml',
           'scripts/cua-avd/run.mjs','scripts/cua-avd/verify.py',
           'scripts/cua-avd/verify-reuse.py','scripts/cua-avd/reuse_test.py',
           'scripts/cua-avd/guarded-send.mjs','scripts/cua-avd/guarded-send.test.mjs','scripts/cua-avd/emulator.sh','scripts/cua-avd/official-prompt.mjs','scripts/cua-avd/official-prompt.test.mjs','scripts/cua-avd/provider.mjs','scripts/cua-avd/provider.test.mjs'}
def git(*args):
    return subprocess.check_output(['git', *args], cwd=ROOT,text=True).strip()
def verify_reuse_paths(paths):
    require(set(paths)<=ALLOWED and MARKER in paths,'non-harness changes or missing marker')
def verify_archive_meta(meta):
    require(meta.get('id')==ARTIFACT_ID and meta.get('name')=='dsh-mobile-apk-x86_64-cua-avd93'
            and meta.get('expired') is False and meta.get('digest')=='sha256:'+ZIP_SHA
            and str(meta.get('workflow_run',{}).get('id'))==RUN_ID
            and meta.get('workflow_run',{}).get('head_sha')==SOURCE,'wrong source artifact')
def source_guard():
    head=os.environ['GITHUB_SHA']
    before=os.environ['BEFORE']
    require(os.environ['GITHUB_REPOSITORY']=='kelai141/dsh-mobile-apk'
            and os.environ['GITHUB_REF']=='refs/heads/native/cua93-avd-validation'
            and os.environ['GITHUB_EVENT_NAME']=='push' and git('rev-parse','HEAD')==head,
            'wrong isolated smoke branch')
    request=git('diff','--no-renames','--name-only',before,head)
    require(request in (MARKER,MARKER3,MARKER4,MARKER5,MARKER6),'unknown smoke request')
    if request in (MARKER3,MARKER4,MARKER5,MARKER6):
        require(git('show',before+':'+MARKER)=='rc2-x86_64-managed-avd93-smoke2','prior smoke2 request absent')
    if request in (MARKER4,MARKER5,MARKER6):
        require(git('show',before+':'+MARKER3)=='rc2-x86_64-managed-avd93-smoke3','prior smoke3 request absent')
    if request in (MARKER5,MARKER6):
        require(git('show',before+':'+MARKER4)=='rc2-x86_64-managed-avd93-smoke4','prior smoke4 request absent')
    if request==MARKER6:
        require(git('show',before+':'+MARKER5)=='rc2-x86_64-managed-avd93-smoke5','prior smoke5 request absent')
    label={MARKER:'rc2-x86_64-managed-avd93-smoke2',MARKER3:'rc2-x86_64-managed-avd93-smoke3',MARKER4:'rc2-x86_64-managed-avd93-smoke4',MARKER5:'rc2-x86_64-managed-avd93-smoke5',MARKER6:'rc2-x86_64-managed-avd93-smoke6'}[request]
    require(git('rev-parse',head+'^')==before
            and git('diff','--no-renames','--diff-filter=A','--name-only',before,head)==request
            and not git('log','--first-parent','-1','--format=%H',before,'--',request)
            and subprocess.check_output(['git','show',head+':'+request],cwd=ROOT)==(label+'\n').encode(),
            'not a first independent smoke request')
    require(git('rev-parse',PRODUCT+'^{tree}')==PRODUCT_TREE,'wrong exact product tree')
    subprocess.run(['git','merge-base','--is-ancestor',PRODUCT,SOURCE],cwd=ROOT,check=True)
    subprocess.run(['git','merge-base','--is-ancestor',SOURCE,head],cwd=ROOT,check=True)
    verify_reuse_paths(git('diff','--no-renames','--name-only',SOURCE,head).splitlines())
def main():
    source_guard()
    folder=ROOT/'.deploy-tmp/avd'
    verify_archive_meta(json.loads((folder/'artifact.json').read_text()))
    zip_path=folder/'source.zip'
    with zip_path.open('rb') as f: require(hashlib.file_digest(f,'sha256').hexdigest()==ZIP_SHA,'original ZIP digest mismatch')
    files={'dsh-mobile-apk-v0.15.0-preview-cua-avd93-x86_64.apk','rc1-proof.json','SHA256SUMS'}
    input_dir=folder/'input';input_dir.mkdir(exist_ok=False)
    with zipfile.ZipFile(zip_path) as z:
        names=z.namelist()
        require(len(names)==3 and set(names)==files,'unexpected artifact archive contents')
        z.extractall(input_dir)
    verify_artifact(SOURCE,RUN_ID)
    # Preserve source APK proof; distinguish test harness run and original source.
    identity_path=folder/'evidence/identity.json'
    identity=json.loads(identity_path.read_text())
    identity.update(smokeRun=os.environ['GITHUB_RUN_ID'],smokeSource=os.environ['GITHUB_SHA'],
                    productTree=PRODUCT_TREE,artifactId=ARTIFACT_ID,sourceZipSha256=ZIP_SHA)
    identity_path.write_text(json.dumps(identity))
if __name__=='__main__': main()
