// Isolated content-script world only. No page events, remote URLs or model
// resources exposed to the host site. The service worker owns the IndexedDB.
(() => {
  'use strict';
  const t = SmootherText;
  function load(id) {
    return new Promise((resolve, reject) => {
      const port = chrome.runtime.connect({name: 'smoother-vfg-model'});
      let timer, buffers, info, done = false, part = 0, offset = 0;
      function finish(value, missing = false) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        port.disconnect();
        if (value) return resolve(value);
        if (missing) reject(Object.assign(Error(t('vfgModelMissing')), {code: 'missing'}));
        else reject(Error(t('vfgStoreFailed')));
      }
      function request(message) {
        clearTimeout(timer);
        timer = setTimeout(() => finish(), 15000);
        port.postMessage(message);
      }
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        finish();
      });
      port.onMessage.addListener(message => {
        if (done) return;
        try {
          if (!buffers) {
            if (message.missing) return finish(null, true);
            const sizes = message.sizes;
            if (!Array.isArray(sizes) || sizes.length !== 2 ||
                sizes.some(n => !Number.isInteger(n) || n <= 0 || n > 256 * 1024 * 1024)) return finish();
            buffers = sizes.map(size => new Uint8Array(size));
            info = message.info;
          } else {
            if (typeof message !== 'string' || !message.length || message.length > 1024 * 1024) return finish();
            const dest = buffers[part].subarray(offset);
            if (dest.setFromBase64) {
              const {read, written} = dest.setFromBase64(message);
              if (read !== message.length || !written) return finish();
              offset += written;
            } else {
              const binary = atob(message);
              if (!binary.length || binary.length > dest.length) return finish();
              for (let i = 0; i < binary.length; i++) dest[i] = binary.charCodeAt(i);
              offset += binary.length;
            }
            if (offset === buffers[part].length) { part++; offset = 0; }
            if (part === buffers.length) {
              const [a, b] = buffers;
              return finish(id === 'vfg-small'
                ? {bytes: a.buffer, manifest: JSON.parse(new TextDecoder().decode(b))}
                : {backbone: a.buffer, flow: b.buffer, width: info.width, height: info.height});
            }
          }
          request('next');
        } catch { finish(); }
      });
      request({id});
    });
  }
  globalThis.SmootherModelClient = Object.freeze({load});
})();
