// The persisted -rc2 suffix identifies the Android profile format, independent of Harness. No desktop bundle or legacy tool registration.
import { performance } from 'node:perf_hooks'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { ComputerUseRegistry } from '@deepseek-ai/dsh-computer-use'
import { Config, CuaConfig, apply as activate, installCua } from '@deepseek-ai/dsh-cua'
import { createPhoneControlBridge } from '../lib/native-bridge.js'
import { channel, startup, managedStartup } from './virtual.mjs'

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
    if (require(pkg + '/package.json').version !== '0.4.0-rc.1') throw Error('Android CUA: wrong version of ' + pkg)
  }
}

export function installRegistry(ctx) {
  if (ctx.get('cuaEnabled') !== undefined || ctx.get('cuaAccess')) throw Error('Conflicting CUA provider')
  if (ctx.get('computerUse') !== undefined) throw Error('Android CUA: conflicting provider registry')
  new ComputerUseRegistry(ctx)
}

// Bind each real tool call to the live DSH session policy. The official CUA
// runtime still owns app selection/consent and Auto review still wraps its
// normal ToolStep. Only read-only external mutations need its existing
// one-shot user approval; that decision cannot widen the session itself.
const mutation = operation => ['click','longClick','setText','global','keyEvent','swipe','scroll','launchApp','vdLaunchApp'].includes(operation)
export function createManagedCuaPermissions(ctx) {
  const revisions = new WeakMap(), inflight = new WeakMap()
  const changed = session => {
    revisions.set(session, (revisions.get(session) ?? 0) + 1)
    for (const pending of inflight.get(session) ?? []) pending.abort()
  }
  // The official permission picker writes these committed session events.
  // Cancel even a switch away and back to the same effective sandbox mode.
  ctx.on('session/event', (session, event) => {
    if (['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type))
      changed(session)
  }, { global: true })
  const read = (session) => {
    try {
      if (!session || typeof session.id !== 'string' || ctx.sessions.get(session.id) !== session) return null
      const mode = ctx.sandboxPolicy.resolve({ session }).mode
      if (!['read-only', 'workspace-write', 'danger-full-access'].includes(mode)) return null
      const approval = ctx.get('approval')?.effectivePolicy?.(session)
      return { mode, approval, revision: revisions.get(session) ?? 0 }
    } catch { return null }
  }
  return exec => {
    const agent = exec.agent, session = agent?.session, state = read(session)
    if (!state || ctx.agents.get(agent.id) !== agent) throw Error('Android CUA: trusted session permission is unavailable')
    const controller = new AbortController()
    const pending = inflight.get(session) ?? new Set()
    inflight.set(session, pending)
    pending.add(controller)
    const signal = AbortSignal.any([exec.signal, controller.signal])
    const valid = () => {
      const live = read(session)
      return !signal.aborted && agent.session === session && ctx.agents.get(agent.id) === agent &&
        live != null && live.mode === state.mode && live.approval === state.approval && live.revision === state.revision
    }
    let approved, asked = false
    const permit = operation => valid() && (state.mode !== 'read-only' || !mutation(operation) || approved === operation)
    return {
      signal, valid, permit,
      identity: JSON.stringify([state.mode, state.approval, state.revision]),
      mode: state.mode,
      async authorize(operation, nativeSignal, screenId) {
        if (!valid() || nativeSignal.aborted) return false
        // A second call in the same tool execution cannot reuse an approval.
        // permit() stays valid for the authorized call's own preflight checks.
        if (state.mode === 'read-only' && mutation(operation) && asked) return false
        if (permit(operation)) return true
        if (asked || state.mode !== 'read-only' || !mutation(operation)) return false
        asked = true
        const approval = ctx.get('approval')
        if (!approval?.request || !exec.callId) return false
        const screen = screenId === 'real' ? '真实屏幕 / real screen' : '虚拟屏幕 / virtual screen'
        let outcome
        try {
          outcome = await approval.request({
            agent, toolName: 'cua', callId: exec.callId,
            reason: operation !== 'setText' && operation !== 'click'
              ? '允许在已授权的 Android ' + screen + ' 上执行一次 ' + operation + '？Allow this one action?'
              : operation === 'click'
              ? `允许在已授权的 Android ${screen} 上单次点击吗？会话仍为只读。Allow this one click? The session remains read-only.`
              : `允许在已授权的 Android ${screen} 上单次编辑文本吗？会话仍为只读。Allow this one text edit? The session remains read-only.`,
            signal: AbortSignal.any([signal, nativeSignal]),
          })
        } catch { return false }
        if (outcome !== 'allowed-once' || nativeSignal.aborted || !valid()) return false
        approved = operation
        return permit(operation)
      },
      release() { pending.delete(controller) },
    }
  }
}

// Official Auto review and its approval phase happen before tools/execute.
// Bind the permission at the start of that real policy pipeline and use the
// official monotonic guard after interactive approval returns. We never change
// the read-only pre-execute signal or duplicate the official reviewer.
export function installManagedPermissionGate(ctx, bind) {
  const admitted = new WeakMap()
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'cua') return next()
    const permission = bind(exec)
    admitted.set(exec, permission)
    const decision = await next()
    return permission.valid() ? decision : {kind:'cancel'}
  }, {prepend:true})
  ctx.tools.guard(exec => {
    if (exec.name === 'cua' && !admitted.get(exec)?.valid())
      return 'Android CUA: the session permission changed while reviewing this call. It was not dispatched.'
  })
  ctx.on('tools/result', exec => {
    admitted.get(exec)?.release()
    admitted.delete(exec)
  })
  return exec => {
    const permission = admitted.get(exec)
    // All real upstream registry executions have an executor-generated token. A
    // dispatch from that pipeline must carry the same pre-execute authority.
    if (exec.token !== undefined && !permission?.valid())
      throw Error('Android CUA: session permission changed before dispatch')
    return permission ?? bind(exec)
  }
}

export function installVirtualProvider(ctx, screenId, bridge, traceTimings = false, lifecycle) {
  if (typeof screenId !== 'string' || !/^virtual-[1-9]\d{0,19}$/.test(screenId) ||
      BigInt(screenId.slice(8)) > 0xffffffffffffffffn) throw Error('An explicit virtual display is required')
  if (ctx.get('cuaAccess') || ctx.get('cuaEnabled') !== undefined) throw Error('Conflicting CUA provider')
  const active = new AsyncLocalStorage()
  const bindPermission = lifecycle ? installManagedPermissionGate(ctx, createManagedCuaPermissions(ctx)) : undefined
  // Upstream createChannel receives a subprocess owner, not the agent. Scope the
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
    const permission = bindPermission?.(exec)
    const originalSignal = exec.signal
    if (permission) {
      if (!permission.valid()) { permission.release(); throw Error('Android CUA: session permission changed before dispatch') }
      exec.signal = AbortSignal.any([originalSignal, permission.signal]) // only the official mutable ToolDispatchExecution field
    }
    const current = { agent: exec.agent, session: exec.agent.session, signal: exec.signal, open: true, trace, permission,
      ...(lifecycle ? { verifyDelivery: async signal => permission.valid() && await lifecycle.check(signal) } : {}) }
    try {
      const result = await active.run(current, next)
      if (lifecycle && (!permission.valid() || !await lifecycle.check(exec.signal)))
        throw Error('Android phone control or session permission changed. Result withheld; operation may have run. Do not retry.')
      return result
    } finally {
      current.open = false
      exec.signal = originalSignal
      permission?.release()
      trace?.('tool-return', started)
    }
  })
  installCua(ctx, CuaConfig({ agentPreset: false, blockSystemInput: true, offerSkill: false }), {
    helperPath: 'android:private-native-control',
    capabilities: lifecycle ? managedStartup : startup,
    getGuidance: mode => (lifecycle
      ? 'Android phone control. Call getCapabilities first. ' +
        (mode === 'raw' ? 'Check android.scope and android.screens. ' : 'Confirm which screen the user enabled in Phone Control. ') +
        'Explicitly select getApp("virtual-1") for the virtual screen or getApp("real") for the real screen only when that exact screen is intended and allowed. Each selection asks for access to all visible apps on that screen. Never switch screens to work around a refusal. '
      : 'Android virtual display only. Call getCapabilities, getApp("' + screenId + '"). ') +
      (mode === 'raw'
        ? 'Call listWindows, then getState on that window. '
        : 'Call getWindows(), then getWindow(windowId) and getAccessibilityTree() on the selected window. ') +
      'Use a fresh element for each invoke or setValue. ' +
      (lifecycle ? 'When Android typeText and paste are supported, focus an accessible non-password editor first. Both insert plain text at the current selection, including literal line breaks, without accessing the clipboard. HTML is unsupported. Never repeat an uncertain edit. ' : '') +
      (mode === 'raw'
        ? 'When screenRecording is true, call screenshot with appHandle and windowId.'
        : 'When screenRecording is true, call getScreenshot() on that window.') +
      (lifecycle && mode === 'raw' ? ' Check android capabilities for tree reading, node click, text entry and screenshot support.' : '') +
      (lifecycle ? ' An authorized local virtual display is prepared only when needed. Read-only sessions need a one-time official approval for each external action.' : '') +
      (lifecycle ? ' For a launcher app use getApp("real:com.example.app") or getApp("virtual-1:com.example.app"), which automatically invokes launchApp after authorization. Do not launch again. A bare package is accepted in single-screen scope. Selection grants screen-wide access, not app isolation. Never launch on another screen. On an empty virtual display explicitly select a package on that same virtual screen. Use pressKey home, back or recents on the real screen. Use screenshot then click at image pixels, holdMs=600 for a long press, scroll with signed deltaLinesX/Y, or drag fromX/fromY toX/toY for an Android swipe. Normalized positions are 0..999. If the tree is incomplete prefer screenshot actions. Do not replay an uncertain action.' : ' No coordinate input.'),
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
