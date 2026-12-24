"""Restore exact verified candidate snapshot into ephemeral test-only source."""
import hashlib,json,shutil,zipfile
from verify import ROOT,require
folder=ROOT/'.deploy-tmp/avd'
identity=json.loads((folder/'evidence/identity.json').read_text())
apk=folder/'candidate.apk'
with apk.open('rb') as f:require(hashlib.file_digest(f,'sha256').hexdigest()==identity.get('apkSha256'),'candidate mismatch')
assets=ROOT/'app/src/main/assets';assets.mkdir(parents=True,exist_ok=True)
with zipfile.ZipFile(apk) as z:
    for name in ['snapshot.tar.xz','snapshot.sha256','plugin-hard-manifest.json']:
        with z.open('assets/'+name) as source,(assets/name).open('wb') as destination:shutil.copyfileobj(source,destination)
with (assets/'snapshot.tar.xz').open('rb') as f:sha=hashlib.file_digest(f,'sha256').hexdigest()
require((assets/'snapshot.sha256').read_text().strip()==sha,'same APK snapshot hash mismatch')
require(json.loads((assets/'plugin-hard-manifest.json').read_text()).get('fingerprint')==sha,'same APK hard manifest mismatch')
