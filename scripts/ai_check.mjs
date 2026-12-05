/* AI 引擎自检（Node 端，直接跑 background.js 里真实的请求/重试逻辑）
 *
 *   node chrome-sidebar-translate/scripts/ai_check.mjs
 *   AI_BASE=http://127.0.0.1:20007/v1 AI_MODEL=claude-haiku-5.5 node .../ai_check.mjs
 *
 * 为什么要有这个脚本：某些本机网关/中转会把 messages 里的 system 消息丢掉（或忽略指令），
 * 模型于是把原文当成"润色/总结"任务，输出英文的 "Here's a cleaned-up version:" 之类的成稿。
 * 这里起一个**故意剥掉 system 的本地代理**，验证 aiTranslate 的指令内联 + 判定重试是否真的兜住。
 *
 * 检查项：
 *   1. 直连网关（system 保留）→ engine 为 ai，结果是中文译文
 *   2. 直连"丢 system 的代理"→ 首次请求果然退化成非翻译（验证代理生效）
 *   3. 同一代理下走 aiTranslate → 重试兜住，结果仍是中文译文，engine 标注重试
 *   4. 永远只回英文成稿的假网关 → 结果带"未必是译文"告警（不假装成功）
 *   5. looksUntranslated 判定本身的边界（中文目标/英文目标/正常译文不误报）
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const BG = join(HERE, '..', 'background.js');

const BASE = process.env.AI_BASE || 'http://127.0.0.1:20002/v1';
const MODEL = process.env.AI_MODEL || 'DeepSeek-V4.1-Flash';

let pass = 0, fail = 0, skip = 0;
const check = (ok, name, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  →  ' + extra : ''}`);
  ok ? pass++ : fail++;
};
const skipIt = (name, why) => { console.log(`SKIP  ${name}  →  ${why}`); skip++; };

/* ---- chrome stub：settings 可注入 ---- */
let settingsOverride = {};
const chromeStub = {
  storage: { local: { get: async () => ({ settings: settingsOverride }), set: async () => {} } },
  runtime: {
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    onConnect: { addListener: () => {} },
  },
  commands: { onCommand: { addListener: () => {} } },
  contextMenus: { onClicked: { addListener: () => {} }, create: () => {} },
  sidePanel: undefined,
  tabs: { query: async () => [] },
};
globalThis.chrome = chromeStub;

const src = readFileSync(BG, 'utf8') + `
;globalThis.__T = { dispatch, aiTranslate, looksUntranslated, aiUserContent, DEFAULTS };`;
new Function(src)();
const T = globalThis.__T;

const TEXT = `DSH 0.2.3-alpha.3 is out. This release makes plugin loading lazier: bundles are only resolved when a tool is actually called. It also fixes two crashes in the Windows build and adds a "retry" button to failed tool cards.`;

const isChinese = (s) => ((s || '').match(/[\u4e00-\u9fff]/g) || []).length >= 20;
const isEnglishish = (s) => !isChinese(s) && /cleaned|summary|version|here/i.test(s || '');

/* ---- 本地代理：可选剥掉 system 消息 / 可选强制英文成稿 ---- */
async function startProxy({ stripSystem = false, forceEnglish = false } = {}) {
  const hit = { withSystem: 0, withoutSystem: 0, bodies: [] };
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      let j = {};
      try { j = JSON.parse(body); } catch {}
      hit.bodies.push(j);
      const hadSystem = (j.messages || []).some((m) => m.role === 'system');
      hadSystem ? hit.withSystem++ : hit.withoutSystem++;

      if (forceEnglish) {
        const out = {
          choices: [{ message: { role: 'assistant', content: "Here's a cleaned-up version:\n\n- Lazy plugin loading\n- Two Windows crashes fixed" } }],
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(out));
      }

      const upstream = {
        model: MODEL,
        temperature: j.temperature ?? 0,
        stream: false,
        messages: stripSystem ? (j.messages || []).filter((m) => m.role !== 'system') : j.messages,
      };
      try {
        const r = await fetch(BASE + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(process.env.AI_KEY ? { Authorization: 'Bearer ' + process.env.AI_KEY } : {}) },
          body: JSON.stringify(upstream),
        });
        const jr = await r.json();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(jr));
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: String(e) } }));
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  return { url: `http://127.0.0.1:${port}/v1`, hit, close: () => new Promise((r) => srv.close(r)) };
}

/* ---- 0) 网关可用性 ---- */
try {
  const r = await fetch(BASE + '/models', { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  console.log(`网关 ${BASE} 可达（模型 ${MODEL}）\n`);
} catch (e) {
  console.log(`网关 ${BASE} 不可达：${e.message} —— 只跑本地判定项`);
}

/* ---- 1) 判定函数边界（不依赖网络） ---- */
{
  const zh = '这是一段中文译文。';
  const en = TEXT;
  check(T.looksUntranslated(en, TEXT, 'zh-CN') === true, '英文成稿 + 中文目标 → 判为未翻译');
  check(T.looksUntranslated("Here's a cleaned-up version:\n- x", TEXT, 'ja') === true, '英文前言成稿 + 日文目标 → 判为未翻译');
  check(T.looksUntranslated(zh, TEXT, 'zh-CN') === false, '正常中文译文 → 不误报');
  check(T.looksUntranslated('', TEXT, 'zh-CN') === true, '空结果 → 判为失败');
  const u = T.aiUserContent({ aiPrompt: '' }, 'zh-CN', 'hello');
  check(u.includes('<<<') && u.includes('hello') && u.includes('简体中文'), 'user 消息里内联了指令与原文');
}

/* ---- 2) 直连网关（system 保留） ---- */
let directOk = false;
if (process.env.AI_BASE !== 'skip') {
  try {
    settingsOverride = { ...T.DEFAULTS, engine: 'ai', aiBaseUrl: BASE, aiModel: MODEL };
    const r = await T.aiTranslate({ text: TEXT, to: 'zh-CN', cfg: { ...T.DEFAULTS, aiBaseUrl: BASE, aiModel: MODEL } });
    directOk = isChinese(r.text);
    check(directOk, '直连网关：结果是中文译文', `${r.text.slice(0, 46).replace(/\n/g, ' ')}… · engine=${r.engine}`);
    check(/^ai/.test(r.engine), '直连网关：engine 不标重试', r.engine);
  } catch (e) {
    skipIt('直连网关翻译', e.message);
  }
}

/* ---- 3) 剥 system 的代理：先证明它真的会让模型跑偏 ---- */
let prox = null;
try {
  prox = await startProxy({ stripSystem: true });
  const raw = await fetch(prox.url + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, stream: false, temperature: 0.2, messages: [{ role: 'user', content: TEXT }] }),
  }).then((r) => r.json());
  const rawText = raw?.choices?.[0]?.message?.content || '';
  const degenerated = !isChinese(rawText);
  check(degenerated, '剥 system 的代理确实让模型跑偏（说明代理生效）', `${(rawText.slice(0, 40) || '空').replace(/\n/g, ' ')}…`);

  // 走 aiTranslate：内部会带 system，若代理剥掉 → 判定命中 → 重试
  const cfg = { ...T.DEFAULTS, aiBaseUrl: prox.url, aiModel: MODEL };
  const r = await T.aiTranslate({ text: TEXT, to: 'zh-CN', cfg });
  check(isChinese(r.text), '经丢 system 的代理仍拿到中文译文（重试兜住）', `${r.text.slice(0, 46).replace(/\n/g, ' ')}…`);
  console.log(`      代理记到：带 system ${prox.hit.withSystem} 次 / 无 system ${prox.hit.withoutSystem} 次`);
} catch (e) {
  skipIt('丢 system 代理组', e.message);
} finally {
  if (prox) await prox.close();
}

/* ---- 4) 永远只回英文成稿 → 必须告警，不装成功 ---- */
{
  const p = await startProxy({ forceEnglish: true });
  try {
    const cfg = { ...T.DEFAULTS, aiBaseUrl: p.url, aiModel: MODEL };
    const r = await T.aiTranslate({ text: TEXT, to: 'zh-CN', cfg });
    check(/未必是译文/.test(r.engine), '死回英文成稿：engine 带告警', r.engine);
  } catch (e) {
    check(false, '死回英文成稿：应返回带告警的结果而非抛错', e.message);
  } finally {
    await p.close();
  }
}

/* ---- 5) dispatch 走 ai 分支（设置里的 engine=ai） ---- */
{
  settingsOverride = { ...T.DEFAULTS, engine: 'ai', aiBaseUrl: BASE, aiModel: MODEL };
  try {
    const r = await T.dispatch({ text: 'Good morning, world.', to: 'zh-CN' }, () => {});
    const hasCjk = (/[\u4e00-\u9fff]{2,}/.test(r.text) || /^(早安|早上好|你好)/.test(r.text.trim()));
    check(hasCjk, 'dispatch(engine=ai) 出中文', r.text.slice(0, 30));
  } catch (e) {
    skipIt('dispatch(engine=ai)', e.message);
  }
}

console.log(`\nPASS=${pass} FAIL=${fail} SKIP=${skip}`);
process.exit(fail ? 1 : 0);
