import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { Duplex } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { createCuaApi } from '@deepseek-ai/dsh-cua/api'
import { createScope } from '@deepseek-ai/dsh-scope'
import ToolsService from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { build, temporary } from './stage-fixture.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync, writeFileSync, rmSync, mkdirSync, mkdtempSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { patchManagedAgentLoop, patchManagedAgentLoopSource, version } from '../stage.mjs'
import { parse } from 'yaml'
import { createPhoneControlBridge } from '../../lib/native-bridge.js'

test('managed capture patch refuses a linked entry outside the staging root on POSIX and Windows', t => {
  const dir = temporary(t, import.meta.dirname)
  const root = join(dir, 'snapshot')
  const target = join(root, 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-agent-loop')
  const external = join(dir, 'snapshot-neighbor')
  mkdirSync(target, {recursive:true})
  mkdirSync(external)
  writeFileSync(join(target,'package.json'), JSON.stringify({name:'@deepseek-ai/dsh-agent-loop',version}))
  const entry = join(external, 'index.js')
  const original = readFileSync(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-agent-loop')), 'utf8')
  writeFileSync(entry, original)
  symlinkSync(external, join(target,'lib'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => patchManagedAgentLoop(root), /loop escaped snapshot tree/)
  assert.equal(readFileSync(entry, 'utf8'), original)
})

// Import the actual, locked upstream loop class; only expose its otherwise private
// prototype in a disposable test module, never alter the installed dependency.
async function officialPreStep(t, managed) {
  const input = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-agent-loop'))
  const upstream = readFileSync(input, 'utf8')
  let code = upstream
  if (managed) {
    const snapshot = mkdtempSync(join(dirname(input), '.managed-snapshot-'))
    t.after(() => rmSync(snapshot,{recursive:true,force:true}))
    const target = join(snapshot,'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-agent-loop')
    mkdirSync(join(target,'lib'),{recursive:true})
    const manifest = join(target,'package.json')
    writeFileSync(manifest,JSON.stringify({name:'@deepseek-ai/dsh-agent-loop',version:'0.3.0-rc.1'}))
    const entry = join(target,'lib/index.js')
    writeFileSync(entry,upstream)
    assert.throws(()=>patchManagedAgentLoop(snapshot),/exact Harness/)
    writeFileSync(manifest,readFileSync(join(dirname(input),'../package.json')))
    patchManagedAgentLoop(snapshot)
    code=readFileSync(entry,'utf8')
    patchManagedAgentLoop(snapshot)
    assert.equal(readFileSync(entry,'utf8'),code)
    assert.equal(readFileSync(input,'utf8'),upstream)
    assert.equal(patchManagedAgentLoopSource(code), code)
    assert.throws(() => patchManagedAgentLoopSource(upstream.replace('ToolStep.capture(this.loopCtx.tools, this)', 'getTools()')), /anchor/)
    assert.throws(() => patchManagedAgentLoopSource(code.replace('?.refresh()', '?.not_refresh()')), /partial/)
  }
  const path = join(dirname(input), '.managed-capture-' + randomUUID() + '.mjs')
  writeFileSync(path, code + '\nexport { ReactLoopAgent as TestHarnessLoop };\n', { flag: 'wx' })
  t.after(() => rmSync(path, { force: true }))
  return (await import(pathToFileURL(path))).TestHarnessLoop.prototype.preStep
}

test('standard Harness model request declares one official CUA after enable, none after disconnect/off; live agent need not restart', async t => {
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
  const state = { on: false, connector: true, revision: '150', invalid: false, shizuku: true, a11y: false, a11yConnected:false, virtual: false, prepareCalls: 0, prepareUnknown:false, noTree:false, delayedTreeSamples:0, starterPending:null, starterUnknown:false, starterRefuse:false, mode:'workspace-write', actions: [], reads: 0, text:'initial', statusReads:0, noResponse:false, transportError:false }
  const wire = t.mock.method(net, 'createConnection', ({path}) => {
    assert.equal(path, dir + '/.native-control/control-v1.sock')
    const socket = new Duplex({read() {}, write(buf, _, done) {
      assert.equal(buf.readUInt32BE(0), buf.length - 4)
      const req = JSON.parse(buf.subarray(4))
      const base = { ok: true, protocolVersion: 1, executed: 'no', screenId: null }
      let body
      if (req.method === 'cuaStatus') {
        assert.deepEqual(req, { protocolVersion: 1, method: 'cuaStatus' })
        state.statusReads++
        if (state.noResponse) { done(); return }
        if (state.transportError) { done(); queueMicrotask(()=>socket.destroy(Error('fixture connection lost'))); return }
        body = { ...base, code: 'cua-status', enabled: state.on, connectorReady: state.connector,
          revision: state.invalid ? {} : state.revision }
      } else if (req.method === 'capabilities') {
        state.reads++
        if (state.stallCapabilitiesAt === state.reads) {
          state.stalledCapability = true
          socket.once('close',()=>{state.stalledCapabilityClosed=true})
          done(); return
        }
        const awaitingWindow = state.delayedTreeSamples > 0
        if (awaitingWindow) state.delayedTreeSamples--
        const ops = state.noTree || awaitingWindow ? [] : ['snapshot','nodeText','click','setText','screenshot']
        const measured = active => ({ displaySupport: {state: 'known', values: {8:active}}, supportedOps: {state:'known', ops:active?ops:[]}, displayOperations: {8:active?ops:[]} })
        body = { ...base, code: 'capabilities', scope: 'virtual-only', epoch:'4', revision:'77', operations:state.virtual?ops:[],
          screens: state.virtual ? [{ screenId:'virtual-1', generation:'1', displayId:8, rotation:0, width:400, height:800 }] : [],
          ...(state.virtual && state.starterPending ? {cuaStarterPending:state.starterPending}:{}),
          channels: { a11y: {...measured(state.a11y), enabled: state.a11y||state.a11yConnected ? 'yes':'no', online:state.a11y||state.a11yConnected ? 'yes':'no'},
          shizuku:{...measured(state.shizuku), installed:'yes', running:state.shizuku?'yes':'no', granted:state.shizuku?'yes':'no', bound:state.shizuku?'yes':'no', functionalReady:state.shizuku?'yes':'no', serverUid:{kind:'shell2000'}} } }
      } else if (req.method === 'cuaPrepareVirtual') {
        assert.deepEqual(req,{protocolVersion:1,method:'cuaPrepareVirtual',cuaRevision:state.revision,
          ...(req.cuaStarter ? {cuaStarter:state.starterPending}:{})})
        state.prepareCalls++
        if (req.cuaStarter) {
          assert.equal(state.virtual,true,'resume never allocates')
          if (state.starterUnknown) body={...base,ok:false,code:'cua-starter-unknown',executed:'unknown'}
          else if (state.starterRefuse) {
            body={...base,ok:false,code:typeof state.starterRefuse==='string'?state.starterRefuse:'cua-connector-unavailable',executed:'no',screenId:null}
            if(state.starterRefuse==='cua-starter-not-pending') {
              state.starterPending=null
              state.noTree=false
              state.delayedTreeSamples=1
            }
            if(state.starterRefuse==='cua-starter-invalid-display') state.starterPending=null
          }
          else {
            state.noTree=false;state.starterPending=null
            body={...base,code:'cua-starter-shown',executed:'yes',screenId:'virtual-1'}
          }
        } else if (state.prepareUnknown) body={...base,ok:false,code:'cua-prepare-unknown',executed:'unknown'}
        else {
          state.virtual=true
          // Real Shizuku tree publication can lag past the old two-second
          // settling window. Only the first authorized allocation takes a
          // bounded sequence of negative, read-only samples to become ready.
          if (state.prepareCalls===1) state.delayedTreeSamples=14
          body={...base,code:'cua-virtual-created',executed:'yes',screenId:'virtual-1'}
        }
      } else if (req.method === 'execute') {
        state.actions.push(req)
        assert.equal(req.cuaRevision,state.revision)
        assert.equal(req.expectedRevision,'77')
        assert.equal(req.cuaReader,state.a11y?'a11y':'shizuku')
        assert.equal(req.screenId,'virtual-1')
        body = { ...base, code:'performed', executed:'yes', screenId:req.screenId, callId:req.callId }
        if (req.operation === 'snapshot') body.tree = { screenId:'virtual-1', epoch:'4', generation:'1', displayId:8,
          logicalWidth:400, logicalHeight:800, complete:true, snapshotId:'5', nodeCount:1, nodeDefaults:{visible:true,enabled:true},
          nodes:[{ref:'e4:g1:s5:n1',role:'input',clickable:true,editable:true,readOnly:false,text:state.text}] }
        else if (req.operation === 'setText') state.text=req.args.text
        else assert.equal(req.operation,'click')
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
  const session = { id: 'stable-existing-session', header: { origin: 'user' }, modelState: 'preserved' }, agent={ id:session.id, session }
  agent.ctx=createScope(ctx,agent).ctx
  ctx.provide('agents', new Map([[agent.id,agent]]))
  ctx.provide('sessions', new Map([[session.id, session]]))
  ctx.provide('sandboxPolicy', {resolve: () => ({mode:state.mode})})
  let approvalOutcome='rejected', mutationApprovals=0
  ctx.provide('approval',{effectivePolicy:()=> 'ask',async request(request){
    assert.equal(request.agent,agent);assert.equal(request.toolName,'cua');assert.ok(request.callId)
    assert.match(request.reason,/session remains read-only/);mutationApprovals++
    return approvalOutcome
  }})
  ctx.provide('userQuestions',{async ask({questions}){
    if (questions[0].id === 'cua-first-use') {
      assert.deepEqual(questions[0].options.map(o => o.label), ['Got it'])
      return {answers:[{id:questions[0].id,selected:['Got it']}]}
    }
    assert.match(questions[0].question,/virtual-1/)
    return {answers:[{id:questions[0].id,selected:['Allow for this session']}]}}})
  const sections=new Set()
  let offer
  ctx.provide('systemPrompt',{tools(fn){offer=fn;return ()=>{}}, getSectionOrder:()=>1,
    section(s){sections.add(s.name);return ()=>sections.delete(s.name)},
    async assemble(payload){return {contexts:[],schemas:offer(payload).schemas.map(s=>s.name)}}})
  await ctx.plugin(ToolsService)
  ctx.tools.setRoot(new NativeToolRegistry())
  // Actual pinned ToolsService -> NativeToolRegistry -> ToolStep -> prompt schemas.
  const names=()=>offer({scope:agent,toolStep:ToolStep.capture(ctx.tools,agent)}).schemas.map(s=>s.name)
  const patchedPreStep=await officialPreStep(t,true)
  const unmodifiedPreStep=await officialPreStep(t,false)
  Object.assign(agent,{
    loopCtx:ctx, phase:{kind:'running',abort:new AbortController()},
    inbox:{claim:()=>[]}, model:{current:()=>({provider:'fixture',model:'fixture'})},
    dispatch:{waterfall:(name,payload,next)=>ctx.waterfall(name,{agent,...payload},next)},
    runtimeContext:{project:()=>undefined},
  })
  const step=async (preStep=patchedPreStep)=>
    (await preStep.call(agent,'next-turn',{turn:1,step:1})).assembly.schemas
  const awaitReady=async()=>{
    const limit=performance.now()+8000
    while(performance.now()<limit){
      const result=await step()
      if(result.includes('cua')) return result
      assert.deepEqual(result,[])
      await sleep(50)
    }
    throw Error('the retired provider did not become ready again')
  }
  const call=async (method,params={})=>{
    const exec={agent,name:'cua',callId:randomUUID(),arguments:{method,params},signal:new AbortController().signal}
    const raw=ctx.tools.get('cua',agent)
    assert.ok(raw)
    return ctx.waterfall('tools/execute',exec,()=>raw.execute({method,params},exec))
  }
  assert.throws(()=>production.apply(ctx,{}),/missing managed-rc2/)
  const provider=await ctx.plugin(production,mounted)
  assert.deepEqual(names(),[]); assert.equal(ctx.get('computerUse'),undefined)
  assert.deepEqual([...sections],[])
  state.on=true
  // The unmodified official Harness captures the previous tool state; the exact
  // staged patch refreshes before capture, even on the first immediate send.
  assert.deepEqual(await step(unmodifiedPreStep),[])
  assert.deepEqual(await step(),['cua'])
  const initial=ctx.tools.get('cua',agent)
  assert.equal(ctx.computerUse.providerName,'dsh-cua')
  const beforeColdReads=state.reads
  const shellCaps=await call('getCapabilities')
  assert.ok(state.reads>=beforeColdReads+16,'missing allocation, fourteen delayed-window reads, then verified tree')
  assert.equal(state.delayedTreeSamples,0)
  assert.equal(shellCaps.permissions.accessibility,false)
  assert.deepEqual(shellCaps.android, {
    screenId:'virtual-1', scope:'virtual-only', screens:['virtual-1'], reader:'shizuku',
    treeRead:true, nodeClick:true, nodeText:true, typeText:false, paste:false, screenRecording:true,
    coordinateInput:false, launchApp:false, navigationKeys:[],
    sessionMode:'workspace-write', actionApprovalRequired:false,
  })
  assert.equal(state.prepareCalls,1,'lazy preparation occurs once after explicit Android scope/master')
  // The actual NativeToolRegistry execution pipeline includes the official
  // pre-execute/guard and application-scoped tool. The direct helper calls
  // below exercise stateful window operations with the exact same tool.
  const batch=await ctx.tools.execute({agent,signal:new AbortController().signal,
    calls:[{type:'tool-call',id:randomUUID(),name:'cua',arguments:JSON.stringify({method:'getCapabilities',params:{}})}]})
  assert.notEqual(batch.results[0].result.isError,true)
  assert.match(JSON.stringify(batch.results[0].result.content),/shizuku/)
  state.a11yConnected=true // dual-connected, but no measured A11y window/tree
  const mixed=await call('getCapabilities')
  assert.equal(mixed.android.reader,'shizuku')
  assert.equal(mixed.android.screenRecording,true)
  state.a11yConnected=false
  const shellApi=createCuaApi(({method,params})=>call(method,params))
  const shellApp=await shellApi.getApp('virtual-1')
  const shellWindow=await shellApp.getWindow((await shellApp.getWindows())[0].windowId)
  assert.match(await shellWindow.getAccessibilityTree(),/initial/)
  await shellWindow.invoke('e4:g1:s5:n1')
  await shellWindow.getAccessibilityTree()
  await shellWindow.setValue('e4:g1:s5:n1','shell-write')
  assert.match(await shellWindow.getAccessibilityTree(),/shell-write/)
  assert.deepEqual(state.actions.map(op=>op.operation),['snapshot','click','snapshot','setText','snapshot'])
  state.actions.length=0;state.text='initial'
  assert.ok(sections.size>0)
  state.connector=false; state.revision='151'
  const reads=state.reads
  await assert.rejects(call('getCapabilities'),/off or changed/)
  assert.equal(state.reads,reads)
  assert.deepEqual(await step(),[])
  assert.equal(ctx.get('computerUse'),undefined)
  assert.deepEqual([...sections],[])
  state.connector=true; state.revision='152'; state.shizuku=false; state.a11y=true
  // Normal first enable above is synchronous. During regrant, the old Cordis
  // teardown may still own resources; no new provider until it actually drains.
  assert.deepEqual(await awaitReady(),['cua'])
  assert.notEqual(ctx.tools.get('cua',agent),initial)
  assert.equal((await call('getCapabilities')).permissions.accessibility,true)
  const api=createCuaApi(({method,params})=>call(method,params))
  const select=async()=>{const app=await api.getApp('virtual-1');return app.getWindow((await app.getWindows())[0].windowId)}
  const window=await select()
  assert.match(await window.getAccessibilityTree(),/initial/)
  await window.invoke('e4:g1:s5:n1')
  await assert.rejects(window.invoke('e4:g1:s5:n1'),/STALE_SNAPSHOT/)
  await window.getAccessibilityTree()
  await window.setValue('e4:g1:s5:n1','single-write')
  assert.match(await window.getAccessibilityTree(),/single-write/)
  const expectedOps=['snapshot','click','snapshot','setText','snapshot']
  assert.deepEqual(state.actions.map(op=>op.operation),expectedOps)

  // A real staged Harness tool call in the SAME session switches policy rather
  // than requiring a different full-access agent or bypassing app consent.
  state.mode='read-only'
  assert.equal((await call('getCapabilities')).android.actionApprovalRequired,true)
  await assert.rejects(window.getAccessibilityTree(),/HANDSHAKE_REQUIRED|STALE_TARGET/)
  const readonly=await select()
  await readonly.getAccessibilityTree()
  const beforeRejection=state.actions.length
  await assert.rejects(readonly.invoke('e4:g1:s5:n1'),/ANDROID_ACTION_APPROVAL_DENIED/)
  assert.equal(state.actions.length,beforeRejection)
  assert.equal(mutationApprovals,1)
  await assert.rejects(readonly.invoke('e4:g1:s5:n1'),/STALE_SNAPSHOT/)
  assert.equal(mutationApprovals,1,'old denied call never asks or dispatches again')
  await readonly.getAccessibilityTree()
  approvalOutcome='allowed-once'
  await readonly.invoke('e4:g1:s5:n1')
  assert.equal(state.mode,'read-only')
  assert.equal(mutationApprovals,2)
  assert.deepEqual(state.actions.slice(expectedOps.length).map(op=>op.operation),['snapshot','snapshot','click'])
  state.actions.length=expectedOps.length
  state.mode='workspace-write'

  // A lost allocation receipt cannot cause a replay: wrong targets never
  // prepare; even a new channel after lifecycle retirement is not a license
  // to issue a second request. Explicitly observing the real display recovers.
  state.virtual=false
  state.prepareUnknown=true
  const beforePrepare=state.prepareCalls
  await assert.rejects(call('getApp',{selector:'real'}),/APP_ACCESS_DENIED/)
  assert.equal(state.prepareCalls,beforePrepare)
  await assert.rejects(call('getCapabilities'),/ANDROID_VIRTUAL_PREPARATION_UNKNOWN/)
  await assert.rejects(call('getApp',{selector:'virtual-1'}),/ANDROID_VIRTUAL_PREPARATION_UNKNOWN/)
  assert.equal(state.prepareCalls,beforePrepare+1)
  state.connector=false;state.revision='1521'
  assert.deepEqual(await step(),[])
  state.connector=true;state.revision='1522'
  assert.deepEqual(await awaitReady(),['cua'])
  await assert.rejects(call('getCapabilities'),/ANDROID_VIRTUAL_PREPARATION_UNKNOWN/)
  assert.equal(state.prepareCalls,beforePrepare+1)
  state.virtual=true;state.prepareUnknown=false;state.noTree=true
  const empty=await call('getCapabilities')
  assert.equal(empty.android.treeRead,false)
  assert.equal(empty.android.reader,null)
  assert.equal(empty.android.reason,'ANDROID_TREE_UNAVAILABLE')
  assert.match(empty.android.guidance, /No readable window was verified on virtual-1/)
  assert.match(empty.android.guidance, /restore the starter in .+Windows and apps/)
  await assert.rejects(call('getApp',{selector:'virtual-1'}),/ANDROID_TREE_UNAVAILABLE/)
  assert.equal(state.prepareCalls,beforePrepare+1,'empty existing display never auto-reopens a closed window')
  // The previous creation was actually confirmed by valid allocation facts,
  // not tree readiness. The owner explicitly destroys it; this is a new
  // preparation, rather than replaying the unknown receipt.
  state.virtual=false;state.noTree=false
  assert.equal((await call('getCapabilities')).android.treeRead,true)
  assert.equal(state.prepareCalls,beforePrepare+2)
  assert.equal((await call('getCapabilities')).android.reader,'a11y')
  // Only a matching native pending token permits recovering an initialization
  // that never reached the show gate. It is not an arbitrary display selector.
  state.noTree=true
  state.starterPending='9:71'
  assert.equal((await call('getCapabilities')).android.treeRead,false)
  assert.equal(state.prepareCalls,beforePrepare+2)
  state.starterPending='8:71';state.starterUnknown=true
  await assert.rejects(call('getCapabilities'),/ANDROID_VIRTUAL_PREPARATION_UNKNOWN/)
  await assert.rejects(call('getApp',{selector:'virtual-1'}),/ANDROID_VIRTUAL_PREPARATION_UNKNOWN/)
  assert.equal(state.prepareCalls,beforePrepare+3)
  state.starterPending=null
  assert.equal((await call('getCapabilities')).android.treeRead,false)
  state.starterPending='8:71'
  await assert.rejects(call('getCapabilities'),/ANDROID_VIRTUAL_PREPARATION_UNKNOWN/)
  assert.equal(state.prepareCalls,beforePrepare+3,'ambiguous pending receipt cannot be replayed')
  // A subsequent explicitly new allocation has a distinct native token.
  state.starterPending='8:72';state.starterUnknown=false
  assert.equal((await call('getCapabilities')).android.treeRead,true)
  assert.equal(state.prepareCalls,beforePrepare+4)
  // A complete known-no refusal carries explicit null screenId, so the
  // private wire parser does not misclassify it as an unknown side effect.
  // Only a subsequent trusted pending observation permits another attempt.
  state.starterPending='8:73';state.noTree=true;state.starterRefuse=true
  await assert.rejects(call('getCapabilities'),/ANDROID_VIRTUAL_PREPARATION_REFUSED/)
  assert.equal(state.prepareCalls,beforePrepare+5)
  state.starterRefuse=false
  assert.equal((await call('getCapabilities')).android.treeRead,true)
  assert.equal(state.prepareCalls,beforePrepare+6)
  state.starterPending='8:74';state.noTree=true;state.starterRefuse='cua-starter-invalid-display'
  await assert.rejects(call('getCapabilities'),/ANDROID_VIRTUAL_PRESENTATION_UNAVAILABLE/)
  assert.equal((await call('getCapabilities')).android.treeRead,false)
  assert.equal(state.prepareCalls,beforePrepare+7,'native presentation refusal is not permission to retry')
  state.starterPending='8:75';state.noTree=true;state.starterRefuse='cua-starter-not-pending'
  assert.equal((await call('getCapabilities')).android.treeRead,true)
  assert.equal(state.prepareCalls,beforePrepare+8,'lost starter race only rereads facts')
  state.noTree=false;state.starterRefuse=false

  // A stalled metadata read near the end of first-window convergence must
  // consume the same overall discovery deadline, not another full IPC wait.
  // Preserve the last real no-tree observation and never replay preparation.
  state.virtual=false;state.noTree=true
  state.stallCapabilitiesAt=state.reads+18
  const beforeSettling=state.prepareCalls
  const timeoutCaps=await call('getCapabilities')
  assert.equal(timeoutCaps.android.reason,'ANDROID_TREE_UNAVAILABLE')
  assert.equal(timeoutCaps.android.treeRead,false)
  await sleep(0)
  assert.equal(state.stalledCapability,true)
  assert.equal(state.stalledCapabilityClosed,true)
  assert.equal(state.prepareCalls,beforeSettling+1)
  state.noTree=false
  assert.equal((await call('getCapabilities')).android.treeRead,true)
  assert.equal(state.prepareCalls,beforeSettling+1,'fresh read recovers without another native request')
  state.invalid=true
  assert.deepEqual(await step(),[])
  state.invalid=false; state.revision='153'
  assert.deepEqual(await step(),[]) // invalid status is not a trusted negative
  assert.deepEqual(await awaitReady(),['cua'])

  // Benchmark the actual patched Harness preStep, not a synthetic ToolStep-only
  // loop: responsive transport uses one fresh status per capture.
  let statusReads=state.statusReads, started=performance.now()
  for(let i=0;i<300;i++) assert.deepEqual(await step(),['cua'])
  const fastMs=performance.now()-started
  const fastReads=state.statusReads-statusReads
  assert.ok(fastReads>=300 && fastReads<310, `positive observations must not be cached: ${fastReads}`)
  t.diagnostic(`responsive 300 Harness captures: ${fastReads} status reads, ${fastMs.toFixed(2)} ms`)

  // Mimic both workers/queue occupied: the actual native client socket gets no
  // response. Concurrent captures join the same 1000ms timeout; subsequent
  // captures remain ordinary chat, without a repeated status deadline.
  const stale=ctx.tools.get('cua',agent)
  state.noResponse=true
  statusReads=state.statusReads; started=performance.now()
  const parallel=await Promise.all(Array.from({length:6},()=>step()))
  for(const schema of parallel) assert.deepEqual(schema,[])
  for(let i=0;i<300;i++) assert.deepEqual(await step(),[])
  const blockedMs=performance.now()-started
  assert.equal(state.statusReads-statusReads,1,'one timeout even when all capture calls overlap')
  t.diagnostic(`no-response 306 Harness captures: 1 status read, ${blockedMs.toFixed(2)} ms`)
  assert.ok(blockedMs<3000,'ordinary chat must not wait a full deadline per step')
  await assert.rejects(ctx.waterfall('tools/execute',{agent,name:'cua',signal:new AbortController().signal},
    ()=>stale.execute({method:'getCapabilities',params:{}},{agent,name:'cua',signal:new AbortController().signal})))
  assert.deepEqual(state.actions.map(op=>op.operation),expectedOps)
  state.noResponse=false
  assert.deepEqual(await awaitReady(),['cua'])
  // Also test immediate connection failure and negative backoff.
  state.transportError=true
  statusReads=state.statusReads
  for(let i=0;i<300;i++) assert.deepEqual(await step(),[])
  assert.equal(state.statusReads-statusReads,1)
  state.transportError=false
  state.on=false; state.revision='154'
  assert.deepEqual(await step(),[])
  state.connector=false
  assert.deepEqual(await step(),[])
  assert.deepEqual(state.actions.map(op=>op.operation),expectedOps)
  assert.equal(session.modelState,'preserved')
  await provider.dispose()
  assert.deepEqual(names(),[])
  // A missing or suppressed provider must not block an ordinary chat step.
  assert.deepEqual(await step(),[])
  // A Cordis-dependent fiber can delay actual retirement. The official
  // patched capture masks only the retiring phone tool, not ordinary work.
  const fixtureTool=name=>({name,description:name,parameters:{type:'object',properties:{}},output:{schema:{},render:()=>({content:[]})},execute:async()=>({})})
  const removeOrdinary=ctx.tools.register(fixtureTool('ordinary'))
  const removeHeld=ctx.tools.register(fixtureTool('cua'))
  ctx.provide('androidCuaBeforeToolCapture',{refresh:async()=>false})
  assert.deepEqual((await step(unmodifiedPreStep)).sort(),['cua','ordinary'])
  assert.deepEqual(await step(),['ordinary'])
  await removeHeld(); await removeOrdinary()
})

test('production action admission binds both revisions and never retries a refusal',async () => {
  const calls=[], session={id:'f'}
  const opts={sandboxPolicy:{resolve:()=>({mode:'danger-full-access'})}, sessions:new Map([['f',session]]),
    client:{capabilities:async()=>({ok:true,response:{ok:true,scope:'virtual-only',epoch:'4',revision:'77',
      operations:['click'],screens:[{screenId:'virtual-1',displayId:8,generation:'1',width:400,height:800,rotation:0}]}}),
      execute:async req=>{calls.push(req);return {response:{ok:false,executed:'unknown'}}}}}
  const target={epoch:'4',revision:'77',generation:'1',displayId:8,width:400,height:800,rotation:0,reader:'a11y',permit:()=>true}
  const bridge=createPhoneControlBridge({}, {...opts,cuaRevision:'150'})
  assert.equal((await bridge.nativeControlExecute('click','virtual-1',{},session)).code,'cua-lifecycle-unbound')
  assert.equal((await bridge.nativeControlExecute('click','virtual-1',{},session,undefined,{...target,permit:undefined})).code,'session-permission-denied')
  assert.equal((await bridge.nativeControlExecute('click','virtual-1',{},session,undefined,target)).executed,'unknown')
  assert.equal(calls.length,1)
  assert.equal(calls[0].cuaRevision,'150'); assert.equal(calls[0].expectedRevision,'77'); assert.equal(calls[0].cuaReader,'a11y')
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
  // Dispose is deliberately held for an unrelated in-flight provider call.
  // Capturing another chat must not await it or start a replacement.
  const started=performance.now()
  for(let i=0;i<300;i++) assert.equal(await control.fresh(),false)
  assert.ok(performance.now()-started<250,'pending drain must not stall another chat')
  revision=null; release.resolve()
  await control.refresh()
  assert.deepEqual(installed,['1'])
})

test('spaced ordinary captures never wait on a failed bridge background retry', async t => {
  const {supervise}=await import('../production.mjs')
  const ctx=new Context()
  t.after(()=>ctx.fiber.dispose())
  let now=0, reads=0, finish, revisions=[]
  const control=supervise(ctx,()=>{reads++
    if(reads===1) return undefined
    const request=Promise.withResolvers();finish=request.resolve;return request.promise
  },(_scope,lease)=>revisions.push(lease.revision),100_000,()=>now)
  await control.refresh()
  // Use the idle observer's entry point on a simulated clock; inter-step
  // intervals intentionally exceed the first backoff and can coincide with a
  // retry that would formerly block the next model step for another second.
  let attempts=0
  for(let i=0;i<300;i++){
    now+= i%2 ? 5000 : 2000
    const before=reads
    const retry=control.refresh()
    await Promise.resolve();await Promise.resolve()
    const started=performance.now()
    assert.equal(await control.fresh(),false)
    assert.ok(performance.now()-started<100,'known failure capture must not wait on background IPC')
    if(reads!==before){attempts++;finish(undefined)}
    await retry
  }
  assert.ok(attempts>0 && attempts<300)
  assert.deepEqual(revisions,[])
  t.diagnostic(`simulated 300 captures spaced 2–5 s over ${now/1000}s: ${reads} background retries including first, no capture waits`)
  now+=6000
  const recovering=control.refresh()
  await Promise.resolve();await Promise.resolve()
  assert.equal(await control.fresh(),false)
  finish('4')
  await recovering
  assert.deepEqual(revisions,['4'])
})
