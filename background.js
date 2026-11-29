/* Sidebar Translate — background service worker
 * 引擎: ai(自定义 OpenAI 兼容) / google(at→gtx) / bing / tencent(腾讯云 TMT v3)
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
  txSecretId: '',
  txSecretKey: '',
  txRegion: 'ap-guangzhou',
  txProjectId: 0,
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
    title: '翻译选中内容（侧栏翻译）',
    contexts: ['selection'],
  });
});

if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

chrome.commands?.onCommand.addListener(async (cmd) => {
  if (cmd !== 'open-sidepanel') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try { await chrome.sidePanel.open({ windowId: tab.windowId }); } catch (e) { console.warn(e); }
});

chrome.contextMenus?.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'tx-selection' || !info.selectionText) return;
  await chrome.storage.local.set({ pendingText: info.selectionText.slice(0, 6000) });
  try { await chrome.sidePanel.open({ windowId: tab.windowId }); } catch (e) { console.warn(e); }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'listModels') {
    listModels(msg.payload || {}).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true; // 异步 sendResponse
  }
  if (msg?.type === 'openPanel') {
    const wid = sender?.tab?.windowId;
    if (wid != null) chrome.sidePanel.open({ windowId: wid }).catch(() => {});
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

/* ---------------- 腾讯云机器翻译 TMT（API v3 / TC3-HMAC-SHA256） ---------------- */

const TMT_HOST = 'tmt.tencentcloudapi.com';
const TMT_SERVICE = 'tmt';
const TMT_VERSION = '2018-03-21';
const TMT_MAX_CHARS = 1800; // 官方单次上限 2000 字符，留余量

// 侧栏语言码 → TMT 语言码（TMT 用 jp/kr，繁体是 zh-TW）
function txLang(code) {
  const m = {
    'zh-CN': 'zh', 'zh-TW': 'zh-TW', en: 'en', ja: 'jp', ko: 'kr',
    fr: 'fr', de: 'de', es: 'es', ru: 'ru', pt: 'pt', it: 'it',
    ar: 'ar', th: 'th', vi: 'vi', id: 'id', ms: 'ms', tr: 'tr', hi: 'hi',
  };
  return m[code] || code || 'zh';
}

const _enc = new TextEncoder();
const _hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const _sha256Hex = async (str) => _hex(await crypto.subtle.digest('SHA-256', _enc.encode(str)));
async function _hmac(keyBytes, str) {
  const k = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, _enc.encode(str)));
}

// TMT 默认 5 次/秒：串行排队，每次至少间隔 240ms
let _tmtQueue = Promise.resolve();
function tmtThrottle(fn) {
  const run = _tmtQueue.then(async () => {
    const t0 = Date.now();
    try { return await fn(); }
    finally {
      const rest = 240 - (Date.now() - t0);
      if (rest > 0) await new Promise((r) => setTimeout(r, rest));
    }
  });
  _tmtQueue = run.catch(() => {});
  return run;
}

function txErrHint(code) {
  if (/SignatureFailure|AuthFailure|InvalidCredential/.test(code)) return '检查 SecretId/SecretKey 是否正确、是否已开通机器翻译 TMT';
  if (/NoFreeAmount|InsufficientBalance|ResourceInsufficient|ResourceUnavailable/.test(code))
    return '腾讯云没有免费额度且后付费默认关闭：去控制台买资源包或开启后付费';
  if (/LimitExceeded|RequestLimitExceeded/.test(code)) return '触发限频（TMT 默认 5 次/秒），稍后重试';
  if (/UnsupportedOperation/.test(code)) return '该语言或该文本不被支持（注意目标语言码与长度）';
  if (/ResourceNotFound/.test(code)) return '未开通机器翻译服务，先在控制台开通';
  if (/InvalidParameter/.test(code)) return '参数不合法（检查源/目标语言码）';
  return '';
}

async function tmtCall(action, payload, cfg) {
  const sid = String(cfg.txSecretId || '').trim();
  const skey = String(cfg.txSecretKey || '').trim();
  if (!sid || !skey) throw new Error('未配置腾讯云 SecretId / SecretKey（先去设置页填）');
  const region = String(cfg.txRegion || 'ap-guangzhou').trim();

  const ts = Math.floor(Date.now() / 1000);
  const date = new Date(ts * 1000).toISOString().slice(0, 10);
  const body = JSON.stringify(payload);
  const ctype = 'application/json; charset=utf-8';
  const signedHeaders = 'content-type;host';
  const canonicalRequest = [
    'POST', '/', '',
    `content-type:${ctype}\nhost:${TMT_HOST}\n`,
    signedHeaders,
    await _sha256Hex(body),
  ].join('\n');
  const scope = `${date}/${TMT_SERVICE}/tc3_request`;
  const stringToSign = ['TC3-HMAC-SHA256', String(ts), scope, await _sha256Hex(canonicalRequest)].join('\n');
  const kDate = await _hmac(_enc.encode('TC3' + skey), date);
  const kService = await _hmac(kDate, TMT_SERVICE);
  const kSigning = await _hmac(kService, 'tc3_request');
  const signature = _hex(await _hmac(kSigning, stringToSign));

  const r = await fetch(`https://${TMT_HOST}`, {
    method: 'POST',
    headers: {
      'Content-Type': ctype,
      'X-TC-Action': action,
      'X-TC-Version': TMT_VERSION,
      'X-TC-Timestamp': String(ts),
      'X-TC-Region': region,
      Authorization: `TC3-HMAC-SHA256 Credential=${sid}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body,
  });
  const j = await r.json().catch(() => null);
  if (!j) throw new Error(`腾讯云返回 HTTP ${r.status}（非 JSON）`);
  const resp = j.Response || {};
  if (resp.Error) {
    const code = resp.Error.Code || 'Unknown';
    const hint = txErrHint(String(code));
    throw new Error(`腾讯云 ${code}：${resp.Error.Message || ''}${hint ? ' → ' + hint : ''}`);
  }
  return resp;
}

// 超过单次上限就按句子边界切开，逐段译后拼回
function splitForTmt(text) {
  if (text.length <= TMT_MAX_CHARS) return [text];
  const parts = [];
  let buf = '';
  for (const seg of text.split(/(?<=[。！？!?\.\n])/)) {
    if ((buf + seg).length > TMT_MAX_CHARS && buf) { parts.push(buf); buf = ''; }
    if (seg.length > TMT_MAX_CHARS) {
      for (let i = 0; i < seg.length; i += TMT_MAX_CHARS) parts.push(seg.slice(i, i + TMT_MAX_CHARS));
    } else buf += seg;
  }
  if (buf) parts.push(buf);
  return parts;
}

async function tencentTranslate({ text, from, to, cfg }) {
  const chunks = splitForTmt(text);
  const out = [];
  let detected = null;
  for (const chunk of chunks) {
    const payload = {
      SourceText: chunk,
      Source: from && from !== 'auto' ? txLang(from) : 'auto',
      Target: txLang(to),
      ProjectId: Number(cfg.txProjectId || 0),
    };
    const resp = await tmtThrottle(() => tmtCall('TextTranslate', payload, cfg));
    if (resp.Source) detected = resp.Source;
    out.push(resp.TargetText || '');
  }
  const joined = out.join('');
  if (!joined.trim()) throw new Error('腾讯云返回空译文');
  return {
    text: joined,
    detected: detected ? (detected === 'zh' ? 'zh-CN' : detected === 'jp' ? 'ja' : detected === 'kr' ? 'ko' : detected) : null,
    engine: chunks.length > 1 ? `tencent(${chunks.length}段)` : 'tencent',
  };
}

function aiSystemPrompt(cfg, to) {
  const langName = LANGS[to] || to;
  const extra = (cfg.aiPrompt || '').trim();
  return [
    `你是一名专业翻译。把用户给出的内容翻译成${langName}。`,
    '规则：只输出译文本身，不要解释、不要加引号、不要复述原文；保留原文的分段、列表、代码块与术语；若原文是单个单词或短语，先给最贴切的译法，必要时在括号内补一个极简说明。',
    extra ? `附加要求：${extra}` : '',
  ].filter(Boolean).join('\n');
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

async function aiTranslate({ text, to, cfg }, onDelta) {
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
      temperature: 0.2,
      messages: [
        { role: 'system', content: aiSystemPrompt(cfg, to) },
        { role: 'user', content: text },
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
    return { text: out, engine: 'ai', detected: null };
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
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      const data = s.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const j = JSON.parse(data);
        const d = j.choices?.[0]?.delta?.content || '';
        if (d) { full += d; onDelta && onDelta(d); }
      } catch {}
    }
  }
  if (!full.trim()) throw new Error('AI 返回空内容');
  return { text: full, engine: 'ai', detected: null };
}

async function dispatch(req, onDelta) {
  const cfg = await getSettings();
  const to = req.to || cfg.targetLang;
  const from = req.from || cfg.sourceLang;
  const engine = req.engine || cfg.engine;
  const text = String(req.text || '').trim();
  if (!text) throw new Error('没有要翻译的内容');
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
  if (engine === 'tencent') return tencentTranslate({ text, from, to, cfg });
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
