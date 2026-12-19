import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { AccountRoutingMode } from '../options.ts';
import type { QuotaBarMode } from '../quota.ts';
import { robinTierContextHint } from '../robin-tier.ts';
import { svgIcon } from './icons.ts';
import { broadcastPanelSync, subscribePanelSync, type PanelSyncEvent } from './panel-sync.ts';
import type { AuthAccountItem, AuthPanelStatus } from '../webui-server.ts';
import { isZh, isPageHidden, onWindowActivate, setPanelTitle, isQuotaRouting, sortByQuotaPriority, safeExternalUrl, formatDuration, formatShortExpiry, formatCooldownLeft, accountDisplayName } from './panel-common.ts';

export const authPanel: WebUiPanel = {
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
      try { return await ctx.invoke<T>(method, [{ name, ...values }]); }
      catch (error) {
        const count=method==='logout' && /PENDING_CLEANUP:(\d+)/.exec(String(error))?.[1];
        if (!count || signal.aborted || !window.confirm(t(
          `还有 ${count} 个远端会话未清理。移除账号后可能需要手动删除，仍要移除吗？`,
          `${count} remote chats remain. You may need to delete them manually. Remove the account anyway?`))) throw error;
        return ctx.invoke<T>(method,[{name,...values,confirmPending:true}]);
      }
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
      const extra=ui.h('div','ggw-account-extra');
      extra.hidden=acct.termsStatus!=='required' && !acct.authInvalid;
      const more=ui.button('•••',{size:'sm',onClick:()=>{
        extra.hidden=!extra.hidden;
        more.setAttribute('aria-expanded',String(!extra.hidden));
      }});
      more.setAttribute('aria-label',t('账号操作','Account actions'));
      more.setAttribute('aria-expanded',String(!extra.hidden));
      head.append(more);
      extra.append(meta);
      const tierHint = protocol === 'robin' ? robinTierContextHint(acct.plan) : undefined;
      if (tierHint) {
        extra.append(ui.h('div', 'ggw-tier-inline', t(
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
      extra.append(cardActions);
      card.append(extra);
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
      loginBtn.prepend(svgIcon(document,'nori-user-plus',16));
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
