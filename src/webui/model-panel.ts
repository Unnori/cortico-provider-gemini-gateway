import type { WebUiPanel, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { HistoryMediaMode } from '../options.ts';
import type { InputKind, ModelSettings } from './model-settings.ts';
import { svgIcon } from './icons.ts';
import { sessionPanel, fillSlider } from './session-panel.ts';
import { broadcastPanelSync, subscribePanelSync } from './panel-sync.ts';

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
    const pricingModePill = ui.h('span', 'ggw-tag', en ? 'Auto' : zhHant ? '自動計價' : '自动计价');
    const refreshBtn = ui.button(en ? 'Refresh formats & prices' : zhHant ? '重新整理格式與價格' : '获取声明格式与价格', {
      size: 'sm',
      onClick: () => void refreshCatalog(),
    });
    headerRow.append(label, pricingModePill, refreshBtn);

    const inputTypes = ui.h('p', 'tdesc');
    const sourceNote = ui.h('p', 'tdesc');
    const routeNote = ui.h('p', 'tdesc ggw-route-note');
    const tr = (zh:string, hant:string, english:string) => en ? english : zhHant ? hant : zh;
    const lastRoute = ui.h('p', 'tdesc ggw-last-route');
    lastRoute.hidden = true;
    lastRoute.setAttribute('role','status');
    function paintReceipt(next:ModelSettings) {
      const r = next.routing?.receipt;
      lastRoute.hidden = !r;
      if (!r) { lastRoute.textContent = ''; return; }
      const level = (n?:number) => formatThinkingLevel(n,en,zhHant) ?? '—';
      const via = r.reason === 'free' ? tr('Free 兼容','Free 相容','Free compatibility')
        : r.reason === 'quota' ? tr('额度降级','額度降級','Quota fallback') : '';
      const actual = /^used auto model selection$/i.test(r.attribution ?? '')
        ? tr('Auto（具体模型未披露）','Auto（具體模型未披露）','Auto (model undisclosed)')
        : r.attribution || tr('未知','未知','Unknown');
      lastRoute.textContent = [
        `${tr('最近一次','最近一次','Last attempt')}: ${r.preference} → ${r.effective}`,via,
        `${tr('上游','上游','Backend')}: ${actual}`, `${level(r.requestedLevel)} → ${level(r.resolvedLevel)}`,
        r.verification === 'confirmed' ? tr('请求策略已确认','請求策略已確認','Route verified')
          : r.verification === 'different' ? tr('路由有差异','路由有差異','Route changed') : tr('归属未确认','歸屬未確認','Unverified'),
        r.completed ? tr('上游已完成','上游已完成','Completed') : tr('未确认完成','未確認完成','Completion unknown'),
        r.delivered ? tr('已交付','已交付','Delivered') : tr('未交付','未交付','Not delivered'),
      ].filter(Boolean).join(' · ');
    }
    const tierNotice = ui.h('div', 'ggw-tier-notice');
    tierNotice.hidden = true;
    const manualRouteText = ui.h('span', 'ggw-manual-route-text');
    const manualRouteBar = ui.h('div', 'ggw-manual-route');
    manualRouteBar.hidden = true;
    manualRouteBar.append(manualRouteText);
    const switches = ui.h('div', 'ggw-input-switches');
    switches.setAttribute('role', 'group');
    switches.setAttribute('aria-label', en ? 'Accepted input types' : zhHant ? '接受的輸入類型' : '接受的输入类型');

    const historyMediaBox = ui.h('div', 'ggw-history-media');
    historyMediaBox.hidden = true;
    const robinMediaNote = ui.h('p', 'tdesc');
    const attachmentRow = ui.h('label', 'ggw-attachment-limit');
    const attachmentSlider = ui.h('input');
    attachmentSlider.type = 'range';
    attachmentSlider.min = '1';
    attachmentSlider.step = '1';
    const attachmentCount = ui.h('span', 'ggw-attachment-count');
    attachmentCount.setAttribute('aria-hidden', 'true');
    attachmentRow.append(
      ui.h('span', 'ggw-history-media-title', en ? 'Files per request' : zhHant ? '單次附件上限' : '单次附件上限'),
      attachmentSlider,
      attachmentCount,
    );
    attachmentRow.firstElementChild?.prepend(svgIcon(ctx.root.ownerDocument,'nori-clip',16));
    function showAttachmentCount() {
      const n = attachmentSlider.value;
      const text = en ? `${n} ${n === '1' ? 'file' : 'files'}` : `${n} 件`;
      attachmentCount.textContent = text;
      fillSlider(attachmentSlider,text);
    }
    let previewingLimit = false;
    attachmentSlider.addEventListener('input', () => {
      previewingLimit = Number(attachmentSlider.value) !== state?.robinAttachmentLimit?.value;
      showAttachmentCount();
    }, { signal: ctx.signal });
    attachmentSlider.addEventListener('change', () => {
      previewingLimit = false;
      if (state?.robinAttachmentLimit) void saveMediaSetting({ limit: Number(attachmentSlider.value) });
    }, { signal: ctx.signal });

    const formatDetails = ui.h('details', 'ggw-details');
    formatDetails.append(
      ui.h('summary', null, en ? 'Declared formats' : zhHant ? '檢視模型聲明的格式' : '查看模型声明的格式'),
      inputTypes,
      sourceNote,
    );

    const info = ui.h('p', 'tdesc', en
      ? 'USD / 1M tokens. Automatic rates follow this model and mode; changes save with the connection.'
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
      ? 'Applies to new calls as a subscription estimate; manual Actual spend rates take precedence.'
      : zhHant
        ? '對新呼叫生效，金額為訂閱估算；手動設定的實際支出費率優先。'
        : '对新调用生效，金额为订阅估算；手动设置的实际支出费率优先。';
    const estimateTitle = en
      ? 'Local Robin token estimate'
      : zhHant
        ? '本機 Token 估算兜底'
        : '本地 Token 估算兜底';
    const estimateBadgeText = en ? 'Estimated' : zhHant ? '估測值' : '估测值';
    const estimateHint = en
      ? 'Local text approximation only (not upstream usage; cache hits and hidden reasoning are excluded) so cumulative stats and spend estimates work.'
      : zhHant
        ? '僅為本機文本近似估算（非上游實測，不含快取命中與隱藏思考），用於累計用量與折算金額。'
        : '仅为本地文本近似估算（非上游实测，不含缓存命中与隐藏思考），用于累计用量与折算金额。';
    const statefulTitle = en
      ? 'Stateful continuation'
      : zhHant
        ? '同會話增量續接'
        : '同会话增量续接';
    const statefulBadgeText = en ? 'Saves quota' : zhHant ? '省額' : '省额';
    const statefulHint = en
      ? 'Reuse a matching remote conversation. When off, every turn sends the full context.'
      : zhHant
        ? '歷史匹配時只傳送新增內容，關閉後每輪傳送完整上下文。'
        : '历史匹配时只发送新增内容，关闭后每轮发送完整上下文。';
    const telemetryTitle = en
      ? 'Local quota delta telemetry'
      : zhHant
        ? '本機額度快照對照'
        : '本地额度快照对照';
    const telemetryBadgeText = en ? 'Local' : zhHant ? '本機' : '本地';
    const telemetryHint = en
      ? 'Logs post-turn GetUsageInfo percentage deltas with session reuse state in stateDir; excludes keys, emails, and prompts.'
      : zhHant
        ? '回合結束後於 stateDir 非同步記錄 GetUsageInfo 百分比變化與續接對照，不含密鑰、信箱與提示詞。'
        : '回合结束后在 stateDir 异步记录 GetUsageInfo 百分比变化与续接对照，不含密钥、邮箱与提示词。';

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

    const pricing=ui.h('details','ggw-details');
    pricing.append(ui.h('summary',null,en?'Pricing & route details':zhHant?'計價與路由詳情':'计价与路由详情'),headerRow,routeNote,formatDetails,info,fields,actions,advanced);
    const settings=ui.h('details','ggw-details');
    settings.append(ui.h('summary',null,tr('路由、续接与用量统计','路由、續接與用量統計','Routing, continuation & usage')),mirror);
    const session=sessionPanel(ctx);
    ctx.root.append(session.root,lastRoute,tierNotice,manualRouteBar,switches,historyMediaBox,settings,pricing);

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
    const reorderedModelBodies = new WeakSet<HTMLElement>();
    let refreshHostAdvancedBadge: (() => void) | undefined;
    let mutationChain: Promise<void> = Promise.resolve();

    function enqueueMutation(work: () => Promise<void>): Promise<void> {
      const next = mutationChain.then(work, work);
      mutationChain = next.catch(() => {});
      return next;
    }

    type HostImageControl = HTMLInputElement | HTMLSelectElement;

    function isHostImageSelect(el: Element): el is HTMLSelectElement {
      if (el.tagName.toLowerCase() !== 'select') return false;
      const select = el as HTMLSelectElement;
      const rawOptions = select.options
        ? Array.from(select.options)
        : Array.from(select.children ?? []).filter(child => child.tagName?.toLowerCase() === 'option') as HTMLOptionElement[];
      return rawOptions.length === 2 && rawOptions[0]?.value === 'true' && rawOptions[1]?.value === 'false';
    }

    function readHostImageControl(ctrl: HostImageControl): boolean {
      return ctrl.tagName.toLowerCase() === 'select'
        ? ctrl.value === 'true'
        : (ctrl as HTMLInputElement).checked;
    }

    function writeHostImageControl(ctrl: HostImageControl, enabled: boolean): boolean {
      if (ctrl.tagName.toLowerCase() === 'select') {
        const next = String(enabled);
        if (ctrl.value === next) return false;
        ctrl.value = next;
        return true;
      }
      const checkbox = ctrl as HTMLInputElement;
      if (checkbox.checked === enabled) return false;
      checkbox.checked = enabled;
      return true;
    }

    function findHostControls(): {
      modelFoldBody: HTMLElement | null;
      hostImageControl: HostImageControl | null;
      hostModelInput: HTMLInputElement | null;
    } {
      const flow = ctx.root.closest('.connection-flow');
      if (!flow) return { modelFoldBody: null, hostImageControl: null, hostModelInput: null };
      let hostImageControl: HostImageControl | null = flow.querySelector<HTMLInputElement>(
        ':scope > .connection-step > .connection-section > .foldbody > .connection-toggle input.connection-switch[type="checkbox"]',
      );
      if (!hostImageControl) {
        const candidateSelects = flow.querySelectorAll<HTMLSelectElement>(
          ':scope > .connection-step > .connection-section > .foldbody > .fieldrow select, :scope > .connection-step > .connection-section > .foldbody > .connection-field select, :scope > .connection-step > .connection-section > .foldbody > label select',
        );
        for (const sel of candidateSelects) {
          if (isHostImageSelect(sel)) {
            hostImageControl = sel;
            break;
          }
        }
      }
      const hostImageRow = hostImageControl?.closest<HTMLElement>('.connection-field')
        ?? hostImageControl?.closest<HTMLElement>('.fieldrow')
        ?? hostImageControl?.closest<HTMLElement>('.connection-toggle')
        ?? hostImageControl?.closest<HTMLElement>('label');
      if (hostImageRow?.dataset) hostImageRow.dataset.ggwHostImage = '1';
      const imageFoldBody = hostImageControl?.closest<HTMLElement>('.foldbody') ?? null;
      const hostModelInput = imageFoldBody
        ? imageFoldBody.querySelector<HTMLInputElement>(':scope > .connection-field input[type="text"]')
        : flow.querySelector<HTMLInputElement>(
            ':scope > .connection-step > .connection-section > .foldbody > .connection-field input[type="text"]',
          );
      const modelFoldBody = imageFoldBody ?? hostModelInput?.closest<HTMLElement>('.foldbody') ?? null;
      return { modelFoldBody, hostImageControl, hostModelInput };
    }

    function scheduleHostRefresh(delayMs: number) {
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
    }

    /**
     * Progressively enhances the host `blocks.model` section (following gemini-enterprise):
     * 1. Places the "Fetch models" bar at the top above the Model field so users load -> pick naturally.
     * 2. Folds optional numeric generation parameters (temperature, max output tokens, context window)
     *    into a collapsed-by-default disclosure drawer with a live "Custom" indicator.
     */
    function enhanceHostModelBlock(modelFoldBody: HTMLElement | null) {
      if (!modelFoldBody || !modelFoldBody.children) return;
      const directChildren = Array.from(modelFoldBody.children) as HTMLElement[];

      // 1. Move "Fetch models" bar ahead of the Model input row.
      const modelFieldRow = directChildren.find(
        el => el.classList?.contains('connection-field') && Boolean(el.querySelector?.('input[type="text"]')),
      );
      const fetchRow = directChildren.find(
        el => el.classList?.contains('rowbar') && el.classList?.contains('connection-test'),
      );
      if (
        modelFieldRow
        && fetchRow
        && typeof modelFieldRow.before === 'function'
        && !reorderedModelBodies.has(modelFoldBody)
        && modelFoldBody.dataset?.ggwReordered !== '1'
      ) {
        reorderedModelBodies.add(modelFoldBody);
        if (modelFoldBody.dataset) modelFoldBody.dataset.ggwReordered = '1';
        modelFieldRow.before(fetchRow);
      }

      // 2. Fold optional numeric generation knobs (Temperature, Max output tokens, Context window).
      if (!modelFoldBody.querySelector?.('.ggw-host-advanced')) {
        const currentChildren = Array.from(modelFoldBody.children) as HTMLElement[];
        const optionalNodes: HTMLElement[] = [];
        let firstOptional: HTMLElement | null = null;
        for (let i = 0; i < currentChildren.length; i++) {
          const el = currentChildren[i];
          const isNumericField = Boolean(
            el.classList?.contains('connection-field') && el.querySelector?.('input[type="number"]'),
          );
          if (isNumericField) {
            firstOptional ??= el;
            optionalNodes.push(el);
            const nextEl = currentChildren[i + 1];
            if (nextEl?.classList?.contains('msgline')) {
              optionalNodes.push(nextEl);
              i++;
            }
          }
        }
        if (firstOptional && optionalNodes.length > 0 && typeof firstOptional.before === 'function') {
          const wrap = ui.h('div', 'ggw-host-advanced');
          const advFold = ui.h('details', 'ggw-fold');
          const advSummary = ui.h('summary', '');
          if (typeof document !== 'undefined') {
            advSummary.append(svgIcon(document, 'nori-caret-right', 13, 'ggw-fold-caret'));
          }
          const advTail = ui.h('span', 'ggw-fold-tail');
          advSummary.append(
            ui.h(
              'span',
              'ggw-fold-label',
              en ? 'Advanced generation parameters' : zhHant ? '進階生成參數' : '高级生成参数',
            ),
            advTail,
          );
          const advBody = ui.h('div', 'ggw-fold-body');
          advBody.append(
            ui.h(
              'p',
              'ggw-desc',
              en
                ? 'Optional temperature, max output tokens, and context window overrides. Blank fields use model defaults.'
                : zhHant
                  ? '溫度、最大輸出與上下文上限等可選覆寫；留空時沿用模型預設值。'
                  : '温度、最大输出与上下文上限等可选覆写；留空时沿用模型默认值。',
            ),
          );
          firstOptional.before(wrap);
          for (const node of optionalNodes) advBody.append(node);
          advFold.append(advSummary, advBody);
          wrap.append(advFold);

          const numericInputs = optionalNodes
            .map(node => node.querySelector?.<HTMLInputElement>('input[type="number"]') ?? null)
            .filter((el): el is HTMLInputElement => Boolean(el));
          const updateCustomBadge = () => {
            const hasAny = numericInputs.some(input => input.value.trim() !== '');
            advTail.replaceChildren();
            if (hasAny) {
              advTail.append(
                ui.h('span', 'ggw-tag primary', en ? 'Custom' : zhHant ? '已自訂' : '已自定义'),
              );
            }
          };
          refreshHostAdvancedBadge = updateCustomBadge;
          for (const input of numericInputs) {
            if (boundHostElements.has(input)) continue;
            boundHostElements.add(input);
            input.addEventListener('input', () => {
              updateCustomBadge();
              scheduleHostRefresh(180);
            }, { signal: ctx.signal });
            input.addEventListener('change', () => {
              updateCustomBadge();
              scheduleHostRefresh(0);
            }, { signal: ctx.signal });
          }
          updateCustomBadge();
        }
      } else {
        refreshHostAdvancedBadge?.();
      }
    }

    function syncHostImageSwitch(enabled: boolean, notifyDraft = true) {
      const { hostImageControl } = findHostControls();
      if (!hostImageControl || !writeHostImageControl(hostImageControl, enabled)) return;
      syncingHostSwitch = true;
      try {
        if (notifyDraft) hostImageControl.dispatchEvent(new Event('change'));
      } finally {
        syncingHostSwitch = false;
      }
    }

    function bindHostControls() {
      const { modelFoldBody, hostImageControl, hostModelInput } = findHostControls();
      enhanceHostModelBlock(modelFoldBody);
      if (hostImageControl && !boundHostElements.has(hostImageControl)) {
        boundHostElements.add(hostImageControl);
        hostImageControl.addEventListener('change', () => {
          if (syncingHostSwitch || ctx.signal.aborted) return;
          const desired = readHostImageControl(hostImageControl);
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
        hostModelInput.addEventListener('input', () => scheduleHostRefresh(180), { signal: ctx.signal });
        hostModelInput.addEventListener('change', () => {
          refreshHostAdvancedBadge?.();
          scheduleHostRefresh(0);
        }, { signal: ctx.signal });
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
          ? `${hint.planLabel} tier context limit: ${hint.limitLabel} (${hint.recommendedTokens} tokens). Adjust "Context window" above as needed.`
          : withinLimit
            ? `${hint.planLabel} tier limit ${hint.limitLabel} (${hint.recommendedTokens} tokens); configured ${configured} tokens is within range.`
            : `${hint.planLabel} tier limit ${hint.limitLabel} (${hint.recommendedTokens} tokens) is below configured ${configured} tokens; lower "Context window" to ${hint.recommendedTokens} or less.`;
      } else if (zhHant) {
        tierNotice.textContent = configured === null
          ? `${hint.planLabel} 層級上下文上限 ${hint.limitLabel}（${hint.recommendedTokens} tokens），請按需調整上方「上下文視窗」。`
          : withinLimit
            ? `${hint.planLabel} 層級上限 ${hint.limitLabel}（${hint.recommendedTokens} tokens），目前設定（${configured} tokens）在範圍內。`
            : `${hint.planLabel} 層級上限 ${hint.limitLabel}（${hint.recommendedTokens} tokens），小於目前設定（${configured} tokens），請調降至 ${hint.recommendedTokens} 或以下。`;
      } else {
        tierNotice.textContent = configured === null
          ? `${hint.planLabel} 层级上下文上限 ${hint.limitLabel}（${hint.recommendedTokens} tokens），请按需调整上方「上下文窗口」。`
          : withinLimit
            ? `${hint.planLabel} 层级上限 ${hint.limitLabel}（${hint.recommendedTokens} tokens），当前配置（${configured} tokens）在范围内。`
            : `${hint.planLabel} 层级上限 ${hint.limitLabel}（${hint.recommendedTokens} tokens），小于当前配置（${configured} tokens），请调降至 ${hint.recommendedTokens} 或以下。`;
      }
      tierNotice.hidden = false;
    }

    function renderManualRoute(next: ModelSettings) {
      const legacy = /^(?:models\/)?gemini-(?:4-hydrogen|hydrogen|robin-fast)$/i.test(next.model);
      manualRouteBar.hidden = next.protocol !== 'robin' || !legacy;
      if (next.routing?.strict) {
        manualRouteText.textContent = tr('严格模式不会将 Hydrogen 改为 Helium，请明确选择模型。',
          '嚴格模式不會將 Hydrogen 改為 Helium，請明確選擇模型。','Strict mode does not migrate Hydrogen. Select Helium explicitly.');
        return;
      }
      manualRouteText.textContent = en
        ? 'Hydrogen is preferred across accounts. If unavailable, an authorized Helium route may be used.'
        : zhHant
          ? '優先尋找有權使用 Hydrogen 的帳號。找不到時，僅允許改用目錄已授權的 Helium。'
          : '优先寻找有权使用 Hydrogen 的账号。找不到时，仅允许改用目录已授权的 Helium。';
    }

    function paint(next: ModelSettings, opts?: { skipPricingFields?: boolean }) {
      if (next.session) session.sync(next.session);
      state = next;
      bindHostControls();
      const imageSetting = next.inputs.find(item => item.kind === 'image');
      const imageEnabled = Boolean(imageSetting?.enabled);
      const imageConfigurable = Boolean(imageSetting?.available);
      syncHostImageSwitch(imageEnabled, imageConfigurable || imageEnabled);

      const { definitions: _defs, overrides: _overrides, ...topState } = next;
      const topKey = JSON.stringify(topState);
      if (topKey !== fingerprint) {
        fingerprint = topKey;

      label.textContent = next.model || '—';
      pricingModePill.textContent = next.automatic
        ? (en ? 'Auto pricing' : zhHant ? '自動計價' : '自动计价')
        : (en ? 'Custom pricing' : zhHant ? '自訂計價' : '自定义计价');
      pricingModePill.className = next.automatic ? 'ggw-tag' : 'ggw-tag warn';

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
      paintReceipt(next);
      renderManualRoute(next);

      const inferred = next.inputs.some(s => s.inferred);
      inputTypes.textContent = inferred ? (en ? 'No model declaration. Choose which Robin inputs to send using the switches above.'
        : zhHant ? '模型尚未聲明輸入格式，可用上方開關選擇要傳送的附件類型。'
          : '模型尚未声明输入格式，可用上方开关选择要发送的附件类型。') : next.input.join(', ')
        || (en ? 'No format declarations yet. Click "Refresh formats & prices".' : '暂未获得声明，请点击上方「获取声明格式与价格」或先选择模型。');
      sourceNote.textContent = !inferred && next.catalogSource !== 'unknown'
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

        const title = !setting.declared && !setting.available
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
        const icons={image:'nori-peaks',audio:'nori-waveform',video:'nori-film',file:'nori-paper'} as const;
        wrapper.prepend(svgIcon(ctx.root.ownerDocument,icons[setting.kind],16));
        wrapper.classList.add('connection-toggle');
        wrapper.title = title;
        toggle.addEventListener('change', () => void saveSwitch('input-save', toggle, { kind: setting.kind }), { signal: ctx.signal });
        switches.append(wrapper);
      }

      const anyMediaEnabled = next.attachmentsEnabled && next.inputs.some(item => item.enabled);
      if (!anyMediaEnabled) {
        historyMediaBox.hidden = true;
        historyMediaBox.replaceChildren();
      } else if (next.protocol === 'robin') {
        historyMediaBox.hidden = false;
        historyMediaBox.className = 'ggw-history-media is-note';
        const limit = next.robinAttachmentLimit;
        if (limit) {
          // Keep focus on the native slider across arrow-key changes and draft saves.
          if (historyMediaBox.children[0] !== attachmentRow) {
            historyMediaBox.replaceChildren(attachmentRow, robinMediaNote);
            previewingLimit = false;
          }
          if (!previewingLimit) {
            attachmentSlider.max = String(limit.max);
            attachmentSlider.value = String(limit.value);
            showAttachmentCount();
          }
          const size = limit.totalMiB
            ? (en ? ` (${limit.totalMiB} MiB total)` : `，${zhHant ? '合計' : '合计'}最多 ${limit.totalMiB} MiB`)
            : '';
          robinMediaNote.textContent = en
            ? `Robin sends only this turn’s files${size}. Newer files take priority.`
            : zhHant
              ? `Robin 僅傳送本輪附件${size}，超限時優先保留較新的附件。`
              : `Robin 仅发送本轮附件${size}，超限时优先保留较新的附件。`;
        } else {
          robinMediaNote.textContent = en ? 'Robin sends only this turn’s files.' : zhHant ? 'Robin 僅傳送本輪附件。' : 'Robin 仅发送本轮附件。';
          historyMediaBox.replaceChildren(robinMediaNote);
        }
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
          'ggw-tag',
          effectiveMode === 'latest'
            ? (en ? 'Latest turn only' : zhHant ? '目前：僅發本輪' : '当前：仅发本轮')
            : (en ? 'Keep history' : zhHant ? '目前：保留歷史' : '当前：保留历史'),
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
              if (choice.mode !== configuredMode) void saveMediaSetting({ mode: choice.mode });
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
          descText = next.isOfficialGemini
            ? (en
              ? 'Official Gemini API keeps history by default (18 MB inline safeguard); switch to "Latest turn only" to save bandwidth.'
              : zhHant
                ? '官方 API 預設保留歷史（附 18 MB 內聯兜底）；高頻截圖省流可切「僅發本輪」。'
                : '官方 API 默认保留历史（附 18 MB 内联兜底）；高频截图省流可切「仅发本轮」。')
            : (en
              ? 'Web2API / RPC sends only the latest turn by default; switch to "Keep history" for cross-turn comparison.'
              : zhHant
                ? 'Web2API／RPC 預設僅發本輪以省流；需跨輪對比原圖時可切「保留歷史」。'
                : 'Web2API／RPC 默认仅发本轮以省流；需跨轮对比原图时可切「保留历史」。');
        } else if (configuredMode === 'latest') {
          descText = en
            ? 'Replaces completed turns\' media with placeholders and skips re-reading old files.'
            : zhHant
              ? '已完成輪次的附件替換為佔位符並跳過讀盤，降低流量與重算開銷。'
              : '已完成轮次的附件替换为占位符并跳过读盘，降低流量与重算开销。';
        } else {
          descText = en
            ? 'Keeps historical media for cross-turn recall with an automatic 18 MB inline safeguard.'
            : zhHant
              ? '隨會話保留歷史附件以支援跨輪識圖，未設上傳端點時自動啟用 18 MB 內聯兜底。'
              : '随会话保留历史附件以支持跨轮识图，未设上传端点时自动启用 18 MB 内联兜底。';
        }
        const desc = ui.h('p', 'tdesc', descText);
        historyMediaBox.replaceChildren(head, seg, desc);
      }

      mirror.replaceChildren();
      if (
        next.routing || typeof next.mirrorSubscriptionSpend === 'boolean'
        || typeof next.estimateRobinTokens === 'boolean'
        || typeof next.robinStatefulSession === 'boolean'
        || typeof next.robinQuotaTelemetry === 'boolean'
      ) {
        const optionList = ui.h('div', 'ggw-option-list');
        const routeSwitches: HTMLInputElement[] = [];

        const addOptionRow = (opts: {
          title: string;
          desc: string;
          badge?: { text: string; tone?: '' | 'primary' | 'warn' };
          checked: boolean;
          method: 'robin-session-save' | 'quota-telemetry-save' | 'pricing-estimate' | 'pricing-mirror' | 'robin-routing-save';
          key?: 'strictModelRouting' | 'robinQuotaAutoFallback';
          disabled?: boolean;
        }) => {
          const row = ui.h('div', 'ggw-option-row');
          const main = ui.h('div', 'ggw-option-main');
          const head = ui.h('div', 'ggw-option-head');
          head.append(ui.h('span', 'ggw-option-title', opts.title));
          if (opts.badge) {
            head.append(ui.h('span', opts.badge.tone ? `ggw-tag ${opts.badge.tone}` : 'ggw-tag', opts.badge.text));
          }
          main.append(head, ui.h('p', 'ggw-option-desc', opts.desc));

          const toggle = ui.h('input', 'connection-switch');
          toggle.type = 'checkbox';
          toggle.checked = opts.checked;
          toggle.setAttribute('role', 'switch');
          toggle.setAttribute('aria-label', opts.title);
          toggle.disabled = !!opts.disabled;
          if (opts.key) {
            toggle.name = opts.key;
            routeSwitches.push(toggle);
          }
          toggle.addEventListener('change', async () => {
            if (opts.key) for (const item of routeSwitches) item.disabled = true;
            try {
              await saveSwitch(opts.method, toggle, opts.key ? {key:opts.key} : {});
            } finally {
              if (opts.key) for (const item of routeSwitches) {
                item.disabled = item.name === 'robinQuotaAutoFallback' && !!state?.routing?.strict;
              }
            }
          }, { signal: ctx.signal });

          const ctrl = ui.h('div', 'ggw-option-control');
          ctrl.append(toggle);
          row.append(main, ctrl);
          optionList.append(row);
        };

        if (next.routing) {
          addOptionRow({
            title: tr('严格模型路由','嚴格模型路由','Strict routing'),
            desc: tr('指定模型和思考档位必须匹配，否则停止生成。主动选择 Auto 时，两者由上游决定。',
              '指定模型與思考檔位必須相符，否則停止生成。主動選擇 Auto 時，兩者由上游決定。',
              'Require the selected model and reasoning level. If you choose Auto, the backend decides both.'),
            checked: next.routing.strict,
            method: 'robin-routing-save', key: 'strictModelRouting',
          });
          addOptionRow({
            title: tr('额度耗尽后允许 Auto','額度耗盡後允許 Auto','Allow Auto when quota is exhausted'),
            desc: tr('所有支持该模型的账号额度用尽后，改用 Auto 继续对话。模型和思考深度可能改变，验证通过的工具仍会执行。',
              '所有支援該模型的帳號額度用盡後，改用 Auto 繼續對話。模型與思考深度可能改變，驗證通過的工具仍會執行。',
              'Switch to Auto when all matching accounts run out of quota. The model and reasoning level may change. Verified tools can still run.'),
            badge: next.routing.strict ? { text: tr('严格模式下停用','嚴格模式下停用','Disabled in strict mode') } : undefined,
            checked: next.routing.quotaAuto, disabled: next.routing.strict,
            method: 'robin-routing-save', key: 'robinQuotaAutoFallback',
          });
        }
        if (typeof next.robinStatefulSession === 'boolean') {
          addOptionRow({
            title: statefulTitle,
            desc: statefulHint,
            badge: { text: statefulBadgeText, tone: 'primary' },
            checked: next.robinStatefulSession,
            method: 'robin-session-save',
          });
        }
        if (typeof next.robinQuotaTelemetry === 'boolean') {
          addOptionRow({
            title: telemetryTitle,
            desc: telemetryHint,
            badge: { text: telemetryBadgeText },
            checked: next.robinQuotaTelemetry,
            method: 'quota-telemetry-save',
          });
        }
        if (typeof next.estimateRobinTokens === 'boolean') {
          addOptionRow({
            title: estimateTitle,
            desc: estimateHint,
            badge: { text: estimateBadgeText },
            checked: next.estimateRobinTokens,
            method: 'pricing-estimate',
          });
        }
        if (typeof next.mirrorSubscriptionSpend === 'boolean') {
          addOptionRow({
            title: mirrorTitle,
            desc: mirrorHint,
            checked: next.mirrorSubscriptionSpend,
            method: 'pricing-mirror',
          });
        }
        mirror.append(optionList);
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
            status.textContent = next.inputs.some(s => s.inferred)
              ? (en ? 'No explicit declaration. Using Robin upload formats.' : zhHant ? '尚無明確聲明，按 Robin 上傳能力推定。' : '尚无明确声明，按 Robin 上传能力推定。')
              : en ? `Loaded ${next.input.length} declared formats (${next.catalogSource}).`
                : `已同步 ${next.input.length} 项声明格式（来源：${next.catalogSource === 'baseline' ? '内置基线' : next.catalogSource}）。`;
          }
        });
      } finally {
        refreshBtn.disabled = false;
      }
    }

    async function saveMediaSetting(change: { mode: HistoryMediaMode } | { limit: number }) {
      if (!state || ctx.signal.aborted) return;
      await runMutation(async (seq) => {
        const method = 'limit' in change ? 'robin-attachment-limit-save' : 'history-media-save';
        const next = await ctx.invoke<ModelSettings>(method, [{ name, ...change }]);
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
      method: 'input-save' | 'pricing-mirror' | 'pricing-estimate' | 'robin-session-save' | 'quota-telemetry-save' | 'robin-routing-save',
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
            if (method === 'quota-telemetry-save') {
              broadcastPanelSync({ kind: 'telemetry', instanceName: name, enabled: next.robinQuotaTelemetry === true });
            } else if (method === 'robin-session-save') {
              broadcastPanelSync({ kind: 'robin-session', instanceName: name, enabled: next.robinStatefulSession === true });
            }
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

    let lastActivateRefresh = 0;
    const refreshOnActivate = () => {
      if (ctx.signal.aborted || (typeof document !== 'undefined' && document.hidden)) return;
      const now = Date.now();
      if (now - lastActivateRefresh < 5_000) return;
      lastActivateRefresh = now;
      void refresh();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', refreshOnActivate, { signal: ctx.signal });
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', refreshOnActivate, { signal: ctx.signal });
    }

    raw.addEventListener('input', () => { jsonDirty = true; }, { signal: ctx.signal });
    ctx.guardLeave(() => (jsonDirty || rateDirty ? (en ? 'Unapplied model setting changes' : '模型计价修改尚未应用') : null));
    bindHostControls();
    // Return mount() immediately after skeleton & host-control binding; hydrate initial pricing-state asynchronously.
    void refresh();
    // Low-frequency idle safety fallback (30s, skipped when hidden); interactive changes sync immediately via events & panel-sync.
    ctx.interval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refresh();
    }, 30_000);
  },
};
