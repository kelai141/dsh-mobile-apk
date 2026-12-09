package com.dsharnessmobile.shell;

import android.view.SurfaceControlViewHost.SurfacePackage;

interface IBrowserRendererCallback {
  // One projection package per renderer tab instance. Layout updates keep that package.
  oneway void onSurfacePackage(String tabId, in SurfacePackage pkg);
  // uiOpenResult acknowledges the async first open. Page events carry type and tab state.
  // 页面事件（JSON：type=pageStarted|pageFinished|title|loadError|sslError|renderGone|scroll,
  // 附 url/title/reason/generation/pageWidth/pageHeight/y/direction 等按 type 取舍）。
  oneway void onEvent(String tabId, String eventJson);
  // evaluateJs 的结果（seq 对应请求序号；resultJson 为原始返回或 {__error:...}）。
  oneway void onJsResult(String tabId, int seq, String resultJson);
}
