<p align="center">
  <img src="https://readme.sqnori.com/hero/gemini-gateway.webp" width="170" alt="cortico-provider-gemini-gateway" />
</p>

<h1 align="center">Gemini All-in-One Feeder · cortico-provider-gemini-gateway</h1>

<p align="center">
  Bring Robin desktop OAuth pools, Official Gemini API, self-hosted Web2API, and Custom RPC together in one adaptive WebUI — keeping your Coo fed while guarding every account's quota and privacy.
</p>

<p align="center">
  <a href="./README.md">简体中文</a> ｜ English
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

> **Cortico Layer & Tags**: `kind = "provider"` · `api = 6` · Tags: `experimental` · `unofficial-api`

> [!CAUTION]
> **⚠️ IMPORTANT RISK WARNING: Includes Non-Official Google API Modes (Risk of Account Suspension or Permanent Ban)**
>
> **Please read carefully before configuring or using this extension**: Aside from the Official Gemini API mode, this extension's **Desktop OAuth (Robin)** and **self-hosted Web2API** consumer integration modes **are NOT official Google developer APIs**. Automated calls through non-official consumer interfaces carry real policy and enforcement risks and **may result in feature restrictions, forced sign-outs, account suspension, or even permanent banning of your Google account** (potentially affecting linked Gmail, Google Drive, and other Google services).
>
> **Key Risk Factors in This Extension:**
> - **Terms of Service & Anti-Abuse Enforcement**: Non-official consumer modes and self-hosted proxies carry no official API guarantees; upstream may impose stricter verification prompts, throttling, token invalidation, tier downgrades, or account suspension and termination without warning.
> - **High Frequency & Multi-Account Pooling Amplify Risk**: Frequent multi-account rotation across failover, round-robin, or quota-first pools from one network exit, repeated quota refreshes, extended multi-tool agent loops, or selecting models outside your account's listed tiers can elevate automated-traffic flags across linked accounts.
> - **No SLA or Continuity Guarantee**: Non-official schemas, quota weights, and accessible model tiers may change or stop working at any time.
>
> **Recommended Mitigation**: If you cannot accept any risk of account suspension or loss, **use ONLY the "Official Gemini API" mode** (with an official Google AI Studio API Key). Never sign in with a primary, work, or data-critical Google account on non-official modes—use disposable test accounts at a conservative request cadence, solely at your own risk.

---

<!-- UNNORI-GALLERY:START -->
<p align="center">
  <img src="https://img.sqnori.com/readme/screenshots/gemini-gateway/01-cover-en.webp" width="840" alt="🐦 Gemini All-in-One Feeder Cover" />
</p>
<!-- UNNORI-GALLERY:END -->

## ✨ Highlights

Choose a protocol under **Connection & accounts** to see the authentication and model settings for that connection.

| Mode | Best For | Auth & Secret Storage | Multimodal Uploads | Quota Gauges & Pool Routing |
| :--- | :--- | :--- | :---: | :---: |
| **Robin Desktop OAuth** | Consumer Google accounts & multi-account pooling | User-supplied OAuth JSON + loopback login | ✅ | ✅ |
| **Official Gemini API** | Direct Google AI Studio `v1beta` REST | Official API Key (stored in endpoint data dir) | ✅ | ⚠️ |
| **Web2API Self-Hosted** | `gemini-web2api-go` or compatible reverse proxies | Reverse-proxy key (preset header options) | ✅ | ⚠️ |
| **Custom RPC** | Self-written gateways & custom endpoint layouts | API Key, custom OAuth, or env `secretHeaders` | ⚠️ | ⚠️ |

- **Four Pool Routing Strategies, Dual-Window Quota Bars & Local Trajectory Charts**: Route across accounts by `failover`, `round-robin`, `least-used` (weekly remaining first), or `least-used-5h` (5-hour window remaining first), rendered as host-themed 5h / weekly progress bars with 5s post-turn auto-refresh; opt in to `robinQuotaTelemetry` for a collapsible multi-account SVG trajectory chart featuring adaptive Y-scale, wheel zoom/drag-pan, reset markers, and mixed-tier (Pro / Ultra) equal-weight turns vs stacked `%` sub-charts.
- **Native Multimodal & Historical Media Trimming**: Supports images (including GIF/HEIC), audio (MP3/WAV/OGG/M4A/FLAC), video (MP4/WebM/MOV), PDF/text, and native Office documents (`.docx`/`.xlsx`/`.pptx`) on Robin; intermediate tool turns reuse the 10-minute SHA-256 upload cache, while `options.historyMedia` and its WebUI selector trim completed turns' media cleanly (Web2API / RPC default to `latest` skipping historical disk reads, Official API defaults to `all` with an 18 MB inline payload safeguard).
- **Official `v1beta` Fidelity**: Automatically omits non-standard `temporary_chat` on Google's official endpoint, adapts between Gemini 2.5 `thinkingBudget` and Gemini 3/4 `thinkingLevel`, and preserves `thoughtSignature` across multi-turn tool calls.

> <img src="https://img.sqnori.com/stickers/Nori_idea.webp" width="58" align="left" alt="Nori lightbulb idea" />
> <strong>Design Note</strong>: Keeping consumer Robin pools and official Google REST under one roof means your Coo can spread everyday bursts across pooled accounts and switch to an official API Key in one click whenever stability comes first.<br clear="left" />

---

## 🚀 30-Second Quick Start

1. Open Coopanion and go to **Model connections → Extension market**.
2. Expand **Manual install → Install from npm** and enter the package name (not a full URL):
   ```text
   cortico-provider-gemini-gateway
   ```
   > To install this version, enter `cortico-provider-gemini-gateway@0.4.3`. If a mirror lags, clear the npm registry field or download an archive from [GitHub Releases](https://github.com/Unnori/cortico-provider-gemini-gateway/releases), extract it and install from the local folder.
3. Restart Coopanion, navigate to **Model connections → New**, and select this extension.
4. Open **Connection & accounts**. Expand the connection settings to select a protocol, authenticate and test it.
   - **Robin mode**: Paste your desktop OAuth client JSON, click **Save OAuth config**, then **Open browser auth**. Check **Session & model settings** before sending your first message. New endpoints default to Fast, so chats may appear in Gemini history.
   - **Official Gemini API / Web2API / Custom RPC**: Verify the base URL (defaults to `https://generativelanguage.googleapis.com` for Official mode), save your API Key, and run **Test connection**.

---

## 📖 How It Works

### Robin Multi-Account Pooling, Tier Hints & Privacy Masking

- **Failover & Downgrade Protection**: Bind multiple Google accounts to one endpoint. On `429` rate limits, stream failures, or pre-output tier fallbacks, the active account enters cooldown and hands off seamlessly to another eligible account (cards also surface an inline **Accept terms** helper when upstream requires ToS consent).
- **Models**: Refresh up to three accounts at once. Each account needs its own authorization catalog (five-minute TTL). Exact Hydrogen matches across the pool take priority over migration to Helium. If no route qualifies, refresh the catalogs and check permissions.
- **Dedicated Proxy Port (`proxyUrl`)**: Accepts a bare port like `7890` or a full URL like `http://127.0.0.1:7890`, routing OAuth login, quota checks, uploads, and generation independently from your system proxy.
- **Default Email Masking**: Account emails display masked globally as `5***3@gmail.com` for safer screenshots and recordings, with an instant reveal toggle in the WebUI.

### Session & model settings

> <img src="https://img.sqnori.com/stickers/Nori_peek.webp" width="58" align="left" alt="Nori peeking" />
> New Robin endpoints default to Fast. Chats may appear in Gemini history. Requests now include the personal-context disable flag (`field 39 = 1`), though upstream compliance is not guaranteed and account memory or personalization may still influence replies. Idle cleanup requests deletion of the chat; it does not turn off personalization. To minimize this influence, select **Private · compatible** before sending your first message.

- **Fast** uses regular chats. After 10 idle minutes the original account requests deletion of verified chats created by this instance. The local queue retries after 1, 5 and 30 minutes, then allows manual retry. Check history if identifiers are missing, access is lost or the instance is deleted. A receipt does not guarantee complete erasure.
- **Private · compatible** uses an experimental temporary request to keep your selected model. It may increase latency or affect tools and quota.
- **Private · native** uses native temporary chats. Google may switch a named route to Auto. Tools are blocked on unexpected switches. Choose Auto explicitly to let Google route tool requests.
- **Upgrading:** Older endpoints with temporary chats enabled or `temporaryChat` omitted use Private · compatible. Older regular chats keep their previous cleanup behavior. Select Fast to enable idle cleanup for new chats.
- **Model selection:** Free users can choose `gemini-auto`. With only Free accounts listing Flash-Lite alone, non-strict Helium and legacy Hydrogen requests use Auto. Flash-Lite mode 6 can also report Auto without disclosing the underlying model. The panel shows the original preference, effective route, attribution and reasoning levels.
- **Routing settings:** Expand **Session & model settings → Routing, continuation & usage** for strict routing and quota fallback. Both are off by default. Free compatibility requires neither. If you opt in, Auto takes over only when all matching accounts have exhausted their quota. Network errors and transient throttling do not count. Each new call prefers the original model again.
- **Output:** Normal routing accepts verified reasoning adjustments on the same model. Strict routing waits for a final model and reasoning match and disables quota fallback. Explicit Auto lets the backend choose both. Tools, including planned Auto calls, require final verification and complete arguments. Partial output is never replayed.
- **Passive Shadow Telemetry (`robinIdleShadow: true`)**: Records monotonic-clock candidate idle triggers and late-arriving frame categories into structured logs without altering failover or stream delivery behavior.

### Continuation and diagnostics

Robin may take a few seconds to confirm a tool call. Since 0.4.1, default verification allows 15 seconds of inactivity for tools including `end_turn`, without delaying normal completion. You can remove the `robinToolIdleTimeoutMs: 15000` workaround for #17 after upgrading. A Legacy label seen at idle timeout may be provisional and does not establish a model switch.

- Expand performance diagnostics to check cleanup, refresh status or copy a redacted report. Enable local quota telemetry to include recent routing, connection reuse and timings.
- **Measured on This Machine (2026-12-08 ~ 12-11, 327 measurable completed turns / 227 continuation turns)**: Cache-hit continuation turns saved about 86–90% of that turn's quota; across the whole sample the feature saved about 25% of observed weekly quota consumption (ranging 15–55% with upstream cache-replica load). Misses cost the same as a cold start and still cut repeated-context upload by about 99.6%.
- **What if another message interrupts a reply?** With continuation enabled, the gateway keeps the last successful reply even after repeated interruptions. It checks local history before sending just the new content. Switching modes, models or accounts, editing earlier messages or losing the remote chat requires a full resend.
- **Cleanup notices:** If you cancel a new chat after sending the request but before receiving its ID, check Gemini history for a possible entry. Acknowledging the notice only dismisses it. If deletion failed, check that the original account is still authorized and retry.
- **Long Tool-Chain Anti-Drift & Self-Healing Guards**: A first-frame `conversationId` gate holds output until continuity is confirmed and transparently falls back to a full cold start with zero leaked amnesia text if upstream recycled the temp chat; truncated, filtered, or malformed-JSON-repaired turns never advance the cursor; built-in `60m` idle TTL, `180m` max session age, `25`-turn depth cap, and `4`-cumulative-image cold rotation prevent format drift and visual bloat (Fast mode still cleans up per `robinIdleMinutes`), paired with a compact `<tool_call>` anchor when tools are declared and full logical `promptTokenCount` estimates so host auto-handoff stays accurate.
- **Healthy Multi-Account Stickiness**: Within multi-account pools, an active session sticks to its healthy account so warm cache hits persist across turns, automatically releasing stickiness to rotate and cold-rebuild on a healthy backup whenever the account enters cooldown, downgrades, or drops to low quota (`5h <= 10%` or `weekly <= 5%` before reset).

### Official REST, Web2API & Custom RPC

- **Official Gemini API**: Connects directly to `https://generativelanguage.googleapis.com` using `x-goog-api-key` and `temporaryChat: false`, discovering models via `GET /v1beta/models`.
- **Self-Hosted Web2API**: Defaults to `http://127.0.0.1:8080`, switching between `x-goog-api-key`, `Authorization: Bearer`, and custom header presets with optional ephemeral sessions.
- **Custom RPC & Catalog Fallbacks**: Customize `generationEndpoint`, `uploadEndpoint` (multipart upload parsing `id`, `attachmentId`, or `fileUri`), `deleteEndpoint` (with `{conversationId}` cleanup even on aborted turns), and `quotaEndpoint`. Model specs sync from `models.dev` with an `OpenRouter` fallback and a `1M` context / `64K` output baseline for unlisted `gemini-*` models.

---

## 🛡️ Privacy & Security Boundaries

> <img src="https://img.sqnori.com/stickers/Nori_plead.webp" width="58" align="left" alt="Nori cautious reminder" />
> <strong>Security Reminder</strong>: Zero OAuth client secrets ship inside this package. When sharing screenshots or filing bug reports, keep email masking enabled and never attach raw token or credential files from your endpoint directory.<br clear="left" />

- **No Bundled OAuth Credentials**: [resources/desktop-oauth.example.json](./resources/desktop-oauth.example.json) intentionally leaves `clientId` and `clientSecret` blank. Keys and OAuth token pools live in private endpoint-scoped files outside plaintext `config.json`.
- **Loopback-Only OAuth Callback & Teardown**: The temporary OAuth callback server binds strictly to `127.0.0.1` / `::1` without wildcard fallback; stopping or unloading the provider aborts pending logins and closes the loopback listener cleanly via `stop()`.
- **Cross-Origin Redirect Stripping & Secret Redaction**: `fetchWithRedirects()` strips `Authorization`, `x-goog-api-key`, `x-api-key`, `Proxy-Authorization`, and `Cookie` headers on cross-origin redirects, while `sanitizeUpstreamText()` masks `AIza...`, `sk-...`, tokens, and credential fragments before errors reach logs or UI.
- **Transparent Network Footprint**: Network calls go only to your configured provider/proxy host and optional public model catalog sources (`models.dev` / `OpenRouter`), with zero third-party analytics.

---

## 🧩 Cortico Contract, Tags & Philosophy

- **Layer Contract & Isolation**: Declares `cortico.kind = "provider"` and `cortico.api = 6` in [package.json](./package.json) alongside capabilities in [describe.json](./describe.json) (`protocols`, `auth`, `input`, and 5 `reasoningTiers`). Operates strictly within the Provider boundary—never reading or mutating `Memory`, `Persona`, or `World` data.
- **Declared Tags**:
  - `experimental`: Reflects active iteration across multi-account failover recovery, strict/routed selection, and tiered idle tailing.
  - `unofficial-api`: Disclosed because Robin desktop OAuth speaks to Google's consumer Robin endpoint, paired with optional Official `v1beta` REST and self-hosted RPC modes.
- **Philosophy in Practice**:
  - **Future-facing architecture**: Clean separation across `GatewayClient`, protocol shims, proxy/HTTP2 transport (`http.ts`), and catalog lookups (`catalog.ts`) avoids brittle per-model prompt/branch hacks.
  - **Minimal prior intervention**: Enforces hard safety and hang boundaries only (loopback OAuth bind, redirect credential stripping, explicit `strictModelRouting` checks, `45s` unclosed-tool hang cap), letting upstream and user choices lead.
  - **Honest epistemology**: `meters.native.robinRouting` and WebUI pills report actual observed attribution and route mismatches separately from requested modes, flag unconfirmed cuts as `incomplete`, and keep estimated Robin tokens distinct via `estimateRobinTokens`.

---

## ⚙️ Configuration

The WebUI saves changes to your endpoint configuration. For manual setup, see the [example](./resources/provider.example.json) and [configuration checklist](https://github.com/Unnori/cortico-provider-gemini-gateway/blob/main/CONFIG_CHECKLIST.md). Common `options` include:

| Option (`options.*`) | Default | Description |
| :--- | :--- | :--- |
| `protocol` | `'rpc'` (`robin` / `gemini` / `rpc` presets) | Protocol adapter for Robin gRPC, Gemini REST, or custom session RPC |
| `authMode` | `'auto'` | Auth strategy: `'auto'`, `'oauth'`, or `'api-key'` |
| `accountRouting` | `'failover'` | Multi-account selection: `'failover'`, `'round-robin'`, `'least-used'`, or `'least-used-5h'` |
| `proxyUrl` | Follows system proxy | Dedicated HTTP/mixed proxy port or URL (e.g. `7890`) |
| `robinSessionMode` | New: `fast` | `fast` / `compatible` / `native`; legacy `temporaryChat` governs migration only if omitted |
| `robinIdleMinutes` | `10` | 5–60 min (+5) |
| `robinPool` / `robinGzip` | `true` / `false` | HTTP/2 · gzip ≥ 16 KiB/frame |
| `maxConcurrency` | `1` (serial default) | Optional request concurrency cap (`1`–`3`, off by default); Official Gemini REST runs concurrently as stateless, while other modes only allow concurrency when `temporaryChat` is on and `robinStatefulSession` is off (otherwise strictly falls back to serial `1`) |
| `attachments` / `inputAudio` / `inputVideo` / `inputFiles` | Auto by protocol | Toggle images, audio, video and files under **Session & model settings**. Robin gRPC uses transport defaults for models without declarations and respects manual opt-outs. |
| `robinMaxAttachments` | `4` | Robin gRPC limit per request (1–10 files across all types, under **Session & model settings**). Native uploads have a 20 MiB total budget. Newer files take priority and are sent in their original order. Worlds set their own batch sizes. |
| `historyMedia` | `'auto'` | Historical media policy: `'auto'` (Official API keeps history with 18 MB safeguard; Web2API / RPC / Robin send latest turn only), `'latest'`, or `'all'` |
| `strictModelRouting` | `false` | Filter accounts by authorized catalog and hold output until matching completion attribution |
| `robinQuotaAutoFallback` | `false` | Allow Auto on confirmed exhaustion of all matching accounts outside strict mode. Accepting changed text does not grant this permission. |
| `acceptRoutedOutput` | `false` | Non-strict only: accept text on some known routing changes. Does not override paid model protection or authorize fallback. |
| `robinStatefulSession` | `true` | Reuse matching conversations; disable to send full context every turn |
| `robinQuotaTelemetry` | `false` | Robin only: privacy-safe local high-precision 5h / weekly quota delta snapshots (no secrets or prompts), powering the collapsible WebUI trajectory chart and mixed-tier turns breakdown |
| `robinIdleShadow` | `false` | Passive monotonic-clock logging of candidate idle cutoffs and late upstream frames |
| `robinTimeoutMs` | `180000` | Robin per-turn total generation budget in milliseconds (180s default); override it in provider config, or use the WebUI "Long-writing grace mode" to temporarily raise it to 600s |
| `robinFirstProgressTimeoutMs` / `robinTextIdleTimeoutMs` / `robinToolIdleTimeoutMs` / `robinEndTurnIdleTimeoutMs` / `robinOpenToolIdleTimeoutMs` | Mode-adaptive | Non-negative millisecond overrides for Robin first-progress and tiered idle tail timers (`0` disables) |
| `generationEndpoint` / `uploadEndpoint` / `deleteEndpoint` / `quotaEndpoint` | Auto by preset | Custom route templates supporting `{model}` and `{conversationId}` placeholders |
| `headers` / `secretHeaders` | `{}` | Plaintext custom headers and host environment variable secret header mappings |
| `modelsDevUrl` / `openRouterUrl` | Default public catalogs | Override URLs for 24h-cached model context and pricing metadata |

---

## 🧰 Docs, CLI & Local Verification

<details>
<summary>📋 Documentation index, command-line OAuth login, and local checks</summary>

- **Reference Docs & Examples**:
  - [Desktop OAuth](https://github.com/Unnori/cortico-provider-gemini-gateway/blob/main/docs/DESKTOP_OAUTH.md): Client schema and loopback flow details
  - [Gemini REST](https://github.com/Unnori/cortico-provider-gemini-gateway/blob/main/docs/GEMINI_REST.md): Gemini REST and custom RPC payload mapping
  - [resources/desktop-oauth.example.json](./resources/desktop-oauth.example.json) ｜ [resources/provider.example.json](./resources/provider.example.json) ｜ [CHANGELOG.md](./CHANGELOG.md)
- **Command-Line OAuth Login** (reads `HTTPS_PROXY` / `HTTP_PROXY` and system proxy settings; allow `localhost` loopback callbacks):
  ```sh
  pnpm login /path/to/deployment/providers/<endpoint-dir>
  ```
- **Build & Test Locally**:
  ```sh
  pnpm install
  pnpm verify   # Builds WebUI bundle + CSS, runs dual tsconfig checks, and executes vitest suite
  ```
- **Contributors**: Special thanks to [@rtmhjx](https://github.com/rtmhjx) and community contributors for stability, timeout guards, routing attribution, and tiered idle tailing PRs.

</details>

<!-- 1. Adaptive four-point star divider -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/divider?mode=dark" />
    <img src="https://readme.sqnori.com/svg/divider?mode=light" alt="divider" width="100%" />
  </picture>
</p>

<!-- 2. Unnori Cortico Extension Suite -->
<details>
<summary>✨ Unnori's Cortico Extension Suite</summary>

<!-- UNNORI-SUITE-EN:START -->
<p align="center">
  <a href="https://readme.sqnori.com/suite?lang=en&amp;from=cortico-provider-gemini-gateway">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/suite?current=cortico-provider-gemini-gateway&amp;mode=dark&amp;lang=en" />
      <img src="https://readme.sqnori.com/svg/suite?current=cortico-provider-gemini-gateway&amp;mode=light&amp;lang=en" alt="Unnori's Cortico Extension Suite (Live Directory)" width="100%" />
    </picture>
  </a>
</p>
<p align="center"><sub>Live cloud directory — click the card above to open clickable GitHub &amp; npm links at <a href="https://readme.sqnori.com/suite?lang=en&amp;from=cortico-provider-gemini-gateway">readme.sqnori.com/suite</a>.</sub></p>
<!-- UNNORI-SUITE-EN:END -->

</details>

<!-- 3. Bespoke dynamic note card (English &amp;lang=en) -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/note/@gemini-gateway?mode=dark&amp;lang=en" />
    <img src="https://readme.sqnori.com/note/@gemini-gateway?mode=light&amp;lang=en" alt="Studio Note" />
  </picture>
</p>

<!-- 4. Custom OC visit counter -->
<p align="center">
  <img src="https://counter.sqnori.com/@Unnori.cortico-provider-gemini-gateway?length=5&amp;height=112&amp;gap=2&amp;hd=1" alt="Visits" />
</p>

<!-- 5. Collapsible tip jar -->
<!-- UNNORI-TIP-EN:START -->
<details>
<summary>☕ Buy the Little Fox a Milk Tea (Afdian, WeChat Tip &amp; Credits)</summary>

<p align="center">
  <em>"Support with a tip if you can, or just stop by and say hi—no pressure at all, wishing you good health!"</em><br/>
  <strong>Recommended for international users — Afdian:</strong> <a href="https://ifdian.net/a/nori-studio">ifdian.net/a/nori-studio</a> (supports custom amounts &amp; messages; ~6% platform fee, whereas WeChat Pay below has <strong>0% fee</strong>).
</p>

<p align="center">
  <img src="https://img.sqnori.com/2026/11/d2f19471e015c047bdeaf020ac6a3ea8.jpg" width="210" alt="WeChat Tip QR Code" />
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="https://img.sqnori.com/stickers/Nori_love.webp" width="196" alt="Nori Love Sticker (Artist: MihuaShi @十一飒)" />
</p>

<p align="center">
  <strong>WeChat Pay (0% platform fee, straight to personal wallet):</strong> supports custom amounts, <strong>anonymous tips</strong>, and optional messages.<br/>
  Want to be in the credits? Leave your preferred display name in the message — otherwise I'll keep you anonymous to respect your privacy.
</p>

<p align="center">
  <a href="https://readme.sqnori.com/sponsor?lang=en&amp;from=cortico-provider-gemini-gateway">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/credits?mode=dark&amp;lang=en" />
      <img src="https://readme.sqnori.com/svg/credits?mode=light&amp;lang=en" alt="Supporters &amp; Credits (Latest Only)" />
    </picture>
  </a>
</p>
<p align="center"><sub>Standalone sponsor &amp; full credits page: <a href="https://readme.sqnori.com/sponsor?lang=en&amp;from=cortico-provider-gemini-gateway">readme.sqnori.com/sponsor</a></sub></p>

<p align="center">
  <sub>
    Sticker artist: MihuaShi <a href="https://www.mihuashi.com/profiles/368212">@十一飒</a> | Commissioner: @云纪 (Nori)<br/>
    Free for personal chat stickers; <strong>no AI training/generation, no claiming as your own OC, and no commercial use</strong>. See <a href="https://img.sqnori.com/stickers/LICENSE">stickers/LICENSE</a> &amp; <a href="./ASSETS_LICENSE.md">ASSETS_LICENSE.md</a>.
  </sub>
</p>

</details>
<!-- UNNORI-TIP-EN:END -->

<!-- 6. Thank-you line + English Studio Crest -->
<p align="center">
  <img src="https://img.sqnori.com/stickers/Nori_sparkle.webp" width="56" align="middle" alt="Nori Sparkle" />
  &nbsp;If this extension helped you out, a Star or a quick note makes all three of us super happy!
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://readme.sqnori.com/svg/crest?mode=dark&amp;lang=en" />
    <img src="https://readme.sqnori.com/svg/crest?mode=light&amp;lang=en" alt="Made with love by Nori, Yuni &amp; Gemini" />
  </picture>
</p>

<p align="center">
  <sub>
    Nori commissioned the stickers (<code>Nori_*.webp</code>) from MihuaShi artist <a href="https://www.mihuashi.com/profiles/368212">@十一飒</a> (see <a href="https://img.sqnori.com/stickers/LICENSE">sticker license</a>). The bundled hand-drawn icons use the <a href="./assets/icons/nori/LICENSE.txt">Sakura Night Letters Icon License</a>. Other decorative images are AI-assisted, including fan-art adaptations. See <a href="./ASSETS_LICENSE.md">ASSETS_LICENSE.md</a>.
  </sub>
</p>
