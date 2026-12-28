'use strict';

/**
 * MORI 内置开源浏览器（Electron 44 + <webview>）
 *   · 多标签页
 *   · 右键菜单：图片「保存到画布」→ 写到 IPC 约定的导入目录，MORI 自动收进无限画布
 *   · 右键菜单：图片「复制图片」
 */

const { ipcRenderer } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DOUBAO_URL = 'https://www.doubao.com/chat/';
const tabsEl = document.getElementById('tabs');
const viewsEl = document.getElementById('views');
const urlEl = document.getElementById('url');
const ctxEl = document.createElement('div');
ctxEl.id = 'ctx';
document.body.appendChild(ctxEl);

let tabs = [];
let activeId = null;
let seq = 0;
let importDir = '';
let ctxTarget = null;

ipcRenderer.invoke('browser:import-dir').then((dir) => { importDir = dir; }).catch(() => {});

function activeTab() { return tabs.find((t) => t.id === activeId) || null; }

function renderTabs() {
  tabsEl.textContent = '';
  for (const t of tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (t.id === activeId ? ' active' : '');
    el.innerHTML = `<span></span><b title="关闭">×</b>`;
    el.querySelector('span').textContent = t.title;
    el.addEventListener('click', () => activate(t.id));
    el.querySelector('b').addEventListener('click', (e) => { e.stopPropagation(); closeTab(t.id); });
    tabsEl.appendChild(el);
  }
}

function activate(id) {
  activeId = id;
  for (const t of tabs) {
    const on = t.id === id;
    t.el.classList.toggle('active', on);
    if (on) {
      try { urlEl.value = t.el.getURL(); } catch { urlEl.value = t.url; }
    }
  }
  renderTabs();
}

function addTab(url = DOUBAO_URL) {
  const id = ++seq;
  const wv = document.createElement('webview');
  wv.setAttribute('src', url);
  wv.setAttribute('nodeintegration', 'off');
  wv.setAttribute('contextisolation', 'on');
  wv.setAttribute('webpreferences', 'contextIsolation=yes, nodeIntegration=no');
  viewsEl.appendChild(wv);
  const t = { id, el: wv, title: '豆包', url };
  tabs.push(t);

  wv.addEventListener('page-title-updated', (e) => { t.title = (e.title || t.url).slice(0, 28); renderTabs(); });
  wv.addEventListener('did-navigate', (e) => { t.url = e.url; if (activeId === id) urlEl.value = e.url; });
  wv.addEventListener('did-navigate-in-page', (e) => { t.url = e.url; if (activeId === id) urlEl.value = e.url; });
  wv.addEventListener('dom-ready', () => {
    // 注入右键菜单：拦截图片右键，提供「保存到画布」
    wv.send('inject-context-menu', importDir);
  });
  wv.addEventListener('ipc-message', (e) => {
    if (e.channel === 'browser:import-image') {
      ipcRenderer.send('browser:import-image', e.args[0]);
    }
  });
  activate(id);
  return t;
}

function closeTab(id) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  tabs[idx].el.remove();
  tabs.splice(idx, 1);
  if (activeId === id) {
    const next = tabs[Math.max(0, idx - 1)];
    activeId = null;
    if (next) activate(next.id);
    else addTab();
  } else {
    renderTabs();
  }
}

function navigate(url) {
  const t = activeTab();
  if (!t) return;
  let u = url.trim();
  if (!u) return;
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  t.url = u;
  t.el.setAttribute('src', u);
}

document.getElementById('back').addEventListener('click', () => { const t = activeTab(); if (t && t.el.canGoBack()) t.el.goBack(); });
document.getElementById('fwd').addEventListener('click', () => { const t = activeTab(); if (t && t.el.canGoForward()) t.el.goForward(); });
document.getElementById('reload').addEventListener('click', () => { const t = activeTab(); if (t) t.el.reload(); });
document.getElementById('newtab').addEventListener('click', () => addTab());
document.getElementById('pick').addEventListener('click', () => ipcRenderer.send('browser:pick-import'));
urlEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') navigate(urlEl.value); });

// 右键菜单由 preload 注入的页面脚本通过 ipc-message 触发
ipcRenderer.on('browser:show-context-menu', (_e, items) => {
  ctxEl.textContent = '';
  for (const item of items) {
    const b = document.createElement('button');
    b.textContent = item.label;
    b.addEventListener('click', () => {
      ctxEl.style.display = 'none';
      ipcRenderer.send('browser:ctx-action', item);
    });
    ctxEl.appendChild(b);
  }
  ctxEl.style.display = 'block';
  ctxEl.style.left = Math.min(items[0]?.x || 0, window.innerWidth - 170) + 'px';
  ctxEl.style.top = Math.min(items[0]?.y || 0, window.innerHeight - 120) + 'px';
});
document.addEventListener('click', () => { ctxEl.style.display = 'none'; });

addTab();
