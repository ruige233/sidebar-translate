/* Sidebar Translate — side panel logic */

const $ = (id) => document.getElementById(id);
const DEFAULT_LANGS = {
  'zh-CN': '简体中文', 'zh-TW': '繁體中文', 'en': 'English', 'ja': '日本語',
  'ko': '한국어', 'fr': 'Français', 'de': 'Deutsch', 'es': 'Español',
  'ru': 'Русский', 'pt': 'Português', 'it': 'Italiano', 'ar': 'العربية',
  'th': 'ไทย', 'vi': 'Tiếng Việt', 'id': 'Bahasa Indonesia', 'tr': 'Türkçe',
};

let settings = null;
let port = null;
let seq = 0;
let curReq = null;
let lastResult = '';

// 告诉 background "这个侧栏活着"，它据此判断是否需要 open() / 退回独立窗口
function connectPanelPort() {
  try {
    const port = chrome.runtime.connect({ name: 'panel' });
    port.onDisconnect.addListener(() => setTimeout(connectPanelPort, 1000));
  } catch {
    setTimeout(connectPanelPort, 1000);
  }
}
connectPanelPort();

function connect() {
  port = chrome.runtime.connect({ name: 'tx' });
  port.onMessage.addListener((m) => {
    if (m.id !== curReq) return;
    if (m.type === 'delta') {
      render(lastResult + m.text, true);
      lastResult += m.text;
    } else if (m.type === 'done') {
      lastResult = m.text || lastResult;
      render(lastResult, false);
      if (m.detected) $('meta').textContent = `检测：${m.detected} · ${m.engine}`;
      else $('meta').textContent = m.engine || '';
      renderDict(m.dict);
      curReq = null;
      loadHistory();
    } else if (m.type === 'error') {
      $('dst').innerHTML = '';
      const e = document.createElement('div');
      e.className = 'err';
      e.textContent = '翻译失败：' + m.message;
      $('dst').append(e);
      curReq = null;
    }
  });
  port.onDisconnect.addListener(() => {
    port = null;
    setTimeout(connect, 300);
  });
}

chrome.runtime.onMessage.addListener((m) => {
  if (m?.type === 'tx-progress') {
    $('btn-page').textContent = `${m.done}/${m.total}`;
    if (m.done >= m.total) setTimeout(() => { $('btn-page').textContent = '整页'; }, 800);
  }
});

function render(text, streaming) {
  const box = $('dst');
  box.textContent = text;
  if (streaming) {
    const c = document.createElement('span');
    c.className = 'caret';
    box.append(c);
  }
}

function renderDict(dict) {
  const box = $('dict');
  box.innerHTML = '';
  if (!Array.isArray(dict) || !dict.length) return;
  for (const d of dict.slice(0, 3)) {
    const block = document.createElement('div');
    block.className = 'dict-block';
    const pos = document.createElement('div');
    pos.className = 'dict-pos';
    pos.textContent = d.pos || '';
    block.append(pos);
    for (const e of (d.terms || []).slice(0, 8)) {
      const row = document.createElement('div');
      row.className = 'dict-row';
      row.textContent = e.join('  ');
      block.append(row);
    }
    box.append(block);
  }
}

async function translate() {
  const text = $('src').value.trim();
  if (!text) return;
  lastResult = '';
  $('dict').innerHTML = '';
  $('dst').innerHTML = '<span class="ph">翻译中…</span>';
  curReq = ++seq;
  const req = {
    text,
    engine: $('engine').value,
    from: $('from').value,
    to: $('to').value,
  };
  if (!port) connect();
  port.postMessage({ type: 'translate', id: curReq, req });
}

function setupLangs() {
  const from = $('from');
  const to = $('to');
  for (const [code, name] of Object.entries(DEFAULT_LANGS)) {
    from.append(new Option(name, code));
    to.append(new Option(name, code));
  }
  from.value = settings.sourceLang || 'auto';
  to.value = settings.targetLang || 'zh-CN';
}

async function loadHistory() {
  const { history = [] } = await chrome.storage.local.get('history');
  const box = $('hist');
  box.innerHTML = '';
  for (const h of history.slice(0, 30)) {
    const item = document.createElement('button');
    item.className = 'hist-item';
    const s = document.createElement('div');
    s.className = 'hist-src';
    s.textContent = h.src.replace(/\s+/g, ' ').slice(0, 90);
    const d = document.createElement('div');
    d.className = 'hist-dst';
    d.textContent = h.dst.replace(/\s+/g, ' ').slice(0, 90);
    item.append(s, d);
    item.onclick = () => {
      $('src').value = h.src;
      lastResult = h.dst;
      render(h.dst, false);
      $('meta').textContent = h.engine || '';
    };
    box.append(item);
  }
}

async function main() {
  const s = await chrome.storage.local.get('settings');
  settings = { engine: 'ai', targetLang: 'zh-CN', sourceLang: 'auto', ...(s.settings || {}) };
  setupLangs();
  $('engine').value = settings.engine || 'ai';
  connect();
  loadHistory();

  // 外部入口（右键菜单 / 划词气泡）送来的文本：
  // 打开侧栏时读一次 storage 只是兜底；侧栏已经开着时必须靠监听实时灌进来，
  // 否则要「关掉侧栏再打开」才会刷新（旧行为就是只在启动时读一次）。
  let lastIn = { t: '', at: 0 };
  async function applyIncoming(text) {
    const t = String(text || '').trim();
    if (!t) return;
    // 两条通道（消息 + storage 变更）可能重复送达同一条，2 秒内同文只译一次
    if (t === lastIn.t && Date.now() - lastIn.at < 2000) return;
    lastIn = { t, at: Date.now() };
    $('src').value = t;
    try { $('src').scrollTop = 0; $('src').focus({ preventScroll: true }); } catch {}
    await translate();
  }

  // 独立窗口退路会把文本放在 hash 里（#t=...），比 storage 更不容易被别的页面先消费掉
  const hashText = (() => {
    const m = location.hash.match(/[#&]t=([^&]*)/);
    if (!m) return '';
    try { return decodeURIComponent(m[1]); } catch { return ''; }
  })();
  const { pendingText } = await chrome.storage.local.get('pendingText');
  const initial = pendingText || hashText;
  if (initial) {
    if (pendingText) await chrome.storage.local.remove('pendingText');
    applyIncoming(initial);
  }

  chrome.runtime.onMessage.addListener((m, _sender, sendResponse) => {
    if (m?.type === 'fill') { applyIncoming(m.text); sendResponse({ ok: true }); }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.pendingText) return;
    const t = changes.pendingText.newValue;
    if (!t) return;
    chrome.storage.local.remove('pendingText');
    applyIncoming(t);
  });

  $('btn-translate').onclick = translate;
  $('src').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); translate(); }
  });
  $('btn-swap').onclick = () => {
    const f = $('from'), t = $('to');
    if (f.value === 'auto') return;
    const tmp = f.value; f.value = t.value; t.value = tmp;
  };
  $('btn-clear').onclick = () => { $('src').value = ''; $('dst').innerHTML = '<span class="ph">译文会出现在这里</span>'; $('dict').innerHTML = ''; lastResult = ''; };
  $('btn-copy').onclick = async () => {
    if (!lastResult) return;
    await navigator.clipboard.writeText(lastResult);
    $('btn-copy').textContent = '已复制';
    setTimeout(() => ($('btn-copy').textContent = '复制'), 1200);
  };
  $('btn-speak').onclick = () => {
    if (!lastResult) return;
    chrome.tts.stop();
    chrome.tts.speak(lastResult.slice(0, 3000), { lang: $('to').value, rate: 1.0 });
  };
  $('btn-gweb-win').addEventListener('click', async () => {
    // Google 页面带 x-frame-options: SAMEORIGIN，塞不进侧栏，只能在独立窗口里开
    const text = ($('src').value || '').trim();
    const q = new URLSearchParams({
      sl: $('from').value || 'auto',
      tl: $('to').value || 'zh-CN',
      op: 'translate',
    });
    if (text) q.set('text', text);
    const w = 560, h = 860;
    const screenW = (globalThis.screen && screen.width) || 1440;
    const left = Math.max(0, screenW - w - 40);
    chrome.windows.create({
      url: 'https://translate.google.com/?' + q.toString(),
      type: 'popup', width: w, height: h, left, top: 60, focused: true,
    });
  });
  $('btn-opt').onclick = () => chrome.runtime.openOptionsPage();
  $('btn-clear-hist').onclick = async () => { await chrome.storage.local.set({ history: [] }); loadHistory(); };

  $('engine').onchange = () => {
    settings.engine = $('engine').value;
    chrome.storage.local.set({ settings });
  };
  $('to').onchange = () => {
    settings.targetLang = $('to').value;
    chrome.storage.local.set({ settings });
  };
  $('from').onchange = () => {
    settings.sourceLang = $('from').value;
    chrome.storage.local.set({ settings });
  };

  $('btn-page').onclick = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    $('btn-page').textContent = '翻译中';
    $('btn-page').disabled = true;
    try {
      await chrome.tabs.sendMessage(tab.id, {
        type: 'pageTranslate',
        engine: $('engine').value,
        to: $('to').value,
      });
      $('btn-restore').hidden = false;
    } catch (e) {
      $('meta').textContent = '当前页面不允许翻译';
    } finally {
      $('btn-page').textContent = '整页';
      $('btn-page').disabled = false;
    }
  };
  $('btn-restore').onclick = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) chrome.tabs.sendMessage(tab.id, { type: 'pageRestore' }).catch(() => {});
    $('btn-restore').hidden = true;
  };
}

main();
