# chrome-sidebar-translate — Chrome 侧栏翻译（Chrome MV3 扩展）

目录、GitHub 仓库与扩展显示名统一为 `chrome-sidebar-translate` /「Chrome 侧栏翻译」（原名 `sidebar-translate`，旧地址会 302 重定向）。

替代 Zent Translate（Google Translate in Sidepanel，`lopnbnfpjmgpbppclhclehhgafnifija`）的自建版本。
**不依赖任何付费服务**：默认引擎走任意 OpenAI 兼容网关（模型从接口自动获取），备用引擎走 Google / Bing 免费端点，
Google 裸接口被限流时还有一个「网页版通道」引擎（走 translate.google.com 自己的 RPC，实测不受那套 429 影响）。

当前版本 **v1.3.3**（2026-12-05）：改名为「Chrome 侧栏翻译 · Chrome Sidebar Translate」（功能未变，扩展 ID 不变，设置与历史保留）。v1.3.2：侧栏没开时，右键菜单会真的把侧栏弹出来（打不开就退成一个独立的窄窗口，功能一致）。v1.3.1：侧栏已打开时，右键菜单 / 划词气泡送来的文本立即刷新并自动翻译（不必再关掉重开侧栏）。v1.3.0：去掉腾讯云引擎、修 AI 引擎被网关丢 system 的问题、新增 Google 网页版通道。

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

从 GitHub 安装：`git clone https://github.com/ruige233/chrome-sidebar-translate.git`，然后按上面 3 步选 clone 下来的目录。

扩展 ID 由 `manifest.json` 里的 `key` 固定为 `bbjgblfdalclnigfdkcngapbnnmaikdd`，重装不会变，`chrome.storage.local` 里的设置与历史可保留。

---

## 三个引擎 + 一条绕限流的网页版通道

在侧栏顶部"引擎"下拉或设置页里选。

| 引擎 | 走什么 | 需要 Key | 备注 |
|---|---|---|---|
| **AI（默认）** | 本机 OpenAI 兼容网关，DeepSeek-V4.1-Flash，SSE 流式 | 否 | 质量最好，整页翻译/划词都用它 |
| **Google** | `translate.googleapis.com/translate_a/single`，`client=at` 优先、`gtx` 回退 | 否 | 两档 client 都失败时**自动降级到 Bing** 并在结果下方标注 |
| **Bing** | `www.bing.com/ttranslatev3`（页面取 `IG` / `params_AbusePreventionHelper`） | 否 | 稳定、快；token 缓存 10 分钟 |
| **Google 网页版** | `translate.google.com` 的 `batchexecute` RPC（`rpcids=MkEWBc`） | 否 | 裸接口 429 时的兜底：等同"在网页上点翻译"，实测 0.7–1.6s，不开窗口、不抢焦点 |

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

## 功能

- **侧栏没开时右键菜单会自己打开它**：`sidePanel.open()` 必须在用户手势的同一个任务里同步调用（前面只要 `await` 一次，Chrome 就判手势失效、静默不弹）；万一 Chrome 还是不开，就退回一个贴右侧的独立窄窗口，内容照样显示并自动翻译。
- **外部入口会实时刷新侧栏**：侧栏开着时，右键「翻译选中内容」或点划词气泡，侧栏原文立刻被替换并自动翻译；两条通道（推送消息 + storage 变更）互为兜底，重复送达只译一次。

- **模型列表**：从 `{BaseURL}/models` 自动获取并下拉选择，不手打
- **Chrome 侧栏翻译**：原文/译文双栏，流式输出（AI 引擎），可复制、可朗读（`chrome.tts`）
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

### 裸接口都被限了怎么办：Google 网页版通道

2026-11-29 同一出口 IP 下对比（`client=at` 当天也间歇 429）：

| 通道 | 结果 |
|---|---|
| `client=at` / `gtx` / `dict-chrome-ex` / `webapp` | 429 / 302→`/sorry` / 403 |
| `https://translate.google.com/` 页面本体 | **200** |
| 页面内 `POST /_/TranslateWebserverUi/data/batchexecute?rpcids=MkEWBc` | **200，0.7–1.6s 出译文**（实测"敏捷的棕色狐狸跳过了那只懒狗。"） |

结论：**限流是打在裸接口上的，网页版自己的通道没事**。所以引擎里加了 `gweb`：
从 `translate.google.com` 首页抠出 `f.sid` / `bl`（缓存 30 分钟，抠不到也照样能发），
再照网页的做法 POST `batchexecute`，从回包 `payload[1][0][*][5][*][0]` 里取译文句子拼回去。
不渲染页面、不抢焦点、不开标签页。返回空时自动换一份 `f.sid` 重试一次。

**能不能把 Google 页面直接内嵌进侧栏？不能。** 实测 `https://translate.google.com/` 响应头带
`x-frame-options: SAMEORIGIN`（外加 CSP），iframe 一定被拒。所以给了两个出口：

- 引擎下拉选 **Google 网页版** → 译文回到侧栏（走 RPC，见上）
- 右上角 **↗G** 按钮 → 用 `chrome.windows.create({type:'popup'})` 在侧栏旁边开一个独立的
  Google 翻译网页窗口，并把侧栏里的原文和语言一起带过去（这条是纯网页 UI，想用它的词典/发音时用）

**要不要申请 Cloud Translation API**：取决于你对"稳定"的要求。

- 官方 Basic v2/v3：**$20 / 百万字符，每月前 50 万字符免费**；配额独立、有 SLA、不会弹人机验证。个人每天几千字，一年也走不出免费额度。
- 代价：要 GCP 项目 + 绑卡 + 启用 API + 拿 key，且**请求仍要走代理出网**（目前出口可达，问题不在连通性）。
- 结论：能解决"限流/验证"这一类卡顿，但换不来"墙内直连"。只是自用的话，`client=at` + Bing 降级已经够，不建议为这个去绑卡。

想要"确定不卡"且零成本，优先顺序：
1. 用默认的 **AI 引擎**（本机网关，实测 1.5s/句，无任何配额）
2. Google `at`
3. Bing
4. 真在意 SLA 再上官方 API（DeepL API Free 每月 50 万字符也够个人用）

## 已知限制

- **划词气泡**在侧栏已关闭时无法直接唤出侧栏（内容脚本没有手势能传给 service worker），会改用独立窄窗口显示；侧栏开着时一切正常。

1. **Google 免费端点随时可能收紧**：`client=at` 是无 key 的免费 class，Google 随时可加验证。已内置 `gtx` 回退、Bing 兜底、以及 `gweb` 网页版通道三层。
2. **Bing 在 headless Chrome 下 401**：Bing 校验 UA 指纹，`HeadlessChrome` 会被拒（`{"ShowCaptcha":false}`）。真人使用不受影响；跑自动化测试要 headed 模式（`scripts/selftest.mjs` 默认 headed，窗口放在屏幕外）。
3. **`gweb` 首调用要拉一次首页**（约 3 MB）拿 `f.sid`/`bl`，之后 30 分钟内复用；拉不到也能发请求。
4. **`gweb` 整页翻译会慢**：每块一次 RPC，长页面建议整页用 AI 引擎（默认就是）。
5. **AI 引擎依赖网关的正确性**：有些中转会把 `messages` 里的 `system` 丢掉，模型于是把原文当"润色/总结"任务。
   已把指令同时写进 `system` 和 `user`（原文用 `<<< >>>` 包住），并对"看着不像译文"的结果强制重试一次；
   仍失败会在结果里标注「接口可能忽略了指令，结果未必是译文」。诊断脚本：`node scripts/ai_check.mjs`。
6. **整页翻译按块替换**，不重排布局；动态加载的节点不会自动重译，需要再点一次。
7. 目标语言跟随设置；「自动检测」源语言对所有引擎都支持。

---

## 自测

```bash
node scripts/selftest.mjs                 # 扩展端到端（headed，窗口在屏幕外）
node scripts/ai_check.mjs                 # AI 引擎：含"网关丢 system"模拟代理的重试验证
```

当前结果：**selftest FAIL=0 / 20 项**（sidepanel 加载、语言下拉、AI 翻译、历史写入、service worker、Google 降级、Bing、
Google 网页版通道、网页版引擎标注、↗G 按钮、模型列表从接口拉取、模型提示、自动选中模型、内容脚本应答、
整页翻译出中文、整页还原、划词气泡出现、气泡流式译文…），**ai_check PASS=11 FAIL=0**。

`ai_check.mjs` 会起一个**故意剥掉 `system` 的本地代理**验证重试兜底：直连网关出中文（engine=ai）→
经剥 system 的代理首次果然跑偏 → 走 `aiTranslate` 仍拿到中文译文 → 死回英文成稿的假网关会被标注告警。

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
chrome-sidebar-translate/
├── manifest.json          MV3，固定 key（扩展 ID 稳定）
├── background.js          service worker：引擎调度 / 缓存 / 历史 / 上下文菜单
├── content.js             划词气泡 + 整页翻译/还原（shadow DOM）
├── sidepanel.html/.css/.js 侧栏 UI
├── options.html/.js       设置页 + 引擎自测
├── icons/                 16/32/48/128 PNG（headless Chrome 渲染）
├── docs/screenshots/      README 用截图
├── scripts/selftest.mjs   CDP 端到端自测（20 项）
└── scripts/ai_check.mjs   AI 引擎自检（含"网关丢 system"模拟代理）
```

---

## 许可证与免责

MIT（见 `LICENSE`）。代码按"现状"提供，不保证任何第三方端点（Google / Bing）的可用性与条款合规性——
这些端点各有自己的使用条款，正式分发或商用前请自行确认。
