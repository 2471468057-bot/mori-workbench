'use strict';

/** 主窗口 preload：安全 contextBridge，不暴露 require */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('moriBrowser', {
  getImportDir: () => ipcRenderer.invoke('browser:import-dir'),
  importImage: (dataUrl) => ipcRenderer.send('browser:import-image', dataUrl),
  ctxAction: (item) => ipcRenderer.send('browser:ctx-action', item),
  pickImport: () => ipcRenderer.send('browser:pick-import'),
  onOpenUrl: (fn) => ipcRenderer.on('browser:open-url', (_e, url) => fn(url)),
  onContextMenu: (fn) => ipcRenderer.on('browser:show-context-menu', (_e, items) => fn(items)),
});
