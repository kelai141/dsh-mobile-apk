// Keep the official text-interaction owner and QuoteSelectionAction; only place
// their surface outside Android's native floating toolbar/selection handles.
const marker = 'dsh-mobile Android quote placement'
const bounds = 'const visible=visibleBounds(root,current.source,view);'
const preferredY = 'const preferredY=current.point===null&&above>=visible.top&&(current.backward||below+size.height>visible.bottom)?above:below;'
const mount = 'view.addEventListener(`resize`,schedulePlacement);'
const unmount = 'view.removeEventListener(`resize`,schedulePlacement);'
const guard = 'view.androidBridge!==void 0&&current.point===null&&surface.querySelector("[data-selection-action-bar]")!==null'
const changes = [
  [bounds, bounds + '/* ' + marker + ' */const androidQuote=' + guard + ';' +
    'const viewport=androidQuote?view.visualViewport:null;if(viewport){' +
    'visible.left=Math.max(visible.left,viewport.offsetLeft);visible.right=Math.min(visible.right,viewport.offsetLeft+viewport.width);' +
    'visible.top=Math.max(visible.top,viewport.offsetTop);visible.bottom=Math.min(visible.bottom,viewport.offsetTop+viewport.height);}'],
  [preferredY, preferredY.replace('const preferredY','let preferredY') +
    'if(androidQuote){const selection=current.selection.range.getBoundingClientRect();' +
    'const roomAbove=selection.top-visible.top,roomBelow=visible.bottom-selection.bottom;' +
    // Leave room even when the OEM toolbar flips below a selection near the
    // top. Stay near the passage on tall screens rather than jumping to the footer.
    'const clearance=72;if(roomBelow>=size.height+clearance)preferredY=selection.bottom+clearance;' +
    'else if(roomAbove>=size.height+clearance)preferredY=selection.top-clearance-size.height;' +
    'else{const viewportTop=viewport?viewport.offsetTop:0;' +
    // Estimate the native toolbar side from the WebView viewport. Clipping
    // the chat pane must only constrain the position of the quote action.
    'const viewportBottom=viewport?viewportTop+viewport.height:(view.innerHeight||visible.bottom);' +
    'const nativeAbove=Math.max(0,selection.top-viewportTop);' +
    // Keep the complete predicate in the same form before and after Chrome 83 lowering.
    'const nativeFlippedBelow = nativeAbove < clearance && viewportBottom - selection.bottom > nativeAbove;' +
    'preferredY=nativeFlippedBelow?visible.top+gap:visible.bottom-gap-size.height;}}'],
  [mount, mount + 'const quoteViewport=view.androidBridge!==void 0?view.visualViewport:null;' +
    'quoteViewport?.addEventListener("resize",schedulePlacement);quoteViewport?.addEventListener("scroll",schedulePlacement);'],
  [unmount, unmount + 'quoteViewport?.removeEventListener("resize",schedulePlacement);quoteViewport?.removeEventListener("scroll",schedulePlacement);'],
]
const once = (s, anchor) => s.includes(anchor) && s.indexOf(anchor) === s.lastIndexOf(anchor)
const check = (s) => once(s, marker) && changes.every(([, after]) => once(s, after))

export const androidQuotePlacement = {
  file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js',
  scope: 'engine',
  check,
  apply(source) {
    if (check(source)) return source
    if (source.includes(marker) || !changes.every(([before]) => once(source, before))) {
      throw new Error('android-quote-placement: unsupported or partial text-interaction placement')
    }
    return changes.reduce((s, [before, after]) => s.replace(before, () => after), source)
  },
}
