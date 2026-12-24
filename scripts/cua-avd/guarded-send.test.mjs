import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {guardedTouchSend} from './guarded-send.mjs'
function fixture({sid='session-a',draft='prompt',covered=false,keyboard=false,hiddenFirst=true,unknown=false,late=false}={}){
  const dispatched=[]
  let reads=0
  const editor={innerText:draft}
  const card={querySelectorAll:()=>[editor]}
  const button={getAttribute:key=>key==='aria-label'?'Send message':null,
    closest:key=>key==='[data-composer-card]'?card:null,
    getBoundingClientRect:()=>({x:300,y:600,width:40,height:40}),
    contains:node=>node===button}
  const hidden={...button,getBoundingClientRect:()=>({x:0,y:0,width:0,height:0})}
  const document={documentElement:{getAttribute:()=>late&&reads>=2?'wrong-session':sid},
    querySelectorAll:()=>hiddenFirst?[hidden,button]:[button],
    elementFromPoint:()=>covered?null:button}
  const evaluate=async(fn,arg)=>{reads++;return runInNewContext('('+fn.toString()+')(arg)',{
    document,arg,devicePixelRatio:3,window:{visualViewport:{offsetLeft:0,offsetTop:0,width:360,height:800}}
  })}
  evaluate.touch=async(hit)=>{dispatched.push(hit);if(unknown)throw Error('unknown touch response')}
  return {dispatched,device:{evaluate},ime:async()=>keyboard,waitFor:async(label,probe)=>{const x=await probe();if(!x)throw Error(label);return x}}
}
test('a post-first-turn visible second composer sends once under exact session and draft',async()=>{
  const f=fixture();await guardedTouchSend(f.device,'session-a','prompt',f);
  assert.equal(f.dispatched.length,1);assert.equal(f.dispatched[0].x,320);assert.equal(f.dispatched[0].y,620)
})
test('wrong session, draft, hidden or covered target, keyboard and late change never dispatch',async()=>{
  for(const options of [{sid:'session-b'},{draft:'other'},{covered:true},{keyboard:true},{late:true}]){
    const f=fixture(options);await assert.rejects(guardedTouchSend(f.device,'session-a','prompt',f));
    assert.equal(f.dispatched.length,0)
  }
})
test('ambiguous touch response is not replayed',async()=>{
  const f=fixture({unknown:true});await assert.rejects(guardedTouchSend(f.device,'session-a','prompt',f),/unknown touch response/);
  assert.equal(f.dispatched.length,1)
})
