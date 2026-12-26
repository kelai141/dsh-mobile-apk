import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {point,required,assertPlugins,hasRound,command,coldUi,companionStatus,marker,reply,exercise,sendDraft,tapControl,tapWebView} from './session.mjs'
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
  function probe(target, text, attrs, {covered=false, child='', sid='session-a', visualViewport} = {}) {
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
    return runInNewContext('('+point.toString()+')(target)',{document,target,devicePixelRatio:3,window:{visualViewport}})
  }
  const chip = {'aria-label':'Choose workspace','aria-expanded':'false'}
  assert.ok(probe('workspace','临时工作区',chip))
  assert.equal(probe('workspace','临时工作区',chip,{covered:true}),null)
  assert.equal(probe('selected','临时工作区',chip),null)
  assert.equal(probe('selected','MobileSmoke',{...chip,'aria-expanded':'true'}),null)
  assert.equal(probe('workspace','临时工作区',{...chip,'aria-expanded':'true'}),null)
  assert.ok(probe('MobileSmoke','MobileSmoke',{}))
  const visualViewport = {offsetLeft:0,offsetTop:0,width:360,height:40}
  assert.equal(probe('MobileSmoke','MobileSmoke',{},{visualViewport}),null)
  assert.equal(probe('MobileSmoke','MobileSmoke2',{}),null)
  assert.equal(probe('selected','MobileSmoke',chip),'session-a')
  const trigger = {'aria-label':'Select model','aria-expanded':'false'}
  assert.equal(probe('model','Select mod…',trigger).unset,true)
  assert.equal(probe('model','Select model',{...trigger,'aria-busy':'true'}),null)
  assert.equal(probe('flash','DeepSeek-V4.1-Flash',{}, {child:'deepseek-account'}),null)
  assert.ok(probe('flash','DeepSeek-V4.1-Flash',{}, {child:'deepseek-flash'}))
  assert.equal(probe('model','Flash',{'aria-expanded':'false'}, {child:'deepseek-official'}).unset,false)
})

function composer({ime=['false','false'], focus, sid='session-a', draft=marker, height=700, bottom=2140, activeElement} = {}) {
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
  const editor = {innerText:draft}
  const card = {querySelectorAll:() => [editor]}
  button.closest = selector => selector === '[data-composer-card]' ? card : null
  const document = {
    activeElement,
    documentElement:{getAttribute:() => sid},
    querySelectorAll:selector => selector.endsWith('button') ? [button] : [editor],
    elementFromPoint:() => button
  }
  const evaluate = async (fn,arg) => runInNewContext('(' + fn.toString() + ')(arg)', {
    document, arg, devicePixelRatio:3,
    window:{visualViewport:{offsetLeft:0,offsetTop:0,width:360,height}}
  })
  const device = {shell,pkg,hierarchy,evaluate}
  return {events,device,editor,document,button,send:() => sendDraft(device,'session-a')}
}

function mockPoint(device, probe) {
  const evaluate = device.evaluate
  device.evaluate = async (fn,label) => fn === point ? probe(label) : evaluate(fn,label)
}

test('workspace selection dismisses the keyboard before opening and remeasures the row after layout',async () => {
  const {events,device} = composer({ime:['true','false','false','false'],bottom:1050})
  const probes = []
  const read = device.hierarchy
  device.hierarchy = () => {
    probes.push('hierarchy')
    return read()
  }
  mockPoint(device,label => {
    const measured = probes.at(-1) === 'hierarchy'
    probes.push(label)
    // Each pre-dump hit is below the subsequent native bounds.
    if (!measured) return {x:100,y:500,dpr:3}
    return {x:100,y:label === 'workspace' ? 200 : 300,dpr:3}
  })
  assert.equal(await tapControl(device,'workspace'),true)
  assert.equal(await tapControl(device,'MobileSmoke'),true)
  assert.deepEqual(probes,['workspace','hierarchy','workspace','MobileSmoke','hierarchy','MobileSmoke'])
  assert.deepEqual(events,['input keyevent KEYCODE_BACK','input tap 302 640','input tap 302 940'])
})

function searchField(row = 'MobileSmoke') {
  const popup = {
    querySelectorAll: selector => selector === 'button[role=menuitem]' ? [{innerText:row}] : []
  }
  return {
    matches: selector => selector === 'input[role=searchbox]',
    closest: selector => selector === '[data-menu-popup]' ? popup : null
  }
}

test('the workspace search keyboard is dismissed before measuring the menu item',async () => {
  for (const shown of [true,false]) {
    const ime = shown ? ['true','false','false'] : ['false','false']
    const {device,events} = composer({ime,activeElement:searchField()})
    const expected = shown ? ['input keyevent KEYCODE_BACK'] : []
    mockPoint(device,label => {
      assert.equal(label,'MobileSmoke')
      assert.deepEqual(events,expected)
      return {x:100,y:300,dpr:3}
    })
    assert.equal(await tapControl(device,'MobileSmoke'),true)
    assert.deepEqual(events,[...expected,'input tap 302 940'])
  }
})

test('only the workspace search field can dismiss the keyboard for a menu item',async () => {
  for (const [activeElement,target] of [
    [searchField('MobileSmoke2'),'MobileSmoke'],
    [{...searchField(),closest:() => null},'MobileSmoke'],
    [{...searchField(),matches:() => false},'MobileSmoke'],
    [searchField(),'flash']
  ]) {
    const {device,events} = composer({ime:['true'],activeElement})
    mockPoint(device,() => ({x:100,y:300,dpr:3}))
    await assert.rejects(tapControl(device,target),/Keyboard reopened/)
    assert.deepEqual(events,[])
  }
})

test('dismissing workspace search never authorizes a stale or obscured tap',async () => {
  const hit = {x:100,y:300,dpr:3}
  for (const [config,reason] of [
    [{ime:['true','false','true']},/Keyboard reopened/],
    [{ime:['true','false','false'],bottom:940},/outside native WebView bounds/],
    [{ime:['true','false','false']},null]
  ]) {
    const {device,events} = composer({...config,activeElement:searchField()})
    const points = [hit,reason ? hit : null]
    mockPoint(device,() => points.shift())
    if (reason) await assert.rejects(tapControl(device,'MobileSmoke'),reason)
    else assert.equal(await tapControl(device,'MobileSmoke'),false)
    assert.deepEqual(events,['input keyevent KEYCODE_BACK'])
  }
})

test('a closed menu or a changed model cannot receive an earlier hit',async () => {
  for (const target of ['workspace','MobileSmoke','model','flash']) {
    const {events,device} = composer()
    const hit = {x:100,y:300,dpr:3,unset:true}
    const points = [hit,target === 'model' ? {...hit,unset:false} : null]
    mockPoint(device,() => points.shift())
    assert.equal(await tapControl(device,target),false)
    assert.deepEqual(events,[])
  }
})

test('keyboard, focus and native bounds checks apply before selecting a workspace row',async () => {
  for (const [config,reason] of [
    [{ime:['true']},/Keyboard reopened/],
    [{ime:['unknown']},/Keyboard state unavailable/],
    [{focus:'android.permissioncontroller/.GrantPermissionsActivity'},/lost foreground focus/],
    [{bottom:940},/outside native WebView bounds/]
  ]) {
    const {events,device} = composer(config)
    mockPoint(device,() => ({x:100,y:300,dpr:3}))
    await assert.rejects(tapControl(device,'MobileSmoke'),reason)
    assert.deepEqual(events,[])
  }
})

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

test('the last DOM hit cannot reuse a draft or session checked in an earlier CDP call',async () => {
  for (const change of ['draft','session']) {
    const {device,events,editor,document,send} = composer()
    let sendHits = 0
    const evaluate = device.evaluate
    device.evaluate = async (fn,arg) => {
      if (fn === point && (arg === 'send' || arg?.target === 'send') && ++sendHits === 2) {
        if (change === 'draft') editor.innerText = 'another draft'
        else document.documentElement.getAttribute = () => 'session-b'
      }
      return evaluate(fn,arg)
    }
    await assert.rejects(send(), /draft changed|no longer visible/)
    assert.equal(sendHits,2)
    assert.deepEqual(events,[])
  }
})

test('a matching draft in another composer does not authorize this send button',async () => {
  const {button,events,send} = composer()
  button.closest = () => ({querySelectorAll:() => [{innerText:'different draft'}]})
  await assert.rejects(send(), /draft changed|no longer visible/)
  assert.deepEqual(events,[])
})

test('point uses layout coords for elementFromPoint, scales visualViewport pan for tap, and rejects zero-sized controls', () => {
  const button = {
    innerText:'MobileSmoke', getAttribute:() => null,
    getBoundingClientRect:() => ({x:100,y:150,width:40,height:20}),
    contains:node => node === button
  }
  const hitAt = []
  const document = {
    documentElement:{getAttribute:() => 'session-a'},
    querySelectorAll:() => [button],
    elementFromPoint:(x,y) => { hitAt.push([x,y]); return button }
  }
  const p = runInNewContext('(' + point.toString() + ')("MobileSmoke")', {
    document, devicePixelRatio:3,
    window:{visualViewport:{offsetLeft:10,offsetTop:50,width:360,height:500}}
  })
  assert.deepEqual(hitAt, [[120,160]])
  assert.deepEqual({...p}, {x:110,y:110,dpr:3})
  const scaled = runInNewContext('(' + point.toString() + ')("MobileSmoke")', {
    document, devicePixelRatio:3,
    window:{visualViewport:{offsetLeft:10,offsetTop:50,width:360,height:500,scale:1.5}}
  })
  assert.deepEqual(hitAt, [[120,160],[120,160]])
  assert.deepEqual({...scaled}, {x:165,y:165,dpr:3})
  button.getBoundingClientRect = () => ({x:100,y:150,width:0,height:20})
  assert.equal(runInNewContext('(' + point.toString() + ')("MobileSmoke")', {
    document, devicePixelRatio:3,
    window:{visualViewport:{offsetLeft:0,offsetTop:0,width:360,height:500}}
  }), null)
})

test('tapWebView parses any node attribute order and prefers a non-empty WebView', async () => {
  const taps = []
  const shell = async (...args) => taps.push(args.join(' '))
  await tapWebView(shell, '<node bounds="[0,0][0,0]" class="android.webkit.WebView"/><node bounds="[2,40][1080,2140]" class="android.webkit.WebView"/>', {x:100,y:200,dpr:3})
  assert.deepEqual(taps, ['input tap 302 640'])
  await assert.rejects(tapWebView(shell, '<node class="android.widget.FrameLayout" bounds="[0,0][1080,2140]"/>', {x:10,y:10,dpr:3}), /WebView bounds unavailable/)
  await assert.rejects(tapWebView(shell, '<node class="android.webkit.WebView" bounds="[0,0][0,0]"/>', {x:10,y:10,dpr:3}), /outside native WebView bounds/)
})

test('workspace trigger and non-menu controls block taps on focus loss, IME faults, occlusion or bounds mismatch', async () => {
  for (const [config,reason] of [
    [{ime:['true','false','true']},/Keyboard reopened/],
    [{ime:['unknown']},/Keyboard state unavailable/],
    [{ime:['false'],focus:'android.permissioncontroller/.GrantPermissionsActivity'},/lost foreground focus/],
    [{ime:['false','false'],bottom:940},/outside native WebView bounds/]
  ]) {
    const expectBack = config.ime[0] === 'true' ? ['input keyevent KEYCODE_BACK'] : []
    const {events,device} = composer(config)
    mockPoint(device, () => ({x:100,y:300,dpr:3}))
    await assert.rejects(tapControl(device,'workspace'),reason)
    assert.deepEqual(events, expectBack)
  }
  // Occlusion after hierarchy read returns false without dispatching a tap.
  for (const target of ['workspace','MobileSmoke']) {
    const {events,device} = composer({ime:['false','false']})
    const points = [{x:100,y:300,dpr:3}, null]
    mockPoint(device, () => points.shift())
    assert.equal(await tapControl(device,target),false)
    assert.deepEqual(events,[])
  }
  // Non-menu controls (editor, Continue, Close) still check foreground focus.
  for (const target of ['editor','Continue','Close']) {
    const blocked = composer({focus:'android.permissioncontroller/.GrantPermissionsActivity'})
    mockPoint(blocked.device, () => ({x:100,y:300,dpr:3}))
    await assert.rejects(tapControl(blocked.device,target), /lost foreground focus/)
    assert.deepEqual(blocked.events,[])

    const allowed = composer()
    mockPoint(allowed.device, () => ({x:100,y:300,dpr:3}))
    assert.equal(await tapControl(allowed.device,target),true)
    assert.deepEqual(allowed.events,['input tap 302 940'])
  }
})

test('exercise drives workspace selection, draft readback, single UI send, and same-session completion', async () => {
  const path = '/data/data/com.dsharnessmobile.shell/files/home/MobileSmoke'
  const sid = 'session-ms-1'
  const wid = 'ws-ms-1'
  const state = {
    workspaceSelected:false, workspaceMenuOpen:false,
    modelSelected:false, modelMenuOpen:false,
    draft:'', sent:false, answered:false, sid
  }
  const stages = []
  const captures = []
  const rpcs = []
  const taps = []
  let sends = 0

  const evaluate = async (fn, arg) => {
    if (fn === point) {
      if (arg === 'selected') return state.workspaceSelected ? state.sid : null
      if (arg === 'workspace') return state.workspaceSelected || state.workspaceMenuOpen ? null : {x:50,y:100,dpr:3}
      if (arg === 'MobileSmoke') return state.workspaceMenuOpen ? {x:60,y:160,dpr:3} : null
      if (arg === 'model') return state.modelSelected ? {x:120,y:500,dpr:3,unset:false} : {x:120,y:500,dpr:3,unset:true}
      if (arg === 'flash') return state.modelMenuOpen ? {x:120,y:420,dpr:3} : null
      if (arg === 'editor') return {x:150,y:550,dpr:3}
      return null
    }
    const src = fn.toString()
    if (src.includes('/api/')) {
      rpcs.push(arg.method)
      if (arg.method === 'workspace/create') {
        assert.equal(arg.args.request.path, path)
        return {workspace:{workspaceId:wid, path, sessionIds: state.workspaceSelected ? [sid] : []}}
      }
      if (arg.method === 'session/list') {
        return {items: state.sent ? [{sessionId:sid}] : []}
      }
      if (arg.method === 'session/events') {
        assert.equal(arg.args.request.address.sessionId, sid)
        return {records: state.answered ? [
          {type:'event',event:{seq:1,type:'user/message',data:marker}},
          {type:'event',event:{seq:2,type:'assistant/message',data:reply}},
          {type:'event',event:{seq:3,type:'turn/end',data:{reason:{kind:'completed'}}}}
        ] : []}
      }
      throw Error('unexpected RPC: ' + arg.method)
    }
    const visibleEl = text => ({
      innerText:text, offsetHeight:24,
      getBoundingClientRect:() => ({x:10,y:100,width:200,height:24,top:100,bottom:124})
    })
    const editorEl = {
      value:state.draft, innerText:state.draft,
      getBoundingClientRect:() => ({x:10,y:520,width:200,height:40,top:520,bottom:560})
    }
    const document = {
      readyState:'complete',
      documentElement:{getAttribute:k => k === 'data-dsh-session-id' ? state.sid : null},
      querySelector:s => s === '[data-composer-card]' ? {} : null,
      querySelectorAll:s => {
        if (s.includes('contenteditable')) return [editorEl]
        if (s.includes('data-chat-history')) {
          return state.answered ? [visibleEl(marker), visibleEl(reply)] : [visibleEl(marker)]
        }
        return state.answered ? [visibleEl(reply)] : []
      }
    }
    return runInNewContext('(' + src + ')(' + JSON.stringify(arg) + ')', {
      document, innerHeight:700, window:{visualViewport:{offsetLeft:0,offsetTop:0,width:360,height:700}}
    })
  }

  const res = await exercise({
    evaluate, path,
    stage: name => stages.push(name),
    capture: label => { captures.push(label); assert.equal(state.sent, label === 'roundtrip') },
    tap: async label => {
      taps.push(label)
      if (label === 'Continue' || label === 'Close') return false
      if (label === 'workspace') { state.workspaceMenuOpen = true; return true }
      if (label === 'MobileSmoke') { state.workspaceMenuOpen = false; state.workspaceSelected = true; return true }
      if (label === 'model') { state.modelMenuOpen = true; return true }
      if (label === 'flash') { state.modelMenuOpen = false; state.modelSelected = true; return true }
      return label === 'editor'
    },
    type: async value => { state.draft = value },
    send: async targetSid => {
      sends++
      assert.equal(targetSid, sid)
      assert.equal(state.draft, marker)
      state.sent = true
      state.answered = true
    }
  })

  assert.deepEqual(res, {sessionId:sid, workspaceId:wid, records:3})
  assert.equal(sends, 1)
  assert.deepEqual(captures, ['draft', 'roundtrip'])
  assert.deepEqual(taps, ['Continue', 'Close', 'workspace', 'MobileSmoke', 'model', 'flash', 'editor'])
  assert.ok(!rpcs.some(m => /send|message/i.test(m)))
  assert.ok(stages.indexOf('capture-draft') < stages.indexOf('tap-send'))
  assert.ok(stages.indexOf('tap-send') < stages.indexOf('visible-answer'))
  assert.ok(stages.indexOf('visible-answer') < stages.indexOf('capture-roundtrip'))
})

test('exercise rejects mismatched workspace, switched session before typing, or unlisted session', async () => {
  const path = '/data/data/com.dsharnessmobile.shell/files/home/MobileSmoke'
  const baseEvaluate = (override = {}) => async (fn, arg) => {
    if (fn === point) {
      if (arg === 'selected') return override.selected ?? 'session-1'
      if (arg === 'model') return {x:10,y:10,dpr:3,unset:false}
      return null
    }
    const src = fn.toString()
    if (src.includes('/api/')) {
      if (arg.method === 'workspace/create') {
        return {workspace:{workspaceId:'ws-1', path:override.path ?? path, sessionIds:['session-1']}}
      }
      if (arg.method === 'session/list') return {items:override.items ?? [{sessionId:'session-1'}]}
      return {records:[]}
    }
    const okEl = text => ({innerText:text, offsetHeight:20, getBoundingClientRect:() => ({x:0,y:10,width:100,height:20,top:10,bottom:30})})
    const document = {
      readyState:'complete',
      documentElement:{getAttribute:() => 'session-1'},
      querySelector:() => ({}),
      querySelectorAll:s => s.includes('contenteditable') ? [{value:marker, innerText:marker, getBoundingClientRect:() => ({x:0,y:10,width:100,height:20,top:10,bottom:30})}] : [okEl(marker), okEl(reply)]
    }
    return runInNewContext('(' + src + ')(' + JSON.stringify(arg) + ')', {
      document, innerHeight:700, window:{visualViewport:{offsetLeft:0,offsetTop:0,width:360,height:700}}
    })
  }
  await assert.rejects(exercise({
    evaluate:baseEvaluate({path:'/data/data/com.dsharnessmobile.shell/files/home/Other'}),
    path, stage:() => {}, tap:async () => false, type:async () => {}, capture:async () => {}, send:async () => {}
  }), /workspace mismatch/)

  let selectedCalls = 0
  await assert.rejects(exercise({
    evaluate:async (fn, arg) => fn === point && arg === 'selected' && ++selectedCalls >= 3 ? 'session-other' : baseEvaluate()(fn, arg),
    path, stage:() => {}, tap:async () => false, type:async () => {}, capture:async () => {}, send:async () => {}
  }), /workspace changed before typing/)

  await assert.rejects(exercise({
    evaluate:baseEvaluate({items:[{sessionId:'session-other'}]}),
    path, stage:() => {}, tap:async () => true, type:async () => {}, capture:async () => {}, send:async () => {}
  }), /session not listed/)
})
