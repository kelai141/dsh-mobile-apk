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
  history.push(actual(next.id,{platform:'android',android:{screenId:'virtual-1',reader:'a11y',treeRead:true},permissions:{accessibility:true}}))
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
