/* Sidebar Translate — content script: 划词气泡 + 整页翻译 */

(() => {
  if (window.__txInjected) return;
  window.__txInjected = true;

  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'CODE', 'PRE', 'SVG', 'CANVAS', 'IFRAME', 'VIDEO', 'AUDIO']);
  let cfg = { showBubble: true, targetLang: 'zh-CN', engine: 'ai' };
  let port = null;
  let seq = 0;
  const originals = new Map(); // el -> html

  chrome.storage.local.get('settings').then((s) => {
    cfg = { ...cfg, ...(s.settings || {}) };
  });
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.settings) cfg = { ...cfg, ...(ch.settings.newValue || {}) };
  });

  function getPort() {
    if (port) return port;
    port = chrome.runtime.connect({ name: 'tx' });
    port.onDisconnect.addListener(() => { port = null; });
    return port;
  }

  /* ---------- 复用：一次性请求/流式 ---------- */
  function tx(text, { onDelta } = {}) {
    const p = getPort();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const onMsg = (m) => {
        if (m.id !== id) return;
        if (m.type === 'delta') onDelta && onDelta(m.text);
        else if (m.type === 'done') { cleanup(); resolve(m); }
        else if (m.type === 'error') { cleanup(); reject(new Error(m.message)); }
      };
      const cleanup = () => p.onMessage.removeListener(onMsg);
      p.onMessage.addListener(onMsg);
      p.postMessage({ type: 'translate', id, req: { text, engine: cfg.engine, to: cfg.targetLang } });
    });
  }

  /* ---------------- 气泡 UI ---------------- */
  let host = null, root = null, card = null, cardDst = null, bubble = null;

  function ensureUI() {
    if (host) return;
    host = document.createElement('div');
    host.id = '__tx_host__';
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;top:0;left:0;';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .pill, .card {
          position: fixed; font: 13px/1.5 -apple-system, "PingFang SC", sans-serif;
          border-radius: 10px; box-shadow: 0 6px 24px rgba(0,0,0,.18);
          background: #fff; color: #1a1a1a; border: 1px solid #e5e7eb;
        }
        @media (prefers-color-scheme: dark) {
          .pill, .card { background: #1c1f23; color: #e8eaed; border-color: #2a2d31; }
          .card .foot button { background: #23262b; color: #e8eaed; border-color: #2a2d31; }
        }
        .pill { padding: 3px 9px; cursor: pointer; font-weight: 600; color: #2f6feb; user-select: none; }
        .pill:hover { background: #f2f6ff; }
        .card { width: 340px; max-width: 92vw; padding: 10px 12px; }
        .card .head { font-size: 11px; opacity: .6; margin-bottom: 4px; display: flex; justify-content: space-between; }
        .card .dst { white-space: pre-wrap; word-break: break-word; max-height: 46vh; overflow: auto; font-size: 13.5px; line-height: 1.6; }
        .card .foot { display: flex; gap: 6px; margin-top: 8px; }
        .card .foot button {
          font: inherit; font-size: 12px; padding: 3px 8px; border-radius: 6px;
          border: 1px solid #e5e7eb; background: #f6f7f9; color: inherit; cursor: pointer;
        }
        .card .foot .grow { flex: 1; }
        .err { color: #c0392b; }
        .caret { display: inline-block; width: 5px; height: 12px; background: #2f6feb; vertical-align: -2px; animation: b 1s steps(2) infinite; }
        @keyframes b { 50% { opacity: 0 } }
      </style>
      <div class="pill" hidden>译</div>
      <div class="card" hidden>
        <div class="head"><span class="tag">Chrome 侧栏翻译</span><span class="close" style="cursor:pointer">✕</span></div>
        <div class="dst"></div>
        <div class="foot">
          <button class="copy">复制</button>
          <button class="speak">朗读</button>
          <button class="panel grow">在侧栏打开</button>
        </div>
      </div>`;
    document.documentElement.appendChild(host);
    bubble = root.querySelector('.pill');
    card = root.querySelector('.card');
    cardDst = card.querySelector('.dst');
    bubble.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); runBubble(); });
    card.querySelector('.close').addEventListener('click', hideAll);
    card.querySelector('.copy').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(cardDst.textContent); } catch {}
    });
    card.querySelector('.speak').addEventListener('click', () => {
      chrome.tts.stop();
      chrome.tts.speak(cardDst.textContent.slice(0, 2000), { lang: cfg.targetLang });
    });
    card.querySelector('.panel').addEventListener('click', async () => {
      const t = cardDst.dataset.src || '';
      if (t) await chrome.storage.local.set({ pendingText: t.slice(0, 6000) });
      hideAll();
      try { chrome.runtime.sendMessage({ type: 'openPanel' }); } catch {}
    });
  }

  function hideAll() {
    if (bubble) bubble.hidden = true;
    if (card) card.hidden = true;
  }

  function place(el, rect, above) {
    const w = el === card ? 340 : 34;
    let x = rect.left + rect.width / 2 - w / 2;
    x = Math.max(8, Math.min(x, window.innerWidth - w - 8));
    let y = above ? rect.top - (el === card ? 0 : 34) - 8 : rect.bottom + 8;
    if (el === card) {
      y = Math.min(rect.bottom + 8, window.innerHeight - 40);
      if (y + 260 > window.innerHeight) y = Math.max(8, rect.top - 268);
    }
    el.style.left = x + 'px';
    el.style.top = Math.max(8, y) + 'px';
  }

  let lastSelText = '';

  document.addEventListener('mouseup', (e) => {
    if (host && host.contains(e.target)) return;
    setTimeout(() => {
      const sel = window.getSelection();
      const text = (sel?.toString() || '').trim();
      if (!text || text.length < 2 || text.length > 4000) { hideAll(); return; }
      if (!cfg.showBubble) return;
      const r = sel.getRangeAt(0).getBoundingClientRect();
      if (!r || (!r.width && !r.height)) return;
      lastSelText = text;
      ensureUI();
      card.hidden = true;
      bubble.hidden = false;
      place(bubble, r, false);
    }, 10);
  });

  document.addEventListener('mousedown', (e) => {
    if (host && host.contains(e.target)) return;
    hideAll();
  });

  async function runBubble() {
    if (!lastSelText) return;
    const r = bubble.getBoundingClientRect();
    const rect = { left: r.left, right: r.right, width: r.width, top: r.top, bottom: r.bottom };
    bubble.hidden = true;
    card.hidden = false;
    place(card, { ...rect, bottom: rect.bottom }, false);
    cardDst.dataset.src = lastSelText;
    cardDst.innerHTML = '<span style="opacity:.6">翻译中…</span>';
    let acc = '';
    try {
      await tx(lastSelText, {
        onDelta: (d) => {
          acc += d;
          cardDst.textContent = acc;
          const c = document.createElement('span');
          c.className = 'caret';
          cardDst.append(c);
        },
      });
      cardDst.textContent = acc;
    } catch (err) {
      cardDst.innerHTML = '<span class="err">翻译失败：' + String(err.message || err) + '</span>';
    }
  }

  /* ---------------- 整页翻译 ---------------- */
  function isBlock(el) {
    const d = getComputedStyle(el).display;
    return d !== 'inline' && d !== 'contents' && d !== 'inline-block' && d !== 'inline-flex';
  }

  function collectBlocks() {
    const out = [];
    const walk = (el) => {
      for (const ch of el.children) {
        if (SKIP.has(ch.tagName)) continue;
        if (ch.id === '__tx_host__') continue;
        const hasBlockChild = [...ch.children].some((c) => !SKIP.has(c.tagName) && isBlock(c));
        if (hasBlockChild) { walk(ch); continue; }
        const t = (ch.innerText || ch.textContent || '').trim();
        if (t.length > 1 && t.length < 5000 && /[\p{L}]/u.test(t)) out.push(ch);
      }
    };
    if (document.body) walk(document.body);
    return out;
  }

  async function pageTranslate() {
    const blocks = collectBlocks();
    if (!blocks.length) return { count: 0 };
    let done = 0;
    const total = blocks.length;
    chrome.runtime.sendMessage({ type: 'tx-progress', done: 0, total }).catch(() => {});
    const CONC = 3;
    let i = 0;
    const worker = async () => {
      while (i < blocks.length) {
        const el = blocks[i++];
        const text = (el.innerText || el.textContent || '').trim();
        if (!text) { done++; continue; }
        try {
          const res = await tx(text);
          if (res.text && res.text.trim()) {
            if (!originals.has(el)) originals.set(el, el.innerHTML);
            el.textContent = res.text;
          }
        } catch (e) {
          /* 单块失败不影响整体 */
        }
        done++;
        if (done % 2 === 0 || done === total) {
          chrome.runtime.sendMessage({ type: 'tx-progress', done, total }).catch(() => {});
        }
      }
    };
    await Promise.all(Array.from({ length: CONC }, worker));
    return { count: total };
  }

  function pageRestore() {
    for (const [el, html] of originals) {
      try { el.innerHTML = html; } catch {}
    }
    const n = originals.size;
    originals.clear();
    return n;
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === 'pageTranslate') {
      pageTranslate()
        .then((r) => sendResponse({ ok: true, ...r }))
        .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
      return true;
    }
    if (msg?.type === 'pageRestore') {
      const n = pageRestore();
      sendResponse({ ok: true, n });
      return true;
    }
    if (msg?.type === 'ping') { sendResponse({ ok: true }); return true; }
  });
})();
