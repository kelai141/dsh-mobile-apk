import type { Context } from '@deepseek-ai/cordis'
import type { PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { ReactNode } from 'react'
import { getEngineVersion, getHostBootGraph } from './release-info.ts'

// The native picker is loaded by the Android profile, outside this plugin's bundle.
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotFactoryMap {
    'directory.browser.native': { scope: 'root'; props: DirectoryFlowOwnerProps; inject: { pick: () => Promise<string | null> } }
  }
}

interface DirectoryAccess {
  whenAccess(action: 'directoryPicker/pick', install: () => Iterable<() => void>): () => void
}

function NativeDirectoryOutlet({
  open, busy, onPicked, onCancel, onError, renderFactorySlot,
}: DirectoryFlowOwnerProps & PropsRenderFactories): ReactNode {
  return renderFactorySlot('directory.browser.native', { open, busy, onPicked, onCancel, onError }, { fallback: null })
}

// Each owner declares its slot independently. Yield the disposers so a revoked
// grant also withdraws registrations waiting for a late owner.
function* workspaceOutlets(ctx: Context): Generator<() => void> {
  yield ctx.slots.inject('conversation.hero.workspace.directoryFlow', () =>
    ctx.slots.register({ name: 'conversation.hero.workspace.directoryFlow' }, NativeDirectoryOutlet))
  yield ctx.slots.inject('sidebar.workspaces.directoryFlow', () =>
    ctx.slots.register({ name: 'sidebar.workspaces.directoryFlow' }, NativeDirectoryOutlet))
  yield ctx.slots.inject('workspace.picker.directoryFlow', () =>
    ctx.slots.register({ name: 'workspace.picker.directoryFlow' }, NativeDirectoryOutlet))
  yield ctx.slots.inject('workspace.dialogs.directoryFlow', () =>
    ctx.slots.register({ name: 'workspace.dialogs.directoryFlow' }, NativeDirectoryOutlet))
}

/**
 * The auto picker owns all four directory-flow slots upstream. Android disables
 * its duplicate server backend, so install those slots for the native-only graph
 * and withdraw all four when directory access is revoked.
 */
export function registerWorkspaceDirectoryPicker(ctx: Context): void {
  if (typeof window.androidBridge?.pickDirectory !== 'function' || getEngineVersion() !== '0.4.0-rc.1') return
  const entries = getHostBootGraph()?.entries
  if (!Array.isArray(entries)
    || !entries.some(entry => entry.id === '@deepseek-ai/dsh-client-ui-directory-picker-native')
    || entries.some(entry => entry.id === '@deepseek-ai/dsh-host-directory-picker-auto')) return

  ctx.inject(['remoteAccess'], scope => {
    const access: DirectoryAccess = scope.get('remoteAccess')
    access.whenAccess('directoryPicker/pick', () => workspaceOutlets(scope))
  })
}
