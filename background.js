/* Sidebar Translate — background service worker
 * 引擎: ai(自定义 OpenAI 兼容) / google(at→gtx, 双重失败降级 Bing) / bing / gweb(Google 网页版)
 * 所有网络请求集中在这里做，内容脚本与侧栏只走 port 通信（避免 CORS）。
 */

const DEFAULTS = {
  engine: 'ai',
  targetLang: 'zh-CN',
  sourceLang: 'auto',
  aiBaseUrl: 'http://127.0.0.1:20002/v1',
  aiKey: '',
  aiModel: 'DeepSeek-V4.1-Flash',
  showBubble: true,
  autoPageLang: '',
};

const LANGS = {
  'zh-CN': '简体中文', 'zh-TW': '繁體中文', 'en': 'English', 'ja': '日本語',
  'ko': '한국어', 'fr': 'Français', 'de': 'Deutsch', 'es': 'Español',
  'ru': 'Русский', 'pt': 'Português', 'it': 'Italiano', 'ar': 'العربية',
  'th': 'ไทย', 'vi': 'Tiếng Việt', 'id': 'Bahasa Indonesia', 'tr': 'Türkçe',
};

async function getSettings() {
  const s = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...(s.settings || {}) };
}

chrome.runtime.onInstalled.addListener(async () => {
  const s = await getSettings();
  await chrome.storage.local.set({ settings: s });
  chrome.contextMenus.create({
    id: 'tx-selection',
    title: '翻译选中内容（Chrome 侧栏翻译）',
    contexts: ['selection'],
  });
});

if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

/* ---------------- 侧栏的打开与投递 ----------------
 * Chrome 的硬规矩：sidePanel.open() 必须落在"用户手势所在的同一个任务"里。
 * 只要在它前面 await 任何东西（哪怕是 storage.set），手势就被判定失效，
 * open() 静默 reject —— 现象就是"侧栏关着时点右键菜单没反应"。
 * 所以这里的顺序是：先同步 open()，再落盘/推送；打不开就退回同页面的独立窗口。
 */

const panelPorts = new Set(); // sidepanel.html 连过来的长连，用来判断侧栏是否已经开着

chrome.runtime.onConnect?.addListener((port) => {
  if (port.name !== 'panel') return;
  panelPorts.add(port);
  port.onDisconnect.addListener(() => panelPorts.delete(port));
});

const panelOpen = () => panelPorts.size > 0;

/* 侧栏已经开着时，光写 storage 不会触发刷新（侧栏只在打开时读一次），
 * 所以再推一条消息过去；刚 open() 时文档还在加载，所以要重试。 */
async function pushToPanel(text, tries = 6) {
  if (!text) return false;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'fill', text });
      if (r?.ok) return true;
    } catch {}
    await new Promise((res) => setTimeout(res, 200));
  }
  return false;
}

/* 打不开侧栏时的退路：把同一个 sidepanel.html 开成贴右侧的独立窗口，
 * 功能完全一致（它本来就是个普通扩展页面）。 */
async function popupFallback(text, winId) {
  if (text) await chrome.storage.local.set({ pendingText: text }).catch(() => {});
  let left, top;
  try {
    const w = await chrome.windows.get(winId ?? chrome.windows.WINDOW_ID_CURRENT);
    left = Math.max(0, Math.round(w.left + w.width - 440));
    top = Math.round(w.top + 60);
  } catch {}
  await chrome.windows
    .create({ url: chrome.runtime.getURL('sidepanel.html') + (text ? '#t=' + encodeURIComponent(text) : ''), type: 'popup', width: 420, height: 780, left, top, focused: true })
    .catch(() => {});
}

/* 统一入口：text 已就绪，先把侧栏弄出来（需要时），再把文本送进去。 */
function deliverToPanel(text, winId) {
  if (text) chrome.storage.local.set({ pendingText: text }).catch(() => {});
  if (!panelOpen()) {
    let p;
    try {
      p = winId != null ? chrome.sidePanel.open({ windowId: winId }) : Promise.reject(new Error('no windowId'));
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then(() => {
      // open() resolve 了也可能没真弹出来（Chrome 侧栏的已知毛病）：
      // 等侧栏心跳，一个都没连上就退回独立窗口，保证"点了有反应"。
      setTimeout(() => {
        if (!panelOpen()) popupFallback(text, winId);
      }, 1500);
    }).catch((e) => {
      console.warn('sidePanel.open failed:', e?.message || e);
      popupFallback(text, winId);
    });
  }
  pushToPanel(text);
}

chrome.commands?.onCommand.addListener((cmd) => {
  if (cmd !== 'open-sidepanel') return;
  // 同样是手势任务：先同步 open()，再查 tab
  let p;
  try { p = chrome.sidePanel.open({}); } catch (e) { p = Promise.reject(e); }
  p.catch(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    popupFallback('', tab?.windowId);
  });
});

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'tx-selection' || !info.selectionText) return;
  // 注意：这里不 await 任何东西再调 open()，否则用户手势失效（见本节开头）
  deliverToPanel(info.selectionText.slice(0, 6000), tab?.windowId);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'listModels') {
    listModels(msg.payload || {}).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true; // 异步 sendResponse
  }
  if (msg?.type === 'openPanel') {
    // 来自内容脚本/其它页面：这条路径本身没有可用的用户手势，
    // 侧栏已经开着就只推送；没开着就退回独立窗口，避免"点了没反应"。
    const wid = sender?.tab?.windowId;
    chrome.storage.local
      .get('pendingText')
      .then(({ pendingText }) => deliverToPanel(pendingText, wid))
      .catch(() => {});
    sendResponse({ ok: true });
  }
});

/* ---------------- 引擎实现 ---------------- */

function bingLang(code) {
  if (!code || code === 'auto') return 'auto-detect';
  if (code === 'zh-CN') return 'zh-Hans';
  if (code === 'zh-TW') return 'zh-Hant';
  return code;
}

// gtx 是给第三方客户端用的老 class，被 Google 反滥用策略重点关照（302 → google.com/sorry）；
// at 是网页控件自己用的 class，同样的出口目前不受影响。先 at、失败再退 gtx。
const GOOGLE_CLIENTS = ['at', 'gtx'];

async function googleOnce(client, { text, from, to }) {
  const u = new URL('https://translate.googleapis.com/translate_a/single');
  u.searchParams.append('client', client);
  u.searchParams.append('sl', from === 'auto' ? 'auto' : from);
  u.searchParams.append('tl', to);
  u.searchParams.append('dt', 't');
  u.searchParams.append('dt', 'bd');
  u.searchParams.append('dt', 'rm');
  u.searchParams.append('dj', '1');
  u.searchParams.append('q', text);
  const r = await fetch(u.toString(), { credentials: 'omit' });
  if (!r.ok) {
    const err = new Error(
      r.status === 429 ? `Google 限流（${client}）` :
      r.status >= 300 && r.status < 400 ? `Google 要求人机验证（${client}，出口 IP 被标记）` :
      `Google 返回 ${r.status}（${client}）`
    );
    err.soft = true; // 换 client 重试
    throw err;
  }
  const j = await r.json();
  const out = (j.sentences || []).map((s) => s.trans || '').join('') || '';
  if (!out) { const e = new Error(`Google 返回空译文（${client}）`); e.soft = true; throw e; }
  return { text: out, detected: j.src, dict: j.dict || null, engine: `google(${client})` };
}

async function googleTranslate({ text, from, to }) {
  let last;
  for (const client of GOOGLE_CLIENTS) {
    try {
      return await googleOnce(client, { text, from, to });
    } catch (e) {
      last = e;
      if (!e.soft) throw e;
    }
  }
  throw last;
}

let bingCache = { ig: '', iid: '', key: '', token: '', exp: 0 };

async function bingToken() {
  if (bingCache.exp > Date.now()) return bingCache;
  const page = await (await fetch('https://www.bing.com/translator', { credentials: 'include' })).text();
  const ig = /IG:"([^"]+)"/.exec(page)?.[1];
  const iid = /data-iid="([^"]+)"/.exec(page)?.[1] || 'translator.5028';
  const m = /params_AbusePreventionHelper\s*=\s*\[([^\]]+)\]/.exec(page);
  if (!m) throw new Error('Bing 令牌解析失败（页面结构变了）');
  const parts = m[1].split(',').map((x) => x.trim().replace(/^"|"$/g, ''));
  bingCache = { ig, iid, key: parts[0], token: parts[1], exp: Date.now() + 5 * 60 * 1000 };
  return bingCache;
}

async function bingTranslate({ text, to }) {
  const t = await bingToken();
  const body = new URLSearchParams({
    fromLang: 'auto-detect',
    text,
    to: bingLang(to),
    token: t.token,
    key: t.key,
  });
  const r = await fetch(
    `https://www.bing.com/ttranslatev3?isVertical=1&&IG=${encodeURIComponent(t.ig)}&IID=${encodeURIComponent(t.iid)}.1`,
    {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    }
  );
  const j = await r.json().catch(() => null);
  if (!j || j.statusCode || !j[0]) {
    bingCache.exp = 0;
    throw new Error(`Bing 返回异常${j?.statusCode ? ' ' + j.statusCode : ''}`);
  }
  return { text: j[0].translations?.[0]?.text || '', detected: j[0].detectedLanguage?.language, engine: 'bing' };
}

/* 拉取 OpenAI 兼容接口的模型列表（GET {base}/models） */
function pickChatModels(ids) {
  const bad = /(embed|bge|rerank|whisper|tts|dall-?e|stable-diffusion|moderation|image-generation)/i;
  const chat = ids.filter((m) => !bad.test(m));
  return chat.length ? chat : ids;
}

async function listModels({ baseUrl, key } = {}) {
  const base = (baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('未配置 AI 接口地址');
  const headers = {};
  if (key) headers.Authorization = 'Bearer ' + key;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(base + '/models', { headers, signal: ctrl.signal });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`/models ${r.status} ${t.slice(0, 120)}`);
    }
    const j = await r.json();
    const arr = Array.isArray(j) ? j : (j.data || j.models || []);
    const ids = [...new Set(arr.map((m) => (typeof m === 'string' ? m : m?.id || m?.name || m?.model)).filter(Boolean))];
    if (!ids.length) throw new Error('/models 返回里没有模型条目');
    return { ok: true, models: pickChatModels(ids.sort((a, b) => a.localeCompare(b))), all: ids.length };
  } finally {
    clearTimeout(timer);
  }
}

/* ---- AI 引擎 ----
 * 有些自建/中转网关会**丢掉 system 消息**（实测本机 20002/20006/20007 都这样），
 * 模型于是把原文当成"帮我润色/总结"的任务，回一段英文小标题 + 列表。
 * 对策：指令同时写在 system 和 user 里（user 用 <<< >>> 包住原文），
 * 并在返回后做一次"看起来没翻译"的检测，命中就升温重试一次。
 */
function aiSystemPrompt(cfg, to) {
  const langName = LANGS[to] || to;
  const extra = (cfg.aiPrompt || '').trim();
  return [
    `你是一名专业翻译。把用户给出的内容翻译成${langName}。`,
    '规则：只输出译文本身，不要解释、不要加引号、不要复述原文；保留原文的分段、列表、代码块与术语；若原文是单个单词或短语，先给最贴切的译法，必要时在括号内补一个极简说明。',
    extra ? `附加要求：${extra}` : '',
  ].filter(Boolean).join('\n');
}

function aiUserContent(cfg, to, text) {
  const langName = LANGS[to] || to;
  const extra = (cfg.aiPrompt || '').trim();
  const tail = extra ? `\n补充要求：${extra}` : '';
  return `把 <<< 和 >>> 之间的内容翻译成${langName}。只输出译文本身：不要解释、不要总结、不要改写、不要加标题或列表、不要保留 <<< >>>。${tail}\n<<<\n${text}\n>>>`;
}

function cjkCount(t) {
  return { cjk: (t.match(/[\u3400-\u9fff]/g) || []).length, latin: (t.match(/[A-Za-z]/g) || []).length };
}

// 判断"这段结果像不像真的翻译过"，只做保守判断，宁可漏报不误报
function looksUntranslated(out, src, to) {
  if (!out || !out.trim()) return true;
  if (/^(here'?s|here is|below is|以下是|下面是|这是)[^\n]{0,40}(version|summary|rewrite|polished|cleaned|润色|整理|摘要|版本)/i.test(out.trim())) return true;
  const o = cjkCount(out);
  const s = cjkCount(src);
  if (to && to.startsWith('zh')) return s.latin > 40 && o.cjk < Math.max(4, o.latin * 0.15);
  if (to === 'en') return s.cjk > 10 && o.latin < s.cjk * 0.2;
  return false;
}

async function aiOnce({ text, to, cfg, temperature, onDelta }) {
  const base = (cfg.aiBaseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('未配置 AI 接口地址');
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.aiKey) headers.Authorization = 'Bearer ' + cfg.aiKey;
  const r = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: cfg.aiModel,
      stream: true,
      temperature,
      messages: [
        { role: 'system', content: aiSystemPrompt(cfg, to) },
        { role: 'user', content: aiUserContent(cfg, to, text) },
      ],
    }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`AI 接口 ${r.status} ${t.slice(0, 160)}`);
  }
  const ctype = r.headers.get('content-type') || '';
  if (!ctype.includes('event-stream')) {
    const j = await r.json();
    const out = j.choices?.[0]?.message?.content || '';
    if (onDelta && out) onDelta(out);
    return out;
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let full = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const data = t.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const j = JSON.parse(data);
        const d = j.choices?.[0]?.delta?.content || '';
        if (d) { full += d; onDelta && onDelta(d); }
      } catch {}
    }
  }
  return full;
}

const AI_STRICT_SYSTEM = '你是翻译引擎。用户消息里 <<< 与 >>> 之间是要翻译的原文。你的输出只能是译文，不能有任何其他文字、标题、列表符号或说明。';

async function aiTranslate({ text, to, cfg }, onDelta) {
  let out = await aiOnce({ text, to, cfg, temperature: 0.2, onDelta });
  let engine = 'ai';
  if (looksUntranslated(out, text, to)) {
    // 网关可能丢了 system / 指令被忽略：重试一次，指令全塞进 user，温度 0，不流式显示
    const strictCfg = { ...cfg, aiPrompt: '' };
    const retry = await fetch(((cfg.aiBaseUrl || '').replace(/\/+$/, '')) + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cfg.aiKey ? { Authorization: 'Bearer ' + cfg.aiKey } : {}) },
      body: JSON.stringify({
        model: cfg.aiModel,
        stream: false,
        temperature: 0,
        messages: [
          { role: 'system', content: AI_STRICT_SYSTEM },
          { role: 'user', content: aiUserContent(strictCfg, to, text) },
        ],
      }),
    }).then((r) => r.json()).then((j) => j.choices?.[0]?.message?.content || '').catch(() => '');
    if (retry && !looksUntranslated(retry, text, to)) {
      out = retry;
      engine = 'ai（首次未按指令翻译，已重试）';
    } else if (retry) {
      out = retry;
      engine = 'ai（接口可能忽略了指令，结果未必是译文）';
    } else if (!out) {
      throw new Error('AI 返回空内容');
    }
  }
  if (!out.trim()) throw new Error('AI 返回空内容');
  return { text: out.trim(), engine, detected: null };
}

/* ---------------- Google 网页版通道（绕开 client=at/gtx 的 429） ----------------
 * 为什么这么做：translate.googleapis.com 的裸接口（client=at / gtx / dict-chrome-ex / webapp）
 * 被 Google 的反滥用策略按出口 IP 拦（429 / 302 → /sorry）。但**网页版自己的通道不受影响**：
 * 同一个出口 IP 下，裸接口 429，而 translate.google.com 页面能正常出译文。
 * 页面带 x-frame-options: SAMEORIGIN，塞不进侧栏 iframe，所以这里直接照网页的做法打它的
 * batchexecute RPC（rpcids=MkEWBc）——效果等同于"在网页上点翻译"，不需要渲染页面、不抢焦点。
 *
 * 实测（2026-11-29，出口走本机代理）：不带 f.sid 也能通；带 f.sid/bl 更稳，约 0.7–1.6s。
 */
const GWEB_RPC = 'https://translate.google.com/_/TranslateWebserverUi/data/batchexecute';
const GWEB_PAGE = 'https://translate.google.com/';
let _gwebSession = null;

async function gwebSession(force) {
  if (!force && _gwebSession && Date.now() - _gwebSession.at < 30 * 60 * 1000) return _gwebSession;
  let sid = '';
  let bl = '';
  try {
    const r = await fetch(GWEB_PAGE, { credentials: 'omit' });
    if (r.ok) {
      const html = await r.text();
      sid = (html.match(/"FdrFJe":"(-?\d+)"/) || [])[1] || '';
      bl = (html.match(/"cfb2h":"([^"]+)"/) || [])[1] || '';
    }
  } catch {
    // 页面取不到也继续尝试（实测不带 f.sid 同样可用）
  }
  _gwebSession = { sid, bl, at: Date.now() };
  return _gwebSession;
}

// 从 batchexecute 回包里抠出译文：payload[1][0] 是段落数组，段落[5] 是句子数组，句子[0] 是译文
function gwebParse(raw) {
  const body = String(raw).replace(/^\)\]\}'\s*/, '');
  for (const line of body.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('[')) continue;
    let arr;
    try { arr = JSON.parse(t); } catch { continue; }
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!Array.isArray(item) || item[0] !== 'wrb.fr' || item[1] !== 'MkEWBc') continue;
      let p;
      try { p = JSON.parse(item[2]); } catch { continue; }
      const blocks = (p && p[1] && Array.isArray(p[1][0])) ? p[1][0] : [];
      const paras = blocks
        .map((blk) => (Array.isArray(blk?.[5]) ? blk[5].map((seg) => seg?.[0]).filter(Boolean).join('') : ''))
        .filter(Boolean);
      const detected = (p && typeof p[2] === 'string') ? p[2] : null;
      if (paras.length) return { text: paras.join('\n'), detected };
    }
  }
  return { text: '', detected: null };
}

async function gwebRpc({ text, from, to }) {
  const { sid, bl } = await gwebSession();
  const inner = JSON.stringify([[text, from || 'auto', to, true], [null]]);
  const freq = JSON.stringify([[['MkEWBc', inner, null, 'generic']]]);
  const qs = new URLSearchParams({
    rpcids: 'MkEWBc', 'f.sid': sid, bl, hl: 'en',
    'soc-tr': '1', 'soc-platform': '1', 'soc-device': '1', _reqid: '100001', rt: 'c',
  });
  const r = await fetch(GWEB_RPC + '?' + qs.toString(), {
    method: 'POST',
    credentials: 'omit',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      Origin: 'https://translate.google.com',
      Referer: 'https://translate.google.com/',
    },
    body: new URLSearchParams({ 'f.req': freq }).toString(),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    const e = new Error(r.status === 429 ? 'Google 网页版通道也被限流了（429），稍后再试或用 AI 引擎' : `Google 网页版通道 HTTP ${r.status} ${t.slice(0, 80)}`);
    e.status = r.status;
    throw e;
  }
  return gwebParse(await r.text());
}

async function gwebTranslate({ text, from, to }) {
  let out = await gwebRpc({ text, from, to });
  if (!out.text) {
    // 会话号过期/被换掉：换一份 f.sid 再试一次
    _gwebSession = null;
    out = await gwebRpc({ text, from, to });
  }
  if (!out.text) throw new Error('Google 网页版通道没返回译文（可能被临时限流，稍后再试或用 AI 引擎）');
  return { text: out.text, engine: 'gweb（Google 网页版）', detected: out.detected };
}

async function dispatch(req, onDelta) {
  const cfg = await getSettings();
  const to = req.to || cfg.targetLang;
  const from = req.from || cfg.sourceLang;
  const engine = req.engine || cfg.engine;
  const text = String(req.text || '').trim();
  if (!text) throw new Error('没有要翻译的内容');
  if (engine === 'gweb') return gwebTranslate({ text, from, to });
  if (engine === 'google') {
    try {
      return await googleTranslate({ text, from, to });
    } catch (e) {
      // Google 在部分网络出口会被限流/不可达：自动降级到 Bing
      try {
        const r = await bingTranslate({ text, to });
        r.engine = 'bing（Google 不可用，已降级）';
        return r;
      } catch {
        throw e;
      }
    }
  }
  if (engine === 'bing') return bingTranslate({ text, to });
  return aiTranslate({ text, to, cfg }, onDelta);
}

/* ---------------- 端口路由 ---------------- */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'tx') return;
  let aborted = false;
  port.onDisconnect.addListener(() => { aborted = true; });
  port.onMessage.addListener(async (msg) => {
    if (msg?.type !== 'translate') return;
    const id = msg.id;
    try {
      const res = await dispatch(msg.req || {}, (d) => {
        if (!aborted) try { port.postMessage({ type: 'delta', id, text: d }); } catch {}
      });
      if (!aborted) try { port.postMessage({ type: 'done', id, ...res }); } catch {}
      if (msg.save !== false) saveHistory(msg.req?.text, res.text, res.engine);
    } catch (e) {
      if (!aborted) try { port.postMessage({ type: 'error', id, message: String(e.message || e) }); } catch {}
    }
  });
});

async function saveHistory(src, dst, engine) {
  if (!src || !dst || src.length > 4000) return;
  try {
    const { history = [] } = await chrome.storage.local.get('history');
    history.unshift({ src: src.slice(0, 4000), dst: dst.slice(0, 4000), engine, t: Date.now() });
    await chrome.storage.local.set({ history: history.slice(0, 120) });
  } catch {}
}
