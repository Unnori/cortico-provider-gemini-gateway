<p align="center">
  <img src="assets/icon.png" width="120" alt="Gemini 多合一粮仓" />
</p>

### 📦**Gemini 多合一粮仓（Robin / 官方 API / Web2API / 自定义 RPC）**
给自家桌宠搭的多合一 Gemini 喂食通道，WebUI 面板随切随用：
- **🐦 知更鸟模式（Robin）**：支持绑多个号轮着喂（主备切号 / 雨露均沾 / 周额度优先 / 5小时窗口优先，带路由异常切号保护），自带 5h & 周剩余额度小看板、原生多模态附件上传（图/音/视/PDF）和账号打码防社死。
- **✨ 官方 Gemini API**：一键切到 Google 官方接口（`generativelanguage.googleapis.com`），填官方 API Key（`AIzaSy...`）开箱即用，无需自建本地服务，自动按官方 `v1beta` 规范适配思考配置与工具调用签名。
- **🔑 Web2API 模式（自建反代）**：填你自建的 `gemini-web2api-go` 或第三方兼容反代地址和密钥。
- **🛠️ 自定义 RPC**：给喜欢自己搭网关的折腾党留的后门。

---

## 🚀 怎么塞进 Coopanion（30 秒装好）

1. 打开 Coopanion 的 **扩展 → 模型供应商（Provider）** 页面。
2. 展开 **「手动安装」→「从 npm 安装」**，填包名（不要粘贴网页链接）：
   ```text
   cortico-provider-gemini-gateway
   ```
   > 小提示：刚发新版未满 24 小时想抢鲜体验，记得把版本号带上，比如 `cortico-provider-gemini-gateway@0.2.13`。
3. 点 **「安装」**，装完 **重启 Coopanion**，去 **模型供应商 → 新建** 选它就能开喂啦！

**装不上？先看这两条避坑小纸条：**
- **提示找不到包 / 404**：多半是国内 npm 镜像还在同步中，去扩展页把 **「npm 源」留空保存**（切回官方源），或者等几分钟再试。
- **本机连不上 npm**：直接去 [Releases](https://github.com/Unnori/cortico-provider-gemini-gateway/releases) 下压缩包解压，在手动安装里切到 **「从本机目录安装」** 选文件夹照样能装。

---

## 🍱 三种喂食姿势，随切随用

不用死记一堆 JSON 字段——在连接配置页 **第一步** 选好模式，**第二步** 和 **第三步** 的面板会自动跟着变身，用到啥才给你看啥。

### 1. 🐦 知更鸟模式（Robin 桌面 OAuth）

专门为想用消费级账号喂桌宠准备的省心模式：

- **先说安全底线**：出于公开分发规范，包里的 [desktop-oauth.example.json](resources/desktop-oauth.example.json) 默认把 `clientId` 和 `clientSecret` 留空，**绝不在安装包里夹带任何密钥**。打开第二步如果还没填过配置，输入框会自动展开，把你自己准备好的 OAuth 客户端 JSON 粘进去点 **「保存 OAuth 配置」**，就可以点 **「打开浏览器认证」** 登录啦（自己换设备或备份时，也能点 **「复制当前配置」** 一键带走）。
- **多号轮着喂，四种调度随你切（带瞬间降级保护）**：往同一个供应商里想绑几个 Google 账号就绑几个，面板会按策略自动变样，且付费模型优先匹配有对应权益的账号；若对话首帧检测到模型静默降级（如订阅到期回退为免费档或触发额度回落），无论当前处于主备还是轮询模式都会在输出前自动转移至池内其他账号，并将降级账号冷却并后台刷新状态：
  - **主备切号（故障转移）**：平时盯着主号吃，主号撞 429 限流、报异常、刷新失败或触发模型降级时，自动冷却并无缝切给备用号顶上。
  - **雨露均沾（轮询）**：取消主从高低，每个号平起平坐轮流上阵，卡片亮出大家的额度条。
  - **周额度余量优先**：实时按 **每周剩余额度** 从多到少排队（5 小时窗口耗尽的号靠后），尽量不把单号周额度吃穿。
  - **5 小时窗口余量优先**：实时按 **5 小时窗口剩余额度** 从多到少排队（周额度耗尽的号靠后，5 小时余量相同时按周余量排序），适合高频连续对话时优先分摊短窗口压力。
- **几个超顺手的小功能**：
  - **账号打码防社死**：所有邮箱全局默认打成 `5***3@gmail.com`，截图、录屏、发教程都安心；想核对原名时点一下 **「显示账号名」** 就能一键显隐。
  - **条款状态小助手**：新绑进来的号，或者上游提示还没同意服务条款时，对应卡片会亮出 **「同意条款」** 按钮，点一下搞定，通过后按钮自动消失。
  - **原生多模态上传不串号**：支持通过 Robin 默认通道上传图片（含 GIF/HEIC）、音频（MP3/WAV/OGG/M4A/FLAC 等）、视频（MP4/WebM/MOV 等）与 PDF/文本，按账号单独缓存和上传，并在「模型输入与计价」中按类别开关控制。
  - **内置省粮瘦身三件套**：专门针对桌宠长对话 + 多步调工具的耗粮痛点做了底层减负——① **历史附件只带最新一批输入**，连发图片被新消息抢占或说话打断时仍会一并带上当前批次的媒体，而更早已完成回复的旧轮次截图或媒体附件自动换成轻量占位，不再反复重读；② **自动剥离旧轮次思考链**，不把上几轮的草稿文本滚雪球喂回去（当前轮思考照常输出）；③ **工具 Schema 无损去噪**，只剔除 `$schema`、`additionalProperties`、空数组等纯格式样板，完整保留全部工具说明与参数定义，省额度同时尽量保持工具调用准确。
  - **独立代理小通道（可选）**：第一步「测试连接」上方新增了 **独立代理地址** 输入框（留空默认跟系统代理，支持填 `7890` 或 `http://127.0.0.1:7890` 的 HTTP/混合代理端口）。日常系统代理继续挂香港逛网页打游戏，给桌宠单独分一条美/日/新端口，全平台（Windows / macOS / Linux）都能轻松分流，OAuth 登录、查额度、传附件和对话全链路生效。
  - **额度小看板（默认剩余显示 + 一键切换）**：第三步自带 **5 小时窗口 + 每周上限** 双进度条，默认按**剩余额度**展示（满格代表余量充足），也可在工具栏点击「显示：剩余额度 / 显示：已用用量」随时切换并同步到第二步卡片；小科普一下，Robin 是按算力权重扣的（上下文越长、开深度思考、用 Pro/Neon 档掉得越快；Fast/Hydrogen 档日常最划算；Flash-Lite 最轻，主额度吃空后通常也会自动回落到它兜底）。

#### 固定模型校验

需要确保每轮使用指定模型时，在 Robin provider 的 `options` 中设置 `"strictModelRouting": true`。该选项默认关闭。开启后，provider 会优先使用该账号近期模型目录中已明确授权的模型，并在收到上游结束信号、核对模型归属后，才交付正文、思考和工具调用。首个可见事件会相应延后。已确认使用同一模型时，上游调整思考档位的回复可以正常交付。Free 账号可在面板中手动填入 Hydrogen。开启严格校验时，若该账号的权限目录明确未授权 Hydrogen，provider 会排除该账号；所有候选账号均不适用时返回 400。

Robin 每次尝试的用量记录在 `attempt.meters.native.robinRouting` 中包含请求模式和实际路由。请求完成编码后还会记录自动选模开关、发出的 UTF-8 文本字节数及附件数量。`firstWireTextMs`、`lastWireTextMs` 记录从尝试开始到首个及末次正文帧更新的毫秒数（含工具标记）。`upstreamCompletion` 表示是否收到上游完成确认，`streamEnd` 在已知时记录收尾原因。

设置 `options.acceptRoutedOutput: true`（默认关闭）后，返回其他模型或模型身份不明确时也会接收有效输出：已解析的正文与思考直接流式交付，完整闭合的工具调用在本轮收束后仅交付一次；缺少上游结束确认或本地/上游总时限前已收到可用输出时，响应标记为 `incomplete` 并保留有效内容，未闭合的工具调用不会执行。为避免长上下文或工具轮缺少 `completed` 信号时尾挂到总时限，接收模式启用分层空闲收流策略：闭合 `end_turn` 工具尾默认 `3s` 收束，闭合普通 `<tool_call>` 尾默认 `15s` 保守收束（任何正文、思考或路由更新均重置计时），未闭合 `<tool_call>` 设 `45s` 防卡死保护，纯文本默认不提前截断（可通过 `robinEndTurnIdleTimeoutMs` / `robinToolIdleTimeoutMs` / `robinOpenToolIdleTimeoutMs` / `robinTextIdleTimeoutMs` 按需覆写）。

当上游明确报告换模时，provider 会立即记录一次变更通知并继续交付本轮；同时启用 `strictModelRouting` 时，下一次请求优先选用其他可用且适合请求模型的账号（旧账号换模偏好保留五分钟），没有替代账号时固定模型可沿用当前可用账号。接收模式保留默认安全拒答（`422`）切换/重试语义，且没有账号错误证据的输出前本地传输失败不会冷却唯一可用账号。

---

### 2. ✨ 官方 Gemini API 模式（Google AI Studio 官方 Key 直连）

有 Google 官方 Gemini API Key（`AIzaSy...`）、不想搭任何本地服务？选它就对了：

1. 第一步点击 **「官方 Gemini API」**，会自动指向官方地址 `https://generativelanguage.googleapis.com`（按需也可填独立代理端口）。
2. 第二步直接粘贴官方 API Key 保存即可，默认走官方 `x-goog-api-key` 请求头，密钥仅以本地文件保存、不写进明文 `config.json`。
3. 点击第一步 **「测试连接」** 会实时校验密钥与模型列表（`GET /v1beta/models`），请求体自动按 Google 官方 `v1beta` 规范发送（不附带非官方 `temporary_chat` 字段、区分 Gemini 2.5 `thinkingBudget` 与 Gemini 3/4 `thinkingLevel`、并在多轮工具调用中自动缓存/透传 `thoughtSignature`）。

---

### 3. 🔑 Web2API 模式（自建反代）

如果你自己搭了 [`gemini-web2api-go`](https://github.com/zexadev/gemini-web2api-go) 等本地/远程兼容反代服务：

1. 第一步切到 **「Web2API Gemini (自建反代)」**，填入你的反代地址（默认 `http://127.0.0.1:8080`）。
2. 第二步会自动变成 **「API 密钥配置」**，粘进反代 Key，按网关习惯选一下 `x-goog-api-key` / `Authorization: Bearer` / 自定义请求头预设，保存就能聊。
3. 密钥单独保存在端点数据目录里（仅当前用户可读），既不进代码仓库，也不会写死进配置模板。

---

### 4. 🛠️ 自定义 RPC 模式（给折腾党留的后门）

如果你自己手搓了会话式转发网关，第一步切到 **「自定义 RPC」**：
- 第二步管鉴权（API Key 或自定义 OAuth 都行）。
- 第三步直接变成 **「自定义路由与端点」**，生成、上传附件、删临时会话、查额度四条路由随便改。

顺手附一张进阶玩家用的字段速查表（WebUI 改完会自动写入 `config.json`，想手写也能参考 [provider.example.json](resources/provider.example.json)）：

| 你想调啥 | 对应字段 | 怎么玩 |
| --- | --- | --- |
| 走哪种协议 | `options.protocol` | `robin`（知更鸟）/ `gemini`（原生 REST）/ `rpc`（自定义会话剧本） |
| 生成接口路由 | `options.generationEndpoint` | 支持相对路由、绝对 URL 和 `{model}` 占位符；不填会按协议自动套默认值 |
| 附件上传路由 | `options.uploadEndpoint` | 给自建 RPC / 反代用：multipart POST 发 `file` 和 `mimeType`，自动识别返回的 `id` / `attachmentId` / `fileUri` |
| 聊完自动清会话 | `options.deleteEndpoint` / `options.temporaryChat` | 默认开启无痕（`temporaryChat: true`）；填了删除路由后，哪怕对话中途打断也会帮你把临时会话清干净 |
| 会话 ID 响应头 | `options.conversationHeader` | 网关把会话 ID 塞在响应头里时改这里，默认读 `x-conversation-id` |
| 自定义请求头 | `options.headers` / `options.secretHeaders` | 明文头放前者，不想明文暴露的头用后者映射到 `.env` 变量名 |
| 鉴权头格式 | `options.credentialHeader` / `options.authHeader` | API Key 默认走 `x-goog-api-key`，OAuth 默认走 `Authorization: Bearer `，随时可改 |
| 模型目录源 | `options.modelsDevUrl` / `options.openRouterUrl` | 默认自动拉 `models.dev`（失败兜底 `OpenRouter`，缓存 24h）；未收录的 `gemini-*` 自动按 1M 上下文 / 64K 输出基线兜底 |

> 协议实现细节都整理在 [docs/DESKTOP_OAUTH.md](docs/DESKTOP_OAUTH.md) 和 [docs/GEMINI_REST.md](docs/GEMINI_REST.md) 里，折腾魔改时可以当字典翻；另外还支持直接 `import { GatewayClient }` 自己写 `encodeRequest` / `decodeEvent` 接奇奇怪怪的网关格式。

---

## 💻 命令行 & 开发者小工具

- **纯命令行登录 OAuth**（跑独立脚本时会自动读 `HTTPS_PROXY` / `HTTP_PROXY` 和 Windows 系统代理，记得让代理放行 `localhost` 回环回调）：
  ```sh
  pnpm login /path/to/deployment/providers/<端点目录>
  ```
  令牌会自动存在端点目录的 `oauth-accounts.json`（并同步主号到 `oauth-tokens.json`），快过期自动续期，401 自动抢救重放一次。

- **本地改代码 & 跑体检**：
  ```sh
  pnpm install
  pnpm verify   # 一键打 WebUI 包 + 双向 TS 类型检查 + 跑全套单元测试
  ```

---

## Robin 收流观测（可选）

设置 `options.robinIdleShadow: true` 后，provider 为每次已发起的 Robin 生成流写一条 `Robin idle shadow` 结构化日志。它使用单调时钟回算候选时间，沿用原有超时、切号和交付策略。默认关闭。

- 闭合的 `end_turn` 分别观察 1.2 秒、3 秒窗口，其他闭合工具观察 2.5、10、15 秒，普通正文观察 12、20、30 秒。工具闭合判定要求尾部标签完整、JSON 可解析且有工具名。工具标记尚未收全时继续观测。
- 正文或思考文字发生变化、路由字段首次出现或变化，都会重新开始计时。重复帧和心跳沿用原计时。上游完成帧或成功 gRPC 状态会停止产生新候选点。
- `candidates` 对每种状态和窗口至多保留一次触发。`atMs` 是从建立流观测开始到首次候选收尾的毫秒数。`late` 记录此后实际出现过的正文变化、更多工具闭合标记、思考变化、路由信息变化、完成帧或成功 gRPC 状态。日志只含分类与计时。
- 用 `elapsedMs - atMs` 估计截至实际收流的可省时间。`censored: true` 表示本地计时器、消费端、异常或完成宽限终止了观测，无法得知之后上游是否仍有帧。尤其在默认空闲计时器先收尾时，空候选列表不能证明较长窗口安全。自然 EOF 样本可评估直至流关闭前实见的晚到内容。

---

## ⚠️ 温馨小提醒

- **知更鸟（Robin）模式**走的是非官方消费级接口，请合理控制频率、善用多账号分摊，别把心爱的账号累到吃红牌；要绝对稳妥直接切 **Web2API 模式** 上官方 API Key 就好。
- 本扩展采用 **MIT** 协议开源，欢迎提 Issue 或一起来玩。
- **贡献者致谢**：感谢 [@rtmhjx](https://github.com/rtmhjx) 等社区贡献者对稳定性与多账号调度提出的改进 PR。

---

<p align="center">
  Made with ❤️ by <strong>云纪&云洄</strong>
</p>
