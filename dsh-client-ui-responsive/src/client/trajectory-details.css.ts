/** A virtualized Trajectory owns its own scroller and isolated stacking root. */
export const TRAJECTORY_DETAILS_CSS: string = `
@media (max-width: 760px) {
  html[data-dsh-mobile-form] [data-dsh-trajectory-details] {
    z-index: 12;
  }
  /* A size container can trap fixed descendants in earlier WebViews. */
  html[data-dsh-mobile-form] [data-dsh-trajectory-details] > [class$="_split"] {
    container-type: normal;
  }
  html[data-dsh-mobile-form] [data-trajectory-scroll] + aside[aria-label] {
    position: fixed;
    top: 0;
    right: 0;
    bottom: 0;
    left: 0;
    z-index: 40;
    box-sizing: border-box;
    width: 100% !important;
    max-width: 100%;
    border-left: none;
    box-shadow: none;
    padding: var(--dsh-mobile-top-inset, 0px) var(--dsh-mobile-right-inset, 0px)
      max(env(safe-area-inset-bottom, 0px), var(--dsh-android-navbar-bottom, 0px))
      var(--dsh-mobile-left-inset, 0px);
  }
  html[data-dsh-mobile-form] [data-trajectory-scroll] + aside > [role="separator"][aria-controls="trajectory-detail-panel"] {
    display: none;
  }
  html[data-dsh-mobile-form] [data-trajectory-scroll] + aside button[class$="_close"] {
    min-width: 44px;
    min-height: 44px;
  }
}
`
