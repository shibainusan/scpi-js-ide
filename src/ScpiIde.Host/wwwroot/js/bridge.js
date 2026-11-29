// Promise-based calls into the C# host over WebView2 postMessage.
// Falls back to a "no host" stub when opened in a normal browser (e.g. tests).
(function (global) {
  'use strict';

  const webview = global.chrome && global.chrome.webview;
  const pending = new Map();
  const listeners = new Map();
  let nextId = 1;

  if (webview) {
    webview.addEventListener('message', (e) => {
      const msg = e.data;
      if (msg && msg.event) {
        (listeners.get(msg.event) || []).forEach((fn) => {
          try { fn(msg); } catch (err) { console.error(err); }
        });
        return;
      }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else {
        const err = new Error(msg.error);
        err.name = msg.kind === 'TimeoutException' ? 'TimeoutError' : 'HostError';
        p.reject(err);
      }
    });
  }

  const host = {
    available: !!webview,

    /** Calls a host operation, e.g. host.call('io.query', {handle, data}). */
    call(op, args) {
      if (!webview) return Promise.reject(new Error('ホスト (ScpiIde.exe) 外で実行されているため TCP は使用できません'));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        webview.postMessage({ id, op, args: args || {} });
      });
    },

    /** Subscribes to host push events ("io"). */
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
  };

  global.host = host;
})(window);
