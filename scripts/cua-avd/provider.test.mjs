import test from 'node:test'
import assert from 'node:assert/strict'
import {Readable} from 'node:stream'
import {modelFixture,resultValue} from './provider.mjs'

async function request(fixture, messages, tools){
  const req=Readable.from([JSON.stringify({model:'synthetic-model',messages,tools})])
  req.method='POST';req.url='/v1/messages'
  let out='',code
  const done=new Promise(resolve=>{
    const res={
      get headersSent(){return code!==undefined},
      writeHead(v){code=v;return this},
      write(s){out+=s},
      end(){resolve({code,out})},
    }
    fixture.server.emit('request',req,res)
  })
  const {code:status,out:body}=await done
  assert.equal(status,200)
  const events=body.split('\n').filter(x=>x.startsWith('data: ')).map(x=>JSON.parse(x.slice(6)))
  const block=events.find(x=>x.type==='content_block_start')?.content_block
  if(block?.type==='tool_use')return {id:block.id,params:JSON.parse(events.find(x=>x.delta?.type==='input_json_delta').delta.partial_json)}
  return {text:events.find(x=>x.delta?.type==='text_delta')?.delta.text}
}
const user=marker=>({role:'user',content:marker})
const actual=(id,value,is_error=false)=>({role:'user',content:[{type:'tool_result',tool_use_id:id,is_error,content:[{type:'text',text:JSON.stringify(value)}]}]})
const schema=[{name:'cua',input_schema:{type:'object'}}]
test('none proves tool absence; missing desired tool fails rather than sending success',async()=>{
  const f=modelFixture('main','ok')
  assert.deepEqual(await request(f,[user('main')],[]),{text:'ok'})
  f.begin('positive','cua123','success','a11y','done')
  assert.deepEqual(await request(f,[user('cua123')],[]),{text:'AVD_FAILURE'})
  assert.match(f.state.scenario.error,/missing/)
})
test('getCapabilities, getApp, listWindows, getState consume actual IDs and seed text',async()=>{
  const f=modelFixture('main','ok')
  await request(f,[user('main')],[])
  f.begin('positive','cua123','success','a11y','done')
  const history=[user('cua123')]
  let next=await request(f,history,schema)
  assert.equal(next.params.method,'getCapabilities')
  history.push(actual(next.id,{platform:'android',android:{screenId:'virtual-1',reader:'a11y',treeRead:true,sessionMode:'workspace-write',actionApprovalRequired:false},permissions:{accessibility:true}}))
  next=await request(f,history,schema)
  assert.deepEqual(next.params,{method:'getApp',params:{selector:'virtual-1'}})
  history.push(actual(next.id,{appHandle:'actual-h',running:true}))
  next=await request(f,history,schema)
  assert.deepEqual(next.params,{method:'listWindows',params:{appHandle:'actual-h'}})
  history.push(actual(next.id,[{windowId:'actual-w',bounds:{width:100,height:100}}]))
  next=await request(f,history,schema)
  assert.deepEqual(next.params,{method:'getState',params:{appHandle:'actual-h',windowId:'actual-w'}})
  history.push(actual(next.id,{appHandle:'actual-h',windowId:'actual-w',truncated:false,tree:JSON.stringify([{text:'DeepCode virtual screen'}])}))
  assert.deepEqual(await request(f,history,schema),{text:'done'})
  assert.equal(f.state.evidence.at(-1).seedSeen,true)
})
test('actual native refusal cannot yield successful reply',async()=>{
  const f=modelFixture('main','ok')
  await request(f,[user('main')],[])
  f.begin('positive','cua123','success','a11y','done')
  const history=[user('cua123')]
  const next=await request(f,history,schema)
  history.push(actual(next.id,{code:'ANDROID_SCOPE_UNAVAILABLE'},true))
  assert.deepEqual(await request(f,history,schema),{text:'AVD_FAILURE'})
  assert.match(f.state.scenario.error,/ANDROID_SCOPE_UNAVAILABLE/)
  assert.throws(()=>resultValue({is_error:true,content:'{}'}))
})

async function throughReviewPage(f, action){
  await request(f,[user('main')],[])
  f.begin('action','cua123','success','a11y','done',action)
  const h=[user('cua123')]
  let next=await request(f,h,schema)
  h.push(actual(next.id,{platform:'android',android:{screenId:'virtual-1',reader:'a11y',treeRead:true,nodeClick:true,nodeText:true,sessionMode:'workspace-write',actionApprovalRequired:false},permissions:{accessibility:true}}))
  next=await request(f,h,schema)
  h.push(actual(next.id,{running:true,appHandle:'h'}))
  next=await request(f,h,schema)
  h.push(actual(next.id,[{windowId:'w',bounds:{width:10,height:10}}]))
  next=await request(f,h,schema)
  h.push(actual(next.id,{appHandle:'h',windowId:'w',snapshotId:'actual-s',truncated:false,tree:JSON.stringify([
    {text:'CUA 本地测试页'},{text:'尚未点击'},{text:'测试点击',invoke:true,elementId:'actual-e'}
  ])}))
  next=await request(f,h,schema)
  assert.deepEqual(next.params,{method:'invoke',params:{appHandle:'h',windowId:'w',snapshotId:'actual-s',elementId:'actual-e'}})
  return {h,next}
}
test('click passes only if official dispatch and actual readback both agree',async()=>{
  const f=modelFixture('main','ok')
  const {h,next}=await throughReviewPage(f,'click')
  h.push(actual(next.id,{dispatched:true}))
  const read=await request(f,h,schema)
  assert.equal(read.params.method,'getState')
  h.push(actual(read.id,{appHandle:'h',windowId:'w',snapshotId:'after-click',truncated:false,tree:JSON.stringify([{text:'CUA 本地测试页'},{text:'已点击'},{setValue:true,elementId:'editable',text:''}])}))
  const edit=await request(f,h,schema)
  assert.deepEqual(edit.params,{method:'setValue',params:{appHandle:'h',windowId:'w',snapshotId:'after-click',elementId:'editable',value:'avdtext-action'}})
  h.push(actual(edit.id,{dispatched:true}))
  const read2=await request(f,h,schema)
  assert.equal(read2.params.method,'getState')
  h.push(actual(read2.id,{appHandle:'h',windowId:'w',truncated:false,tree:JSON.stringify([{text:'CUA 本地测试页'},{text:'已点击'},{setValue:true,text:'avdtext-action'}])}))
  assert.deepEqual(await request(f,h,schema),{text:'done'})
  assert.equal(f.state.evidence.at(-1).action,'clicked-confirmed-readback')
  assert.equal(f.state.evidence.at(-1).textResult,'set-confirmed-readback')
})
test('read-only denial needs genuine approval interaction and unchanged fixture',async()=>{
  const f=modelFixture('main','ok')
  const {h,next}=await throughReviewPage(f,'deny')
  f.state.scenario.denied=true
  h.push(actual(next.id,{error:'ANDROID_ACTION_APPROVAL_DENIED'},true))
  const read=await request(f,h,schema)
  h.push(actual(read.id,{appHandle:'h',windowId:'w',truncated:false,tree:JSON.stringify([{text:'CUA 本地测试页'},{text:'尚未点击'}])}))
  assert.deepEqual(await request(f,h,schema),{text:'done'})
  assert.equal(f.state.evidence.at(-1).action,'denied-confirmed-unchanged')
})

test('non-error but unreadable capabilities fail with a bounded concrete reason, never raw content',async()=>{
  const f=modelFixture('main','ok')
  await request(f,[user('main')],[])
  f.begin('positive','cua123','success','a11y','done')
  const history=[user('cua123')]
  const next=await request(f,history,schema)
  history.push(actual(next.id,{platform:'android',android:{screenId:'virtual-1',reader:null,treeRead:false,nodeClick:false,
    sessionMode:'workspace-write',actionApprovalRequired:false,reason:'ANDROID_READER_UNAVAILABLE',secretTree:'do-not-retain'},permissions:{accessibility:false},secret:'do-not-retain'}))
  assert.deepEqual(await request(f,history,schema),{text:'AVD_FAILURE'})
  const e=f.state.evidence.at(-1)
  assert.equal(e.error,'getCapabilities.android.reader mismatch')
  assert.equal(e.capabilityObservation.reason,'ANDROID_READER_UNAVAILABLE')
  assert.equal(e.capabilityObservation.treeRead,false)
  assert.equal(e.capabilityObservation.reader,'missing')
  assert.ok(!JSON.stringify(e).includes('do-not-retain'))
})

test('fresh bounded late capability-only observation never proceeds to app authorization',async()=>{
  const f=modelFixture('main','ok')
  await request(f,[user('main')],[])
  f.begin('late','cua-late','capabilities-only','shizuku','done')
  const h=[user('cua-late')]
  const next=await request(f,h,schema)
  assert.equal(next.params.method,'getCapabilities')
  h.push(actual(next.id,{platform:'android',android:{screenId:'virtual-1',reader:'shizuku',treeRead:true,sessionMode:'workspace-write',actionApprovalRequired:false},permissions:{accessibility:false}}))
  assert.deepEqual(await request(f,h,schema),{text:'done'})
  assert.deepEqual(f.state.evidence.at(-1).methods,['getCapabilities'])
})

test('capture-only requires real model image bytes, records media type and digest',async()=>{
  const f=modelFixture('main','ok')
  await request(f,[user('main')],[])
  f.begin('capture','cua-capture','success','shizuku','done','capture')
  const h=[user('cua-capture')]
  let next=await request(f,h,schema)
  h.push(actual(next.id,{platform:'android',android:{screenId:'virtual-1',reader:'shizuku',treeRead:true,sessionMode:'workspace-write',actionApprovalRequired:false},permissions:{accessibility:false,screenRecording:true}}))
  next=await request(f,h,schema);h.push(actual(next.id,{running:true,appHandle:'h'}))
  next=await request(f,h,schema);h.push(actual(next.id,[{windowId:'w',bounds:{width:10,height:10}}]))
  next=await request(f,h,schema);h.push(actual(next.id,{appHandle:'h',windowId:'w',truncated:false,tree:JSON.stringify([{text:'DeepCode virtual screen'}])}))
  next=await request(f,h,schema)
  assert.equal(next.params.method,'screenshot')
  const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/mCgAAAAASUVORK5CYII='
  h.push({role:'user',content:[{type:'tool_result',tool_use_id:next.id,is_error:false,content:[{type:'image',source:{type:'base64',media_type:'image/png',data}}]}]})
  assert.deepEqual(await request(f,h,schema),{text:'done'})
  assert.equal(f.state.evidence.at(-1).screenCapture.mediaType,'image/png')
  assert.match(f.state.evidence.at(-1).screenCapture.sha256,/^[a-f0-9]{64}$/)
  assert.equal(f.state.evidence.at(-1).screenCapture.previewSameCapture,'not-verified')
})
