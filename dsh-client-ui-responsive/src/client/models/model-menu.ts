/**
 * ModelSelect 0.4 mounts a body portal. ComposerPopupGuard owns the trigger,
 * IME bounds and translation. Apply its cap in landscape too, and give older
 * WebViews a visible starting box before the guard's first frame.
 */
const SURFACE = '[data-model-menu][data-menu-material="translucent"]'
const COMMAND = '[data-composer-card] [data-plugin="@deepseek-ai/dsh-client-ui-commands"] [data-menu-material]'
// Every upstream locale includes the command token. German uses "/model-Optionen".
const SLASH = `${COMMAND}[aria-label~="/model"], ${COMMAND}[aria-label|="/model"]`
const SLASH_LIST = `${COMMAND} > [role="listbox"][aria-label~="/model"]`

const CSS_TEXT = `
html body [data-document-portal] > ${SURFACE} {
  max-width: var(--dsh-mobile-popup-max-width, min(92vw, 340px)) !important;
  /* A trigger at the top edge has no room above it. Reserve the search,
     heading and one choice instead of reducing a populated card to padding. */
  --dsh-model-room: calc(100vh - 80px - max(var(--dsh-android-page-ime-target, 0px), var(--dsh-android-page-ime-overlap, 0px)));
  max-height: max(min(104px, var(--dsh-model-room)), var(--dsh-mobile-menu-max-height, min(360px, calc(100vh - 24px)))) !important;
  overflow-y: auto;
  overscroll-behavior-y: contain;
}
@supports not (position-area: top span-left) {
  body ${SURFACE} {
    top: auto;
    bottom: 8px;
    left: 8px;
    right: auto;
    margin: 0;
  }
}
/* Give the model pane a bounded inline size. Measuring fit-content on every
   provider and model is unnecessary, and makes the card jump while typing. */
body ${SURFACE}[role="group"]:not([tabindex]) {
  width: min(340px, 92vw);
}
/* PopupSelectView puts the cap on the listbox. Leave room for its search
   input and the card padding even when the keyboard leaves the layout intact. */
html body ${SLASH_LIST} {
  max-height: max(56px, calc(var(--dsh-mobile-menu-max-height, 320px) - 42px)) !important;
}
body ${SURFACE} > [role="menu"].scrollable:not([hidden]),
${SLASH_LIST}:not(:empty) {
  min-height: 56px;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  scroll-padding-top: 22px;
}
/* With multiple provider errors the outer surface scrolls. Keep at least
   one available row on screen while the user reads or retries warnings. */
body ${SURFACE} > [role="menu"].scrollable:not([hidden]) {
  position: sticky;
  bottom: 0;
  background: var(--dsw-alias-bg-module-platform);
}
/* Upstream model rows reserve 34px including 10px padding. Keep real buttons,
   refs and search order. Only defer layout of off-screen, inactive contents. */
body ${SURFACE} [data-menu-group] > [role="menuitemradio"]:not([data-highlighted]):not([aria-checked="true"]) {
  content-visibility: auto;
  contain-intrinsic-size: 0 24px;
}
body ${SURFACE} > [aria-hidden="true"]:first-child {
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
}
`

/** The upstream layout effect runs before the guard fits the card. After
 * a shrink, reveal only the active row and scroll only the inner viewport. */
function revealActive(menu: HTMLElement): void {
  const list = menu.querySelector<HTMLElement>('.scrollable[role="menu"]:not([hidden]), [role="listbox"]')
  if (!list || list.clientHeight <= 0) return
  const active = menu.querySelector('[role="searchbox"]')?.getAttribute('aria-activedescendant')
  const row = active ? document.getElementById(active) : list.querySelector<HTMLElement>('[data-highlighted], [aria-selected="true"]')
  if (!row || !list.contains(row)) return
  const bounds = list.getBoundingClientRect()
  const item = row.getBoundingClientRect()
  const heading = row.closest('[data-menu-group]')?.querySelector<HTMLElement>('[data-menu-group-heading]')
  const top = bounds.top + (heading?.offsetHeight ?? 0)
  if (item.bottom > bounds.bottom) list.scrollTop += Math.ceil(item.bottom - bounds.bottom)
  else if (item.top < top) list.scrollTop -= Math.ceil(top - item.top)
}

/** Attach once for the responsive plugin's lifetime. Watch only direct body
 * portal mounts. Never scan the transcript or subscribe to row/scroll events. */
export function installModelMenu(): () => void {
  if (window.androidBridge === undefined && !document.documentElement.hasAttribute('data-dsh-mobile-form')) return () => {}
  const style = document.createElement('style')
  style.setAttribute('data-plugin', 'android-model-menu')
  style.textContent = CSS_TEXT
  document.head.appendChild(style)
  const mounted = new Set<HTMLElement>()
  const resize = new ResizeObserver(entries => {
    for (const { target } of entries) {
      if (target instanceof HTMLElement && target.isConnected && mounted.has(target)) revealActive(target)
    }
  })
  const observe = (menu: HTMLElement): void => {
    if (mounted.has(menu)) return
    mounted.add(menu)
    resize.observe(menu)
  }

  // Every MenuSurface has a direct body backing. The /model card itself
  // lives under the composer and has no listbox until its request succeeds.
  const visit = (nodes: Iterable<Node>): void => {
    let hasBacking = false
    for (const node of nodes) {
      if (!(node instanceof HTMLElement) || !node.isConnected) continue
      if (node.hasAttribute('data-document-portal')) {
        const menu = node.querySelector<HTMLElement>(SURFACE)
        if (menu) observe(menu)
      }
      if (node.hasAttribute('data-menu-backing')) hasBacking = true
    }
    if (hasBacking) {
      for (const menu of document.querySelectorAll<HTMLElement>(SLASH)) observe(menu)
    }
  }
  const portals = new MutationObserver(records => {
    for (const menu of mounted) {
      if (!menu.isConnected) {
        resize.unobserve(menu)
        mounted.delete(menu)
      }
    }
    visit(records.flatMap(record => [...record.addedNodes]))
  })
  portals.observe(document.body, { childList: true })
  visit(document.body.children)
  return () => {
    portals.disconnect()
    resize.disconnect()
    mounted.clear()
    style.remove()
  }
}
