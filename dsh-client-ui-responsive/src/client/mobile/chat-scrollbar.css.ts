/** Hide the native track only while the passive Android indicator is bound. */
export const CHAT_SCROLLBAR_CSS = `
[data-conversation-scroll][data-dsh-chat-scroll] {
  scrollbar-width: none;
  scrollbar-gutter: auto;
}
[data-conversation-scroll][data-dsh-chat-scroll]::-webkit-scrollbar {
  display: none;
}
[data-dsh-chat-track] {
  position: absolute;
  top: 0;
  right: 2px;
  bottom: 0;
  width: 3px;
  z-index: 7;
  pointer-events: none;
  user-select: none;
  overflow: hidden;
  contain: strict;
  opacity: 0;
  transition: opacity 180ms ease-out;
}
[data-dsh-chat-track][data-visible] {
  opacity: 1;
  transition-duration: 70ms;
}
[data-dsh-chat-track] > div {
  background: var(--dsw-alias-scrollbar-hover-l2, currentColor);
  border-radius: 2px;
}
[data-dsh-chat-track][data-visible] > div {
  transition: height 180ms ease-out;
}
[data-dsh-chat-track][data-visible][data-resizing] > div {
  transition: height 180ms ease-out, transform 180ms ease-out;
}
@media (prefers-reduced-motion: reduce) {
  [data-dsh-chat-track],
  [data-dsh-chat-track][data-visible] > div,
  [data-dsh-chat-track][data-visible][data-resizing] > div {
    transition: none;
  }
}
`
