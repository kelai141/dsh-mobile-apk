// Separate RC2 profile only. No desktop bundle or legacy tool registration.
import { AsyncLocalStorage } from 'node:async_hooks'
import { Config, CuaConfig, apply as activate, installCua } from '@deepseek-ai/dsh-cua'
import { createPhoneControlBridge } from '../lib/native-bridge.js'
import { channel, startup } from './virtual.mjs'

export const name = 'dsh-android-cua-virtual'
export const inject = ['agents', 'computerUse', 'tools', 'systemPrompt', 'sessions', 'sandboxPolicy']

export function apply(ctx, { screenId }) {
  installVirtualProvider(ctx, screenId, createPhoneControlBridge(ctx))
}

export function installVirtualProvider(ctx, screenId, bridge) {
  if (typeof screenId !== 'string' || !/^virtual-[1-9]\d{0,19}$/.test(screenId) ||
      BigInt(screenId.slice(8)) > 0xffffffffffffffffn) throw Error('An explicit virtual display is required')
  if (ctx.get('cuaAccess') || ctx.get('cuaEnabled') !== undefined) throw Error('Conflicting CUA provider')
  const active = new AsyncLocalStorage()
  // RC2 createChannel receives a subprocess owner, not the agent. Scope the
  // agent and session to the awaited host execution, never to JSONL arguments.
  const settings = Config({ enabled: true, blockSystemInput: true })
  activate(ctx, settings)
  const enabled = () => settings.enabled.get() === true && ctx.get('cuaEnabled') === true &&
    ctx.get('cuaAccess') != null
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'cua') return next()
    if (!enabled() || !exec.agent?.session || ctx.agents.get(exec.agent.id) !== exec.agent) {
      throw Error('Android CUA runtime unavailable')
    }
    const current = { agent: exec.agent, session: exec.agent.session, signal: exec.signal, open: true }
    try { return await active.run(current, next) } finally { current.open = false }
  })
  installCua(ctx, CuaConfig({ agentPreset: false, blockSystemInput: true, offerSkill: false }), {
    helperPath: 'android:private-native-control',
    capabilities: startup,
    getGuidance: () => 'Android virtual display only. Call getCapabilities, getApp("' + screenId +
      '"), listWindows, then getState on that window. Use a fresh element for each invoke or setValue. No coordinates or screenshots.',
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
