import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { channel } from '../virtual.mjs'

// Drive the managed provider's actual JSONL interface with pinned Shizuku facts.
test('virtual-window diagnostics preserve target, uncertainty and explicit recovery', async t => {
  let reply, readable = true, count = 0
  const session = {}, agent = {}, signal = new AbortController().signal
  const permission = { identity:'test', mode:'workspace-write', permit:()=>true, authorize:async()=>true }
  const bridge = {
    async nativeControlCapabilities() {
      const ops = readable ? ['snapshot'] : []
      return {ok:true, protocolVersion:1, code:'capabilities', scope:'virtual-only', epoch:'1', revision:'2',
        screens:[{screenId:'virtual-1',displayId:8,generation:'3',width:400,height:800,rotation:0}], operations:ops,
        channels:{a11y:{enabled:'no',online:'no'},shizuku:{installed:'yes',running:'yes',granted:'yes',
          bound:'yes',functionalReady:'yes',serverUid:{kind:'shell2000'},displaySupport:{state:'known',values:{8:true}},
          displayOperations:{8:ops},supportedOps:{state:'known',ops}}}}
    },
    async nativeControlExecute(op, screen) {
      assert.equal(op, 'snapshot'); assert.equal(screen, 'virtual-1'); count++
      return reply
    },
    async nativeControlPrepareVirtual() { assert.fail('do not recreate or reopen the display') },
  }
  const pipe = channel('virtual-1',bridge,()=>({session,agent,signal,permission}))
  t.after(()=>pipe.close())
  let id=0
  async function call(method,params={}) {
    const response=once(pipe.stdout,'data')
    pipe.stdin.write(JSON.stringify({id:++id,method,params})+'\n')
    return JSON.parse(String((await response)[0]))
  }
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
    ['private arbitrary detail','no','ANDROID_REFUSED'],
    ...['display-window-list-empty','no-active-window','window-root-unavailable','shizuku-tree-unavailable',
      'session-permission-revoked','shizuku-tree-stale'].flatMap(code =>
      ['real', null].map(screenId => [code,'no','ANDROID_REFUSED',screenId])),
    ['display-window-list-empty','unknown','OUTCOME_UNKNOWN','real'],
  ]
  for (const [code, executed, expected, screenId = 'virtual-1'] of cases) {
    reply={ok:false,code,executed,screenId}
    const result=await call('getState',params)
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
