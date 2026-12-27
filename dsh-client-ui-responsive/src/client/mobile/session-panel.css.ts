/** Keep the upstream session header slot tree and focus targets intact. */
export const SESSION_PANEL_CSS = `
[data-dsh-panel-title] {
  position: relative;
  z-index: 2;
}
/* Keep remaining legacy actions (preset, savepoint and third parties) in the
   title cluster. The title, not the actions, takes the ellipsis. */
[data-dsh-panel-title] > :first-child {
  mask-image: none !important;
  overflow: visible !important;
  -webkit-mask-image: none !important;
}
[data-dsh-panel-title] > :first-child > :has(> [data-slot="conversation.session.header.actions"]) {
  max-width: 100%;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scrollbar-width: none;
}
[data-dsh-panel-title] [data-slot="conversation.session.header.actions"] > [data-slot-item] > span[title] {
  display: inline-flex;
  max-width: 6em;
}
[data-dsh-panel-tabs] {
  box-sizing: border-box;
  min-height: 44px;
  align-items: center !important;
  padding-inline-end: 54px;
  column-gap: 10px !important;
}
[data-dsh-panel-tabs] [data-conversation-tabs] { column-gap: 20px; }
[data-dsh-panel-title] button[data-dsh-panel-side] {
  position: absolute;
  top: var(--dsh-toggle-top);
  left: auto;
  right: var(--dsh-toggle-right);
  min-width: 44px;
  min-height: 44px;
  width: max-content;
  padding: 0 5px 0 3px;
  box-sizing: border-box;
  touch-action: manipulation;
  border-radius: var(--dsw-radius-md, 10px);
}
button[data-dsh-panel-side]::after {
  content: '';
  pointer-events: none;
  width: 0;
  height: 0;
  border-left: 4px solid transparent;
  border-right: 4px solid transparent;
  border-top: 5px solid currentColor;
  margin-left: 4px;
  transition: transform var(--motion);
}
button[data-dsh-panel-side="up"][aria-expanded="false"]::after,
button[data-dsh-panel-side="down"][aria-expanded="true"]::after { transform: rotate(180deg); }

/* Preserve the genuine running icons and numbers while the card is open.
   Hide the optional source name even in wide phone landscape. */
button[data-dsh-counted] > :first-child { display: none; }
button[data-dsh-counted] > [data-dsh-running-part] {
  display: flex;
  grid-template-columns: none;
}
button[data-dsh-counted] > [data-dsh-running-part] > span {
  visibility: visible;
  opacity: 1;
  padding: 0 6px;
}
button[data-dsh-counted] > [data-dsh-running-part] > span > :nth-child(2) { display: none; }
button[data-dsh-running-total] > [data-dsh-running-part] {
  position: absolute;
  opacity: 0;
  pointer-events: none;
}
button[data-dsh-running-total]::before {
  content: attr(data-dsh-running-total);
  margin-inline-end: 5px;
  padding: 0 5px;
  border-radius: 1em;
  line-height: 1.55;
  background: var(--dsw-alias-interactive-bg-hover, rgb(128 128 128 / 22%));
  font-variant-numeric: tabular-nums;
}

/* rc.1 renders the decorative glow last, after the two accessible labels.
   Keep its own ResizeObserver, timing, reduced motion and animated beads.
   Old WebViews need physical edges, a prefixed mask and square bead boxes. */
@supports not (aspect-ratio: 1) {
  button[data-dsh-panel-side]:not([data-dsh-css-glow]) > span:last-child[aria-hidden="true"],
  button[data-dsh-panel-side]:not([data-dsh-css-glow]) > span:last-child[aria-hidden="true"] > span {
    top: 0;
    right: 0;
    bottom: 0;
    left: 0;
    overflow: hidden;
  }
  button[data-dsh-panel-side] > span:last-child[aria-hidden="true"] > span {
    -webkit-mask: linear-gradient(#000, #000) content-box, linear-gradient(#000, #000);
    -webkit-mask-composite: xor;
  }
  button[data-dsh-panel-side] > span:last-child[aria-hidden="true"] > span[data-active] > span::before {
    content: '';
    display: block;
    padding-top: 100%;
  }
}

/* Keep the official controller's observed box empty only on engines without
   setKeyframes. Its decorative child follows the button's actual perimeter. */
button[data-dsh-css-glow] > span:last-child[aria-hidden="true"] {
  position: static;
  width: 0;
  height: 0;
  overflow: visible;
}
@media (prefers-reduced-motion: no-preference) {
  @keyframes dsh-panel-orbit { to { transform: rotate(1turn); } }
  button[data-dsh-css-glow][data-running] > span:last-child[aria-hidden="true"] > span {
    display: block;
    top: 0;
    right: 0;
    bottom: 0;
    left: 0;
    overflow: hidden;
    -webkit-mask: linear-gradient(#000, #000) content-box, linear-gradient(#000, #000);
    -webkit-mask-composite: xor;
  }
  button[data-dsh-css-glow][data-running] > span:last-child[aria-hidden="true"] > span::before {
    content: '';
    position: absolute;
    width: 160%;
    height: 0;
    padding-top: 160%;
    left: -30%;
    top: 50%;
    margin-top: -80%;
    background: conic-gradient(transparent 65%, currentColor 99%, transparent);
    animation: dsh-panel-orbit 2.4s linear infinite;
  }
}

@supports not (scale: 1) {
  @media (prefers-reduced-motion: no-preference) {
    @keyframes dsh-panel-emphasize {
      from { transform: scale(1.25); }
      to { transform: scale(1); }
    }
    button[data-dsh-counted] [data-dsh-running-part] [style*="--digits"] > span {
      animation: dsh-panel-emphasize .52s cubic-bezier(.3, 1.6, .5, 1);
    }
  }
}

/* Phones always use the official overlay, not the desktop dock preference.
   Neither the transcript width nor the user's pinned setting should change. */
[data-dsh-panel-owner] [data-session-panel-probe] { max-width: 0 !important; }
[data-dsh-panel-owner] [data-conversation-content] { --dsh-chat-end-reserve: 0px !important; }
[data-dsh-panel-owner] [data-chat-aside] {
  container-type: normal;
  z-index: 24;
}
/* Keep outside taps off the transcript while leaving the upstream pointer
   dismiss listener in charge. No synthetic click, focus target or scroll lock. */
[data-dsh-panel-shield]::before {
  content: '';
  position: fixed;
  inset: 0 0 var(--dsh-shield-bottom, 0px) 0;
  pointer-events: auto;
  touch-action: none;
  /* Cut out only the toggle, not its title row: an upward card can cover it. */
  clip-path: polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0,
    var(--dsh-shield-toggle-l) var(--dsh-shield-toggle-t), var(--dsh-shield-toggle-r) var(--dsh-shield-toggle-t),
    var(--dsh-shield-toggle-r) var(--dsh-shield-toggle-b), var(--dsh-shield-toggle-l) var(--dsh-shield-toggle-b),
    var(--dsh-shield-toggle-l) var(--dsh-shield-toggle-t));
}
aside[data-session-panel="overlay"][data-dsh-phone-panel] {
  position: fixed;
  box-sizing: border-box;
  inset: var(--dsh-panel-top, auto) auto var(--dsh-panel-bottom, auto) var(--dsh-panel-left);
  width: var(--dsh-panel-width);
  max-height: var(--dsh-panel-height);
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  touch-action: pan-y;
  overflow-wrap: anywhere;
  /* The two local covers travel with the list. At either end they obscure
     only that edge's hint, and both are hidden on a short list. No scroll
     listener / hit target, and text paints above the background. */
  --dsh-edge-cover: linear-gradient(var(--dsw-alias-bg-layer-1), var(--dsw-alias-bg-layer-1));
  background-image:
    var(--dsh-edge-cover), var(--dsh-edge-cover),
    radial-gradient(ellipse at top, currentColor -240%, transparent 70%),
    radial-gradient(ellipse at bottom, currentColor -240%, transparent 70%);
  background-size: 100% 12px, 100% 12px, 76% 12px, 76% 12px;
  background-position: center top, center bottom, center top, center bottom;
  background-attachment: local, local, scroll, scroll;
  background-repeat: no-repeat;
}
/* The upstream sticky slot tracks the scrollport. Keep its query containers
   intact and cover the entire transcript, including short conversations. */
@supports not (inset: 0) {
  [data-dsh-panel-owner] [data-conversation-scroll] [data-chat-aside] {
    position: sticky;
    top: 0;
    height: 0;
  }
  [data-dsh-panel-shield]::before {
    top: 0;
    right: 0;
    bottom: var(--dsh-shield-bottom, 0px);
    left: 0;
  }
  aside[data-session-panel="overlay"][data-dsh-phone-panel] {
    top: var(--dsh-panel-top, auto);
    right: auto;
    bottom: var(--dsh-panel-bottom, auto);
    left: var(--dsh-panel-left);
  }
}
[data-dsh-panel-shield="scroll"]::before,
[data-dsh-panel-shield="scroll"] aside[data-session-panel="overlay"][data-dsh-phone-panel] {
  position: absolute;
}

/* Legacy WebView: retain the upstream card, its actions and scroll container. */
body > [role="menu"][data-context-menu][data-dsh-env-menu] {
  /* WebView 83 ignores inset. Reset the unused edges of the upstream portal. */
  top: var(--dsh-env-top, auto);
  right: auto;
  bottom: var(--dsh-env-bottom, auto);
  left: var(--dsh-env-left);
  min-width: min(144px, var(--dsh-env-max-width));
  max-width: min(360px, var(--dsh-env-max-width));
  max-height: var(--dsh-env-height);
  align-self: auto;
  justify-self: auto;
}
body > [data-dsh-env-paused],
aside[data-dsh-panel-paused] { visibility: hidden; pointer-events: none; }

/* A desktop row is 28px tall. Leave more room between adjacent touch targets.
   On a split screen, elapsed time otherwise leaves just a couple of glyphs. */
[data-dsh-phone-panel] [data-activity-row],
[data-dsh-phone-panel] [data-activity-fold] { min-height: 36px; }
[data-dsh-panel-narrow] [data-activity-row] > :first-child {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr);
  gap: 0 6px;
}
[data-dsh-panel-narrow] [data-activity-text] {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  white-space: normal;
  overflow-wrap: anywhere;
}
[data-dsh-panel-narrow] [data-activity-time] { grid-column: 2; }
`
