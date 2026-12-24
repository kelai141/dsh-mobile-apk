"""Verify independently compiled, historically signed native companion without rebuilding it."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import zipfile
from verify import ROOT, require
RUN_ID='51618972441'
SOURCE='1abc6ee9b1f2bac84a6d011fd12708878814f528'
ARTIFACT_ID=17782476388
ZIP_SHA='4277cf1e067b727ab14cc3a5a73604fd00c9cab8fe9d9cb3426cfc4b17e8e258'
APK_SHA='c5538c8076fc8ba87df5faa329332225add8a9a5c60a79c40414b59bc19f4136'
TEST_SOURCE='app/src/androidTest/java/com/dsharnessmobile/shell/nativecontrol/NativeVirtualDisplayDeviceTest.kt'
INPUT={'SHA256SUMS','source.txt','test.apk'}
def verify_meta(meta):
    require(meta.get('id')==ARTIFACT_ID and meta.get('name')=='managed-cua-corrected-native-test-apk'
            and meta.get('expired') is False and meta.get('digest')=='sha256:'+ZIP_SHA
            and str(meta.get('workflow_run',{}).get('id'))==RUN_ID and meta.get('workflow_run',{}).get('head_sha')==SOURCE,
            'wrong immutable native test companion')
def verify_names(names):
    require(len(names)==4 and set(names)==INPUT|{'test.apk.idsig'},'unexpected companion ZIP entries')
def main():
    require(os.environ['GITHUB_REF']=='refs/heads/native/cua93-avd-validation'
            and os.environ['DSH_NATIVE_TEST_SOURCE']==SOURCE,'wrong native test scope')
    subprocess.run(['git','merge-base','--is-ancestor',SOURCE,os.environ['GITHUB_SHA']],cwd=ROOT,check=True)
    require(not subprocess.check_output(['git','diff','--name-only',SOURCE,os.environ['GITHUB_SHA'],'--',TEST_SOURCE],cwd=ROOT,text=True).strip(),
            'native test source changed after companion build')
    folder=ROOT/'.deploy-tmp/avd'
    verify_meta(json.loads((folder/'native-artifact.json').read_text()))
    archive=folder/'native-source.zip'
    with archive.open('rb') as f:require(hashlib.file_digest(f,'sha256').hexdigest()==ZIP_SHA,'native companion ZIP mismatch')
    output=folder/'native-input';output.mkdir(exist_ok=False)
    with zipfile.ZipFile(archive) as z:
        verify_names(z.namelist())
        for name in INPUT:z.extract(name,output)
        # test.apk.idsig is v4 signing sidecar, irrelevant to historical v1/v2/v3
        # proof and standard adb install. Do not extract or execute it.
    with (output/'test.apk').open('rb') as f:require(hashlib.file_digest(f,'sha256').hexdigest()==APK_SHA,'native raw companion APK mismatch')
    require((output/'SHA256SUMS').read_text()==APK_SHA+'  test.apk\n'
            and (output/'source.txt').read_text()==SOURCE+'\n','native companion proof mismatch')
    identity=folder/'evidence/identity.json'
    data=json.loads(identity.read_text());data.update(nativeTestArtifact=ARTIFACT_ID,nativeTestZipSha256=ZIP_SHA,nativeTestApkSha256=APK_SHA,nativeTestSource=SOURCE)
    identity.write_text(json.dumps(data))
if __name__=='__main__':main()
