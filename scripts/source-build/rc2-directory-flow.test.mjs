import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { withRc2DirectoryFlow } from './prepare-harness-rc1.mjs'
import { installAndroidDirectoryFlow } from '../../dsh-client-ui-responsive/src/client/rc2-directory-flow.ts'

test('candidate staging wires the Android entry once and checks both anchors', () => {
  const source = readFileSync(new URL('../../dsh-client-ui-responsive/src/client/index.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /installAndroidDirectoryFlow/)
  const staged = withRc2DirectoryFlow(source)
  assert.match(staged, /'slots', 'remoteAccess'/)
  assert.match(staged, /installAndroidDirectoryFlow\(ctx\)/)
  assert.throws(() => withRc2DirectoryFlow(staged))
  assert.throws(() => withRc2DirectoryFlow(source.replace('export function apply', 'function apply')))
})

test('only authorized RC2 outlets forward to the native factory, preserving cancellation and retry', () => {
  const outlets = new Map()
  let activate
  installAndroidDirectoryFlow({
    remoteAccess: { whenAccess(method, run) { assert.equal(method, 'directoryPicker/pick'); activate = run } },
    slots: {
      inject(name, mount) { return mount() },
      register({ name }, view) { outlets.set(name, view); return () => outlets.delete(name) },
    },
  })
  assert.equal(outlets.size, 0)
  const dispose = [...activate()]
  assert.deepEqual([...outlets.keys()], [
    'conversation.hero.workspace.directoryFlow', 'sidebar.workspaces.directoryFlow', 'workspace.picker.directoryFlow',
  ])
  for (const render of outlets.values()) {
    const events = []
    const props = { open: true, busy: false, onCancel: () => events.push(null),
      onPicked: path => events.push(path), onError: assert.fail }
    const owner = render({ ...props, renderFactorySlot(name, args, options) {
      assert.equal(name, 'directory.browser.native')
      assert.deepEqual(options, { fallback: null })
      assert.deepEqual(args, props)
      return args
    } })
    owner.onCancel()
    owner.onPicked('/storage/emulated/0/Documents/Lab')
    assert.deepEqual(events, [null, '/storage/emulated/0/Documents/Lab'])
  }
  dispose.forEach(fn => fn())
  assert.equal(outlets.size, 0)
})
