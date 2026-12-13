import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {point,required,assertPlugins,hasRound,command,coldUi,companionStatus,marker,sendDraft} from './session.mjs'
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

test('RC1 workspace and model probes distinguish the chip, its popup and the selected session', () => {
  // Run as a standalone function, just as the WebView receives it over CDP.
  function probe(target, text, attrs, {covered=false, child='', sid='session-a'} = {}) {
    const button = {
      innerText:text, getAttribute:key=>attrs[key] ?? null,
      getBoundingClientRect:()=>({x:10,y:20,width:50,height:40}),
      contains:node=>node === button, querySelector:selector=>child && selector.includes(child)
    }
    const document = {
      documentElement:{getAttribute:key=>key === 'data-dsh-session-id' ? sid : null},
      querySelectorAll:selector=>{
        if (target === 'MobileSmoke') assert.match(selector,/role=menuitem/)
        if (target === 'flash') assert.match(selector,/role=menuitemradio/)
        return [button]
      },
      elementFromPoint:()=>covered ? null : button
    }
    return runInNewContext('('+point.toString()+')(target)',{document,target,devicePixelRatio:3})
  }
  const chip = {'aria-label':'Choose workspace','aria-expanded':'false'}
  assert.ok(probe('workspace','临时工作区',chip))
  assert.equal(probe('workspace','临时工作区',chip,{covered:true}),null)
  assert.equal(probe('selected','临时工作区',chip),null)
  assert.equal(probe('selected','MobileSmoke',{...chip,'aria-expanded':'true'}),null)
  assert.ok(probe('MobileSmoke','MobileSmoke',{}))
  assert.equal(probe('MobileSmoke','MobileSmoke2',{}),null)
  assert.equal(probe('selected','MobileSmoke',chip),'session-a')
  const trigger = {'aria-label':'Select model','aria-expanded':'false'}
  assert.equal(probe('model','Select mod…',trigger).unset,true)
  assert.equal(probe('model','Select model',{...trigger,'aria-busy':'true'}),null)
  assert.equal(probe('flash','DeepSeek-V4.1-Flash',{}, {child:'deepseek-account'}),null)
  assert.ok(probe('flash','DeepSeek-V4.1-Flash',{}, {child:'deepseek-flash'}))
  assert.equal(probe('model','Flash',{'aria-expanded':'false'}, {child:'deepseek-official'}).unset,false)
})

function composer({ime=['false','false'], focus, sid='session-a', draft=marker, height=700, bottom=2140} = {}) {
  const pkg = 'com.dsharnessmobile.shell'
  const events = []
  const shell = async (...args) => {
    if (args[0] === 'input') return events.push(args.join(' '))
    if (args[1] === 'input_method') return 'mShowRequested=true mInputShown=' + ime.shift()
    assert.equal(args[1],'window')
    return 'mCurrentFocus=Window{abcd u0 ' + (focus ?? pkg + '/' + pkg + '.MainActivity') + '}'
  }
  let measured = false
  const hierarchy = async () => {
    measured = true
    return '<node class="android.webkit.WebView" bounds="[2,40][1080,' + bottom + ']"/>'
  }
  const button = {
    getAttribute:key => key === 'aria-label' ? 'Send message' : null,
    getBoundingClientRect:() => ({x:300,y:measured ? 580 : 300,width:40,height:40}),
    contains:node => node === button
  }
  const document = {
    documentElement:{getAttribute:() => sid},
    querySelectorAll:selector => selector.endsWith('button') ? [button] : [{innerText:draft}],
    elementFromPoint:() => button
  }
  const evaluate = async (fn,arg) => runInNewContext('(' + fn.toString() + ')(arg)', {
    document, arg, devicePixelRatio:3,
    window:{visualViewport:{offsetLeft:0,offsetTop:0,width:360,height}}
  })
  return {events,send:() => sendDraft({shell,pkg,hierarchy,evaluate},'session-a')}
}

test('sending dismisses a visible keyboard once and uses fresh WebView coordinates',async () => {
  const {events,send} = composer({ime:['true','true','false','false']})
  await send()
  assert.deepEqual(events,['input keyevent KEYCODE_BACK','input tap 962 1840'])
})

test('sending never presses Back when the keyboard is already hidden',async () => {
  const {events,send} = composer({focus:'com.dsharnessmobile.shell/.MainActivity'})
  await send()
  assert.deepEqual(events,['input tap 962 1840'])
})

test('a DOM hit on the lower edge of the native WebView cannot dispatch a tap',async () => {
  const {events,send} = composer({bottom:1840})
  await assert.rejects(send(), /outside native WebView bounds/)
  assert.deepEqual(events,[])
})

test('an unknown keyboard state or a foreign window blocks every input event',async () => {
  for (const config of [
    {ime:['unknown']}, {ime:['true mInputShown=false']},
    {ime:['true'],focus:'android.permissioncontroller/.GrantPermissionsActivity'},
    {ime:['true'],focus:'com.dsharnessmobile.shell/.OtherActivity'}
  ]) {
    const {events,send} = composer(config)
    await assert.rejects(send(), /Keyboard state unavailable|lost foreground focus/)
    assert.deepEqual(events,[])
  }
})

test('a changed draft, changed session or covered send position prevents the final tap',async () => {
  for (const config of [
    {draft:marker+'x'}, {sid:'session-b'}, {height:510}, {ime:['false','true']}
  ]) {
    const {events,send} = composer(config)
    await assert.rejects(send(), /draft changed|no longer visible|Keyboard reopened/)
    assert.deepEqual(events,[])
  }
})
