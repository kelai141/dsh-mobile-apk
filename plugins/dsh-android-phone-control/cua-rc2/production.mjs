// Managed Android phone control. The supervisor owns no legacy or desktop tools.
import { checkOfficialVersions, inject, installRegistry, installVirtualProvider } from './index.mjs'
import { createCuaStatusReader, createPhoneControlBridge } from '../lib/native-bridge.js'
export { inject }
export const name = 'dsh-android-cua-managed'

export function apply(ctx, config) {
  if (config?.androidCuaProfile !== 'managed-rc2' || config.screenId !== 'virtual-1')
    throw Error('Android managed CUA: missing managed-rc2 profile and virtual-1 target')
  checkOfficialVersions()
  const control = supervise(ctx, createCuaStatusReader(), (child, lease) => {
    installRegistry(child)
    installVirtualProvider(child, config.screenId, createPhoneControlBridge(child, { cuaRevision: lease.revision }), false, lease)
  })
  // The candidate's pinned loop calls this before freezing its ToolStep.
  ctx.provide('androidCuaBeforeToolCapture', { refresh: control.fresh })
  // Complete the initial discovery attempt before the plugin reports ready.
  return control.refresh()
}

// Reconcile serialized status snapshots. A lease is invalidated synchronously,
// before any asynchronous provider disposal or subsequent installation. New
// calls use fresh channels, not the previous provider's handles or prior input.
export function supervise(ctx, readStatus, install, pollMs = 1500) {
  let current = null, pending = null, disposed = false
  const probe = async signal => {
    try { return await readStatus(signal) } catch { return null }
  }
  const close = async () => {
    const old = current
    current = null
    if (!old) return
    old.active = false
    await old.fiber?.dispose()
  }
  const reconcile = async () => {
    let revision = await probe()
    if (disposed || (current?.active && current.revision === revision)) return
    if (current) {
      await close()
      // Official cleanup may wait for a previously admitted action. A positive
      // read from before that wait cannot publish a provider for the next step.
      if (revision !== null && !disposed) revision = await probe()
    }
    if (disposed || revision === null) return
    const lease = { revision, active: true, fiber: null,
      async check(signal) {
        if (!this.active || disposed || signal?.aborted) return false
        const now = await probe(signal)
        if (signal?.aborted) return false
        if (now !== this.revision && this.active) {
          this.active = false
          // Never wait for cleanup inside a call that cleanup may be draining.
          queueMicrotask(observe)
        }
        return this.active && !disposed && current === this
      },
    }
    current = lease
    try {
      lease.fiber = ctx.plugin({ name: 'dsh-android-managed-cua-provider', apply(child) { install(child, lease) } })
      await lease.fiber.await()
    } catch (error) {
      await close()
      throw error
    }
  }
  const refresh = () => {
    if (disposed) return Promise.resolve()
    if (!pending) pending = reconcile().catch(error => ctx.logger.warn('Android CUA unavailable: %s', error.message)).finally(() => { pending = null })
    return pending
  }
  const observe = () => { void refresh() }
  // These hooks also reconcile an already-running session before it assembles
  // its next prompt. An idle process has at most one inexpensive probe in flight.
  // An in-flight read can predate the user's tap (including the startup
  // probe). Do not let that old/off answer decide this model step's tools.
  const fresh = async () => {
    if (pending) await pending
    await refresh()
  }
  ctx.on('agent/created', fresh)
  // Upstream agent/pre-step is deliberately too late to change this step's ToolStep.
  const timer = setInterval(observe, pollMs)
  timer.unref?.()
  ctx.effect(() => () => {
    disposed = true
    clearInterval(timer)
    if (current) current.active = false
    return Promise.resolve(pending).catch(() => {}).then(close)
  }, 'Android phone-control supervisor')
  return { refresh, fresh }
}
