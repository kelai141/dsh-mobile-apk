import { useSyncExternalStore } from 'react'
import { fetchStatus, installJobStatus, type InstallJob, type LinuxStatus } from './transport.ts'

const listeners = new Set<() => void>()
let snapshot: InstallJob | undefined
let serialized: string | undefined
let timer: number | undefined
let notifyCompletion = false

let currentJob: InstallJob | undefined
let revision = 0

// A separate reinstall can supersede a failed native download. Keep the
// checkpoint intact and hide it only when both versions are unambiguous.
export function supersededFailure(job: InstallJob, status: LinuxStatus): boolean {
  const runtimeId = status.runtimeId ?? status.runtime?.runtimeId
  if (job.state !== 'failed' || !job.runtimeId || job.runtimeId !== runtimeId ||
      !status.installed || status.runtime?.healthy !== true || status.injectionActivated !== true) return false
  const release = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
  if (!job.version || !status.version || !release.test(job.version) || !release.test(status.version)) return false
  const active = status.version.split('.').map(Number)
  const target = job.version.split('.').map(Number)
  const first = active.findIndex((part, i) => part !== target[i])
  return first >= 0 && active[first]! > target[first]!
}

function publish(next: InstallJob | undefined): void {
  if (snapshot === next) return
  snapshot = next
  listeners.forEach(listener => listener())
}

export function reconcileInstallJob(status: LinuxStatus): void {
  if (currentJob?.state !== 'failed') return
  revision++
  publish(supersededFailure(currentJob, status) ? undefined : currentJob)
}

export function refreshInstallJob(): void {
  const job = installJobStatus()
  const value = JSON.stringify(job)
  if (value === serialized) return
  serialized = value
  currentJob = job
  const request = ++revision
  if (job?.state && job.state !== 'done') notifyCompletion = true
  publish(job?.state === 'done' && !notifyCompletion ? undefined : job)
  if (job?.state === 'failed' && job.version && job.runtimeId) {
    void fetchStatus().then(status => {
      if (request === revision) reconcileInstallJob(status)
    }).catch(() => { /* Keep retry available when status cannot be confirmed. */ })
  }
}

export function acknowledgeInstallJob(): void {
  const job = installJobStatus()
  if (job?.state !== 'done') return
  notifyCompletion = false
  serialized = undefined
  refreshInstallJob()
}

function poll(): void {
  window.clearTimeout(timer)
  if (!listeners.size || document.visibilityState === 'hidden') return
  refreshInstallJob()
  if (!window.androidBridge?.linuxInstallJob) return
  const active = snapshot?.state === 'queued' || snapshot?.state === 'installing'
  timer = window.setTimeout(poll, active ? 750 : 2_500)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (listeners.size === 1) {
    document.addEventListener('visibilitychange', poll)
    poll()
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      document.removeEventListener('visibilitychange', poll)
      window.clearTimeout(timer)
    }
  }
}

export function useLinuxInstallJob(): InstallJob | undefined {
  return useSyncExternalStore(subscribe, () => snapshot)
}

export function downloadPercent(job: InstallJob): number | undefined {
  const { availableBytes, totalBytes } = job
  if (availableBytes === undefined || totalBytes === undefined ||
    !Number.isSafeInteger(availableBytes) || !Number.isSafeInteger(totalBytes) ||
    availableBytes < 0 || totalBytes <= 0) return undefined
  return Math.min(100, Math.floor(availableBytes / totalBytes * 100))
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return (bytes / 1_000_000_000).toFixed(1) + ' GB'
  if (bytes >= 1_000_000) return (bytes / 1_000_000).toFixed(1) + ' MB'
  if (bytes >= 1_000) return (bytes / 1_000).toFixed(1) + ' KB'
  return bytes + ' B'
}

export function changeInstallJob(action: 'pause' | 'retry'): void {
  window.androidBridge?.linuxInstallJob?.(action, null)
  refreshInstallJob()
}
