import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linuxRuntimeScope } from '../lib/linux-job-adapter.js'
import { registerLinuxToolContract, LINUX_TOOL_GUIDANCE } from '../lib/linux-tool-contract.js'
import { createLinuxLifecycle } from '../lib/linux-lifecycle.js'

const banner = 'Execution environment: Debian/glibc Linux (linux_bash/linux_session); Android kernel and /proc are shared.'
const ok = { stdout: 'done', stderr: '', exitCode: 0 }
const exec = () => ({ agent: { id: 'A' }, signal: new AbortController().signal, callId: 'call', rootCallId: 'root' })

function fixture() {
  const active = new Map()
  const pending = Promise.withResolvers()
  const calls = []
  const jobs = {
    start(spec) {
      if (spec.owner === 'no-controller') throw Object.assign(new Error('no controller'), { code: 'JOB_CONTROLLER_UNAVAILABLE' })
      if (spec.owner === 'denied') throw new Error('admission refused')
      const chunks = []
      const hooks = spec.run({ append: (text, opts) => chunks.push({ text, ...opts }) })
      active.set('job', { ...spec, hooks, chunks })
      return 'job'
    },
    wait(id, _timeout, owner) {
      assert.equal(active.get(id).owner, owner)
      return active.get(id).hooks.done
    },
    remove(id, owner) {
      assert.equal(active.get(id).owner, owner)
      active.delete(id)
    },
  }
  const tools = { register: tool => tool }
  const scope = linuxRuntimeScope({ get: key => key === 'jobs' ? jobs : undefined, tools })
  const tool = {
    name: 'linux_bash',
    parameters: { properties: { command: { type: 'string' } } },
    output: {
      schema: { properties: { stdout: { type: 'string' } } },
      // Mirror Bionilux renderShellResult: only rendered text reaches the model.
      render: (_, { stdout, stderr, ...metadata }) => [
        banner, stdout, ...(stderr ? [stderr] : []),
        ...(Object.keys(metadata).length ? [JSON.stringify(metadata)] : []),
      ].map(text => ({ type: 'text', text })),
    },
    execute(args, context) {
      calls.push({ args, context })
      return pending.promise
    },
  }
  const bash = scope.tools.register(tool)
  return { active, pending, calls, tool, scope, bash, tools }
}

test('a foreground command remains awaited, session owned and removed on exit', async () => {
  const { active, pending, calls, bash } = fixture()
  const context = exec()
  const wait = bash.execute({ command: 'pwd' }, context)
  await Promise.resolve()
  const job = active.get('job')
  assert.equal(job.owner, 'A')
  assert.equal(job.label, 'linux_bash · pwd')
  assert.deepEqual(job.toolCall, { callId: 'call', rootCallId: 'root' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].context.agent, context.agent)
  pending.resolve(ok)
  assert.equal(await wait, ok)
  assert.deepEqual(job.chunks, [])
  assert.equal(active.size, 0)
})

test('a detached command uses the job signal; cancel is not itself a terminal result', async () => {
  const { active, pending, calls, bash } = fixture()
  const caller = new AbortController()
  const ack = await bash.execute({ command: 'pwd', run_in_background: true }, { ...exec(), signal: caller.signal })
  assert.equal(ack.jobId, 'job')
  const job = active.get(ack.jobId)
  caller.abort()
  assert.equal(calls[0].context.signal.aborted, false)
  assert.deepEqual(calls[0].args, { command: 'pwd' })
  job.hooks.cancel()
  assert.equal(calls[0].context.signal.aborted, true)
  assert.equal(calls.length, 1)
  pending.resolve({ ...ok, signal: 'SIGTERM' })
  assert.equal((await job.hooks.done).status, 'killed')
  assert.deepEqual(job.chunks, [{ text: 'done', channel: 'stdout' }])
})

test('the rendered receipt identifies the owned job and preserves a nonzero process exit', async () => {
  const { active, pending, bash } = fixture()
  const args = { command: 'exit 3', run_in_background: true }
  const ack = await bash.execute(args, exec())
  const text = bash.output.render(args, ack).map(part => part.text).join('').trim()
  const { jobId } = JSON.parse(text)
  assert.equal(jobId, ack.jobId)
  const job = active.get(jobId)
  assert.equal(job.owner, 'A')
  pending.resolve({ stdout: 'out', stderr: 'err', exitCode: 3 })
  // DSH marks a completed process with a nonzero exitCode as failed in the panel.
  assert.deepEqual(await job.hooks.done, { status: 'completed', detail: 'exit code: 3', exitCode: 3 })
  assert.deepEqual(job.chunks, [{ text: 'out', channel: 'stdout' }, { text: 'err', channel: 'stderr' }])
})

test('refused admission, missing owner and named shell cannot launch detached commands', async () => {
  const { bash, active, calls } = fixture()
  const request = { command: 'pwd', run_in_background: true }
  await assert.rejects(bash.execute(request, { ...exec(), agent: { id: 'denied' } }), /admission refused/)
  await assert.rejects(bash.execute(request, { ...exec(), agent: undefined }), /live DSH/)
  await assert.rejects(bash.execute({ ...request, session: 'build' }, exec()), /named shell/)
  assert.equal(calls.length, 0)
  assert.equal(active.size, 0)
})

test('foreground runtime errors are preserved and the panel does not stay busy', async () => {
  const { pending, active, bash } = fixture()
  const wait = bash.execute({ command: 'pwd' }, exec())
  const error = new Error('Linux runtime is unavailable: unhealthy')
  pending.reject(error)
  await assert.rejects(wait, e => e === error)
  assert.equal(active.size, 0)
})

test('only the separate vendor banner is removed; the original service and named sessions remain intact', async () => {
  const { scope, tool, bash, tools, active, pending } = fixture()
  const session = scope.tools.register({ ...tool, name: 'linux_session' })
  for (const adapted of [bash, session]) {
    assert.deepEqual(adapted.output.render({}, { stdout: banner, stderr: 'real error' }).map(x => x.text), [banner, 'real error'])
  }
  assert.equal(tools.register(tool), tool)
  const fallback = linuxRuntimeScope({ tools }).tools.register(tool)
  assert.equal(fallback.execute, tool.execute)
  assert.equal(fallback.parameters.properties.run_in_background, undefined)
  pending.resolve(ok)
  assert.equal(await bash.execute({ command: 'pwd', session: 'saved' }, exec()), ok)
  assert.equal(active.size, 0)
})

test('environment guidance occurs once, never invents readiness or duplicates the host schema', async () => {
  const lifecycle = createLinuxLifecycle()
  const original = async () => ({
    tools: [{ name: 'bash', description: 'existing policy' }],
    contexts: [{ text: lifecycle.snapshot().message + '\n' + LINUX_TOOL_GUIDANCE }],
  })
  const prompt = { assemble: original }
  const cleanups = []
  const scope = { get: () => prompt, effect: cb => cleanups.push(cb()), inject: (_, cb) => cb(scope) }
  registerLinuxToolContract(scope)
  registerLinuxToolContract(scope)
  const assembly = await prompt.assemble()
  assert.equal(assembly.tools.length, 1)
  assert.equal(assembly.tools[0].description.match(/Android\/Termux/g).length, 1)
  assert.match(assembly.tools[0].description, /existing policy/)
  assert.equal(JSON.stringify(assembly).match(/Execution environment:/g).length, 1)
  assert.match(assembly.contexts[0].text, /仍在启动/)
  for (const dispose of cleanups.reverse()) dispose()
  assert.equal(prompt.assemble, original)
})


test('profiles without job controls retain ordinary commands but cannot detach', async () => {
  const { bash, pending, calls } = fixture()
  const context = { ...exec(), agent: { id: 'no-controller' } }
  pending.resolve(ok)
  assert.equal(await bash.execute({ command: 'pwd' }, context), ok)
  await assert.rejects(bash.execute({ command: 'pwd', run_in_background: true }, context), /no controller/)
  assert.equal(calls.length, 1)
})
