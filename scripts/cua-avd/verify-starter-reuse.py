"""Use the verified immutable x86 APK from the failed first-window run; diagnostics only."""
import hashlib,json,os,subprocess,zipfile
from verify import ROOT,require,verify_artifact
SOURCE='d556360a4c1afb545e7e44e8906a14386d596f7a'
PRODUCT='411d1f320363d206b76e3c73da2963c901b30da3'
PRODUCT_TREE='04c9459867524b6f7ca89f73056b6fe62df4861f'
RUN_ID='51627633118'
ARTIFACT=17786507710
ZIP_SHA='05388ccefe7814a26a5fdc3a55872dff6401e345f8ea6483b274d6e8366d884e'
APK_SHA='b42ed193e7b8c1967751cf178eec0bdeec5072ac9e9f44ac166d1df805a7bf15'
MARKER='ci/candidates/rc2-x86-managed-avd-starter-diagnostic.request'
ALLOWED={MARKER,'.github/workflows/cua-managed-starter-diagnostic.yml','scripts/cua-avd/verify-starter-reuse.py','scripts/cua-avd/provider.mjs','scripts/cua-avd/run.mjs'}
def git(*a):return subprocess.check_output(['git',*a],cwd=ROOT,text=True).strip()
head=os.environ['GITHUB_SHA'];before=os.environ['BEFORE']
require(os.environ['GITHUB_REPOSITORY']=='kelai141/dsh-mobile-apk' and os.environ['GITHUB_REF']=='refs/heads/native/cua93-avd-validation' and os.environ['GITHUB_EVENT_NAME']=='push' and git('rev-parse','HEAD')==head,'wrong isolated branch')
require(git('rev-parse',head+'^')==before and git('diff','--no-renames','--name-only',before,head)==MARKER and git('diff','--no-renames','--diff-filter=A','--name-only',before,head)==MARKER and not git('log','--first-parent','-1','--format=%H',before,'--',MARKER) and subprocess.check_output(['git','show',head+':'+MARKER],cwd=ROOT)==b'rc2-x86_64-managed-avd93-starter-diagnostic\n','invalid one-shot diagnostic')
require(git('rev-parse',PRODUCT+'^{tree}')==PRODUCT_TREE,'wrong exact product')
for a,b in ((PRODUCT,SOURCE),(SOURCE,head)):subprocess.run(['git','merge-base','--is-ancestor',a,b],cwd=ROOT,check=True)
require(set(git('diff','--no-renames','--name-only',SOURCE,head).splitlines())==ALLOWED,'diagnostic altered product')
folder=ROOT/'.deploy-tmp/avd'
meta=json.loads((folder/'artifact.json').read_text());require(meta.get('id')==ARTIFACT and meta.get('name')=='dsh-mobile-apk-x86_64-cua-avd93' and meta.get('expired') is False and meta.get('digest')=='sha256:'+ZIP_SHA and str(meta.get('workflow_run',{}).get('id'))==RUN_ID and meta.get('workflow_run',{}).get('head_sha')==SOURCE,'wrong immutable artifact')
arch=folder/'source.zip'
with arch.open('rb') as f:require(hashlib.file_digest(f,'sha256').hexdigest()==ZIP_SHA,'wrong ZIP')
input_dir=folder/'input';input_dir.mkdir(exist_ok=False)
with zipfile.ZipFile(arch) as z:
    require(len(z.namelist())==3 and set(z.namelist())=={'dsh-mobile-apk-v0.15.0-preview-cua-avd93-x86_64.apk','rc1-proof.json','SHA256SUMS'},'unexpected contents')
    z.extractall(input_dir)
verify_artifact(SOURCE,RUN_ID)
p=folder/'evidence/identity.json';id=json.loads(p.read_text());require(id.get('apkSha256')==APK_SHA,'APK changed');id.update(diagnosticRun=os.environ['GITHUB_RUN_ID'],diagnosticSource=head,productTree=PRODUCT_TREE,artifactId=ARTIFACT,sourceZipSha256=ZIP_SHA);p.write_text(json.dumps(id))
