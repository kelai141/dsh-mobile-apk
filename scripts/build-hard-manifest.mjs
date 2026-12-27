#!/usr/bin/env node
// Build exact product ownership identities from the final, injected snapshot archive.
import { spawnSync } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { dirname, resolve } from 'node:path'

const py = String.raw`import json,sys,tarfile,hashlib,posixpath,lzma
from contextlib import ExitStack
archive,scripts,abi=sys.argv[1:4]
sys.path.insert(0,scripts)
from snapshot_baseline import SnapshotBaseline
baseline=SnapshotBaseline(abi=abi or None)
# Hash the exact compressed bytes supplied to the XZ decoder, even at TAR EOF.
class SnapshotReader:
  def __init__(self, file):
    self.file=file
    self.digest=hashlib.sha256()
  def read(self, size=-1):
    chunk=self.file.read(size)
    self.digest.update(chunk)
    return chunk

names=[]
# The final compressed archive is the only source of ownership and allocation
# data. Cache common composition inputs as they pass, not the whole unpacked tar.
# Unusual patch names and cache overflow use the indexed member on demand.
with ExitStack() as stack:
  all_members={}
  cached={}
  cache_left=16*1024*1024
  source=SnapshotReader(stack.enter_context(open(archive, 'rb')))
  with lzma.open(source, 'rb') as compressed:
    with tarfile.open(fileobj=compressed, mode='r|', bufsize=256*1024) as tf:
      for item in tf:
        if item.name.startswith('/') or '..' in item.name.split('/'):
          raise ValueError('unsafe snapshot path: '+item.name)
        path=posixpath.normpath(item.name)
        if path=='.': continue
        all_members[path]=item
        cached.pop(path, None)
        if item.isfile() and item.size <= cache_left and path.endswith(('/package.json','.yml','.yaml')):
          cached[path]=tf.extractfile(item).read()
          cache_left-=item.size
        baseline.observe(path, item, tf, cached.get(path))
    # Closing before the XZ footer would miss integrity failures after TAR EOF.
    while compressed.read(1024*1024): pass
  while source.read(1024*1024): pass
  harness=baseline.finish()
  members={path:m for path,m in all_members.items() if m.isfile()}
  indexed=None
  def content(path):
    global indexed
    if path in cached: return cached[path]
    if indexed is None:
      indexed=stack.enter_context(tarfile.open(archive, mode='r:xz'))
    return indexed.extractfile(members[path]).read()

  # TAR headers and XZ lengths do not measure space occupied by many small
  # files. Include parents created implicitly by mkdirs, counting each once.
  directories={path for path,item in all_members.items() if path and item.isdir()}
  for path in all_members:
    parent=posixpath.dirname(path)
    while parent and parent not in directories:
      directories.add(parent)
      parent=posixpath.dirname(parent)
  links=sum(item.issym() or item.islnk() for item in all_members.values())
  sizes=[member.size for member in members.values()]
  storage={'entries':len(sizes)+len(directories)+links, 'dataBytes':sum(sizes), 'allocatedBytes':{}}
  for block in (1024,2048,4096,8192,16384,32768,65536):
    blocks=sum((size+block-1)//block for size in sizes)+len(directories)+links
    storage['allocatedBytes'][str(block)]=blocks*block
  yaml_targets=[
    'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-base/cordis.patch.yml',
    'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml',
    'home/.dsh/profiles/web/cordis.patch.yml',
  ]
  targets=yaml_targets+['home/.dsh/profiles/web/package.json']
  missing=[path for path in targets if path not in members]
  if missing: raise SystemExit('final snapshot lacks complete Cordis composition inputs: '+', '.join(missing))
  for path in sorted(set(yaml_targets)):
    text=content(path).decode('utf-8')
    lines=text.splitlines()
    i=0
    while i<len(lines):
      if lines[i].strip()!='- insert:': i+=1; continue
      end=i+1
      while end<len(lines) and not (lines[end].startswith('- ') or lines[end]=='-'): end+=1
      rows=[]
      for j in range(i+1,end):
        import re
        m=re.match(r'^(\s*)-\s+(id|name):\s*(.*)$',lines[j])
        if m: rows.append((j,len(m.group(1))))
      if rows:
        indent=min(w for _,w in rows)
        starts=[j for j,w in rows if w==indent]
        for k,start in enumerate(starts):
          stop=starts[k+1] if k+1<len(starts) else end
          import re
          head=re.match(r'^\s*-\s+(id|name):\s*(.*)$',lines[start])
          ident=head.group(2).strip().strip("'").strip('"') if head.group(1)=='id' else None
          module=head.group(2).strip().strip("'").strip('"') if head.group(1)=='name' else None
          for row in lines[start+1:stop]:
            m=re.match(r'^\s{'+str(indent+2)+r'}name:\s*(.*)$',row)
            if m and not module: module=m.group(1).strip().strip("'").strip('"')
          if module:
            if not ident: raise SystemExit('product insert identity has a name but no exact id: '+path+':'+str(start+1))
            names.append({'id':ident,'name':module,'source':path})
      i=end
  profile=json.loads(content('home/.dsh/profiles/web/package.json').decode('utf-8'))
  selected=profile.get('dsh',{}).get('profile',{}).get('bundles')
  if not isinstance(selected,list) or any(not isinstance(name,str) or not name for name in selected):
    raise SystemExit('final web profile has missing or invalid dsh.profile.bundles')
  if len(set(selected)) != len(selected): raise SystemExit('final web profile repeats a factory bundle name')
  bundles=[]
  install='usr/lib/node_modules/@deepseek-ai/dsh/node_modules'
  profile_modules='home/.dsh/profiles/web/node_modules'
  for name in selected:
    if name.startswith('/') or '\\' in name or '\x00' in name or '..' in name.split('/'):
      raise SystemExit('unsafe factory bundle package name: '+repr(name))
    package_path=None
    for root in (install,profile_modules):
      candidate=posixpath.join(root,name)
      manifest_path=posixpath.join(candidate,'package.json')
      if manifest_path in members:
        package_path=manifest_path
        break
      # app-boot resolves install first, then profile. If that winning location is
      # represented through an archive symlink, do not silently hash a profile copy.
      ancestors=[]
      current=candidate
      while current and current != '.':
        ancestors.append(current)
        current=posixpath.dirname(current)
      if any(path in all_members and (all_members[path].issym() or all_members[path].islnk()) for path in ancestors):
        raise SystemExit('factory bundle resolution crosses archive symlink; refusing incomplete identity source: '+name)
    if package_path is None: raise SystemExit('factory bundle package manifest missing: '+name)
    package=json.loads(content(package_path).decode('utf-8'))
    if package.get('name') != name or not isinstance(package.get('version'),str) or not package['version']:
      raise SystemExit('factory bundle package identity mismatch: '+name)
    declared=package.get('dsh',{}).get('bundle',{}).get('patch')
    patch_files=[declared] if isinstance(declared,str) else declared
    if not isinstance(patch_files,list) or not patch_files or any(not isinstance(path,str) or not path for path in patch_files):
      raise SystemExit('factory bundle has missing or invalid dsh.bundle.patch: '+name)
    patch_digest=hashlib.sha256()
    patch_digest.update(b'DSHBNDL1')
    for rel in patch_files:
      if rel.startswith('/') or '\\' in rel or '\x00' in rel or '..' in rel.split('/'):
        raise SystemExit('unsafe factory bundle patch path: '+name+':'+repr(rel))
      patch_path=posixpath.normpath(posixpath.join(posixpath.dirname(package_path),rel))
      package_root=posixpath.dirname(package_path)
      if not patch_path.startswith(package_root+'/') or patch_path not in members:
        raise SystemExit('factory bundle patch file missing or escapes package: '+name+':'+rel)
      path_bytes=rel.encode('utf-8')
      patch_bytes=content(patch_path)
      # Frame path and content lengths so multiple patch files have an unambiguous ordered digest.
      patch_digest.update(len(path_bytes).to_bytes(4,'big')); patch_digest.update(path_bytes)
      patch_digest.update(len(patch_bytes).to_bytes(8,'big')); patch_digest.update(patch_bytes)
    bundles.append({'name':name,'version':package['version'],'patchSha256':patch_digest.hexdigest()})
entries={ (row['id'],row['name']):row for row in names }
if not entries: raise SystemExit('no plugin insert identities found in final snapshot')
hard=[{'id':row['id'],'name':row['name']} for row in entries.values()]
profile=[{'id':row['id'],'name':row['name']} for row in entries.values() if row['source']=='home/.dsh/profiles/web/cordis.patch.yml']
print(json.dumps({'fingerprint':source.digest.hexdigest(),'androidNode':baseline.android_node,
                  'harness':harness,'snapshotStorage':storage,'entries':sorted(hard,key=lambda x:(x['name'],x['id'] or '')),'profileEntries':sorted(profile,key=lambda x:(x['name'],x['id'] or '')),'factoryBundles':sorted(bundles,key=lambda x:x['name'])},separators=(',',':')))`
const python = process.platform === 'win32' ? 'python' : 'python3'
// dev-fast needs the detected ABI before writing any sidecars. Share this scan
// with the CLI so it does not have to decompress the snapshot for a separate probe.
export function readHardManifest(snapshot, abi) {
  const extracted = spawnSync(python, ['-B', '-c', py, snapshot, import.meta.dirname, abi ?? ''], { encoding: 'utf8' })
  if (extracted.error) throw extracted.error
  if (extracted.status !== 0) {
    throw new Error((extracted.stderr || extracted.stdout || 'manifest extraction failed').trim())
  }
  const result = JSON.parse(extracted.stdout)
  return { schema: 2, complete: true, ...result, names: [...new Set(result.entries.map(entry => entry.name))].sort() }
}

export function writeHardManifest(output, manifest) {
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(output, JSON.stringify(manifest) + '\n', 'utf8')
  console.log(`hard manifest: ${manifest.entries.length} exact identities; snapshot=${manifest.fingerprint}`)
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { values } = parseArgs({ options: {
    snapshot: { type: 'string' }, out: { type: 'string' }, abi: { type: 'string', multiple: true },
  } })
  if (!values.snapshot || !values.out || (values.abi &&
      (values.abi.length !== 1 || !['arm64', 'x86_64'].includes(values.abi[0])))) {
    console.error('usage: build-hard-manifest.mjs --snapshot <final.tar.xz> --out <manifest.json> [--abi arm64|x86_64]')
    process.exit(2)
  }
  try {
    writeHardManifest(resolve(values.out), readHardManifest(resolve(values.snapshot), values.abi?.[0]))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
