import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { AuthMode } from '../options.ts';
import { svgIcon } from './icons.ts';
import { broadcastPanelSync, subscribePanelSync, type PanelSyncEvent } from './panel-sync.ts';
import type { GatewayPanelState, GatewayTestResult } from '../webui-server.ts';
import { isZh } from './panel-common.ts';

export const gatewayPanel: WebUiPanel = {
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
    testBtn.prepend(svgIcon(document,'nori-paper-plane',16));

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
      tempOpt.row.hidden = state.isOfficialGemini || !!state.nativeSession;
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
