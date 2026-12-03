import type { WebUiPanel, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { HistoryMediaMode } from '../options.ts';
import type { InputKind, ModelSettings } from './model-settings.ts';
import { subscribePanelSync } from './panel-sync.ts';

function formatObservedTime(iso: string | undefined): { short: string; full: string } | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  const dt = new Date(ms);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  const sameDay = dt.getFullYear() === now.getFullYear()
    && dt.getMonth() === now.getMonth()
    && dt.getDate() === now.getDate();
  const date = `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  return {
    short: sameDay ? time : `${date} ${time}`,
    full: `${dt.getFullYear()}-${date} ${time}`,
  };
}

function formatThinkingLevel(level: number | undefined, en: boolean, zhHant: boolean): string | undefined {
  if (level === undefined || !Number.isFinite(level)) return undefined;
  if (level === 0) return en ? 'Off (0)' : zhHant ? '關 (0)' : '关 (0)';
  if (level === 1) return en ? 'Low (1)' : 'Low / 快 (1)';
  if (level === 4) return en ? 'Medium (4)' : zhHant ? 'Medium / 標準 (4)' : 'Medium / 标准 (4)';
  if (level === 2) return en ? 'High (2)' : 'High / 深入 (2)';
  return `level ${level}`;
}

export const modelSettingsPanel: WebUiPanel = {
  mount: async (ctx: WebUiPanelContext) => {
    const en = ctx.language !== 'zh' && ctx.language !== 'zh-Hant';
    const zhHant = ctx.language === 'zh-Hant';
    const { ui } = ctx;
    const name = ctx.scope.instance;
    if (!name) return;

    ctx.root.classList.add('ggw-panel');

    const headerRow = ui.rowbar();
    const label = ui.h('div', 'ggw-model-label');
    const pricingModePill = ui.h('span', 'ggw-tag primary', en ? 'Auto pricing' : zhHant ? '自動價格' : '自动价格');
    const refreshBtn = ui.button(en ? 'Refresh formats & prices' : zhHant ? '重新整理格式與價格' : '获取声明格式与价格', {
      size: 'sm',
      onClick: () => void refreshCatalog(),
    });
    headerRow.append(label, pricingModePill, refreshBtn);

    const inputTypes = ui.h('p', 'tdesc');
    const sourceNote = ui.h('p', 'tdesc');
    const routeNote = ui.h('p', 'tdesc');
    const tierNotice = ui.h('div', 'ggw-tier-notice');
    tierNotice.hidden = true;
    const manualRouteText = ui.h('span', 'ggw-manual-route-text');
    const fillHydrogenBtn = ui.button(
      en ? 'Use gemini-4-hydrogen' : '填入 gemini-4-hydrogen',
      { size: 'sm', onClick: () => void applyManualModel('gemini-4-hydrogen') },
    );
    const manualRouteBar = ui.h('div', 'ggw-manual-route');
    manualRouteBar.hidden = true;
    manualRouteBar.append(manualRouteText, fillHydrogenBtn);
    const switches = ui.h('div', 'ggw-input-switches');
    switches.style.cssText = 'display:flex;flex-wrap:wrap;gap:16px 24px;align-items:center;margin:8px 0';
    switches.setAttribute('role', 'group');
    switches.setAttribute('aria-label', en ? 'Accepted input types' : zhHant ? '接受的輸入類型' : '接受的输入类型');

    const historyMediaBox = ui.h('div', 'ggw-history-media');
    historyMediaBox.hidden = true;

    const formatDetails = ui.h('details', 'ggw-details');
    formatDetails.append(
      ui.h('summary', null, en ? 'Declared formats' : zhHant ? '檢視模型聲明的格式' : '查看模型声明的格式'),
      inputTypes,
      sourceNote,
    );

    const info = ui.h('p', 'tdesc', en
      ? 'USD per million tokens. Automatic rates follow this model and mode. Changes are saved with the connection.'
      : zhHant
        ? '單位：USD / 百萬 token。自動價格隨模型與模式更新，修改隨端點儲存。'
        : '单位：USD / 百万 token。自动价格随模型与连接模式更新，修改随端点保存。');

    const status = ui.msgline();
    const fields = ui.h('div', 'ggw-pricing');
    const mirror = ui.h('div');
    const mirrorTitle = en
      ? 'Show Robin estimates under Actual spend'
      : zhHant
        ? '同步訂閱折算額到「實際支出」'
        : '同步订阅折算额到「实际支出」';
    const mirrorHint = en
      ? 'Applies to new calls. The amount is a subscription estimate. Manual Actual spend rates take precedence.'
      : zhHant
        ? '對新呼叫生效。金額為訂閱估算，手動設定的實際支出費率優先。'
        : '对新调用生效。金额为订阅估算，手动设置的实际支出费率优先。';
    const estimateTitle = en
      ? 'Local Robin token estimate (estimated, not measured)'
      : zhHant
        ? '啟用本地 Token 估算兜底（估測值，非實測）'
        : '启用本地 Token 估算兜底（估测值，非实测）';
    const estimateBadgeText = en ? 'Estimated' : zhHant ? '估測值' : '估测值';
    const estimateHint = en
      ? 'Approximate estimate only, not upstream measurements: Robin protocol does not report token counts or cache hits. Estimates input/output tokens from prompt and visible reply text locally (cache hits are not counted; hidden reasoning tokens are excluded) so cumulative token stats and spend estimates work.'
      : zhHant
        ? '⚠️ 此項為本機近似估測值，並非 Google 上游實測數據：Robin 協議本身不下發 Token 與快取命中；開啟後按實際收發文本估算輸入輸出 Token（快取命中不計數，不含隱藏思考 Token），以使累計用量與折算金額正常累計。'
        : '⚠️ 此项为本机近似估测值，并非 Google 上游实测数据：Robin 协议本身不下发 Token 与缓存命中；开启后按实际收发文本估算输入输出 Token（缓存命中不计数，不含隐藏思考 Token），以使累计用量与折算金额正常累计。';

    const advanced = ui.h('details', 'ggw-details pricing-rules');
    const raw = ui.textarea({ rows: 10, cls: 'mono' });
    raw.setAttribute('aria-label', en ? 'Full pricing rules' : '完整计价规则');
    const applyBtn = ui.button(en ? 'Apply custom rules' : zhHant ? '套用自訂規則' : '应用自定义规则', {
      size: 'sm',
      variant: 'primary',
      onClick: () => void saveRaw(),
    });
    const resetBtn = ui.button(en ? 'Use automatic prices' : zhHant ? '恢復自動價格' : '恢复自动价格', {
      size: 'sm',
      onClick: () => void resetPrices(),
    });
    const actions = ui.rowbar();
    actions.append(resetBtn, status);
    advanced.append(
      ui.h('summary', null, en ? 'Full pricing rules (JSON)' : zhHant ? '完整計價規則（JSON）' : '完整计价规则（JSON）'),
      raw,
      applyBtn,
    );

    ctx.root.append(headerRow, routeNote, tierNotice, manualRouteBar, switches, historyMediaBox, formatDetails, info, mirror, fields, actions, advanced);

    let state: ModelSettings | undefined;
    let fingerprint = '';
    let pricingFingerprint = '';
    let busy = false;
    let saving = false;
    let queuedMutations = 0;
    let pendingRefresh = false;
    let mutationSeq = 0;
    let refreshSeq = 0;
    let jsonDirty = false;
    let rateDirty = false;
    let syncingHostSwitch = false;
    let syncingHostModel = false;
    let modelInputDebounce: ReturnType<typeof setTimeout> | undefined;
    const boundHostElements = new WeakSet<HTMLElement>();
    let mutationChain: Promise<void> = Promise.resolve();

    function enqueueMutation(work: () => Promise<void>): Promise<void> {
      const next = mutationChain.then(work, work);
      mutationChain = next.catch(() => {});
      return next;
    }

    function findHostControls(): { hostImageSwitch: HTMLInputElement | null; hostModelInput: HTMLInputElement | null } {
      const flow = ctx.root.closest('.connection-flow');
      if (!flow) return { hostImageSwitch: null, hostModelInput: null };
      const hostImageSwitch = flow.querySelector<HTMLInputElement>(
        ':scope > .connection-step > .connection-section > .foldbody > .connection-toggle input.connection-switch[type="checkbox"]',
      );
      const modelFoldBody = hostImageSwitch?.closest('.foldbody');
      const hostModelInput = modelFoldBody
        ? modelFoldBody.querySelector<HTMLInputElement>(':scope > .connection-field input[type="text"]')
        : flow.querySelector<HTMLInputElement>(
            ':scope > .connection-step > .connection-section > .foldbody > .connection-field input[type="text"]',
          );
      return { hostImageSwitch, hostModelInput };
    }

    function syncHostImageSwitch(enabled: boolean, notifyDraft = true) {
      const { hostImageSwitch } = findHostControls();
      if (!hostImageSwitch || hostImageSwitch.checked === enabled) return;
      syncingHostSwitch = true;
      try {
        hostImageSwitch.checked = enabled;
        if (notifyDraft) hostImageSwitch.dispatchEvent(new Event('change'));
      } finally {
        syncingHostSwitch = false;
      }
    }

    function syncHostModelInput(nextModel: string) {
      const { hostModelInput } = findHostControls();
      if (!hostModelInput || hostModelInput.value.trim() === nextModel) return;
      syncingHostModel = true;
      try {
        const valueSetter = typeof HTMLInputElement !== 'undefined'
          ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
          : undefined;
        if (valueSetter) valueSetter.call(hostModelInput, nextModel);
        else hostModelInput.value = nextModel;
        hostModelInput.dispatchEvent(new Event('input', { bubbles: true }));
        hostModelInput.dispatchEvent(new Event('change', { bubbles: true }));
      } finally {
        syncingHostModel = false;
      }
    }

    function bindHostControls() {
      const { hostImageSwitch, hostModelInput } = findHostControls();
      if (hostImageSwitch && !boundHostElements.has(hostImageSwitch)) {
        boundHostElements.add(hostImageSwitch);
        hostImageSwitch.addEventListener('change', () => {
          if (syncingHostSwitch || ctx.signal.aborted) return;
          const desired = hostImageSwitch.checked;
          const currentEnabled = Boolean(state?.inputs.find(item => item.kind === 'image')?.enabled);
          if (state && desired !== currentEnabled) {
            void saveImageFromHost(desired);
          } else {
            void refresh();
          }
        }, { signal: ctx.signal });
      }
      if (hostModelInput && !boundHostElements.has(hostModelInput)) {
        boundHostElements.add(hostModelInput);
        const scheduleRefresh = (delayMs: number) => {
          if (syncingHostModel || ctx.signal.aborted) return;
          if (modelInputDebounce !== undefined) {
            clearTimeout(modelInputDebounce);
            modelInputDebounce = undefined;
          }
          if (delayMs <= 0) {
            queueMicrotask(() => { if (!ctx.signal.aborted) void refresh(); });
            return;
          }
          modelInputDebounce = setTimeout(() => {
            modelInputDebounce = undefined;
            if (!ctx.signal.aborted) void refresh();
          }, delayMs);
        };
        hostModelInput.addEventListener('input', () => scheduleRefresh(180), { signal: ctx.signal });
        hostModelInput.addEventListener('change', () => scheduleRefresh(0), { signal: ctx.signal });
      }
    }

    ctx.signal.addEventListener('abort', () => {
      if (modelInputDebounce !== undefined) {
        clearTimeout(modelInputDebounce);
        modelInputDebounce = undefined;
      }
    }, { once: true });

    const inputLabels: Record<InputKind, string> = en
      ? { image: 'Images', audio: 'Audio', video: 'Video', file: 'PDF / files' }
      : zhHant
        ? { image: '接受圖片', audio: '接受音訊', video: '接受影片', file: '接受 PDF／檔案' }
        : { image: '接受图片', audio: '接受音频', video: '接受视频', file: '接受 PDF／文件' };

    const meterNames: Record<string, string> = {
      input: '输入',
      uncachedInput: '未缓存输入',
      output: '输出（含推理）',
      cachedInput: '缓存读取',
      'detail:cache_write': '缓存写入',
      'detail:audio_input': '音频输入',
      'detail:audio_output': '音频输出',
    };

    const report = (error: unknown) => {
      if (!ctx.signal.aborted) {
        status.textContent = error instanceof Error ? error.message : String(error);
        status.classList.add('bad');
      }
    };

    function renderTierNotice(next: ModelSettings) {
      const hint = next.robinRoute?.contextHint;
      if (!hint) {
        tierNotice.textContent = '';
        tierNotice.className = 'ggw-tier-notice';
        tierNotice.hidden = true;
        return;
      }
      const rawCfg = next.configuredContextWindow;
      const configured = typeof rawCfg === 'number' && Number.isFinite(rawCfg) && rawCfg > 0
        ? Math.round(rawCfg)
        : null;
      const withinLimit = configured !== null && configured <= hint.recommendedTokens;
      tierNotice.className = withinLimit ? 'ggw-tier-notice ok' : 'ggw-tier-notice warn';
      if (en) {
        tierNotice.textContent = configured === null
          ? `Active account is ${hint.planLabel} tier: official context window is ${hint.limitLabel} (${hint.recommendedTokens} tokens). Please adjust "Context window" above to stay within this limit.`
          : withinLimit
            ? `Active account is ${hint.planLabel} tier (context window ${hint.limitLabel} / ${hint.recommendedTokens} tokens); configured Context window (${configured} tokens) is within this limit.`
            : `Active account is ${hint.planLabel} tier: official context window is ${hint.limitLabel} (${hint.recommendedTokens} tokens), smaller than configured ${configured} tokens. Please adjust "Context window" above to ${hint.recommendedTokens} or less.`;
      } else if (zhHant) {
        tierNotice.textContent = configured === null
          ? `目前登入帳號為 ${hint.planLabel} 層級：該層級官方獲得的上下文視窗為 ${hint.limitLabel}（${hint.recommendedTokens} tokens），請注意調整上方「上下文視窗」。`
          : withinLimit
            ? `目前登入帳號為 ${hint.planLabel} 層級（上下文視窗為 ${hint.limitLabel} / ${hint.recommendedTokens} tokens），目前「上下文視窗」設定（${configured} tokens）已在該範圍內。`
            : `目前登入帳號為 ${hint.planLabel} 層級：該層級官方上下文視窗為 ${hint.limitLabel}（${hint.recommendedTokens} tokens），小於目前設定的 ${configured} tokens，請注意將上方「上下文視窗」調降至 ${hint.recommendedTokens} 或以下。`;
      } else {
        tierNotice.textContent = configured === null
          ? `当前登录账号为 ${hint.planLabel} 层级：该层级官方获得的上下文窗口为 ${hint.limitLabel}（${hint.recommendedTokens} tokens），请注意调整上方「上下文窗口」。`
          : withinLimit
            ? `当前登录账号为 ${hint.planLabel} 层级（上下文窗口为 ${hint.limitLabel} / ${hint.recommendedTokens} tokens），当前「上下文窗口」配置（${configured} tokens）已在该范围内。`
            : `当前登录账号为 ${hint.planLabel} 层级：该层级官方上下文窗口为 ${hint.limitLabel}（${hint.recommendedTokens} tokens），小于当前配置的 ${configured} tokens，请注意将上方「上下文窗口」调整为 ${hint.recommendedTokens} 或以下。`;
      }
      tierNotice.hidden = false;
    }

    function renderManualRoute(next: ModelSettings) {
      const r = next.robinRoute;
      const mode1Missing = next.protocol === 'robin'
        && Boolean(
          (Array.isArray(r?.officialModeCategories) && !r.officialModeCategories.includes(1))
          || (!Array.isArray(r?.officialModeCategories) && r?.contextHint?.tier === 'free'),
        );
      if (!mode1Missing) {
        manualRouteText.textContent = '';
        manualRouteBar.hidden = true;
        return;
      }
      const normalized = next.model.trim().replace(/^(?:models\/)?(?:google\/)?/, '').toLowerCase();
      const usingHydrogen = normalized === 'gemini-4-hydrogen' || normalized === 'gemini-robin-fast';
      if (usingHydrogen) {
        manualRouteText.textContent = en
          ? `Currently using ${normalized} (requests mode 1 / 4 Hydrogen; actual routing and thinking depth depend on upstream policy).`
          : zhHant
            ? `目前已填入 ${normalized}（將依 mode 1 請求 4 Hydrogen；實際路由與思考深度取決於上游策略）。`
            : `当前已填入 ${normalized}（将按 mode 1 请求 4 Hydrogen；实际路由与思考深度以上游策略为准）。`;
        fillHydrogenBtn.textContent = en ? 'Applied' : '已填入';
        fillHydrogenBtn.disabled = true;
      } else {
        manualRouteText.textContent = en
          ? '4 Hydrogen (mode 1) is not in this account\'s official list; you can fill gemini-4-hydrogen manually to try it (actual routing depends on upstream policy).'
          : zhHant
            ? '目前帳號下發列表未包含 4 Hydrogen（mode 1）；如需嘗試呼叫，可一鍵或手動填入 gemini-4-hydrogen（實際路由以上游當下策略為準）。'
            : '当前账号下发列表未包含 4 Hydrogen（mode 1）；如需尝试调用，可一键或手动填入 gemini-4-hydrogen（实际路由以上游当下策略为准）。';
        fillHydrogenBtn.textContent = en ? 'Use gemini-4-hydrogen' : '填入 gemini-4-hydrogen';
        fillHydrogenBtn.disabled = false;
      }
      manualRouteBar.hidden = false;
    }

    function paint(next: ModelSettings, opts?: { skipPricingFields?: boolean }) {
      state = next;
      bindHostControls();
      const imageSetting = next.inputs.find(item => item.kind === 'image');
      const imageEnabled = Boolean(imageSetting?.enabled);
      const imageConfigurable = Boolean(imageSetting?.available && imageSetting?.declared);
      syncHostImageSwitch(imageEnabled, imageConfigurable || imageEnabled);

      const { definitions: _defs, overrides: _overrides, ...topState } = next;
      const topKey = JSON.stringify(topState);
      if (topKey !== fingerprint) {
        fingerprint = topKey;

      label.textContent = `${next.model || '—'} · ${next.automatic
        ? (en ? 'Automatic prices' : zhHant ? '自動價格' : '自动价格')
        : (en ? 'Custom prices' : zhHant ? '含自訂價格' : '含自定义价格')}`;
      pricingModePill.textContent = next.automatic
        ? (en ? 'Auto' : zhHant ? '自動計價' : '自动计价')
        : (en ? 'Custom' : zhHant ? '自訂計價' : '自定义计价');
      pricingModePill.className = next.automatic ? 'ggw-tag primary' : 'ggw-tag warn';

      if (next.robinRoute) {
        const r = next.robinRoute;
        const parts: string[] = [];
        if (r.plan) parts.push(en ? `Plan: ${r.plan}` : `套餐：${r.plan}`);
        if (r.requestedModeCategory !== undefined) {
          parts.push(en ? `Route: mode ${r.requestedModeCategory}` : `路由：mode ${r.requestedModeCategory}`);
        }
        if (r.officialEntitled === true && r.officialLabel) {
          parts.push(en ? `Listed in account: ${r.officialLabel}` : zhHant ? `帳號已下發：${r.officialLabel}` : `账号已下发：${r.officialLabel}`);
        } else if (r.ultraOnly && r.officialEntitled === false) {
          parts.push(en
            ? 'Not listed in active account permissions (requests may follow upstream policy routing)'
            : zhHant
              ? '目前帳號權限列表未包含（請求時可能依後端策略路由至其他模型）'
              : '当前账号权限列表未包含（请求时可能按后端策略路由至其他模型）');
        } else if (r.officialEntitled === false) {
          parts.push(en
            ? 'Not listed in active account menu (actual routing depends on upstream account policy)'
            : zhHant
              ? '未在目前帳號下發列表中（實際路由取決於後端帳號策略）'
              : '未在当前账号下发列表中（实际路由取决于后端账号策略）');
        }
        const titleParts: string[] = [];
        const obsTime = formatObservedTime(r.lastObservedAt);
        if (obsTime) {
          titleParts.push(en ? `Last routed at ${obsTime.full}` : zhHant ? `最近實測時間：${obsTime.full}` : `最近实测时间：${obsTime.full}`);
        }
        if (r.routeMismatchDetail) {
          titleParts.push(en
            ? `Routing difference: ${r.routeMismatchDetail}`
            : zhHant
              ? `路由差異明細：${r.routeMismatchDetail}`
              : `路由差异明细：${r.routeMismatchDetail}`);
        }
        const resolvedThinkLabel = formatThinkingLevel(r.lastResolvedThinkingLevel, en, zhHant);
        const requestedThinkLabel = formatThinkingLevel(r.requestedThinkingLevel, en, zhHant);
        if (resolvedThinkLabel && requestedThinkLabel && r.lastResolvedThinkingLevel !== r.requestedThinkingLevel) {
          titleParts.push(en
            ? `Thinking: requested ${requestedThinkLabel} → actual ${resolvedThinkLabel}`
            : zhHant
              ? `思考等級：請求 ${requestedThinkLabel} → 實測 ${resolvedThinkLabel}`
              : `思考等级：请求 ${requestedThinkLabel} → 实测 ${resolvedThinkLabel}`);
        }
        if (r.lastThoughtChars !== undefined) {
          titleParts.push(en
            ? `Thought stream: ${r.lastThoughtChars} chars`
            : zhHant
              ? `思考流：${r.lastThoughtChars} 字元`
              : `思考流：${r.lastThoughtChars} 字符`);
        }
        if (r.lastAttribution || resolvedThinkLabel) {
          const tags: string[] = [];
          if (r.routeMismatch ?? r.downgraded) {
            tags.push(en ? 'differs from selected' : zhHant ? '實際路由與所選不符' : '实际路由与所选不符');
          }
          if (resolvedThinkLabel) {
            const clampedNote = requestedThinkLabel && r.lastResolvedThinkingLevel !== r.requestedThinkingLevel
              ? (en ? `, req ${requestedThinkLabel}` : zhHant ? `，請求 ${requestedThinkLabel}` : `，请求 ${requestedThinkLabel}`)
              : '';
            tags.push(en
              ? `thinking: ${resolvedThinkLabel}${clampedNote}`
              : zhHant
                ? `實測思考：${resolvedThinkLabel}${clampedNote}`
                : `实测思考：${resolvedThinkLabel}${clampedNote}`);
          }
          if (obsTime) tags.push(obsTime.short);
          if (r.lastAccount) tags.push(r.lastAccount);
          const suffix = tags.length
            ? (en ? ` (${tags.join(' · ')})` : `（${tags.join(' · ')}）`)
            : '';
          if (r.lastAttribution) {
            parts.push(en
              ? `Last actual model: ${r.lastAttribution}${suffix}`
              : zhHant
                ? `最近實測歸屬：${r.lastAttribution}${suffix}`
                : `最近实测归属：${r.lastAttribution}${suffix}`);
          } else {
            parts.push(tags.join(' · '));
          }
        }
        routeNote.textContent = parts.join(' · ');
        routeNote.title = titleParts.join(' · ');
        routeNote.hidden = !parts.length;
      } else {
        routeNote.textContent = '';
        routeNote.title = '';
        routeNote.hidden = true;
      }
      renderTierNotice(next);
      renderManualRoute(next);

      inputTypes.textContent = next.input.join(', ')
        || (en ? 'No format declarations yet. Click "Refresh formats & prices".' : '暂未获得声明，请点击上方「获取声明格式与价格」或先选择模型。');
      sourceNote.textContent = next.catalogSource !== 'unknown'
        ? (en ? `Declaration source: ${next.catalogSource}` : `声明来源：${next.catalogSource === 'baseline' ? '内置 Gemini 基线声明' : next.catalogSource}`)
        : '';

      switches.replaceChildren();
      for (const setting of next.inputs) {
        const toggle = ui.h('input', 'connection-switch');
        toggle.type = 'checkbox';
        toggle.setAttribute('role', 'switch');
        toggle.checked = setting.enabled;
        toggle.disabled = !setting.available;
        toggle.setAttribute('aria-label', inputLabels[setting.kind]);

        const title = !setting.declared
          ? (en ? 'Not declared by this model' : '该模型未声明支持此类输入')
          : !setting.available
            ? (next.protocol === 'robin' && !next.hasUploadEndpoint
              ? (en
                ? 'This format is outside Robin native upload MIME support; use native Gemini REST or a custom uploadEndpoint'
                : '该格式暂不在 Robin 原生上传支持列表中，可切换至原生 Gemini REST 协议或配置自定义 uploadEndpoint')
              : (en
                ? `Requires native Gemini REST protocol or uploadEndpoint (current: ${next.protocol})`
                : `当前 ${next.protocol} 协议需配置 uploadEndpoint 或切换至原生 Gemini REST 协议才可发送此类附件`))
            : next.attachmentsEnabled
              ? (next.protocol === 'robin' && !next.hasUploadEndpoint
                ? (en
                  ? 'Uploaded automatically via Robin native Scotty upload (images, audio, video, PDF/files) using your signed-in OAuth account; can be disabled manually'
                  : '已通过 Robin 默认上传通道自动启用（支持图片/音频/视频/PDF 等，复用当前登录账号 OAuth 鉴权），可按类别手动关闭')
                : (en ? 'Follows the model declaration; can be disabled manually' : '按模型声明自动启用，可手动关闭'))
              : (en ? 'All attachments are disabled; enabling this restores automatic attachments' : '全部附件已关闭；开启此项将恢复自动附件');

        const wrapper = ui.field(inputLabels[setting.kind], toggle);
        wrapper.classList.add('connection-toggle');
        wrapper.title = title;
        wrapper.style.cssText = 'display:flex;align-items:center;gap:10px;margin:0';
        toggle.addEventListener('change', () => void saveSwitch('input-save', toggle, { kind: setting.kind }), { signal: ctx.signal });
        switches.append(wrapper);
      }

      historyMediaBox.replaceChildren();
      const anyMediaEnabled = next.attachmentsEnabled && next.inputs.some(item => item.enabled);
      if (!anyMediaEnabled) {
        historyMediaBox.hidden = true;
      } else if (next.protocol === 'robin') {
        historyMediaBox.hidden = false;
        historyMediaBox.className = 'ggw-history-media is-note';
        historyMediaBox.append(ui.h('p', 'tdesc', en
          ? 'Historical media: Robin protocol always sends only the current turn\'s attachments and omits earlier turns.'
          : zhHant
            ? '歷史附件策略：Robin 協議固定僅發送目前輪次的附件，已完成輪次的舊附件自動省略。'
            : '历史附件策略：Robin 协议固定仅发送当前轮次的附件，已完成轮次的旧附件自动省略。'));
      } else {
        historyMediaBox.hidden = false;
        historyMediaBox.className = 'ggw-history-media';
        const configuredMode: HistoryMediaMode = next.historyMedia ?? 'auto';
        const effectiveMode = next.effectiveHistoryMedia ?? (next.isOfficialGemini ? 'all' : 'latest');
        const head = ui.h('div', 'ggw-history-media-head');
        const titleEl = ui.h('span', 'ggw-history-media-title', en
          ? 'Historical media'
          : zhHant
            ? '歷史附件傳送策略'
            : '历史附件发送策略');
        const effectiveTag = ui.h(
          'span',
          effectiveMode === 'latest' ? 'ggw-tag ok' : 'ggw-tag plan',
          effectiveMode === 'latest'
            ? (en ? 'Active: Latest turn only' : zhHant ? '目前生效：僅發本輪' : '当前生效：仅发本轮')
            : (en ? 'Active: Keep history' : zhHant ? '目前生效：保留歷史' : '当前生效：保留历史'),
        );
        head.append(titleEl, effectiveTag);

        const seg = ui.h('div', 'ggw-seg');
        seg.setAttribute('role', 'radiogroup');
        seg.setAttribute('aria-label', en ? 'Historical media policy' : zhHant ? '歷史附件傳送策略' : '历史附件发送策略');
        const choices: Array<{ mode: HistoryMediaMode; label: string }> = [
          { mode: 'auto', label: en ? 'Auto' : zhHant ? '自動' : '自动' },
          { mode: 'latest', label: en ? 'Latest turn only' : zhHant ? '僅發本輪' : '仅发本轮' },
          { mode: 'all', label: en ? 'Keep history' : zhHant ? '保留歷史' : '保留历史' },
        ];
        for (const choice of choices) {
          const active = configuredMode === choice.mode;
          const btn = ui.button(choice.label, {
            size: 'sm',
            onClick: () => {
              if (choice.mode !== configuredMode) void saveHistoryMedia(choice.mode);
            },
          });
          btn.classList.add('ggw-seg-btn');
          if (active) btn.classList.add('is-active');
          btn.setAttribute('role', 'radio');
          btn.setAttribute('aria-checked', active ? 'true' : 'false');
          btn.setAttribute('data-history-media', choice.mode);
          seg.append(btn);
        }

        let descText: string;
        if (configuredMode === 'auto') {
          if (next.isOfficialGemini) {
            descText = en
              ? 'Auto (Official Gemini API keeps history): preserves cross-turn visual recall and warm prompt cache prefixes with an 18 MB inline payload safeguard; choose "Latest turn only" to cut bandwidth and cold-cache cost.'
              : zhHant
                ? '自動（官方 Gemini API 預設保留歷史）：保留跨輪原圖追問與熱快取前綴，並附帶 18 MB 內聯體積兜底防 413；高頻截圖省流可切「僅發本輪」。'
                : '自动（官方 Gemini API 默认保留历史）：保留跨轮原图追问与热缓存前缀，并附带 18 MB 内联体积兜底防 413；高频截图省流可切「仅发本轮」。';
          } else {
            descText = en
              ? 'Auto (Web2API / RPC sends latest turn only): replaces completed turns\' media with placeholders and skips re-reading/re-uploading old files; choose "Keep history" for cross-turn image comparison.'
              : zhHant
                ? '自動（Web2API／RPC 預設僅發本輪）：已完成輪次的舊附件替換為佔位符且跳過重傳，降低頻寬與反代消耗；需跨輪對比原圖時可切「保留歷史」。'
                : '自动（Web2API／RPC 默认仅发本轮）：已完成轮次的旧附件替换为占位符且跳过重传，降低带宽与反代消耗；需跨轮对比原图时可切「保留历史」。';
          }
        } else if (configuredMode === 'latest') {
          descText = en
            ? 'Latest turn only: omits earlier completed turns\' media with fixed placeholders and skips disk reads, keeping prompt prefixes stable after the next turn while cutting bandwidth and cold-cache cost.'
            : zhHant
              ? '僅發本輪：已完成輪次的附件替換為固定佔位符並跳過讀盤，後續輪次快取前綴保持穩定，大幅降低流量與快取過期重算成本。'
              : '仅发本轮：已完成轮次的附件替换为固定占位符并跳过读盘，后续轮次缓存前缀保持稳定，大幅降低流量与缓存过期重算成本。';
        } else {
          descText = en
            ? 'Keep history: sends historical inline media for cross-turn inspection, with an automatic 18 MB inline safeguard (oldest turns downgraded first) when no upload endpoint is configured.'
            : zhHant
              ? '保留歷史：隨會話保留歷史附件以支援跨輪識圖；未設定自訂上傳端點時自動啟用 18 MB 內聯體積兜底（超限時優先降級最舊歷史輪）。'
              : '保留历史：随会话保留历史附件以支持跨轮识图；未配置自定义上传端点时自动启用 18 MB 内联体积兜底（超限时优先降级最旧历史轮）。';
        }
        const desc = ui.h('p', 'tdesc', descText);
        desc.style.margin = '0';
        historyMediaBox.append(head, seg, desc);
      }

      mirror.replaceChildren();
      if (typeof next.mirrorSubscriptionSpend === 'boolean' || typeof next.estimateRobinTokens === 'boolean') {
        const robinBillingBox = ui.h('div', 'ggw-account-card ggw-billing-card');

        const controlsRow = ui.h('div', 'ggw-billing-controls');

        if (typeof next.estimateRobinTokens === 'boolean') {
          const check = ui.h('input');
          check.type = 'checkbox';
          check.checked = next.estimateRobinTokens;
          check.style.cssText = 'width:16px;height:16px;accent-color:var(--accent);cursor:pointer;margin:0;flex:none';
          check.setAttribute('aria-label', estimateTitle);
          check.addEventListener('change', () => void saveSwitch('pricing-estimate', check), { signal: ctx.signal });

          const checkLabel = ui.h('label');
          checkLabel.style.cssText = 'display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-weight:600;color:var(--ink)';
          const badge = ui.h('span', 'ggw-tag warn', estimateBadgeText);
          checkLabel.append(check, ui.h('span', null, estimateTitle), badge);
          controlsRow.append(checkLabel);
        }

        if (typeof next.mirrorSubscriptionSpend === 'boolean') {
          const toggle = ui.h('input', 'connection-switch');
          toggle.type = 'checkbox';
          toggle.checked = next.mirrorSubscriptionSpend;
          toggle.setAttribute('role', 'switch');
          toggle.setAttribute('aria-label', mirrorTitle);
          toggle.addEventListener('change', () => void saveSwitch('pricing-mirror', toggle), { signal: ctx.signal });
          const wrapper = ui.field(mirrorTitle, toggle);
          wrapper.classList.add('connection-toggle');
          wrapper.style.cssText = 'display:flex;align-items:center;gap:10px;margin:0';
          controlsRow.append(wrapper);
        }

        robinBillingBox.append(controlsRow);
        if (typeof next.estimateRobinTokens === 'boolean') {
          const estDesc = ui.h('p', 'tdesc', estimateHint);
          estDesc.style.margin = '0';
          robinBillingBox.append(estDesc);
        }
        if (typeof next.mirrorSubscriptionSpend === 'boolean') {
          const mirDesc = ui.h('p', 'tdesc', mirrorHint);
          mirDesc.style.margin = '0';
          robinBillingBox.append(mirDesc);
        }
        mirror.append(robinBillingBox);
      }
      }

      if (!opts?.skipPricingFields) {
        const pKey = JSON.stringify(next.definitions);
        if (pKey !== pricingFingerprint) {
          pricingFingerprint = pKey;
          fields.replaceChildren();
          for (const [index, definition] of next.definitions.entries()) {
            const group = ui.h('div', 'ggw-pricing-group');
            group.append(ui.section(
              `${definition.currency} · ${definition.basis === 'equivalent'
                ? (en ? 'Subscription equivalent' : '订阅额度折算计价')
                : (en ? 'Marginal API cost' : '按量费用计价')}`
              + (definition.source ? ` · ${definition.source}` : ''),
            ));
            const grid = ui.h('div', 'ggw-pricing-grid ggw-tabular');
            for (const rule of definition.rules) {
              const title = en ? rule.meter : meterNames[rule.meter] ?? rule.meter.replace('detail:cache_write_', '缓存写入 / ');
              const input = ui.input({ type: 'number', value: String(rule.perMillion) });
              input.min = '0';
              input.step = 'any';
              input.setAttribute('aria-label', title);
              input.addEventListener('input', () => { rateDirty = true; }, { signal: ctx.signal });
              input.addEventListener('change', () => {
                if (!state || !input.checkValidity() || !input.value.trim()) return;
                const definitions = structuredClone(state.definitions).map(value => {
                  const { timeWindows: _, ...editable } = value;
                  return { ...editable, models: [state!.model], source: 'webui' };
                });
                definitions[index].rules.find(value => value.meter === rule.meter)!.perMillion = Number(input.value);
                void save(definitions);
              }, { signal: ctx.signal });
              grid.append(ui.field(title, input));
            }
            group.append(grid);
            if (definition.inputBands?.length || definition.timeWindows?.length) {
              group.append(ui.msgline(en
                ? 'Context tiers (>200K) / time windows are included in the full rules.'
                : '含长上下文阶梯（>200K）或时段规则，详见下方完整计价规则。'));
            }
            fields.append(group);
          }

          if (!next.definitions.length) {
            fields.append(ui.msgline(en
              ? 'No published price for this model; only token usage will be recorded.'
              : '暂无该模型的已知公开价格，仅记录用量（可在下方手动填写 JSON 规则）。'));
          }
        }
        if (!jsonDirty) raw.value = JSON.stringify(next.definitions, null, 2);
      }
    }

    async function runMutation(
      work: (seq: number) => Promise<void>,
      onError?: (seq: number) => void,
    ): Promise<void> {
      const seq = ++mutationSeq;
      queuedMutations++;
      saving = true;
      try {
        await enqueueMutation(async () => {
          if (ctx.signal.aborted) return;
          await work(seq);
        });
      } catch (error) {
        if (seq === mutationSeq && !ctx.signal.aborted) {
          onError?.(seq);
          report(error);
        }
      } finally {
        queuedMutations = Math.max(0, queuedMutations - 1);
        saving = queuedMutations > 0;
        if (!saving && pendingRefresh && !ctx.signal.aborted) {
          pendingRefresh = false;
          queueMicrotask(() => { void refresh(); });
        }
      }
    }

    async function refresh() {
      if (ctx.signal.aborted) return;
      if (busy || saving) {
        pendingRefresh = true;
        return;
      }
      const startMutationSeq = mutationSeq;
      const seq = ++refreshSeq;
      busy = true;
      try {
        const next = await ctx.invoke<ModelSettings>('pricing-state', [{ name }]);
        if (ctx.signal.aborted || saving || startMutationSeq !== mutationSeq || seq !== refreshSeq) return;
        paint(next, { skipPricingFields: jsonDirty || rateDirty });
      } catch (error) {
        if (!ctx.signal.aborted && !saving && startMutationSeq === mutationSeq) report(error);
      } finally {
        busy = false;
        if (pendingRefresh && !saving && !ctx.signal.aborted) {
          pendingRefresh = false;
          queueMicrotask(() => { void refresh(); });
        }
      }
    }

    async function refreshCatalog() {
      if (ctx.signal.aborted) return;
      refreshBtn.disabled = true;
      status.textContent = en ? 'Fetching model declarations & prices…' : '正在从目录获取模型声明格式与公开价格…';
      status.classList.remove('bad');
      try {
        await runMutation(async (seq) => {
          const next = await ctx.invoke<ModelSettings>('refresh-catalog', [{ name }]);
          if (ctx.signal.aborted) return;
          state = next;
          if (seq === mutationSeq) {
            fingerprint = '';
            pricingFingerprint = '';
            paint(next, { skipPricingFields: jsonDirty || rateDirty });
            status.textContent = en
              ? `Loaded ${next.input.length} declared formats (${next.catalogSource}).`
              : `已同步 ${next.input.length} 项声明格式（来源：${next.catalogSource === 'baseline' ? '内置基线' : next.catalogSource}）。`;
          }
        });
      } finally {
        refreshBtn.disabled = false;
      }
    }

    async function applyManualModel(targetModel: string) {
      if (!state || ctx.signal.aborted) return;
      fillHydrogenBtn.disabled = true;
      status.classList.remove('bad');
      try {
        syncHostModelInput(targetModel);
        await runMutation(async (seq) => {
          const next = await ctx.invoke<ModelSettings>('model-select', [{ name, model: targetModel }]);
          if (ctx.signal.aborted) return;
          state = next;
          if (seq === mutationSeq) {
            fingerprint = '';
            pricingFingerprint = '';
            paint(next, { skipPricingFields: jsonDirty || rateDirty });
            status.textContent = en
              ? `Filled ${targetModel} (click Save below if editing connection).`
              : zhHant
                ? `已填入 ${targetModel}（若在編輯頁，請同步確認頁面底部「儲存」）。`
                : `已填入 ${targetModel}（若在编辑页，请同步确认页面底部「保存」）。`;
            status.classList.remove('bad');
          }
        }, () => {
          if (state) renderManualRoute(state);
        });
      } finally {
        if (state) renderManualRoute(state);
      }
    }

    async function saveHistoryMedia(mode: HistoryMediaMode) {
      if (!state || ctx.signal.aborted) return;
      await runMutation(async (seq) => {
        const next = await ctx.invoke<ModelSettings>('history-media-save', [{ name, mode }]);
        if (ctx.signal.aborted) return;
        state = next;
        if (seq === mutationSeq) {
          fingerprint = '';
          paint(next, { skipPricingFields: jsonDirty || rateDirty });
          status.textContent = en ? 'Connection draft updated (click Save below)' : zhHant ? '已更新端點草稿（請點擊頁面底部「儲存」生效）' : '已更新端点草稿（请点击页面底部「保存」生效）';
          status.classList.remove('bad');
        }
      }, () => {
        if (state) {
          fingerprint = '';
          paint(state, { skipPricingFields: jsonDirty || rateDirty });
        }
      });
    }

    async function saveSwitch(
      method: 'input-save' | 'pricing-mirror' | 'pricing-estimate',
      toggle: HTMLInputElement,
      args: Record<string, unknown> = {},
    ) {
      if (!state || ctx.signal.aborted) {
        toggle.checked = !toggle.checked;
        return;
      }
      const desired = toggle.checked;
      const modelAtClick = findHostControls().hostModelInput?.value.trim() || state.model;
      toggle.disabled = true;
      if (method === 'input-save' && args.kind === 'image') {
        syncHostImageSwitch(desired);
      }
      try {
        await runMutation(async (seq) => {
          const next = await ctx.invoke<ModelSettings>(method, [{ ...args, name, model: modelAtClick, enabled: desired }]);
          if (ctx.signal.aborted) return;
          state = next;
          if (seq === mutationSeq) {
            fingerprint = '';
            paint(next, { skipPricingFields: jsonDirty || rateDirty });
            status.textContent = en ? 'Connection draft updated (click Save below)' : '已更新端点草稿（请点击页面底部「保存」生效）';
            status.classList.remove('bad');
          }
        }, () => {
          if (state) {
            fingerprint = '';
            paint(state, { skipPricingFields: jsonDirty || rateDirty });
          } else {
            toggle.checked = !desired;
          }
        });
      } finally {
        toggle.disabled = false;
      }
    }

    async function saveImageFromHost(enabled: boolean) {
      if (!state || ctx.signal.aborted) return;
      const modelAtClick = findHostControls().hostModelInput?.value.trim() || state.model;
      await runMutation(async (seq) => {
        const next = await ctx.invoke<ModelSettings>('input-save', [{ name, model: modelAtClick, kind: 'image', enabled }]);
        if (ctx.signal.aborted) return;
        state = next;
        if (seq === mutationSeq) {
          fingerprint = '';
          paint(next, { skipPricingFields: jsonDirty || rateDirty });
          status.textContent = en ? 'Connection draft updated (click Save below)' : '已更新端点草稿（请点击页面底部「保存」生效）';
          status.classList.remove('bad');
        }
      }, () => {
        if (state) {
          fingerprint = '';
          paint(state, { skipPricingFields: jsonDirty || rateDirty });
        }
      });
    }

    async function save(definitions: unknown[], fromJson = false) {
      if (!state || ctx.signal.aborted) return;
      const modelAtClick = findHostControls().hostModelInput?.value.trim() || state.model;
      await runMutation(async (seq) => {
        const next = await ctx.invoke<ModelSettings>('pricing-save', [{ name, model: modelAtClick, definitions }]);
        if (ctx.signal.aborted) return;
        state = next;
        rateDirty = false;
        if (fromJson) jsonDirty = false;
        if (seq === mutationSeq) {
          fingerprint = '';
          pricingFingerprint = '';
          paint(next);
          status.textContent = en ? 'Custom prices updated (click Save below)' : '已更新自定义价格（请点击页面底部「保存」生效）';
          status.classList.remove('bad');
        }
      });
    }

    async function saveRaw() {
      try {
        const value: unknown = JSON.parse(raw.value);
        if (!Array.isArray(value)) throw new Error(en ? 'JSON array required' : '需要 JSON 数组格式');
        await save(value, true);
      } catch (error) {
        report(error);
      }
    }

    async function resetPrices() {
      if (!state || ctx.signal.aborted) return;
      const modelAtClick = findHostControls().hostModelInput?.value.trim() || state.model;
      await runMutation(async (seq) => {
        const next = await ctx.invoke<ModelSettings>('pricing-reset', [{ name, model: modelAtClick }]);
        if (ctx.signal.aborted) return;
        state = next;
        jsonDirty = false;
        rateDirty = false;
        if (seq === mutationSeq) {
          fingerprint = '';
          pricingFingerprint = '';
          paint(next);
          status.textContent = en ? 'Restored automatic prices (click Save below)' : '已恢复自动价格（请点击页面底部「保存」生效）';
          status.classList.remove('bad');
        }
      });
    }

    subscribePanelSync((ev) => {
      if (ev.instanceName !== name || ctx.signal.aborted) return;
      if (ev.kind === 'gateway' || ev.kind === 'quota' || ev.kind === 'routing') {
        void refresh();
      }
    }, ctx.signal);

    raw.addEventListener('input', () => { jsonDirty = true; }, { signal: ctx.signal });
    ctx.guardLeave(() => (jsonDirty || rateDirty ? (en ? 'Unapplied model setting changes' : '模型计价修改尚未应用') : null));
    bindHostControls();
    await refresh();
    ctx.interval(() => { void refresh(); }, 1000);
  },
};
