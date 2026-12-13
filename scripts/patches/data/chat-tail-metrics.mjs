// In the pinned client, reclaimBelow returns without a write for a missing or
// empty spacer. Reuse only this call's measurement, never a previous frame's.
const marker = 'dsh-mobile chat tail metrics'
const method = 'scrollToBottom(follow,behavior=`instant`)'
const original = method +
  '{const metrics=this.metrics();if(metrics===null||this.elements===null)return null;' +
  'this.observation={top:metrics.top,landing:null};this.reclaimBelow();' +
  'const landing={metrics:follow.toBottom(this.elements.scroller,scrollMetrics(this.elements.scroller),behavior),' +
  'position:null,turn:this.latestTurn};this.observation={top:landing.metrics.top,landing};return landing}'
const patched = original
  .replace('this.reclaimBelow();', '/* ' + marker + ' */let current=metrics;' +
    'if(this.spacerHeight()!==0){this.reclaimBelow();current=scrollMetrics(this.elements.scroller)}')
  .replace(',scrollMetrics(this.elements.scroller),behavior)', ',current,behavior)')

// A change to any fast-path assumption needs review at the engine upgrade.
const guards = [
  method,
  'metrics(){const scroller=this.elements?.scroller;if(scroller===void 0)return null;return scrollMetrics(scroller)}',
  'spacerHeight(){const spacer=this.elements?.spacer;return spacer==null?0:Number.parseFloat(spacer.style.height)||0}',
  'reclaimBelow(){const elements=this.elements;if(elements===null||elements.spacer===null)return;' +
    'const current=this.spacerHeight();if(current===0||this.motion.foldActive())return;',
]
const once = (s, anchor) => s.indexOf(anchor) !== -1 && s.indexOf(anchor) === s.lastIndexOf(anchor)
const intact = (s) => guards.every(anchor => once(s, anchor))
const check = (s) => once(s, marker) && s.includes(patched) && intact(s)

export const chatTailMetrics = {
  file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js',
  scope: 'engine',
  check,
  apply(source) {
    if (check(source)) return source
    if (source.includes(marker) || !source.includes(original) || !intact(source)) {
      throw new Error('chat-tail-metrics: expected one intact viewport and spacer guard')
    }
    return source.replace(original, () => patched)
  },
}
