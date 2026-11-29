/* 腾讯云 TMT 引擎自检（Node 端，直接跑 background.js 里的真实签名代码）
 *
 *   node tools/sidebar-translate/scripts/tmt_check.mjs
 *   TMT_SECRET_ID=xxx TMT_SECRET_KEY=yyy node .../tmt_check.mjs    # 含真实调用
 *
 * 检查项：
 *   1. 规范请求串拼接是否与官方文档示例一致（用官方向量校验，不依赖密钥）
 *   2. 语言码映射
 *   3. 长文本切分（不超单次上限）
 *   4. 无密钥/错密钥时能否拿到腾讯云的结构化错误（同时验证端点可达 + 错误映射）
 *   5. 有密钥时真实翻译一次
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const BG = join(HERE, '..', 'background.js');

let pass = 0;
let fail = 0;
const check = (ok, name, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  →  ' + extra : ''}`);
  ok ? pass++ : fail++;
};

/* ---- 在 Node 里加载 background.js：只用 stub 满足顶层 chrome 调用 ---- */
const noop = () => {};
const chromeStub = {
  storage: { local: { get: async () => ({}), set: async () => {} } },
  runtime: {
    onInstalled: { addListener: noop },
    onMessage: { addListener: noop },
    onConnect: { addListener: noop },
  },
  commands: { onCommand: { addListener: noop } },
  contextMenus: { onClicked: { addListener: noop }, create: noop },
  sidePanel: undefined,
  tabs: { query: async () => [] },
};
globalThis.chrome = chromeStub;

const src = readFileSync(BG, 'utf8') + `
;globalThis.__T = { _sha256Hex, _hmac, _enc, tmtCall, tencentTranslate, splitForTmt, txLang, TMT_MAX_CHARS, TMT_HOST, TMT_SERVICE };`;
new Function(src)(); // 经典脚本，无 import/export，可直接执行
const T = globalThis.__T;

/* ---- 1) 官方向量：CanonicalRequest → SHA256 ---- */
{
  const ts = 1551113065;
  const date = new Date(ts * 1000).toISOString().slice(0, 10);
  const payload = '{"Limit": 1, "Filters": [{"Values": ["\\u672a\\u547d\\u540d"], "Name": "instance-name"}]}';
  const ctype = 'application/json; charset=utf-8';
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalRequest = [
    'POST', '/', '',
    `content-type:${ctype}\nhost:cvm.tencentcloudapi.com\nx-tc-action:describeinstances\n`,
    signedHeaders,
    await T._sha256Hex(payload),
  ].join('\n');
  const h = await T._sha256Hex(canonicalRequest);
  check(date === '2019-02-25', '时间戳→UTC 日期', date);
  check(
    (await T._sha256Hex(payload)) === '35e9c5b0e3ae67532d3c9f17ead6c90222632e5b1ff7f6e89887f1398934f064',
    'payload SHA256 与官方示例一致'
  );
  check(h === '7019a55be8395899b900fb5564e4200d984910f34794a27cb3fb7d10ff6a1e84',
    'CanonicalRequest SHA256 与官方示例一致', h.slice(0, 16) + '…');
}

/* ---- 2) 语言码 ---- */
check(T.txLang('zh-CN') === 'zh' && T.txLang('ja') === 'jp' && T.txLang('ko') === 'kr' && T.txLang('zh-TW') === 'zh-TW',
  '语言码映射（zh-CN→zh / ja→jp / ko→kr）');

/* ---- 3) 长文本切分 ---- */
{
  const long = '这是一句话。'.repeat(600); // 3600 字符
  const parts = T.splitForTmt(long);
  check(parts.every((p) => p.length <= T.TMT_MAX_CHARS), '长文本切分不超上限',
    `${long.length} 字符 → ${parts.length} 段，最长 ${Math.max(...parts.map((p) => p.length))}`);
  check(parts.join('') === long, '切分无丢字');
}

/* ---- 4) 端点可达 + 错误映射（无密钥） ---- */
try {
  await T.tmtCall('TextTranslate', { SourceText: 'Hello', Source: 'auto', Target: 'zh', ProjectId: 0 }, {});
  check(false, '未配置密钥时应报错');
} catch (e) {
  check(/未配置腾讯云/.test(e.message), '未配置密钥的提示清晰', e.message.slice(0, 40));
}

const ID = process.env.TMT_SECRET_ID || process.argv[2];
const KEY = process.env.TMT_SECRET_KEY || process.argv[3];
if (!ID || !KEY) {
  console.log('SKIP  真实调用（未提供 TMT_SECRET_ID / TMT_SECRET_KEY）');
} else {
  // 4a) 假密钥也要能拿到腾讯云的结构化错误 → 证明跨域可达、签名格式被接受
  try {
    await T.tmtCall('TextTranslate', { SourceText: 'Hello', Source: 'auto', Target: 'zh', ProjectId: 0 },
      { txSecretId: 'AKIDfakefakefakefakefakefakefakefake', txSecretKey: 'fake', txRegion: 'ap-guangzhou' });
    check(false, '假密钥应被拒');
  } catch (e) {
    check(/腾讯云 AuthFailure|腾讯云 AuthFailure\.SignatureFailure/.test(e.message), '假密钥返回腾讯云结构化错误（端点可达）',
      e.message.slice(0, 70));
  }
  // 4b) 真实调用
  const t0 = Date.now();
  try {
    const r = await T.tencentTranslate({
      text: 'Hello, this is a translation test.',
      from: 'auto', to: 'zh-CN',
      cfg: { txSecretId: ID, txSecretKey: KEY, txRegion: process.env.TMT_REGION || 'ap-guangzhou', txProjectId: 0 },
    });
    check(!!r.text && /[\u4e00-\u9fa5]/.test(r.text), '腾讯云真实翻译',
      `${r.text} · ${r.engine} · ${Date.now() - t0}ms · detected=${r.detected}`);
  } catch (e) {
    check(false, '腾讯云真实翻译', e.message.slice(0, 120));
  }
}

console.log(`\nPASS=${pass} FAIL=${fail}`);
process.exit(fail ? 1 : 0);
