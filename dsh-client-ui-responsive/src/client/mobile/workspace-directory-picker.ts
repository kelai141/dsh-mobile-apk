import type { Context } from '@deepseek-ai/cordis'
import type { PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots'
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { ReactNode } from 'react'
import { getEngineVersion, getHostBootGraph } from './release-info.ts'

// The 0.2 build types include the workspace owners, but predate the 0.3 native factory.
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotFactoryMap {
    'directory.browser.native': { scope: 'root'; props: DirectoryFlowOwnerProps }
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
}

/**
 * On 0.3 the auto picker supplies the outlets, but its server half would also
 * mount a second backend alongside Android's. Keep the host and access checks
 * on the existing native path. The 0.2 native plugin supplies its own outlets.
 */
export function registerWorkspaceDirectoryPicker(ctx: Context): void {
  if (typeof window.androidBridge?.pickDirectory !== 'function' || !/^0\.3\.\d+([-+]|$)/.test(getEngineVersion())) return
  const entries = getHostBootGraph()?.entries
  if (!Array.isArray(entries)
    || !entries.some(entry => entry.id === '@deepseek-ai/dsh-client-ui-directory-picker-native')
    || entries.some(entry => entry.id === '@deepseek-ai/dsh-host-directory-picker-auto')) return

  ctx.inject(['remoteAccess'], scope => {
    const access: DirectoryAccess = scope.get('remoteAccess')
    access.whenAccess('directoryPicker/pick', () => workspaceOutlets(scope))
  })
}
