'use strict';

/**
 * webview 内部 preload：拦截图片右键并上报，不触碰主窗口 DOM。
 */
const { ipcRenderer } = require('electron');

document.addEventListener('contextmenu', (event) => {
  const img = event.target && event.target.closest && event.target.closest('img');
  if (!img) return;
  const src = img.currentSrc || img.src || '';
  if (!src || src.startsWith('data:image/svg')) return;
  event.preventDefault();
  event.stopPropagation();
  ipcRenderer.sendToHost('browser:show-context-menu', [
    { label: '保存到无限画布', type: 'import', x: event.clientX, y: event.clientY, src },
  ]);
}, true);
