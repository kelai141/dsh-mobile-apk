type Owner = {
  open: boolean
  busy: boolean
  onPicked(path: string): void
  onCancel(): void
  onError(message: string): void
}
type Outlet = Owner & {
  renderFactorySlot(name: string, owner: Owner, options: { fallback: null }): unknown
}
interface PickerContext {
  remoteAccess: { whenAccess(method: string, activate: () => Generator<unknown>): unknown }
  slots: {
    inject(name: string, mount: () => unknown): unknown
    register(config: { name: string }, render: (props: Outlet) => unknown): unknown
  }
}

function NativeOutlet({ renderFactorySlot, open, busy, onPicked, onCancel, onError }: Outlet) {
  return renderFactorySlot('directory.browser.native',
    { open, busy, onPicked, onCancel, onError }, { fallback: null })
}

// Only imported by the staged RC2 Android client. The native factory owns
// cancellation, errors and the permission-checked call to the Android host.
export function installAndroidDirectoryFlow(context: unknown) {
  const ctx = context as PickerContext
  ctx.remoteAccess.whenAccess('directoryPicker/pick', function* () {
    for (const name of [
      'conversation.hero.workspace.directoryFlow',
      'sidebar.workspaces.directoryFlow',
      'workspace.picker.directoryFlow',
    ]) {
      yield ctx.slots.inject(name, () => ctx.slots.register({ name }, NativeOutlet))
    }
  })
}
