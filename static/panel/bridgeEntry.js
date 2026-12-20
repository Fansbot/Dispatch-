/*
 * Dispatch D7 — Forge Custom UI bridge bootstrap (esbuild -> forgeBridge.js).
 *
 * 真 API（已核对 node_modules/@forge/bridge@7.5.0）：
 *   import { invoke, view } from '@forge/bridge'
 *   invoke(functionKey, payload) -> Promise
 *   view.getContext() -> Promise<FullContext>  (extension.issue.key)
 *
 * 关键排雷：@forge/bridge 的 invoke 模块在顶层执行 getCallBridge()，若
 * globalThis.__bridge 不存在会直接抛错。本地 file:// 双击没有 Forge bridge，
 * 静态 import 会让整个页面白屏。因此用「仅 iframe 内动态 import」：
 *   - Forge iframe (window.parent !== window)：加载真 bridge 并注入 window.__DISPATCH_BRIDGE__
 *   - 本地双击：不 import、不注入，panelApp.js 继续走明确标注的 LOCAL MOCK
 *
 * 同时暴露 window.__DISPATCH_BRIDGE_READY__ promise，panelApp.js 等它 resolve
 * 后再启动，避免首帧竞态误判为 LOCAL MOCK。
 */
(function () {
  'use strict';

  var ready = Promise.resolve(null);
  window.__DISPATCH_BRIDGE_READY__ = ready;

  // 只在 Forge iframe 内接真桥；顶层页面（本地双击/静态预览）绝不触碰 @forge/bridge。
  if (typeof window === 'undefined' || !window || window.parent === window) return;

  ready = import('@forge/bridge')
    .then(function (mod) {
      var invoke = mod.invoke;
      var view = mod.view;
      if (typeof invoke !== 'function' || !view || typeof view.getContext !== 'function') {
        return null;
      }
      var api = {
        invoke: function (method, payload) { return invoke(method, payload); },
        getContext: function () { return view.getContext(); },
      };
      window.__DISPATCH_BRIDGE__ = api;
      return api;
    })
    .catch(function () {
      // iframe 内但 bridge 尚未就绪/不可用：保持 LOCAL MOCK 兜底，绝不白屏。
      return null;
    });

  window.__DISPATCH_BRIDGE_READY__ = ready;
})();
