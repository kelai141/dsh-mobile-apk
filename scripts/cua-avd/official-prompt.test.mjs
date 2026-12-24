import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {admitOfficialPrompt} from './official-prompt.mjs'
function rig({sid='session-a',accepted=true,unknown=false}={}){
  const calls=[]
  const evaluate=async(fn,arg)=>runInNewContext('('+fn.toString()+')(arg)',{
    document:{documentElement:{getAttribute:()=>sid}},arg})
  const id=()=> '00000000-0000-4000-8000-000000000001'
  const invoke=async(ev,method,args)=>{assert.equal(ev,evaluate);calls.push({method,args});
    if(unknown)throw Error('unknown response');return {accepted}}
  return {calls,evaluate,id,invoke}
}
test('official queue admission binds exact mounted session and unique UUID',async()=>{
  const f=rig();const id=await admitOfficialPrompt(f.evaluate,'session-a','proof',f)
  assert.deepEqual(f.calls,[{method:'session/prompt',args:{request:{
    requestId:id,sessionId:'session-a',mode:'queue',content:[{type:'text',text:'proof'}],clientTimeZone:'UTC'
  }}}])
})
test('wrong session or empty prompt never admits; refused or unknown is never replayed',async()=>{
  const bad=rig({sid:'other'});await assert.rejects(admitOfficialPrompt(bad.evaluate,'session-a','proof',bad));assert.equal(bad.calls.length,0)
  const empty=rig();await assert.rejects(admitOfficialPrompt(empty.evaluate,'session-a',' ',empty));assert.equal(empty.calls.length,0)
  for(const options of [{accepted:false},{unknown:true}]){
    const f=rig(options);await assert.rejects(admitOfficialPrompt(f.evaluate,'session-a','proof',f));assert.equal(f.calls.length,1)
  }
})
