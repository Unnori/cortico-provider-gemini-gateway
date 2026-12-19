import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { AccountRoutingMode } from '../options.ts';
import type { AccountQuotaSnapshot, QuotaBarMode, QuotaSnapshot, QuotaWindow } from '../quota.ts';
import type { QuotaHistoryPeriod, QuotaHistoryResponse } from '../quota-history.ts';
import { robinTierContextHint } from '../robin-tier.ts';
import type { GatewayProtocol } from '../shim.ts';
import { svgIcon } from './icons.ts';
import { broadcastPanelSync, subscribePanelSync, type PanelSyncEvent } from './panel-sync.ts';
import { createQuotaHistoryView } from './quota-chart.ts';
import type { CustomRoutesState, QuotaAccountLabels } from '../webui-server.ts';
import { isZh, isPageHidden, onWindowActivate, setPanelTitle, isQuotaRouting, sortByQuotaPriority, formatDuration, formatCooldownLeft, accountDisplayName } from './panel-common.ts';

export const quotaPanel: WebUiPanel = {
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
    queryBtn.prepend(svgIcon(document,'nori-trend',16));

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
          ? t('额度与统计', 'Quota & statistics')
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
