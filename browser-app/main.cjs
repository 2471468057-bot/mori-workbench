'use strict';

/**
 * MORI 内置浏览器（Electron 44 · 从零重写）
 *
 * 关键修正：
 *   · 页面渲染进程用独立 renderer.js（无 require），通过 contextBridge 暴露 window.moriBrowser
 *     —— 彻底避免旧版在 nodeIntegration:false 下 require('electron') 崩溃。
 *   · 多标签页 + 地址栏 + 后退/前进/刷新 + 新建/关闭标签 + 豆包首页。
 *   · webview 右键图片「保存到无限画布」→ 写 PNG 到 --mori-import-dir 目录，
 *     MORI 主进程轮询该目录并自动建卡进无限画布。
 */

const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const APP_DIR = __dirname;
let importDir = '';
let mainWindow = null;

const argIdx = process.argv.indexOf('--mori-import-dir');
if (argIdx >= 0 && process.argv[argIdx + 1]) importDir = process.argv[argIdx + 1];

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    mainWindow = new BrowserWindow({
      width: 1180,
      height: 820,
      minWidth: 640,
      minHeight: 480,
      backgroundColor: '#16161c',
      autoHideMenuBar: true,
      show: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        webviewTag: true,
        preload: path.join(APP_DIR, 'preload.cjs'),
        sandbox: false,
      },
    });
    mainWindow.loadFile(path.join(APP_DIR, 'index.html'));
    mainWindow.on('closed', () => { mainWindow = null; });
  });

  app.on('window-all-closed', () => app.quit());

  ipcMain.handle('browser:import-dir', () => importDir);

  ipcMain.on('browser:import-image', (_e, dataUrl) => saveImageDataUrl(dataUrl));

  ipcMain.on('browser:ctx-action', (_e, item) => {
    if (item && item.type === 'import' && item.src) saveImageDataUrl(item.src);
  });

  ipcMain.on('browser:pick-import', async () => {
    if (!importDir) return;
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
    });
    if (res.canceled) return;
    for (const file of res.filePaths) {
      const ext = path.extname(file).toLowerCase() || '.png';
      const out = path.join(importDir, `pick-${Date.now()}-${Math.random().toString(36).slice(2, 6)}${ext}`);
      try { fs.copyFileSync(file, out); } catch { /* ignore */ }
    }
  });

  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('browser:open-url', url);
      return { action: 'deny' };
    });
  });
}

function saveImageDataUrl(dataUrl) {
  if (!importDir || !dataUrl) return;
  try {
    fs.mkdirSync(importDir, { recursive: true });
    const comma = dataUrl.indexOf(',');
    const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    const buf = Buffer.from(base64, 'base64');
    if (!buf.length) return;
    const file = path.join(importDir, `web-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
    fs.writeFileSync(file, buf);
  } catch { /* ignore */ }
}
