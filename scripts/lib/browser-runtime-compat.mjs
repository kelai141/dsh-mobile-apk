// These helpers are serialized only into their own module factories. Never
// change Element.prototype, NodeList, or the shared Harness primitives object.
function dshVisibleChatRows(root, selector, first) {
  if (!root) return null
  if (globalThis.CSS?.supports?.('selector(:not([hidden] *))')) {
    return first ? root.querySelector(selector) : root.querySelectorAll(selector)
  }
  const rows = []
  for (const row of root.querySelectorAll(selector.slice(0, -':not([hidden] *)'.length))) {
    if (row.closest('[hidden]')) continue
    if (first) return row
    rows.push(row)
  }
  if (first) return null
  // The viewport binary-searches its flow rows via NodeList.item().
  rows.item = i => rows[i] ?? null
  return rows
}

// The subscriptions badge still imports a removed primitives hook. It mounts
// even when no provider is selected. Keep its fixed body portal and dismissal.
function useBadgePosition({ open, anchorRef, panelRef, gap, margin }) {
  const [position, setPosition] = react.useState(null)
  react.useLayoutEffect(() => {
    const anchor = anchorRef.current
    const panel = panelRef.current
    if (!open || !anchor || !panel) {
      setPosition(null)
      return
    }
    const viewport = window.visualViewport
    function update() {
      const rect = anchor.getBoundingClientRect()
      const left = (viewport?.offsetLeft ?? 0) + margin
      const top = (viewport?.offsetTop ?? 0) + margin
      const width = Math.max(1, (viewport?.width ?? window.innerWidth) - 2 * margin)
      const bottom = top + (viewport?.height ?? window.innerHeight) - 2 * margin
      const above = rect.top - gap - top
      const below = bottom - rect.bottom - gap
      const height = Math.min(panel.scrollHeight + panel.offsetHeight - panel.clientHeight, 560)
      const up = above >= height || above >= below
      const maxHeight = Math.max(1, Math.min(560, up ? above : below))
      setPosition({
        left: Math.max(left, Math.min(rect.left, left + width - panel.offsetWidth)),
        top: up ? Math.max(top, rect.top - gap - Math.min(height, maxHeight)) : rect.bottom + gap,
        minWidth: Math.min(300, width), maxWidth: Math.min(440, width), maxHeight,
      })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(anchor)
    observer.observe(panel)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
    }
  }, [open, anchorRef, panelRef, gap, margin])
  return position
}

const query = /\b(this\.elements\??\.list|row|list)\.querySelector(All)?\((`\[data-(?:chat-|step-process-content)[^`$]*:not\(\[hidden\] \*\)`)\)/g
// Only rc.1's inline HoverCard focus handler invokes the pseudo-class as a
// DOM selector. Unsupported CSS rules can be discarded, matches() would throw.
const primitives = 'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-primitives`,deps:['
const focusHandler = 'onFocus:inline?event=>{if(!disabled&&'
const focusMatch = 'event.target.matches(`:focus-visible`))'
const guardedFocus = focusHandler + 'globalThis.CSS?.supports?.("selector(:focus-visible)")&&' + focusMatch
const animations = 'panelRef.current.getAnimations({subtree:true}).filter('
const badge = '(0, __deepseek_ai_dsh_client_ui_primitives.useAnchoredPosition)('

export function lowerBrowserRuntime(rel, text) {
  if (!rel.endsWith('lib/client.js')) return text
  if (text.includes('@deepseek-ai/dsh-client-ui-chat') && text.includes(':not([hidden] *)')) {
    const next = text.replace(query, (_, root, all, selector) =>
      'dshVisibleChatRows(' + root + ', ' + selector + ', ' + !all + ')')
    if (next !== text) {
      const factory = 'factory:require=>{'
      if (text.split(factory).length !== 2) throw new Error('Review chat factory: ' + rel)
      text = next.replace(factory, () => factory + dshVisibleChatRows.toString() + '\n')
    }
  }
  if (text.includes(primitives)) {
    const focus = focusHandler + focusMatch
    const hits = text.split(focus).length - 1
    const guarded = text.split(guardedFocus).length - 1
    if (hits + guarded !== 1) throw new Error('Review primitives HoverCard focus handler: ' + rel)
    if (hits) text = text.replace(focus, guardedFocus)
  }
  if (text.includes('@deepseek-ai/dsh-client-ui-sidebar-right') && text.includes(animations)) {
    text = text.replace(animations, '(panelRef.current.getAnimations?.({subtree:true}) ?? []).filter(')
  }
  if (text.includes('dsh-plugin-subscriptions') && text.includes(badge)) {
    text = text.replace(badge, () =>
      '(__deepseek_ai_dsh_client_ui_primitives.useAnchoredPosition ?? ' + useBadgePosition.toString() + ')(')
  }
  return text
}
