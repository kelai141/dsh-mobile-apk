import { execFileSync } from 'node:child_process'
import { createHash as hashOf } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Real archive for both snapshot fingerprint and runtime decoder self-tests.
export function writeFactoryFixture(assetsDir, overridePatchSha) {
  const tarPath = join(assetsDir, 'snapshot.tar.xz')
  const pyGen = String.raw`import hashlib,io,json,lzma,sys,tarfile
out=sys.argv[1]
patch_bytes=b'// patch\nconsole.log("ok")\n'
pkg=json.dumps({'name':'@dsh-android/sample','version':'1.0.0','dsh':{'bundle':{'patch':'patch.js'}}}).encode()
profile=json.dumps({'dsh':{'profile':{'bundles':['@dsh-android/sample']}}}).encode()
files={
  'home/.dsh/profiles/web/package.json': profile,
  'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@dsh-android/sample/package.json': pkg,
  'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@dsh-android/sample/patch.js': patch_bytes,
}
with lzma.open(out,'wb') as xz:
  with tarfile.open(fileobj=xz,mode='w:') as tf:
    for name,data in files.items():
      info=tarfile.TarInfo(name); info.size=len(data)
      tf.addfile(info,io.BytesIO(data))
d=hashlib.sha256(); d.update(b'DSHBNDL1')
rel=b'patch.js'; d.update(len(rel).to_bytes(4,'big')); d.update(rel)
d.update(len(patch_bytes).to_bytes(8,'big')); d.update(patch_bytes)
print(d.hexdigest())`
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const res = execFileSync(python, ['-c', pyGen, tarPath], { encoding: 'utf8' }).trim()
  const tarSha = hashOf('sha256').update(readFileSync(tarPath)).digest('hex')
  writeFileSync(join(assetsDir, 'snapshot.sha256'), tarSha + '\n')
  writeFileSync(join(assetsDir, 'plugin-hard-manifest.json'), JSON.stringify({
    schema: 2,
    complete: true,
    fingerprint: tarSha,
    entries: [{ id: 'a@1.0.0', name: '@dsh-android/a' }],
    profileEntries: [{ id: 'a@1.0.0', name: '@dsh-android/a' }],
    factoryBundles: [{ name: '@dsh-android/sample', version: '1.0.0', patchSha256: overridePatchSha ?? res }],
    names: ['@dsh-android/a'],
  }))
}
