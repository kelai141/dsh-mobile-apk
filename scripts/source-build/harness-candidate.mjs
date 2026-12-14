import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
export const rc1 = read(join(import.meta.dirname, 'harness-rc1.json'))
export const rc2 = read(join(import.meta.dirname, 'harness-rc2.json'))

// Share the reviewed Node bases, patch, licenses and dependency overrides.
// Never infer a version from a floating tag, installed package or newest release.
export function candidateLock(version) {
  if (version === rc1.version) return structuredClone(rc1)
  assert.equal(version, rc2.version, 'unsupported candidate version')
  const lock = structuredClone({ ...rc1, ...rc2 })
  lock.stale['@deepseek-ai/dsh-cua-bundle'] = '0.3.0-rc.1'
  lock.slots.upsert.push({
    slot: 'plugins.item.control', kind: 'keyed', scope: 'root',
    file: 'upstream/packages/client/ui-plugin-manager/src/client/slot-contract.ts',
  })
  lock.slots.sha256 = rc2.slotsSha256
  return lock
}

// Only in the temporary checkout. Keep the development compiler, dependency
// graph and RC1/production manifests untouched. Reject drift rather than
// regenerating any lockfile with npm.
export function stageCandidatePeers(root, gaps, repos) {
  const oldRange = '0.2.2-rc.3 || ' + rc1.version
  const next = '0.2.2-rc.3 || ' + rc2.version
  const changes = []
  for (const repo of [...repos, 'plugins/dsh-session-delete']) {
    const path = join(root, repo, 'package.json')
    const lockPath = join(root, repo, 'package-lock.json')
    const manifest = read(path)
    const lock = read(lockPath)
    const gap = gaps.find(g => g.repo === repo)
    const peers = manifest.peerDependencies
    assert.deepEqual(lock.packages[''].peerDependencies, peers, 'peer lock drift: ' + repo)
    for (const [name, range] of Object.entries(peers)) {
      if (!/^@deepseek-ai\/dsh(?:-|$)/.test(name)) continue
      assert.equal(range, oldRange, 'unexpected DSH peers: ' + repo)
      if (repo === 'plugins/dsh-session-delete' && name === '@deepseek-ai/dsh') {
        assert.equal(manifest.peerDependenciesMeta[name]?.optional, true)
        peers[name] = lock.packages[''].peerDependencies[name] = next
        continue
      }
      const key = 'peerDependencies:' + name + '@'
      const index = gap.accepted.indexOf(key + oldRange)
      assert(index >= 0, 'unreviewed peer: ' + repo + ' ' + name)
      gap.accepted[index] = key + next
      peers[name] = lock.packages[''].peerDependencies[name] = next
    }
    for (const [key, record] of Object.entries(lock.packages)) {
      if (!key.startsWith('../')) continue
      for (const [name, range] of Object.entries(record.peerDependencies ?? {})) {
        if (name.startsWith('@deepseek-ai/dsh-') && range === oldRange) record.peerDependencies[name] = next
      }
    }
    changes.push([path, manifest], [lockPath, lock])
  }
  for (const [path, value] of changes) writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
}
