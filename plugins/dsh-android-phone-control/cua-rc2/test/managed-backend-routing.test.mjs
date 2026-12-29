import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { channel } from '../virtual.mjs'

function connect(t, bridge) {
  const session = {}, agent = {}, signal = new AbortController().signal
  const permission = { identity: 'test', mode: 'workspace-write', permit: () => true, authorize: async () => true }
  const pipe = channel('virtual-1', bridge, () => ({ session, agent, signal, permission }))
  t.after(() => pipe.close())
  let id = 0
  return async function call(method, params = {}) {
    const response = once(pipe.stdout, 'data')
    pipe.stdin.write(JSON.stringify({ id: ++id, method, params }) + '\n')
    return JSON.parse(String((await response)[0]))
  }
}

function shizukuChannel(displayId, ops) {
  return {
    installed: 'yes', running: 'yes', granted: 'yes', bound: 'yes', functionalReady: 'yes',
    serverUid: { kind: 'shell2000' },
    displaySupport: { state: 'known', values: { [displayId]: true } },
    supportedOps: { state: 'known', ops },
    displayOperations: { [displayId]: ops },
  }
}

test('shell focus input requires the exact transaction, display, reader and an unambiguous current receipt', async t => {
  const ops = ['snapshot', 'nodeText', 'setText']
  const actions = []
  const facts = {
    ok:true, protocolVersion:1, code:'capabilities', scope:'virtual-only', epoch:'1', revision:'2',
    screens:[{screenId:'virtual-1',displayId:8,generation:'3',width:400,height:800,rotation:0}],
    operations:ops, channels: { a11y:{enabled:'no',online:'no'},shizuku:shizukuChannel(8,ops) },
  }
  let outcome
  const call = connect(t, {
    async nativeControlCapabilities() { return structuredClone(facts) },
    async nativeControlExecute(op, screenId, args, _session, _signal, expected) {
      actions.push([op,screenId,args,expected.reader])
      return {screenId,...outcome}
    },
  })
  assert.equal((await call('getCapabilities')).result.android.typeText,false)
  facts.cuaShellInsertion = { real:0, 'virtual-1':9 }
  assert.equal((await call('getCapabilities')).result.android.paste,false)
  facts.cuaShellInsertion['virtual-1'] = 8
  assert.equal((await call('getCapabilities')).result.android.paste,true)
  const {appHandle} = (await call('getApp',{selector:'virtual-1'})).result
  const params = {appHandle,text:'独立输入'}
  outcome = {executed:'no',ok:false,code:'focused-editor-changed'}
  assert.equal((await call('typeText',params)).error.code,'ANDROID_FOCUS_UNAVAILABLE')
  outcome = {executed:'yes',ok:true,replayed:true,code:'focused-set-text-confirmed'}
  assert.equal((await call('typeText',params)).error.code,'OUTCOME_UNKNOWN')
  outcome = {executed:'yes',ok:true,code:'focused-set-text-accepted'}
  assert.equal((await call('typeText',params)).error.code,'OUTCOME_UNKNOWN')
  outcome = {executed:'yes',ok:true,code:'focused-set-text-confirmed'}
  assert.equal((await call('paste',params)).result.dispatched,true)
  assert.deepEqual(actions, Array(4).fill(['setText','virtual-1',{text:params.text,clear:false},'shizuku']))
  facts.cuaShellInsertion = {}
  assert.ok((await call('typeText',params)).error)
  assert.equal(actions.length,4)
})

test('unknown A11y never silently falls back to Shizuku for A11yPreferred screenshot, motion or global', async t => {
  const virtualOps = ['snapshot', 'screenshot', 'swipe', 'click', 'longClick', 'scroll', 'vdLaunchApp', 'keyEvent']
  const dispatched = []
  let facts = {
    ok: true, protocolVersion: 1, code: 'capabilities', scope: 'virtual-only', epoch: '1', revision: '2',
    screens: [{ screenId: 'virtual-1', displayId: 8, generation: '3', width: 400, height: 800, rotation: 0 }],
    operations: virtualOps,
    channels: {
      a11y: { enabled: 'yes', online: 'unknown' },
      shizuku: shizukuChannel(8, virtualOps),
    },
  }
  const call = connect(t, {
    async nativeControlCapabilities() { return structuredClone(facts) },
    async nativeControlExecute(op, screenId, args, _session, _signal, expected) {
      dispatched.push({ op, screenId, args, reader: expected.reader })
      return { ok: true, executed: 'yes', screenId }
    },
  })

  // On virtual-1 with unknown A11y: A11yPreferred ops stay unavailable while ShizukuOrRoot ops remain usable.
  const caps = (await call('getCapabilities')).result.android
  assert.equal(caps.treeRead, false)
  assert.equal(caps.screenRecording, false)
  assert.equal(caps.coordinateInput, false)
  assert.equal(caps.launchApp, true)
  assert.deepEqual(caps.navigationKeys, ['back'])
  assert.equal(caps.reader, 'shizuku')

  const handle = (await call('getApp', { selector: 'virtual-1' })).result.appHandle
  assert.equal((await call('screenshot', { appHandle: handle, windowId: handle })).error.code, 'SCREENSHOT_UNAVAILABLE')
  assert.equal((await call('click', { appHandle: handle, windowId: handle, x: 50, y: 50 })).error.code, 'ANDROID_UNSUPPORTED_INPUT')
  assert.equal((await call('drag', { appHandle: handle, windowId: handle, fromX: 50, fromY: 100, toX: 50, toY: 300 })).error.code, 'ANDROID_UNSUPPORTED_INPUT')
  assert.equal((await call('scroll', { appHandle: handle, windowId: handle, x: 50, y: 100, deltaLinesX: 0, deltaLinesY: -5 })).error.code, 'ANDROID_UNSUPPORTED_INPUT')
  assert.equal(dispatched.length, 0)

  // Real-only with unknown A11y: global (A11yPreferred) is withheld while launchApp (ShizukuOrRoot) stays usable.
  const realOps = ['snapshot', 'screenshot', 'swipe', 'click', 'longClick', 'scroll', 'global', 'launchApp']
  facts = {
    ok: true, protocolVersion: 1, code: 'capabilities', scope: 'real-only', epoch: '1', revision: '3',
    screens: [{ screenId: 'real', displayId: 0, generation: '4', width: 400, height: 800, rotation: 0 }],
    operations: realOps,
    channels: {
      a11y: { enabled: 'yes', online: 'unknown' },
      shizuku: shizukuChannel(0, realOps),
    },
  }
  const realCall = connect(t, {
    async nativeControlCapabilities() { return structuredClone(facts) },
    async nativeControlExecute(op, screenId, args, _session, _signal, expected) {
      dispatched.push({ op, screenId, args, reader: expected.reader })
      return { ok: true, executed: 'yes', screenId }
    },
  })
  const realCaps = (await realCall('getCapabilities')).result.android
  assert.equal(realCaps.screenRecording, false)
  assert.equal(realCaps.coordinateInput, false)
  assert.deepEqual(realCaps.navigationKeys, [])
  assert.equal(realCaps.launchApp, true)
  const launchHandle = (await realCall('getApp', { selector: 'real:com.example.app' })).result.appHandle
  assert.equal((await realCall('pressKey', { appHandle: launchHandle, key: 'back' })).error.code, 'ANDROID_UNSUPPORTED_INPUT')
  assert.equal((await realCall('launchApp', { appHandle: launchHandle })).result.running, true)
  assert.deepEqual(dispatched, [{ op: 'launchApp', screenId: 'real', args: { pkg: 'com.example.app' }, reader: 'shizuku' }])
})

test('scope all with A11y unknown on virtual display does not borrow real display union for Shizuku capture or motion', async t => {
  const ops = ['snapshot', 'screenshot', 'swipe', 'click', 'longClick', 'scroll']
  const facts = {
    ok: true, protocolVersion: 1, code: 'capabilities', scope: 'all', epoch: '1', revision: '2',
    screens: [
      { screenId: 'real', displayId: 0, generation: '1', width: 400, height: 800, rotation: 0 },
      { screenId: 'virtual-1', displayId: 8, generation: '3', width: 400, height: 800, rotation: 0 },
    ],
    operations: ops,
    channels: {
      a11y: {
        enabled: 'yes', online: 'yes',
        displaySupport: { state: 'known', values: { 0: true } },
        supportedOps: { state: 'known', ops },
        displayOperations: { 0: ops },
      },
      shizuku: shizukuChannel(8, ops),
    },
  }
  const call = connect(t, {
    async nativeControlCapabilities() { return structuredClone(facts) },
    async nativeControlExecute() { assert.fail('must not dispatch while A11y display state is unknown') },
  })
  const caps = (await call('getCapabilities')).result.android
  assert.equal(caps.screenId, 'virtual-1')
  assert.equal(caps.reason, 'ANDROID_TREE_UNAVAILABLE')
  assert.equal(caps.screenRecording, false)
  assert.equal((await call('getApp', { selector: 'virtual-1' })).error.code, 'ANDROID_TREE_UNAVAILABLE')
})

test('tree-only A11y without swipe does not bind coordinate click/scroll to Shizuku against Rust A11yPreferred routing', async t => {
  const a11yOps = ['snapshot', 'click', 'longClick', 'scroll', 'setText', 'nodeText']
  const shizukuOps = ['snapshot', 'click', 'longClick', 'scroll', 'swipe']
  const dispatched = []
  const facts = {
    ok: true, protocolVersion: 1, code: 'capabilities', scope: 'virtual-only', epoch: '1', revision: '2',
    screens: [{ screenId: 'virtual-1', displayId: 8, generation: '3', width: 400, height: 800, rotation: 0 }],
    operations: [...new Set([...a11yOps, ...shizukuOps])],
    channels: {
      a11y: {
        enabled: 'yes', online: 'yes',
        displaySupport: { state: 'known', values: { 8: true } },
        supportedOps: { state: 'known', ops: a11yOps },
        displayOperations: { 8: a11yOps },
      },
      shizuku: shizukuChannel(8, shizukuOps),
    },
  }
  const call = connect(t, {
    async nativeControlCapabilities() { return structuredClone(facts) },
    async nativeControlExecute(op, screenId, args, _session, _signal, expected) {
      dispatched.push({ op, reader: expected.reader })
      return { ok: true, executed: 'yes', screenId }
    },
  })
  const caps = (await call('getCapabilities')).result.android
  assert.equal(caps.treeRead, true)
  assert.equal(caps.nodeClick, true)
  assert.equal(caps.coordinateInput, false)

  const handle = (await call('getApp', { selector: 'virtual-1' })).result.appHandle
  assert.equal((await call('click', { appHandle: handle, windowId: handle, x: 50, y: 50 })).error.code, 'ANDROID_UNSUPPORTED_INPUT')
  assert.equal((await call('click', { appHandle: handle, windowId: handle, x: 50, y: 50, holdMs: 600 })).error.code, 'ANDROID_UNSUPPORTED_INPUT')
  assert.equal((await call('scroll', { appHandle: handle, windowId: handle, x: 50, y: 50, deltaLinesX: 0, deltaLinesY: -5 })).error.code, 'ANDROID_UNSUPPORTED_INPUT')
  assert.equal(dispatched.length, 0)
})

test('ShizukuOrRoot virtual ops bind shizuku even when A11y is online, and explicit A11y-no yields to Shizuku motion', async t => {
  const a11yOps = ['snapshot', 'click', 'longClick', 'scroll', 'swipe', 'screenshot', 'keyEvent', 'vdLaunchApp']
  const shizukuOps = ['vdLaunchApp', 'keyEvent']
  const dispatched = []
  let facts = {
    ok: true, protocolVersion: 1, code: 'capabilities', scope: 'virtual-only', epoch: '1', revision: '2',
    screens: [{ screenId: 'virtual-1', displayId: 8, generation: '3', width: 400, height: 800, rotation: 0 }],
    operations: a11yOps,
    channels: {
      a11y: {
        enabled: 'yes', online: 'yes',
        displaySupport: { state: 'known', values: { 8: true } },
        supportedOps: { state: 'known', ops: a11yOps },
        displayOperations: { 8: a11yOps },
      },
      shizuku: shizukuChannel(8, shizukuOps),
    },
  }
  const call = connect(t, {
    async nativeControlCapabilities() { return structuredClone(facts) },
    async nativeControlExecute(op, screenId, _args, _session, _signal, expected) {
      dispatched.push({ op, reader: expected.reader })
      return { ok: true, executed: 'yes', screenId }
    },
  })
  const handle = (await call('getApp', { selector: 'virtual-1:com.example.app' })).result.appHandle
  assert.equal((await call('launchApp', { appHandle: handle })).result.running, true)
  assert.equal((await call('pressKey', { appHandle: handle, key: 'back' })).result.dispatched, true)
  assert.equal((await call('click', { appHandle: handle, windowId: handle, x: 50, y: 50 })).result.dispatched, true)
  assert.deepEqual(dispatched, [
    { op: 'vdLaunchApp', reader: 'shizuku' },
    { op: 'keyEvent', reader: 'shizuku' },
    { op: 'click', reader: 'a11y' },
  ])

  // Explicit A11y-no still admits Shizuku motion cleanly.
  dispatched.length = 0
  const allShellOps = ['snapshot', 'click', 'longClick', 'scroll', 'swipe', 'screenshot', 'vdLaunchApp', 'keyEvent']
  facts = {
    ok: true, protocolVersion: 1, code: 'capabilities', scope: 'virtual-only', epoch: '1', revision: '5',
    screens: [{ screenId: 'virtual-1', displayId: 8, generation: '3', width: 400, height: 800, rotation: 0 }],
    operations: allShellOps,
    channels: {
      a11y: { enabled: 'no', online: 'no' },
      shizuku: shizukuChannel(8, allShellOps),
    },
  }
  const shizukuCall = connect(t, {
    async nativeControlCapabilities() { return structuredClone(facts) },
    async nativeControlExecute(op, screenId, _args, _session, _signal, expected) {
      dispatched.push({ op, reader: expected.reader })
      return { ok: true, executed: 'yes', screenId }
    },
  })
  assert.equal((await shizukuCall('getCapabilities')).result.android.coordinateInput, true)
  const shHandle = (await shizukuCall('getApp', { selector: 'virtual-1' })).result.appHandle
  assert.equal((await shizukuCall('click', { appHandle: shHandle, windowId: shHandle, x: 50, y: 50 })).result.dispatched, true)
  assert.equal((await shizukuCall('scroll', { appHandle: shHandle, windowId: shHandle, x: 50, y: 50, deltaLinesX: 0, deltaLinesY: -5 })).result.dispatched, true)
  assert.deepEqual(dispatched, [
    { op: 'click', reader: 'shizuku' },
    { op: 'scroll', reader: 'shizuku' },
  ])
})
