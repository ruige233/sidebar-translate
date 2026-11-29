/* Sidebar Translate — options */

const $ = (id) => document.getElementById(id);
const FIELDS = ['engine', 'targetLang', 'sourceLang', 'aiBaseUrl', 'aiModel', 'aiKey', 'aiPrompt',
  'txSecretId', 'txSecretKey', 'txRegion', 'txProjectId'];

async function load() {
  const { settings = {} } = await chrome.storage.local.get('settings');
  for (const f of FIELDS) if (settings[f] != null) $(f).value = settings[f];
  $('showBubble').checked = settings.showBubble !== false;
}

function read() {
  const out = {};
  for (const f of FIELDS) out[f] = $(f).value.trim();
  out.showBubble = $('showBubble').checked;
  return out;
}

async function save() {
  const { settings = {} } = await chrome.storage.local.get('settings');
  const merged = { ...settings, ...read() };
  await chrome.storage.local.set({ settings: merged });
  $('status').textContent = '已保存 ✓';
  setTimeout(() => ($('status').textContent = ''), 1500);
}

async function test() {
  await save();
  const st = $('status');
  st.textContent = '测试中…';
  const t0 = performance.now();
  const port = chrome.runtime.connect({ name: 'tx' });
  const id = Math.floor(Math.random() * 1e9);
  const timer = setTimeout(() => { st.textContent = '超时（30s）'; try { port.disconnect(); } catch {} }, 30000);
  port.onMessage.addListener((m) => {
    if (m.id !== id) return;
    if (m.type === 'done') {
      clearTimeout(timer);
      const ms = Math.round(performance.now() - t0);
      st.textContent = `${m.engine} · ${ms}ms · ${m.text}`;
      try { port.disconnect(); } catch {}
    } else if (m.type === 'error') {
      clearTimeout(timer);
      st.textContent = '失败：' + m.message;
      try { port.disconnect(); } catch {}
    }
  });
  port.postMessage({
    type: 'translate',
    id,
    req: { text: 'Hello, this is a translation test.', engine: $('engine').value, to: $('targetLang').value, from: $('sourceLang').value },
  });
}

/* ---------- 模型列表：从 {BaseURL}/models 拉取后可选 ---------- */
async function fetchModels({ quiet = false } = {}) {
  const hint = $('modelHint');
  const btn = $('fetchModels');
  const baseUrl = $('aiBaseUrl').value.trim();
  const key = $('aiKey').value.trim();
  if (!baseUrl) {
    hint.textContent = '先填接口地址 Base URL';
    return [];
  }
  btn.disabled = true;
  if (!quiet) hint.textContent = '获取中…';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'listModels', payload: { baseUrl, key } });
    if (!res?.ok) throw new Error(res?.error || '未知错误');
    const list = $('aiModelOptions');
    list.innerHTML = '';
    for (const id of res.models) {
      const opt = document.createElement('option');
      opt.value = id;
      list.appendChild(opt);
    }
    // 当前值为空或不在列表里 → 选第一个
    if (!res.models.includes($('aiModel').value.trim())) $('aiModel').value = res.models[0] || '';
    hint.textContent = `已获取 ${res.models.length} 个模型${res.all > res.models.length ? `（共 ${res.all} 个，已隐藏非对话模型）` : ''}，点模型框可下拉选择`;
    return res.models;
  } catch (e) {
    hint.textContent = '获取失败：' + String(e.message || e);
    if (!quiet) hint.textContent += '（仍可手动输入模型名）';
    return [];
  } finally {
    btn.disabled = false;
  }
}

$('save').onclick = save;
$('test').onclick = test;
$('fetchModels').onclick = () => fetchModels();
for (const id of ['aiBaseUrl', 'aiKey']) {
  $(id).addEventListener('change', () => fetchModels({ quiet: true }));
}

load().then(async () => {
  // 列表是空的就顺手拉一次（本地网关无需 Key，通常立刻出结果）
  if (!$('aiModelOptions').children.length) await fetchModels({ quiet: true });
});
