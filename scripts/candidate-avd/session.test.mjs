import test from 'node:test'
import assert from 'node:assert/strict'
import {required,assertPlugins,hasRound,command,coldUi,companionStatus} from './session.mjs'
import {modelFixture} from './provider.mjs'

test('an inactive plugin, or replacing the upstream mobile service, blocks the test',()=>{
  const rows = [...required,'@deepseek-ai/dsh-client-ui-responsive'].map(moduleName =>
    ({moduleName,enabled:true,fiberPhase:'active'}))
  assertPlugins(rows)
  assert.throws(()=>assertPlugins(rows.slice(0,-1)))
  assert.throws(()=>assertPlugins([{...rows[0],fiberPhase:'pending'},...rows.slice(1)]))
})

test('a draft, title, interrupted or duplicated turn cannot pass',()=>{
  const row = (seq,type,data)=>({type:'event',event:{seq,type,data}})
  const u=row(1,'user/message','ask'), a=row(2,'assistant/message','answer')
  const end=row(3,'turn/end',{reason:{kind:'completed'}})
  assert.ok(hasRound([u,a,end],'ask','answer'))
  for(const records of [[u,end],[u,a],[u,a,a,end],[u,row(2,'session/title','answer'),end],
    [u,a,row(3,'turn/end',{reason:{kind:'interrupted'}})]]) {
    assert.ok(!hasRound(records,'ask','answer'))
  }
})

test('fixture only answers tagged Messages requests',async t=>{
  const {server,state}=modelFixture('ask','answer')
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const send = content=>fetch('http://127.0.0.1:'+server.address().port+'/v1/messages',
    {method:'POST', body:JSON.stringify({messages:[{role:'user',content}]})})
  assert.equal((await send('other')).status,400)
  assert.match(await (await send('ask')).text(),/answer/)
  assert.equal(state.turns,1)
})

test('a slow device command does not starve the companion heartbeat',async t=>{
  const {server}=modelFixture('ask','answer')
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  // An independent client, like the instrumentation APK, owns the timeout.
  const heartbeat = command(process.execPath,['-e', `
    setTimeout(async()=>{
      const response = await fetch("http://127.0.0.1:${server.address().port}/done",
        {signal:AbortSignal.timeout(2000)})
      console.log(response.status)
    },100)
  `])
  const slow = command(process.execPath,['-e','setTimeout(()=>{},3000)'])
  const [response] = await Promise.all([heartbeat,slow])
  assert.equal(response.toString().trim(),'202')
})

test('diagnostics separate extraction from visible UI and never echo arbitrary failure text',()=>{
  const splash=coldUi('Extracting the runtime')
  assert.ok(splash.extracting && !splash.webview && !splash.workbench)
  const ui=coldUi('android.webkit.WebView Choose workspace')
  assert.ok(!ui.extracting && ui.webview && ui.workbench)
  assert.deepEqual(companionStatus('INSTRUMENTATION_RESULT: failed=SocketTimeoutException\nINSTRUMENTATION_CODE: 0'),
    {failure:'SocketTimeoutException',code:'0',processCrashed:false})
  assert.equal(companionStatus('INSTRUMENTATION_RESULT: failed=SecretValue').failure,'other')
})
