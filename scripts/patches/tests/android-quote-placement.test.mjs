import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { versionedFixture } from './lib/fixture.mjs'
import { androidQuotePlacement as patch } from '../data/android-quote-placement.mjs'

const source = readFileSync(versionedFixture('dsh-client-ui-chat','lib','client.js'),'utf8')
const patched = patch.apply(source)
const rect = (top, height, left=20, width=180) => ({top,left,width,height,bottom:top+height,right:left+width})
// Execute the official placement callback, supplying the DOM rectangles normally
// measured by WebView. Text selection, admission, input actions are not replaced.
function place(bundle, {bridge=true, quote=true, point=null, backward=false, lines, line=rect(188,20), bottom=700, viewport=null, selection=line}={}) {
  const start = bundle.indexOf('const root=rootRef.current;const surface=surfaceRef.current;const current=target.current;')
  const end = bundle.indexOf('surface.style.visibility=`visible`', start)
  assert.ok(start>0 && end>start)
  const geom = bundle.slice(bundle.indexOf('function rectBounds('), bundle.indexOf('function sameRange('))
  const clipping = bundle.slice(bundle.indexOf('function clipToInnerScrollers('), bundle.indexOf('function useTextInteraction('))
  const sources = bundle.slice(bundle.indexOf('function selectionSources('), bundle.indexOf('function readSingleSourceSelection('))
  const slicing = bundle.slice(bundle.indexOf('function sliceRangeToSource('), bundle.indexOf('function selectedProseSlice('))
  const view = {visualViewport:viewport,...(bridge ? {androidBridge:{}} : {})}
  const rootRef = {current:{ownerDocument:{defaultView:view},getBoundingClientRect:()=>rect(0,800,0,400),offsetWidth:400,offsetHeight:800,clientTop:0,clientLeft:0,scrollLeft:0,scrollTop:0}}
  const style = {}
  const surfaceRef = {current:{style,querySelector:sel=>quote&&sel==='[data-selection-action-bar]'?{}:null,getBoundingClientRect:()=>rect(0,36,0,62)}}
  const nodes = (lines ?? [line]).map(box=>({
    nodeType:1, getBoundingClientRect:()=>box, scrollTop:0, scrollLeft:0,
    contains(node) { return node===this },
    ownerDocument:{createRange:()=>({
      selectNodeContents(node){ this.startContainer=this.endContainer=node },
      setStart(node){ this.startContainer=node }, setEnd(node){ this.endContainer=node },
      getClientRects:()=>[box],
    })},
  }))
  const source = nodes[0]
  const range = {startContainer:source,endContainer:nodes.at(-1),getClientRects:()=>[line],getBoundingClientRect:()=>selection}
  const target = {current:{point,backward,source,selection:point ? null : {source,sources:nodes,range}}}
  runInNewContext(geom+clipping+sources+slicing+';(()=>{'+bundle.slice(start,end)+'surface.style.visibility=`visible`;})()', {
    rootRef,surfaceRef,target,domVersion:{current:0},readMarkdown:()=>null,Node:{ELEMENT_NODE:1},
    available:()=>true,visibleBounds:()=>({left:0,right:400,top:30,bottom}),
  })
  return style
}
test('only Android quote selections leave clearance around the selection; no other gesture moves',()=>{
  assert.equal(place(source).top,'216px')
  assert.equal(place(source,{backward:true}).top,'144px')
  assert.equal(place(patched,{backward:true}).top,'280px')
  assert.equal(place(patched).top,'280px')
  assert.equal(place(patched,{line:rect(650,20)}).top,'542px')
  for(const opts of [{bridge:false},{quote:false},{point:{x:2,y:4}}]) {
    for (const backward of [false,true]) assert.deepEqual(place(patched,{...opts,backward}),place(source,{...opts,backward}))
  }
})
test('cross-block selection keeps the official endpoint and clears the whole selected range',()=>{
  const lines = [rect(110,20,40,110), rect(220,26,170,112)]
  for (const backward of [false,true]) {
    const opts = {backward,lines,selection:rect(110,136)}
    const positioned = place(patched,opts)
    assert.equal(positioned.left,backward ? '9px' : '251px')
    assert.equal(positioned.top,'318px')
    assert.equal(positioned.left,place(source,opts).left)
  }
})

test('the published quote action owns the selector and inserts only an admitted selection',()=>{
  const quotes = readFileSync(versionedFixture('dsh-message-quotes','lib','client.js'),'utf8')
  const start = quotes.indexOf('var QuoteSelection_module_css_default=')
  const end = quotes.indexOf('function QuotedUserText(',start)
  assert.ok(start>0 && end>start)
  const jsx = (type,props)=>({type,props})
  const render = runInNewContext(quotes.slice(start,end)+';QuoteSelectionAction',{
    react:{useMemo:fn=>fn(),useEffect:fn=>fn()}, react_jsx_runtime:{jsx,jsxs:jsx},
  })
  const calls=[]
  const props={
    useSession:fn=>fn({removed:false,subagent:null}),readText:()=> 'selected passage',
    clearSelection:()=>calls.push('clear'),dismiss:()=>calls.push('dismiss'),
    inputActions:{insertQuote:text=>{calls.push(text);return true}},
    renderSlot:()=>null, t:key=>key,
  }
  const bar=render(props)
  assert.ok(Object.hasOwn(bar.props,'data-selection-action-bar'))
  assert.ok(patched.includes('surface.querySelector("[data-selection-action-bar]")'))
  const button=bar.props.children[0]
  button.props.onPointerDown({preventDefault:()=>calls.push('preserve')})
  button.props.onClick()
  assert.deepEqual(calls,['preserve','selected passage','clear','dismiss'])
  calls.length=0
  render({...props,inputActions:{insertQuote:()=>false}}).props.children[0].props.onClick()
  assert.deepEqual(calls,[])
  assert.equal(render({...props,useSession:fn=>fn({removed:true})}),null)
  assert.deepEqual(calls,['dismiss'])
})

test('multiline selection and clipped visual viewport use the actual visible edge',()=>{
  assert.equal(place(patched,{line:rect(120,20),selection:rect(120,570)}).top,'656px')
  assert.equal(place(patched,{line:rect(120,20),selection:rect(120,780)}).top,'656px')
  assert.equal(place(patched,{line:rect(40,20),selection:rect(40,570)}).top,'38px')
  assert.equal(place(patched,{line:rect(40,20),selection:rect(-80,700)}).top,'38px')
  assert.equal(place(patched,{line:rect(40,20),selection:rect(-50,810)}).top,'656px')
  const viewport = {offsetLeft:0,width:400,offsetTop:75,height:230}
  assert.equal(place(patched,{line:rect(92,20),viewport}).top,'184px')
  assert.equal(place(patched,{line:rect(250,20),viewport}).top,'142px')
  assert.equal(place(patched,{line:rect(115,20),selection:rect(115,130),viewport}).top,'83px')
  assert.equal(place(patched,{line:rect(600,20),viewport}).visibility,'hidden')
})
test('clipping the chat by a pixel does not flip the native toolbar side',()=>{
  const viewport = {offsetLeft:0,width:400,offsetTop:0,height:800}
  for (const bottom of [699,700,701]) {
    const opts = {line:rect(40,20),selection:rect(40,660),bottom,viewport}
    assert.equal(place(patched,opts).top,'38px')
    assert.equal(place(patched,{...opts,selection:rect(40,740)}).top,(bottom-44)+'px')
  }
})
test('original ownership/rect anchor and idempotence; upstream drift fails loudly',()=>{
  assert.ok(patch.check(patched))
  assert.equal(patch.apply(patched),patched)
  assert.throws(()=>patch.apply(source.replace('const preferredY=', 'let preferredY=')),/unsupported/)
  assert.throws(()=>patch.apply(patched.replace('quoteViewport?.removeEventListener("scroll"','quoteViewport?.addEventListener("scroll"')),/partial/)
})

test('the snapshot gate rejects the old quote fallback on a cached chat bundle',()=>{
  const registry = JSON.parse(readFileSync(new URL('../registry.json',import.meta.url),'utf8'))
  const entry = registry.patches.find(item=>item.id==='android-quote-placement')
  assert.ok(entry.requiredMarkers.length)
  const stale = patched.replace(/const nativeFlippedBelow\s*=[^;]*;/,'const nativeFlippedBelow=roomBelow>0;')
  assert.notEqual(stale,patched)
  assert.ok(stale.includes(entry.marker))
  assert.ok(entry.requiredMarkers.every(marker=>patched.includes(marker)))
  assert.ok(entry.requiredMarkers.some(marker=>!stale.includes(marker)))
})

test('the full quote predicate survives the Chrome 83 snapshot transform',()=>{
  const {patches}=JSON.parse(readFileSync(new URL('../registry.json',import.meta.url),'utf8'))
  const {requiredMarkers}=patches.find(item=>item.id==='android-quote-placement')
  // This predicate must remain byte-stable under check-browser-syntax-floor --degrade.
  const emitted='const nativeFlippedBelow = nativeAbove < clearance && viewportBottom - selection.bottom > nativeAbove;'
  const handoff='const androidSelectionHandoff = view.androidBridge !== void 0 && event?.type === "pointercancel" && event.pointerType === "touch";'
  assert.ok(requiredMarkers.includes(handoff))
  const lost=patched.replace(handoff,'const androidSelectionHandoff = false;')
  assert.equal(patch.check(lost),false)
  assert.ok(requiredMarkers.some(marker=>!lost.includes(marker)))
  assert.ok(requiredMarkers.includes(emitted))
  assert.ok(patched.includes(emitted))
  const stale=emitted.replace('viewportBottom','visible.bottom')
  assert.equal(requiredMarkers.every(marker=>stale.includes(marker)),false)
})

// Execute the upstream gesture handlers with the observed Android WebView 83
// event ordering. The action itself still belongs to message-quotes.
function gestures(bundle, {android=true, claim=false, touch=true}={}) {
  const start = bundle.indexOf('let pointerSelecting=false;')
  const end = bundle.indexOf('document.addEventListener(' + String.fromCharCode(96) + 'selectionchange',start)
  assert.ok(start>0 && end>start)
  const view = android ? { androidBridge:{} } : {}
  const target = { current:null }
  const surface = { contains:()=>false }
  const root = { contains:el=>el===node }
  const node = {
    scrollLeft:0,scrollTop:0,
    closest:q=>q==='[data-text-interaction-source]' ? node : null,
    getBoundingClientRect:()=>rect(100,30),
  }
  const range={ cloneRange:()=>range, getClientRects:()=>[rect(100,30)] }
  const state={selected:false,opens:0}
  const handlers=runInNewContext(bundle.slice(start,end)+
    ';({pointerDown,pointerUp,cancel,updateSelection,contextMenu,keyDown})',{
    target,root,surface,view,document:{activeElement:null,getSelection:()=>({})},
    dismiss:()=>{target.current=null},domVersion:{current:1},readMarkdown:()=>{},
    readTextSelection:()=>state.selected ? {range} : null,
    sameRange:(a,b)=>a===b,isBackwardSelection:()=>false,selectedText:()=> 'the text',
    available:()=>true,selectionSources:()=>[node],lastSourceOf:items=>items.at(-1),
    dispatchInteraction:({trigger,readText})=>trigger==='selection' && readText()==='the text'
      ? 'quote' : claim && trigger==='contextmenu' ? 'other' : null,
    setActive:()=>{state.opens++},
  })
  const event={button:0,clientX:80,clientY:107,pointerType:touch?'touch':'mouse',target:node,composedPath:()=>[node,root]}
  return {
    start(){ handlers.pointerDown(event); state.selected=true },
    menu(){handlers.contextMenu(event)},
    selection(){handlers.updateSelection({type:'selectionchange'})},
    cancel(){handlers.cancel({...event,type:'pointercancel'})},
    escape(){handlers.keyDown({key:'Escape'})},
    clear(){state.selected=false;handlers.updateSelection({type:'selectionchange'})},
    panel:()=>target.current?.point===null ? 'quote' : target.current ? 'other' : null,
    opens:()=>state.opens,
  }
}

test('WebView 83 native toolbar takeover no longer dismisses the newly selected text action',()=>{
  for (const events of [['menu','selection','cancel'],['selection','cancel'],['selection','menu'],['cancel','selection']]) {
    const page=gestures(patched)
    page.start()
    for(const name of events) page[name]()
    assert.equal(page.panel(),'quote',events.join(' / '))
    assert.equal(page.opens(),1)
    page.clear()
    assert.equal(page.panel(),null)
  }
  const old=gestures(source)
  old.start(); old.menu(); old.selection(); old.cancel()
  assert.equal(old.panel(),null)
})

test('context menu ownership, desktop cancellation, escape and a scroll on an unchanged selection are preserved',()=>{
  const other=gestures(patched,{claim:true})
  other.start();other.menu()
  assert.equal(other.panel(),'other')
  for(const opts of [{touch:false},{android:false}]) {
    const page=gestures(patched,opts)
    page.start();page.selection();page.cancel()
    assert.equal(page.panel(),null)
  }
  const page=gestures(patched)
  page.start();page.selection();page.cancel();page.escape()
  assert.equal(page.panel(),null)
  page.start();page.cancel()
  assert.equal(page.panel(),null)
})
