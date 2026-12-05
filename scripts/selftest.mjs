// 扩展自测 v2：CDP over pipe（Chrome 158 已忽略 --load-extension，改用 Extensions.loadUnpacked）
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeFileSync } from 'node:fs';
const EXT_DIR = new URL('..', import.meta.url).pathname;
const FIXTURE = join(tmpdir(), 'tx-test.html');
writeFileSync(FIXTURE, `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Test Page</title></head><body>
<h1>Configuration Guide</h1>
<p>The quick brown fox jumps over the lazy dog. This sentence is only here to be translated.</p>
<p>Press the button to open the settings panel, then choose a model and save your changes.</p>
<ul><li>First item: enable streaming responses.</li><li>Second item: keep the original layout.</li></ul>
</body></html>`);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const prof = mkdtempSync(join(tmpdir(), 'txprof-'));

const HEADLESS = process.argv.includes('--headless');
const args = ['--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--user-data-dir=${prof}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  'about:blank'];
if (HEADLESS) args.unshift('--headless=new'); else args.push('--window-size=700,500', '--window-position=-2400,-2400');
const child = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });

const wr = child.stdio[3];
const rd = child.stdio[4];
let buf = '';
const pending = new Map();
let mid = 0;
let sid = 0;
const sessions = [];
rd.on('data', (d) => {
  buf += d.toString('utf8');
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const raw = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!raw) continue;
    let m; try { m = JSON.parse(raw); } catch { continue; }
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
    } else if (m.method) {
      sessions.forEach((s) => m.method.startsWith('Runtime.') && s.console?.(m));
      if (m.method === 'Runtime.consoleAPICalled') {
        const txt = (m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (/error|Error|失败/.test(txt)) console.log('      [console]', String(txt).slice(0, 160));
      }
    }
  }
});
const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const id = ++mid; pending.set(id, { res, rej });
  wr.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
});

await new Promise((r) => setTimeout(r, 2000));
const { id: EXT_ID } = await send('Extensions.loadUnpacked', { path: EXT_DIR });
console.log('extension id:', EXT_ID);

async function openTarget(url) {
  const { targetId } = await send('Target.createTarget', { url });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Runtime.enable', {}, sessionId);
  await send('Log.enable', {}, sessionId).catch(() => {});
  return { targetId, sessionId };
}
async function ev(s, expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, s);
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || r.exceptionDetails.text || '').slice(0, 300));
  return r.result.value;
}
async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn().catch(() => '');
    if (v) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('超时: ' + label);
}
let fails = 0;

const check = (ok, label, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  →  ' + extra : ''}`);
  if (!ok) fails++;
};

try {
  // 1) SW 就绪
  const t = await send('Target.getTargets');


  // 2) sidepanel 页面
  const { sessionId: sp } = await openTarget(`chrome-extension://${EXT_ID}/sidepanel.html`);
  await new Promise((r) => setTimeout(r, 1200));
  check((await ev(sp, 'document.title')).includes('Chrome 侧栏翻译'), 'sidepanel 正常加载');
  check((await ev(sp, 'document.getElementById("to").options.length')) > 5, '语言下拉已填充');
  console.log('      settings:', await ev(sp, 'chrome.storage.local.get("settings").then(s=>JSON.stringify(s.settings||{}))'));

  // 3) AI 引擎（本机网关，默认 20002 / DeepSeek-V4.1-Flash）
  await ev(sp, 'document.getElementById("engine").value="ai"; document.getElementById("to").value="zh-CN"; 1');
  await ev(sp, 'document.getElementById("src").value="The configuration is stored locally and never uploaded. Click translate to see the result."; 1');
  await ev(sp, 'document.getElementById("btn-translate").click(); 1');
  const aiOut = await waitFor(async () => {
    const txt = await ev(sp, 'document.getElementById("dst").textContent.trim()');
    const meta = await ev(sp, 'document.getElementById("meta").textContent');
    return meta.includes('ai') && txt && !txt.includes('翻译中') ? txt : '';
  }, 90000, 'AI 翻译').catch((e) => 'ERR ' + e.message);
  check(!String(aiOut).startsWith('ERR') && String(aiOut).length > 3, 'AI 引擎翻译', String(aiOut).slice(0, 70));

  check((await ev(sp, 'chrome.storage.local.get("history").then(s=>(s.history||[]).length)')) > 0, '历史记录写入');
  const tt = await send('Target.getTargets');
  const swt = tt.targetInfos.find((x) => x.url.startsWith(`chrome-extension://${EXT_ID}/`));
  check(!!swt, 'service worker 在运行', swt ? swt.url.replace(`chrome-extension://${EXT_ID}/`, '') : '');

  // 4) 侧栏已经开着时收到"右键菜单/气泡"送来的文本：必须实时刷新，而不是等下次打开
  //    模拟 background 的两条通道：先写 storage，再推一条 fill 消息
  const SEL = 'The quick brown fox jumps over the lazy dog.';
  const swi = tt.targetInfos.find((x) => x.type === 'service_worker' && x.url.startsWith(`chrome-extension://${EXT_ID}/`));
  let live = { src: '', dst: '', meta: '', push: '' };
  if (swi) {
    const { sessionId: sws } = await send('Target.attachToTarget', { targetId: swi.targetId, flatten: true });
    await send('Runtime.enable', {}, sws);
    await ev(sp, 'document.getElementById("src").value="__stale__"; 1');
    live.push = String(await ev(sws, `(()=>{const t=${JSON.stringify(SEL)};return chrome.storage.local.set({pendingText:t}).then(()=>chrome.runtime.sendMessage({type:"fill",text:t})).then(()=>"OK").catch(e=>"ERR "+e.message)})()`));
    await new Promise((r) => setTimeout(r, 900));
    live.src = await ev(sp, 'document.getElementById("src").value');
    live.dst = await waitFor(async () => {
      const txt = await ev(sp, 'document.getElementById("dst").textContent.trim()');
      return txt && !txt.includes('翻译中') ? txt : '';
    }, 40000, '实时刷新译文').catch(() => '');
    live.meta = await ev(sp, 'document.getElementById("meta").textContent');
    console.log('      push:', live.push, '| src:', live.src.slice(0, 40), '| meta:', live.meta);
  }
  check(live.src.includes('quick brown fox'), '侧栏已开着时收到推送即刻替换原文', live.src.slice(0, 46));
  check(/[\u4e00-\u9fa5]/.test(live.dst), '实时刷新后自动翻译出中文', live.dst.slice(0, 46));

  // 4b) 侧栏"该不该打开"的判定链：手势顺序（源码级）+ 心跳（运行时）+ 独立窗口退路
  const bgSrc = await (await import('node:fs/promises')).readFile(new URL('../background.js', import.meta.url), 'utf8');
  const menuBlk = bgSrc.slice(bgSrc.indexOf('chrome.contextMenus?.onClicked'), bgSrc.indexOf('chrome.runtime.onMessage.addListener'));
  check(!/onClicked\.addListener\(async/.test(menuBlk) && menuBlk.includes('deliverToPanel('),
    '右键菜单处理不 await 任何东西（否则用户手势失效、侧栏不弹）');
  const dBlk = bgSrc.slice(bgSrc.indexOf('function deliverToPanel'), bgSrc.indexOf('chrome.commands?.onCommand'));
  check(/setTimeout\(\(\) => \{\s*if \(!panelOpen\(\)\) popupFallback/.test(dBlk), 'open() 之后用侧栏心跳复核，没连上就退回独立窗口');
  const firstAwait = dBlk.indexOf('await');
  check(dBlk.includes('chrome.sidePanel.open(') && (firstAwait === -1 || dBlk.indexOf('chrome.sidePanel.open(') < firstAwait),
    'deliverToPanel 里先同步 open() 再落盘/推送');
  if (swi) {
    const { sessionId: sws2 } = await send('Target.attachToTarget', { targetId: swi.targetId, flatten: true });
    await send('Runtime.enable', {}, sws2);
    check((await ev(sws2, 'panelOpen()')) === true, '侧栏心跳端口已连上（background 知道侧栏开着）');
    const before = (await send('Target.getTargets')).targetInfos.map((x) => x.targetId);
    const fb = String(await ev(sws2, `popupFallback('Good morning, good luck today.', undefined).then(()=>'OK').catch(e=>'ERR '+e.message)`));
    await new Promise((r) => setTimeout(r, 1500));
    const pop = (await send('Target.getTargets')).targetInfos.find(
      (x) => !before.includes(x.targetId) && x.url.includes('/sidepanel.html'),
    );
    check(!!pop && fb === 'OK', '侧栏弹不出来时退回独立窗口', pop ? pop.url.split('/').pop() : fb);
    if (pop) {
      const { sessionId: ps } = await send('Target.attachToTarget', { targetId: pop.targetId, flatten: true });
      await send('Runtime.enable', {}, ps);
      const pout = await waitFor(async () => {
        const txt = await ev(ps, 'document.getElementById("dst").textContent.trim()');
        return txt && !txt.includes('翻译中') ? txt : '';
      }, 40000, '独立窗口译文').catch(() => '');
      const psrc = await ev(ps, 'document.getElementById("src").value');
      check(psrc.includes('Good morning') && /[\u4e00-\u9fa5]/.test(pout), '独立窗口带原文并自动译出中文', pout.slice(0, 46));
      await send('Target.closeTarget', { targetId: pop.targetId }).catch(() => {});
    }
  }

  // 4) Google 引擎（出口可能被挡，失败也要有清晰报错）
  await ev(sp, 'document.getElementById("engine").value="google"; 1');
  await ev(sp, 'document.getElementById("src").value="Hello world"; 1');
  await ev(sp, 'document.getElementById("btn-translate").click(); 1');
  await new Promise((r) => setTimeout(r, 7000));
  const gOut = await ev(sp, 'document.getElementById("dst").textContent.trim()');
  const gMeta = await ev(sp, 'document.getElementById("meta").textContent');
  console.log('      google:', gOut.slice(0, 120), '|', gMeta);
  check(/[\u4e00-\u9fa5]/.test(gOut), 'Google 引擎（或自动降级到 Bing）', gOut.slice(0, 40));

  // 5) Bing 引擎
  await ev(sp, 'document.getElementById("engine").value="bing"; 1');
  await ev(sp, 'document.getElementById("src").value="Good morning, have a nice day."; 1');
  await ev(sp, 'document.getElementById("btn-translate").click(); 1');
  const bOut = await waitFor(async () => {
    const txt = await ev(sp, 'document.getElementById("dst").textContent.trim()');
    return txt && !txt.includes('翻译中') ? txt : '';
  }, 40000, 'Bing 翻译').catch(() => '');
  check(!!bOut && !String(bOut).startsWith('翻译失败'), 'Bing 引擎翻译', String(bOut).slice(0, 70));

  // 5b) Google 网页版通道（走 translate.google.com 的 batchexecute RPC，绕开裸接口 429）
  await ev(sp, 'document.getElementById("engine").value="gweb"; 1');
  await ev(sp, 'document.getElementById("src").value="The quick brown fox jumps over the lazy dog."; 1');
  await ev(sp, 'document.getElementById("btn-translate").click(); 1');
  const gwOut = await waitFor(async () => {
    const t = await ev(sp, 'document.getElementById("dst").textContent.trim()');
    return t && !t.includes('翻译中') ? t : '';
  }, 45000, 'Google 网页版翻译').catch(() => '');
  const gwMeta = await ev(sp, 'document.getElementById("meta").textContent');
  check(!/翻译失败/.test(String(gwOut)) && (String(gwOut).match(/[\u4e00-\u9fa5]/g) || []).length >= 4,
    'Google 网页版通道出中文（裸接口 429 时仍可用）', String(gwOut).slice(0, 50));
  if (/^检测/.test(String(gwMeta)) || /检测：/.test(String(gwMeta))) check(/gweb/.test(String(gwMeta)), '结果是网页版引擎标注', String(gwMeta));
  check(await ev(sp, '!!document.getElementById("btn-gweb-win")'), '侧栏有「在窗口打开网页版」按钮');

  // 5c) 设置页：模型应从接口拉取后可选（不是手打）
  const { sessionId: op } = await openTarget(`chrome-extension://${EXT_ID}/options.html`);
  await new Promise((r) => setTimeout(r, 800));
  const beforeModels = await ev(op, 'document.getElementById("aiModelOptions").children.length');
  await ev(op, 'document.getElementById("fetchModels").click(); 1');
  const modelCount = await waitFor(async () => {
    const n = await ev(op, 'document.getElementById("aiModelOptions").children.length');
    return n > 0 ? n : 0;
  }, 20000, '拉取模型列表').catch((e) => 'ERR ' + e.message);
  const modelPicked = await ev(op, 'document.getElementById("aiModel").value');
  const modelHint = await waitFor(async () => {
    const h = await ev(op, 'document.getElementById("modelHint").textContent');
    return /已获取|获取失败/.test(h) ? h : '';
  }, 15000, '模型提示').catch(() => '');
  console.log('      models:', await ev(op, '[...document.getElementById("aiModelOptions").children].map(o=>o.value).join(",")'));
  check(typeof modelCount === 'number' && modelCount > 0, '模型列表从接口拉取', `${beforeModels}→${modelCount} 个，选中 ${modelPicked}`);
  check(/已获取 \d+ 个模型/.test(modelHint), '模型提示回报数量', String(modelHint).slice(0, 60));
  check(!!modelPicked && !/获取失败/.test(modelHint), '自动选中可用模型', String(modelPicked));

  // 还原设置，避免假密钥/tencent 引擎影响后续整页翻译
  await ev(sp, `chrome.storage.local.get('settings').then(s=>chrome.storage.local.set({settings:{...(s.settings||{}),engine:'ai'}}))`);
  await ev(sp, 'document.getElementById("engine").value="ai"; 1');

  // 6) 整页翻译
  const { sessionId: pg } = await openTarget('file://' + FIXTURE);
  await new Promise((r) => setTimeout(r, 1500));
  const tabId0 = await ev(sp, `chrome.tabs.query({url:${JSON.stringify('file://' + FIXTURE)}}).then(t=>t[0]?.id||0)`);
  const pong = await ev(sp, `chrome.tabs.sendMessage(${tabId0},{type:"ping"}).then(r=>JSON.stringify(r)).catch(e=>"ERR "+e.message)`);
  check(String(pong).includes('true'), '内容脚本已在页内应答', String(pong).slice(0, 60));
  const tabId = await ev(sp, `chrome.tabs.query({url:${JSON.stringify('file://' + FIXTURE)}}).then(t=>t[0]?.id||0)`);
  check(tabId > 0, '定位测试页 tab', String(tabId));
  const r1 = await ev(sp, `chrome.tabs.sendMessage(${tabId},{type:"pageTranslate",engine:"ai",to:"zh-CN"}).then(r=>JSON.stringify(r))`);
  console.log('      pageTranslate:', r1);
  await new Promise((r) => setTimeout(r, 3000));
  const after = await ev(pg, 'document.body.innerText.replace(/\\n+/g," | ").slice(0,180)');
  console.log('      译文样本:', after);
  check(/[\u4e00-\u9fa5]/.test(after), '整页翻译产出中文');

  // 7) 还原
  await ev(sp, `chrome.tabs.sendMessage(${tabId},{type:"pageRestore"})`);
  await new Promise((r) => setTimeout(r, 600));
  check((await ev(pg, 'document.body.innerText.includes("quick brown fox")')) === true, '整页还原为原文');

  // 8) 划词气泡：模拟选中并检查 pill 出现
  await ev(pg, `(()=>{const p=document.querySelector('p');const r=document.createRange();r.selectNodeContents(p);const s=getSelection();s.removeAllRanges();s.addRange(r);document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));return 1})()`);
  await new Promise((r) => setTimeout(r, 600));
  const pillShown = await ev(pg, `(()=>{const h=document.getElementById('__tx_host__');if(!h)return 'no-host';const pill=h.shadowRoot.querySelector('.pill');return pill?String(!pill.hidden):'no-pill'})()`);
  check(pillShown === 'true', '划词「译」气泡出现', String(pillShown));

  // 9) 气泡点击 → 流式译文
  await ev(pg, `(()=>{const h=document.getElementById('__tx_host__');const pill=h.shadowRoot.querySelector('.pill');pill.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));return 1})()`);
  const bubbleOut = await waitFor(async () => {
    const v = await ev(pg, `(()=>{const h=document.getElementById('__tx_host__');const d=h.shadowRoot.querySelector('.card .dst');return d?d.textContent.trim():''})()`);
    return v && !v.includes('翻译中') ? v : '';
  }, 60000, '气泡译文').catch(() => '');
  check(!!String(bubbleOut) && !String(bubbleOut).startsWith('翻译失败'), '气泡内译文（流式）', String(bubbleOut).slice(0, 70));
} catch (e) {
  console.error('测试中断:', e.message);
  fails++;
} finally {
  console.log(`\nFAIL=${fails}`);
  child.kill('SIGKILL');
  process.exit(fails ? 1 : 0);
}
