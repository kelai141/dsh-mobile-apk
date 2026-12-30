import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { historyPageBudget } from '../data/history-page-budget.mjs'
import { sessionStopHandles as patch } from '../data/session-stop-handles.mjs'
import { versionedFixture } from './lib/fixture.mjs'

const raw = readFileSync(versionedFixture('dsh-api-session-controller', 'lib', 'index.js'), 'utf8')
const source = patch.apply(historyPageBudget.apply(raw))

test('preserves history patch, covers all four Agent factories and rejects partial patches', () => {
  assert.ok(historyPageBudget.check(source))
  assert.ok(patch.check(source))
  assert.equal(patch.apply(source), source)
  assert.throws(() => patch.apply(source.replace('this.agents.dshMobileRemember(dshMobileChild);', '')))
  assert.throws(() => patch.apply(raw.replace('await this.ctx.agents.resume(', 'await other.resume(')))
})

test('workspace stop waits for the exact idle Web Agent and leaves other holders alone', async () => {
  const start = source.indexOf('var ApiSessionAgentController = class')
  const end = source.indexOf('//#endregion', start)
  const Controller = runInNewContext(source.slice(start, end) + '\nApiSessionAgentController', { mkdir: async () => {} })
  const live = new Map()
  const disposed = []
  let release
  const drain = new Promise(resolve => { release = resolve })
  let stop
  const controller = new Controller({
    on(event, handler) { if (event === 'workspace/session-stop') stop = handler },
    typert: { lookups: { configure() {} }, contexts: { configureHost() {} } },
    get() {},
    agents: {
      get: id => live.get(id),
      async create({ sessionId }) {
        const agent = { id: sessionId, status: 'idle' }
        live.set(sessionId, agent)
        return { agent, async dispose() { disposed.push(sessionId); await drain } }
      },
    },
  })
  controller.initialize()
  for (const id of ['idle', 'running', 'replaced', 'other']) {
    assert.equal((await controller.createAgent(id, '/workspace', {})).id, id)
  }
  live.get('running').status = 'running'
  live.set('replaced', { id: 'replaced', status: 'idle' })
  let finished = false
  const stopping = stop({ sessionIds: ['idle', 'running', 'replaced', 'missing'] }).then(() => { finished = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(disposed, ['idle'])
  assert.equal(finished, false)
  release()
  await stopping
})
