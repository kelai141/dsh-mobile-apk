// Separate RC2 profile only. No desktop bundle or legacy tool registration.
import { performance } from 'node:perf_hooks'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { ComputerUseRegistry } from '@deepseek-ai/dsh-computer-use'
import { Config, CuaConfig, apply as activate, installCua } from '@deepseek-ai/dsh-cua'
import { createPhoneControlBridge } from '../lib/native-bridge.js'
import { channel, startup } from './virtual.mjs'

export const name = 'dsh-android-cua-virtual'
export const inject = ['agents', 'tools', 'systemPrompt', 'sessions', 'sandboxPolicy']

export function apply(ctx, config) {
  if (config?.androidCuaProfile !== 'virtual-rc2') throw Error('Android CUA: missing isolated virtual-rc2 profile')
  checkOfficialVersions()
  installRegistry(ctx)
  installVirtualProvider(ctx, config.screenId, createPhoneControlBridge(ctx), config.traceTimings === true)
  if (ctx.computerUse?.providerName !== 'dsh-cua') throw Error('Android CUA: official provider missing')
}

export function checkOfficialVersions() {
  const require = createRequire(import.meta.url)
  for (const pkg of ['@deepseek-ai/dsh-cua', '@deepseek-ai/dsh-computer-use']) {
    if (require(pkg + '/package.json').version !== '0.3.0-rc.2') throw Error('Android CUA: wrong version of ' + pkg)
  }
}

export function installRegistry(ctx) {
  if (ctx.get('cuaEnabled') !== undefined || ctx.get('cuaAccess')) throw Error('Conflicting CUA provider')
  if (ctx.get('computerUse') !== undefined) throw Error('Android CUA: conflicting provider registry')
  new ComputerUseRegistry(ctx)
}

export function installVirtualProvider(ctx, screenId, bridge, traceTimings = false, lifecycle) {
  if (typeof screenId !== 'string' || !/^virtual-[1-9]\d{0,19}$/.test(screenId) ||
      BigInt(screenId.slice(8)) > 0xffffffffffffffffn) throw Error('An explicit virtual display is required')
  if (ctx.get('cuaAccess') || ctx.get('cuaEnabled') !== undefined) throw Error('Conflicting CUA provider')
  const active = new AsyncLocalStorage()
  // RC2 createChannel receives a subprocess owner, not the agent. Scope the
  // agent and session to the awaited host execution, never to JSONL arguments.
  const settings = Config({ enabled: true, blockSystemInput: true })
  activate(ctx, settings)
  const enabled = () => (!lifecycle || lifecycle.active) && settings.enabled.get() === true && ctx.cuaEnabled === true &&
    ctx.cuaAccess != null && ctx.computerUse?.providerName === 'dsh-cua'
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'cua') return next()
    const started = performance.now()
    const traceId = traceTimings ? randomUUID() : null
    const trace = traceId ? (phase, from, nativeCallId) => {
      console.info('DSH_CUA_TIMING ' + JSON.stringify({
        testId: traceId, phase, atMs: performance.timeOrigin + performance.now(), ms: Math.max(0, performance.now() - from),
        ...(nativeCallId ? { nativeCallId } : {}),
      }))
    } : null
    if (!enabled() || !exec.agent?.session || ctx.agents.get(exec.agent.id) !== exec.agent) {
      throw Error('Android CUA runtime unavailable')
    }
    if (lifecycle && !await lifecycle.check(exec.signal)) throw Error('Android phone control is off or changed; no operation dispatched')
    if (!enabled() || ctx.agents.get(exec.agent.id) !== exec.agent) throw Error('Android CUA runtime unavailable')
    trace?.('tool-entry-authorization', started)
    const current = { agent: exec.agent, session: exec.agent.session, signal: exec.signal, open: true, trace,
      ...(lifecycle ? { verifyDelivery: signal => lifecycle.check(signal) } : {}) }
    try {
      const result = await active.run(current, next)
      if (lifecycle && !await lifecycle.check(exec.signal))
        throw Error('Android phone control changed. Result withheld; operation may have run. Do not retry.')
      return result
    } finally {
      current.open = false
      trace?.('tool-return', started)
    }
  })
  installCua(ctx, CuaConfig({ agentPreset: false, blockSystemInput: true, offerSkill: false }), {
    helperPath: 'android:private-native-control',
    capabilities: startup,
    getGuidance: mode => 'Android virtual display only. Call getCapabilities, getApp("' + screenId +
      '"), listWindows, then getState on that window. Use a fresh element for each invoke or setValue. ' +
      (mode === 'raw'
        ? 'When screenRecording is true, call screenshot with appHandle and windowId.'
        : 'When screenRecording is true, call getScreenshot() on that window.') +
      ' No coordinate input.',
    createChannel: () => channel(screenId, bridge, () => {
      const call = active.getStore()
      if (!enabled() || !call?.open || call.agent.session !== call.session ||
          ctx.agents.get(call.agent.id) !== call.agent) throw Error('Missing trusted Android CUA execution')
      return call
    }),
    permissionParameters() { throw Error('Android grants are managed by the Android host') },
  })
  if (!enabled()) throw Error('Official CUA provider did not initialize')
}
