// Run only against the isolated output of prepare-harness-rc1.mjs, before tsc.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

const read = file => readFileSync(file, 'utf8')
const json = file => JSON.parse(read(file))
export const version = json(join(import.meta.dirname, 'package.json')).peerDependencies['@deepseek-ai/dsh-cua']
export const commit = 'a27af8b2726eccfcbdbffc1c79b5100248bb81bc'

export function stage(out, screenId, traceTimings = false, managed = false) {
  assert(typeof traceTimings === 'boolean', 'Android CUA: invalid timing flag')
  const root = realpathSync(out)
  assert(/^virtual-[1-9]\d{0,19}$/.test(screenId) && BigInt(screenId.slice(8)) <= 0xffffffffffffffffn,
    'Android CUA: expected --screen virtual-N')
  assert(root !== resolve(import.meta.dirname, '../../..'), 'Refusing to overwrite source checkout')
  const input = json(join(root, '.deploy-tmp/rc1-inputs.json'))
  const contract = json(join(root, 'scripts/contract.json'))
  assert(input.stage === 'inputs-only' && input.version === version && input.commit === commit &&
    contract.baseline === version && contract.upstream.commit === commit, 'Android CUA: wrong Harness stage')
  const plugin = join(root, 'plugins/dsh-android-phone-control')
  const profile = join(root, 'scripts/profile-web.cordis.patch.yml')
  const source = join(plugin, 'src/index.ts')
  const compiler = join(plugin, 'tsconfig.json')
  const manifest = join(plugin, 'package.json')
  assert(typeof managed === 'boolean' && (!managed || !traceTimings), 'Android CUA: invalid managed mode')
  const pkg = json(manifest)
  const tsconfig = json(compiler)
  const base = read(profile).replaceAll('\r\n', '\n')
  const anchor = "    - id: android-phone-control\n      name: '@dsh-android/dsh-android-phone-control'\n"
  assert(base.split(anchor).length === 2 && !/id: (ui-cua|cua-runtime)|androidCuaProfile:/.test(base),
    'Android CUA: ambiguous or already staged profile')
  // Preserve every downstream execution-map line in both timing modes.
  const slot = /      # BEGIN RC2 CUA\n(?:      # [^\n]+\n){2}      # END RC2 CUA\n/g
  const slots = [...base.matchAll(slot)]
  assert(slots.length === 1 && slots[0].index === base.indexOf(anchor) + anchor.length,
    'Android CUA: expected one config slot under android-phone-control')
  assert(pkg.main === 'lib/index.js' && pkg.exports?.['.'] === './lib/index.js', 'Android CUA: unexpected legacy plugin entry')
  assert(!existsSync(join(plugin, 'lib/index.js')) && read(source).includes('registerPhoneControlTools'),
    'Android CUA: stage before plugin compilation, on fresh inputs')
  const runtime = ['index.mjs', 'virtual.mjs'].map(name => {
    const checked = read(join(import.meta.dirname, name))
    assert.equal(read(join(plugin, 'cua-rc2', name)), checked, 'Android CUA: source mismatch')
    return checked
  })
  // This disposable profile resolves a different Cordis entry, but still
  // compiles the legacy source for independent schema, source and regression gates.
  // The legacy apply is unreachable from either package entry lookup.
  tsconfig.compilerOptions.allowJs = true
  writeFileSync(join(plugin, 'src/android-cua.mjs'), runtime[0].replace('../lib/native-bridge.js', './native-bridge.js'), { flag: 'wx' })
  writeFileSync(join(plugin, 'src/virtual.mjs'), runtime[1], { flag: 'wx' })
  if (managed) {
    const checked = read(join(import.meta.dirname, 'production.mjs'))
    assert.equal(read(join(plugin, 'cua-rc2', 'production.mjs')), checked, 'Android CUA: source mismatch')
    writeFileSync(join(plugin, 'src/android-cua-production.mjs'),
      checked.replaceAll('./index.mjs', './android-cua.mjs').replaceAll('../lib/native-bridge.js', './native-bridge.js'), { flag: 'wx' })
  }
  writeFileSync(compiler, JSON.stringify(tsconfig, null, 2) + '\n')
  pkg.main = managed ? 'lib/android-cua-production.mjs' : 'lib/android-cua.mjs'
  pkg.exports['.'] = './' + pkg.main
  writeFileSync(manifest, JSON.stringify(pkg, null, 2) + '\n')
  writeFileSync(profile, base.replace(slot,
    '      config:\n        androidCuaProfile: ' + (managed ? 'managed-rc2' : 'virtual-rc2') + '\n        screenId: ' + screenId + '\n' + (traceTimings ? '        traceTimings: true\n' : '\n')) +
    '\n# The composite owns activation and the exclusive registry. No desktop providers.\n' +
    '- id: ui-cua\n  disabled: true\n- id: cua-runtime\n  disabled: true\n')
  return profile
}

// Harness captures ToolStep before dispatching agent/pre-step. The managed-only
// snapshot seam makes the actual capture wait for the current host lifecycle.
export const managedCaptureAnchor = 'const toolStep = ToolStep.capture(this.loopCtx.tools, this);'
export const managedCaptureRefresh = 'const androidCuaReady = await this.loopCtx.get("androidCuaBeforeToolCapture")?.refresh();'
const managedCaptureFiltered = 'const toolStep = ToolStep.capture(androidCuaReady === false ? { getAll: agent => this.loopCtx.tools.getAll(agent).filter(tool => tool.name !== "cua") } : this.loopCtx.tools, this);'
const managedCaptureMarker = '// dsh-mobile managed CUA before tool capture (0.4.0-rc.1)'
const managedCaptureBlock = [managedCaptureMarker, managedCaptureRefresh, 'signal.throwIfAborted();', managedCaptureFiltered].join('\n\t\t')

export function patchManagedAgentLoopSource(code) {
  const captured = code.includes(managedCaptureMarker) ? managedCaptureFiltered : managedCaptureAnchor
  assert(code.split(captured).length === 2, 'Managed CUA: unexpected upstream tool capture anchor')
  const before = code.indexOf('async preStep(target, position) {')
  const capture = code.indexOf(captured)
  const assembly = code.indexOf('const assembly = await this.loopCtx.systemPrompt.assemble(', capture)
  const hook = code.indexOf('this.dispatch.waterfall("agent/pre-step"', capture)
  assert(before >= 0 && before < capture && capture < assembly && assembly < hook, 'Managed CUA: upstream loop changed')
  if (code.includes(managedCaptureMarker)) {
    assert(code.split(managedCaptureMarker).length === 2 && code.split(managedCaptureBlock).length === 2 && code.split(managedCaptureRefresh).length === 2, 'Managed CUA: partial capture patch')
    return code
  }
  assert(!code.includes(managedCaptureRefresh), 'Managed CUA: ambiguous capture hook')
  return code.replace(managedCaptureAnchor, managedCaptureBlock)
}

export function patchManagedAgentLoop(root) {
  const dir = join(root, 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-agent-loop')
  const pkg = json(join(dir, 'package.json'))
  assert(pkg.name === '@deepseek-ai/dsh-agent-loop' && pkg.version === version, 'Managed CUA: expected exact Harness agent-loop')
  const path = join(dir, 'lib/index.js')
  const entry = relative(realpathSync(root), realpathSync(path))
  assert(entry && !isAbsolute(entry) && entry !== '..' && !entry.startsWith('..' + sep),
    'Managed CUA: loop escaped snapshot tree')
  const source = read(path)
  const patched = patchManagedAgentLoopSource(source)
  if (patched !== source) writeFileSync(path, patched)
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, screen: { type: 'string' }, 'trace-timings': { type: 'boolean' }, managed: { type: 'boolean' } } })
  console.log('Staged isolated Android CUA profile:', stage(values.out, values.screen, values['trace-timings'], values.managed))
}
