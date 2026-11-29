# sidebar-translate — 免费侧栏翻译（Chrome MV3 扩展）

替代 Zent Translate（Google Translate in Sidepanel，`lopnbnfpjmgpbppclhclehhgafnifija`）的自建版本。
**不依赖任何付费服务**：默认引擎走任意 OpenAI 兼容网关（模型从接口自动获取），备用引擎走 Google / Bing 免费端点，可选腾讯云 TMT。

| 侧栏 | 设置页 |
|---|---|
| ![侧栏](docs/screenshots/sidepanel.png) | ![设置](docs/screenshots/options.png) |

---

## 为什么自建而不是打补丁

对原插件的静态侦察（v5.3.7，WXT 构建）：

| 事实 | 证据 |
|---|---|
| 免费档（Google/Bing/DeepL/百度）只是公共端点封装 | `background.js` 里直接 `fetch translate.googleapis.com/translate_a/single?client=gtx` 与 `www.bing.com/ttranslatev3` |
| VIP 能力是**服务端配额** | AI 翻译请求发到 `https://www.zenttranslate.com/api/extension/ai-providers`，`withCredentials:true`，返回 401 `unauthorized` / 429 `quota_exceeded` |
| 额度与服务端判定 | 文案 `100/day on PRO, 500/day on ULTRA`；`upgrade.vipActiveDesc` 列 unlimited AI translations / document translation / terminology glossaries |

结论：客户端能 patch 的只有那个"升级"弹窗和按钮灰态，**AI 额度与账号态在服务端**，改本地二进制拿不到。
所以这里把免费引擎全复刻，AI 部分换成自己的网关 —— 结果比原版免费档更强（无条数限制、可换模型）。

---

## 安装（一次性）

1. Chrome 打开 `chrome://extensions`
2. 右上角打开 **开发者模式**
3. 点 **加载已解压的扩展程序** → 选本仓库根目录（含 `manifest.json` 的那层）
4. 工具栏出现图标；点它打开侧栏（或按 `Alt+S`）

> Chrome 137+ 已移除 `--load-extension` 命令行开关，只能走上面的 UI。
> 自动化测试可用 CDP：`--remote-debugging-pipe --enable-unsafe-extension-debugging` + `Extensions.loadUnpacked`（见 `scripts/selftest.mjs`）。

从 GitHub 安装：`git clone https://github.com/ruige233/sidebar-translate.git`，然后按上面 3 步选 clone 下来的目录。

扩展 ID 由 `manifest.json` 里的 `key` 固定为 `bbjgblfdalclnigfdkcngapbnnmaikdd`，重装不会变，`chrome.storage.local` 里的设置与历史可保留。

---

## 四个引擎

在侧栏顶部"引擎"下拉或设置页里选。

| 引擎 | 走什么 | 需要 Key | 备注 |
|---|---|---|---|
| **AI（默认）** | 本机 OpenAI 兼容网关，DeepSeek-V4.1-Flash，SSE 流式 | 否 | 质量最好，整页翻译/划词都用它 |
| **Google** | `translate.googleapis.com/translate_a/single`，`client=at` 优先、`gtx` 回退 | 否 | 两档 client 都失败时**自动降级到 Bing** 并在结果下方标注 |
| **Bing** | `www.bing.com/ttranslatev3`（页面取 `IG` / `params_AbusePreventionHelper`） | 否 | 稳定、快；token 缓存 10 分钟 |
| **腾讯云 TMT** | `tmt.tencentcloudapi.com`，API v3 / TC3-HMAC-SHA256 | **是**（SecretId + SecretKey） | 国内直连、不走代理；**按量付费**（58 元/百万字符）；默认 5 次/秒（已内置排队） |

**AI 引擎默认配置**（设置页可改）：

- Base URL：`http://127.0.0.1:20002/v1`
- 模型：`DeepSeek-V4.1-Flash`
- Key：留空即可（该网关不校验）

**模型不用手打**：设置页点「获取列表」（或在 Base URL / Key 改动后自动触发），扩展会 `GET {BaseURL}/models`
把返回的模型灌进下拉（`<datalist>`），直接选；`embedding / rerank / tts / whisper / 绘图` 这类非对话模型会自动隐藏，
过滤后为空则显示全部。接口不通时会明确报错并保留手动输入（模型框本身仍是可编辑的 combobox）。

本机其他可用网关（同样免 Key），按需切换：

| 端口 | 来源 | 说明 |
|---|---|---|
| 20001 | wb2api | workbuddy 线路 |
| 20002 | — | DeepSeek-V4.1-Flash，本次实测最快（≈2.7s） |
| 20005 | — | 备用 |
| 20006 | codearts2api | 华为 CodeArts 反代 |
| 20007 | quick2api | claude-haiku-5.5（≈5.9s） |

设置页有「测试当前引擎」按钮，一次会打三种引擎并给出耗时与结果，换网关时先点它。

---

## 腾讯云机器翻译（TMT）

国内直连、不受 Google 出口影响，是"Google 挂了"时最稳的一条。

### 开通与取密钥

1. 控制台 → **机器翻译 TMT** → 开通服务
2. 控制台 → **访问管理 CAM** → 用户 → 新建**子账号**（不要用主账号密钥），只授策略 `QcloudTMTFullAccess`
3. 该子账号 → API 密钥 → 新建密钥，得到 `SecretId` / `SecretKey`
4. 扩展设置页 → 「腾讯云机器翻译」区填入，点「测试当前引擎」验证

Region 默认 `ap-guangzhou`，一般不用改；`ProjectId` 留 `0`。

### 计费（别被"免费额度"误导）

查过官方计费页（2026-10-22 版）：

| 项 | 事实 |
|---|---|
| 文本翻译免费额度 | **无**（只有"端到端图片翻译"有 10 次免费） |
| 后付费价格 | **58 元 / 百万字符**（月用量 0–100 万字符区间），≥100 万字符降为 50 |
| 后付费开关 | **开通后默认关闭**；不买资源包又不开后付费 → 调用直接失败 |
| 预付费资源包 | 1000 万字符 / 1 年 / 550 元（约 55 元每百万） |

按你日常翻几万字算，一个月大概几块钱；但"免费"是不成立的，这点先说清。
**想要真正免费**：DeepL API Free（50 万字符/月）、百度/阿里翻译开放平台（各有少量免费额度，价格政策常变）；或者继续用默认的 AI 引擎 + Google/Bing 兜底（零成本）。

### 实现要点

- **签名在本地算**：TC3-HMAC-SHA256，用 WebCrypto 的 `crypto.subtle` 做 HMAC-SHA256，不依赖任何 SDK；密钥不出本机，只存 `chrome.storage.local`
- **规范请求串已对齐官方向量**：用腾讯云文档里 `DescribeInstances` 示例做过校验，`CanonicalRequest` 的 SHA256 与官方给出的 `7019a55b…ff6a1e84` 一致（见 `scripts/tmt_check.mjs`）
- **限频**：TMT 默认 5 次/秒 → 内置串行队列，每次调用至少间隔 240ms
- **长文本**：官方单次上限 2000 字符（这里按 1800 切），按句号/问号/换行切段后逐段译并拼回
- **错误翻译成人话**：`AuthFailure.SecretIdNotFound` → 检查密钥；`ResourceInsufficient/NoFreeAmount` → 没开后付费或资源包耗尽；`LimitExceeded` → 限频；`ResourceNotFound` → 没开通 TMT

### 自检

```bash
node scripts/tmt_check.mjs        # 签名/切分/端点可达（无需密钥）
TMT_SECRET_ID=... TMT_SECRET_KEY=... node scripts/tmt_check.mjs   # 含真实翻译
```

2026-11-29 实测：签名与官方向量一致；用假密钥调用时服务端返回 `AuthFailure.SecretIdNotFound`（说明**请求到达了腾讯云、签名格式被接受**、浏览器内无 CORS 拦截）。真实翻译需你自己的密钥，在设置页点「测试」即可验证。

### 关于密钥安全

SecretKey 存在扩展的本地存储里，能读到浏览器 profile 的人就能读到它。所以：用**子账号 + 只授 TMT 权限**，不用时在 CAM 里禁用这对密钥即可，泄露面仅限"别人帮你翻了几百万字符"。

## 功能

- **模型列表**：从 `{BaseURL}/models` 自动获取并下拉选择，不手打
- **侧栏翻译**：原文/译文双栏，流式输出（AI 引擎），可复制、可朗读（`chrome.tts`）
- **划词气泡**：选中文字后悬浮「译」，译文在 shadow DOM 里流式刷新
- **整页翻译**：按块级元素替换文本（跳过 `pre/code/script/style/kbd/svg`），译文可一键**还原原文**
- **历史记录**：本地保存最近 120 条，点条目回填
- **快捷键**：`Alt+S` 开关侧栏；右键菜单「翻译选中文字 / 翻译整页（可还原）」
- **隐私**：设置与历史只存 `chrome.storage.local`，除所选引擎端点外无任何外联

---

## Google 为什么老卡 / 要不要申请官方 API

2026-11-29 实测（本机，出口 127.0.0.1:1082）：

| 请求 | 结果 | 说明 |
|---|---|---|
| `client=gtx` | **302 → `www.google.com/sorry`** | 被判定为自动化/异常流量，要求人机验证，1.4s 白等 |
| `client=dict-chrome-ex` / `client=te` / `client=webapp` | 302 / 403 | 同上，或被拒 |
| `client=at` | **200**，1.0–1.4s，连打 8 次全过（含 `dict` 词性） | 网页控件自己用的 class，阈值宽松 |
| `translation.googleapis.com`（官方 v2，无 key） | 403 `Method doesn't allow unregistered callers` | **端点可达、没被 /sorry 拦** |

所以"卡"的主因不是网络慢，是 **gtx 这个老 class 被反滥用策略拦**：等 1.4s 拿到 302，客户端再重试/降级，体感就是卡住。
现在扩展改成 `at` 优先、`gtx` 回退，实测 Google 引擎直连恢复正常（`engine: google(at)`）。

**要不要申请 Cloud Translation API**：取决于你对"稳定"的要求。

- 官方 Basic v2/v3：**$20 / 百万字符，每月前 50 万字符免费**；配额独立、有 SLA、不会弹人机验证。个人每天几千字，一年也走不出免费额度。
- 代价：要 GCP 项目 + 绑卡 + 启用 API + 拿 key，且**请求仍要走代理出网**（目前出口可达，问题不在连通性）。
- 结论：能解决"限流/验证"这一类卡顿，但换不来"墙内直连"。只是自用的话，`client=at` + Bing 降级已经够，不建议为这个去绑卡。

想要"确定不卡"且零成本，优先顺序：
1. 用默认的 **AI 引擎**（本机网关，实测 1.5s/句，无任何配额）
2. Google `at`
3. Bing
4. 真在意 SLA 再上官方 API（或 DeepL API Free 50 万字符/月、腾讯云/百度翻译的免费额度）

## 已知限制

1. **Google 免费端点随时可能收紧**：`client=at` 目前可用，但它同样是无 key 的免费 class，Google 随时可以加验证。已内置 `gtx` 回退与 Bing 兜底。
2. **Bing 在 headless Chrome 下 401**：Bing 校验 UA 指纹，`HeadlessChrome` 会被拒（`{"ShowCaptcha":false}`）。真人使用不受影响；跑自动化测试要 headed 模式（`scripts/selftest.mjs` 默认 headed，窗口放在屏幕外）。
3. **`client=at` 也会间歇性被限**：2026-11-29 当天实测出现过 429，此时自动降级到 Bing；要"确定不卡"就用腾讯云或 AI 引擎。
4. **腾讯云要有密钥**：没填密钥时该引擎会直接报"未配置腾讯云 SecretId / SecretKey"，不会静默失败。
5. **整页翻译用腾讯云会慢**：按块串行调用且受 5 次/秒限频约束，长页面建议整页用 AI 引擎（默认就是）。
6. **整页翻译按块替换**，不重排布局；动态加载的节点不会自动重译，需要再点一次。
7. 目标语言跟随设置；「自动检测」源语言对四个引擎都支持（腾讯云 `Source=auto`）。

---

## 自测

```bash
node scripts/selftest.mjs      # 默认 headed（窗口在屏幕外）
node scripts/selftest.mjs --headless   # 预期 Bing 项失败，仅供排查
```

当前结果：**FAIL=0 / 15 项**，覆盖 sidepanel 加载、语言下拉、AI 翻译、历史写入、service worker 运行、Google（降级）、Bing、腾讯云端点可达、腾讯云未被 CORS 拦、模型列表从接口拉取、模型自动选中、内容脚本应答、整页翻译出中文、整页还原、划词气泡出现与流式译文。

脚本会自建 fixture 页、用临时 profile 启动 Chrome、CDP over pipe 加载扩展，跑完即退出。
**注意**：若你本地 Chrome 已在 9333 之类端口开 remote debugging，测试用的是 pipe，不会连上你的浏览器实例。

---

## 卸载 / 回滚

`chrome://extensions` → 本扩展 → 移除。设置与历史可用
`chrome://extensions` 的「清除数据」或直接删 `chrome.storage.local` 清掉。
本目录可以整份删掉，无系统级残留（无原生宿主、无 LaunchAgent、无 Keychain 项）。

---

## 文件

```
sidebar-translate/
├── manifest.json          MV3，固定 key（扩展 ID 稳定）
├── background.js          service worker：四引擎调度 / 缓存 / 历史 / 上下文菜单
├── content.js             划词气泡 + 整页翻译/还原（shadow DOM）
├── sidepanel.html/.css/.js 侧栏 UI
├── options.html/.js       设置页 + 引擎自测
├── icons/                 16/32/48/128 PNG（headless Chrome 渲染）
├── docs/screenshots/      README 用截图
├── scripts/selftest.mjs   CDP 端到端自测（15 项）
└── scripts/tmt_check.mjs  腾讯云 TC3 签名自检（含官方向量比对）
```

---

## 许可证与免责

MIT（见 `LICENSE`）。代码按"现状"提供，不保证任何第三方端点（Google / Bing / 腾讯云）的可用性与条款合规性——
这些端点各有自己的使用条款，正式分发或商用前请自行确认。腾讯云用量按官方计费，费用与配额以控制台为准。
