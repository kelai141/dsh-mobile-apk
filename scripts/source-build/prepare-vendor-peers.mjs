// Candidate and production consume exactly the same reviewed vendor manifests.
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readHarnessIdentity } from './harness-identity.mjs'

import { candidateFramework, candidates } from './harness-candidate.mjs'

const packages = [
  ['dshmarketplace-plugin', '0.1.7', ['native-command', 'tools']],
  ['dsh-plugin-subscriptions', '0.9.12', ['attachment', 'home-paths', 'llm', 'tools', 'web']],
]

function peers(pkg, names, version) {
  const result = Object.fromEntries(names.map(name => ['@deepseek-ai/dsh-' + name, version]))
  if (pkg === 'dsh-plugin-subscriptions') {
    const framework = candidateFramework(version)
    result['@deepseek-ai/cordis'] = framework.cordis
    result['@deepseek-ai/schemastery'] = framework.schemastery
    result.undici = '>=8.11.2'
  }
  return result
}

export function prepareVendorPeers(candidateRoot) {
  const root = realpathSync(candidateRoot)
  const { contract } = readHarnessIdentity(join(root, 'scripts/contract.json'))
  const { baseline, upstream, cordis, schemastery } = contract
  const pin = candidates.find(candidate => candidate.version === baseline)
  if (!pin) throw new Error('vendor preparation requires the exact staged DSH contract')
  const { version: target, commit } = pin
  const framework = candidateFramework(target)
  const deltas = contract.runtimeCompat.metadataDeltas.filter(d => d.pkg === 'dshmarketplace-plugin')
  if (baseline !== target || upstream.rootVersion !== target || upstream.commit !== commit ||
      upstream.tag !== 'dsh-v' + target || cordis !== framework.cordis || schemastery !== framework.schemastery ||
      deltas.length !== 1 || deltas[0].targetSourceCommit !== commit ||
      !isDeepStrictEqual(deltas[0].fields, packages[0][2].map(name => ({
        section: 'peerDependencies', name: '@deepseek-ai/dsh-' + name, from: '^0.1.0-rc.6', to: target,
      })))) throw new Error('vendor preparation requires the exact staged DSH ' + target + ' contract and marketplace delta')

  for (const [name, version, names] of packages) {
    const path = join(root, 'vendor', name, 'package.json')
    if (realpathSync(path) !== path) throw new Error('linked vendor manifest: ' + name)
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    if (manifest.name !== name || manifest.version !== version || manifest.engines?.dsh !== undefined) {
      throw new Error('unexpected vendor identity or DSH engine: ' + name)
    }
    if (!isDeepStrictEqual(manifest.peerDependencies, peers(name, names, target))) {
      throw new Error('unexpected vendor peer set: ' + name)
    }
  }
  return []
}
