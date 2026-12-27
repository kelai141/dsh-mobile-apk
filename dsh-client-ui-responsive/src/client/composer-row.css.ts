/**
 * Use InputBar's slot and control row, independent of the localized model
 * label. Keep observeControlRow's icon fallback and wrapping for extra tools.
 */
export const COMPOSER_ROW_CSS: string = `
html[data-dsh-device-form^="phone-"] [data-conversation-variant="main"] [data-composer-card] {
  padding-top: 6px;
  gap: 4px;
}
html[data-dsh-device-form^="phone-"] [data-conversation-variant="main"] [data-composer-card] > [data-input-scroll] + [class$="_row"] {
  padding: 0 6px 6px;
  gap: 4px;
}
html[data-dsh-device-form^="phone-"] [data-composer-card] > [class$="_row"] > [class$="_tools"],
html[data-dsh-device-form^="phone-"] [data-composer-card] > [class$="_row"] [class$="_modes"],
html[data-dsh-device-form^="phone-"] [data-composer-card] > [class$="_row"] > [class*="_trailing"],
html[data-dsh-device-form^="phone-"] [data-composer-card] > [class$="_row"] [class$="_standardControls"] {
  gap: 4px;
}
html[data-dsh-device-form^="phone-"] [data-composer-card] > [class$="_row"] button[class$="_primary"],
html[data-dsh-device-form^="phone-"] [data-composer-card] > [class$="_row"] button[class$="_add"],
html[data-dsh-device-form^="phone-"] [data-composer-card] [data-slot="conversation.input.model"] button[aria-haspopup="menu"],
html[data-dsh-device-form^="phone-"] [data-composer-card] [data-slot="conversation.input.permission"] button[class$="_trigger"],
html[data-dsh-device-form^="phone-"] [data-composer-card] [data-slot="conversation.input.plan"] button[class$="_chip"] {
  min-width: 44px;
  min-height: 44px;
  justify-content: center;
}
html[data-dsh-device-form^="phone-"] [data-composer-card] [data-slot="conversation.input.model"] button[aria-haspopup="menu"] {
  max-width: 152px;
}
/* The RC1 send control carries aria-busy, the separate stop button does not.
   Keep the full 44px hit target and paint a 32px disc like the add control. */
html[data-dsh-device-form^="phone-"] [data-composer-card] > [class$="_row"] button[class$="_primary"][aria-busy],
html[data-dsh-device-form^="phone-"] [data-composer-card] > [class$="_row"] button[class$="_add"] {
  box-sizing: border-box;
  width: 44px;
  height: 44px;
  border: 6px solid transparent;
  padding: 0;
  background-clip: padding-box;
}
html[data-dsh-device-form^="phone-"] [data-composer-card] > [class$="_row"] button[class$="_add"] svg {
  width: 18px;
  height: 18px;
}
@media (max-width: 400px) {
  html[data-dsh-device-form^="phone-"] [data-composer-card] [data-slot="conversation.input.model"] button[aria-haspopup="menu"] {
    max-width: 104px;
  }
}
/* RC's attachment rail has a -6px bottom margin for a 12px gap. Remove
   it for the tighter card so the editor and the thumbnail never overlap. */
html[data-dsh-device-form^="phone-"] [data-conversation-variant="main"] [data-slot="conversation.input.attachments"] > [class$="_rail"] {
  margin-bottom: 0;
}

/* In short landscape viewports put the rail alongside the editor and
   controls. Leave its own horizontal scroller and preview size intact. */
@container dsh-conversation-scroll (min-width: 480px) and (max-height: 260px) {
  html[data-dsh-device-form="phone-landscape"] [data-conversation-variant="main"] [data-composer-card]:has([data-slot="conversation.input.attachments"] > [class$="_rail"]) {
    display: grid;
    grid-template-columns: minmax(0, 32%) minmax(0, 1fr);
    align-items: center;
  }
  [data-composer-card] > [class$="_accessory"] {
    grid-column: 1 / -1;
  }
  [data-composer-card] [data-slot="conversation.input.attachments"] > [class$="_rail"] {
    grid-row: span 2;
  }
  [data-composer-card] > [data-input-scroll],
  [data-composer-card] > [data-input-scroll] + [class$="_row"] {
    grid-column: 2;
  }
}

/* The upstream permission chip uses a container query. On older WebViews
   only hide a label if its identifying icon really exists. */
@supports not (container-type: inline-size) {
  @media (max-width: 480px) {
    [data-composer-card] [data-slot="conversation.input.permission"] [class$="_triggerIcon"] ~ [class$="_triggerLabel"] {
      display: none;
    }
  }
}
`
