"""Verify same-run isolated candidate before passing an APK to the real AVD."""
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[2]
def require(ok, message):
    if not ok:
        raise ValueError(message)

def verify_proof(p, sha, digest):
    expect = dict(source=sha, apkSha256=digest, abi='x86_64', version='0.3.0-rc.2',
                  commit='3c8592f5417a5cb74e52832ac656260f3a3b58ee', nodeVersion='24.24.0',
                  versionName='0.15.0-preview-cua-avd93', versionCode=93, managedAndroidFlag=True,
                  stage='apk-not-device-tested')
    require(all(p.get(k) == v for k,v in expect.items()), 'wrong isolated candidate proof')
    require(p['engine']['androidCua']['mode']=='managed-rc2' and p['engine']['androidCua']['screenId']=='virtual-1'
            and p['engine']['androidCua']['traceTimings'] is False
            and len(p['engine']['androidCua']['profiles'])==2, 'wrong managed profile proof')

def main():
    sha=os.environ['GITHUB_SHA']
    require(os.environ['GITHUB_REPOSITORY']=='kelai141/dsh-mobile-apk'
            and os.environ['GITHUB_REF']=='refs/heads/native/cua93-avd-validation'
            and os.environ['GITHUB_EVENT_NAME']=='push' and re.fullmatch('[a-f0-9]{40}',sha)
            and subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip()==sha,'wrong isolated source')
    verify_artifact(sha,os.environ['GITHUB_RUN_ID'])

def verify_artifact(sha,run_id):
    folder=ROOT/'.deploy-tmp/avd'
    source=folder/'input'
    files=['dsh-mobile-apk-v0.15.0-preview-cua-avd93-x86_64.apk','rc1-proof.json','SHA256SUMS']
    require(sorted(p.name for p in source.iterdir())==sorted(files),'unexpected artifact contents')
    apk=source/files[0]
    with apk.open('rb') as f:digest=hashlib.file_digest(f,'sha256').hexdigest()
    require((source/'SHA256SUMS').read_text()==f'{digest}  {files[0]}\n','APK hash mismatch')
    proof=json.loads((source/'rc1-proof.json').read_text())
    verify_proof(proof,sha,digest)
    check_runtime=runpy.run_path(str(ROOT/'scripts/candidate-avd/verify.py'))['check_runtime']
    check_runtime(apk,'0.3.0-rc.2')
    verifier=runpy.run_path(str(ROOT/'scripts/source-build/verify-rc1-apk.py'))
    verifier['check_managed_manifest'](subprocess.check_output(['aapt2','dump','xmltree','--file','AndroidManifest.xml',str(apk)],text=True))
    verifier['check_manifest'](subprocess.check_output(['aapt2','dump','badging',str(apk)],text=True),cua_avd=True)
    shutil.copyfile(apk,folder/'candidate.apk')
    evidence=folder/'evidence';evidence.mkdir(exist_ok=False)
    (evidence/'identity.json').write_text(json.dumps(dict(commit=sha,abi='x86_64',apkSha256=digest,
        version='0.3.0-rc.2',versionCode=93,versionName='0.15.0-preview-cua-avd93',workflowRun=run_id)))
    print('Verified same-run x86_64 managed AVD APK SHA256 and embedded runtime:',digest)
if __name__=='__main__':main()
