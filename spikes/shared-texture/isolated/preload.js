'use strict';
const { ipcRenderer, contextBridge } = require('electron');
const pingListeners = new Set();
ipcRenderer.on('iso-ping', (_e, tag) => {
  ipcRenderer.send('iso-pong', tag);
  for (const cb of pingListeners) { try { cb(tag); } catch {} }
});
contextBridge.exposeInMainWorld('iso', {
  onPing: (cb) => { if (typeof cb === 'function') pingListeners.add(cb); },
});
let sharedTexture = null;
try { sharedTexture = require('electron').sharedTexture || null; } catch (e) {
  ipcRenderer.send('iso-fail', 'require sharedTexture threw: ' + e.message);
}
let count = 0;
let lastImported = null;
if (sharedTexture && typeof sharedTexture.setSharedTextureReceiver === 'function') {
  try {
    sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture }) => {
      let ok = false;
      try {
        const vf = importedSharedTexture.getVideoFrame();
        try {
          const w = vf.displayWidth || vf.codedWidth;
          const h = vf.displayHeight || vf.codedHeight;
          const c = document.getElementById('c');
          if (c) {
            c.width = w; c.height = h;
            const ctx = c.getContext('2d', { alpha: false });
            ctx.drawImage(vf, 0, 0, w, h);
            const d = ctx.getImageData(40, Math.floor(h / 2), 1, 1).data;
            ok = d[0] > 200 && d[1] > 200 && d[2] > 200;
          }
        } finally { vf.close(); }
      } catch (e) {
        ipcRenderer.send('iso-fail', 'draw: ' + e.message);
      } finally {
        // variant-G: 直接释放本进程 import，再手动补发浏览器通知（绕开 Electron 45 的 release 通知缺陷）
        try {
          importedSharedTexture.subtle.release();
          const id = importedSharedTexture.textureId;
          ipcRenderer.invoke('IMPORT_SHARED_TEXTURE_RELEASE_RENDERER_TO_MAIN', id).then(
            () => { window.__relOk = (window.__relOk || 0) + 1; ipcRenderer.send('iso-release', 'ok ' + id); },
            (e) => ipcRenderer.send('iso-release', 'err: ' + (e && e.message))
          );
        } catch (e) { ipcRenderer.send('iso-fail', 'subtle.release: ' + e.message); }
      }
      count++;
      ipcRenderer.send('iso-ack', { n: count, ok });
    });
    ipcRenderer.on('iso-release-once', () => {
      try {
        const p = lastImported && lastImported.release();
        Promise.resolve(p).then(() => ipcRenderer.send('iso-release', 'ok'),
          (e) => ipcRenderer.send('iso-release', 'err: ' + (e && e.message)));
      } catch (e) { ipcRenderer.send('iso-release', 'throw: ' + e.message); }
    });
    ipcRenderer.send('iso-ready');
  } catch (e) {
    ipcRenderer.send('iso-fail', 'setSharedTextureReceiver threw: ' + e.message);
  }
}
