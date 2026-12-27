import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { channel } from '../virtual.mjs'

// Drive the managed provider's actual JSONL interface with pinned Shizuku facts.
function connect(t, bridge) {
  const session = {}, agent = {}, signal = new AbortController().signal
  const permission = { identity:'test', mode:'workspace-write', permit:()=>true, authorize:async()=>true }
  const pipe = channel('virtual-1',bridge,()=>({session,agent,signal,permission}))
  t.after(()=>pipe.close())
  let id=0
  async function call(method,params={}) {
    const response=once(pipe.stdout,'data')
    pipe.stdin.write(JSON.stringify({id:++id,method,params})+'\n')
    return JSON.parse(String((await response)[0]))
  }
  return call
}

function shizukuFacts(readable = true) {
  const ops = readable ? ['snapshot'] : []
  return {ok:true, protocolVersion:1, code:'capabilities', scope:'virtual-only', epoch:'1', revision:'2',
    screens:[{screenId:'virtual-1',displayId:8,generation:'3',width:400,height:800,rotation:0}], operations:ops,
    channels:{a11y:{enabled:'no',online:'no'},shizuku:{installed:'yes',running:'yes',granted:'yes',
      bound:'yes',functionalReady:'yes',serverUid:{kind:'shell2000'},displaySupport:{state:'known',values:{8:true}},
      displayOperations:{8:ops},supportedOps:{state:'known',ops}}}}
}

test('virtual-window diagnostics preserve target, uncertainty and explicit recovery', async t => {
  let reply, readable = true, count = 0, reads = 0
  const bridge = {
    async nativeControlCapabilities() {
      reads++
      return shizukuFacts(readable)
    },
    async nativeControlExecute(op, screen) {
      assert.equal(op, 'snapshot'); assert.equal(screen, 'virtual-1'); count++
      return reply
    },
    async nativeControlPrepareVirtual() { assert.fail('do not recreate or reopen the display') },
  }
  const call = connect(t, bridge)
  const discovery = (await call('getCapabilities')).result.android
  assert.equal(discovery.treeRead,true)
  assert.equal(discovery.screenRecording,false)
  assert.match(discovery.screenshotGuidance,/No capture was attempted/)
  const handle = (await call('getApp',{selector:'virtual-1'})).result.appHandle
  const params={appHandle:handle,windowId:handle,maxDepth:25,maxElements:2000}
  assert.equal((await call('screenshot',params)).error.code,'SCREENSHOT_UNAVAILABLE')
  const cases = [
    ['display-window-list-empty','no','ANDROID_VIRTUAL_WINDOW_LIST_EMPTY'],
    ['no-active-window','no','ANDROID_TREE_UNAVAILABLE'],
    ['window-root-unavailable','no','ANDROID_TREE_UNAVAILABLE'],
    ['shizuku-tree-unavailable','no','ANDROID_READER_UNAVAILABLE'],
    ['session-permission-revoked','no','ANDROID_SESSION_PERMISSION_DENIED'],
    ['shizuku-tree-stale','no','STALE_TARGET'],
    ['display-window-list-empty','unknown','OUTCOME_UNKNOWN'],
    ['display-window-list-empty','no','ANDROID_REFUSED','virtual-1',true],
    ['private arbitrary detail','no','ANDROID_REFUSED'],
    ...['display-window-list-empty','no-active-window','window-root-unavailable','shizuku-tree-unavailable',
      'session-permission-revoked','shizuku-tree-stale'].flatMap(code =>
      ['real', null].map(screenId => [code,'no','ANDROID_REFUSED',screenId])),
    ['display-window-list-empty','unknown','OUTCOME_UNKNOWN','real'],
  ]
  for (const [code, executed, expected, screenId = 'virtual-1', replayed] of cases) {
    reply={ok:false,code,executed,screenId,replayed}
    const before = reads
    const result=await call('getState',params)
    assert.equal(reads - before, expected === 'ANDROID_VIRTUAL_WINDOW_LIST_EMPTY' ? 2 : 1)
    assert.equal(result.error.code,expected)
    assert.doesNotMatch(result.error.message,/private arbitrary detail/)
  }
  assert.equal(count,cases.length,'one read per request, no screenshot or action replay')
  readable=false
  assert.equal((await call('getCapabilities')).result.android.reason,'ANDROID_TREE_UNAVAILABLE',
    'absence of a verified reader cannot prove the virtual screen remains empty')
  assert.equal((await call('getState',params)).error.code,'HANDSHAKE_REQUIRED')
  // A user supplies a window explicitly outside CUA. A new selection on the same
  // target works without allocating another display or borrowing the real one.
  readable=true
  const fresh=(await call('getApp',{selector:'virtual-1'})).result.appHandle
  assert.notEqual(fresh,handle)
  assert.equal((await call('listWindows',{appHandle:fresh})).result[0].title,'virtual-1')
})

// A refused snapshot carries only the alias. Replace its allocation after
// dispatch, when the old handle and the native preflight have already passed.
for (const [name, change, expected = 'STALE_TARGET'] of [
  ['generation', f => { f.screens[0].generation = '4' }],
  ['display', f => { f.screens[0].displayId = 9 }],
  ['epoch', f => { f.epoch = '2' }],
  ['removed', f => { f.screens = [] }],
  ['duplicate', f => { f.screens.push({...f.screens[0]}) }],
  ['scope revoked', f => { f.scope = 'real-only' }, 'ANDROID_SCOPE_UNAVAILABLE'],
  ['bridge unavailable', f => Object.assign(f, {ok:false, code:'offline'}), 'ANDROID_BRIDGE_UNAVAILABLE'],
  ['denied', f => Object.assign(f, {ok:false, code:'session-permission-revoked'}), 'ANDROID_SESSION_PERMISSION_DENIED'],
  ['same allocation without a reader', f => {
    f.operations = []
    f.channels = {}
    f.revision = '3'
    f.cuaStarterPending = '8:10'
  }, 'ANDROID_VIRTUAL_WINDOW_LIST_EMPTY'],
]) {
  test('empty window list at delivery: ' + name, async t => {
    const screenId = 'virtual-1', calls = []
    const facts = shizukuFacts()
    const call = connect(t, {
      async nativeControlCapabilities(session, signal, permit) {
        calls.push('capabilities')
        assert.equal(permit('capabilities'), true)
        return structuredClone(facts)
      },
      async nativeControlExecute(op, screen) {
        calls.push([op, screen])
        change(facts)
        return {ok:false, executed:'no', code:'display-window-list-empty', screenId}
      },
      async nativeControlPrepareVirtual() { calls.push('prepare'); assert.fail('no preparation during delivery') },
    })
    const handle = (await call('getApp', {selector:screenId})).result.appHandle
    const params = {appHandle:handle, windowId:handle, maxDepth:25, maxElements:2000}
    const response = await call('getState', params)
    assert.equal(response.error.code, expected)
    if (expected === 'STALE_TARGET') assert.equal((await call('getState', params)).error.code, 'HANDSHAKE_REQUIRED')
    assert.deepEqual(calls, ['capabilities','capabilities',['snapshot',screenId],'capabilities'])
  })
}
