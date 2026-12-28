'use strict';

/**
 * preload.cjs — 注入到 <webview> 的页面上下文
 *   · 拦截网页上的图片右键，提供「保存到无限画布」
 *   · 通过 webview 的 ipc-message 把图片 data URL 传给宿主窗口
 */

const { ipcRenderer } = require('electron');

ipcRenderer.on('inject-context-menu', () => {
  const script = document.createElement('script');
  script.textContent = `(${function () {
    document.addEventListener('contextmenu', (event) => {
      const img = event.target && event.target.closest && event.target.closest('img');
      if (!img) return;
      // 仅对有实际图片内容的 img 提供导入
      const src = img.currentSrc || img.src || '';
      if (!src || src.startsWith('data:image/svg')) return;
      event.preventDefault();
      event.stopPropagation();
      window.postMessage({ __mori_browser_ctx: true, x: event.clientX, y: event.clientY, src }, '*');
    }, true);

    window.addEventListener('message', async (e) => {
      const d = e.data;
      if (!d || !d.__mori_browser_ctx) return;
      let dataUrl = d.src;
      try {
        if (dataUrl.startsWith('http')) {
          const r = await fetch(dataUrl, { mode: 'cors' });
          const blob = await r.blob();
          dataUrl = await new Promise((res, rej) => {
            const fr = new FileReader();
            fr.onload = () => res(String(fr.result));
            fr.onerror = rej;
            fr.readAsDataURL(blob);
          });
        }
      } catch { /* 跨域取不到就用原 src */ }
      window.postMessage({ __mori_browser_import: true, dataUrl }, '*');
    });
  }.toString()})();`;
  (document.head || document.documentElement).appendChild(script);
  script.remove();

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (d && d.__mori_browser_ctx) {
      ipcRenderer.sendToHost('browser:show-context-menu', [
        { label: '保存到无限画布', type: 'import', x: d.x, y: d.y, src: d.src },
      ]);
    } else if (d && d.__mori_browser_import && d.dataUrl) {
      ipcRenderer.sendToHost('browser:import-image', d.dataUrl);
    }
  });
});
