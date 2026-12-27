import { Context } from '@deepseek-ai/cordis'
import type { DirectoryFlowOwnerProps, DirectoryFlowSlotName } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerWorkspaceDirectoryPicker } from '../src/client/mobile/workspace-directory-picker.ts'

const native = '@deepseek-ai/dsh-client-ui-directory-picker-native'
const auto = '@deepseek-ai/dsh-host-directory-picker-auto'
const slots: DirectoryFlowSlotName[] = [
  'conversation.hero.workspace.directoryFlow',
  'sidebar.workspaces.directoryFlow',
  'workspace.picker.directoryFlow',
  'workspace.dialogs.directoryFlow',
]

function host(version: string, clients = [native], bridge = true) {
  const pickDirectory = vi.fn()
  vi.stubGlobal('window', {
    androidBridge: bridge ? { pickDirectory } : {},
    __DSH_BOOT__: { release: { version }, entries: clients.map(id => ({ id })) },
  })
  return pickDirectory
}

afterEach(() => { vi.unstubAllGlobals() })

describe('Android workspace directory picker', () => {
  it.each([
    ['0.4.0-rc.1', [native, auto], true],
    ['0.4.0-rc.1', [auto], true],
    ['0.4.0-rc.1', [], true],
    ['0.4.0-rc.1', [native], false],
    ['0.3.0-rc.2', [native], true],
    ['0.4.0', [native], true],
    ['', [native], true],
  ] as const)('leaves other picker compositions alone (%s, %j, bridge %s)', (version, clients, bridge) => {
    host(version, [...clients], bridge)
    const ctx = new Context()
    const inject = vi.spyOn(ctx, 'inject')
    registerWorkspaceDirectoryPicker(ctx)
    expect(inject).not.toHaveBeenCalled()
  })

  it('forwards all four workspace owners only while the native picker has access', async () => {
    const pickDirectory = host('0.4.0-rc.1')
    const ctx = new Context()
    type Outlet = (props: DirectoryFlowOwnerProps & { renderFactorySlot: ReturnType<typeof vi.fn> }) => unknown
    const declarations = new Map<DirectoryFlowSlotName, () => void>()
    const active = new Map<DirectoryFlowSlotName, Outlet>()
    const releaseSlots = ctx.provide('slots', {
      inject(name: DirectoryFlowSlotName, declare: () => () => void) {
        if (declarations.has(name)) throw new Error(`Duplicate registration for ${name}`)
        let dispose: (() => void) | undefined
        declarations.set(name, () => { dispose = declare() })
        return () => { dispose?.(); declarations.delete(name) }
      },
      register({ name }: { name: DirectoryFlowSlotName }, outlet: Outlet) {
        active.set(name, outlet)
        return () => { active.delete(name) }
      },
    })
    const plugin = ctx.plugin({ inject: ['slots'], apply: registerWorkspaceDirectoryPicker })
    await plugin.await()
    expect(declarations.size).toBe(0)

    const whenAccess = vi.fn()
    const releaseAccess = ctx.provide('remoteAccess', { whenAccess })
    await vi.waitFor(() => expect(whenAccess).toHaveBeenCalledTimes(1))
    expect(whenAccess).toHaveBeenCalledWith('directoryPicker/pick', expect.any(Function))
    expect(declarations.size).toBe(0)

    const grant = whenAccess.mock.calls[0]![1]
    const revokePending = ctx.effect(grant)
    expect([...declarations.keys()]).toEqual(slots)
    await revokePending()
    expect(declarations.size).toBe(0)
    expect(active.size).toBe(0)

    const revoke = ctx.effect(grant)
    const owner: DirectoryFlowOwnerProps = {
      open: true, busy: false, onPicked: vi.fn(), onCancel: vi.fn(), onError: vi.fn(),
    }
    for (const name of slots) {
      declarations.get(name)!()
      const outlet = active.get(name)!
      const renderFactorySlot = vi.fn().mockReturnValue('native chooser')
      expect(outlet({ ...owner, renderFactorySlot })).toBe('native chooser')
      expect(renderFactorySlot).toHaveBeenCalledTimes(1)
      expect(renderFactorySlot).toHaveBeenCalledWith('directory.browser.native', owner, { fallback: null })
    }

    expect(pickDirectory).not.toHaveBeenCalled()
    expect(active.size).toBe(slots.length)
    await revoke()
    expect(active.size).toBe(0)
    expect(declarations.size).toBe(0)
    await plugin.dispose()
    await releaseAccess()
    await releaseSlots()
  })
})
