import type {} from '../android-bridge.ts'

interface HostBootGraph {
  release?: { version?: unknown }
  entries?: readonly { id: string }[]
}

/** The host publishes its client module list and release together before client startup. */
export function getHostBootGraph(): HostBootGraph | undefined {
  return (window as Window & { __DSH_BOOT__?: HostBootGraph }).__DSH_BOOT__
}

/** Read the running Host's release identity from the boot graph it publishes. */
export function getEngineVersion(): string {
  const version = getHostBootGraph()?.release?.version
  return typeof version === 'string' ? version.trim() : ''
}

/** Read the installed Android application's version from the shell bridge. */
export function getShellVersion(): string {
  try {
    return window.androidBridge?.version?.()?.trim() ?? ''
  } catch {
    return ''
  }
}
