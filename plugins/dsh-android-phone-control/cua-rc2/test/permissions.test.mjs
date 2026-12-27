import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MemorySessionDataService, createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SandboxPolicyService, setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { ApprovalService, setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { PermissionPresetService } from '@deepseek-ai/dsh-permission-presets'
import ToolsService from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createManagedCuaPermissions, installManagedPermissionGate } from '../index.mjs'
import { createPhoneControlBridge } from '../../lib/native-bridge.js'

test('pinned RC2 live session permission presets, one-shot official approval and revocation', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SandboxPolicyService,{mode:'workspace-write',workspaceRoot:'/workspace'})
  await ctx.plugin(ApprovalService,{policy:'ask'})
  const session=await createLiveSession(ctx,{id:'cua-permission-fixture',meta:{cwd:'/workspace'}})
  const agent={id:session.id,session}
  agent.ctx=createScope(ctx,agent).ctx
  ctx.provide('agents',{get:id=>id===agent.id?agent:undefined,list:()=>[agent]})
  ctx.provide('shell',{sandboxMode:'workspace-write'})
  await ctx.plugin(PermissionPresetService,{presets:{
    'workspace-write':{sandbox:'workspace-write',approval:'ask'},
    'read-only':{sandbox:'read-only',approval:'ask'},
    'danger-full-access':{sandbox:'danger-full-access',approval:'never'},
  }})
  let answer='allowed-once', requests=0, pending
  ctx.on('approval/request', async req=>{
    assert.equal(req.agent,agent)
    assert.equal(req.toolName,'cua')
    assert.ok(req.callId)
    assert.match(req.reason,/session remains read-only|fixture review/)
    requests++
    if (pending) return pending.promise
    return answer
  },{global:true})
  session.append('turn/start',{turn:1})
  const bind=createManagedCuaPermissions(ctx)
  const next=()=>bind({agent,callId:randomUUID(),signal:new AbortController().signal})
  const switchTo=preset=>ctx.permissionPresets.setPreset({sessionId:session.id,preset})
  const signal=new AbortController().signal
  const initial=next()
  assert.equal(initial.mode,'workspace-write')
  assert.equal(await initial.authorize('click',signal),true)
  assert.equal(requests,0)
  switchTo('read-only')
  assert.equal(initial.signal.aborted,true)
  assert.equal(initial.permit('snapshot'),false)
  initial.release()
  const read=next()
  assert.equal(read.mode,'read-only')
  assert.equal(read.permit('snapshot'),true)
  assert.equal(read.permit('click'),false)
  assert.equal(await read.authorize('click',signal),true)
  assert.equal(read.permit('click'),true)
  assert.equal(await read.authorize('click',signal,'real'),false)
  assert.equal(read.permit('setText'),false)
  assert.equal(await read.authorize('setText',signal),false)
  assert.equal(requests,1)
  assert.equal(ctx.sandboxPolicy.resolve({session}).mode,'read-only')
  read.release()
  answer='rejected'
  const refused=next()
  assert.equal(await refused.authorize('setText',signal),false)
  assert.equal(refused.permit('setText'),false)
  refused.release()
  setApprovalPolicy(session,'never')
  const unattended=next()
  assert.equal(await unattended.authorize('click',signal),false)
  assert.equal(requests,2)
  unattended.release()
  setApprovalPolicy(session,'ask')
  pending=Promise.withResolvers()
  const waiting=next()
  const awaiting=waiting.authorize('click',signal)
  for(let i=0;i<50 && requests<3;i++) await new Promise(resolve=>setTimeout(resolve,1))
  assert.equal(requests,3)
  switchTo('danger-full-access')
  switchTo('read-only')
  assert.equal(waiting.signal.aborted,true)
  assert.equal(await awaiting,false)
  pending.resolve('allowed-once')
  assert.equal(waiting.permit('click'),false)
  waiting.release()
  pending=undefined
  switchTo('workspace-write')
  const resumed=next()
  assert.equal(resumed.mode,'workspace-write')
  assert.equal(await resumed.authorize('setText',signal),true)
  assert.equal(requests,3)
  resumed.release()
  // Real Harness registry pipeline: preserve authority through an external
  // reviewer/approval that waits before tools/execute; deny an old grant
  // after a switch away and back, even when the final mode is identical.
  ctx.provide('systemPrompt',{tools:()=>()=>{}})
  await ctx.plugin(ToolsService)
  ctx.tools.setRoot(new NativeToolRegistry())
  const review=Promise.withResolvers(), entered=Promise.withResolvers()
  let bodyCount=0, reviewCount=0
  ctx.on('tools/pre-execute',async(exec,next)=>{
    if(exec.name==='cua') {
      reviewCount++
      if(reviewCount===1){entered.resolve();await review.promise}
      if(reviewCount===3) return {kind:'ask',reason:'fixture review'}
    }
    return next()
  })
  const admission=installManagedPermissionGate(ctx,bind)
  ctx.on('tools/execute',async(exec,next)=>{
    if(exec.name!=='cua') return next()
    const p=admission(exec)
    try {assert.equal(p.valid(),true);return await next()} finally {p.release()}
  })
  ctx.tools.register({name:'cua',description:'fixture',parameters:{type:'object',properties:{}},
    output:{schema:{},render:()=>({content:[{type:'text',text:'ok'}]})},execute:async()=>{bodyCount++;return {}}})
  const execute=()=>ctx.tools.execute({agent,signal:new AbortController().signal,
    calls:[{type:'tool-call',id:randomUUID(),name:'cua',arguments:'{}'}]})
  const stale=execute()
  await entered.promise
  switchTo('read-only')
  switchTo('workspace-write')
  review.resolve()
  const staleResult=await stale
  assert.equal(staleResult.results[0].result.isError,true)
  assert.equal(bodyCount,0)
  const nextResult=await execute()
  assert.notEqual(nextResult.results[0].result.isError,true)
  assert.equal(bodyCount,1)
  // In the official pipeline the interactive ask occurs AFTER pre-execute
  // has returned. A late allowed-once is audited, but the monotonic guard
  // must prevent dispatch in a changed session even after switching back.
  pending=Promise.withResolvers()
  const staleApproval=execute()
  for(let i=0;i<50 && requests<4;i++) await new Promise(resolve=>setTimeout(resolve,1))
  assert.equal(requests,4)
  switchTo('danger-full-access')
  switchTo('workspace-write')
  pending.resolve('allowed-once')
  pending=undefined
  const late=await staleApproval
  assert.equal(late.results[0].result.isError,true)
  assert.match(late.results[0].result.error.message,/permission changed/)
  assert.equal(bodyCount,1)
  const audit=(await session.readEvents()).filter(event=>event.type==='approval/decided')
  assert.deepEqual(audit.map(e=>e.data.outcome),['allowed-once','rejected','rejected','cancelled','allowed-once'])
  assert.equal((await session.readEvents()).filter(event=>event.type==='approval/asked').length,5)
})

test('an aborted in-flight managed mutation withdraws its exact native request once, without replay',async () => {
  const session={id:'f'}, ac=new AbortController(), calls=[], cancels=[]
  const target={epoch:'4',revision:'77',generation:'1',displayId:8,width:400,height:800,rotation:0,reader:'a11y',permit:()=>!ac.signal.aborted}
  const bridge=createPhoneControlBridge({}, {
    cuaRevision:'150',sandboxPolicy:{resolve:()=>({mode:'workspace-write'})},sessions:new Map([['f',session]]),
    client:{capabilities:async()=>({ok:true,response:{ok:true,scope:'virtual-only',epoch:'4',revision:'77',
      operations:['click'],screens:[{screenId:'virtual-1',displayId:8,generation:'1',width:400,height:800,rotation:0}]}}),
      async execute(req,rpc){calls.push(req);ac.abort();assert.equal(rpc.signal.aborted,true);return {executed:'unknown'}},
      async cancel(callId){cancels.push(callId);return {executed:'unknown'}},
    },
  })
  const outcome=await bridge.nativeControlExecute('click','virtual-1',{},session,ac.signal,target)
  assert.equal(outcome.code,'session-permission-revoked')
  assert.equal(outcome.executed,'unknown')
  assert.equal(calls.length,1)
  assert.deepEqual(cancels,[calls[0].callId])
  assert.equal((await bridge.nativeControlExecute('click','virtual-1',{},session,ac.signal,target)).executed,'no')
  assert.equal(calls.length,1)
})
