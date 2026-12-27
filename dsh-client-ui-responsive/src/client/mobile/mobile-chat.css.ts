/** Phone layout for the main conversation. The embedded dock owns its own width. */
export const MOBILE_CHAT_CSS = `
html[data-dsh-device-form^="phone-"] [data-phase="active"] [data-slot="conversation.header"] > header[data-window-drag] {
  min-height: 72px;
  padding: 6px 18px 0 14px;
}
html[data-dsh-device-form^="phone-"] [data-conversation-variant="main"] {
  --dsh-composer-side-clearance: 10px;
}
html[data-dsh-device-form^="phone-"] [data-conversation-variant="main"] [data-chat-aside] + div > div[tabindex="-1"] {
  /* RC ChatView: aside, clip root, list, then column + fold spacer.
     Keep the whole scrollport and the end reserve for a docked Session panel. */
  padding: 10px 16px 8px;
}
html[data-dsh-device-form^="phone-"] [data-conversation-variant="main"] [data-chat-history] > button {
  min-height: 44px;
  align-items: center;
}
html[data-dsh-device-form^="phone-"] [data-conversation-variant="main"] [data-chat-flow-kind="user"] [class$="_userRow"] {
  gap: 2px;
}
/* Preserve the zero margins of empty/hidden rows and the 44px steering
   reservation. Change the upstream row-local token, never an inherited gap
   on the entire history. */
html[data-dsh-device-form^="phone-"] [data-conversation-variant="main"] [data-slot="conversation.chat.flow"] > [data-chat-flow-kind="turn-process"],
html[data-dsh-device-form^="phone-"] [data-conversation-variant="main"] [data-slot="conversation.chat.flow"] > [data-chat-flow-kind="turn-process"] + [data-chat-flow-key]:not([hidden]):not([data-chat-steering-batch]),
html[data-dsh-device-form^="phone-"] [data-conversation-variant="main"] [data-slot="conversation.chat.flow"] > [data-chat-flow-kind="turn-process"]:not([data-chat-empty]) + [data-submission-echo],
html[data-dsh-device-form^="phone-"] [data-conversation-variant="main"] [data-slot="conversation.chat.flow"] > [data-chat-flow-kind="turn-process"]:not([data-chat-empty]) + [data-pending-steering] {
  --dsh-chat-flow-gap: 10px;
}

/* A translucent suggestion menu can expose text from the chat on WebViews
   without backdrop filtering or inset shorthand. Keep this on the material
   layer of the in-card trigger, away from portaled model and workspace menus. */
html[data-dsh-device-form^="phone-"] [data-composer-card] [data-trigger-menu][data-menu-material="translucent"] > [aria-hidden="true"]:first-child {
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  background: var(--dsw-alias-bg-layer-2, #fff);
  backdrop-filter: none;
}
html[data-dsh-device-form^="phone-"] [data-composer-card] [data-trigger-menu] > [role="listbox"] {
  overscroll-behavior-y: contain;
}

/* With less than a button's height above the composer, dock the return
   action beside it. Reserve the lane even when following the tail so the
   editor does not rewrap as scrolling begins. The icon keeps its ARIA name. */
@container dsh-conversation-scroll (min-width: 480px) and (max-height: 190px) {
  html[data-dsh-device-form="phone-landscape"] [data-conversation-variant="main"] [data-composer-seat] {
    margin-right: 50px;
  }
  html[data-dsh-device-form="phone-landscape"] [data-conversation-variant="main"] [class$="_toBottomSlot"] {
    --dsh-chat-back-bottom: calc(50cqh - 22px);
    padding-right: 4px;
  }
  html[data-dsh-device-form="phone-landscape"] [data-conversation-variant="main"] [class$="_toBottomSlot"] > button::before {
    display: none;
  }
}

/* WebView 83 ignores the entire :is([data-conversation-scroll] *) rule.
   A second vertical scrollport breaks both history anchoring and gestures. */
@supports not selector(:is(*)) {
  [data-conversation-scroll] [data-chat-aside] + div,
  [data-conversation-scroll] [data-chat-aside] + div > div[tabindex="-1"] {
    flex: 0 0 auto;
    min-height: auto;
    overflow: visible;
  }
  [data-conversation-scroll] [data-chat-aside] + div > div[tabindex="-1"] > [data-chat-flow] {
    overflow-wrap: anywhere;
  }
}
`
