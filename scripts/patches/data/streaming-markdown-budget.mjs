import { replaceOnce } from '../lib/replace-once.mjs'

// Keep the upstream parser and frozen DOM. Only an append to a *large active
// tail* can wait for the next frame. An open code fence already has a cheaper
// incremental path. Replacements, label changes and the settled tree bypass it.
const marker = 'dsh-mobile streaming markdown budget'
const guards = [
  'parser=new IncrementalMarkdownParser(parseGfm);',
  'this.openFence=this.openFenceState(text,base,tail,this.cached.frozen);',
  'const{frozen,tail,generation}=this.parser.update(text);',
  'streamRef.current=null;return renderSettled(text,labels,fileMentions,pathImages,omitHtml,textInteractionSource)',
  'streamRef.current=new StreamingRenderer(labels,omitHtml);',
  'const MarkdownText=(0,react.memo)(function MarkdownText(',
]
const entry = 'render(text){if(text===this.lastText)return this.lastRendered;'
const done = 'this.lastText=text;this.lastRendered=children;return this.lastRendered'
const label = 'const streamLabelsRef=(0,react.useRef)(labels);'
const end = 'return streamRef.current.render(text)},[text,streaming,labels,fileMentions,pathImages,omitHtml,textInteractionSource]);'
const edits = [
  // The newest input can differ from the parsed text. Update it even on a
  // rollback to the rendered version so the next append starts there.
  [entry, '/* ' + marker + ' */nextFrame=0;lastInput=null;render(text){' +
    'const previous=this.lastInput;this.lastInput=text;if(text===this.lastText)return this.lastRendered;' +
    'if(this.nextFrame>performance.now()&&previous!==null&&text.startsWith(previous))return this.lastRendered;'],
  [done, 'const active=text.length-this.parser.tailStart;' +
    'this.nextFrame=active>=2048&&this.parser.openFence===null?performance.now()+(active>=8192?120:64):0;' + done],
  // Reuse the renderer's own label identity instead of keeping two copies.
  [label, 'const[frame,advance]=(0,react.useReducer)(n=>n+1,0);'],
  ['streamLabelsRef.current!==labels', 'streamRef.current.labels!==labels'],
  ['streamLabelsRef.current=labels}', '}'],
  [end, 'return streamRef.current.render(text)},[text,streaming,labels,fileMentions,pathImages,omitHtml,textInteractionSource,frame]);' +
    'const due=streaming&&streamRef.current.lastText!==text?streamRef.current.nextFrame:0;' +
    // One fixed deadline per rendered tail, never a debounce reset by new input.
    // The callback advances the current props, so it cannot replay queued text.
    '(0,react.useEffect)(()=>{if(!due)return;const id=setTimeout(advance,Math.max(0,Math.ceil(due-performance.now())));' +
    'return()=>clearTimeout(id)},[due,frame]);'],
]
const once = (source, text) => source.includes(text) && source.indexOf(text) === source.lastIndexOf(text)
const intact = source => guards.every(anchor => once(source, anchor))

export const streamingMarkdownBudget = {
  file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/client.js',
  scope: 'engine',
  check(source) {
    return once(source, marker) && intact(source) &&
      edits.filter(([, after]) => after.length > 1).every(([, after]) => once(source, after)) &&
      !source.includes('streamLabelsRef.current=labels}')
  },
  apply(source) {
    if (streamingMarkdownBudget.check(source)) return source
    if (source.includes(marker) || source.includes('this.nextFrame=active>=') || !intact(source)) {
      throw new Error('streaming-markdown-budget: parser guard or renderer drift')
    }
    const result = edits.reduce((text, [before, after]) => replaceOnce(text, before, after), source)
    if (!streamingMarkdownBudget.check(result)) throw new Error('streaming-markdown-budget: incomplete patch')
    return result
  },
}
