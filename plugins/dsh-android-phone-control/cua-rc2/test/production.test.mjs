import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { Duplex } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import ToolsService from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { build } from './stage-fixture.mjs'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { createPhoneControlBridge } from '../../lib/native-bridge.js'

test('standard RC2 model request declares one official CUA after enable, none after disconnect/off; live agent need not restart', async t => {
  const staged=build(t,false,true)
  const production=await import(pathToFileURL(staged.entry))
  // Optional end-to-end handoff from the JVM snapshot-upgrade fixture. Only
  // ever point this at a synthetic profile, never a user's live machine.
  const profile=process.env.DSH_MANAGED_CUA_FIXTURE_PROFILE
  const mounted=profile ? parse(readFileSync(profile,'utf8')).flatMap(row=>row.insert??[])
    .find(row=>row.id==='android-phone-control' && row.name==='@dsh-android/dsh-android-phone-control')?.config : staged.config
  assert.equal(mounted?.androidCuaProfile,'managed-rc2')
  const dir = '/data/user/0/org.dsh.fixture/files'
  const previous = process.env.DSH_FILES_DIR
  process.env.DSH_FILES_DIR = dir
  const state = { on: false, connector: true, revision: '150', invalid: false, shizuku: true, actions: [], reads: 0 }
  const wire = t.mock.method(net, 'createConnection', ({path}) => {
    assert.equal(path, dir + '/.native-control/control-v1.sock')
    const socket = new Duplex({read() {}, write(buf, _, done) {
      assert.equal(buf.readUInt32BE(0), buf.length - 4)
      const req = JSON.parse(buf.subarray(4))
      const base = { ok: true, protocolVersion: 1, executed: 'no', screenId: null }
      let body
      if (req.method === 'cuaStatus') {
        assert.deepEqual(req, { protocolVersion: 1, method: 'cuaStatus' })
        body = { ...base, code: 'cua-status', enabled: state.on, connectorReady: state.connector,
          revision: state.invalid ? {} : state.revision }
      } else if (req.method === 'capabilities') {
        state.reads++
        const ops = state.shizuku ? ['snapshot'] : ['snapshot', 'click', 'setText']
        const measured = { displaySupport: {state: 'known', values: {8:true}}, supportedOps: {state:'known', ops}, displayOperations: {8:ops} }
        body = { ...base, code: 'capabilities', scope: 'virtual-only', epoch:'4', revision:'77', operations:ops,
          screens: [{ screenId:'virtual-1', generation:'1', displayId:8, rotation:0, width:400, height:800 }],
          channels: { a11y: {...measured, enabled: state.shizuku ? 'no':'yes', online:state.shizuku ? 'no':'yes'},
          shizuku:{...measured, installed:'yes', running:'yes', granted:'yes', bound:'yes', functionalReady:'yes', serverUid:{kind:'shell2000'}} } }
      } else if (req.method === 'execute') {
        state.actions.push(req)
        body = { ...base, ok:false, code:'stale-target', executed:'no', screenId:req.screenId, callId:req.callId }
      } else throw Error('unexpected native frame '+req.method)
      const bytes=Buffer.from(JSON.stringify(body)), header=Buffer.alloc(4)
      header.writeUInt32BE(bytes.length)
      socket.push(Buffer.concat([header,bytes])); socket.push(null); done()
    }})
    queueMicrotask(() => socket.emit('connect'))
    return socket
  })
  syncBuiltinESMExports()
  t.after(() => { wire.mock.restore(); syncBuiltinESMExports()
    if (previous === undefined) delete process.env.DSH_FILES_DIR; else process.env.DSH_FILES_DIR = previous })
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const session = { id: 'stable-existing-session', modelState: 'preserved' }, agent={ id:session.id, session }
  agent.ctx=createScope(ctx,agent).ctx
  ctx.provide('agents', new Map([[agent.id,agent]]))
  ctx.provide('sessions', new Map([[session.id, session]]))
  ctx.provide('sandboxPolicy', {resolve: () => ({mode:'danger-full-access'})})
  const sections=new Set()
  let offer
  ctx.provide('systemPrompt',{tools(fn){offer=fn;return ()=>{}}, getSectionOrder:()=>1,
    section(s){sections.add(s.name);return ()=>sections.delete(s.name)}})
  await ctx.plugin(ToolsService)
  ctx.tools.setRoot(new NativeToolRegistry())
  // Actual pinned ToolsService -> NativeToolRegistry -> ToolStep -> prompt schemas.
  const names=()=>offer({scope:agent,toolStep:ToolStep.capture(ctx.tools,agent)}).schemas.map(s=>s.name)
  const step=()=>ctx.waterfall('agent/pre-step',{agent},names)
  const call=async (method,params={})=>{
    const exec={agent,name:'cua',signal:new AbortController().signal}
    const raw=ctx.tools.get('cua',agent)
    assert.ok(raw)
    return ctx.waterfall('tools/execute',exec,()=>raw.execute({method,params},exec))
  }
  assert.throws(()=>production.apply(ctx,{}),/missing managed-rc2/)
  const provider=await ctx.plugin(production,mounted)
  assert.deepEqual(names(),[]); assert.equal(ctx.get('computerUse'),undefined)
  assert.deepEqual([...sections],[])
  state.on=true
  assert.deepEqual(await step(),['cua'])
  const initial=ctx.tools.get('cua',agent)
  assert.equal(ctx.computerUse.providerName,'dsh-cua')
  assert.equal((await call('getCapabilities')).permissions.accessibility,false)
  assert.ok(sections.size>0)
  state.connector=false; state.revision='151'
  const reads=state.reads
  await assert.rejects(call('getCapabilities'),/off or changed/)
  assert.equal(state.reads,reads)
  assert.deepEqual(await step(),[])
  assert.equal(ctx.get('computerUse'),undefined)
  assert.deepEqual([...sections],[])
  state.connector=true; state.revision='152'; state.shizuku=false
  assert.deepEqual(await step(),['cua'])
  assert.notEqual(ctx.tools.get('cua',agent),initial)
  assert.equal((await call('getCapabilities')).permissions.accessibility,true)
  state.invalid=true
  assert.deepEqual(await step(),[])
  state.invalid=false; state.revision='153'
  assert.deepEqual(await step(),['cua'])
  state.on=false; state.revision='154'
  assert.deepEqual(await step(),[])
  state.connector=false
  assert.deepEqual(await step(),[])
  assert.deepEqual(state.actions,[])
  assert.equal(session.modelState,'preserved')
  await provider.dispose()
  assert.deepEqual(names(),[])
})

test('production action admission binds both revisions and never retries a refusal',async () => {
  const calls=[], session={id:'f'}
  const opts={sandboxPolicy:{resolve:()=>({mode:'danger-full-access'})}, sessions:new Map([['f',session]]),
    client:{capabilities:async()=>({ok:true,response:{ok:true,scope:'virtual-only',epoch:'4',revision:'77',
      operations:['click'],screens:[{screenId:'virtual-1',displayId:8,generation:'1',width:400,height:800,rotation:0}]}}),
      execute:async req=>{calls.push(req);return {response:{ok:false,executed:'unknown'}}}}}
  const target={epoch:'4',revision:'77',generation:'1',displayId:8,width:400,height:800,rotation:0}
  const bridge=createPhoneControlBridge({}, {...opts,cuaRevision:'150'})
  assert.equal((await bridge.nativeControlExecute('click','virtual-1',{},session)).code,'cua-lifecycle-unbound')
  assert.equal((await bridge.nativeControlExecute('click','virtual-1',{},session,undefined,target)).executed,'unknown')
  assert.equal(calls.length,1)
  assert.equal(calls[0].cuaRevision,'150'); assert.equal(calls[0].expectedRevision,'77')
})

// A provider must retire even when an agent is idle; a stale positive status
// must never survive a slow disposal and register a new tool after switch-off.
test('idle polling retires the old lease and rechecks before replacing a draining provider', async t => {
  const {supervise}=await import('../production.mjs')
  const ctx=new Context()
  t.after(()=>ctx.fiber.dispose())
  let revision='1', lease, installed=[]
  const draining=Promise.withResolvers(), release=Promise.withResolvers()
  const control=supervise(ctx,async()=>revision,(scope,current)=>{
    lease=current; installed.push(current.revision)
    scope.effect(()=>async()=>{draining.resolve(); await release.promise})
  },10)
  await control.refresh()
  assert.equal(lease.active,true)
  revision='2'
  const watchdog=AbortSignal.timeout(2000)
  const timeout=new Promise((_,reject)=>watchdog.addEventListener('abort',()=>reject(Error('refresh timed out')),{once:true}))
  const tick=setTimeout(()=>{},2100)
  t.after(()=>{clearTimeout(tick);release.resolve()})
  await Promise.race([draining.promise,timeout])
  assert.equal(lease.active,false)
  revision=null; release.resolve()
  await control.refresh()
  assert.deepEqual(installed,['1'])
})
