import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { versionedFixture } from './lib/fixture.mjs'
import { conversationInputDock as patch } from '../data/conversation-input-dock.mjs'
import { patchDraftPersistenceLifecycle } from '../data/draft-persistence.mjs'

const source = readFileSync(versionedFixture('dsh-client-ui-conversation', 'lib', 'client.js'), 'utf8')
const patched = patch.apply(source)

test('moves only the dock selector and keeps the actual input slot payload', () => {
  const begin = patched.indexOf('function DshMobileInputDock(')
  const parent = patched.indexOf('function ConversationContent(')
  const end = patched.indexOf('function ConversationPanel(', parent)
  assert.ok(begin >= 0 && parent > begin && end > parent)
  const component = runInNewContext(patched.slice(begin, parent) + ';DshMobileInputDock')
  const content = patched.slice(parent, end)
  assert.ok(!content.includes('useInput('))
  assert.ok(content.includes('DshMobileInputDock,{session,useInput,renderSlot}'))
  assert.ok(content.includes('useSession(snapshot=>snapshot)'))
  assert.ok(content.includes('useWorkspaces(s=>s)'))
  const session = { id: 'one' }
  let value
  let calls = 0
  const props = {
    session,
    useInput: select => select(value),
    renderSlot(name, data) {
      assert.equal(name, 'conversation.input.dock')
      assert.equal(data.input, value)
      assert.equal(data.session, session)
      calls++
      return value.draftRev
    },
  }
  assert.equal(component(props), false)
  value = { draft: '', draftRev: 0 }
  assert.equal(component({ ...props, session: undefined }), false)
  for (let rev = 1; rev <= 64; rev++) {
    value = { draftRev: rev, draft: 'a'.repeat(rev), phase: rev % 2 ? 'idle' : 'busy' }
    assert.equal(component(props), rev)
  }
  assert.equal(calls, 64)
})

test('detects additional or missing consumers, composes with persistence and is idempotent', () => {
  assert.equal(patch.apply(patched), patched)
  assert.equal(patch.apply(patchDraftPersistenceLifecycle(source)), patchDraftPersistenceLifecycle(patched))
  assert.throws(() => patch.apply(source.replace('const inputState=useInput(s=>s);', 'const inputState=useInput(s=>s.draft);')))
  assert.throws(() => patch.apply(source.replace('const inputState=useInput(s=>s);', 'const inputState=useInput(s=>s);observe(inputState);')))
  assert.throws(() => patch.apply(patched.replace('DshMobileInputDock,{session', 'DshMobileInputDock,{extra,session')))
})
