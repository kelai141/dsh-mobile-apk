import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'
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
  assert.match(discovery.screenshotGuidance,/SurfaceFlinger/)
  assert.match(discovery.screenshotGuidance,/检查读树与截图/)
  const handle = (await call('getApp',{selector:'virtual-1'})).result.appHandle
  const params={appHandle:handle,windowId:handle,maxDepth:25,maxElements:2000}
  const noCapture = (await call('screenshot',params)).error
  assert.equal(noCapture.code, 'SCREENSHOT_UNAVAILABLE')
  assert.match(noCapture.message, /SurfaceFlinger.+检查读树与截图/)
  const cases = [
    ['no-active-window','no','ANDROID_TREE_UNAVAILABLE'],
    ['window-root-unavailable','no','ANDROID_TREE_UNAVAILABLE'],
    ['shizuku-tree-unavailable','no','ANDROID_READER_UNAVAILABLE'],
    ['shizuku-tree-deadline','no','ANDROID_TREE_TIMEOUT'],
    ['shizuku-tree-unconfirmed','no','ANDROID_TREE_UNCONFIRMED'],
    ['session-permission-revoked','no','ANDROID_SESSION_PERMISSION_DENIED'],
    ['shizuku-tree-stale','no','STALE_TARGET'],
    ['display-window-list-empty','unknown','OUTCOME_UNKNOWN'],
    ['display-window-list-empty','no','ANDROID_REFUSED','virtual-1',true],
    ['private arbitrary detail','no','ANDROID_REFUSED'],
    ...['display-window-list-empty','no-active-window','window-root-unavailable','shizuku-tree-unavailable',
      'session-permission-revoked','shizuku-tree-stale'].flatMap(code =>
      ['real', null].map(screenId => [code,'no','ANDROID_REFUSED',screenId])),
    ['display-window-list-empty','unknown','OUTCOME_UNKNOWN','real'],
    ['display-window-list-empty','no','ANDROID_VIRTUAL_WINDOW_LIST_EMPTY'],
  ]
  for (const [code, executed, expected, screenId = 'virtual-1', replayed] of cases) {
    reply={ok:false,code,executed,screenId,replayed}
    const before = reads
    const result=await call('getState',params)
    assert.equal(reads - before, expected === 'ANDROID_VIRTUAL_WINDOW_LIST_EMPTY' ? 2 : 1)
    assert.equal(result.error.code,expected)
    if (expected === 'ANDROID_VIRTUAL_WINDOW_LIST_EMPTY') assert.match(result.error.message, /恢复起始页.+Windows and apps/)
    assert.doesNotMatch(result.error.message,/private arbitrary detail/)
    if (['ANDROID_SESSION_PERMISSION_DENIED', 'STALE_TARGET', 'ANDROID_VIRTUAL_WINDOW_LIST_EMPTY'].includes(expected)) {
      const old = await call('getState',params)
      assert.equal(old.error.code, 'HANDSHAKE_REQUIRED')
      assert.match(old.error.message, /重新选择.+reselect/)
      if (expected !== 'ANDROID_VIRTUAL_WINDOW_LIST_EMPTY') {
        params.appHandle = params.windowId = (await call('getApp',{selector:'virtual-1'})).result.appHandle
      }
    }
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
  assert.notEqual(fresh,params.appHandle)
  assert.equal((await call('listWindows',{appHandle:fresh})).result[0].title,'virtual-1')
  reply = { ok:true, executed:'yes', screenId:'virtual-1', tree:{
    epoch:'1', generation:'3', displayId:8, screenId:'virtual-1', logicalWidth:400, logicalHeight:800,
    complete:true, snapshotId:'42', nodeCount:1,
    nodes:[{ref:'e1:g3:s42:n1', role:'text', text:'Chosen app', visible:true, enabled:true}],
  } }
  const restored = await call('getState', {...params, appHandle:fresh, windowId:fresh})
  assert.equal(JSON.parse(restored.result.tree)[0].text, 'Chosen app')
  assert.equal(count, cases.length + 1)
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
    assert.equal((await call('getState', params)).error.code, 'HANDSHAKE_REQUIRED')
    assert.deepEqual(calls, ['capabilities','capabilities',['snapshot',screenId],'capabilities'])
  })
}

test('managed controls require measured operations on the selected display', async t => {
  const facts = shizukuFacts()
  const call = connect(t, {
    async nativeControlCapabilities() { return structuredClone(facts) },
    async nativeControlPrepareVirtual() { assert.fail('discovery must not allocate') },
    async nativeControlExecute() { assert.fail('discovery must not dispatch') },
  })
  const ops = ['snapshot', 'swipe', 'vdLaunchApp', 'keyEvent']
  facts.operations = ops
  facts.channels.shizuku.supportedOps.ops = ops
  facts.channels.shizuku.displayOperations[0] = ops
  const controls = async () => {
    const { coordinateInput, launchApp, navigationKeys } = (await call('getCapabilities')).result.android
    return { coordinateInput, launchApp, navigationKeys }
  }
  assert.deepEqual(await controls(), { coordinateInput:false, launchApp:false, navigationKeys:[] })
  facts.channels.shizuku.displayOperations[8] = ops
  assert.deepEqual(await controls(), { coordinateInput:true, launchApp:true, navigationKeys:['back'] })
})

test('no reader, unreadable window and revoked permission remain distinct', async t => {
  let facts = shizukuFacts(false)
  const call = connect(t, {
    async nativeControlCapabilities() { return structuredClone(facts) },
    async nativeControlPrepareVirtual() { assert.fail('must not re-open') },
    async nativeControlExecute() { assert.fail('discovery must stay passive') },
  })
  const state = (await call('getCapabilities')).result.android
  assert.equal(state.reason, 'ANDROID_TREE_UNAVAILABLE')
  assert.match(state.guidance, /无法确认 virtual-1 是否为空.+恢复起始页/)
  assert.match(state.guidance, /No readable window was verified on virtual-1.+restore the starter in .+Windows and apps/)
  for (const key of ['granted', 'bound', 'functionalReady']) {
    facts = shizukuFacts(false)
    facts.channels.shizuku[key] = 'no'
    const disconnected = (await call('getCapabilities')).result.android
    assert.equal(disconnected.reason, 'ANDROID_READER_UNAVAILABLE')
    assert.match(disconnected.guidance, /Shizuku shell/)
    assert.doesNotMatch(disconnected.guidance, /恢复起始页/)
  }
  facts = { ok:false, code:'session-permission-revoked' }
  assert.equal((await call('getCapabilities')).error.code, 'ANDROID_SESSION_PERMISSION_DENIED')
})

function withCapture(reader) {
  const facts = shizukuFacts()
  facts.operations.push('screenshot')
  if (reader === 'a11y') facts.channels.a11y = { ...facts.channels.shizuku, enabled:'yes', online:'yes' }
  return facts
}

for (const [reader, code, expected, options = {}] of [
  ['shizuku', 'shizuku-frame-unavailable', 'ANDROID_VIRTUAL_FRAME_UNAVAILABLE'],
  ['shizuku', 'shizuku-frame-unavailable', 'STALE_TARGET', {replace:true}],
  ['shizuku', 'shizuku-frame-unavailable', 'ANDROID_REFUSED', {replayed:true}],
  ['shizuku', 'shizuku-frame-unavailable', 'ANDROID_REFUSED', {screenId:'real'}],
  ['shizuku', 'shizuku-frame-unavailable', 'OUTCOME_UNKNOWN', {executed:'unknown'}],
  ['shizuku', 'secure-window', 'ANDROID_REFUSED'],
  ['shizuku', 'session-permission-denied', 'ANDROID_SESSION_PERMISSION_DENIED'],
  ['a11y', 'capture-throttled', 'ANDROID_CAPTURE_THROTTLED'],
  ['a11y', 'capture-unavailable', 'ANDROID_CAPTURE_ACCESS_UNAVAILABLE'],
  ['a11y', 'secure-window', 'ANDROID_SECURE_WINDOW'],
  ['a11y', 'secure-window', 'STALE_TARGET', {replace:true}],
  ['a11y', 'private failure', 'ANDROID_REFUSED'],
]) {
  test('virtual screenshot refusal ' + [reader,code,expected,JSON.stringify(options)].join(' '), async t => {
    const facts = withCapture(reader)
    let dispatches = 0
    const call = connect(t, {
      async nativeControlCapabilities() { return structuredClone(facts) },
      async nativeControlExecute(op, target) {
        dispatches++
        assert.equal(op, 'screenshot')
        assert.equal(target, 'virtual-1')
        if (options.replace) facts.screens[0].generation = '4'
        return { ok:false, executed:options.executed ?? 'no', screenId:options.screenId ?? target, code, replayed:options.replayed }
      },
    })
    const appHandle = (await call('getApp', {selector:'virtual-1'})).result.appHandle
    const { error } = await call('screenshot', {appHandle, windowId:appHandle})
    assert.equal(error.code, expected)
    assert.doesNotMatch(error.message, /private failure/)
    assert.equal(dispatches, 1)
  })
}

// Synthetic RGB frame with the same bounded PNG and image metadata contract as the native encoder.
function frame(screenId) {
  const chunk = (tag, data) => {
    const body = Buffer.concat([Buffer.from(tag), data])
    const size = Buffer.alloc(4), sum = Buffer.alloc(4)
    size.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const header = Buffer.from('00000190000003200802000000', 'hex')
  const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(800 * (400 * 3 + 1)))), chunk('IEND', Buffer.alloc(0))])
  const digest = input => createHash('sha256').update(input).digest('hex')
  const sha256 = digest(bytes), callId = 'frame'
  const meta = {screenId, epoch:'1', generation:'3', width:400, height:800, pixelWidth:400, pixelHeight:800,
    mediaType:'image/png', bytes:bytes.length, sha256, imageId:digest([callId,'1','3',sha256].join(':')),
    region:{x1:0,y1:0,x2:400,y2:800}}
  return {ok:true, executed:'yes', screenId:'virtual-1', code:'screenshot-captured', callId, data:{image:meta},
    image:{...meta,data:bytes.toString('base64')}}
}

test('Shizuku capture changes invalidate handles and never borrow the real display', async t => {
  let facts = shizukuFacts(), supplied = 'virtual-1', changed = false, calls = 0
  const call = connect(t, {
    async nativeControlCapabilities() { return structuredClone(facts) },
    async nativeControlExecute(op, screenId) {
      calls++
      assert.deepEqual([op,screenId], ['screenshot','virtual-1'])
      if (changed) facts.screens[0].displayId = 9
      return frame(supplied)
    },
  })
  const select = async () => (await call('getApp', {selector:'virtual-1'})).result.appHandle
  const capture = appHandle => call('screenshot', {appHandle,windowId:appHandle})
  const old = await select()
  facts = withCapture('shizuku')
  assert.equal((await call('getCapabilities')).result.android.screenRecording, true)
  assert.equal((await capture(old)).error.code, 'HANDSHAKE_REQUIRED')
  const fresh = await select()
  assert.equal((await capture(fresh)).result.data, frame('virtual-1').image.data)
  supplied = 'real'
  assert.equal((await capture(fresh)).error.code, 'ANDROID_IMAGE_INVALID')
  supplied = 'virtual-1'
  changed = true
  assert.equal((await capture(fresh)).error.code, 'STALE_TARGET')
  facts = shizukuFacts()
  assert.equal((await call('getCapabilities')).result.android.screenRecording, false)
  assert.equal(calls, 3)
})
