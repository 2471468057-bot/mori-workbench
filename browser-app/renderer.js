'use strict';

/** 渲染进程脚本（纯浏览器 JS，无任何 require，使用 window.moriBrowser） */

const DOUBAO_URL = 'https://www.doubao.com/chat/';
const api = window.moriBrowser;
const tabsEl = document.getElementById('tabs');
const viewsEl = document.getElementById('views');
const urlEl = document.getElementById('url');
const ctxEl = document.getElementById('ctx');
const statusEl = document.getElementById('status');

let tabs = [];
let activeId = null;
let seq = 0;

function activeTab() { return tabs.find((t) => t.id === activeId) || null; }

function renderTabs() {
  tabsEl.textContent = '';
  for (const t of tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (t.id === activeId ? ' active' : '');
    const name = document.createElement('span');
    name.textContent = t.title;
    const close = document.createElement('b');
    close.textContent = '×';
    close.title = '关闭标签';
    el.appendChild(name);
    el.appendChild(close);
    el.addEventListener('click', () => activate(t.id));
    close.addEventListener('click', (e) => { e.stopPropagation(); closeTab(t.id); });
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
  wv.setAttribute('preload', 'webview-preload.cjs');
  viewsEl.appendChild(wv);

  const t = { id, el: wv, title: '豆包', url };
  tabs.push(t);

  wv.addEventListener('page-title-updated', (e) => { t.title = (e.title || t.url).slice(0, 28); renderTabs(); });
  wv.addEventListener('did-navigate', (e) => { t.url = e.url; if (activeId === id) urlEl.value = e.url; });
  wv.addEventListener('did-navigate-in-page', (e) => { t.url = e.url; if (activeId === id) urlEl.value = e.url; });
  wv.addEventListener('did-fail-load', (e) => {
    if (e.isMainFrame) statusEl.textContent = `加载失败：${e.errorDescription || e.errorCode}`;
  });
  wv.addEventListener('ipc-message', (e) => {
    if (e.channel === 'browser:show-context-menu') showContextMenu(e.args[0] || []);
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
  statusEl.textContent = '';
}

function showContextMenu(items) {
  ctxEl.textContent = '';
  for (const item of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = item.label;
    b.addEventListener('click', () => {
      ctxEl.hidden = true;
      const payload = { ...item };
      delete payload.x; delete payload.y;
      api?.ctxAction(payload);
      statusEl.textContent = '已保存到无限画布';
    });
    ctxEl.appendChild(b);
  }
  ctxEl.hidden = false;
  ctxEl.style.left = Math.min(items[0]?.x || 0, window.innerWidth - 170) + 'px';
  ctxEl.style.top = Math.min(items[0]?.y || 0, window.innerHeight - 90) + 'px';
}

document.getElementById('back').addEventListener('click', () => {
  const t = activeTab(); if (t && t.el.canGoBack()) t.el.goBack();
});
document.getElementById('fwd').addEventListener('click', () => {
  const t = activeTab(); if (t && t.el.canGoForward()) t.el.goForward();
});
document.getElementById('reload').addEventListener('click', () => {
  const t = activeTab(); if (t) t.el.reload();
});
document.getElementById('newtab').addEventListener('click', () => addTab());
document.getElementById('doubao').addEventListener('click', () => { navigate(DOUBAO_URL); });
document.getElementById('pick').addEventListener('click', () => api?.pickImport());
urlEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') navigate(urlEl.value); });
document.addEventListener('click', () => { ctxEl.hidden = true; });

api?.getImportDir().then((dir) => {
  statusEl.textContent = dir ? '右键图片即可保存到无限画布' : '';
}).catch(() => {});
api?.onOpenUrl((url) => addTab(url));

addTab();
