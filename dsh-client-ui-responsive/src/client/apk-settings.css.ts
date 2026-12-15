/** Applied only inside APK-owned settings. Dev extensions and the Linux sidebar
 * share their hosts with other surfaces, so opt in below those boundaries. */
export const APK_SETTINGS_CSS = `
[data-dsh-apk-settings] {
  min-width: 0;
  overflow-wrap: anywhere;
}
[data-dsh-apk-settings="page"],
[data-plugin="dev-section"] {
  padding-bottom: max(16px, env(safe-area-inset-bottom, 0px));
}
[data-dsh-apk-settings] .dsh-gs-row,
[data-dsh-apk-settings].dsh-gs-row,
[data-dsh-apk-settings] .dsh-resource-row,
[data-dsh-apk-settings] button.dsh-pc-row,
[data-dsh-apk-settings][data-plugin] .dsh-pc-screen {
  padding-top: 14px;
  padding-bottom: 14px;
  gap: 12px;
}
[data-dsh-apk-settings] .dsh-screen-scope-row strong,
[data-dsh-apk-settings] .dsh-gs-title,
[data-dsh-apk-settings] .dsh-resource-copy h2,
[data-dsh-apk-settings] .dsh-resource-group-title,
[data-dsh-apk-settings] .dsh-linux-env-link,
[data-dsh-apk-settings] [data-scan-state] > span,
[data-dsh-apk-settings] .dsh-apk-update-details > summary,
[data-dsh-apk-settings][data-plugin] .dsh-pc-detail-title {
  font-size: max(14px, .875rem);
  font-weight: 500;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
[data-dsh-apk-settings] .dsh-gs-desc,
[data-dsh-apk-settings] .dsh-resource-copy p,
[data-dsh-apk-settings] .dsh-screen-scope-row small,
[data-dsh-apk-settings] .dsh-dev-hint,
[data-dsh-apk-settings][data-plugin] .dsh-pc-state,
[data-dsh-apk-settings][data-plugin] .dsh-pc-scope-line,
[data-dsh-apk-settings] .dsh-notify-channel-status {
  font-size: max(12px, .75rem);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
[data-dsh-apk-settings] .dsh-gs-control {
  max-width: 100%;
  flex-wrap: wrap;
}
[data-dsh-apk-settings] .dsh-gs-control button:not([role="switch"]),
[data-dsh-apk-settings] .dsh-resource-primary,
[data-dsh-apk-settings] .dsh-dev-btn,
[data-dsh-apk-settings] .dsh-pc-inline {
  max-width: 100%;
  min-height: 44px;
  height: auto;
  white-space: normal;
  overflow-wrap: anywhere;
}
[data-dsh-apk-settings] button:focus-visible,
[data-dsh-apk-settings] select:focus-visible,
[data-dsh-apk-settings] summary:focus-visible {
  outline: 2px solid var(--dsw-alias-label-primary);
  outline-offset: -2px;
}
[data-dsh-apk-settings] .dsh-screen-scope-row select {
  min-height: 44px;
  font-size: max(14px, .875rem);
}
[data-dsh-apk-settings].dsh-dev-cache {
  padding: 14px 0;
  border: 0;
  border-bottom: .5px solid var(--dsw-alias-border-l2);
  border-radius: 0;
  background: transparent;
}
@media (max-width: 480px) {
  [data-dsh-apk-settings] .dsh-resource-row {
    grid-template-columns: minmax(0, 1fr);
  }
  [data-dsh-apk-settings] .dsh-resource-glyph {
    display: none;
  }
  [data-dsh-apk-settings] .dsh-resource-primary {
    justify-self: start;
  }
  [data-dsh-apk-settings] .dsh-screen-scope-row {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }
  [data-dsh-apk-settings] .dsh-screen-scope-row select {
    max-width: 100%;
  }
  [data-dsh-apk-settings] button.dsh-pc-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 4px 12px;
  }
  [data-dsh-apk-settings] .dsh-pc-row .dsh-pc-row-main,
  [data-dsh-apk-settings] .dsh-pc-row .dsh-pc-side {
    display: contents;
  }
  [data-dsh-apk-settings] .dsh-pc-row .dsh-gs-desc {
    margin-top: 0;
    grid-column: 1;
  }
  [data-dsh-apk-settings] .dsh-pc-row .dsh-pc-state {
    grid-column: 1;
    text-align: start;
  }
  [data-dsh-apk-settings] .dsh-pc-row .dsh-pc-chevron {
    grid-column: 2;
    grid-row: 1 / span 3;
  }
}
`
