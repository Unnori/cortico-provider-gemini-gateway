import type { WebUiClientBundle, WebUiPanel, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { AccountRoutingMode, AuthMode } from '../options.ts';
import type { AccountQuotaSnapshot, QuotaBarMode, QuotaSnapshot, QuotaWindow } from '../quota.ts';
import type { QuotaHistoryPeriod, QuotaHistoryResponse } from '../quota-history.ts';
import { maskEmail } from '../redact.ts';
import { robinTierContextHint } from '../robin-tier.ts';
import type { GatewayProtocol } from '../shim.ts';
import { svgIcon } from './icons.ts';
import { modelSettingsPanel } from './model-panel.ts';
import { broadcastPanelSync, subscribePanelSync, type PanelSyncEvent } from './panel-sync.ts';
import { createQuotaHistoryView } from './quota-chart.ts';
import type {
  AuthAccountItem,
  AuthPanelStatus,
  CustomRoutesState,
  GatewayPanelState,
  GatewayTestResult,
  QuotaAccountLabels,
} from '../webui-server.ts';
import './style.css';

const isZh = (ctx: WebUiPanelContext) => ctx.language === 'zh' || ctx.language === 'zh-Hant';

function isPageHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true;
}

function onWindowActivate(callback: () => void, signal: AbortSignal, minGapMs = 5_000): void {
  let lastRun = 0;
  const trigger = () => {
    if (signal.aborted || isPageHidden()) return;
    const now = Date.now();
    if (now - lastRun < minGapMs) return;
    lastRun = now;
    callback();
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', trigger, { signal });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', trigger, { signal });
  }
}

function setPanelTitle(root: HTMLElement, title: string): void {
  const heading = root.closest('details.connection-section')?.querySelector(':scope > summary h3');
  if (heading && heading.textContent !== title) {
    heading.textContent = title;
  }
}

function isQuotaRouting(routing: AccountRoutingMode): routing is 'least-used' | 'least-used-5h' {
  return routing === 'least-used' || routing === 'least-used-5h';
}

function sortByQuotaPriority<T>(
  items: readonly T[],
  info: (item: T) => { cooled: boolean; cooldownUntil?: number; fiveHourRemaining?: number; weeklyRemaining?: number },
  mode: 'least-used' | 'least-used-5h',
): T[] {
  return [...items].sort((a, b) => {
    const ia = info(a);
    const ib = info(b);
    if (ia.cooled !== ib.cooled) return ia.cooled ? 1 : -1;
    if (ia.cooled && ib.cooled) return (ia.cooldownUntil ?? 0) - (ib.cooldownUntil ?? 0);
    if (mode === 'least-used-5h') {
      const exhA = ia.weeklyRemaining !== undefined && ia.weeklyRemaining <= 5;
      const exhB = ib.weeklyRemaining !== undefined && ib.weeklyRemaining <= 5;
      if (exhA !== exhB) return exhA ? 1 : -1;
      const fiveA = ia.fiveHourRemaining ?? ia.weeklyRemaining ?? 50;
      const fiveB = ib.fiveHourRemaining ?? ib.weeklyRemaining ?? 50;
      if (fiveA !== fiveB) return fiveB - fiveA;
      const weekA = ia.weeklyRemaining ?? 50;
      const weekB = ib.weeklyRemaining ?? 50;
      return weekB - weekA;
    }
    const exhA = ia.fiveHourRemaining !== undefined && ia.fiveHourRemaining <= 5;
    const exhB = ib.fiveHourRemaining !== undefined && ib.fiveHourRemaining <= 5;
    if (exhA !== exhB) return exhA ? 1 : -1;
    const weekA = ia.weeklyRemaining ?? ia.fiveHourRemaining ?? 50;
    const weekB = ib.weeklyRemaining ?? ib.fiveHourRemaining ?? 50;
    if (weekA !== weekB) return weekB - weekA;
    const fiveA = ia.fiveHourRemaining ?? 50;
    const fiveB = ib.fiveHourRemaining ?? 50;
    return fiveB - fiveA;
  });
}

function safeExternalUrl(raw: string): string {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Invalid authorization URL');
  }
  return url.href;
}

function formatDuration(ms: number, zh: boolean): string {
  if (ms <= 0) return zh ? '即将重置' : 'resetting soon';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return zh ? `${mins} 分钟后重置` : `resets in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return zh ? `${hours} 小时 ${mins % 60} 分钟后重置` : `resets in ${hours}h ${mins % 60}m`;
  const days = Math.floor(hours / 24);
  return zh ? `${days} 天 ${hours % 24} 小时后重置` : `resets in ${days}d ${hours % 24}h`;
}

function formatShortExpiry(expiresAt: number | undefined, zh: boolean): string {
  if (!expiresAt) return '—';
  const diff = expiresAt - Date.now();
  if (diff <= 0) return zh ? '令牌待自动续期' : 'Token auto-refreshes';
  const mins = Math.max(1, Math.round(diff / 60_000));
  return zh ? `令牌约 ${mins} 分钟后续期` : `Token ~${mins}m left`;
}

function formatCooldownLeft(until: number | undefined, zh: boolean): string {
  if (!until) return '';
  const diff = until - Date.now();
  if (diff <= 0) return '';
  const mins = Math.max(1, Math.ceil(diff / 60_000));
  return zh ? `冷却 ${mins}m` : `cooldown ${mins}m`;
}

function accountDisplayName(id: string, email: string | undefined, zh: boolean, masked = true): string {
  if (email) return masked ? (maskEmail(email) ?? email) : email;
  const suffix = id.replace(/^acct_/, '').slice(0, 6);
  return zh ? `Google 账号 (${suffix})` : `Account (${suffix})`;
}

const authPanel: WebUiPanel = {
  async mount(ctx) {
    const { ui, root, signal } = ctx;
    const zh = isZh(ctx);
    const t = (cn: string, en: string) => (zh ? cn : en);
    const name = ctx.scope.instance;
    if (!name) {
      root.append(ui.placeholder(t('请先新建或选择一个网关连接。', 'Select or create a gateway connection first.')));
      return;
    }

    root.classList.add('ggw-panel');
    const headerRow = ui.rowbar();
    const pill = ui.pill(t('检查中…', 'Checking…'), 'plain');
    const toggleMaskBtn = ui.button(t('显示邮箱', 'Show emails'), {
      size: 'sm',
      onClick: () => void run(async () => {
        const nextMasked = !(state?.emailsMasked ?? true);
        state = await invoke<AuthPanelStatus>('set-mask', { masked: nextMasked });
        broadcastPanelSync({ kind: 'mask', instanceName: name, source: 'auth' });
      }),
    });
    toggleMaskBtn.hidden = true;
    const refreshQuotasBtn = ui.button(t('刷新额度', 'Refresh quotas'), {
      size: 'sm',
      onClick: () => void run(async () => {
        state = await invoke<AuthPanelStatus>('refresh-quotas');
        broadcastPanelSync({ kind: 'quota', instanceName: name, source: 'auth' });
        message.textContent = t('已更新账号周额度与 5h 余量。', 'Updated weekly and 5h quotas for all accounts.');
      }),
    });
    refreshQuotasBtn.hidden = true;
    headerRow.append(pill, toggleMaskBtn, refreshQuotasBtn);

    const actions = ui.rowbar();
    const loginBtn = ui.button(t('打开浏览器认证', 'Sign in with Browser'), {
      variant: 'primary',
      onClick: () => void beginLogin({ forceAccountSelect: Boolean(state?.accounts.length) }),
    });
    const viewTermsBtn = ui.button(t('查看服务条款', 'View Terms'), {
      onClick: () => {
        const url = 'https://policies.google.com/terms';
        try {
          window.open(url, '_blank', 'noopener,noreferrer');
        } catch {
          // Link below remains clickable as fallback.
        }
      },
    });
    const cancelBtn = ui.button(t('取消等待', 'Cancel'), {
      onClick: () => void run(async () => {
        state = await invoke<AuthPanelStatus>('cancel-login');
        authLink.hidden = true;
        copyRow.hidden = true;
      }),
    });
    const clearAllBtn = ui.button(t('清空全部账号', 'Sign out all'), {
      variant: 'danger',
      onClick: () => void run(async () => {
        state = await invoke<AuthPanelStatus>('logout');
        authLink.hidden = true;
        copyRow.hidden = true;
        message.textContent = t('已清除全部本地 OAuth 账号凭证。', 'Cleared all local OAuth tokens.');
        await ctx.refresh();
      }),
    });
    actions.append(loginBtn, viewTermsBtn, cancelBtn, clearAllBtn);

    const routingSelect = ui.select({
      options: [
        { value: 'failover', label: t('主备故障转移（优先主用号）', 'Failover (primary first)') },
        { value: 'round-robin', label: t('轮询均衡（健康账号轮流）', 'Round-robin (rotate healthy)') },
        { value: 'least-used', label: t('周额度余量优先', 'Highest weekly quota first') },
        { value: 'least-used-5h', label: t('5 小时窗口余量优先', 'Highest 5-hour quota first') },
      ],
      onChange: value => {
        // Capture selected value BEFORE run() invokes paint() so it is never reset to stale state.
        const routing = value as AccountRoutingMode;
        void run(async () => {
          state = await invoke<AuthPanelStatus>('set-routing', { routing });
          broadcastPanelSync({ kind: 'routing', instanceName: name, routing });
          const needsQuotaFetch = routing !== 'failover'
            && state.signedIn
            && state.accounts.some(a => a.weeklyRemaining === undefined || a.fiveHourRemaining === undefined);
          if (needsQuotaFetch) {
            state = await invoke<AuthPanelStatus>('refresh-quotas');
            broadcastPanelSync({ kind: 'quota', instanceName: name, source: 'auth' });
          }
          message.textContent = t(
            '已切换多账号调度策略（请点击页面底部「保存」生效）。',
            'Updated multi-account routing strategy. Click Save below to persist.',
          );
        });
      },
    });
    const routingField = ui.field(t('多账号调度策略', 'Account routing'), routingSelect);
    routingField.hidden = true;
    const routingHint = ui.h('div', 'ggw-routing-hint');
    routingHint.hidden = true;

    const pendingNote = ui.h('div', 'sh-desc');
    pendingNote.hidden = true;

    let currentCopyUrl = '';
    const setCopyUrl = (u: string) => { currentCopyUrl = u; };
    const authLink = ui.h('a', 'ggw-link', t('点击打开浏览器授权页', 'Open authorization page'));
    authLink.target = '_blank';
    authLink.rel = 'noopener noreferrer';
    authLink.hidden = true;
    const copyRow = ui.rowbar();
    copyRow.hidden = true;
    copyRow.append(
      authLink,
      ui.copyButton(() => currentCopyUrl, { label: t('复制授权链接', 'Copy URL') }),
    );

    const manualBox = ui.h('div', 'ggw-manual');
    manualBox.hidden = true;
    const manualInput = ui.input({
      placeholder: 'http://localhost:PORT/?code=...&state=...',
      cls: 'mono',
    });
    const manualBtn = ui.button(t('提交回调地址', 'Submit callback URL'), {
      size: 'sm',
      onClick: () => void run(async () => {
        state = await invoke<AuthPanelStatus>('complete-login', { redirectUrl: manualInput.value });
        manualInput.value = '';
        authLink.hidden = true;
        copyRow.hidden = true;
        message.textContent = t('认证完成并已本地保存，可直接测试连接或对话调用。', 'Authenticated and saved locally; ready to call.');
        await ctx.refresh();
      }),
    });
    const manualRow = ui.rowbar();
    manualRow.append(manualInput, manualBtn);
    manualBox.append(
      ui.h('div', 'sh-desc', t('若浏览器在其他设备或回环回调被拦截，可将授权后地址栏的完整回调 URL 粘贴到此处：', 'If browser callback cannot reach localhost directly, paste the redirected callback URL here:')),
      manualRow,
    );

    const accountsBox = ui.h('div', 'ggw-account-list');
    const infoBox = ui.h('div');

    const termsHint = ui.h('div', 'sh-desc');
    const termsLink = ui.h('a', 'ggw-link', t('Google 服务条款 (policies.google.com/terms)', 'Google Terms of Service'));
    termsLink.href = 'https://policies.google.com/terms';
    termsLink.target = '_blank';
    termsLink.rel = 'noopener noreferrer';
    termsHint.append(
      t('首次通过 Robin 桌面接口调用时，若某个账号提示接受服务条款，可先点击「查看服务条款」（或访问 ', 'If Google requests ToS confirmation on first Robin call for an account, click "View Terms" (or open '),
      termsLink,
      t('），确认无误后再点击该账号卡片上的「同意条款」。', ') and then click "Accept Terms" on that account card.'),
    );
    termsHint.hidden = true;

    const message = ui.msgline();

    const cfgDetails = ui.h('details', 'ggw-details');
    cfgDetails.append(ui.h('summary', '', t('OAuth 客户端配置 (desktop-oauth.json)', 'OAuth client configuration (desktop-oauth.json)')));
    const cfgHint = ui.h('div', 'sh-desc');
    const cfgTextarea = ui.textarea({ rows: 10, cls: 'mono' });
    const cfgActions = ui.rowbar();
    const saveCfgBtn = ui.button(t('保存 OAuth 配置', 'Save OAuth config'), {
      size: 'sm',
      variant: 'primary',
      onClick: () => void run(async () => {
        state = await invoke<AuthPanelStatus>('save-oauth-config', { json: cfgTextarea.value });
        await loadOAuthConfig();
        if (state.configured) cfgDetails.open = false;
        message.textContent = t(
          'OAuth 客户端配置已保存到本地，现在可以点击上方「打开浏览器认证」。',
          'OAuth configuration saved locally. You can now click Sign in with Browser above.',
        );
      }),
    });
    const copyCfgBtn = ui.copyButton(() => cfgTextarea.value, {
      label: t('复制当前配置', 'Copy config'),
    });
    const resetCfgBtn = ui.button(t('清空已保存配置', 'Clear saved config'), {
      size: 'sm',
      onClick: () => void run(async () => {
        state = await invoke<AuthPanelStatus>('reset-oauth-config');
        await loadOAuthConfig();
        message.textContent = state.configured
          ? t('已恢复默认 OAuth 配置。', 'Reset to default OAuth configuration.')
          : t('已清空本地 OAuth 配置，请填入有效 JSON 后重新保存。', 'Cleared saved OAuth config. Paste a valid JSON below and save.');
      }),
    });
    cfgActions.append(saveCfgBtn, copyCfgBtn, resetCfgBtn);
    cfgDetails.append(cfgHint, infoBox, cfgTextarea, cfgActions);

    let cfgLoaded = false;
    let autoOpenedCfg = false;
    async function loadOAuthConfig() {
      const cfg = await invoke<{ text: string; custom: boolean }>('oauth-config');
      if (signal.aborted) return;
      cfgTextarea.value = cfg.text;
      cfgHint.textContent = cfg.custom
        ? t(
          '当前使用此端点本地保存的 desktop-oauth.json，可按需编辑或复制备份。',
          'Using local desktop-oauth.json saved for this endpoint.',
        )
        : t(
          '本扩展不内置 OAuth 凭据，请粘贴 desktop-oauth.json 并保存；或切换第一步至「官方 Gemini API」。',
          'No OAuth credentials are bundled. Paste your desktop-oauth.json and save, or use Official Gemini API.',
        );
      cfgLoaded = true;
    }
    cfgDetails.addEventListener('toggle', () => {
      if (cfgDetails.open && !cfgLoaded) void loadOAuthConfig().catch(err => {
        message.textContent = String(err);
        message.classList.add('bad');
      });
    }, { signal });

    const oauthSection = ui.h('div', 'ggw-section');
    oauthSection.append(actions, routingField, routingHint, pendingNote, copyRow, manualBox, accountsBox, termsHint, cfgDetails);

    // API Key configuration section (shown automatically in Web2API Gemini / Custom RPC api-key modes)
    const apiKeySection = ui.h('div', 'ggw-section');
    apiKeySection.hidden = true;
    const apiKeyDesc = ui.h('div', 'sh-desc');
    const apiKeyInput = ui.input({
      type: 'password',
      cls: 'mono',
      placeholder: t('粘贴 API Key（如 AIzaSy... 或 sk-...）', 'Paste API Key (e.g. AIzaSy... or sk-...)'),
    });
    const apiKeyField = ui.field(t('API Key', 'API Key'), apiKeyInput);

    const headerPresetSelect = ui.select({
      options: [
        { value: 'goog', label: t('x-goog-api-key（Gemini 默认）', 'x-goog-api-key (Gemini default)') },
        { value: 'bearer', label: t('Authorization: Bearer（通用代理）', 'Authorization: Bearer (Proxy)') },
        { value: 'custom', label: t('自定义请求头与前缀', 'Custom header & prefix') },
      ],
      onChange: value => {
        if (value === 'goog') {
          credHeaderInput.value = 'x-goog-api-key';
          credPrefixInput.value = '';
        } else if (value === 'bearer') {
          credHeaderInput.value = 'Authorization';
          credPrefixInput.value = 'Bearer ';
        }
        customCredGrid.hidden = value !== 'custom' && state?.protocol !== 'rpc';
      },
    });
    const headerPresetField = ui.field(t('密钥请求头格式', 'Credential header'), headerPresetSelect);

    const credHeaderInput = ui.input({ cls: 'mono', placeholder: 'x-goog-api-key' });
    const credPrefixInput = ui.input({ cls: 'mono', placeholder: 'Bearer ' });
    const customCredGrid = ui.h('div', 'ggw-two-col');
    customCredGrid.append(
      ui.field(t('请求头名称', 'Header name'), credHeaderInput),
      ui.field(t('密钥前缀', 'Key prefix'), credPrefixInput),
    );
    customCredGrid.hidden = true;

    const apiKeyActions = ui.rowbar();
    const saveApiKeyBtn = ui.button(t('保存 API Key', 'Save API Key'), {
      size: 'sm',
      variant: 'primary',
      onClick: () => void run(async () => {
        const typedKey = apiKeyInput.value.trim();
        if (!typedKey && !state?.apiKeyConfigured && !secretVarInput.value.trim()) {
          throw new Error(t('请先输入 API Key 或填写环境变量名。', 'Enter an API Key or .env variable name first.'));
        }
        state = await invoke<AuthPanelStatus>('save-api-key', {
          ...(typedKey ? { apiKey: typedKey } : {}),
          credentialHeader: credHeaderInput.value,
          credentialPrefix: credPrefixInput.value,
          secretVar: secretVarInput.value,
        });
        apiKeyInput.value = '';
        message.textContent = typedKey
          ? t('API Key 已本地保存（请点击页面底部「保存」以同步端点配置）。', 'API Key saved locally. Click Save below to persist endpoint options.')
          : t('鉴权请求头设置已同步（请点击页面底部「保存」生效）。', 'Credential header options synced. Click Save below to persist.');
        await ctx.refresh();
      }),
    });
    const clearApiKeyBtn = ui.button(t('清除本地密钥', 'Clear saved key'), {
      size: 'sm',
      variant: 'danger',
      onClick: () => void run(async () => {
        state = await invoke<AuthPanelStatus>('clear-api-key');
        apiKeyInput.value = '';
        message.textContent = t('已清除本地保存的 API Key（请点击页面底部「保存」生效）。', 'Cleared saved API Key. Click Save below to persist.');
        await ctx.refresh();
      }),
    });
    clearApiKeyBtn.hidden = true;
    apiKeyActions.append(saveApiKeyBtn, clearApiKeyBtn);

    const envDetails = ui.h('details', 'ggw-details');
    envDetails.append(ui.h('summary', '', t('改用 .env 环境变量', 'Use .env secret variable')));
    const secretVarInput = ui.input({ cls: 'mono', placeholder: 'GEMINI_API_KEY' });
    envDetails.append(
      ui.h('div', 'sh-desc', t('可选：由端点目录 .env 文件提供密钥；上方直接保存的 API Key 优先。', 'Optional: read the key from the endpoint .env file; a directly saved key takes precedence.')),
      ui.field(t('环境变量名', 'Env variable'), secretVarInput),
    );

    apiKeySection.append(apiKeyDesc, apiKeyField, headerPresetField, customCredGrid, apiKeyActions, envDetails);

    root.append(headerRow, oauthSection, apiKeySection, message);

    let state: AuthPanelStatus | undefined;
    let working = false;
    let polling = false;
    let wasSignedIn = false;
    let wasPending = false;
    let wasAccountCount = 0;
    let accountsFingerprint = '';
    let lastApiKeyFormKey = '';

    async function invoke<T = unknown>(method: string, values: Record<string, unknown> = {}): Promise<T> {
      return ctx.invoke<T>(method, [{ name, ...values }]);
    }

    async function beginLogin(opts: { targetAccountId?: string; forceAccountSelect?: boolean } = {}) {
      await run(async () => {
        const res = await invoke<{ url: string; redirectUri: string; status: AuthPanelStatus }>('login', opts);
        if (signal.aborted) return;
        state = res.status;
        const safeUrl = safeExternalUrl(res.url);
        authLink.href = safeUrl;
        authLink.hidden = false;
        setCopyUrl(safeUrl);
        copyRow.hidden = false;
        if (opts.targetAccountId) {
          message.textContent = t(
            '已请求打开浏览器重新认证该账号；若未自动弹出，可点击下方链接或复制地址打开。',
            'Opening your browser to re-authenticate this account. Use the link or copy button below if needed.',
          );
        } else if (opts.forceAccountSelect) {
          message.textContent = t(
            '已请求打开浏览器添加新账号，请在 Google 页面选择要新增的账号；若未自动弹出，可点击下方链接。',
            'Opening your browser to add another account. Pick the account to add in Google sign-in.',
          );
        } else {
          message.textContent = t(
            '已请求打开系统浏览器，请完成授权；若未自动弹出，可点击下方链接或复制地址打开。',
            'Opening your browser for authorization. If nothing opened, use the link or copy button below.',
          );
        }
        try {
          window.open(safeUrl, '_blank', 'noopener,noreferrer');
        } catch {
          // Link + copy button remain visible as fallback.
        }
      });
    }

    function renderInlineAccountQuota(acct: AuthAccountItem, routing: AccountRoutingMode, barMode: QuotaBarMode): HTMLElement {
      const box = ui.h('div', 'ggw-acct-quota');
      const head = ui.h('div', 'ggw-acct-quota-head');
      const isFiveHourPriority = routing === 'least-used-5h';
      const primaryRemainingRaw = isFiveHourPriority ? acct.fiveHourRemaining : acct.weeklyRemaining;
      const secondaryRemainingRaw = isFiveHourPriority ? acct.weeklyRemaining : acct.fiveHourRemaining;
      const primaryResetAt = isFiveHourPriority ? acct.fiveHourResetsAt : acct.weeklyResetsAt;
      const lbl = ui.h(
        'span',
        'ggw-qbar-lbl',
        isFiveHourPriority
          ? t('5 小时额度', '5-hour quota')
          : t('每周额度', 'Weekly quota'),
      );
      if (primaryRemainingRaw === undefined) {
        const val = ui.h('span', 'ggw-acct-quota-sub', t('未加载，点击上方「刷新额度」', 'Not loaded'));
        head.append(lbl, val);
        box.append(head);
        return box;
      }
      const remaining = Math.min(Math.max(primaryRemainingRaw, 0), 100);
      const used = Math.round((100 - remaining) * 10) / 10;
      const showRemaining = barMode !== 'used';
      const tone = remaining <= 10 ? 'bad' : remaining <= 25 ? 'warn' : '';
      const displayPercent = showRemaining ? remaining : used;
      const val = ui.h(
        'span',
        tone ? `ggw-acct-quota-main ${tone}` : 'ggw-acct-quota-main',
        showRemaining ? t(`剩余 ${remaining}%`, `${remaining}% left`) : t(`已用 ${used}%`, `${used}% used`),
      );
      head.append(lbl, val);

      const track = ui.h('div', 'ggw-qbar-track');
      const fill = ui.h('div', tone ? `ggw-qbar-fill ${tone}` : 'ggw-qbar-fill');
      fill.style.width = `${displayPercent}%`;
      track.append(fill);

      const subParts: string[] = [
        showRemaining ? t(`已用 ${used}%`, `${used}% used`) : t(`剩余 ${remaining}%`, `${remaining}% left`),
      ];
      if (secondaryRemainingRaw !== undefined) {
        const secRemaining = Math.min(Math.max(secondaryRemainingRaw, 0), 100);
        const secUsed = Math.round((100 - secRemaining) * 10) / 10;
        subParts.push(
          isFiveHourPriority
            ? (showRemaining ? t(`周余 ${secRemaining}%`, `wk ${secRemaining}% left`) : t(`周用 ${secUsed}%`, `wk ${secUsed}% used`))
            : (showRemaining ? t(`5h 余 ${secRemaining}%`, `5h ${secRemaining}% left`) : t(`5h 用 ${secUsed}%`, `5h ${secUsed}% used`)),
        );
      }
      if (primaryResetAt) {
        const resetMs = Date.parse(primaryResetAt) - Date.now();
        if (Number.isFinite(resetMs)) subParts.push(formatDuration(resetMs, zh));
      }
      const sub = ui.h('div', 'ggw-acct-quota-sub', subParts.join(' · '));
      box.append(head, track, sub);
      return box;
    }

    function renderAccountCard(
      acct: AuthAccountItem,
      protocol: AuthPanelStatus['protocol'],
      masked: boolean,
      routing: AccountRoutingMode,
      barMode: QuotaBarMode,
      index: number,
      totalCount: number,
      isTopPriority: boolean,
    ): HTMLElement {
      const showRemaining = barMode !== 'used';
      const multi = totalCount > 1;
      const highlight = multi && (routing === 'failover' ? acct.isPrimary : (isQuotaRouting(routing) && isTopPriority));
      const card = ui.h('div', highlight ? 'ggw-account-card is-primary' : 'ggw-account-card');

      const head = ui.h('div', 'ggw-account-head');
      const ident = ui.h('div', 'ggw-account-ident');
      const display = accountDisplayName(acct.id, acct.email, zh, masked);
      const emailEl = ui.h('span', 'ggw-account-email', display);
      emailEl.title = display;
      ident.append(emailEl);

      const leftTags = ui.h('span', 'ggw-tags');
      if (multi) {
        if (routing === 'failover') {
          leftTags.append(
            acct.isPrimary
              ? ui.h('span', 'ggw-tag primary', t('主用', 'Primary'))
              : ui.h('span', 'ggw-tag', t('备用', 'Backup')),
          );
        } else if (routing === 'round-robin') {
          leftTags.append(ui.h('span', 'ggw-tag', t(`轮询 #${index + 1}`, `Pool #${index + 1}`)));
        } else if (isTopPriority) {
          leftTags.append(ui.h('span', 'ggw-tag primary', t('当前优先', 'Next up')));
        } else {
          leftTags.append(ui.h('span', 'ggw-tag', t(`#${index + 1}`, `#${index + 1}`)));
        }
      }
      if (acct.plan) {
        leftTags.append(ui.h('span', 'ggw-tag plan', acct.plan));
      }
      if (leftTags.children.length) ident.append(leftTags);

      const rightTags = ui.h('span', 'ggw-tags');
      if (protocol === 'robin') {
        if (acct.termsStatus === 'required') {
          const tosTag = ui.h('span', 'ggw-tag bad is-dot', t('未同意条款', 'Terms required'));
          tosTag.title = t('调用时返回未同意服务条款，请点击「同意条款」完成确认', 'Upstream reported Terms of Service not accepted yet; click Accept Terms');
          rightTags.append(tosTag);
        } else if (acct.termsStatus === 'pending') {
          const tosTag = ui.h('span', 'ggw-tag warn is-dot', t('待同意条款', 'Terms pending'));
          tosTag.title = t('新导入账号，建议点击「同意条款」确认服务条款（或首次成功调用后自动标记已同意）', 'Newly added account; click Accept Terms or confirm automatically on first successful call');
          rightTags.append(tosTag);
        }
      }
      const cdText = formatCooldownLeft(acct.cooldownUntil, zh);
      if (acct.authInvalid) {
        const invTag = ui.h('span', 'ggw-tag bad is-dot', t('需重新认证', 'Re-auth required'));
        invTag.title = acct.authInvalidReason || t('OAuth 令牌已失效，已自动暂停调度，请重新认证或移除此账号', 'OAuth token expired/revoked; suspended from routing until re-authenticated');
        rightTags.append(invTag);
      } else if (cdText) {
        const cdTag = ui.h('span', 'ggw-tag warn is-dot', cdText);
        if (acct.cooldownReason) cdTag.title = acct.cooldownReason;
        rightTags.append(cdTag);
      }
      head.append(ident);
      if (rightTags.children.length) head.append(rightTags);

      const meta = ui.h('div', 'ggw-account-meta');
      meta.append(ui.h('span', '', formatShortExpiry(acct.expiresAt, zh)));
      if (routing === 'failover') {
        if (acct.weeklyRemaining !== undefined) {
          const weeklyRem = Math.min(Math.max(acct.weeklyRemaining, 0), 100);
          const weeklyUsed = Math.round((100 - weeklyRem) * 10) / 10;
          meta.append(ui.h(
            'span',
            'mono',
            showRemaining ? t(`周剩余 ${weeklyRem}%`, `Weekly left ${weeklyRem}%`) : t(`周已用 ${weeklyUsed}%`, `Weekly used ${weeklyUsed}%`),
          ));
        }
        if (acct.fiveHourRemaining !== undefined) {
          const fiveRem = Math.min(Math.max(acct.fiveHourRemaining, 0), 100);
          const fiveUsed = Math.round((100 - fiveRem) * 10) / 10;
          meta.append(ui.h(
            'span',
            'mono',
            showRemaining ? t(`5h 剩余 ${fiveRem}%`, `5h left ${fiveRem}%`) : t(`5h 已用 ${fiveUsed}%`, `5h used ${fiveUsed}%`),
          ));
        }
      }

      const cardActions = ui.h('div', 'ggw-account-actions');
      if (routing === 'failover' && !acct.isPrimary) {
        const setPrimaryBtn = ui.button(t('设为主用', 'Set primary'), {
          size: 'sm',
          variant: 'primary',
          onClick: () => void run(async () => {
            state = await invoke<AuthPanelStatus>('set-primary', { accountId: acct.id });
            message.textContent = state.saved
              ? t(`已将 ${display} 设为主用账号。`, `Set ${display} as primary account.`)
              : t(
                `已将 ${display} 设为主用账号（如刚切换过调度策略，请记得点击页面底部「保存」生效）。`,
                `Set ${display} as primary account (click Save below if you also changed the routing strategy).`,
              );
            await ctx.refresh();
          }),
        });
        setPrimaryBtn.disabled = working;
        cardActions.append(setPrimaryBtn);
      }
      if (protocol === 'robin' && acct.termsStatus !== 'accepted') {
        const termsBtn = ui.button(t('同意条款', 'Accept Terms'), {
          size: 'sm',
          ...(acct.termsStatus === 'required' ? { variant: 'primary' as const } : {}),
          onClick: () => void run(async () => {
            const res = await invoke<{ accepted: boolean; version: number; acceptedAt: string; status: AuthPanelStatus }>(
              'accept-terms',
              { accountId: acct.id },
            );
            if (signal.aborted) return;
            state = res.status;
            message.textContent = t(
              `已为 ${display} 确认 Gemini 服务条款（版本 v${res.version}）。`,
              `Confirmed Gemini Terms of Service (v${res.version}) for ${display}.`,
            );
          }),
        });
        termsBtn.disabled = working;
        cardActions.append(termsBtn);
      }
      const reauthBtn = ui.button(t('重新认证', 'Re-auth'), {
        size: 'sm',
        ...(acct.authInvalid ? { variant: 'primary' as const } : {}),
        onClick: () => void beginLogin({ targetAccountId: acct.id, forceAccountSelect: true }),
      });
      reauthBtn.disabled = working || !state?.configured;
      const removeBtn = ui.button(t('移除', 'Remove'), {
        size: 'sm',
        variant: 'danger',
        onClick: () => void run(async () => {
          state = await invoke<AuthPanelStatus>('logout', { accountId: acct.id });
          message.textContent = t(`已移除账号 ${display}。`, `Removed account ${display}.`);
          await ctx.refresh();
        }),
      });
      removeBtn.disabled = working;
      cardActions.append(reauthBtn, removeBtn);

      card.append(head);
      if (routing !== 'failover') {
        card.append(renderInlineAccountQuota(acct, routing, barMode));
      }
      card.append(meta);
      const tierHint = protocol === 'robin' ? robinTierContextHint(acct.plan) : undefined;
      if (tierHint) {
        card.append(ui.h('div', 'ggw-tier-inline', t(
          `${tierHint.planLabel} 层级上下文上限 ${tierHint.limitLabel}（${tierHint.recommendedTokens} tokens），请按需调整下方窗口设置。`,
          `${tierHint.planLabel} tier context limit: ${tierHint.limitLabel} (${tierHint.recommendedTokens} tokens).`,
        )));
      }
      if (acct.authInvalidReason || acct.cooldownReason || acct.lastError) {
        const errText = acct.authInvalid
          ? t(
              `认证已失效并已暂停调度（请重新认证或移除）：${acct.authInvalidReason || acct.lastError || ''}`,
              `Auth invalid (suspended from routing; re-auth or remove): ${acct.authInvalidReason || acct.lastError || ''}`,
            )
          : (acct.cooldownReason || acct.lastError || '');
        card.append(ui.h('div', 'ggw-account-err', errText));
      }
      card.append(cardActions);
      return card;
    }

    function paint() {
      if (!state) return;
      const count = state.accounts.length;
      const isApiKeyMode = !state.authEnabled;
      oauthSection.hidden = isApiKeyMode;
      apiKeySection.hidden = !isApiKeyMode;

      if (isApiKeyMode) {
        const isOfficial = state.isOfficialGemini;
        setPanelTitle(
          root,
          isOfficial
            ? t('官方 Gemini API Key', 'Official Gemini API Key')
            : state.protocol === 'rpc'
              ? t('自定义鉴权与 API 密钥', 'Custom Auth & API Key')
              : t('API 密钥配置', 'API Key'),
        );
        if (state.apiKeyConfigured) {
          const hintSuffix = state.apiKeyHint ? `（${state.apiKeyHint}）` : '';
          pill.textContent = state.apiKeySource === 'env'
            ? t(`API Key 已就绪（环境变量）${hintSuffix}`, `API Key ready (env)${hintSuffix}`)
            : t(`API Key 已保存${hintSuffix}`, `API Key saved${hintSuffix}`);
          pill.className = 'pill on';
        } else {
          pill.textContent = t('待填写 API Key', 'API Key required');
          pill.className = 'pill off';
        }

        toggleMaskBtn.hidden = true;
        refreshQuotasBtn.hidden = true;
        apiKeyDesc.textContent = isOfficial
          ? t('粘贴 Google AI Studio 官方 API Key（AIzaSy...），默认以 x-goog-api-key 直连官方接口；本地 0600 保存，不写入 config.json。', 'Paste your Google AI Studio API Key (AIzaSy...). Connects via x-goog-api-key and saves locally with 0600 permissions.')
          : state.protocol === 'rpc'
            ? t('填入自建 RPC 网关 API Key 并按需配置鉴权头；本地 0600 保存，不写入 config.json。', 'Enter your custom RPC API Key and optional auth header; saved locally with 0600 permissions.')
            : t('填入自建 Web2API 网关密钥；本地 0600 保存，不写入 config.json。', 'Enter your self-hosted Web2API key; saved locally with 0600 permissions.');
        apiKeyInput.placeholder = state.apiKeyConfigured
          ? t(`已配置（${state.apiKeyHint ?? '***'}），输入新密钥可覆盖`, `Configured (${state.apiKeyHint ?? '***'}); type a new key to replace`)
          : isOfficial
            ? t('粘贴官方 Gemini API Key（例如 AIzaSy...）', 'Paste official Gemini API Key (e.g. AIzaSy...)')
            : t('粘贴 API Key（例如 AIzaSy... 或 sk-...）', 'Paste API Key (e.g. AIzaSy... or sk-...)');
        saveApiKeyBtn.disabled = working;
        clearApiKeyBtn.disabled = working;
        clearApiKeyBtn.hidden = state.apiKeySource !== 'stored';
        headerPresetField.hidden = isOfficial;

        const nextFormKey = JSON.stringify([state.protocol, isOfficial, state.credentialHeader, state.credentialPrefix, state.secretVar ?? '']);
        if (!working && nextFormKey !== lastApiKeyFormKey) {
          lastApiKeyFormKey = nextFormKey;
          credHeaderInput.value = isOfficial ? 'x-goog-api-key' : state.credentialHeader;
          credPrefixInput.value = isOfficial ? '' : state.credentialPrefix;
          secretVarInput.value = state.secretVar ?? '';
          const preset = state.credentialHeader === 'x-goog-api-key' && state.credentialPrefix === ''
            ? 'goog'
            : state.credentialHeader.toLowerCase() === 'authorization' && state.credentialPrefix === 'Bearer '
              ? 'bearer'
              : 'custom';
          headerPresetSelect.value = preset;
          customCredGrid.hidden = isOfficial || (preset !== 'custom' && state.protocol !== 'rpc');
        }
        wasSignedIn = state.signedIn;
        wasPending = state.pending;
        wasAccountCount = count;
        return;
      }

      setPanelTitle(root, t('浏览器 OAuth 认证', 'Browser OAuth'));
      if (!state.configured) {
        pill.textContent = t('待填写 OAuth 配置', 'OAuth config required');
        pill.className = 'pill off';
        if (!autoOpenedCfg) {
          autoOpenedCfg = true;
          cfgDetails.open = true;
          if (!cfgLoaded) void loadOAuthConfig().catch(() => {});
        }
      } else if (count > 1) {
        pill.textContent = t(`已认证（${count} 个账号 · 账号池就绪）`, `Signed in (${count} accounts)`);
        pill.className = 'pill on';
      } else if (state.signedIn) {
        pill.textContent = t('已认证（1 个账号 · 本地已保存）', 'Signed in (1 account)');
        pill.className = 'pill on';
      } else if (state.pending) {
        pill.textContent = t('等待浏览器授权…', 'Waiting for browser…');
        pill.className = 'pill plain';
      } else {
        pill.textContent = t('未认证', 'Not signed in');
        pill.className = 'pill off';
      }

      const masked = state.emailsMasked !== false;
      toggleMaskBtn.hidden = count === 0;
      toggleMaskBtn.disabled = working;
      toggleMaskBtn.textContent = masked
        ? t('显示邮箱', 'Show emails')
        : t('隐藏邮箱', 'Mask emails');
      toggleMaskBtn.title = masked
        ? t('当前已脱敏显示，点击显示完整邮箱', 'Emails are masked; click to reveal')
        : t('当前显示完整邮箱，点击重新脱敏', 'Showing full emails; click to mask');

      loginBtn.disabled = working || !state.configured;
      loginBtn.textContent = state.pending
        ? t('重新打开浏览器认证', 'Reopen browser auth')
        : count > 0
          ? t('添加账号', 'Add account')
          : t('打开浏览器认证', 'Sign in with Browser');
      const showTerms = state.signedIn && state.protocol === 'robin';
      const anyNeedsTerms = showTerms && state.accounts.some(a => a.termsStatus !== 'accepted');
      viewTermsBtn.hidden = !anyNeedsTerms;
      viewTermsBtn.disabled = working;
      termsHint.hidden = !anyNeedsTerms;
      cancelBtn.hidden = !state.pending;
      cancelBtn.disabled = working;
      clearAllBtn.hidden = count < 2;
      clearAllBtn.disabled = working;
      manualBox.hidden = !state.pending;
      manualBtn.disabled = working;
      saveCfgBtn.disabled = working;
      resetCfgBtn.disabled = working;

      const routing = state.accountRouting;
      refreshQuotasBtn.hidden = count === 0 || state.protocol !== 'robin';
      refreshQuotasBtn.disabled = working;

      const showRouting = state.authEnabled && (count > 1 || routing !== 'failover');
      routingField.hidden = !showRouting;
      routingSelect.disabled = working;
      if (!working && routingSelect.value !== routing) {
        routingSelect.value = routing;
      }
      routingHint.hidden = !showRouting || count === 0;
      if (routing === 'round-robin') {
        routingHint.textContent = t(
          '健康账号平等轮流调用；若路由与所选不符且有其他可用号，会尝试切换重试。',
          'Healthy accounts rotate equally; routing mismatches fail over when alternatives exist.',
        );
      } else if (routing === 'least-used') {
        routingHint.textContent = t(
          '按每周剩余额度从高到低调度，自动避开冷却中或 5h 耗尽账号。',
          'Routes to the highest weekly remaining quota while skipping cooled or 5h-exhausted accounts.',
        );
      } else if (routing === 'least-used-5h') {
        routingHint.textContent = t(
          '按 5 小时窗口剩余额度从高到低调度，自动避开冷却中或周额耗尽账号。',
          'Routes to the highest 5-hour remaining quota while skipping cooled or weekly-exhausted accounts.',
        );
      } else {
        routingHint.textContent = t(
          '优先主用账号，遇 429、路由不符或认证失效时自动切换备用账号。',
          'Uses primary first; fails over on 429, routing mismatch, or auth errors.',
        );
      }

      if (state.pending) {
        const target = state.pendingTargetAccountId
          ? state.accounts.find(a => a.id === state!.pendingTargetAccountId)
          : undefined;
        pendingNote.textContent = target
          ? t(`正在等待 ${accountDisplayName(target.id, target.email, zh, masked)} 重新授权…`, `Waiting to re-authenticate ${accountDisplayName(target.id, target.email, zh, masked)}…`)
          : count > 0
            ? t('正在等待新增账号完成浏览器授权…', 'Waiting for the new account to finish browser authorization…')
            : t('正在等待浏览器授权回调…', 'Waiting for browser OAuth callback…');
        pendingNote.hidden = false;
      } else {
        pendingNote.hidden = true;
      }

      if (state.pending && state.authUrl) {
        try {
          const safeUrl = safeExternalUrl(state.authUrl);
          authLink.href = safeUrl;
          authLink.hidden = false;
          setCopyUrl(safeUrl);
          copyRow.hidden = false;
        } catch {
          authLink.hidden = true;
        }
      } else {
        authLink.hidden = true;
        copyRow.hidden = true;
      }

      // Avoid rebuilding account cards on identical 2s polling frames so button hover/focus stays steady.
      const barMode: QuotaBarMode = state.quotaBarMode === 'used' ? 'used' : 'remaining';
      const minuteBucket = Math.floor(Date.now() / 30_000);
      const nextFp = JSON.stringify({
        working,
        configured: state.configured,
        protocol: state.protocol,
        routing,
        masked,
        barMode,
        accounts: state.accounts,
        cdBucket: state.accounts.some(a => a.cooldownUntil && a.cooldownUntil > Date.now()) ? minuteBucket : 0,
      });
      if (nextFp !== accountsFingerprint) {
        accountsFingerprint = nextFp;
        if (count === 0) {
          accountsBox.replaceChildren();
        } else {
          const now = Date.now();
          const displayed = isQuotaRouting(routing)
            ? sortByQuotaPriority(state.accounts, a => ({
                cooled: Boolean(a.authInvalid || (a.cooldownUntil && a.cooldownUntil > now)),
                cooldownUntil: a.authInvalid ? Number.MAX_SAFE_INTEGER : a.cooldownUntil,
                fiveHourRemaining: a.fiveHourRemaining,
                weeklyRemaining: a.weeklyRemaining,
              }), routing)
            : state.accounts;
          const topId = isQuotaRouting(routing) ? displayed[0]?.id : undefined;
          accountsBox.replaceChildren(
            ...displayed.map((acct, index) => renderAccountCard(
              acct,
              state!.protocol,
              masked,
              routing,
              barMode,
              index,
              displayed.length,
              Boolean(topId && acct.id === topId && !acct.authInvalid && !(acct.cooldownUntil && acct.cooldownUntil > now)),
            )),
          );
        }
      }

      const rows = [
        state.clientId ? { k: t('客户端 ID', 'Client ID'), v: state.clientId } : null,
        state.redirectUri ? { k: t('回调地址', 'Redirect URI'), v: state.redirectUri } : null,
      ].filter((r): r is { k: string; v: string } => Boolean(r));
      infoBox.replaceChildren(...(rows.length ? [ui.kv(rows)] : []));

      if (state.error) {
        message.textContent = state.error;
        message.classList.add('bad');
      } else if ((!wasSignedIn || wasPending || count > wasAccountCount) && !state.pending && state.signedIn) {
        message.textContent = count > 1
          ? t(`账号认证成功并已加入账号池（共 ${count} 个账号），可点击下方「立即查询额度」查看各号余量。`, `Account added to pool (${count} accounts total). Query quota below to inspect all accounts.`)
          : t('认证成功并已本地保存，现在可以直接「测试连接」或保存后直接调用。', 'Signed in and saved locally. Ready to test or invoke directly.');
        message.classList.remove('bad');
      }
      wasSignedIn = state.signedIn;
      wasPending = state.pending;
      wasAccountCount = count;
    }

    async function refresh() {
      if (polling || working || signal.aborted) return;
      polling = true;
      try {
        const next = await invoke<AuthPanelStatus>('status');
        if (signal.aborted || working) return;
        const accountChanged = next.signedIn !== wasSignedIn || next.accounts.length !== wasAccountCount;
        state = next;
        paint();
        if (accountChanged) await ctx.refresh();
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add('bad');
        }
      } finally {
        polling = false;
      }
    }

    async function run(action: () => Promise<void>) {
      if (working || signal.aborted) return;
      working = true;
      message.textContent = '';
      message.classList.remove('bad');
      paint();
      try {
        await action();
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add('bad');
        }
      } finally {
        working = false;
        if (!signal.aborted) paint();
      }
    }

    const onPanelSync = (ev: PanelSyncEvent) => {
      if (ev.instanceName !== name) return;
      if (ev.kind === 'gateway') {
        lastApiKeyFormKey = '';
        void refresh();
      } else if (ev.kind === 'quota-bar-mode') {
        if (state) {
          state = { ...state, quotaBarMode: ev.mode };
          paint();
        } else {
          void refresh();
        }
      } else if ((ev.kind === 'mask' || ev.kind === 'quota') && ev.source !== 'auth') {
        void refresh();
      }
    };
    subscribePanelSync(onPanelSync, signal);

    onWindowActivate(() => { void refresh(); }, signal, 5_000);
    // Keep 2s polling strictly while awaiting browser OAuth callback (state.pending === true).
    ctx.interval(() => {
      if (!state?.pending || isPageHidden()) return;
      void refresh();
    }, 2000);
    // Return mount() immediately after skeleton assembly; hydrate auth state asynchronously.
    void refresh();
  },
};

const quotaPanel: WebUiPanel = {
  async mount(ctx) {
    const { ui, root, signal } = ctx;
    const zh = isZh(ctx);
    const t = (cn: string, en: string) => (zh ? cn : en);
    const name = ctx.scope.instance;
    if (!name) return;

    root.classList.add('ggw-panel');
    let selectedAccountId = 'all';
    let emailsMasked = true;
    let quotaBarMode: QuotaBarMode = 'remaining';
    let accountRouting: AccountRoutingMode = 'failover';
    let currentProtocol: GatewayProtocol = 'robin';
    let currentQuotaEndpoint = '';
    let lastSnapshot: QuotaSnapshot | undefined;
    let savingRoutes = false;
    let historyPeriod: QuotaHistoryPeriod = 'fiveHour';
    let historyWindowIndex = 0;
    let historyReqSeq = 0;

    // Custom routes section (shown in Web2API Gemini / Custom RPC modes)
    const customRoutesSection = ui.h('div', 'ggw-section');
    customRoutesSection.hidden = true;
    const routesDesc = ui.h('div', 'sh-desc');
    const genRouteInput = ui.input({ cls: 'mono', placeholder: 'generate?$alt=json' });
    const uploadRouteInput = ui.input({ cls: 'mono', placeholder: 'upload' });
    const deleteRouteInput = ui.input({ cls: 'mono', placeholder: 'conversations/{conversationId}' });
    const convHeaderInput = ui.input({ cls: 'mono', placeholder: 'x-conversation-id' });
    const quotaRouteInput = ui.input({ cls: 'mono', placeholder: '/quota' });

    const genRouteField = ui.field(t('生成路由', 'Generation endpoint'), genRouteInput);
    const uploadRouteField = ui.field(t('附件上传路由', 'Upload endpoint'), uploadRouteInput);
    const deleteRouteField = ui.field(t('会话清理路由', 'Delete endpoint'), deleteRouteInput);
    const convHeaderField = ui.field(t('会话 ID 响应头', 'Conversation ID header'), convHeaderInput);
    const quotaRouteField = ui.field(t('额度查询路由', 'Quota endpoint'), quotaRouteInput);

    const routesActions = ui.rowbar();
    const saveRoutesBtn = ui.button(t('保存自定义路由', 'Save custom routes'), {
      size: 'sm',
      variant: 'primary',
      onClick: () => void saveRoutes(),
    });
    routesActions.append(saveRoutesBtn);
    const routesMsg = ui.msgline();
    customRoutesSection.append(
      routesDesc,
      genRouteField,
      uploadRouteField,
      deleteRouteField,
      convHeaderField,
      quotaRouteField,
      routesActions,
      routesMsg,
    );

    const quotaSection = ui.h('div', 'ggw-section');
    const topBar = ui.h('div', 'ggw-quota-toolbar');
    const accountSelect = ui.select({
      options: [{ value: 'all', label: t('全部账号', 'All accounts') }],
      onChange: value => {
        selectedAccountId = value || 'all';
        historyWindowIndex = 0;
        void fetchQuota(true);
      },
    });
    accountSelect.classList.add('ggw-quota-select');
    accountSelect.hidden = true;

    const queryBtn = ui.button(t('查询额度', 'Query quota'), {
      size: 'sm',
      variant: 'primary',
      onClick: () => void fetchQuota(true),
    });
    const toggleBarModeBtn = ui.button(t('显示：剩余', 'Bars: Remaining'), {
      size: 'sm',
      onClick: () => void toggleQuotaBarMode(),
    });
    const toggleMaskBtn = ui.button(t('显示邮箱', 'Show emails'), {
      size: 'sm',
      onClick: () => void toggleQuotaMask(),
    });
    toggleMaskBtn.hidden = true;
    const planPill = ui.pill(t('未查询', 'Idle'), 'plain');
    topBar.append(accountSelect, queryBtn, toggleBarModeBtn, toggleMaskBtn, planPill);

    const cardsBox = ui.h('div', 'ggw-quota-cards');
    const historyView = createQuotaHistoryView({
      ui,
      signal,
      language: ctx.language === 'zh-Hant' ? 'zh-Hant' : zh ? 'zh' : 'en',
      initialBarMode: quotaBarMode,
      storageKey: name,
      onPeriodChange: nextPeriod => {
        historyPeriod = nextPeriod;
        historyWindowIndex = 0;
        void fetchQuotaHistory();
      },
      onNavigate: delta => {
        historyWindowIndex = Math.max(0, historyWindowIndex + delta);
        void fetchQuotaHistory();
      },
      onRefresh: () => {
        void fetchQuotaHistory();
      },
    });
    const footnote = ui.h('div', 'sh-desc');
    const message = ui.msgline();
    quotaSection.append(topBar, cardsBox, historyView.element, footnote, message);
    root.append(customRoutesSection, quotaSection);

    function applyRoutesView(routes: CustomRoutesState) {
      currentProtocol = routes.protocol;
      currentQuotaEndpoint = routes.quotaEndpoint.trim();
      const isRobin = routes.protocol === 'robin';
      const isOfficial = routes.isOfficialGemini;
      const isRpc = routes.protocol === 'rpc';

      setPanelTitle(
        root,
        isRobin
          ? t('额度查询', 'Quota & Usage')
          : isOfficial
            ? t('官方接口说明', 'Official API Info')
            : isRpc
              ? t('自定义路由与端点', 'Custom RPC Routes')
              : t('自定义接口与额度', 'Custom Endpoints & Quota'),
      );

      customRoutesSection.hidden = isRobin;
      quotaSection.hidden = !isRobin && (isOfficial || !currentQuotaEndpoint);
      if (!isRobin) historyView.element.hidden = true;

      if (!isRobin) {
        routesDesc.textContent = isOfficial
          ? t('当前使用 Google 官方 Gemini API（generativelanguage.googleapis.com），请求会自动按官方 v1beta 协议发送（含 2.5 / 3.x 思考配置与工具调用签名兼容），无需手动配置自定义路由；额度与计费请在 Google AI Studio / Cloud Console 查看。', 'Using official Google Gemini API (generativelanguage.googleapis.com) with native v1beta streaming, thinkingConfig normalization, and thoughtSignature handling. Check usage and billing in Google AI Studio or Cloud Console.')
          : isRpc
            ? t('配置自建 RPC 网关的生成、上传、会话清理与可选额度查询路由（留空则使用默认值）。', 'Customize generation, upload, cleanup, and optional quota routes for your RPC gateway.')
            : t('按需覆盖自建 Web2API Gemini 网关的流式生成、附件上传或额度查询路由（留空则使用 Gemini 默认路由）。', 'Override self-hosted Web2API Gemini generation, upload, or optional quota routes (leave blank for defaults).');
        genRouteField.hidden = isOfficial;
        uploadRouteField.hidden = isOfficial;
        quotaRouteField.hidden = isOfficial;
        routesActions.hidden = isOfficial;
        routesMsg.hidden = isOfficial;
        genRouteInput.placeholder = isRpc
          ? 'generate?$alt=json'
          : 'v1beta/models/{model}:streamGenerateContent?alt=sse';
        genRouteInput.value = routes.generationEndpoint;
        uploadRouteInput.value = routes.uploadEndpoint;
        deleteRouteInput.value = routes.deleteEndpoint;
        convHeaderInput.value = routes.conversationHeader;
        quotaRouteInput.value = routes.quotaEndpoint;
        deleteRouteField.hidden = !isRpc;
        convHeaderField.hidden = !isRpc;
        saveRoutesBtn.textContent = isRpc
          ? t('保存自定义路由', 'Save custom routes')
          : t('保存接口配置', 'Save endpoints');
      }
    }

    async function loadRoutesState(): Promise<CustomRoutesState | undefined> {
      try {
        const routes = await ctx.invoke<CustomRoutesState>('routes-state', [{ name }]);
        if (signal.aborted) return undefined;
        applyRoutesView(routes);
        return routes;
      } catch {
        return undefined;
      }
    }

    async function saveRoutes() {
      if (savingRoutes || signal.aborted) return;
      savingRoutes = true;
      saveRoutesBtn.disabled = true;
      routesMsg.textContent = '';
      routesMsg.classList.remove('bad');
      try {
        const routes = await ctx.invoke<CustomRoutesState>('save-routes', [{
          name,
          generationEndpoint: genRouteInput.value,
          uploadEndpoint: uploadRouteInput.value,
          ...(currentProtocol === 'rpc' ? {
            deleteEndpoint: deleteRouteInput.value,
            conversationHeader: convHeaderInput.value,
          } : {}),
          quotaEndpoint: quotaRouteInput.value,
        }]);
        if (signal.aborted) return;
        applyRoutesView(routes);
        routesMsg.textContent = t('自定义路由已同步（请点击页面底部「保存」生效）。', 'Custom routes synced. Click Save below to persist.');
      } catch (err) {
        if (!signal.aborted) {
          routesMsg.textContent = err instanceof Error ? err.message : String(err);
          routesMsg.classList.add('bad');
        }
      } finally {
        savingRoutes = false;
        saveRoutesBtn.disabled = false;
      }
    }

    let loading = false;
    let waitingForAuth = false;
    let autoQueryDone = false;
    let liveQuotaLoaded = false;
    let cachedQuotaSeq = 0;

    function updateBarModeButton() {
      toggleBarModeBtn.hidden = lastSnapshot?.supported === false;
      toggleBarModeBtn.disabled = loading;
      const showRemaining = quotaBarMode !== 'used';
      toggleBarModeBtn.textContent = showRemaining
        ? t('显示：剩余', 'Bars: Remaining')
        : t('显示：已用', 'Bars: Used');
      toggleBarModeBtn.title = showRemaining
        ? t('当前按剩余额度显示，点击切换为已用用量', 'Showing remaining quota; click to switch to used')
        : t('当前按已用用量显示，点击切换为剩余额度', 'Showing used quota; click to switch to remaining');
    }

    function updateMaskButton() {
      const hasAccounts = Boolean(lastSnapshot?.accountOptions?.length);
      toggleMaskBtn.hidden = !hasAccounts;
      toggleMaskBtn.disabled = loading;
      toggleMaskBtn.textContent = emailsMasked
        ? t('显示邮箱', 'Show emails')
        : t('隐藏邮箱', 'Mask emails');
      toggleMaskBtn.title = emailsMasked
        ? t('当前已脱敏显示，点击显示完整邮箱', 'Emails are masked; click to reveal')
        : t('当前显示完整邮箱，点击重新脱敏', 'Showing full emails; click to mask');
    }

    function applyLabelsToSnapshot(labels: QuotaAccountLabels) {
      emailsMasked = labels.emailsMasked;
      quotaBarMode = labels.quotaBarMode === 'used' ? 'used' : 'remaining';
      accountRouting = labels.accountRouting;
      historyView.setBarMode(quotaBarMode);
      if (!lastSnapshot) {
        updateBarModeButton();
        updateMaskButton();
        return;
      }
      const emailMap = new Map(labels.accountOptions.map(o => [o.id, o.email]));
      const next: QuotaSnapshot = {
        ...lastSnapshot,
        emailsMasked: labels.emailsMasked,
        quotaBarMode: labels.quotaBarMode,
        accountRouting: labels.accountRouting,
        accountOptions: labels.accountOptions,
        ...(lastSnapshot.accounts ? {
          accounts: lastSnapshot.accounts.map(acct => {
            const nextEmail = emailMap.get(acct.accountId);
            return {
              ...acct,
              ...(nextEmail !== undefined ? { email: nextEmail } : {}),
            };
          }),
        } : {}),
      };
      renderSnapshot(next);
    }

    async function toggleQuotaBarMode() {
      if (loading || signal.aborted) return;
      toggleBarModeBtn.disabled = true;
      try {
        const nextMode: QuotaBarMode = quotaBarMode === 'used' ? 'remaining' : 'used';
        const res = await ctx.invoke<QuotaAccountLabels>('set-bar-mode', [{ name, mode: nextMode }]);
        if (signal.aborted) return;
        applyLabelsToSnapshot(res);
        broadcastPanelSync({ kind: 'quota-bar-mode', instanceName: name, mode: res.quotaBarMode });
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add('bad');
        }
      } finally {
        if (!signal.aborted) updateBarModeButton();
      }
    }

    async function toggleQuotaMask() {
      if (loading || signal.aborted) return;
      toggleMaskBtn.disabled = true;
      try {
        const res = await ctx.invoke<QuotaAccountLabels>('set-mask', [{ name, masked: !emailsMasked }]);
        if (signal.aborted) return;
        applyLabelsToSnapshot(res);
        void fetchQuotaHistory();
        broadcastPanelSync({ kind: 'mask', instanceName: name, source: 'quota' });
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add('bad');
        }
      } finally {
        if (!signal.aborted) updateMaskButton();
      }
    }

    async function syncLabelsFromServer() {
      if (signal.aborted) return;
      try {
        const res = await ctx.invoke<QuotaAccountLabels>('account-labels', [{ name }]);
        if (!signal.aborted) applyLabelsToSnapshot(res);
      } catch {
        // Ignore transient sync errors; next manual query will refresh cleanly.
      }
    }

    function windowTitle(id: string, title?: string): string {
      if (id === 'fiveHour') return t('5 小时额度', '5-hour');
      if (id === 'weekly') return t('每周额度', 'Weekly');
      return title || id;
    }

    function syncAccountSelect(snap: QuotaSnapshot) {
      const opts = snap.accountOptions ?? [];
      if (opts.length === 0) {
        accountSelect.hidden = true;
        selectedAccountId = 'all';
        return;
      }
      accountSelect.hidden = false;
      const validIds = new Set(['all', ...opts.map(o => o.id)]);
      if (!validIds.has(selectedAccountId)) {
        selectedAccountId = 'all';
      }
      const masked = snap.emailsMasked !== false;
      const showPrimary = accountRouting === 'failover';
      const nextOptions = [
        { value: 'all', label: t(`全部账号 (${opts.length})`, `All accounts (${opts.length})`) },
        ...opts.map(o => {
          const base = accountDisplayName(o.id, o.email, zh, masked);
          return {
            value: o.id,
            label: showPrimary && o.isPrimary ? `${base} [${t('主用', 'Primary')}]` : base,
          };
        }),
      ];
      accountSelect.replaceChildren(
        ...nextOptions.map(item => {
          const el = document.createElement('option');
          el.value = item.value;
          el.textContent = item.label;
          return el;
        }),
      );
      accountSelect.value = selectedAccountId;
    }

    function renderCompactBar(win: QuotaWindow): HTMLElement {
      const bar = ui.h('div', 'ggw-qbar');
      const head = ui.h('div', 'ggw-qbar-head');
      const lbl = ui.h('span', 'ggw-qbar-lbl', windowTitle(win.id, win.title));
      const val = ui.h('span', 'ggw-qbar-val');
      const showRemaining = quotaBarMode !== 'used';
      const remaining = Math.min(Math.max(win.remainingPercent, 0), 100);
      const used = Math.min(Math.max(win.usedPercent, 0), 100);
      const barTone: '' | 'warn' | 'bad' = win.usedPercent >= 90 ? 'bad' : win.usedPercent >= 75 ? 'warn' : '';
      const displayPercent = showRemaining ? remaining : used;
      const mainStrong = ui.h(
        'b',
        '',
        showRemaining ? t(`剩余 ${win.remainingPercent}%`, `${win.remainingPercent}% left`) : t(`已用 ${win.usedPercent}%`, `${win.usedPercent}% used`),
      );
      const subText = showRemaining
        ? t(` · 已用 ${win.usedPercent}%`, ` · ${win.usedPercent}% used`)
        : t(` · 剩余 ${win.remainingPercent}%`, ` · ${win.remainingPercent}% left`);
      val.append(mainStrong, subText);
      head.append(lbl, val);

      const track = ui.h('div', 'ggw-qbar-track');
      const fillTone = barTone ? `ggw-qbar-fill ${barTone}` : 'ggw-qbar-fill';
      const fill = ui.h('div', fillTone);
      fill.style.width = `${displayPercent}%`;
      track.append(fill);

      bar.append(head, track);
      if (win.resetsAt) {
        const resetMs = Date.parse(win.resetsAt) - Date.now();
        const compactReset = Number.isFinite(resetMs) ? formatDuration(resetMs, zh) : win.resetsAt;
        const foot = ui.h('div', 'ggw-qbar-foot', compactReset);
        if (Number.isFinite(resetMs)) {
          foot.title = new Date(win.resetsAt).toLocaleString();
        }
        bar.append(foot);
      }
      return bar;
    }

    function renderAccountQuotaCard(
      acct: AccountQuotaSnapshot,
      masked: boolean,
      routing: AccountRoutingMode,
      isTopPriority: boolean,
      totalCount: number,
      titleOverride?: string,
    ): HTMLElement {
      const multi = totalCount > 1;
      const highlight = multi && !titleOverride && (routing === 'failover' ? acct.isPrimary : (isQuotaRouting(routing) && isTopPriority));
      const card = ui.h('div', highlight ? 'ggw-quota-card is-primary' : 'ggw-quota-card');

      const head = ui.h('div', 'ggw-quota-card-head');
      const display = titleOverride ?? accountDisplayName(acct.accountId, acct.email, zh, masked);
      const title = ui.h('div', 'ggw-quota-card-title', display);
      title.title = display;

      const tags = ui.h('span', 'ggw-tags');
      if (multi && !titleOverride) {
        if (routing === 'failover' && acct.isPrimary) {
          tags.append(ui.h('span', 'ggw-tag primary', t('主用', 'Primary')));
        } else if (isQuotaRouting(routing) && isTopPriority) {
          tags.append(ui.h('span', 'ggw-tag primary', t('当前优先', 'Next up')));
        }
      }
      if (acct.plan) tags.append(ui.h('span', 'ggw-tag plan', acct.plan));
      const cdText = formatCooldownLeft(acct.cooldownUntil, zh);
      if (cdText) {
        const cdTag = ui.h('span', 'ggw-tag warn is-dot', cdText);
        if (acct.cooldownReason) cdTag.title = acct.cooldownReason;
        tags.append(cdTag);
      }
      head.append(title);
      if (tags.children.length) head.append(tags);
      card.append(head);

      if (acct.error) {
        card.append(ui.h('div', 'ggw-quota-err', acct.error));
      } else if (!acct.windows.length) {
        card.append(ui.h('div', 'sh-desc', t('接口未返回时间窗口额度数据。', 'No quota windows returned.')));
      } else {
        const bars = ui.h('div', 'ggw-qbars');
        const orderedWins = routing === 'least-used-5h'
          ? [...acct.windows].sort((a, b) => (a.id === 'fiveHour' ? -1 : b.id === 'fiveHour' ? 1 : 0))
          : routing !== 'failover'
            ? [...acct.windows].sort((a, b) => (a.id === 'weekly' ? -1 : b.id === 'weekly' ? 1 : 0))
            : acct.windows;
        for (const win of orderedWins) {
          bars.append(renderCompactBar(win));
        }
        card.append(bars);
      }

      const tierHint = currentProtocol === 'robin' ? robinTierContextHint(acct.plan, acct.userTier) : undefined;
      if (acct.creditsRemaining !== undefined || acct.userTier || tierHint) {
        const foot = ui.h('div', 'ggw-quota-card-foot');
        if (acct.userTier) foot.append(ui.h('span', 'mono', acct.userTier));
        if (tierHint) {
          foot.append(ui.h('span', 'ggw-tier-inline', t(
            `上下文窗口：${tierHint.limitLabel}（${tierHint.recommendedTokens} tokens，注意调整）`,
            `Context limit: ${tierHint.limitLabel} (${tierHint.recommendedTokens} tokens; adjust accordingly)`,
          )));
        }
        if (acct.creditsRemaining !== undefined) {
          foot.append(ui.h('span', '', t(`超额 Credits：${acct.creditsRemaining}`, `Overage Credits: ${acct.creditsRemaining}`)));
        }
        card.append(foot);
      }

      return card;
    }

    function renderSnapshot(snap: QuotaSnapshot, fromCache = false) {
      lastSnapshot = snap;
      if (typeof snap.emailsMasked === 'boolean') {
        emailsMasked = snap.emailsMasked;
      }
      if (snap.quotaBarMode === 'used' || snap.quotaBarMode === 'remaining') {
        quotaBarMode = snap.quotaBarMode;
      }
      historyView.setBarMode(quotaBarMode);
      if (snap.accountRouting) {
        accountRouting = snap.accountRouting;
      }
      cardsBox.replaceChildren();
      syncAccountSelect(snap);
      updateBarModeButton();
      updateMaskButton();

      if (snap.authRequired) {
        waitingForAuth = true;
        autoQueryDone = false;
        planPill.textContent = t('待认证', 'Auth required');
        planPill.className = 'pill plain';
        footnote.textContent = t('完成上方浏览器 OAuth 认证后，将自动查询额度。', 'Quota will load automatically once browser OAuth login completes.');
        return;
      }
      waitingForAuth = false;
      if (!fromCache) autoQueryDone = true;
      if (!snap.supported) {
        planPill.textContent = t('不适用', 'N/A');
        planPill.className = 'pill plain';
        footnote.textContent = snap.note ?? '';
        return;
      }

      const acctCards = snap.accounts;
      if (acctCards && acctCards.length > 0) {
        const okCount = acctCards.filter(a => !a.error).length;
        if (okCount === 0) {
          planPill.textContent = t('查询失败', 'Failed');
          planPill.className = 'pill off';
        } else if (acctCards.length === 1) {
          planPill.textContent = acctCards[0].plan
            ? t(`订阅：${acctCards[0].plan}`, `Plan: ${acctCards[0].plan}`)
            : t('已查询', 'Loaded');
          planPill.className = 'pill on';
        } else {
          planPill.textContent = okCount === acctCards.length
            ? t(`已查询 · ${okCount} 个账号`, `Loaded · ${okCount} accounts`)
            : t(`部分成功 · ${okCount}/${acctCards.length}`, `Partial · ${okCount}/${acctCards.length}`);
          planPill.className = okCount > 0 ? 'pill on' : 'pill off';
        }

        const now = Date.now();
        const orderedCards = isQuotaRouting(accountRouting)
          ? sortByQuotaPriority(acctCards, a => ({
              cooled: Boolean(a.cooldownUntil && a.cooldownUntil > now) || Boolean(a.error),
              cooldownUntil: a.cooldownUntil,
              fiveHourRemaining: a.windows.find(w => w.id === 'fiveHour')?.remainingPercent,
              weeklyRemaining: a.windows.find(w => w.id === 'weekly')?.remainingPercent,
            }), accountRouting)
          : acctCards;
        const topId = isQuotaRouting(accountRouting)
          ? orderedCards.find(a => !a.error && !(a.cooldownUntil && a.cooldownUntil > now))?.accountId
          : undefined;

        for (const acct of orderedCards) {
          cardsBox.append(renderAccountQuotaCard(acct, emailsMasked, accountRouting, acct.accountId === topId, orderedCards.length));
        }
      } else {
        // Non-OAuth / custom quotaEndpoint fallback rendered in the same compact card style.
        planPill.textContent = snap.plan
          ? t(`订阅：${snap.plan}`, `Plan: ${snap.plan}`)
          : t('已查询', 'Loaded');
        planPill.className = 'pill on';
        cardsBox.append(renderAccountQuotaCard({
          accountId: 'gateway',
          isPrimary: true,
          ...(snap.plan ? { plan: snap.plan } : {}),
          ...(snap.userTier ? { userTier: snap.userTier } : {}),
          windows: snap.windows,
          ...(snap.creditsRemaining !== undefined ? { creditsRemaining: snap.creditsRemaining } : {}),
          fetchedAt: snap.fetchedAt,
        }, false, 'failover', false, 1, t('当前网关端点', 'Gateway endpoint')));
      }

      footnote.textContent = fromCache
        ? t(
            `已显示缓存（${new Date(snap.fetchedAt).toLocaleTimeString()}）· 正在后台同步最新额度…`,
            `Cached (${new Date(snap.fetchedAt).toLocaleTimeString()}) · Syncing live quota…`,
          )
        : t(
            `查询于 ${new Date(snap.fetchedAt).toLocaleTimeString()}`,
            `Checked at ${new Date(snap.fetchedAt).toLocaleTimeString()}`,
          );
    }

    function snapshotStamp(snap: QuotaSnapshot | undefined): string {
      if (!snap) return '';
      const accts = (snap.accounts ?? [])
        .map(a => `${a.accountId}:${a.fetchedAt}:${a.windows.map(w => `${w.id}=${w.exactUsedPercent ?? w.usedPercent}`).join(',')}`)
        .join('|');
      const topWins = snap.windows.map(w => `${w.id}=${w.exactUsedPercent ?? w.usedPercent}`).join(',');
      return `${snap.fetchedAt}|${topWins}|${accts}`;
    }

    async function fetchCachedQuota(updateIfNewer = false) {
      if (signal.aborted || (currentProtocol !== 'robin' && !currentQuotaEndpoint)) return;
      const seq = ++cachedQuotaSeq;
      try {
        const args: Record<string, unknown> = {
          name,
          accountId: selectedAccountId && selectedAccountId !== 'all' ? selectedAccountId : 'all',
        };
        const cached = await ctx.invoke<QuotaSnapshot | null>('cached-quota', [args]);
        if (signal.aborted || seq !== cachedQuotaSeq || !cached) return;
        if (!updateIfNewer) {
          if (liveQuotaLoaded || lastSnapshot) return;
          renderSnapshot(cached, true);
          return;
        }
        if (snapshotStamp(cached) !== snapshotStamp(lastSnapshot)) {
          liveQuotaLoaded = true;
          renderSnapshot(cached, false);
          if (currentProtocol === 'robin') {
            void fetchQuotaHistory();
          }
        }
      } catch {
        // Ignore cache miss/errors; live background fetchQuota handles normal display.
      }
    }

    async function fetchQuota(userInitiated: boolean) {
      if (loading || signal.aborted) return;
      loading = true;
      queryBtn.disabled = true;
      accountSelect.disabled = true;
      toggleBarModeBtn.disabled = true;
      toggleMaskBtn.disabled = true;
      if (userInitiated) {
        message.textContent = t('正在查询额度…', 'Querying quota…');
        message.classList.remove('bad');
      }
      try {
        const args: Record<string, unknown> = { name };
        if (selectedAccountId && selectedAccountId !== 'all') {
          args.accountId = selectedAccountId;
        } else {
          args.accountId = 'all';
        }
        const snap = await ctx.invoke<QuotaSnapshot>('query', [args]);
        if (signal.aborted) return;
        liveQuotaLoaded = true;
        message.textContent = '';
        message.classList.remove('bad');
        renderSnapshot(snap);
        if (!snap.authRequired) {
          broadcastPanelSync({ kind: 'quota', instanceName: name, source: 'quota' });
        }
        if (currentProtocol === 'robin') {
          void fetchQuotaHistory();
        }
      } catch (err) {
        if (signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        // Stop automatic polling after any real upstream/network error; user can click Query manually.
        waitingForAuth = false;
        autoQueryDone = true;
        planPill.textContent = t('查询失败', 'Failed');
        planPill.className = 'pill off';
        message.textContent = msg;
        message.classList.add('bad');
      } finally {
        loading = false;
        queryBtn.disabled = false;
        accountSelect.disabled = false;
        updateBarModeButton();
        updateMaskButton();
      }
    }

    async function fetchQuotaHistory() {
      if (signal.aborted || currentProtocol !== 'robin') {
        historyView.element.hidden = true;
        return;
      }
      const seq = ++historyReqSeq;
      historyView.setLoading(true);
      try {
        const res = await ctx.invoke<QuotaHistoryResponse>('quota-history', [{
          name,
          period: historyPeriod,
          accountId: selectedAccountId,
          windowIndex: historyWindowIndex,
          tzOffsetMinutes: new Date().getTimezoneOffset(),
        }]);
        if (signal.aborted || seq !== historyReqSeq || currentProtocol !== 'robin') return;
        historyWindowIndex = res.windowIndex;
        historyView.setBarMode(quotaBarMode);
        historyView.render(res);
      } catch (err) {
        if (signal.aborted || seq !== historyReqSeq) return;
        historyView.renderError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal.aborted && seq === historyReqSeq) {
          historyView.setLoading(false);
        }
      }
    }

    const onPanelSync = (ev: PanelSyncEvent) => {
      if (ev.instanceName !== name) return;
      if (ev.kind === 'gateway') {
        void loadRoutesState().then(routes => {
          if (routes?.protocol === 'robin') {
            void fetchQuota(false);
            void fetchQuotaHistory();
          }
        });
      } else if (ev.kind === 'mask' && ev.source !== 'quota') {
        void syncLabelsFromServer().then(() => {
          if (currentProtocol === 'robin') void fetchQuotaHistory();
        });
      } else if (ev.kind === 'telemetry') {
        if (currentProtocol === 'robin') void fetchQuotaHistory();
      } else if (ev.kind === 'routing') {
        accountRouting = ev.routing;
        if (lastSnapshot) {
          renderSnapshot({ ...lastSnapshot, accountRouting: ev.routing });
        }
      } else if (ev.kind === 'quota' && ev.source !== 'quota' && currentProtocol === 'robin') {
        void fetchQuota(false);
      }
    };
    subscribePanelSync(onPanelSync, signal);

    onWindowActivate(() => {
      if (currentProtocol === 'robin') {
        void fetchCachedQuota(true);
        void fetchQuotaHistory();
      }
    }, signal, 5_000);

    // Only poll local auth readiness while waiting for sign-in; never auto-retry failed upstream quota calls.
    ctx.interval(() => {
      if (currentProtocol === 'robin' && waitingForAuth && !autoQueryDone && !isPageHidden()) {
        void fetchQuota(false);
      }
    }, 3000);

    // Sync local server-cached quota every 5s (zero upstream network) so post-turn 5s auto-refreshes appear automatically.
    ctx.interval(() => {
      if (currentProtocol === 'robin' && !loading && !waitingForAuth && !isPageHidden()) {
        void fetchCachedQuota(true);
      }
    }, 5_000);

    // Return mount() immediately after skeleton setup; hydrate routes, cached snapshot, local chart, and live quota asynchronously.
    void (async () => {
      const initialRoutes = await loadRoutesState();
      if (signal.aborted) return;
      if (!initialRoutes || initialRoutes.protocol === 'robin' || initialRoutes.quotaEndpoint.trim()) {
        void fetchCachedQuota();
        if (currentProtocol === 'robin') {
          void fetchQuotaHistory();
        }
        void fetchQuota(false);
      }
    })();
  },
};

const gatewayPanel: WebUiPanel = {
  async mount(ctx) {
    const { ui, root, signal } = ctx;
    const zh = isZh(ctx);
    const t = (cn: string, en: string) => (zh ? cn : en);
    const name = ctx.scope.instance;
    if (!name) return;

    root.classList.add('ggw-panel');
    const modeRow = ui.rowbar();
    const robinBtn = ui.button(t('Robin 桌面端', 'Robin Desktop'), {
      size: 'sm',
      onClick: () => void applyPreset('robin'),
    });
    const officialBtn = ui.button(t('官方 Gemini API', 'Official Gemini API'), {
      size: 'sm',
      onClick: () => void applyPreset('official'),
    });
    const geminiBtn = ui.button(t('Web2API 反代', 'Web2API Proxy'), {
      size: 'sm',
      onClick: () => void applyPreset('gemini'),
    });
    const rpcBtn = ui.button(t('自定义 RPC', 'Custom RPC'), {
      size: 'sm',
      onClick: () => void applyPreset('rpc'),
    });
    modeRow.append(robinBtn, officialBtn, geminiBtn, rpcBtn);

    const summaryBox = ui.h('div', 'ggw-summary');
    const riskBanner = ui.h('details', 'ggw-risk-banner');
    riskBanner.hidden = true;

    const baseUrlInput = ui.input({
      cls: 'mono',
      placeholder: 'http://127.0.0.1:8080',
      onChange: () => void saveOptions(),
    });
    const baseUrlField = ui.field(t('自建网关地址', 'Self-hosted gateway URL'), baseUrlInput);
    baseUrlField.hidden = true;

    const authModeSelect = ui.select({
      options: [
        { value: 'auto', label: t('auto（自动识别）', 'auto (detect)') },
        { value: 'oauth', label: t('oauth（浏览器 OAuth）', 'oauth (Browser OAuth)') },
        { value: 'api-key', label: t('api-key（密钥请求头）', 'api-key (Key header)') },
      ],
      onChange: value => void saveOptions({ authMode: value as AuthMode }),
    });
    authModeSelect.setAttribute('aria-label', t('认证模式', 'Auth mode'));
    const authModeHead = ui.h('div', 'ggw-adv-field-head');
    authModeHead.append(ui.h('span', 'ggw-adv-field-label', t('认证模式', 'Auth mode')));
    const authModeField = ui.h('div', 'ggw-adv-field');
    authModeField.append(authModeHead, authModeSelect);

    const maxConcurrencySelect = ui.select({
      options: [
        { value: '1', label: t('关闭 · 串行 1（默认）', 'Off · Serial 1 (Default)') },
        { value: '2', label: t('开启 · 2 并发（按需）', 'Enabled · 2 concurrent (Optional)') },
        { value: '3', label: t('开启 · 3 并发（上限）', 'Enabled · 3 concurrent (Max)') },
      ],
      onChange: value => void saveOptions({ maxConcurrency: Number(value) }),
    });
    maxConcurrencySelect.setAttribute('aria-label', t('多请求并发上限', 'Concurrent requests'));
    const maxConcurrencyBadge = ui.h('span', 'ggw-tag', t('默认关闭', 'Off'));
    const maxConcurrencyHead = ui.h('div', 'ggw-adv-field-head');
    maxConcurrencyHead.append(
      ui.h('span', 'ggw-adv-field-label', t('多请求并发上限', 'Concurrent requests')),
      maxConcurrencyBadge,
    );
    const maxConcurrencyHint = ui.h('p', 'ggw-desc');
    const maxConcurrencyField = ui.h('div', 'ggw-adv-field');
    maxConcurrencyField.append(maxConcurrencyHead, maxConcurrencySelect, maxConcurrencyHint);

    const advGrid = ui.h('div', 'ggw-adv-grid');
    advGrid.append(authModeField, maxConcurrencyField);
    const advSelects = ui.h('div', 'ggw-adv-selects');
    advSelects.append(advGrid);

    const makeOptionSwitchRow = (opts: {
      title: string;
      desc: string;
      badge?: { text: string; tone?: '' | 'primary' | 'warn' | 'bad' };
      tooltip?: string;
      diag?: boolean;
      dangerDesc?: boolean;
      onChange: (checked: boolean) => void;
    }) => {
      const row = ui.h('div', opts.diag ? 'ggw-option-row is-diag' : 'ggw-option-row');
      if (opts.tooltip) row.title = opts.tooltip;
      const main = ui.h('div', 'ggw-option-main');
      const head = ui.h('div', 'ggw-option-head');
      head.append(ui.h('span', 'ggw-option-title', opts.title));
      if (opts.badge) {
        head.append(ui.h('span', opts.badge.tone ? `ggw-tag ${opts.badge.tone}` : 'ggw-tag', opts.badge.text));
      }
      main.append(head, ui.h('p', opts.dangerDesc ? 'ggw-option-desc is-danger' : 'ggw-option-desc', opts.desc));

      const input = ui.h('input', 'connection-switch');
      input.type = 'checkbox';
      input.setAttribute('role', 'switch');
      input.setAttribute('aria-label', opts.title);
      input.addEventListener('change', () => opts.onChange(input.checked), { signal });

      const ctrl = ui.h('div', 'ggw-option-control');
      ctrl.append(input);
      row.append(main, ctrl);
      return { row, input };
    };

    const tempOpt = makeOptionSwitchRow({
      title: t('无痕会话标志', 'Temporary chat flag'),
      badge: { text: 'temporary_chat' },
      desc: t(
        '不写入上游网页对话记录；非官方模式的无状态并发依赖此项。',
        'Avoids saving turns to upstream web history; required for stateless concurrency on non-official endpoints.',
      ),
      onChange: () => void saveOptions(),
    });

    // Process-local long-writing grace: temporary 600s budget, never persisted.
    const longGraceOpt = makeOptionSwitchRow({
      title: t('长文本宽限模式', 'Long-writing grace'),
      badge: { text: t('临时 · 600s', 'Temporary · 600s'), tone: 'warn' },
      desc: t(
        '本进程 Robin 单轮预算提升至 600s，不落盘，重启即恢复默认 180s。',
        'Raises the Robin per-turn budget to 600s for this process only; not persisted and resets to 180s on restart.',
      ),
      tooltip: t(
        '用于长文写作等可能超过 180s 的单轮请求：开启后 Robin 单轮总生成预算临时提升到 600s，不写入配置，重启或重载扩展后自动关闭。',
        'For long-form writing that may exceed 180s: raises the Robin per-turn generation budget to 600s. Process-local only; resets on restart/reload.',
      ),
      onChange: checked => void toggleLongGrace(checked),
    });

    // TEST ONLY: process-local fast-cut arm. Never persisted; resets to off on host restart/reload.
    const fastCutOpt = makeOptionSwitchRow({
      title: t('完成宽限截断', 'Completion grace cutoff'),
      badge: { text: t('仅限测试 · 25ms', 'TEST ONLY · 25ms'), tone: 'bad' },
      desc: t(
        '强制 25ms 截断并禁用游标等待，仅排查复现用，不落盘，日常请勿开启。',
        'Forces a 25ms cutoff and disables cursor grace for diagnostics only. Process-local; leave off for normal use.',
      ),
      tooltip: t(
        '仅供排查测试，稳定性低于正式功能：开启后每次 Robin 流在 completed 后默认 25ms 收尾（开关开启时可用环境变量 CORTICO_GEMINI_GATEWAY_TEST_FAST_CUT_MS 覆盖）并禁用会话游标等待，仅当前宿主进程生效，重启或重载扩展后自动关闭。',
        'For diagnostic testing only — less stable than the normal feature: closes each Robin stream 25ms after completed by default (override via CORTICO_GEMINI_GATEWAY_TEST_FAST_CUT_MS while armed) and disables session-cursor grace. Process-local only; resets on restart/reload.',
      ),
      diag: true,
      dangerDesc: true,
      onChange: checked => void toggleTestFastCut(checked),
    });

    const proxyUrlInput = ui.input({
      cls: 'mono',
      placeholder: t('留空跟随系统代理；支持 7890 或 http://127.0.0.1:7890', 'Leave blank for system proxy; e.g. 7890 or http://127.0.0.1:7890'),
      onChange: () => void saveOptions(),
    });
    const proxyUrlField = ui.field(t('独立代理地址', 'Dedicated proxy URL'), proxyUrlInput);

    const advancedDetails = ui.h('details', 'ggw-fold');
    const advancedSummary = ui.h('summary', '');
    if (typeof document !== 'undefined') {
      advancedSummary.append(svgIcon(document, 'nori-caret-right', 13, 'ggw-fold-caret'));
    }
    const advancedTail = ui.h('span', 'ggw-fold-tail');
    advancedSummary.append(
      ui.h('span', 'ggw-fold-label', t('高级连接选项', 'Advanced connection options')),
      advancedTail,
    );
    const advancedBody = ui.h('div', 'ggw-adv-body');
    advancedBody.append(
      advSelects,
      tempOpt.row,
      longGraceOpt.row,
      fastCutOpt.row,
    );
    advancedDetails.append(advancedSummary, advancedBody);

    const testRow = ui.rowbar();
    const testBtn = ui.button(t('测试连接', 'Test connection'), {
      size: 'sm',
      onClick: () => void runTest(),
    });
    testRow.append(testBtn);

    const message = ui.msgline();

    root.append(
      modeRow,
      summaryBox,
      riskBanner,
      baseUrlField,
      proxyUrlField,
      advancedDetails,
      testRow,
      message,
    );

    let saving = false;
    let currentProtocol: GatewayPanelState['protocol'] = 'robin';
    let currentOfficial = false;
    let currentTemporaryChat = true;
    let currentMaxConcurrency = 1;
    let currentRobinStatefulSession = false;
    let currentLongGrace = false;
    let currentTestFastCut = false;
    let lastSavedProxyUrl = '';

    function updateAdvancedSummaryTail(concurrencyPill?: { text: string; tone: 'ok' | 'warn' }) {
      const pills: HTMLElement[] = [];
      if (concurrencyPill) {
        pills.push(ui.h('span', `ggw-tag ${concurrencyPill.tone}`, concurrencyPill.text));
      }
      if (currentProtocol === 'robin' && currentLongGrace) {
        pills.push(ui.h('span', 'ggw-tag warn', t('宽限 600s', '600s grace')));
      }
      if (currentProtocol === 'robin' && currentTestFastCut) {
        pills.push(ui.h('span', 'ggw-tag bad', t('测试截断', 'Fast-cut')));
      }
      advancedTail.replaceChildren(...pills);
    }

    function updateConcurrencyHint() {
      const configured = Math.max(1, Math.min(3, Math.trunc(currentMaxConcurrency || 1)));
      maxConcurrencySelect.value = String(configured);
      maxConcurrencyBadge.classList.remove('warn', 'ok', 'bad');
      if (configured <= 1) {
        maxConcurrencyBadge.textContent = t('默认关闭', 'Off');
        maxConcurrencyHint.textContent = t(
          '默认串行；仅多群或多会话并行调用时按需选 2 或 3。',
          'Serial by default; choose 2 or 3 only for parallel chats.',
        );
        updateAdvancedSummaryTail();
        return;
      }
      if (currentOfficial) {
        const label = t(`并发 ${configured}`, `${configured} concurrent`);
        maxConcurrencyBadge.classList.add('ok');
        maxConcurrencyBadge.textContent = label;
        maxConcurrencyHint.textContent = t(
          `已开启 ${configured} 路并发（官方 Gemini REST 天然无状态）。`,
          `Up to ${configured} concurrent requests (Official Gemini REST is stateless).`,
        );
        updateAdvancedSummaryTail({ text: label, tone: 'ok' });
        return;
      }
      if (currentProtocol === 'robin' && currentRobinStatefulSession) {
        const label = t('已回落串行 1', 'Serial fallback');
        maxConcurrencyBadge.classList.add('warn');
        maxConcurrencyBadge.textContent = label;
        maxConcurrencyHint.textContent = t(
          `已设上限 ${configured}，因开启「同会话增量续接」自动回落串行 1；如需并发请先在下方关闭续接。`,
          `Limit ${configured} falls back to serial 1 while "Stateful continuation" is on; disable it below to unlock concurrency.`,
        );
        updateAdvancedSummaryTail({ text: label, tone: 'warn' });
        return;
      }
      if (!currentTemporaryChat) {
        const label = t('已回落串行 1', 'Serial fallback');
        maxConcurrencyBadge.classList.add('warn');
        maxConcurrencyBadge.textContent = label;
        maxConcurrencyHint.textContent = t(
          `已设上限 ${configured}，因关闭无痕会话标志自动回落串行 1。`,
          `Limit ${configured} falls back to serial 1 while temporary_chat is off.`,
        );
        updateAdvancedSummaryTail({ text: label, tone: 'warn' });
        return;
      }
      const label = t(`并发 ${configured}`, `${configured} concurrent`);
      maxConcurrencyBadge.classList.add('warn');
      maxConcurrencyBadge.textContent = label;
      maxConcurrencyHint.textContent = t(
        `已开启 ${configured} 路无状态并发；单账号并发会提高限流与风控风险。`,
        `Up to ${configured} stateless concurrent requests; single-account concurrency raises rate-limit risk.`,
      );
      updateAdvancedSummaryTail({ text: label, tone: 'warn' });
    }

    function modeDescription(protocol: GatewayPanelState['protocol'], isOfficialGemini: boolean): string {
      if (protocol === 'robin') return t('Robin HTTP/2 gRPC', 'Robin HTTP/2 gRPC');
      if (isOfficialGemini) return t('官方 Gemini v1beta REST SSE', 'Official Gemini v1beta REST SSE');
      if (protocol === 'gemini') return t('Web2API Gemini REST SSE', 'Web2API Gemini REST SSE');
      return t('自定义会话 RPC', 'Custom Session RPC');
    }

    function updateRiskBanner(state: GatewayPanelState) {
      if (state.isOfficialGemini) {
        riskBanner.hidden = true;
        riskBanner.open = false;
        riskBanner.replaceChildren();
        return;
      }
      const wasOpen = riskBanner.open;
      const summary = ui.h('summary', 'ggw-risk-summary');
      const lead = ui.h('span', 'ggw-risk-lead');
      if (typeof document !== 'undefined') {
        lead.append(svgIcon(document, 'nori-star-warning', 14, 'ggw-risk-icon'));
      }
      lead.append(
        ui.h('span', 'ggw-risk-label', t('非官方 API 风险', 'Unofficial API risk')),
        ui.h('span', '', t('存在限流、停用或封禁风险，请勿绑定主力号', 'Suspension / ban risk; avoid primary accounts')),
      );
      const toggleHint = ui.h('span', 'ggw-risk-toggle', t('详情', 'Details'));
      summary.append(lead, toggleHint);

      const bodyText = state.protocol === 'robin'
        ? t(
          '桌面 OAuth（Robin）属于非 Google 官方开发者 API 方案，自动化调用消费级接口可能触发风控、限流、授权失效，严重时可能导致您的 Google 账号受限、停用甚至永久封禁。多号频繁轮询或手动指定列表外模型会进一步提高风控风险。追求零账号风险请改用「官方 Gemini API」。',
          'Desktop OAuth (Robin) is not an official Google developer API. Automated consumer requests may trigger throttling, revoked sessions, account suspension, or permanent bans, especially with multi-account pooling or unlisted models. Choose "Official Gemini API" for official keys.',
        )
        : state.protocol === 'gemini'
          ? t(
            'Web2API 自建反代依赖非官方消费级兼容接口，存在触发风控导致上游 Google 账号受限、停用或永久封禁的风险。请勿绑定重要主力账号；追求官方合规请切换为「官方 Gemini API」。',
            'Self-hosted Web2API proxies rely on unofficial consumer layers and may expose upstream Google accounts to restrictions or bans. Avoid primary accounts, or switch to "Official Gemini API".',
          )
          : t(
            '自定义 RPC 如连接非官方 Gemini 反代服务，同样存在触发风控导致上游账号受限、停用或封禁的风险；请确保自建网关合规，或切换至「官方 Gemini API」。',
            'Custom RPC carries upstream suspension or ban risks whenever pointed at unofficial Gemini reverse-proxy backends.',
          );
      const bodyRow = ui.h('div', 'ggw-risk-body', bodyText);
      riskBanner.hidden = false;
      riskBanner.replaceChildren(summary, bodyRow);
      riskBanner.open = wasOpen;
    }

    function fill(state: GatewayPanelState) {
      updateRiskBanner(state);
      currentProtocol = state.protocol;
      currentOfficial = state.isOfficialGemini;
      currentTemporaryChat = state.temporaryChat;
      currentMaxConcurrency = state.maxConcurrency ?? 1;
      currentRobinStatefulSession = state.robinStatefulSession === true;
      currentLongGrace = state.longGrace === true;
      currentTestFastCut = state.testFastCut === true;
      robinBtn.classList.toggle('primary', state.protocol === 'robin');
      officialBtn.classList.toggle('primary', state.isOfficialGemini);
      geminiBtn.classList.toggle('primary', state.protocol === 'gemini' && !state.isOfficialGemini);
      rpcBtn.classList.toggle('primary', state.protocol === 'rpc');

      authModeSelect.value = state.authMode;
      authModeField.hidden = state.isOfficialGemini;
      tempOpt.input.checked = state.temporaryChat;
      tempOpt.row.hidden = state.isOfficialGemini;
      longGraceOpt.input.checked = currentLongGrace;
      longGraceOpt.row.hidden = state.protocol !== 'robin';
      fastCutOpt.input.checked = currentTestFastCut;
      // Only meaningful for the Robin HTTP/2 gRPC stream; hide it elsewhere to avoid dead knobs.
      fastCutOpt.row.hidden = state.protocol !== 'robin';
      updateConcurrencyHint();
      advancedDetails.hidden = false;
      lastSavedProxyUrl = state.proxyUrl ?? '';
      proxyUrlInput.value = lastSavedProxyUrl;

      baseUrlField.hidden = state.protocol === 'robin' || state.isOfficialGemini;
      if (!baseUrlField.hidden) {
        baseUrlInput.value = state.baseUrl;
      }

      const row = ui.h('div', 'ggw-summary-row');
      row.append(
        ui.h('span', 'ggw-summary-url', state.baseUrl),
        ui.h('span', 'ggw-summary-meta', modeDescription(state.protocol, state.isOfficialGemini)),
      );
      summaryBox.replaceChildren(row);
    }

    async function load() {
      if (signal.aborted) return;
      try {
        const state = await ctx.invoke<GatewayPanelState>('state', [{ name }]);
        if (!signal.aborted) fill(state);
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add('bad');
        }
      }
    }

    async function applyPreset(preset: 'robin' | 'official' | 'gemini' | 'rpc') {
      if (saving || signal.aborted) return;
      saving = true;
      message.textContent = '';
      message.classList.remove('bad');
      try {
        const state = await ctx.invoke<GatewayPanelState>('apply-preset', [{ name, preset }]);
        if (signal.aborted) return;
        fill(state);
        broadcastPanelSync({
          kind: 'gateway',
          instanceName: name,
          protocol: state.protocol,
          isOfficialGemini: state.isOfficialGemini,
          authMode: state.authMode,
          authEnabled: state.authEnabled,
        });
        const label = preset === 'official'
          ? t('官方 Gemini API', 'Official Gemini API')
          : preset === 'gemini'
            ? t('Web2API Gemini', 'Web2API Gemini')
            : preset;
        message.textContent = t(
          `已自动切换至 ${label} 模式并更新接口地址为 ${state.baseUrl}（请点击页面底部「保存」生效）。`,
          `Switched to ${label} mode (${state.baseUrl}). Click Save below to persist.`,
        );
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add('bad');
        }
      } finally {
        saving = false;
      }
    }

    async function saveOptions(overrides: { authMode?: AuthMode; maxConcurrency?: number } = {}): Promise<boolean> {
      if (saving || signal.aborted) return false;
      saving = true;
      message.textContent = '';
      message.classList.remove('bad');
      try {
        const nextMaxConcurrency = overrides.maxConcurrency ?? Number(maxConcurrencySelect.value || '1');
        const state = await ctx.invoke<GatewayPanelState>('save-options', [{
          name,
          protocol: currentProtocol,
          authMode: currentOfficial ? 'api-key' : (overrides.authMode ?? authModeSelect.value),
          temporaryChat: currentOfficial ? false : tempOpt.input.checked,
          maxConcurrency: Number.isInteger(nextMaxConcurrency) ? nextMaxConcurrency : 1,
          proxyUrl: proxyUrlInput.value,
          ...(currentProtocol !== 'robin' && !currentOfficial ? { baseUrl: baseUrlInput.value } : {}),
        }]);
        if (!signal.aborted) {
          fill(state);
          broadcastPanelSync({
            kind: 'gateway',
            instanceName: name,
            protocol: state.protocol,
            isOfficialGemini: state.isOfficialGemini,
            authMode: state.authMode,
            authEnabled: state.authEnabled,
          });
          message.textContent = t('配置已自动同步（请点击页面底部「保存」生效）。', 'Options synced. Click Save below to persist.');
        }
        return true;
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add('bad');
        }
        return false;
      } finally {
        saving = false;
      }
    }

    async function toggleLongGrace(armed: boolean) {
      if (saving || signal.aborted) return;
      saving = true;
      message.textContent = '';
      message.classList.remove('bad');
      try {
        const next = await ctx.invoke<GatewayPanelState>('long-grace', [{ name, armed }]);
        if (!signal.aborted) {
          fill(next);
          message.textContent = armed
            ? t(
              '已开启长文本宽限模式（600s，仅当前进程生效、不写入配置，重启即复位）。',
              'Long-writing grace mode armed (600s, process-local, not persisted; resets on restart).',
            )
            : t('已恢复默认 180s 生成预算。', 'Default 180s generation budget restored.');
        }
      } catch (err) {
        if (!signal.aborted) {
          longGraceOpt.input.checked = !armed;
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add('bad');
        }
      } finally {
        saving = false;
      }
    }

    async function toggleTestFastCut(armed: boolean) {
      if (saving || signal.aborted) return;
      saving = true;
      message.textContent = '';
      message.classList.remove('bad');
      try {
        const next = await ctx.invoke<GatewayPanelState>('test-fast-cut', [{ name, armed }]);
        if (!signal.aborted) {
          fill(next);
          message.textContent = armed
            ? t(
              '已开启【仅限测试｜稳定性较低】完成宽限截断（默认 25ms，环境变量可覆盖；仅当前进程生效、不写入配置，重启即复位）。',
              'Armed [TEST ONLY | Experimental] completion cutoff (25ms default, env-overridable; process-local, not persisted; resets on restart).',
            )
            : t('已恢复默认完成宽限。', 'Default completion grace restored.');
        }
      } catch (err) {
        if (!signal.aborted) {
          fastCutOpt.input.checked = !armed;
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add('bad');
        }
      } finally {
        saving = false;
      }
    }

    async function runTest() {
      if (saving || signal.aborted) return;
      if (proxyUrlInput.value.trim() !== lastSavedProxyUrl) {
        const savedOk = await saveOptions();
        if (!savedOk || signal.aborted) return;
      }
      testBtn.disabled = true;
      message.textContent = t('正在测试连接…', 'Testing connection…');
      message.classList.remove('bad');
      try {
        const res = await ctx.invoke<GatewayTestResult>('test', [{ name }]);
        if (signal.aborted) return;
        message.textContent = `${res.summary} · ${(res.elapsedMs / 1000).toFixed(1)}s`;
        message.classList.toggle('bad', !res.ok);
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add('bad');
        }
      } finally {
        testBtn.disabled = false;
      }
    }

    subscribePanelSync((ev: PanelSyncEvent) => {
      if (ev.instanceName !== name || signal.aborted) return;
      if (ev.kind === 'robin-session') {
        currentRobinStatefulSession = ev.enabled;
        updateConcurrencyHint();
      }
    }, signal);

    // Return mount() immediately after skeleton build; fetch gateway state asynchronously.
    void load();
  },
};

export default {
  panels: {
    auth: authPanel,
    quota: quotaPanel,
    gateway: gatewayPanel,
    'model-settings': modelSettingsPanel,
  },
} satisfies WebUiClientBundle;
