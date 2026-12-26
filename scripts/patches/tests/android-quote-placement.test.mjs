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
function place(bundle, {bridge=true, quote=true, point=null, line=rect(188,20), bottom=700, viewport=null, selection=line}={}) {
  const start = bundle.indexOf('const root=rootRef.current;const surface=surfaceRef.current;const current=target.current;')
  const end = bundle.indexOf('surface.style.visibility=`visible`', start)
  assert.ok(start>0 && end>start)
  const geom = bundle.slice(bundle.indexOf('function rectBounds('), bundle.indexOf('function sameRange('))
  const view = {visualViewport:viewport,...(bridge ? {androidBridge:{}} : {})}
  const rootRef = {current:{ownerDocument:{defaultView:view},getBoundingClientRect:()=>rect(0,800,0,400),offsetWidth:400,offsetHeight:800,clientTop:0,clientLeft:0,scrollLeft:0,scrollTop:0}}
  const style = {}
  const surfaceRef = {current:{style,querySelector:sel=>quote&&sel==='[data-selection-action-bar]'?{}:null,getBoundingClientRect:()=>rect(0,36,0,62)}}
  const target = {current:{point,source:{getBoundingClientRect:()=>line,scrollTop:0,scrollLeft:0},selection:{range:{getClientRects:()=>[line],getBoundingClientRect:()=>selection}}}}
  runInNewContext(geom+';(()=>{'+bundle.slice(start,end)+'surface.style.visibility=`visible`;})()', {rootRef,surfaceRef,target,available:()=>true,visibleBounds:()=>({left:0,right:400,top:30,bottom})})
  return style
}
test('only Android quote selections leave clearance around the selection; no other gesture moves',()=>{
  assert.equal(place(source).top,'144px')
  assert.equal(place(patched).top,'280px')
  assert.equal(place(patched,{line:rect(650,20)}).top,'542px')
  for(const opts of [{bridge:false},{quote:false},{point:{x:2,y:4}}]) assert.deepEqual(place(patched,opts),place(source,opts))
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
  // Captured from the staged RC2 chat client after check-browser-syntax-floor --degrade.
  const emitted='const nativeFlippedBelow = nativeAbove < clearance && viewportBottom - selection.bottom > nativeAbove;'
  assert.ok(requiredMarkers.includes(emitted))
  assert.ok(patched.includes(emitted))
  const stale=emitted.replace('viewportBottom','visible.bottom')
  assert.equal(requiredMarkers.every(marker=>stale.includes(marker)),false)
})
