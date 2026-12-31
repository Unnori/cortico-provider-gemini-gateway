# Changelog

## 0.4.3 · Robin 协议对齐、Office 上传与宿主多模态兼容 / Robin wire alignment, Office uploads & host dropdown sync

- **宿主 v0.2.29+ 多模态下拉框兼容**：兼容宿主模型区「接受图片」改为「是／否」下拉框的变更，隐藏重复控件并保持与宿主 `multimodal` 草稿双向同步（兼容旧版拨动开关）。
- **Robin 协议对齐**：`ProcessQuery` 统一附带 `field 39 = 1`（`isPersonalContextDisabled`）；客户端版本升至 `1.159.4.1815`，并按账号持久化固定 `clientInstanceId`（不暴露至前端或诊断）。
- **gzip 响应帧与拒答变体**：`GrpcMessageReader` 支持有界 `flag === 1` gzip 解压（含分片与混发流）；补齐 `"I'm getting stuck on this one because of my safety filters..."` 单段无工具拒答拦截。
- **PDF 与 Office OOXML 上传**：PDF 与 `.xlsx` 编码 `Blob.FileType = 11`（其余为 `1`）；仅在原生 Robin 通道新增 `.docx`/`.xlsx`/`.pptx` 支持，有界 ZIP 嗅探拒绝普通 `.zip` 与伪造 MIME，不影响官方 API。
- **被动配额与续接调优**：隔离解码 `field 20 / 29 / 33` 被动配额与 `refillAt`（不改 `GetUsageInfo` 进度条与曲线），缺重置时间时对齐降级与 429 冷却；游标宽限扩至 `15s`，空闲 TTL 扩至 `60m` 并增设 `180m` 上限（高速模式清理规则不变）。

- **Host v0.2.29+ dropdown sync:** Hides the duplicate Yes/No **Accept images** dropdown in newer Cortico / Coopanion hosts once **Session & model settings** renders, keeping two-way `multimodal` draft sync across old and new hosts.
- **Robin wire alignment:** Sends `field 39 = 1` (`isPersonalContextDisabled`) on `ProcessQuery`, bumps `ROBIN_CLIENT_VERSION` to `1.159.4.1815`, and persists a per-account `clientInstanceId` locally (hidden from UI and diagnostics).
- **Compressed frames & refusal variant:** Adds bounded `flag === 1` gzip frame decoding (split and mixed streams) and catches the single-paragraph `"I'm getting stuck on this one because of my safety filters..."` refusal (zero tool calls).
- **PDF & native Office OOXML:** Encodes `Blob.FileType = 11` for PDF and `.xlsx` (`1` otherwise) and enables `.docx`/`.xlsx`/`.pptx` on native Robin only, with bounded ZIP inspection rejecting plain `.zip` and spoofed MIMEs without touching Official Gemini API.
- **Passive quota & continuation tuning:** Decodes `field 20 / 29 / 33` passive quota in isolation (leaving `GetUsageInfo` bars and curves untouched) as cooldown fallback; widens cursor grace to `15s`, idle TTL to `60m`, and caps session age at `180m` (Fast mode `robinIdleMinutes` unchanged).

## 0.4.2 · Robin 自动调度与归属 / Robin routing and attribution

- 修复 Free 手填 Helium 和 Flash-Lite 收到正常 Auto 标签时的两类 409。面板展示上游实际报告的模型和思考深度，未披露型号时标明 Auto。
- 同模型额度全部用尽后改用 Auto 需要预授权，默认关闭。严格路由始终禁止降级。
- Free 用户可直接选择 `gemini-auto` 或 Flash-Lite，建议从 Low 开始。无需打开额外开关。需要精确选模时，展开「会话与模型设置 → 路由、续接与用量统计」即可开启严格模型路由。
- Fixed two 409 errors affecting Free Helium preferences and normal Flash-Lite Auto labels. The panel shows reported attribution and reasoning without guessing undisclosed models. Quota fallback requires opt-in and never overrides strict routing.
- Free users can start with `gemini-auto` or Flash-Lite at Low. No extra switches are needed. To require an exact match, enable strict routing under **Session & model settings → Routing, continuation & usage**.

## 0.4.1 · 等待工具调用的完成信号 / Wait for Robin tool confirmation

- 修复 [#17](https://github.com/Unnori/cortico-provider-gemini-gateway/issues/17)：长上下文下，工具调用已生成但上游尚未确认完成时，粮仓可能提前断流并报 HTTP 409。需要最终校验的普通工具和 `end_turn` 默认允许 15 秒空闲，收到完成信号即可正常收尾。严格模式和手动设置仍按原规则生效。
- 报错区分空闲超时、缺少完成信号和最终仍为 Legacy 等情况。未通过校验的工具调用不会交付。
- Fixed [#17](https://github.com/Unnori/cortico-provider-gemini-gateway/issues/17): Long requests could hit HTTP 409 when the gateway stopped listening before Robin confirmed completion. Verified tools, including `end_turn`, now allow 15 seconds of inactivity by default. Strict mode and explicit overrides retain their existing behavior. Errors distinguish idle timeouts, missing completion and a final Legacy label. Unverified calls remain blocked.

## 0.4.0 · Robin 会话模式与抢占续接 / Robin session modes and interrupted replies

- **升级提示**：已有 Robin 端点保留原隐私设置。新建端点默认使用「高速会话」，对话可能出现在 Gemini 历史中，回答也可能受账号记忆和个性化设置影响。需要临时会话时，请在首次发送前选择「无痕兼容」或「原生无痕」。
- **高速会话**：默认闲置 10 分钟后用原账号申请删除，可调至 5–60 分钟。收到会话标识就登记清理。面板分别提示提前取消、标识未确认和删除失败，支持手动重试删除。
- **修复增量续接**：自 0.2.16 起，新消息打断回复可能导致下一轮重传完整上下文。现在保留上一次成功的回答分支，下轮核对历史后再续接。
- 设置面板分为五区，连接配置可折叠。模型目录按账号刷新，优先精确匹配，旧 Hydrogen 可迁移至 Helium。正文在模型与思考等级核对后开始输出，工具调用等待最终确认。支持 HTTP/2 连接复用和可选 gzip 压缩。

- **Upgrading:** Existing Robin endpoints keep their privacy settings. New endpoints default to Fast. Chats may appear in Gemini history, and account memory or personalization may influence replies. For temporary chats, choose Private · compatible or Private · native before sending your first message.
- **Fast mode:** The gateway records conversation IDs as they arrive and requests deletion through the original account after 10 idle minutes (adjustable from 5 to 60). The panel distinguishes early cancellations, unconfirmed IDs and failed deletions. You can retry failed deletions manually.
- **Fixed:** Since 0.2.16, interrupting a reply could force the next turn to resend the entire conversation. The gateway now keeps the last successful branch and checks local history before resuming.
- The five-section editor includes collapsible connection settings. Account catalogs refresh independently. Exact matches take priority over Hydrogen → Helium migration. By default, text streams after model and reasoning checks; tools wait for final confirmation. Robin supports HTTP/2 reuse and optional gzip.

## 0.3.2 · 0.3.1_bugfix

- 修复 Robin 中 Helium 等新模型的视频开关变灰的问题。模型尚未声明输入格式时，可在「模型输入与计价」手动开关图片、音频、视频和文件。已关闭的输入仍保持关闭。
- Robin 单次附件上限可在同一面板调整为 1–10 件，默认 4 件。超限时优先保留较新的附件，按原顺序发送。

## 0.3.1 · 修复 Robin 无痕会话手选模型被切到 Auto 的问题

- 修复 Robin 无痕会话中手选 **Hydrogen、Neon 或 Carbon** 却收到 `Used auto model selection` 的问题。首轮和同会话续接均生效，升级后无需改配置。感谢 [gemini-app2api 社区提供的协议线索](https://github.com/ShawTim/gemini-app2api/issues/54#issuecomment-7838612624)。
- 严格校验仍会拦截模型不符的正文和工具调用。上游若再次换模，扩展仍按原配置告警、换号和冷却。
- 随包更新「樱夜来信」[图标许可](./assets/icons/nori/LICENSE.txt)：允许非商业使用、修改和分享，署名自愿，禁止商用和投喂生成式 AI。此前已授予的权利不受影响。

## 0.3.0 · Robin 无痕同会话增量续接转正、可选多并发与 WebUI 焕新

🚀 基于本机 3 天真实额度遥测，**Robin 无痕同会话增量续接**正式转正并默认开启，同步带来可选多并发隔离、长文本宽限与 WebUI / 云纪手绘图标全面焕新：

- **Robin 无痕同会话增量续接转正（默认开启，可显式退出）**：
  - Robin 未配置 `robinStatefulSession` 时默认开启，可在 WebUI 或 `options.robinStatefulSession: false` 关闭（旧版关闭会删字段，升级后将按新默认开启，如需保持关闭请重新关闭写入 `false`）。
  - **本机 3 天实测（327 完成轮 / 227 续接轮）**：热缓存命中轮（81/227，约 36%）单轮省额约 **86–90%**；整段合计节省约 **25%** 观测周额度增量（12-08 54.1% / 12-09 22.4% / 12-10 19.4% / 12-11 23.1%）；重复上下文上传减少约 **99.6%**，完成率 94.6% 与冷启动 94.3% 持平。已移除 Beta 徽标与相关表述。
- **可选多并发支持（`options.maxConcurrency`，默认关闭 / 串行 1）**：
  - WebUI「高级连接选项」与配置新增 `1`–`3` 并发上限（默认 `1` 不落盘，正常单宿主无需开启）；官方 Gemini REST 天然无状态放行，其余模式仅在 `temporaryChat: true` 且关闭「同会话增量续接」时放行，否则自动回落串行 `1`。
  - 补齐 5 条防串隔离与竞态护栏：可取消 FIFO 信号量 `ConcurrencySemaphore`、按 `sessionKey` 串行锁覆盖至 `commit()/invalidate()`、附件缓存按 `accountId` 隔离、OAuth 同号刷新 single-flight 合流（含 `failedToken` 去重与重读合并）、冷却时间戳 `cooldownSetAt` 防旧流误清、HTTP/2 取消仅关单流 `NGHTTP2_CANCEL` 不毁共享 Session。
- **WebUI 面板、额度折线图与云纪手绘图标焕新**：
  - 「高级连接选项」重构为单层 `.ggw-fold` 抽屉 + 双列下拉 + 原生开关行；「4 模型与生成」将「获取模型列表」置顶，并将温度/最大输出/上下文上限默认收纳进「高级生成参数」抽屉（含 `已自定义` 胶囊）。
  - 额度折线图取消常驻空心圆环，改为垂直渐隐面积填充、实心末端锚点、悬浮十字准星与不裁切 X 轴，重置标记升级为细虚线 + 顶部菱形与独立注释带。
  - 应用内图标全量换为「云纪手绘 · 樱夜来信」双尺寸光学 SVG（7 对，`≤ 18px` 自动 `-mini`，移除旧 Phosphor 资产，风险条补 `nori-star-warning`），随包携带 `assets/icons/nori/LICENSE.txt` 并在 `ASSETS_LICENSE.md` 声明 `CC BY-NC-SA 4.0` 与源码 MIT 分层。
- **Robin 长文本宽限与测试开关**：
  - 默认单轮总预算保持 **180s**（可用 `robinTimeoutMs` 覆写），WebUI 新增进程内「长文本宽限模式」开关临时提至 **600s**（不落盘、重启复位）；完成宽限截断测试开关默认调至 **25ms**（支持 `CORTICO_GEMINI_GATEWAY_TEST_FAST_CUT_MS` 覆盖，不落盘）。

## 0.2.18 · 本地额度快照可视化、WebUI 零阻塞秒开与 Robin 稳态修复

📊 新增高精度本地额度快照与多账号叠画趋势图，全面消除 WebUI 面板首帧阻塞，并合入社区 PR [#13](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/13) 与择优吸收 PR [#14](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/14) 通用稳态修复（致谢 [@rtmhjx](https://github.com/rtmhjx)）：
- **本地额度快照对照与交互式曲线（`options.robinQuotaTelemetry`，默认关闭）**：
  - 仅记录脱敏 `accountTag`、`0.0001%` 精度周/5 小时用量变化、续接状态与套餐档位（零密钥、零对话内容），落盘至端点目录 `robin-quota-telemetry.jsonl` 并自动轮转裁剪。
  - WebUI 额度面板新增默认折叠的「额度变化曲线」卡：支持 5 小时 / 周周期切换与左右翻窗、多账号叠画与重置点标记、自适应纵轴与滚轮缩放/持久容器连续拖拽平移、每轮结束后 5 秒防抖自动刷新。
  - 自动识别混档账号池（如 Pro + Ultra）：图例展示套餐微徽标、汇总按套餐分列，底部柱状图提供「轮数 / 额度 %」切换（混档多账号默认等权轮数，单账号默认真实 `%`，多账号均按账号分色堆叠）。
- **WebUI 秒开与资源收敛**：
  - 全部 4 个 WebUI 面板改为零阻塞 `mount()`，额度面板先秒开渲染服务端内存缓存快照再后台静默刷新；收敛 OAuth/模型面板空闲高频轮询；进程级缓存 `ModelCatalog` 与 `RobinQuotaTelemetry`；前端产物升级内容哈希命名（`dist/webui-<hash>.js/.css`）彻底消除旧缓存串扰。
- **Robin 稳态与状态化续接加固**：
  - 确定性转义修复（`escape-repair`）保留续接游标并准确传播嵌套 `arguments` 修复策略（PR [#13](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/13)）。
  - 择优吸收 PR [#14](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/14) 通用修复：补齐 `"I'm having trouble [with that] right now..."` 瞬时罐头错识别；单账号无输出前 502 共享单次重试且不误冷却；非 `strict` 续接流 `idle` 收束缺尾部 `cid` 时直接交付完整输出并失效旧游标；协议提示锚定 ASCII `|`；32 MiB 线流超限报错补齐字节数诊断。
  - 将有状态续接本地空闲 TTL（`ROBIN_SESSION_IDLE_TTL_MS`）从 `15` 分钟放宽至 `30` 分钟，进一步配合上游隐式前缀缓存。

## 0.2.17 · Robin 状态化续接游标宽限、`sheet` 毒词两层规避与实验性 50ms 截断测试开关

🩹 修复 Robin 无痕同会话增量续接（Beta）在大上下文与含 `sheet` 工具/正文场景下难以捕获 `(cid, r2)` 游标的两处核心根因（合入社区 PR [#12](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/12) by [@rtmhjx](https://github.com/rtmhjx)），并补充仅供排查复现的隐藏测试开关：
- **延长完成信号后的状态化游标等待宽限（PR [#12](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/12) by [@rtmhjx](https://github.com/rtmhjx)）**：
  - `streamRobinGrpc()` 新增 `sessionCursorGraceMs`；`GatewayClient` 在开启状态化续接且未覆盖 `completedGraceMs` 时默认传入 `ROBIN_STATEFUL_CURSOR_GRACE_MS = 6_000`，收到 `completed: true` 后等待晚到 `(cid, r2)` 尾帧，双游标到齐立即收窄回 `completedGraceMs`。
- **Robin 输入侧 `sheet` 毒词两层无感规避与出口透明还原**：
  - 针对上游 `ProcessQuery` 在结构化工具输入中遇到独立单词 `sheet`（不区分大小写）时静默卡流、不再吐回 `completed` / `(cid, r2)` / `EOF` 的后端缺陷，在 `shim.ts` 实现两层规避并 100% 保留原工具接口：
    1. **JSON 层**：`escapeRobinJsonPoison()` 将 `<available_tools>`、历史 `<tool_call>` / `<tool_response>` 中的独立 `sheet` 无损转义为 RFC 8259 `\u0073heet` / `\u0053heet`（不影响 `sheets`、`worksheet`）。
    2. **纯文本与历史层**：`sanitizeRobinPlainTextPoison()` 对系统提示词、正文、工具属性及 `.xlsx` MIME（`spreadsheetml.sheet`）插入零宽空格 `s\u200Bheet`（裸单轮对话与非 Robin 协议原样放行）；`client.ts` 在 Robin gRPC（含跨帧 `s\u200B` 暂留与流尾刷新）与 HTTP JSON 出口调用 `restoreRobinPlainTextPoison()` 透明还原。
- **隐藏实验开关：完成宽限 50ms 快速截断（⚠️ 仅限测试，稳定性低于 Beta）**：
  - 保留隐藏在 WebUI Step 1「高级连接选项」折叠区内（或环境变量 `CORTICO_GEMINI_GATEWAY_TEST_FAST_CUT=1`），开启后强制 `completedGraceMs = 50` 且关闭 `sessionCursorGraceMs`，仅当前宿主进程生效、不落盘、重启/重载即复位。**此项仅为排查测试功能，稳定性甚至不如 Beta 测试，会破坏状态化续接或导致未落账截断，非排查测试请勿开启。**

## 0.2.16 · Robin 无痕同会话增量续接（Beta）、抗漂移加固与 WebUI 宿主化精简

⚡ 新增可选的 Robin 无痕临时会话增量续接模式（默认关闭），同时按最新轻融合标准全面去五色、精简 WebUI 视觉层级：
- **Robin 无痕同会话增量续接（`options.robinStatefulSession`，默认关闭 Beta）**：
  - 扩展 `RobinService/ProcessQuery` 协议编解码，支持在保持 `temporaryChat: true`（`field 31 = 1`）的同时透传 `field 4`（`cid / r2 / rc`）续接游标并解析响应 `turnResponseId`；新增 `toRobinContinuationRequest()` 仅序列化增量尾部消息与新附件，WebUI 第 3 步提供 Beta 开关并跨步骤保存保留。
- **单向镜像同步与前序无假漂移校验（`RobinSessionCache`）**：
  - 纯内存 LRU 状态机（上限 16 条、15 分钟空闲 TTL），以 Cortico 本地上下文为唯一真相源；在 `historyMedia: 'latest'` 裁剪与相邻 `user` 合并前按规范消息与 `blob.handle` 哈希校验系统前缀、工具表与上轮输出，覆盖工具循环、跨回合 `external_event_frame` 与带图场景，按 `sessionId` 隔离 `main`/`fork` 并自动绕过 `diagnostic` 探测。
- **首帧 `cid` 门禁、长工具链抗漂移与锚点 Token 保真**：
  - 首帧 `cid` 门禁在确认 `conversationId` 一致前暂缓吐字，服务端过期静默开新号时零泄露中止并同号冷重建；续接首包前非 `422` 异常自动冷重试 1 次；不完整、截断、过滤边界行或触发畸形 JSON 修复（`onToolCallRepair`）的轮次均不推进游标。
  - 连续续接上限收紧至 `25` 轮，单链路累计图片达 `4` 张自动冷轮转（并增加单请求 `readBlob` 记忆化去重）；有工具声明时在增量尾部附极短 `<tool_call>` 语法锚定；续接轮 `promptTokenCount` 按完整上下文估算回报以保护宿主交接阈值，`cachedContentTokenCount` 诚实保持 `0`。
- **多账号健康单会话粘性（`isAccountStickyHealthy`）**：
  - 账号健康时保持单会话粘性以稳定命中热缓存；触发冷却、降级、权限不符或已知低额（`5h <= 10%` / `weekly <= 5%` 且未重置）时自动解绑切至健康备用号并冷重建。
- **WebUI 去五色重构与视觉克制精简**：
  - 移除 `style.css` 全部硬编码五色色板与通用标签圆点，改为 100% 跟随宿主主题变量（`--sheet / --line / --accent / --ok / --warn / --danger`），以真实 `--danger` 语义替代原先的樱花粉告警。
  - Step 1 风险长文收拢为单行可展开提示并收纳低频连接选项；Step 2/3 消除账号卡内嵌虚线盒中盒、去除与进度条重复的迷你圆环、单账号隐藏冗余主用与多号调度器并仅在异常时展示状态标签；Step 4 将 Robin 开关重构为统一对齐分组行并清除提示中的 Emoji。

## 0.2.15 · 历史附件裁剪、配额降级冷却与重试止损优化

🛡️ 聚焦多模态与多号池场景的配额止损与稳定性提升，减少大上下文下的无效重传、重复重试与高频降级探测：
- **官方 Gemini API / Web2API / 自定义 RPC 历史附件裁剪与 WebUI 设置（`options.historyMedia`）**：
  - 新增 `options.historyMedia`（`'auto' | 'latest' | 'all'`）并在 WebUI 第 3 步「模型输入与计价」面板新增分段开关与实时生效标签；`auto` 策略下 Web2API 与自定义 RPC 默认 `latest`（跳过历史轮 `readBlob` 读盘与 `uploadEndpoint` 重传，替换为固定占位符），官方 Gemini API 默认 `all` 以保留跨轮识图与热缓存前缀，并在未配置自定义上传端点时自动启用 18 MiB 内联体积软上限兜底（超限时从最旧历史轮确定性降级，保护当前轮附件与 `thoughtSignature`）。
- **修复合并用户轮时的旧附件漏截断**：
  - `findLatestMediaBatchStart()` 与 `isIntermediateToolTurn()` 识别 `toGeminiInput()` 合并已完成 `tool` 回执与新 `user` 文本的场景，防止旧轮媒体跨越轮次边界漏带进新对话，同时兼容 Gemini REST 省略 `role` 默认视为 `user` 的输入格式。
- **收紧 Robin 内外层重试叠加与 `422` 安全拒绝止损**：
  - 下调单次请求内层切换上限（`504` 最多切换 1 个健康备用号且单号不再内层重跑，`503`/`502` 最多切换 2 个备用号，`RobinDowngradeError` 改为不可重试 `409`）；`CustomGeminiProvider.respond()` 在已消耗多次生成尝试或单次尝试已超时/出字时将外层 `GenerationError` 降级为不可重试 `424`（完整保留各次尝试真实状态），避免与宿主外层重试叠乘放大。
  - 识别到 `422` 上游安全/政策模板拒答时继续拦截以防污染对话历史，但不再向备用账号 `failover` 或重复提交同一请求。
- **配额降级冷却对齐 5h 重置时间、避让已耗尽账号与 `end_turn` 同轮提示**：
  - 连续降级冷却升级为 `5m -> 15m -> 30m` 退避（2 秒去重，正常成功后清零）；配额类降级（`downgradeReason` `2 / 3 / 6`）在已知 5 小时/周余量 `<= 5%` 时自动对齐至 `resetsAt`（封顶 `60m`，后台 `queryQuota()` 刷新确认耗尽时即时延长冷却），且 `failover` / `round-robin` 路由自动避开已知未重置的已耗尽账号。
  - 当请求工具列表声明了 `end_turn` 时，在 Robin `<tool_protocol>` 末尾补充温和提示，允许无需等待回执即可结束本轮时同轮附带 `end_turn`，减少单独为收尾重发整套上下文的空转轮次。

## 0.2.14 · 安全加固、Robin 分层收流与 Unnori 视觉升级

🔒 加固本地 OAuth 与传输安全，收束 Robin 权限核对、影子观测与分层收流改进（[#8](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/8)、[#9](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/9)、[#10](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/10)，关闭 [#7](https://github.com/Unnori/cortico-provider-gemini-gateway/issues/7)），并升级图标、WebUI 样式与双语文档：
- **OAuth 与传输安全加固**：
  - 本地 OAuth 回调服务严格绑定回环地址（`127.0.0.1` / `::1`），不回退通配网卡；停止或卸载 Provider 时通过 `stop()` 主动取消登录等待并关闭回环监听。
  - `fetchWithRedirects()` 跨源跳转时剥离 `Authorization`、`x-goog-api-key`、`x-api-key`、`Proxy-Authorization` 与 `Cookie` 请求头；`sanitizeUpstreamText()` 扩展遮罩 `AIza...` 与 `sk-...` 密钥前缀。
- **Robin 路由核对、影子观测与分层收流（PR [#8](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/8)、[#9](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/9)、[#10](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/10)）**：
  - 新增 `options.strictModelRouting` 按单账号授权目录选号并在终帧核对模型，记录 `meters.native.robinRouting` 尝试级路由证据；新增 `options.robinIdleShadow` 只读记录候选收尾时刻与晚到帧统计。
  - 新增 `options.acceptRoutedOutput` 接收模式：换模或断流时保留已解析输出并按 `incomplete_stream` 收尾（已闭合完整工具仍可交付），下轮优先切换其他可用账号；默认启用分层空闲收流（`end_turn` `3s` / 闭合工具 `15s` / 未闭合工具 `45s` / 纯正文默认 `0` 不提前截断），并在 `options.ts` 统一校验透传全部 7 项 `robin*` 计时配置。
- **图标、WebUI、双语文档与非官方 API 风险提示升级**：
  - 替换为 `512×512` 新版应用图标；WebUI 面板接入 Unnori 5 色语义胶囊、明暗双主题、等宽数字、内联 SVG 额度圆环与虚线票据排版；在双语 README 最前方、WebUI 连接面板顶部与 `package.json` 简介醒目标注非 Google 官方 API 方案的账号受限/停用/封禁风险。
  - 升级双语 README（`README.md` + `README_en.md`）、中英双语 16:9 云端封面（`01-cover.webp` / `01-cover-en.webp`）、双语动态小纸条与署名章（`&lang=en`）、`UNNORI-SUITE` 页脚与 `ASSETS_LICENSE.md`。

## 0.2.13

🛠️ 合入 [@rtmhjx](https://github.com/rtmhjx) 的长思考超时修复（[#5](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/5)），并为官方下发列表未包含 `4 Hydrogen`（`mode 1`）的 Robin 账号补充手动快捷填入入口：
- **默认关闭 Robin 首帧静默超时，接入配置项并收紧 `504`/`502` 切换上限（PR [#5](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/5) by [@rtmhjx](https://github.com/rtmhjx)）**：
  - 将 `streamRobinGrpc()` 的 `firstProgressTimeoutMs` 默认值由 `60_000` 调整为 `0`（默认关闭，改为按需开启），降低高思考等级模型在大上下文下未流式输出 `thought` 文本（静默思考超过 60 秒）时被提前判为 `504` 超时的概率。
  - `configuration()` 补充校验并透传 `options.robinFirstProgressTimeoutMs`（非负有限数字），需要在无首帧进展时主动超时切号可在配置中显式开启。
  - `GatewayClient.stream()` 将未输出任何内容前（`!observed`）的 `504` 故障切换限制为单次请求最多尝试切换至 `1` 个健康备用号，避免同批长思考请求连续触发全池账号轮流冷却；并在未输出前发生 `504`/`502` 时借助 `isAccountCoolingDown()` 跳过已在冷却状态的备用账号。
- **补充 Free 等未下发账号手动填入 `gemini-4-hydrogen`（`mode 1`）的快捷入口**：
  - `RobinRouteSummary`（`buildRobinRouteSummary()`）新增 `officialModeCategories` 字段，记录当前账号 `GetUserStatus` 返回中已包含的 `modeCategory` 集合。
  - 在 WebUI「模型设置」面板中，当当前 Robin 账号官方列表未包含 `mode 1`（或尚未获取列表且识别为 Free 层级）时显示按需提示栏与一键填入按钮，支持快速填入 `gemini-4-hydrogen` 并同步宿主模型输入框；同时保持「实际路由与思考深度以上游策略为准」的客观说明。
  - WebUI 服务端新增 `model-select` 操作：校验 `geminiBaseline()` 合法性后写入 `spec.model`（未设置 `thinking` 时默认补齐 `thinking: true`）并按默认规则同步多模态启用状态。

## 0.2.12

🛡️ 合入社区贡献者 [@rtmhjx](https://github.com/rtmhjx) 提交的稳定性改进（[#3](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/3)、[#4](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/4)），进一步优化 Robin 长对话超时容错、误触发冷却及政策拒答模板识别：
- **新增 Robin 首帧/思考进展超时控制与 `504`/`502` 未输出前自动换号（PR [#3](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/3) by [@rtmhjx](https://github.com/rtmhjx)）**：
  - `streamRobinGrpc()` 新增 `firstProgressTimeoutMs`（默认 `60_000` 毫秒，可通过 `<= 0` 关闭）：若请求发出后持续未收到可见正文或结束信号且无新的思考流进展（空心跳帧不计入进展），将提前判定为 `504` 超时，减少黑洞连接卡死至 180 秒整轮超时的情况；仍在持续产生思考内容时会自动延后计时。
  - 将流完全未收到有效回包（`!received`）规范包装为 `GatewayError(502, 'generation', ...)`；当尚未向下游输出任何部分内容（`!observed`）时遇到 `504` 或 `502`，在多账号模式下可尝试切换其余账号重试并将异常账号置入 `90` 秒短冷却（已输出部分内容后仍保持不重放）。
  - 扩展 Robin 外审/政策拒答模板识别与流式暂存前缀（补充 `'i can help with'` 开头及 `Would you like [me] to try/help/assist ... else?` 结尾变体），同时保持引用拒答原文后的正常回复放行。
- **区分同档位思考深度限制（`downgradeReason=8`）并避免全池冷却后级联空转（PR [#4](https://github.com/Unnori/cortico-provider-gemini-gateway/pull/4) by [@rtmhjx](https://github.com/rtmhjx)）**：
  - 新增 `isRobinThinkingClampOnly()` 并在 `detectRobinRoutingMismatch()` 与 `recordRouting()` 中对「请求与实测 `modeCategory` 一致、无 `fallback=1`、归属未指向低阶模型系列且 `downgradeReason === 8`」的情况按同档位思考深度调整处理，仅记录 `info` 级别日志，不再作为模型不符触发换号或 `5` 分钟冷却。
  - `GatewayControl` 新增 `isAccountCoolingDown()` 并在 `GatewayClient.stream()` 中接入检查：当剩余候选账号均已处于冷却状态时，不再因软性路由差异继续中止并级联重试其余冷却号，直接完成当前响应。

## 0.2.11

🛠️ 优化 Robin 路由不一致判断与模型列表拉取逻辑，减少 `3.5 Flash-Lite` 误判与预设残留：
- **客观区分「实际路由与所选不符」并修正 `3.5 Flash-Lite` 误判**：上游 `RobinService/ProcessQuery` 当前在请求 `mode 6`（`3.5 Flash-Lite`）时，常在无 `fallback` 标记、无 `downgradeReason` 且 `resolvedModeCategory` 仍为 `6` 的情况下，于 `modelVersion` 返回 `"Used auto model selection"`。本次新增 `detectRobinRoutingMismatch()`，不再将 `mode 6` / `flash-lite` 下的该归属文案视为路由异常或多号冷却条件（对跨 mode 变更、`fallback=1`、`downgradeReason > 0` 以及高阶档位归属为其他已知低阶系列的情况仍保持识别）；`RobinRouteSummary` 补充客观字段 `routeMismatch` 与 `routeMismatchDetail`（保留 `downgraded` 兼容字段），WebUI 面板、账号冷却提示与运行日志同步调整为「实际路由与所选不符」「当前账号权限列表未包含（实际路由取决于后端策略）」等客观保守表述。
- **Robin 模型列表仅基于 `GetUserStatus` 实时结果生成，移除预设模型追加**：`listModels()` 与 `buildRobinListedModels()` 在 Robin 模式下改为直接汇总当前账号及多号池内其余账号 `RobinService/GetUserStatus` 返回或已缓存的真实模型条目，不再额外追加 `gemini-robin-pro`、`gemini-robin-fast`、`gemini-robin-flash-lite` 等预设项或历史配置项；未登录或尚未获取到有效账号状态时返回空列表（底层 `resolveRobinMode()` 仍保留对旧配置 ID 的兼容映射以维持已有配置兼容）。

## 0.2.10

🖼️ 修复工具调用循环中多模态附件在续轮请求被提前省略、以及切换协议/无图模型后图片开关状态残留的问题：
- **在非终结工具调用轮次间保留当前批媒体附件**：`findLatestMediaBatchStart()` 新增 `isIntermediateToolTurn()` 判断，当模型在正式结束当前轮次（`end_turn` 或直接文本回复）之前先发起 `web_search`、`read_file`、`office_inspect` 等工具调用并接收工具回执继续推理时，本轮刚传入的图片、音频、视频与 PDF 附件会继续保留（直接命中 10 分钟 SHA-256 上传缓存，不重复上传），避免模型查完资料回来后原本的图片被替换成 `[Earlier image omitted]`；收到 `end_turn` 或直接回复后，后续新轮次仍按原策略省略历史附件。
- **防止切换协议或临时输入纯文本/TTS 模型时写坏 `multimodal` 草稿**：在 WebUI `model-panel.ts` 中，当当前模型或协议不支持图片上传时仅同步宿主隐藏开关的视觉勾选状态，不再触发 `change` 事件将 `entry.multimodal` 覆写为 `false`；同时在 `apply-preset` 与 `save-options` 从无上传能力的 `rpc` 切换至 `robin` / `gemini` / `official`（或配置 `uploadEndpoint`）时自动恢复启用图片支持。

## 0.2.9

🖼️ 修复多模态「接受图片」开关与宿主隐藏开关不同步、手动改模型及并发点击状态问题，并新增 Robin 账号层级官方上下文窗口提示：
- **强制同步宿主隐藏图片开关并默认启用图片接收**：保留宿主「接受图片」重复开关的 CSS 隐藏规则，同时在 WebUI `model-settings` 面板每次渲染时双向同步宿主开关 DOM 与草稿 `multimodal` 状态；`acceptsGatewayMime`、`normalize()` 与后端各配置入口对支持附件的协议在未显式关闭（`multimodal !== false`）时统一默认启用图片支持，避免旧草稿或新建端点因 `multimodal` 缺省导致本地静音丢弃图片。
- **支持手动输入模型名并防止开关状态卡死**：监听宿主模型文本输入框的 `input` / `change` 事件实时刷新声明格式与开关（即使正在修改计价字段亦不阻塞）；通过串行变更队列与请求序号保护，防止快速连点、后台轮询竞态或请求失败后按钮卡在禁用状态。
- **新增 Robin 账号 Free（32K）/ Plus（128K）上下文窗口提示**：结合 Google Gemini 官方规格（Free 为 `32K` / `32,768` tokens，Plus 为 `128K` / `131,072` tokens），在账号卡片、额度卡片及模型设置面板展示对应层级实际上下文窗口，并在未设置或配置超出上限时高亮提醒调整「上下文窗口」。

## 0.2.8

✨ 新增独立的「官方 Gemini API」直连模式，支持粘贴 Google 官方 API Key 开箱即用（无需自建本地服务）：
- **新增「官方 Gemini API」预设入口**：第一步连接模式新增独立的「官方 Gemini API」按钮（与「Web2API Gemini (自建反代)」明确区分），一键指向 `https://generativelanguage.googleapis.com`、使用官方 `x-goog-api-key` 请求头并关闭非官方 `temporary_chat` 字段；第二步自动简化为官方 Key 粘贴界面，并复用独立代理地址与定价配置。
- **官方 `v1beta` 请求格式兼容**：面向 `generativelanguage.googleapis.com` 发送请求时，不再附带非官方 `temporary_chat` 字段与 `functionCall.id` / `functionResponse.id`；按模型代际自动规范化 `thinkingConfig`（Gemini 3+ 使用 `thinkingLevel`，Gemini 2.5 使用 `thinkingBudget` 且避免对 `2.5-pro` 发送 `0`，非思考模型自动省略）；同时在多轮工具调用中自动缓存并回传真实 `thoughtSignature`（对历史合成帧或跨供应商记录自动补充 `skip_thought_signature_validator`），且原生模式下不把正文里提及的 `<tool_call>` 误解析为工具调用。
- **官方模式实时连接检测与模型列表拉取**：在官方 Gemini API 模式下，「测试连接」改为真实请求 `GET /v1beta/models` 验证网络、代理与 Key 有效性，模型下拉列表亦会实时拉取当前 Key 可用的官方 `generateContent` 模型并合并 `models.dev` 定价信息。

## 0.2.7

🛡️ 挂起永久失效的 OAuth 账号（如 `invalid_grant`），避免多账号池每 10 分钟重复白撞 401：
- **识别永久 OAuth 刷新失败并暂停调度**：当 OAuth 令牌刷新返回 `invalid_grant`、`unauthorized_client`、`invalid_client`、`deleted_client` 或令牌已撤销报错时（无论触发于对话请求还是全池额度刷新），不再仅冷却 10 分钟后反复重试，而是将对应账号标记为「需重新认证」并自动从多账号调度队列及批量额度查询中跳过（仅在全池无其他可用账号时作为兜底回退以便透出明确报错）。
- **重新认证后自动恢复并高亮提示**：在 WebUI 步骤 2 账号卡片显示红色「需重新认证」徽章并高亮「重新认证」按钮；通过浏览器回调、手动回调或 CLI 重新登录更新令牌后自动解除挂起状态并重新加入调度。

## 0.2.6

🛠️ 修复账号卡片残留旧额度查询报错的状态更新问题、增加额度查询瞬时断连重试，并放宽 Robin 完成信号收尾窗口：
- **放宽 Robin 完成信号自动收尾窗口至 1000ms 并支持尾帧增长重置**：将收到 `completed=1` 后的 `completedGraceMs` 宽限时间从 `500ms` 调整为 `1000ms`；若在宽限期内后续帧仍有新增正文或思考内容，则自动重置计时（空帧/心跳帧不重置；正常收到 HTTP/2 `END_STREAM` 时仍立即结束、不增加正常请求耗时），兼顾收尾速度与尾帧完整性。
- **隔离额度查询错误与生成/冷却状态**：将 `AccountRuntimeState` 中的额度查询异常拆分为独立字段 `quotaError`（不再写入生成侧 `lastError`）；后续额度查询恢复成功（或完成服务条款确认）时自动清除旧的额度报错红字，同时保留真实的模型生成报错与冷却倒计时不被额度刷新冲掉。
- **额度查询瞬时 TLS/断连自动重试 1 次**：在 `queryGatewayQuota()` 中识别 TLS 握手前断连、`ECONNRESET`、HTTP/2 连接/流异常等瞬时传输错误，短暂退避后自动重连一次（不触发多余的 OAuth Token 强刷），缓解多账号并发刷新额度时偶发握手中断导致的误报错。

## 0.2.5

🛡️ 新增 Robin 瞬间降级保护、付费模型账号权益优先排序，以及独立的「5 小时窗口余量优先」调度模式：
- **Robin 瞬间降级保护（全调度模式生效）**：在流式响应尚未向下游吐出正文/工具块之前，依据上游返回的 `fallback`、`downgradeReason`、`resolvedModeCategory` 与归属文案（覆盖订阅到期导致 `4 Neon` 静默回落至 `Used 3.1 Pro model`、`Used auto model selection` 或 `4 Carbon` 回落等场景）识别模型降级；当账号池内存在其他候选账号时，无论当前采用主备故障转移、轮询均衡还是余量优先模式，都会中止当前降级流并在同一轮请求内无缝转移至下一个账号，同时将降级账号置入 5 分钟冷却并在后台节流刷新其 `GetUserStatus` 与 `GetUsageInfo`（若为池内最后一个候选账号，则放行完成回复并保留冷却标记，不再被成功回调清除）。
- **扩展付费模型账号权益优先**：除 `4 Carbon` 优先匹配 Ultra 账号外，选择 `mode 3`（如 `4 Neon` / `Pro`）或 `mode 1`（如 `4 Hydrogen` / `Fast`）等付费档模型时，自动将已确认无对应权益的 Free 账号排在有权益的 Pro/Ultra 账号之后，避免免费档满额状态压过可用付费账号。
- **新增「5 小时窗口余量优先（`least-used-5h`）」调度模式**：与原有「周额度余量优先（`least-used`）」清晰区分，按 5 小时窗口剩余额度从高到低排序（周额度余量 `≤ 5%` 的账号靠后，5 小时余量相同时按周余量决胜）；同步更新 WebUI 步骤 2 与步骤 3 的下拉选项、提示说明、排序高亮、主进度条与副标题展示。

## 0.2.4

🛠️ 修复未显式配置 `generationEndpoint` 时 Robin HTTPS 默认误退回 `$rpc/.../StreamGenerate` 的选路问题（Issue #1）：
- **区分「Provider 注入代理 `fetch`」与「纯 `fetch` Mock 覆盖」**：`GatewayClient.resolveGenerationRoute()` 与 `queryGatewayQuota()` 在协议为 `robin` 且目标为 `https://` 时，若未提供 `fetch` 或同时注入了 `connectHttp2` 能力，默认选择原生 HTTP/2 gRPC 路由（`/assistant.mobile.robin.RobinService/ProcessQuery` 与 `/assistant.mobile.robin.RobinService/GetUsageInfo`），不再因 `src/index.ts` 注入了代理感知 `fetch` 而误切到 `$rpc/.../StreamGenerate`；同时继续保持显式 `generationEndpoint` / `quotaEndpoint` 的最高优先级，以及仅注入自定义 `fetch`、未注入 `connectHttp2` 时的向后兼容。
- **补充无需 OAuth 的选路回归测试**：在 `tests/provider.test.ts` 与 `tests/quota.test.ts` 中覆盖 `provider.create(...)` 默认入口、同时注入 `fetch` 与 `connectHttp2` 下的默认 gRPC 选路及显式路由覆盖场景。

## 0.2.3

🖼️ 调整 Robin 媒体附件保留窗口为「最新一批输入」，并拦截 HTTP 200 安全/外审模板拒答与自动切号恢复：
- **识别 Robin HTTP 200 安全/外审模板拒答并切号重试、连续失败回弹报错**：当上游在 HTTP 200 响应中未调用任何工具、仅返回外审拦截模板文本（含首帧 `I'm just a language model and can't help with that.` 被二帧整段替换为 `...go against my [guidelines](https://gemini.google/policy-guidelines/)...` 导致旧增量逻辑拼出乱码的情况，以及常见中英文语言模型/政策准则拒答模板）时，流式阶段会先拦截尚未落库的模板前缀并重置整段替换帧，在无工具调用的流尾判定为失败；多账号模式依次切换池内其他账号重试（最多连续切号 4 次且不冷却原号），单账号模式自动重试一次，若仍反复触发则返回 `422` 报错，避免外审拒答模板混入对话历史污染上下文（引用拒答文案后继续解释或附带工具调用的正常回复仍保持原样放行）。
- **Robin 附件保留策略由「仅最新一条消息」升级为「最新一批未完成回复的输入」**：发送图片/音视频后若触发微信抢占（连续多条 `external_event_frame` 事件帧之间尚无真实模型回复）或语音/新事件打断（模型刚开口或刚发起工具调用即收到打断标记），新发起的请求会一并保留这一批输入中刚发送的媒体附件（上限仍遵循 Robin 单次 4 个 / 20 MiB 约束，超限时优先保留最新的 4 个，且同一附件继续命中本机 SHA-256 缓存免重复上传）；已完成回复的更早轮次与正常多步工具循环的旧媒体仍按原策略替换为轻量占位，避免无谓消耗额度。

## 0.2.2

🛡️ 修复 Ultra 套餐与 Carbon 模型权益标注、工具调用 `call_id` 跨轮去重、延长未闭合工具等待窗口，并拦截 Robin 假 200 兜底报错与半截工具卡死：
- **修复 Ultra 套餐多处误显示为 Pro 及 Carbon（mode 8）权益标注**：解析 `GetUserStatus` 时依据账号实际生效策略（`field 34`）区分真实授权模型与目录预览项（Pro 的 `neon_pro_policy` 不含 `4 Carbon`，Ultra 的 `neon_launch_ultra_policy` 才包含），模型下拉列表、计价面板路由摘要与连接检测均按当前生效账号及账号池准确显示 `Ultra`；`Gemini 4 Carbon` 统一标注为「仅 Ultra 可用」（无 Ultra 账号时明确提示 Pro/非 Ultra 选择会被降级，不再误标为 `Pro 可用`），并在混合账号池选择 Carbon 时自动优先调度 Ultra 账号，同时补齐 `gemini-4-carbon` 原生 `mode 8` 路由映射与默认目录/参考价基线。
- **为工具调用生成跨轮全局唯一的 `call_id`（避免热切 DeepSeek / OpenAI 报重复 ID）**：Robin / RPC 文本协议下不再透传模型自行编造的易重名 ID（如每轮都重复出现的 `call_0_end_turn`），在经过防脑补过滤后统一签发 21 位全局唯一随机 ID（`call_<16位十六进制>`，兼容 DeepSeek 唯一性校验、OpenAI 40 字符上限与 Claude 字符集规则）；原生 Gemini REST 遇到缺失、重复或序号型 ID 时同样自动重签，减少跨供应商热切时的历史冲突。
- **未闭合 `<tool_call>` 独立空闲超时（45 秒）**：当流式输出已吐出 `<tool_call>`（含 `<tool_` 起始前缀）但尚未收到闭合的 `</tool_call>` 时，将空闲超时窗口由普通正文的 12 秒放宽至 45 秒，避免长上下文下模型或服务端批量缓冲大段工具参数时被中途掐断（已闭合工具仍维持 2.5 秒、`end_turn` 仍维持 1.2 秒快速收尾）。
- **未闭合 `<tool_call>` 起手卡死自动恢复**：若上游在尚未输出任何前置正文的情况下就卡死在半截 `<tool_call>{"`（如超时或无完成信号断流），不再将残缺标签写入对话历史，而是转为内部 `504` 瞬时错误自动触发切号或重试一次。
- **识别 Robin 服务端轮换的瞬时报错兜底文案池**：当 Robin 在 HTTP 200 正常结束的响应里无工具调用、且全文精确返回 Google 常见通用报错模板（如 `I seem to be encountering an error. Can I try something else for you?`、`I encountered an error doing what you asked. Could you try again?`、`Sorry, something went wrong. Please try your request again.` 等）时，不再将其作为正常助手回复写入对话历史，而是转为内部 `503` 瞬时错误触发自动恢复（多账号模式自动切换至下一个可用账号且不将原账号置入冷却，单账号模式短暂间隔后自动重试一次，连续触发则按上游 `503` 报错处理并写日志；正常回复或引用该句后继续解释的情况保持原样放行）。

## 0.2.1

🔗 修复 Google Robin 流式自动转链接导致工具调用或正文半路卡断的问题：
- **自动还原 Robin 服务端附加的自引用 Markdown 链接**：Google Robin 的流式响应会在输出中途把裸网址实时改写为 `[http(s)://...](http(s)://...)`、`[www.xxx](https://www.xxx)` 等格式；插件现于流式增量比对前将这类自引用链接还原为原始网址（保留模型主动书写的自定义标题链接与图片），既避免 URL 跨帧改写打断前缀单调性，也防止 `curl` 等命令行或 URL 参数被改写为 Markdown 语法。
- **新增流式前缀改写双层兜底**：若服务端在流中途因其他后处理改写了累计文本前缀，处于未闭合 `<tool_call>` 缓冲区间时会自动回退并按最新帧重放（不重复输出前置正文）；若改写发生在已输出的正文末尾，则会对齐并跳过被改写片段继续流式输出，避免后续内容与尾部工具调用被丢弃。

## 0.2.0

🧰 新增 Robin 工具调用双引号结构化容错、本地 Token 估算兜底与实测思考等级展示：
- **升级 `<tool_call>` 结构化 JSON 容错（应对裸英文双引号掉格式）**：在严格 `JSON.parse` 与反斜杠/控制字符修复之外，新增第三层有界回溯的结构化解析兜底，可还原字符串内部未转义的英文双引号（含行内代码、引号短语与嵌套 JSON 片段），同时兼容代码块包裹、尾随逗号、字符串化 `arguments` 及无参工具省略 `args` 等写法；对奇数个裸双引号导致跳过 `</tool_call>` 的情况也补充了流尾恢复，真正截断或残缺的调用仍保持安全拦截，并在触发修复时输出运行日志便于排查。
- **新增 Robin 本地 Token 估算兜底与显眼开关**：由于 Robin 协议本身不下发 Token 计数与缓存命中，默认在 Robin 模式下启用本地近似估算（沿用与宿主一致的文本估算规则并附带轻量附件估算，缓存命中保持不计数），让累计输入/输出 Token、订阅折算额及「同步订阅折算额到「实际支出」」可以正常累计；在「模型输入与计价」面板的同步订阅开关旁新增带「估测值」标记的显眼复选框，明确提示此项为本机估测值（不含隐藏思考 Token），并非 Google 上游实测数据，可随时关闭。
- **「最近实测归属」新增「实测思考」展示与路由调试日志**：在「模型输入与计价」面板的实测路由模型后补充显示服务端回传的思考等级（请求等级与实测等级不一致时一并标明，悬停可查看思考流字符数），同时为每次 Robin 调用补充 debug 级路由与思考等级观测日志。

## 0.1.9

🕊️ 给卡在 npm 503 黑洞里出不来的 0.1.8 办了个简装搬家（顺便把 0.1.8 的新功能原封不动打包带上）：
- **给 `package.json` 做了个“去表情包瘦身”**：把顶层 `description` 从带换行、星号和 emoji 的小作文精简成一行干干净净的纯文本，把作者署名 `云纪&云洄` 中间挪出呼吸感改成 `云纪 & 云洄`，免得把 npm 服务器的胃吃撑了继续吐 503。
- **内置 0.1.8 全部新特性**：默认反转额度条为「剩余额度」显示并支持工具栏一键切回「已用用量」（步骤 2 / 3 联动且本地持久化），以及 Robin 默认通道原生多模态上传扩展（图片含 GIF/HEIC、音频、视频、PDF 与常见文本，单次上限 4 个 / 20 MiB）。

## 0.1.8

✨ 扩展 Robin 原生多模态附件上传，并新增额度条剩余/已用显示切换：
- **默认按「剩余额度」展示进度条，并支持一键切换**：步骤 3「额度查询」进度条与步骤 2 账号卡片上的周额度条默认反转显示为**剩余额度**（满格表示余量充足，随消耗递减）；在步骤 3 顶部工具栏新增「显示：剩余额度 / 显示：已用用量」按钮，点击可即时切换并在步骤 2 与步骤 3 之间联动同步，偏好会自动持久化保存至本地。
- **Robin 原生上传通道支持多模态附件（音频 / 视频 / PDF / 动图 / 文本）**：复用 Robin 默认 Scotty 上传通道与当前账号 OAuth 鉴权，不再局限于 PNG/JPEG/WebP 静态图，新增支持 GIF/HEIC、常见音频（MP3/WAV/OGG/M4A/FLAC/AAC/WebM）、视频（MP4/WebM/MOV/MPEG/AVI/WMV/FLV/3GP）、PDF 及纯文本等格式；单次上限 4 个附件、总大小上限 20 MiB，继续保留按账号隔离的 SHA-256 缓存与仅上传最新一轮策略，并在「模型输入与计价」面板自动解锁对应开关（可按类别单独关闭）。

## 0.1.7

🛠️ 修复工具调用转义容错、5 小时额度窗口识别，并完善路由实测信息展示：
- **增强 `<tool_call>` JSON 字符串转义容错**：当模型在已闭合的 `<tool_call>` 参数里写入单反斜杠（如 LaTeX 命令 `\circ`、`\Leftrightarrow`、`\sqrt` 或十六进制字面量 `\x02`、`\xff`）或裸换行导致严格 `JSON.parse` 失败时，自动对字符串内的非法转义与控制字符做安全修复后二次解析，减少因转义问题引起的“掉格式”；同时不补全缺失引号或大括号，避免误执行半截截断的工具调用。
- **适配 Google 5 小时额度窗口改名**：兼容 `GetUsageInfo` 新返回的 `"Current usage"` 标题（及 `groupType` 兜底识别），恢复步骤 2 账号卡片上的 5 小时余量展示、步骤 3 的中文标题与排序，以及 `least-used` 策略对 5 小时余量的判断。
- **「最近实测归属」新增时间点与命中账号**：在「模型输入与计价」面板的实测模型归属后补充最近一次路由的时间点与实际调用账号（遵循全局脱敏开关，悬停可查看完整日期时间），方便确认是否实时刷新与当前命中的账号。
- **补充「设为主用」未保存提醒**：在编辑器草稿存在未保存改动（如刚切换过调度策略）时点击「设为主用」，会继续提醒点击页面底部「保存」以防策略未落盘。

## 0.1.6

🚀 优化知更鸟流式回复在末尾缺失结束信号时的工具执行延迟：
- **支持 Cortico 流式提前派发（EagerDispatch）**：调整流式响应组装方式，当检测到已闭合且参数 JSON 校验通过的 `<tool_call>...</tool_call>` 时，会先闭合前置输出项并尽快发出 `output_item.done`，让桌宠在流还未正式收尾前就能提前执行 `pet_say` / `console_send` 等回复工具，减少干等收尾的时间。
- **缩短后台流空闲收尾耗时**：已闭合普通工具的空闲收尾上限由 6 秒调整为 **2.5 秒**；末尾为已闭合 `end_turn` 时缩短至 **1.2 秒** 以便更快释放队列（普通纯文本回复仍保留 12 秒缓冲，尽量避免误截断）。
- **收紧空闲计时重置条件**：仅在正文或思考内容长度实际增加时重置空闲计时器，避免空帧或重复心跳帧反复拉长收尾等待。

## 0.1.5

🛡️ 补充知更鸟在代理链路丢失末尾完成信号与 `grpc-status` 时的兜底处理：
- **正文后两段式流空闲超时**：思考与首字阶段保持原有等待逻辑；正文开始输出后若持续无新增内容，普通正文在 12 秒、已闭合 `</tool_call>` 的回复在 6 秒后自动收尾，缓解 80～90 秒长时间空等的情况（中途停顿后继续输出会重置计时，尽量降低对正常长回复的影响）。
- **减少不完整工具调用的误执行**：当流在缺少 `completed=1` 与 `grpc-status=0` 的情况下断开或超时，如检测到未闭合的 `<tool_call>` 或纯文本可能未吐完，会保留已收到的正文并标记为未完成（`incomplete`），避免执行参数尚未收齐的工具；参数已收齐且闭合的工具调用则继续正常流转。

## 0.1.4

⚡ 缓解知更鸟流式回复末尾长时间等待连接关闭的问题：
- **完成信号 500ms 自动收尾**：收到 Robin 的 `completed` 完成标记后，若代理节点或上游迟迟未关闭 HTTP/2 连接，500 毫秒后自动结束本次流式读取，减少无谓等待。
- **工具调用后脑补及时掐流**：模型吐完 `<tool_call>` 后若继续自问自答续写下一轮，过滤器截断的同时会尽快取消上游 HTTP/2 流，帮助加快收尾并减少多余输出额度消耗。

## 0.1.3

🥣 给知更鸟粮仓加上「省粮三件套」与「独立代理配置」：
- 历史图片瘦身：默认仅携带最新一轮的新图（含本轮截图），较早轮次的历史图片替换为轻量占位 `[Earlier image omitted]`，减少多轮工具调用时重复上传旧截图的开销。
- 历史思考链卸货：回放历史对话时不再将过往轮次的思考草稿作为纯文本反复回传（本轮实时思考仍正常显示）。
- 工具表去噪：清理 `$schema`、`additionalProperties` 等冗余样板字段，保留工具说明、参数名与枚举定义，尽量在少占上下文的前提下保持工具调用可用性。
- 独立代理地址（可选）：第一步新增「独立代理地址」输入框（支持填端口号如 `7890` 或完整地址 `http://127.0.0.1:7890`，留空则跟随系统代理），方便将桌宠流量与系统全局代理分开配置。

## 0.1.2

🐦 更换新图标（趴在星星上的知更鸟小团子），并调整扩展卡片简介与 README 文案风格，使其更贴近日常使用说明。

## 0.1.1

将扩展包的顶层简介（`description`）改为纯中文描述，便于在 npm 与扩展市场列表展示中文说明，并保留 `unofficial-api` 与 `experimental` 标签声明。

## 0.1.0

首个公开发布版本：提供面向 Cortico Provider API 6 的 Gemini 多协议网关扩展，支持 Google Robin 桌面 OAuth（含账号服务条款状态追踪与一键同意、按账号隔离的多模态附件上传与会话清理）、Web2API 原生 Gemini REST 及自定义会话式 RPC 三种接入模式，并在 WebUI 中随模式自动切换配置面板；内置多账号 OAuth 凭证池，支持主备故障转移、平等轮询与按周剩余额度优先三种调度策略及策略自适应额度看板，账号标识全局默认采用 `5***3@gmail.com` 脱敏并可一键显隐，同时支持公开模型目录自动拉取、自动计价与零内置密钥的安全分发模板。
