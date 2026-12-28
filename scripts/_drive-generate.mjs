// 驱动 MORI 画布 UI 实际生成一张图
const CDP = 'http://127.0.0.1:' + (process.argv[2] || '9333');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect() {
  const list = await (await fetch(`${CDP}/json`)).json();
  const page = list.find((t) => t.type === 'page' && t.url.includes('1420'));
  if (!page) throw new Error('no page on 1420');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) return { __error: r.result.exceptionDetails.text + ' ' + (r.result.exceptionDetails.exception?.description ?? '') };
    return r.result?.result?.value;
  };
  return { send, ev };
}

const { send, ev } = await connect();
const log = (...a) => console.log(...a);

await ev('location.reload(); true');
await sleep(4500);

// 进入画布
log('导航到画布…');
await ev(`(()=>{const b=document.querySelector('[data-home-nav="space"]'); if(b){b.click(); return true} return false})()`);
await sleep(5000);

// 统计现有卡片
const before = await ev(`document.querySelectorAll('.pcard').length`);
log('进入后卡片数:', before);

// 若没有绘画节点，右键新建一个
const hasDraw = await ev(`(()=>{const cards=[...document.querySelectorAll('.pcard')]; return cards.some(c=>{const t=c.querySelector('.pcard-meta-title'); return t && t.textContent.includes('绘画')})})()`);
log('已有绘画节点:', hasDraw);
if (!hasDraw) {
  log('右键空白处新建绘画节点…');
  await ev(`(()=>{
    const vp=document.querySelector('.canvas-viewport');
    const r=vp.getBoundingClientRect();
    const x=r.left+r.width*0.62, y=r.top+r.height*0.45;
    vp.dispatchEvent(new MouseEvent('contextmenu',{clientX:x,clientY:y,bubbles:true,cancelable:true}));
    return true;
  })()`);
  await sleep(600);
  const clicked = await ev(`(()=>{
    const all=[...document.querySelectorAll('button,div,li,span')];
    const hit=all.find(e=>e.children.length===0 && e.textContent.trim()==='绘画');
    if(hit){hit.click(); return hit.className||'ok'}
    return 'not-found'
  })()`);
  log('点击绘画菜单:', clicked);
  await sleep(1500);
}

// 点击绘画卡片打开面板
const clickedCard = await ev(`(()=>{
  const cards=[...document.querySelectorAll('.pcard')];
  const card=cards.find(c=>{const t=c.querySelector('.pcard-meta-title'); return t && t.textContent.includes('绘画')}) || cards[cards.length-1];
  if(!card) return 'no-card';
  const r=card.getBoundingClientRect();
  const x=r.left+r.width/2, y=r.top+r.height/2;
  card.dispatchEvent(new PointerEvent('pointerdown',{clientX:x,clientY:y,bubbles:true,cancelable:true,button:0,pointerId:1}));
  window.dispatchEvent(new PointerEvent('pointerup',{clientX:x,clientY:y,bubbles:true,cancelable:true,button:0,pointerId:1}));
  return 'ok';
})()`);
log('点击卡片:', clickedCard);
await sleep(3000);

// 面板是否出现
const panelVisible = await ev(`(()=>{const p=document.querySelector('.ppanel'); return !!(p && p.classList.contains('is-visible'))})()`);
log('面板可见:', panelVisible);

// 选择 Krea2 模型
await ev(`(()=>{const c=document.querySelector('#ppanel-model-chip'); if(c) c.click(); return !!c})()`);
await sleep(500);
const modelPicked = await ev(`(()=>{
  const items=[...document.querySelectorAll('.pm-item')];
  const target=items.find(i=>i.textContent.includes('Krea2'));
  if(target){target.click(); return target.textContent.trim()}
  return 'no-item:' + items.map(i=>i.textContent.trim()).join('|')
})()`);
log('选择模型:', modelPicked);
await sleep(400);

// 输入提示词
const promptText = '一只蓝色鲸鱼玩偶坐在柔软的床上，暖色台灯，温馨的房间，高细节';
await ev(`(()=>{
  const input=document.querySelector('.ppanel-input');
  if(!input) return 'no-input';
  input.focus();
  input.textContent=${JSON.stringify(promptText)};
  input.dispatchEvent(new Event('input',{bubbles:true}));
  return 'ok';
})()`);
await sleep(400);

const beforeSend = await ev(`document.querySelectorAll('.pcard').length`);
log('发送前卡片数:', beforeSend);

// 点击发送
await ev(`(()=>{const s=document.querySelector('.ppanel-send'); if(s){s.click(); return true} return false})()`);
log('已点击发送，等待生成…');

// 轮询新卡片出现（带图片）
let result = null;
for (let i = 0; i < 90; i++) {
  await sleep(2000);
  const st = await ev(`(()=>{
    const cards=[...document.querySelectorAll('.pcard')];
    const withImg=cards.filter(c=>c.querySelector('.pcard-media'));
    return {cards:cards.length, withImg:withImg.length, busy:document.querySelector('.ppanel')?.classList.contains('is-generating')||false};
  })()`);
  if (i % 5 === 0) log(`  [${(i+1)*2}s]`, JSON.stringify(st));
  if (st && st.cards > beforeSend && st.withImg > 0) { result = st; break; }
  if (st && !st.busy && st.cards > beforeSend) { result = st; break; }
}
log('生成结果:', JSON.stringify(result));

// 截图
const shot = await send('Page.captureScreenshot', { format: 'png' });
if (shot.result?.data) {
  const fs = await import('node:fs');
  fs.writeFileSync('G:\\_ref-mori-legacy\\hypergryph-launcher\\.tmp-canvas-gen.png', Buffer.from(shot.result.data, 'base64'));
  log('截图已保存 .tmp-canvas-gen.png');
}

// 汇总每张卡片信息
const cards = await ev(`(()=>[...document.querySelectorAll('.pcard')].map(c=>({
  title:(c.querySelector('.pcard-meta-title')||{}).textContent||'',
  info:(c.querySelector('.pcard-media-info')||{}).textContent||'',
  hasImg:!!c.querySelector('.pcard-media')
})))()`);
log('卡片列表:', JSON.stringify(cards, null, 1));
process.exit(0);
