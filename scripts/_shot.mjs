const CDP = 'http://127.0.0.1:' + (process.argv[2] || '9222');
const OUT = process.argv[3] || 'G:\\_ref-mori-legacy\\hypergryph-launcher\\生成测试结果.png';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = await (await fetch(`${CDP}/json`)).json();
const page = list.find((t) => t.type === 'page' && t.url.includes('1420'));
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result?.result?.value;
};
const surface = await ev(`document.body.dataset.surface`);
if (surface !== 'canvas') {
  await ev(`(()=>{const b=document.querySelector('[data-home-nav="space"]'); if(b) b.click(); return true})()`);
  await sleep(4500);
}
// 收起面板，让画面干净些
await ev(`(()=>{const vp=document.querySelector('.canvas-viewport'); if(vp){const r=vp.getBoundingClientRect(); vp.dispatchEvent(new PointerEvent('pointerdown',{clientX:r.left+60,clientY:r.bottom-60,bubbles:true,cancelable:true,button:0,pointerId:1})); window.dispatchEvent(new PointerEvent('pointerup',{clientX:r.left+60,clientY:r.bottom-60,bubbles:true,cancelable:true,button:0,pointerId:1}))} return true})()`);
await sleep(1200);
const shot = await send('Page.captureScreenshot', { format: 'png' });
const fs = await import('node:fs');
fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
console.log('saved', OUT, 'cards=', await ev(`document.querySelectorAll('.pcard').length`));
process.exit(0);
