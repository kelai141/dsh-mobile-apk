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
  return control.refresh(true)
}

// Reconcile serialized status snapshots. A lease is invalidated synchronously,
// before any asynchronous provider disposal or subsequent installation. New
// calls use fresh channels, not the previous provider's handles or prior input.
export function supervise(ctx, readStatus, install, pollMs = 1500, now = () => performance.now()) {
  let current = null, pending = null, retiring = null, disposed = false, blocked = false
  let flight = null, retryAt = 0, failures = 0, retireDeadline = 0
  const CAPTURE_BUDGET_MS = 1100  // The private status client's request deadline is 1000 ms.
  const unavailable = () => {
    failures = Math.min(failures + 1, 3)
    retryAt = now() + Math.min(5000, 1500 * 2 ** (failures - 1))
  }
  // Concurrent callers share only an in-flight observation, never a positive
  // cached authorization. A responsive trusted negative (null) is re-read
  // next step; transport/protocol failure (undefined) briefly backs off.
  const probe = () => {
    if (flight) return flight
    if (disposed || now() < retryAt) return Promise.resolve(undefined)
    flight = Promise.resolve().then(() => readStatus()).catch(() => undefined)
      .then(revision => {
        if (revision === undefined) unavailable()
        else { failures = 0; retryAt = 0 }
        return revision
      }).finally(() => { flight = null })
    return flight
  }
  const close = () => {
    const old = current
    if (!old) return retiring
    current = null
    // Invalidate before touching async Cordis lifecycle; no stale action or
    // delivery is accepted. The next provider cannot install until disposal.
    old.active = false
    retireDeadline = performance.now() + 20
    retiring = Promise.resolve().then(() => old.fiber?.dispose()).catch(error => {
      blocked = true
      ctx.logger.warn('Android CUA cleanup failed: %s', error.message)
    }).finally(() => { retiring = null })
    return retiring
  }
  const reconcile = async work => {
    let revision = await probe()
    work.samples++
    if (disposed || blocked || work.cancelled || (current?.active && current.revision === revision)) return
    if (current) {
      const drain = close()
      // A negative observation needs no replacement or cleanup wait.
      if (typeof revision !== 'string') return
      await drain
      // Only re-read before replacing a provider: the pre-drain positive
      // observation is demonstrably too old to publish another provider.
      if (disposed || blocked || work.cancelled) return
      revision = await probe()
      work.samples++
    }
    if (disposed || blocked || work.cancelled || retiring || typeof revision !== 'string') return
    const lease = { revision, active: true, fiber: null,
      async check(signal) {
        if (!this.active || disposed || signal?.aborted) return false
        const now = await probe()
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
      close()
      throw error
    }
  }
  const refresh = (initial = false) => {
    if (disposed || blocked || retiring) return Promise.resolve()
    if (!pending) {
      const work = { initial, samples: 0, cancelled: false, promise: null }
      pending = work
      work.promise = reconcile(work).catch(error => ctx.logger.warn('Android CUA unavailable: %s', error.message))
        .finally(() => { if (pending === work) pending = null })
    }
    return pending.promise
  }
  const observe = () => { void refresh() }
  // The same total deadline covers a joining caller, a required re-read and
  // any slow official provider lifecycle. Once retiring, other chats proceed.
  async function until(task, deadline) {
    let timeout
    try {
      return await Promise.race([task.then(() => true), new Promise(resolve => {
        timeout = setTimeout(() => resolve(false), Math.max(0, deadline - performance.now()))
      })])
    } finally { clearTimeout(timeout) }
  }
  const fresh = async () => {
    if (disposed || blocked) return false
    // Once a transport failure is known, only the idle observer retries; even
    // a due, still-pending retry cannot delay an unrelated conversation.
    if (failures !== 0) { close(); return false }
    const deadline = performance.now() + CAPTURE_BUDGET_MS
    // Let an ordinary synchronous withdrawal settle its microtasks. Give the
    // whole retirement (not each caller) at most 20 ms; a slow drain never
    // delays subsequent ordinary steps.
    if (retiring) {
      if (performance.now() < retireDeadline) await until(retiring, retireDeadline)
      if (retiring || disposed || blocked) return false
    }
    const previous = pending, samples = previous?.samples
    let done = await until(refresh(), deadline)
    // If a joining caller actually arrived after the last observation of that
    // still-running lifecycle, it needs one current sample. A still-pending
    // observation can be shared and avoids a second full socket deadline. The
    // startup observation predates the first live capture, so a trusted startup
    // result is refreshed within the same overall deadline, never on failure.
    if (done && previous && failures === 0 && (previous.initial || (samples !== 0 && previous.samples === samples)) && !retiring && !disposed)
      done = await until(refresh(), deadline)
    if (!done) {
      if (pending) pending.cancelled = true
      unavailable()
      close()
    }
    // During slow setup or disposal do not capture the stale raw declaration.
    return done && !disposed && !blocked && !retiring && current?.active === true
  }
  ctx.on('agent/created', fresh)
  const timer = setInterval(observe, pollMs)
  timer.unref?.()
  ctx.effect(() => () => {
    disposed = true
    clearInterval(timer)
    if (current) current.active = false
    // Full shutdown owns resources; unlike ordinary capture, it drains them.
    return Promise.resolve(pending?.promise).catch(() => {}).then(() => close() ?? retiring)
  }, 'Android phone-control supervisor')
  return { refresh, fresh }
}
