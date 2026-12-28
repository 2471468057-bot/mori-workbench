'use strict';

/**
 * main.cjs — MORI 内置开源浏览器主进程（Electron 44）
 *
 * 架构：
 *   · 单实例多标签；从 MORI 启动时带 --mori-import-dir <目录>
 *   · 右键图片「保存到无限画布」→ 写 PNG 到导入目录
 *   · MORI 侧监听导入目录，自动把新图片收进无限画布
 *   · 所有窗口创建关闭时自动隐藏菜单栏/工具栏，保持 MORI 风格
 */

const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const APP_DIR = __dirname;
let importDir = '';
let mainWindow = null;

const argIdx = process.argv.indexOf('--mori-import-dir');
if (argIdx >= 0 && process.argv[argIdx + 1]) {
  importDir = process.argv[argIdx + 1];
}

// 单实例：第二次启动直接把已有窗口拉起来并聚焦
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
      width: 1120,
      height: 780,
      minWidth: 640,
      minHeight: 480,
      backgroundColor: '#16161c',
      autoHideMenuBar: true,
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

  ipcMain.on('browser:ctx-action', (_e, item) => {
    if (item.type !== 'import') return;
    if (item.src) {
      saveImageDataUrl(item.src);
    }
  });

  ipcMain.on('browser:import-image', (_e, dataUrl) => {
    saveImageDataUrl(dataUrl);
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
      const target = path.join(importDir, `pick-${Date.now()}-${Math.random().toString(36).slice(2, 6)}${ext}`);
      try { fs.copyFileSync(file, target); } catch { /* ignore */ }
    }
  });

  // 新窗口（target=_blank）在当前窗口内新开标签：由 renderer 监听改为阻止弹窗
  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('browser:open-url', url);
      }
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
