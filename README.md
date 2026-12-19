<p align="center">
  <img src="https://readme.sqnori.com/hero/gemini-gateway.webp" width="170" alt="cortico-provider-gemini-gateway" />
</p>

<h1 align="center">Gemini 多合一粮仓 · cortico-provider-gemini-gateway</h1>

<p align="center">
  把 Robin 桌面 OAuth 多号池、官方 Gemini API、自建 Web2API 与自定义 RPC 收进同一套 WebUI 面板，安静喂饱你家 Coo，也替每个账号守住额度与隐私边界。
</p>

<p align="center">
  简体中文 ｜ <a href="./README_en.md">English</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/badge?label=Cortico&amp;value=Provider%20API%20v6&amp;tone=lavender&amp;mode=dark" />
    <img src="https://readme.sqnori.com/svg/badge?label=Cortico&amp;value=Provider%20API%20v6&amp;tone=lavender&amp;mode=light" alt="Cortico Provider API v6" />
  </picture>
  <a href="https://www.npmjs.com/package/cortico-provider-gemini-gateway">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/npm/cortico-provider-gemini-gateway?mode=dark" />
      <img src="https://readme.sqnori.com/svg/npm/cortico-provider-gemini-gateway?mode=light" alt="npm version" />
    </picture>
  </a>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/badge?label=License&amp;value=MIT&amp;tone=sky&amp;mode=dark" />
    <img src="https://readme.sqnori.com/svg/badge?label=License&amp;value=MIT&amp;tone=sky&amp;mode=light" alt="License MIT" />
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/badge?label=Node&amp;value=%3E%3D22&amp;tone=mint&amp;mode=dark" />
    <img src="https://readme.sqnori.com/svg/badge?label=Node&amp;value=%3E%3D22&amp;tone=mint&amp;mode=light" alt="Node >= 22" />
  </picture>
</p>

> **Cortico 分层与标签**：`kind = "provider"` · `api = 6` · Tags：`experimental` · `unofficial-api`

> [!CAUTION]
> **⚠️ 重要风险警示：本扩展包含非 Google 官方 API 方案，使用存在账号停用或永久封禁风险**
>
> 请在配置与使用前**务必仔细评估**：除「官方 Gemini API」直连模式外，本扩展内置的 **桌面 OAuth（Robin）** 与 **Web2API 自建反代** 等消费级接入模式**均属于非 Google 官方开发者 API 方案**。自动化调用消费级接口存在明确合规与风控风险，**可能导致您的 Google 账号出现功能受限、强制注销、被停用，甚至被永久封禁**（并可能连带影响同一账号下的 Gmail、Google Drive 等服务）。
>
> **结合本扩展使用场景的主要风险点：**
> - **服务条款与反自动化风控风险**：非官方消费级接口与自建反代会话不享有官方 API 合规保障，上游随时可能触发验证拦截、重签条款、限流保护、刷新令牌失效、服务权限降级或账号锁定与封禁。
> - **高频调用与多号调度会提高风控概率**：同一网络出口下绑定多账号频繁轮询（故障转移 / 轮询 / 余量优先）、短时间内高频刷新额度、连续长多轮工具调用，或手动指定账号列表外的高阶模型，均可能触发异常流量判定，进而影响单号或同池关联账号。
> - **无稳定性与长期可用 SLA**：非官方接口协议、额度策略与可用模型范围随时可能调整或停止服务，不保证持续可用。
>
> **建议做法**：若你无法承担任何账号受限、停用或封禁风险，**请直接选用本扩展的「官方 Gemini API」模式**（使用 Google AI Studio 官方 API Key）。若仍需使用非官方模式，**切勿绑定日常主力、工作或存有重要资产与邮件的 Google 账号**，仅使用可随时舍弃的测试账号并控制调用频率，一切使用后果与风险均由使用者自行承担。

---

<!-- UNNORI-GALLERY:START -->
<p align="center">
  <img src="https://img.sqnori.com/readme/screenshots/gemini-gateway/01-cover.webp" width="840" alt="🐦 Gemini 多合一粮仓 宣传首图" />
</p>
<!-- UNNORI-GALLERY:END -->

## ✨ 核心能力

不用在配置文件里手写一长串协议字段——在连接面板第一步切好模式，后续步骤与模型配置面板会实时跟着变形，用什么才给你展示什么：

| 模式 | 适用场景 | 鉴权与密钥存储 | 多模态附件 | 额度看板与多号调度 |
| :--- | :--- | :--- | :---: | :---: |
| **Robin 桌面 OAuth** | 消费级 Google 账号轻量喂食与多号分摊 | 自备 OAuth JSON + 回环登录 | ✅ | ✅ |
| **官方 Gemini API** | Google AI Studio 官方 `v1beta` 直连 | 官方 API Key（本地加密目录存储） | ✅ | ⚠️ |
| **Web2API 自建反代** | 接入 `gemini-web2api-go` 或兼容反代 | 反代 Key（支持多种 Header 预设） | ✅ | ⚠️ |
| **自定义 RPC** | 自写网关与定制路由 / 鉴权格式 | API Key 或自定义 OAuth / Secret 映射 | ⚠️ | ⚠️ |

- **四种账号调度、双窗口额度条与本地趋势曲线**：支持主备故障转移（`failover`）、轮询（`round-robin`）、周额度余量优先（`least-used`）与 5 小时窗口余量优先（`least-used-5h`），在 WebUI 中以跟随宿主主题的 5h / 周双窗口进度条实时展示（每轮结束 5 秒后自动静默刷新）；开启 `robinQuotaTelemetry` 后可在默认折叠的曲线面板中查看多账号叠画趋势、重置点、自适应纵轴/滚轮缩放与混档（Pro / Ultra）等权轮数堆叠分布。
- **原生多模态与历史附件瘦身**：覆盖图片（含 GIF/HEIC）、音频（MP3/WAV/OGG/M4A/FLAC）、视频（MP4/WebM/MOV）与 PDF/文本；同批次工具续轮自动复用 10 分钟 SHA-256 上传缓存，新增 `options.historyMedia` 与 WebUI 分段开关（Web2API / RPC 默认仅发本轮且跳过历史读盘，官方 API 默认保留历史并附带 18 MB 内联防爆兜底），同时剥离旧思考链与 Schema 冗余样板。
- **官方接口自动对齐**：切到官方 Gemini API 时不附带非官方 `temporary_chat` 字段，自动区分 Gemini 2.5 `thinkingBudget` 与 Gemini 3/4 `thinkingLevel`，并在多轮工具调用间缓存透传 `thoughtSignature`。

> <img src="https://img.sqnori.com/stickers/Nori_idea.webp" width="58" align="left" alt="Nori 亮起小灯泡" />
> <strong>设计小思路</strong>：一个扩展同时管住 Robin 消费级网关与官方 REST 两条腿——日常用多账号分摊短窗口算力，需要绝对稳定时一秒切回官方 API Key，不用为 Coo 拆成两份配置来回倒腾。<br clear="left" />

---

## 🚀 30 秒本地启用

1. 打开 Coopanion 的 **模型供应商 → 扩展市场**（或高级模式下的模型连接页）。
2. 展开 **「手动安装」→「从 npm 安装」**，填入扩展市场包名（不要粘贴网页链接）：
   ```text
   cortico-provider-gemini-gateway
   ```
   > 提示：刚发布未满 24 小时想立即更新，可附带版本号安装（例如 `cortico-provider-gemini-gateway@0.2.18`）；若遇镜像未同步，可将「npm 源」留空保存回退官方源，或从 [GitHub Releases](https://github.com/Unnori/cortico-provider-gemini-gateway/releases) 下载压缩包走「从本机目录安装」。
3. 安装完成后重启 Coopanion，在 **模型供应商 → 新建** 中选中本扩展。
4. 在 WebUI 连接配置页 **第一步** 点选目标模式，再按面板引导完成第二步鉴权与 **「测试连接」**：
   - **Robin 模式**：粘入你自己准备好的桌面 OAuth 客户端 JSON，点击 **「保存 OAuth 配置」** 后点击 **「打开浏览器认证」**。
   - **官方 Gemini API / Web2API / 自定义 RPC**：填入地址（官方模式默认 `https://generativelanguage.googleapis.com`）与 API Key，保存后点击 **「测试连接」**。

---

## 📖 核心机制与使用指南

### Robin 多号池调度、层级提示与隐私打码

- **多号调度与降级切号**：同一个供应商端点可绑定多个 Google 账号；检测到主号触发 429 限流、异常断流或首次输出前发生静态权限回落时，会自动冷却当前账号并无缝切换至池内下一可用账号（支持点击 **「同意条款」** 直接完成上游条款确认）。
- **账号层级与 Hydrogen 快捷入口**：结合账户实测状态提示官方 Free（`32K` / `32,768` tokens）与 Plus（`128K` / `131,072` tokens）上下文窗口；当某账号官方下发列表中未包含 `gemini-4-hydrogen`（`mode 1`）时，模型设置面板会亮出按需提示栏与一键快捷填入按钮，实际路由与思考深度以上游策略为准。
- **独立代理小通道（`proxyUrl`）**：第一步支持直接填写端口或完整地址（例如 `7890` 或 `http://127.0.0.1:7890`），OAuth 登录、查额度、传附件与对话生成全链路独立分流，留空则跟随系统代理。
- **全局打码防社死**：WebUI 默认把邮箱掩码为 `5***3@gmail.com`，随时可点 **「显示账号名」** 切换显隐，放心截图录屏。

### 固定模型校验、路由容错与分层空闲收流

> <img src="https://img.sqnori.com/stickers/Nori_peek.webp" width="58" align="left" alt="Nori 探头观察" />
> <strong>巡查说明</strong>：Robin 上游在长思考与多工具轮次里偶有不发送结束帧或静默换模的情况；扩展把每次尝试的路由归属、首/末帧耗时与流收尾原因记入真实诊断字段，不靠猜状态硬撑整轮超时。<br clear="left" />

- **无痕会话手选模型**：在 Robin 中选择 Hydrogen、Neon 或 Carbon 后，扩展会在首轮和每次续接时发送你选定的模型与思考档位，包括提交工具回执时。若日志显示 `Used auto model selection`，说明上游返回了 Auto。开启路由容错可以接收这次结果，不能恢复手选模型。
- **固定模型校验（`strictModelRouting: true`）**：优先匹配近期模型目录中明确授权目标模型的账号，并在收到上游完成信号且核对归属后才交付正文与工具调用；若候选账号权限目录明确未授权，则主动排除，全部不适用时返回 `400`。
- **路由容错与分层空闲收流（`acceptRoutedOutput: true`）**：换模或未明示归属时直接流式交付已解析正文与思考，完整闭合的工具调用在本轮收束后交付一次，未闭合工具不会执行且缺尾帧时标为 `incomplete`；配套分层空闲收流避免尾部干等到总时限（闭合 `end_turn` 默认 `3s`、闭合普通 `<tool_call>` 默认 `15s`、未闭合 `<tool_call>` 防卡死 `45s`、纯文本默认 `0` 不提前截断）。
- **被动收流影子观测（`robinIdleShadow: true`）**：以只读单调时钟记录候选收尾窗口命中与晚到帧类别统计，不改变原有超时、切号或输出行为。

### Robin 无痕同会话增量续接与单向镜像同步

- **默认开启、零网页历史污染（`robinStatefulSession`，可用 `false` 显式关闭）**：默认启用，可在 WebUI 第 3 步「模型输入与计价」面板关闭。开启后继续保持 `temporaryChat: true` 无痕模式，通过 `field 4` 游标复用同一临时会话的服务端热缓存，不往 Gemini 网页左侧写入历史记录，也不读写 Google 跨对话云端黑箱记忆。
- **本机实测省额（2026-12-08 ~ 12-11，327 个可计量完成轮 / 227 个续接轮）**：命中上游热缓存的续接轮节省约 86–90% 该轮额度；按整段用量折算，约节省 25% 的观测周额度增量（随上游缓存副本负载在 15–55% 间波动）。未命中时与冷启动等价，且仍减少约 99.6% 的重复上下文上传。
- **单向镜像同步（Cortico 本地唯一真相源）**：并非双向同步——完整对话与记忆 100% 留在 Cortico 本地与 Git 工作区，服务端临时会话只是纯内存游标驱动的只读加速缓存。每轮请求在附件裁剪前计算系统前缀、工具表与历史消息哈希：严格只追加时仅传增量尾部（覆盖单回合工具循环与跨回合 `external_event_frame`）；一旦发生上下文交接、清空、重载前缀、切模或跨渠道切换，网关立刻丢弃旧游标并按本地完整上下文无缝冷重建。
- **长工具链抗漂移与自愈护栏**：首帧校验 `conversationId` 一致性，若服务端提前回收临时会话静默开新号，立刻零泄露中止并同号冷重发；流截断、过滤边界行或触发畸形 JSON 修复的轮次不推进游标；内置 `30` 分钟空闲 TTL、`25` 轮连续深度上限与累计 `4` 张图片自动冷轮转（防格式漂移与视觉上下文膨胀），有工具声明时在增量末尾附极短 `<tool_call>` 锚定句，且持续按完整逻辑上下文估算回报 `promptTokenCount` 保住宿主自动交接。
- **多账号健康粘性**：多号池开启后，同一会话在当前账号健康时会保持粘性绑定以稳定命中热缓存；一旦触发冷却、降级、或已知额度偏低（`5h <= 10%` / `weekly <= 5%` 且未重置），自动解除粘性切换至健康备用号并冷重建继续对话。

### 官方 REST、Web2API 与自定义 RPC

- **官方 Gemini API**：直连 `https://generativelanguage.googleapis.com`，默认 `x-goog-api-key` 与 `temporaryChat: false`，按模型目录自动拉取 `GET /v1beta/models` 并叠加成本计价。
- **Web2API 自建反代**：默认指向 `http://127.0.0.1:8080`，支持在 `x-goog-api-key`、`Authorization: Bearer` 与自定义头之间切换，并保留临时无痕会话能力。
- **自定义 RPC 与目录缓存**：支持 `generationEndpoint`、`uploadEndpoint`（multipart 上传并识别 `id` / `attachmentId` / `fileUri`）、`deleteEndpoint`（含 `{conversationId}` 占位，即使中断也会尽力清理临时会话）及 `quotaEndpoint`；模型规格默认拉取 `models.dev`（兜底 `OpenRouter`，缓存 24 小时），未收录的 `gemini-*` 按 `1M` 上下文 / `64K` 输出基线兜底。

---

## 🛡️ 隐私边界与安全防护

> <img src="https://img.sqnori.com/stickers/Nori_plead.webp" width="58" align="left" alt="Nori 认真提醒" />
> <strong>安全提醒</strong>：公开包绝不内置任何客户端密钥；分享配置或提交 Issue 日志前，请继续保持邮箱打码开启，也不要粘贴本地端点目录下的密钥与令牌 JSON。<br clear="left" />

- **零内置凭据分发**：安装包内的 [desktop-oauth.example.json](./resources/desktop-oauth.example.json) 默认将 `clientId` 与 `clientSecret` 置空，必须由用户在本地粘入自己的配置；API Key 与多账号 OAuth 令牌单独保存在端点数据目录内，不直接明文写入 `config.json`。
- **回环绑定与生命周期清理**：本地 OAuth 回调服务严格绑定 `127.0.0.1` / `::1` 回环地址（不回退通配网卡）；停止或卸载 Provider 时由 `stop()` 主动取消登录等待并关闭回环监听。
- **跨源重定向脱敏与错误遮罩**：`fetchWithRedirects()` 在跨域重定向时自动剥离 `Authorization`、`x-goog-api-key`、`x-api-key`、`Proxy-Authorization` 与 `Cookie`；上游错误经 `sanitizeUpstreamText()` 自动遮罩 `AIza...`、`sk-...` 等密钥前缀与凭证片段。
- **传输外发透明**：除你配置的模型端点、代理及可选的 `models.dev` / `OpenRouter` 模型目录外，本扩展不向任何第三方遥测服务器上传对话或账号信息。

---

## 🧩 Cortico 契约、Tags 与 Philosophy 对齐

- **架构契约与四层边界**：在 `package.json` 中声明 `cortico.kind = "provider"` 与 `cortico.api = 6`，在 [describe.json](./describe.json) 中公开支持的协议（`gemini`、`custom-gemini-rpc`）、鉴权（`oauth`、`api-key`）、多模态输入与五档 `reasoningTiers`；运行时只负责向宿主的模型调用层提供响应流、模型规格与额度回执，**绝不越界读写 `Memory`、`Persona` 或 `World` 状态**。
- **Tags 依据（实事求是声明）**：
  - `experimental`：持续演进多账号流式恢复、严格/宽松模型路由校验与分层空闲收流策略。
  - `unofficial-api`：内置的 Robin 桌面 OAuth / gRPC 通道面向非官方消费级接口，同时并列提供官方 Gemini API 与自建反代/RPC 选项。
- **Philosophy 三原则真实落点**：
  - **面向未来设计**：请求编解码（`GatewayClient`）、协议适配、HTTP/2 代理工厂与模型目录缓存（`catalog.ts`）解耦分层，不靠脆弱的模型名硬编码分支拼凑流程。
  - **最小先验干预**：只在真实安全与防卡死边界兜底（回环绑定、跨源剥头、显式开启 `strictModelRouting` 时的目录核对、未闭合工具 `45s` 防挂死），其余交由上游响应与用户选择决定。
  - **诚实的认知论**：`robinRouting` 指标与 WebUI 面板始终区分「请求档位」与「上游实际路由归属」，缺尾帧时标为 `incomplete` 而非虚报完整结束，估算 Token 明确标记为 `estimateRobinTokens` 而非模拟官方账单数值。

---

## ⚙️ 常用配置项

WebUI 修改会自动同步至配置；若需手写或批量托管（完整字段参考 [provider.example.json](./resources/provider.example.json) 与 [CONFIG_CHECKLIST.md](./CONFIG_CHECKLIST.md)），常用 `options` 如下：

| 配置项 (`options.*`) | 默认值 | 说明 |
| :--- | :--- | :--- |
| `protocol` | `'rpc'`（面板可选 `robin` / `gemini` / `rpc`） | 底层协议适配器：知更鸟、Gemini REST（官方与兼容）或自定义会话 RPC |
| `authMode` | `'auto'` | 鉴权策略：`'auto'`、`'oauth'` 或 `'api-key'` |
| `accountRouting` | `'failover'` | 多账号调度：`'failover'` / `'round-robin'` / `'least-used'` / `'least-used-5h'` |
| `proxyUrl` | 跟随系统代理 | 独立 HTTP/混合代理端口或完整 URL（如 `7890`） |
| `temporaryChat` | Robin/反代 `true`，官方 `false` | 会话模式是否标记无痕；配置 `deleteEndpoint` 后将在结束或中断后尝试删除 |
| `maxConcurrency` | `1`（默认串行） | 可选多并发上限（`1`–`3`，默认关闭）；官方 Gemini REST 无状态放行并发，其余模式仅在无痕临时会话且关闭「同会话增量续接」时允许并发，否则自动回落串行 `1` 防游标串台 |
| `attachments` / `inputAudio` / `inputVideo` / `inputFiles` | 自动随协议启用 | 在「模型输入与计价」分别开关图片、音频、视频和文件。新模型尚无声明时，Robin gRPC 默认按上传协议开放，手动关闭优先。 |
| `robinMaxAttachments` | `4` | Robin gRPC 单次附件上限（1–10 件，在「模型输入与计价」调整）。各类型合计，原生上传总量最多 20 MiB。超限时优先保留较新的附件，按原顺序发送。World 自行分批时，每批数量由 World 决定。 |
| `historyMedia` | `'auto'` | 历史附件发送策略：`'auto'`（官方 API 保留历史含 18 MB 兜底，Web2API / RPC / Robin 仅发本轮）、`'latest'` 或 `'all'` |
| `strictModelRouting` | `false` | 按单账号授权目录选号，并在收到完成确认且核对模型归属后再交付可见内容 |
| `acceptRoutedOutput` | `false` | 换模或归属不明时保留有效正文与闭合工具调用，配合分层空闲收流避免长悬停 |
| `robinStatefulSession` | `true`（可显式关闭） | 仅 Robin：启用无痕临时会话 `field 4` 增量续接与单向镜像前缀校验（含首帧 `cid` 门禁、30 分钟空闲 TTL、25 轮/4 图冷轮转与健康账号粘性） |
| `robinQuotaTelemetry` | `false` | 仅 Robin：本地脱敏记录高精度 5h / 周额度变化快照（不含密钥与正文），驱动 WebUI 折叠式多账号额度曲线与混档轮数分布图 |
| `robinIdleShadow` | `false` | 只读记录各窗口候选收尾时机与晚到帧分类统计 |
| `robinTimeoutMs` | `180000` | Robin 单轮总生成预算（毫秒，默认 180 秒）；可在 Provider 配置中覆盖，WebUI 高级选项的「长文本宽限模式」可临时提升到 600 秒 |
| `robinFirstProgressTimeoutMs` / `robinTextIdleTimeoutMs` / `robinToolIdleTimeoutMs` / `robinEndTurnIdleTimeoutMs` / `robinOpenToolIdleTimeoutMs` | 按模式自适 | Robin 首帧进展及分层空闲收流超时毫秒数覆写（非负数字，`0` 为关闭对应超时） |
| `generationEndpoint` / `uploadEndpoint` / `deleteEndpoint` / `quotaEndpoint` | 按预设自动填充 | 自定义 RPC / 反代的四类接口路由，支持 `{model}` 与 `{conversationId}` 占位 |
| `headers` / `secretHeaders` | `{}` | 明文自定义请求头，以及映射到主机环境变量的密钥头名称 |
| `modelsDevUrl` / `openRouterUrl` | 默认官方目录源 | 覆写模型规格目录拉取地址（缓存 24 小时） |

---

## 🧰 进阶文件、命令行与本地验证

<details>
<summary>📋 文档索引、命令行登录与本地验证脚本</summary>

- **设计文档与示例配置**：
  - [docs/DESKTOP_OAUTH.md](./docs/DESKTOP_OAUTH.md)：桌面 OAuth 配置格式与加密/回环细节
  - [docs/GEMINI_REST.md](./docs/GEMINI_REST.md)：Gemini REST 与会话 RPC 接口映射说明
  - [resources/desktop-oauth.example.json](./resources/desktop-oauth.example.json) ｜ [resources/provider.example.json](./resources/provider.example.json) ｜ [CONFIG_CHECKLIST.md](./CONFIG_CHECKLIST.md) ｜ [CHANGELOG.md](./CHANGELOG.md)
- **纯命令行登录 OAuth**（自动读取 `HTTPS_PROXY` / `HTTP_PROXY` 及系统代理，确保代理放行 `localhost` 回环回调）：
  ```sh
  pnpm login /path/to/deployment/providers/<endpoint-dir>
  ```
- **本地开发构建与测试**：
  ```sh
  pnpm install
  pnpm verify   # 依次运行 build:webui（esbuild + CSS）+ 双端 tsconfig 校验 + vitest 单元测试
  ```
- **社区致谢**：感谢 [@rtmhjx](https://github.com/rtmhjx) 等贡献者在 Robin 稳定性、长思考超时控制、路由核对与分层收流方面提交的多轮 PR 改进。

</details>

<!-- 1. 明暗自适应四角星渐隐分割线 -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/divider?mode=dark" />
    <img src="https://readme.sqnori.com/svg/divider?mode=light" alt="divider" width="100%" />
  </picture>
</p>

<!-- 2. 云纪的 Cortico 扩展家族 -->
<details>
<summary>✨ 云纪的 Cortico 扩展家族（Unnori Suite）</summary>

<!-- UNNORI-SUITE:START -->
<p align="center">
  <a href="https://readme.sqnori.com/suite?from=cortico-provider-gemini-gateway">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/suite?current=cortico-provider-gemini-gateway&amp;mode=dark" />
      <img src="https://readme.sqnori.com/svg/suite?current=cortico-provider-gemini-gateway&amp;mode=light" alt="云纪的 Cortico 扩展家族（实时目录）" width="100%" />
    </picture>
  </a>
</p>
<p align="center"><sub>云端实时热更新 — 点击上方卡片打开可点击的 GitHub / npm 传送门：<a href="https://readme.sqnori.com/suite?from=cortico-provider-gemini-gateway">readme.sqnori.com/suite</a></sub></p>
<!-- UNNORI-SUITE:END -->

</details>

<!-- 3. 专属动态小纸条卡片 -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/note/@gemini-gateway?mode=dark" />
    <img src="https://readme.sqnori.com/note/@gemini-gateway?mode=light" alt="Cat Note" />
  </picture>
</p>

<!-- 4. 自制 OC 举牌计数器 -->
<p align="center">
  <img src="https://counter.sqnori.com/@Unnori.cortico-provider-gemini-gateway?length=5&amp;height=112&amp;gap=2&amp;hd=1" alt="Visits" />
</p>

<!-- 5. 折叠微信赞赏区 -->
<!-- UNNORI-TIP:START -->
<details>
<summary>☕ 请小狐狸喝杯奶茶（微信赞赏 · 爱发电与鸣谢名单）</summary>

<p align="center">
  <em>“有钱的捧个钱场，没钱的捧个人场～啥都不捧也可以～祝身体倍儿棒！”</em><br/>
  <strong>优先推荐微信赞赏（0% 平台抽成，直接到账个人钱包）</strong>；微信扫码可<strong>自定义金额</strong>并选择<strong>匿名</strong>或<strong>留言</strong>。
</p>

<p align="center">
  <img src="https://img.sqnori.com/2026/11/d2f19471e015c047bdeaf020ac6a3ea8.jpg" width="210" alt="米诺Minus 的微信赞赏码" />
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="https://img.sqnori.com/stickers/Nori_love.webp" width="196" alt="云纪递爱心表情包（画师：米画师 @十一飒）" />
</p>

<p align="center">
  也可前往官方爱发电支持（约 6% 平台抽成，同样支持自定义与留言）：<a href="https://ifdian.net/a/nori-studio">ifdian.net/a/nori-studio</a><br/>
  想上鸣谢名单的朋友，请在打赏/发电留言中写下希望展示的昵称；未留言则默认匿名致谢（保护隐私）。
</p>

<p align="center">
  <a href="https://readme.sqnori.com/sponsor?from=cortico-provider-gemini-gateway">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/credits?mode=dark" />
      <img src="https://readme.sqnori.com/svg/credits?mode=light" alt="鸣谢名单（仅展示最新几位）" />
    </picture>
  </a>
</p>
<p align="center"><sub>独立赞助与完整鸣谢页（双语同步）：<a href="https://readme.sqnori.com/sponsor?from=cortico-provider-gemini-gateway">readme.sqnori.com/sponsor</a></sub></p>

<p align="center">
  <sub>
    右侧表情包画师：米画师 <a href="https://www.mihuashi.com/profiles/368212">@十一飒</a> ｜ 约稿人：@云纪<br/>
    允许日常聊天用作表情包，<strong>严禁 AI 生图/训练投喂、冒作个人 OC 或任何商业用途</strong>，完整条款见 <a href="https://img.sqnori.com/stickers/LICENSE">stickers/LICENSE</a> 与 <a href="./ASSETS_LICENSE.md">ASSETS_LICENSE.md</a>。
  </sub>
</p>

</details>
<!-- UNNORI-TIP:END -->

<!-- 6. 轻量撒花感谢语 + 三 OC 联名署名章 + 分层版权一行说明 -->
<p align="center">
  <img src="https://img.sqnori.com/stickers/Nori_sparkle.webp" width="56" align="middle" alt="Nori 抱爱心撒花" />
  &nbsp;如果这个小扩展正好帮到你，欢迎点颗 Star 或在赞赏栏留句话，三只小家伙都会超开心～
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/crest?mode=dark" />
    <img src="https://readme.sqnori.com/svg/crest?mode=light" alt="Made with love by 云纪 & 云洄 & Gemini" />
  </picture>
</p>

<p align="center">
  <sub>
    云纪表情包（<code>Nori_*.webp</code>）画师：米画师 <a href="https://www.mihuashi.com/profiles/368212">@十一飒</a>（约稿人 @云纪，见 <a href="https://img.sqnori.com/stickers/LICENSE">stickers/LICENSE</a>）；内置手绘图标遵循<a href="./assets/icons/nori/LICENSE.txt">《樱夜来信》图标许可</a>；其余装饰配图均为 AI 辅助生成（含二创改造形象），详见 <a href="./ASSETS_LICENSE.md">ASSETS_LICENSE.md</a>。
  </sub>
</p>
