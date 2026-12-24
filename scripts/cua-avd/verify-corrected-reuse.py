"""Verify the fixed Presentation APK and exact test-only changes before reusing it."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile
from verify import ROOT, require, verify_artifact

SOURCE='0fe92d204608c6b083b4976132c9fde87b30353d'
PRODUCT='6d282b6fef00f85655cd86d33d0e8e300f58ffde'
PRODUCT_TREE='372dcae1ec0133e361b46129c56ae02d7e4e3092'
TEST_PRODUCT='8e0aefb19c87ea41ed122bbab552697a228f8a4d'
TEST_TREE='6e798918942a90b2c96e4382f281c1a500912650'
RUN_ID='51611725440'
ARTIFACT_ID=17780477573
ZIP_SHA='1e9e58867ed2e6ec0c6947f1c047c43c35966f7fba40b20f42bf2c0968c2d232'
APK_SHA='6ef83f67578c1584ef3f5f8aaa34f3e4d34de01cc696c207be1c3ad15abde73d'
MARKER='ci/candidates/rc2-x86-managed-avd-corrected-smoke.request'
MARKER2='ci/candidates/rc2-x86-managed-avd-shizuku-focus.request'
MARKER3='ci/candidates/rc2-x86-managed-avd-both-focus.request'
TEST_SOURCE='app/src/androidTest/java/com/dsharnessmobile/shell/nativecontrol/NativeVirtualDisplayDeviceTest.kt'
ALLOWED={MARKER,TEST_SOURCE,'.github/workflows/cua-managed-corrected-smoke.yml',
         'scripts/cua-avd/run.mjs','scripts/cua-avd/grant-question.mjs','scripts/cua-avd/grant-question.test.mjs',
         'scripts/cua-avd/verify-corrected-reuse.py','scripts/cua-avd/corrected-reuse_test.py'}
ALLOWED2=ALLOWED|{MARKER2,'.github/workflows/cua-managed-shizuku-focus.yml',
                  'scripts/cua-avd/native-instrument.sh','scripts/cua-avd/verify-native-companion.py','scripts/cua-avd/native-companion_test.py','scripts/cua-avd/check-native-test-manifest.py'}
ALLOWED3=ALLOWED2|{MARKER3,'.github/workflows/cua-managed-both-focus.yml','scripts/cua-avd/provider.mjs','scripts/cua-avd/provider.test.mjs'}
def git(*args):
    return subprocess.check_output(['git',*args],cwd=ROOT,text=True).strip()
def verify_paths(paths):
    require(set(paths) in (ALLOWED,ALLOWED2,ALLOWED3),'expected exact test-only changes, not product modifications')
def verify_meta(meta):
    require(meta.get('id')==ARTIFACT_ID and meta.get('name')=='dsh-mobile-apk-x86_64-cua-avd93'
          and meta.get('expired') is False and meta.get('digest')=='sha256:'+ZIP_SHA
          and str(meta.get('workflow_run',{}).get('id'))==RUN_ID
          and meta.get('workflow_run',{}).get('head_sha')==SOURCE,'wrong corrected APK artifact')
def source_guard():
    head=os.environ['GITHUB_SHA'];before=os.environ['BEFORE']
    require(os.environ['GITHUB_REPOSITORY']=='kelai141/dsh-mobile-apk'
            and os.environ['GITHUB_REF']=='refs/heads/native/cua93-avd-validation'
            and os.environ['GITHUB_EVENT_NAME']=='push' and git('rev-parse','HEAD')==head,'wrong isolated test branch')
    request=git('diff','--no-renames','--name-only',before,head)
    require(request in (MARKER,MARKER2,MARKER3),'unknown corrected-test marker')
    if request in (MARKER2,MARKER3):
        require(git('show',before+':'+MARKER)=='rc2-x86_64-managed-avd93-corrected-smoke','prior corrected smoke missing')
    if request==MARKER3:
        require(git('show',before+':'+MARKER2)=='rc2-x86_64-managed-avd93-shizuku-focus','prior Shizuku focus missing')
    expected={MARKER:'rc2-x86_64-managed-avd93-corrected-smoke',MARKER2:'rc2-x86_64-managed-avd93-shizuku-focus',MARKER3:'rc2-x86_64-managed-avd93-both-focus'}[request]
    require(git('rev-parse',head+'^')==before
            and git('diff','--no-renames','--diff-filter=A','--name-only',before,head)==request
            and not git('log','--first-parent','-1','--format=%H',before,'--',request)
            and subprocess.check_output(['git','show',head+':'+request],cwd=ROOT)==(expected+'\n').encode(),
            'not a first exact corrected smoke request')
    require(git('rev-parse',PRODUCT+'^{tree}')==PRODUCT_TREE and git('rev-parse',TEST_PRODUCT+'^{tree}')==TEST_TREE,
            'wrong exact product/test source tree')
    require(git('diff','--no-renames','--name-only',PRODUCT,TEST_PRODUCT)==TEST_SOURCE,'native test revision altered product')
    require(git('diff','--no-renames','--name-only',TEST_PRODUCT,head,'--',TEST_SOURCE)=='','test source mismatch')
    for older,newer in [(PRODUCT,SOURCE),(SOURCE,head),(TEST_PRODUCT,head)]:
        subprocess.run(['git','merge-base','--is-ancestor',older,newer],cwd=ROOT,check=True)
    verify_paths(git('diff','--no-renames','--name-only',SOURCE,head).splitlines())
def main():
    source_guard()
    folder=ROOT/'.deploy-tmp/avd'
    verify_meta(json.loads((folder/'artifact.json').read_text()))
    arch=folder/'source.zip'
    with arch.open('rb') as f:require(hashlib.file_digest(f,'sha256').hexdigest()==ZIP_SHA,'corrected ZIP digest mismatch')
    input_dir=folder/'input';input_dir.mkdir(exist_ok=False)
    names={'dsh-mobile-apk-v0.15.0-preview-cua-avd93-x86_64.apk','rc1-proof.json','SHA256SUMS'}
    with zipfile.ZipFile(arch) as z:
        require(len(z.namelist())==3 and set(z.namelist())==names,'unexpected artifact contents')
        z.extractall(input_dir)
    verify_artifact(SOURCE,RUN_ID)
    identity_path=folder/'evidence/identity.json'
    identity=json.loads(identity_path.read_text())
    require(identity.get('apkSha256')==APK_SHA,'corrected APK identity differs')
    identity.update(smokeRun=os.environ['GITHUB_RUN_ID'],smokeSource=os.environ['GITHUB_SHA'],productTree=PRODUCT_TREE,
                    testProduct=TEST_PRODUCT,testTree=TEST_TREE,artifactId=ARTIFACT_ID,sourceZipSha256=ZIP_SHA)
    identity_path.write_text(json.dumps(identity))
    if '--prepare-native-assets' in sys.argv:
        # Gradle test assembly requires real matching snapshot assets. Copy
        # only from the verified candidate, never make a dummy snapshot or
        # deliver a newly built app APK. Execution installs candidate.apk.
        assets=ROOT/'app/src/main/assets'
        assets.mkdir(parents=True,exist_ok=True)
        with zipfile.ZipFile(folder/'candidate.apk') as z:
            for name in ['snapshot.tar.xz','snapshot.sha256','plugin-hard-manifest.json']:
                with z.open('assets/'+name) as source,(assets/name).open('wb') as destination:shutil.copyfileobj(source,destination)
        with (assets/'snapshot.tar.xz').open('rb') as f:snapshot_hash=hashlib.file_digest(f,'sha256').hexdigest()
        require((assets/'snapshot.sha256').read_text().strip()==snapshot_hash,'extracted snapshot mismatch')
        require(json.loads((assets/'plugin-hard-manifest.json').read_text()).get('fingerprint')==snapshot_hash,'extracted hard plugin manifest mismatch')
if __name__=='__main__':main()
