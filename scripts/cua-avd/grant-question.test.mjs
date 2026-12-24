import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {grantQuestionStep} from './grant-question.mjs'
function fixture({sid='session-a',alias='virtual-1',prompt='fixture-prompt',covered=false,duplicate=false,selected=true}={}){
  const clicks=[]
  const text='Allow computer use to launch if needed, read, capture, and control Android virtual display '+alias+' (all visible apps)?'
  const body={innerText:prompt+' '+text}
  const card={innerText:text,parentElement:body}
  const button=(name,x)=>({innerText:name,parentElement:card,getAttribute:k=>k==='aria-checked'&&x===10?String(selected):null,
      getBoundingClientRect:()=>({x,y:0,width:10,height:10}),contains:n=>n===byX[x],click:()=>clicks.push(name)})
  const byX={}
  byX[10]=button('1\nAllow for this session',10);byX[30]=button('2\nDeny',30);byX[50]=button('Submit',50)
  card.querySelectorAll=()=>Object.values(byX)
  const document={documentElement:{getAttribute:()=>sid},body,
    querySelectorAll:()=>duplicate?[...Object.values(byX),byX[10]]:Object.values(byX),
    elementFromPoint:x=>covered?null:byX[x-5]}
  const run=(phase,expected='session-a',p='fixture-prompt')=>runInNewContext('('+grantQuestionStep.toString()+')(arg)',{
    document,arg:{sid:expected,prompt:p,phase}})
  return {run,clicks}
}
test('real question option number and separate Submit dispatch in the exact card and session',()=>{
  const f=fixture();assert.equal(f.run('select'),true);assert.deepEqual(f.clicks,['1\nAllow for this session']);
  assert.equal(f.run('submit'),true);assert.deepEqual(f.clicks,['1\nAllow for this session','Submit'])
})
test('foreign alias/session, hidden option, duplicate and explicitly unselected choice cannot submit',()=>{
  for(const options of [{sid:'other'},{alias:'real'},{covered:true},{duplicate:true},{selected:false}]){
    const f=fixture(options);assert.equal(f.run('submit'),false);assert.equal(f.clicks.length,0)
  }
})
