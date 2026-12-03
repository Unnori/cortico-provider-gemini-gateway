// src/redact.ts
function maskEmail(value) {
  const trimmed = value?.trim();
  if (!trimmed) return void 0;
  const at = trimmed.lastIndexOf("@");
  if (at > 0 && at < trimmed.length - 1) {
    const local = [...trimmed.slice(0, at)];
    const domain = trimmed.slice(at + 1);
    const maskedLocal = local.length >= 2 ? `${local[0]}***${local[local.length - 1]}` : `${local[0]}***`;
    return `${maskedLocal}@${domain}`;
  }
  const chars = [...trimmed];
  return chars.length >= 2 ? `${chars[0]}***${chars[chars.length - 1]}` : `${chars[0]}***`;
}

// src/robin-tier.ts
function isFreePlan(plan, userTier) {
  const tier = userTier?.trim().toUpperCase();
  return tier === "TIER_BASIC" || tier === "TIER_FREE" || tier === "TIER0" || plan?.trim().toLowerCase() === "free";
}
function isPlusPlan(plan, userTier) {
  const tier = userTier?.trim().toUpperCase();
  return tier === "TIER_PLUS" || tier === "TIER_LITE" || tier === "TIER_HELIUM" || plan?.trim().toLowerCase() === "plus";
}
function robinTierContextHint(plan, userTier) {
  if (isFreePlan(plan, userTier)) {
    return {
      tier: "free",
      planLabel: plan?.trim() || "Free",
      recommendedTokens: 32768,
      limitLabel: "32K"
    };
  }
  if (isPlusPlan(plan, userTier)) {
    return {
      tier: "plus",
      planLabel: plan?.trim() || "Plus",
      recommendedTokens: 131072,
      limitLabel: "128K"
    };
  }
  return void 0;
}

// src/webui/panel-sync.ts
var listeners = /* @__PURE__ */ new Set();
function broadcastPanelSync(ev) {
  for (const listener of listeners) listener(ev);
}
function subscribePanelSync(listener, signal) {
  listeners.add(listener);
  const unsubscribe = () => {
    listeners.delete(listener);
  };
  signal?.addEventListener("abort", unsubscribe, { once: true });
  return unsubscribe;
}

// src/webui/model-panel.ts
function formatObservedTime(iso) {
  if (!iso) return void 0;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return void 0;
  const dt = new Date(ms);
  const now = /* @__PURE__ */ new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const time = `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  const sameDay = dt.getFullYear() === now.getFullYear() && dt.getMonth() === now.getMonth() && dt.getDate() === now.getDate();
  const date = `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  return {
    short: sameDay ? time : `${date} ${time}`,
    full: `${dt.getFullYear()}-${date} ${time}`
  };
}
function formatThinkingLevel(level, en, zhHant) {
  if (level === void 0 || !Number.isFinite(level)) return void 0;
  if (level === 0) return en ? "Off (0)" : zhHant ? "\u95DC (0)" : "\u5173 (0)";
  if (level === 1) return en ? "Low (1)" : "Low / \u5FEB (1)";
  if (level === 4) return en ? "Medium (4)" : zhHant ? "Medium / \u6A19\u6E96 (4)" : "Medium / \u6807\u51C6 (4)";
  if (level === 2) return en ? "High (2)" : "High / \u6DF1\u5165 (2)";
  return `level ${level}`;
}
var modelSettingsPanel = {
  mount: async (ctx) => {
    const en = ctx.language !== "zh" && ctx.language !== "zh-Hant";
    const zhHant = ctx.language === "zh-Hant";
    const { ui } = ctx;
    const name = ctx.scope.instance;
    if (!name) return;
    ctx.root.classList.add("ggw-panel");
    const headerRow = ui.rowbar();
    const label = ui.h("div", "ggw-model-label");
    const pricingModePill = ui.h("span", "ggw-tag primary", en ? "Auto pricing" : zhHant ? "\u81EA\u52D5\u50F9\u683C" : "\u81EA\u52A8\u4EF7\u683C");
    const refreshBtn = ui.button(en ? "Refresh formats & prices" : zhHant ? "\u91CD\u65B0\u6574\u7406\u683C\u5F0F\u8207\u50F9\u683C" : "\u83B7\u53D6\u58F0\u660E\u683C\u5F0F\u4E0E\u4EF7\u683C", {
      size: "sm",
      onClick: () => void refreshCatalog()
    });
    headerRow.append(label, pricingModePill, refreshBtn);
    const inputTypes = ui.h("p", "tdesc");
    const sourceNote = ui.h("p", "tdesc");
    const routeNote = ui.h("p", "tdesc");
    const tierNotice = ui.h("div", "ggw-tier-notice");
    tierNotice.hidden = true;
    const manualRouteText = ui.h("span", "ggw-manual-route-text");
    const fillHydrogenBtn = ui.button(
      en ? "Use gemini-4-hydrogen" : "\u586B\u5165 gemini-4-hydrogen",
      { size: "sm", onClick: () => void applyManualModel("gemini-4-hydrogen") }
    );
    const manualRouteBar = ui.h("div", "ggw-manual-route");
    manualRouteBar.hidden = true;
    manualRouteBar.append(manualRouteText, fillHydrogenBtn);
    const switches = ui.h("div", "ggw-input-switches");
    switches.style.cssText = "display:flex;flex-wrap:wrap;gap:16px 24px;align-items:center;margin:8px 0";
    switches.setAttribute("role", "group");
    switches.setAttribute("aria-label", en ? "Accepted input types" : zhHant ? "\u63A5\u53D7\u7684\u8F38\u5165\u985E\u578B" : "\u63A5\u53D7\u7684\u8F93\u5165\u7C7B\u578B");
    const historyMediaBox = ui.h("div", "ggw-history-media");
    historyMediaBox.hidden = true;
    const formatDetails = ui.h("details", "ggw-details");
    formatDetails.append(
      ui.h("summary", null, en ? "Declared formats" : zhHant ? "\u6AA2\u8996\u6A21\u578B\u8072\u660E\u7684\u683C\u5F0F" : "\u67E5\u770B\u6A21\u578B\u58F0\u660E\u7684\u683C\u5F0F"),
      inputTypes,
      sourceNote
    );
    const info = ui.h("p", "tdesc", en ? "USD per million tokens. Automatic rates follow this model and mode. Changes are saved with the connection." : zhHant ? "\u55AE\u4F4D\uFF1AUSD / \u767E\u842C token\u3002\u81EA\u52D5\u50F9\u683C\u96A8\u6A21\u578B\u8207\u6A21\u5F0F\u66F4\u65B0\uFF0C\u4FEE\u6539\u96A8\u7AEF\u9EDE\u5132\u5B58\u3002" : "\u5355\u4F4D\uFF1AUSD / \u767E\u4E07 token\u3002\u81EA\u52A8\u4EF7\u683C\u968F\u6A21\u578B\u4E0E\u8FDE\u63A5\u6A21\u5F0F\u66F4\u65B0\uFF0C\u4FEE\u6539\u968F\u7AEF\u70B9\u4FDD\u5B58\u3002");
    const status = ui.msgline();
    const fields = ui.h("div", "ggw-pricing");
    const mirror = ui.h("div");
    const mirrorTitle = en ? "Show Robin estimates under Actual spend" : zhHant ? "\u540C\u6B65\u8A02\u95B1\u6298\u7B97\u984D\u5230\u300C\u5BE6\u969B\u652F\u51FA\u300D" : "\u540C\u6B65\u8BA2\u9605\u6298\u7B97\u989D\u5230\u300C\u5B9E\u9645\u652F\u51FA\u300D";
    const mirrorHint = en ? "Applies to new calls. The amount is a subscription estimate. Manual Actual spend rates take precedence." : zhHant ? "\u5C0D\u65B0\u547C\u53EB\u751F\u6548\u3002\u91D1\u984D\u70BA\u8A02\u95B1\u4F30\u7B97\uFF0C\u624B\u52D5\u8A2D\u5B9A\u7684\u5BE6\u969B\u652F\u51FA\u8CBB\u7387\u512A\u5148\u3002" : "\u5BF9\u65B0\u8C03\u7528\u751F\u6548\u3002\u91D1\u989D\u4E3A\u8BA2\u9605\u4F30\u7B97\uFF0C\u624B\u52A8\u8BBE\u7F6E\u7684\u5B9E\u9645\u652F\u51FA\u8D39\u7387\u4F18\u5148\u3002";
    const estimateTitle = en ? "Local Robin token estimate (estimated, not measured)" : zhHant ? "\u555F\u7528\u672C\u5730 Token \u4F30\u7B97\u515C\u5E95\uFF08\u4F30\u6E2C\u503C\uFF0C\u975E\u5BE6\u6E2C\uFF09" : "\u542F\u7528\u672C\u5730 Token \u4F30\u7B97\u515C\u5E95\uFF08\u4F30\u6D4B\u503C\uFF0C\u975E\u5B9E\u6D4B\uFF09";
    const estimateBadgeText = en ? "Estimated" : zhHant ? "\u4F30\u6E2C\u503C" : "\u4F30\u6D4B\u503C";
    const estimateHint = en ? "Approximate estimate only, not upstream measurements: Robin protocol does not report token counts or cache hits. Estimates input/output tokens from prompt and visible reply text locally (cache hits are not counted; hidden reasoning tokens are excluded) so cumulative token stats and spend estimates work." : zhHant ? "\u26A0\uFE0F \u6B64\u9805\u70BA\u672C\u6A5F\u8FD1\u4F3C\u4F30\u6E2C\u503C\uFF0C\u4E26\u975E Google \u4E0A\u6E38\u5BE6\u6E2C\u6578\u64DA\uFF1ARobin \u5354\u8B70\u672C\u8EAB\u4E0D\u4E0B\u767C Token \u8207\u5FEB\u53D6\u547D\u4E2D\uFF1B\u958B\u555F\u5F8C\u6309\u5BE6\u969B\u6536\u767C\u6587\u672C\u4F30\u7B97\u8F38\u5165\u8F38\u51FA Token\uFF08\u5FEB\u53D6\u547D\u4E2D\u4E0D\u8A08\u6578\uFF0C\u4E0D\u542B\u96B1\u85CF\u601D\u8003 Token\uFF09\uFF0C\u4EE5\u4F7F\u7D2F\u8A08\u7528\u91CF\u8207\u6298\u7B97\u91D1\u984D\u6B63\u5E38\u7D2F\u8A08\u3002" : "\u26A0\uFE0F \u6B64\u9879\u4E3A\u672C\u673A\u8FD1\u4F3C\u4F30\u6D4B\u503C\uFF0C\u5E76\u975E Google \u4E0A\u6E38\u5B9E\u6D4B\u6570\u636E\uFF1ARobin \u534F\u8BAE\u672C\u8EAB\u4E0D\u4E0B\u53D1 Token \u4E0E\u7F13\u5B58\u547D\u4E2D\uFF1B\u5F00\u542F\u540E\u6309\u5B9E\u9645\u6536\u53D1\u6587\u672C\u4F30\u7B97\u8F93\u5165\u8F93\u51FA Token\uFF08\u7F13\u5B58\u547D\u4E2D\u4E0D\u8BA1\u6570\uFF0C\u4E0D\u542B\u9690\u85CF\u601D\u8003 Token\uFF09\uFF0C\u4EE5\u4F7F\u7D2F\u8BA1\u7528\u91CF\u4E0E\u6298\u7B97\u91D1\u989D\u6B63\u5E38\u7D2F\u8BA1\u3002";
    const advanced = ui.h("details", "ggw-details pricing-rules");
    const raw = ui.textarea({ rows: 10, cls: "mono" });
    raw.setAttribute("aria-label", en ? "Full pricing rules" : "\u5B8C\u6574\u8BA1\u4EF7\u89C4\u5219");
    const applyBtn = ui.button(en ? "Apply custom rules" : zhHant ? "\u5957\u7528\u81EA\u8A02\u898F\u5247" : "\u5E94\u7528\u81EA\u5B9A\u4E49\u89C4\u5219", {
      size: "sm",
      variant: "primary",
      onClick: () => void saveRaw()
    });
    const resetBtn = ui.button(en ? "Use automatic prices" : zhHant ? "\u6062\u5FA9\u81EA\u52D5\u50F9\u683C" : "\u6062\u590D\u81EA\u52A8\u4EF7\u683C", {
      size: "sm",
      onClick: () => void resetPrices()
    });
    const actions = ui.rowbar();
    actions.append(resetBtn, status);
    advanced.append(
      ui.h("summary", null, en ? "Full pricing rules (JSON)" : zhHant ? "\u5B8C\u6574\u8A08\u50F9\u898F\u5247\uFF08JSON\uFF09" : "\u5B8C\u6574\u8BA1\u4EF7\u89C4\u5219\uFF08JSON\uFF09"),
      raw,
      applyBtn
    );
    ctx.root.append(headerRow, routeNote, tierNotice, manualRouteBar, switches, historyMediaBox, formatDetails, info, mirror, fields, actions, advanced);
    let state;
    let fingerprint = "";
    let pricingFingerprint = "";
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
    let modelInputDebounce;
    const boundHostElements = /* @__PURE__ */ new WeakSet();
    let mutationChain = Promise.resolve();
    function enqueueMutation(work) {
      const next = mutationChain.then(work, work);
      mutationChain = next.catch(() => {
      });
      return next;
    }
    function findHostControls() {
      const flow = ctx.root.closest(".connection-flow");
      if (!flow) return { hostImageSwitch: null, hostModelInput: null };
      const hostImageSwitch = flow.querySelector(
        ':scope > .connection-step > .connection-section > .foldbody > .connection-toggle input.connection-switch[type="checkbox"]'
      );
      const modelFoldBody = hostImageSwitch?.closest(".foldbody");
      const hostModelInput = modelFoldBody ? modelFoldBody.querySelector(':scope > .connection-field input[type="text"]') : flow.querySelector(
        ':scope > .connection-step > .connection-section > .foldbody > .connection-field input[type="text"]'
      );
      return { hostImageSwitch, hostModelInput };
    }
    function syncHostImageSwitch(enabled, notifyDraft = true) {
      const { hostImageSwitch } = findHostControls();
      if (!hostImageSwitch || hostImageSwitch.checked === enabled) return;
      syncingHostSwitch = true;
      try {
        hostImageSwitch.checked = enabled;
        if (notifyDraft) hostImageSwitch.dispatchEvent(new Event("change"));
      } finally {
        syncingHostSwitch = false;
      }
    }
    function syncHostModelInput(nextModel) {
      const { hostModelInput } = findHostControls();
      if (!hostModelInput || hostModelInput.value.trim() === nextModel) return;
      syncingHostModel = true;
      try {
        const valueSetter = typeof HTMLInputElement !== "undefined" ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set : void 0;
        if (valueSetter) valueSetter.call(hostModelInput, nextModel);
        else hostModelInput.value = nextModel;
        hostModelInput.dispatchEvent(new Event("input", { bubbles: true }));
        hostModelInput.dispatchEvent(new Event("change", { bubbles: true }));
      } finally {
        syncingHostModel = false;
      }
    }
    function bindHostControls() {
      const { hostImageSwitch, hostModelInput } = findHostControls();
      if (hostImageSwitch && !boundHostElements.has(hostImageSwitch)) {
        boundHostElements.add(hostImageSwitch);
        hostImageSwitch.addEventListener("change", () => {
          if (syncingHostSwitch || ctx.signal.aborted) return;
          const desired = hostImageSwitch.checked;
          const currentEnabled = Boolean(state?.inputs.find((item) => item.kind === "image")?.enabled);
          if (state && desired !== currentEnabled) {
            void saveImageFromHost(desired);
          } else {
            void refresh();
          }
        }, { signal: ctx.signal });
      }
      if (hostModelInput && !boundHostElements.has(hostModelInput)) {
        boundHostElements.add(hostModelInput);
        const scheduleRefresh = (delayMs) => {
          if (syncingHostModel || ctx.signal.aborted) return;
          if (modelInputDebounce !== void 0) {
            clearTimeout(modelInputDebounce);
            modelInputDebounce = void 0;
          }
          if (delayMs <= 0) {
            queueMicrotask(() => {
              if (!ctx.signal.aborted) void refresh();
            });
            return;
          }
          modelInputDebounce = setTimeout(() => {
            modelInputDebounce = void 0;
            if (!ctx.signal.aborted) void refresh();
          }, delayMs);
        };
        hostModelInput.addEventListener("input", () => scheduleRefresh(180), { signal: ctx.signal });
        hostModelInput.addEventListener("change", () => scheduleRefresh(0), { signal: ctx.signal });
      }
    }
    ctx.signal.addEventListener("abort", () => {
      if (modelInputDebounce !== void 0) {
        clearTimeout(modelInputDebounce);
        modelInputDebounce = void 0;
      }
    }, { once: true });
    const inputLabels = en ? { image: "Images", audio: "Audio", video: "Video", file: "PDF / files" } : zhHant ? { image: "\u63A5\u53D7\u5716\u7247", audio: "\u63A5\u53D7\u97F3\u8A0A", video: "\u63A5\u53D7\u5F71\u7247", file: "\u63A5\u53D7 PDF\uFF0F\u6A94\u6848" } : { image: "\u63A5\u53D7\u56FE\u7247", audio: "\u63A5\u53D7\u97F3\u9891", video: "\u63A5\u53D7\u89C6\u9891", file: "\u63A5\u53D7 PDF\uFF0F\u6587\u4EF6" };
    const meterNames = {
      input: "\u8F93\u5165",
      uncachedInput: "\u672A\u7F13\u5B58\u8F93\u5165",
      output: "\u8F93\u51FA\uFF08\u542B\u63A8\u7406\uFF09",
      cachedInput: "\u7F13\u5B58\u8BFB\u53D6",
      "detail:cache_write": "\u7F13\u5B58\u5199\u5165",
      "detail:audio_input": "\u97F3\u9891\u8F93\u5165",
      "detail:audio_output": "\u97F3\u9891\u8F93\u51FA"
    };
    const report = (error) => {
      if (!ctx.signal.aborted) {
        status.textContent = error instanceof Error ? error.message : String(error);
        status.classList.add("bad");
      }
    };
    function renderTierNotice(next) {
      const hint = next.robinRoute?.contextHint;
      if (!hint) {
        tierNotice.textContent = "";
        tierNotice.className = "ggw-tier-notice";
        tierNotice.hidden = true;
        return;
      }
      const rawCfg = next.configuredContextWindow;
      const configured = typeof rawCfg === "number" && Number.isFinite(rawCfg) && rawCfg > 0 ? Math.round(rawCfg) : null;
      const withinLimit = configured !== null && configured <= hint.recommendedTokens;
      tierNotice.className = withinLimit ? "ggw-tier-notice ok" : "ggw-tier-notice warn";
      if (en) {
        tierNotice.textContent = configured === null ? `Active account is ${hint.planLabel} tier: official context window is ${hint.limitLabel} (${hint.recommendedTokens} tokens). Please adjust "Context window" above to stay within this limit.` : withinLimit ? `Active account is ${hint.planLabel} tier (context window ${hint.limitLabel} / ${hint.recommendedTokens} tokens); configured Context window (${configured} tokens) is within this limit.` : `Active account is ${hint.planLabel} tier: official context window is ${hint.limitLabel} (${hint.recommendedTokens} tokens), smaller than configured ${configured} tokens. Please adjust "Context window" above to ${hint.recommendedTokens} or less.`;
      } else if (zhHant) {
        tierNotice.textContent = configured === null ? `\u76EE\u524D\u767B\u5165\u5E33\u865F\u70BA ${hint.planLabel} \u5C64\u7D1A\uFF1A\u8A72\u5C64\u7D1A\u5B98\u65B9\u7372\u5F97\u7684\u4E0A\u4E0B\u6587\u8996\u7A97\u70BA ${hint.limitLabel}\uFF08${hint.recommendedTokens} tokens\uFF09\uFF0C\u8ACB\u6CE8\u610F\u8ABF\u6574\u4E0A\u65B9\u300C\u4E0A\u4E0B\u6587\u8996\u7A97\u300D\u3002` : withinLimit ? `\u76EE\u524D\u767B\u5165\u5E33\u865F\u70BA ${hint.planLabel} \u5C64\u7D1A\uFF08\u4E0A\u4E0B\u6587\u8996\u7A97\u70BA ${hint.limitLabel} / ${hint.recommendedTokens} tokens\uFF09\uFF0C\u76EE\u524D\u300C\u4E0A\u4E0B\u6587\u8996\u7A97\u300D\u8A2D\u5B9A\uFF08${configured} tokens\uFF09\u5DF2\u5728\u8A72\u7BC4\u570D\u5167\u3002` : `\u76EE\u524D\u767B\u5165\u5E33\u865F\u70BA ${hint.planLabel} \u5C64\u7D1A\uFF1A\u8A72\u5C64\u7D1A\u5B98\u65B9\u4E0A\u4E0B\u6587\u8996\u7A97\u70BA ${hint.limitLabel}\uFF08${hint.recommendedTokens} tokens\uFF09\uFF0C\u5C0F\u65BC\u76EE\u524D\u8A2D\u5B9A\u7684 ${configured} tokens\uFF0C\u8ACB\u6CE8\u610F\u5C07\u4E0A\u65B9\u300C\u4E0A\u4E0B\u6587\u8996\u7A97\u300D\u8ABF\u964D\u81F3 ${hint.recommendedTokens} \u6216\u4EE5\u4E0B\u3002`;
      } else {
        tierNotice.textContent = configured === null ? `\u5F53\u524D\u767B\u5F55\u8D26\u53F7\u4E3A ${hint.planLabel} \u5C42\u7EA7\uFF1A\u8BE5\u5C42\u7EA7\u5B98\u65B9\u83B7\u5F97\u7684\u4E0A\u4E0B\u6587\u7A97\u53E3\u4E3A ${hint.limitLabel}\uFF08${hint.recommendedTokens} tokens\uFF09\uFF0C\u8BF7\u6CE8\u610F\u8C03\u6574\u4E0A\u65B9\u300C\u4E0A\u4E0B\u6587\u7A97\u53E3\u300D\u3002` : withinLimit ? `\u5F53\u524D\u767B\u5F55\u8D26\u53F7\u4E3A ${hint.planLabel} \u5C42\u7EA7\uFF08\u4E0A\u4E0B\u6587\u7A97\u53E3\u4E3A ${hint.limitLabel} / ${hint.recommendedTokens} tokens\uFF09\uFF0C\u5F53\u524D\u300C\u4E0A\u4E0B\u6587\u7A97\u53E3\u300D\u914D\u7F6E\uFF08${configured} tokens\uFF09\u5DF2\u5728\u8BE5\u8303\u56F4\u5185\u3002` : `\u5F53\u524D\u767B\u5F55\u8D26\u53F7\u4E3A ${hint.planLabel} \u5C42\u7EA7\uFF1A\u8BE5\u5C42\u7EA7\u5B98\u65B9\u4E0A\u4E0B\u6587\u7A97\u53E3\u4E3A ${hint.limitLabel}\uFF08${hint.recommendedTokens} tokens\uFF09\uFF0C\u5C0F\u4E8E\u5F53\u524D\u914D\u7F6E\u7684 ${configured} tokens\uFF0C\u8BF7\u6CE8\u610F\u5C06\u4E0A\u65B9\u300C\u4E0A\u4E0B\u6587\u7A97\u53E3\u300D\u8C03\u6574\u4E3A ${hint.recommendedTokens} \u6216\u4EE5\u4E0B\u3002`;
      }
      tierNotice.hidden = false;
    }
    function renderManualRoute(next) {
      const r = next.robinRoute;
      const mode1Missing = next.protocol === "robin" && Boolean(
        Array.isArray(r?.officialModeCategories) && !r.officialModeCategories.includes(1) || !Array.isArray(r?.officialModeCategories) && r?.contextHint?.tier === "free"
      );
      if (!mode1Missing) {
        manualRouteText.textContent = "";
        manualRouteBar.hidden = true;
        return;
      }
      const normalized = next.model.trim().replace(/^(?:models\/)?(?:google\/)?/, "").toLowerCase();
      const usingHydrogen = normalized === "gemini-4-hydrogen" || normalized === "gemini-robin-fast";
      if (usingHydrogen) {
        manualRouteText.textContent = en ? `Currently using ${normalized} (requests mode 1 / 4 Hydrogen; actual routing and thinking depth depend on upstream policy).` : zhHant ? `\u76EE\u524D\u5DF2\u586B\u5165 ${normalized}\uFF08\u5C07\u4F9D mode 1 \u8ACB\u6C42 4 Hydrogen\uFF1B\u5BE6\u969B\u8DEF\u7531\u8207\u601D\u8003\u6DF1\u5EA6\u53D6\u6C7A\u65BC\u4E0A\u6E38\u7B56\u7565\uFF09\u3002` : `\u5F53\u524D\u5DF2\u586B\u5165 ${normalized}\uFF08\u5C06\u6309 mode 1 \u8BF7\u6C42 4 Hydrogen\uFF1B\u5B9E\u9645\u8DEF\u7531\u4E0E\u601D\u8003\u6DF1\u5EA6\u4EE5\u4E0A\u6E38\u7B56\u7565\u4E3A\u51C6\uFF09\u3002`;
        fillHydrogenBtn.textContent = en ? "Applied" : "\u5DF2\u586B\u5165";
        fillHydrogenBtn.disabled = true;
      } else {
        manualRouteText.textContent = en ? "4 Hydrogen (mode 1) is not in this account's official list; you can fill gemini-4-hydrogen manually to try it (actual routing depends on upstream policy)." : zhHant ? "\u76EE\u524D\u5E33\u865F\u4E0B\u767C\u5217\u8868\u672A\u5305\u542B 4 Hydrogen\uFF08mode 1\uFF09\uFF1B\u5982\u9700\u5617\u8A66\u547C\u53EB\uFF0C\u53EF\u4E00\u9375\u6216\u624B\u52D5\u586B\u5165 gemini-4-hydrogen\uFF08\u5BE6\u969B\u8DEF\u7531\u4EE5\u4E0A\u6E38\u7576\u4E0B\u7B56\u7565\u70BA\u6E96\uFF09\u3002" : "\u5F53\u524D\u8D26\u53F7\u4E0B\u53D1\u5217\u8868\u672A\u5305\u542B 4 Hydrogen\uFF08mode 1\uFF09\uFF1B\u5982\u9700\u5C1D\u8BD5\u8C03\u7528\uFF0C\u53EF\u4E00\u952E\u6216\u624B\u52A8\u586B\u5165 gemini-4-hydrogen\uFF08\u5B9E\u9645\u8DEF\u7531\u4EE5\u4E0A\u6E38\u5F53\u4E0B\u7B56\u7565\u4E3A\u51C6\uFF09\u3002";
        fillHydrogenBtn.textContent = en ? "Use gemini-4-hydrogen" : "\u586B\u5165 gemini-4-hydrogen";
        fillHydrogenBtn.disabled = false;
      }
      manualRouteBar.hidden = false;
    }
    function paint(next, opts) {
      state = next;
      bindHostControls();
      const imageSetting = next.inputs.find((item) => item.kind === "image");
      const imageEnabled = Boolean(imageSetting?.enabled);
      const imageConfigurable = Boolean(imageSetting?.available && imageSetting?.declared);
      syncHostImageSwitch(imageEnabled, imageConfigurable || imageEnabled);
      const { definitions: _defs, overrides: _overrides, ...topState } = next;
      const topKey = JSON.stringify(topState);
      if (topKey !== fingerprint) {
        fingerprint = topKey;
        label.textContent = `${next.model || "\u2014"} \xB7 ${next.automatic ? en ? "Automatic prices" : zhHant ? "\u81EA\u52D5\u50F9\u683C" : "\u81EA\u52A8\u4EF7\u683C" : en ? "Custom prices" : zhHant ? "\u542B\u81EA\u8A02\u50F9\u683C" : "\u542B\u81EA\u5B9A\u4E49\u4EF7\u683C"}`;
        pricingModePill.textContent = next.automatic ? en ? "Auto" : zhHant ? "\u81EA\u52D5\u8A08\u50F9" : "\u81EA\u52A8\u8BA1\u4EF7" : en ? "Custom" : zhHant ? "\u81EA\u8A02\u8A08\u50F9" : "\u81EA\u5B9A\u4E49\u8BA1\u4EF7";
        pricingModePill.className = next.automatic ? "ggw-tag primary" : "ggw-tag warn";
        if (next.robinRoute) {
          const r = next.robinRoute;
          const parts = [];
          if (r.plan) parts.push(en ? `Plan: ${r.plan}` : `\u5957\u9910\uFF1A${r.plan}`);
          if (r.requestedModeCategory !== void 0) {
            parts.push(en ? `Route: mode ${r.requestedModeCategory}` : `\u8DEF\u7531\uFF1Amode ${r.requestedModeCategory}`);
          }
          if (r.officialEntitled === true && r.officialLabel) {
            parts.push(en ? `Listed in account: ${r.officialLabel}` : zhHant ? `\u5E33\u865F\u5DF2\u4E0B\u767C\uFF1A${r.officialLabel}` : `\u8D26\u53F7\u5DF2\u4E0B\u53D1\uFF1A${r.officialLabel}`);
          } else if (r.ultraOnly && r.officialEntitled === false) {
            parts.push(en ? "Not listed in active account permissions (requests may follow upstream policy routing)" : zhHant ? "\u76EE\u524D\u5E33\u865F\u6B0A\u9650\u5217\u8868\u672A\u5305\u542B\uFF08\u8ACB\u6C42\u6642\u53EF\u80FD\u4F9D\u5F8C\u7AEF\u7B56\u7565\u8DEF\u7531\u81F3\u5176\u4ED6\u6A21\u578B\uFF09" : "\u5F53\u524D\u8D26\u53F7\u6743\u9650\u5217\u8868\u672A\u5305\u542B\uFF08\u8BF7\u6C42\u65F6\u53EF\u80FD\u6309\u540E\u7AEF\u7B56\u7565\u8DEF\u7531\u81F3\u5176\u4ED6\u6A21\u578B\uFF09");
          } else if (r.officialEntitled === false) {
            parts.push(en ? "Not listed in active account menu (actual routing depends on upstream account policy)" : zhHant ? "\u672A\u5728\u76EE\u524D\u5E33\u865F\u4E0B\u767C\u5217\u8868\u4E2D\uFF08\u5BE6\u969B\u8DEF\u7531\u53D6\u6C7A\u65BC\u5F8C\u7AEF\u5E33\u865F\u7B56\u7565\uFF09" : "\u672A\u5728\u5F53\u524D\u8D26\u53F7\u4E0B\u53D1\u5217\u8868\u4E2D\uFF08\u5B9E\u9645\u8DEF\u7531\u53D6\u51B3\u4E8E\u540E\u7AEF\u8D26\u53F7\u7B56\u7565\uFF09");
          }
          const titleParts = [];
          const obsTime = formatObservedTime(r.lastObservedAt);
          if (obsTime) {
            titleParts.push(en ? `Last routed at ${obsTime.full}` : zhHant ? `\u6700\u8FD1\u5BE6\u6E2C\u6642\u9593\uFF1A${obsTime.full}` : `\u6700\u8FD1\u5B9E\u6D4B\u65F6\u95F4\uFF1A${obsTime.full}`);
          }
          if (r.routeMismatchDetail) {
            titleParts.push(en ? `Routing difference: ${r.routeMismatchDetail}` : zhHant ? `\u8DEF\u7531\u5DEE\u7570\u660E\u7D30\uFF1A${r.routeMismatchDetail}` : `\u8DEF\u7531\u5DEE\u5F02\u660E\u7EC6\uFF1A${r.routeMismatchDetail}`);
          }
          const resolvedThinkLabel = formatThinkingLevel(r.lastResolvedThinkingLevel, en, zhHant);
          const requestedThinkLabel = formatThinkingLevel(r.requestedThinkingLevel, en, zhHant);
          if (resolvedThinkLabel && requestedThinkLabel && r.lastResolvedThinkingLevel !== r.requestedThinkingLevel) {
            titleParts.push(en ? `Thinking: requested ${requestedThinkLabel} \u2192 actual ${resolvedThinkLabel}` : zhHant ? `\u601D\u8003\u7B49\u7D1A\uFF1A\u8ACB\u6C42 ${requestedThinkLabel} \u2192 \u5BE6\u6E2C ${resolvedThinkLabel}` : `\u601D\u8003\u7B49\u7EA7\uFF1A\u8BF7\u6C42 ${requestedThinkLabel} \u2192 \u5B9E\u6D4B ${resolvedThinkLabel}`);
          }
          if (r.lastThoughtChars !== void 0) {
            titleParts.push(en ? `Thought stream: ${r.lastThoughtChars} chars` : zhHant ? `\u601D\u8003\u6D41\uFF1A${r.lastThoughtChars} \u5B57\u5143` : `\u601D\u8003\u6D41\uFF1A${r.lastThoughtChars} \u5B57\u7B26`);
          }
          if (r.lastAttribution || resolvedThinkLabel) {
            const tags = [];
            if (r.routeMismatch ?? r.downgraded) {
              tags.push(en ? "differs from selected" : zhHant ? "\u5BE6\u969B\u8DEF\u7531\u8207\u6240\u9078\u4E0D\u7B26" : "\u5B9E\u9645\u8DEF\u7531\u4E0E\u6240\u9009\u4E0D\u7B26");
            }
            if (resolvedThinkLabel) {
              const clampedNote = requestedThinkLabel && r.lastResolvedThinkingLevel !== r.requestedThinkingLevel ? en ? `, req ${requestedThinkLabel}` : zhHant ? `\uFF0C\u8ACB\u6C42 ${requestedThinkLabel}` : `\uFF0C\u8BF7\u6C42 ${requestedThinkLabel}` : "";
              tags.push(en ? `thinking: ${resolvedThinkLabel}${clampedNote}` : zhHant ? `\u5BE6\u6E2C\u601D\u8003\uFF1A${resolvedThinkLabel}${clampedNote}` : `\u5B9E\u6D4B\u601D\u8003\uFF1A${resolvedThinkLabel}${clampedNote}`);
            }
            if (obsTime) tags.push(obsTime.short);
            if (r.lastAccount) tags.push(r.lastAccount);
            const suffix = tags.length ? en ? ` (${tags.join(" \xB7 ")})` : `\uFF08${tags.join(" \xB7 ")}\uFF09` : "";
            if (r.lastAttribution) {
              parts.push(en ? `Last actual model: ${r.lastAttribution}${suffix}` : zhHant ? `\u6700\u8FD1\u5BE6\u6E2C\u6B78\u5C6C\uFF1A${r.lastAttribution}${suffix}` : `\u6700\u8FD1\u5B9E\u6D4B\u5F52\u5C5E\uFF1A${r.lastAttribution}${suffix}`);
            } else {
              parts.push(tags.join(" \xB7 "));
            }
          }
          routeNote.textContent = parts.join(" \xB7 ");
          routeNote.title = titleParts.join(" \xB7 ");
          routeNote.hidden = !parts.length;
        } else {
          routeNote.textContent = "";
          routeNote.title = "";
          routeNote.hidden = true;
        }
        renderTierNotice(next);
        renderManualRoute(next);
        inputTypes.textContent = next.input.join(", ") || (en ? 'No format declarations yet. Click "Refresh formats & prices".' : "\u6682\u672A\u83B7\u5F97\u58F0\u660E\uFF0C\u8BF7\u70B9\u51FB\u4E0A\u65B9\u300C\u83B7\u53D6\u58F0\u660E\u683C\u5F0F\u4E0E\u4EF7\u683C\u300D\u6216\u5148\u9009\u62E9\u6A21\u578B\u3002");
        sourceNote.textContent = next.catalogSource !== "unknown" ? en ? `Declaration source: ${next.catalogSource}` : `\u58F0\u660E\u6765\u6E90\uFF1A${next.catalogSource === "baseline" ? "\u5185\u7F6E Gemini \u57FA\u7EBF\u58F0\u660E" : next.catalogSource}` : "";
        switches.replaceChildren();
        for (const setting of next.inputs) {
          const toggle = ui.h("input", "connection-switch");
          toggle.type = "checkbox";
          toggle.setAttribute("role", "switch");
          toggle.checked = setting.enabled;
          toggle.disabled = !setting.available;
          toggle.setAttribute("aria-label", inputLabels[setting.kind]);
          const title = !setting.declared ? en ? "Not declared by this model" : "\u8BE5\u6A21\u578B\u672A\u58F0\u660E\u652F\u6301\u6B64\u7C7B\u8F93\u5165" : !setting.available ? next.protocol === "robin" && !next.hasUploadEndpoint ? en ? "This format is outside Robin native upload MIME support; use native Gemini REST or a custom uploadEndpoint" : "\u8BE5\u683C\u5F0F\u6682\u4E0D\u5728 Robin \u539F\u751F\u4E0A\u4F20\u652F\u6301\u5217\u8868\u4E2D\uFF0C\u53EF\u5207\u6362\u81F3\u539F\u751F Gemini REST \u534F\u8BAE\u6216\u914D\u7F6E\u81EA\u5B9A\u4E49 uploadEndpoint" : en ? `Requires native Gemini REST protocol or uploadEndpoint (current: ${next.protocol})` : `\u5F53\u524D ${next.protocol} \u534F\u8BAE\u9700\u914D\u7F6E uploadEndpoint \u6216\u5207\u6362\u81F3\u539F\u751F Gemini REST \u534F\u8BAE\u624D\u53EF\u53D1\u9001\u6B64\u7C7B\u9644\u4EF6` : next.attachmentsEnabled ? next.protocol === "robin" && !next.hasUploadEndpoint ? en ? "Uploaded automatically via Robin native Scotty upload (images, audio, video, PDF/files) using your signed-in OAuth account; can be disabled manually" : "\u5DF2\u901A\u8FC7 Robin \u9ED8\u8BA4\u4E0A\u4F20\u901A\u9053\u81EA\u52A8\u542F\u7528\uFF08\u652F\u6301\u56FE\u7247/\u97F3\u9891/\u89C6\u9891/PDF \u7B49\uFF0C\u590D\u7528\u5F53\u524D\u767B\u5F55\u8D26\u53F7 OAuth \u9274\u6743\uFF09\uFF0C\u53EF\u6309\u7C7B\u522B\u624B\u52A8\u5173\u95ED" : en ? "Follows the model declaration; can be disabled manually" : "\u6309\u6A21\u578B\u58F0\u660E\u81EA\u52A8\u542F\u7528\uFF0C\u53EF\u624B\u52A8\u5173\u95ED" : en ? "All attachments are disabled; enabling this restores automatic attachments" : "\u5168\u90E8\u9644\u4EF6\u5DF2\u5173\u95ED\uFF1B\u5F00\u542F\u6B64\u9879\u5C06\u6062\u590D\u81EA\u52A8\u9644\u4EF6";
          const wrapper = ui.field(inputLabels[setting.kind], toggle);
          wrapper.classList.add("connection-toggle");
          wrapper.title = title;
          wrapper.style.cssText = "display:flex;align-items:center;gap:10px;margin:0";
          toggle.addEventListener("change", () => void saveSwitch("input-save", toggle, { kind: setting.kind }), { signal: ctx.signal });
          switches.append(wrapper);
        }
        historyMediaBox.replaceChildren();
        const anyMediaEnabled = next.attachmentsEnabled && next.inputs.some((item) => item.enabled);
        if (!anyMediaEnabled) {
          historyMediaBox.hidden = true;
        } else if (next.protocol === "robin") {
          historyMediaBox.hidden = false;
          historyMediaBox.className = "ggw-history-media is-note";
          historyMediaBox.append(ui.h("p", "tdesc", en ? "Historical media: Robin protocol always sends only the current turn's attachments and omits earlier turns." : zhHant ? "\u6B77\u53F2\u9644\u4EF6\u7B56\u7565\uFF1ARobin \u5354\u8B70\u56FA\u5B9A\u50C5\u767C\u9001\u76EE\u524D\u8F2A\u6B21\u7684\u9644\u4EF6\uFF0C\u5DF2\u5B8C\u6210\u8F2A\u6B21\u7684\u820A\u9644\u4EF6\u81EA\u52D5\u7701\u7565\u3002" : "\u5386\u53F2\u9644\u4EF6\u7B56\u7565\uFF1ARobin \u534F\u8BAE\u56FA\u5B9A\u4EC5\u53D1\u9001\u5F53\u524D\u8F6E\u6B21\u7684\u9644\u4EF6\uFF0C\u5DF2\u5B8C\u6210\u8F6E\u6B21\u7684\u65E7\u9644\u4EF6\u81EA\u52A8\u7701\u7565\u3002"));
        } else {
          historyMediaBox.hidden = false;
          historyMediaBox.className = "ggw-history-media";
          const configuredMode = next.historyMedia ?? "auto";
          const effectiveMode = next.effectiveHistoryMedia ?? (next.isOfficialGemini ? "all" : "latest");
          const head = ui.h("div", "ggw-history-media-head");
          const titleEl = ui.h("span", "ggw-history-media-title", en ? "Historical media" : zhHant ? "\u6B77\u53F2\u9644\u4EF6\u50B3\u9001\u7B56\u7565" : "\u5386\u53F2\u9644\u4EF6\u53D1\u9001\u7B56\u7565");
          const effectiveTag = ui.h(
            "span",
            effectiveMode === "latest" ? "ggw-tag ok" : "ggw-tag plan",
            effectiveMode === "latest" ? en ? "Active: Latest turn only" : zhHant ? "\u76EE\u524D\u751F\u6548\uFF1A\u50C5\u767C\u672C\u8F2A" : "\u5F53\u524D\u751F\u6548\uFF1A\u4EC5\u53D1\u672C\u8F6E" : en ? "Active: Keep history" : zhHant ? "\u76EE\u524D\u751F\u6548\uFF1A\u4FDD\u7559\u6B77\u53F2" : "\u5F53\u524D\u751F\u6548\uFF1A\u4FDD\u7559\u5386\u53F2"
          );
          head.append(titleEl, effectiveTag);
          const seg = ui.h("div", "ggw-seg");
          seg.setAttribute("role", "radiogroup");
          seg.setAttribute("aria-label", en ? "Historical media policy" : zhHant ? "\u6B77\u53F2\u9644\u4EF6\u50B3\u9001\u7B56\u7565" : "\u5386\u53F2\u9644\u4EF6\u53D1\u9001\u7B56\u7565");
          const choices = [
            { mode: "auto", label: en ? "Auto" : zhHant ? "\u81EA\u52D5" : "\u81EA\u52A8" },
            { mode: "latest", label: en ? "Latest turn only" : zhHant ? "\u50C5\u767C\u672C\u8F2A" : "\u4EC5\u53D1\u672C\u8F6E" },
            { mode: "all", label: en ? "Keep history" : zhHant ? "\u4FDD\u7559\u6B77\u53F2" : "\u4FDD\u7559\u5386\u53F2" }
          ];
          for (const choice of choices) {
            const active = configuredMode === choice.mode;
            const btn = ui.button(choice.label, {
              size: "sm",
              onClick: () => {
                if (choice.mode !== configuredMode) void saveHistoryMedia(choice.mode);
              }
            });
            btn.classList.add("ggw-seg-btn");
            if (active) btn.classList.add("is-active");
            btn.setAttribute("role", "radio");
            btn.setAttribute("aria-checked", active ? "true" : "false");
            btn.setAttribute("data-history-media", choice.mode);
            seg.append(btn);
          }
          let descText;
          if (configuredMode === "auto") {
            if (next.isOfficialGemini) {
              descText = en ? 'Auto (Official Gemini API keeps history): preserves cross-turn visual recall and warm prompt cache prefixes with an 18 MB inline payload safeguard; choose "Latest turn only" to cut bandwidth and cold-cache cost.' : zhHant ? "\u81EA\u52D5\uFF08\u5B98\u65B9 Gemini API \u9810\u8A2D\u4FDD\u7559\u6B77\u53F2\uFF09\uFF1A\u4FDD\u7559\u8DE8\u8F2A\u539F\u5716\u8FFD\u554F\u8207\u71B1\u5FEB\u53D6\u524D\u7DB4\uFF0C\u4E26\u9644\u5E36 18 MB \u5167\u806F\u9AD4\u7A4D\u515C\u5E95\u9632 413\uFF1B\u9AD8\u983B\u622A\u5716\u7701\u6D41\u53EF\u5207\u300C\u50C5\u767C\u672C\u8F2A\u300D\u3002" : "\u81EA\u52A8\uFF08\u5B98\u65B9 Gemini API \u9ED8\u8BA4\u4FDD\u7559\u5386\u53F2\uFF09\uFF1A\u4FDD\u7559\u8DE8\u8F6E\u539F\u56FE\u8FFD\u95EE\u4E0E\u70ED\u7F13\u5B58\u524D\u7F00\uFF0C\u5E76\u9644\u5E26 18 MB \u5185\u8054\u4F53\u79EF\u515C\u5E95\u9632 413\uFF1B\u9AD8\u9891\u622A\u56FE\u7701\u6D41\u53EF\u5207\u300C\u4EC5\u53D1\u672C\u8F6E\u300D\u3002";
            } else {
              descText = en ? `Auto (Web2API / RPC sends latest turn only): replaces completed turns' media with placeholders and skips re-reading/re-uploading old files; choose "Keep history" for cross-turn image comparison.` : zhHant ? "\u81EA\u52D5\uFF08Web2API\uFF0FRPC \u9810\u8A2D\u50C5\u767C\u672C\u8F2A\uFF09\uFF1A\u5DF2\u5B8C\u6210\u8F2A\u6B21\u7684\u820A\u9644\u4EF6\u66FF\u63DB\u70BA\u4F54\u4F4D\u7B26\u4E14\u8DF3\u904E\u91CD\u50B3\uFF0C\u964D\u4F4E\u983B\u5BEC\u8207\u53CD\u4EE3\u6D88\u8017\uFF1B\u9700\u8DE8\u8F2A\u5C0D\u6BD4\u539F\u5716\u6642\u53EF\u5207\u300C\u4FDD\u7559\u6B77\u53F2\u300D\u3002" : "\u81EA\u52A8\uFF08Web2API\uFF0FRPC \u9ED8\u8BA4\u4EC5\u53D1\u672C\u8F6E\uFF09\uFF1A\u5DF2\u5B8C\u6210\u8F6E\u6B21\u7684\u65E7\u9644\u4EF6\u66FF\u6362\u4E3A\u5360\u4F4D\u7B26\u4E14\u8DF3\u8FC7\u91CD\u4F20\uFF0C\u964D\u4F4E\u5E26\u5BBD\u4E0E\u53CD\u4EE3\u6D88\u8017\uFF1B\u9700\u8DE8\u8F6E\u5BF9\u6BD4\u539F\u56FE\u65F6\u53EF\u5207\u300C\u4FDD\u7559\u5386\u53F2\u300D\u3002";
            }
          } else if (configuredMode === "latest") {
            descText = en ? "Latest turn only: omits earlier completed turns' media with fixed placeholders and skips disk reads, keeping prompt prefixes stable after the next turn while cutting bandwidth and cold-cache cost." : zhHant ? "\u50C5\u767C\u672C\u8F2A\uFF1A\u5DF2\u5B8C\u6210\u8F2A\u6B21\u7684\u9644\u4EF6\u66FF\u63DB\u70BA\u56FA\u5B9A\u4F54\u4F4D\u7B26\u4E26\u8DF3\u904E\u8B80\u76E4\uFF0C\u5F8C\u7E8C\u8F2A\u6B21\u5FEB\u53D6\u524D\u7DB4\u4FDD\u6301\u7A69\u5B9A\uFF0C\u5927\u5E45\u964D\u4F4E\u6D41\u91CF\u8207\u5FEB\u53D6\u904E\u671F\u91CD\u7B97\u6210\u672C\u3002" : "\u4EC5\u53D1\u672C\u8F6E\uFF1A\u5DF2\u5B8C\u6210\u8F6E\u6B21\u7684\u9644\u4EF6\u66FF\u6362\u4E3A\u56FA\u5B9A\u5360\u4F4D\u7B26\u5E76\u8DF3\u8FC7\u8BFB\u76D8\uFF0C\u540E\u7EED\u8F6E\u6B21\u7F13\u5B58\u524D\u7F00\u4FDD\u6301\u7A33\u5B9A\uFF0C\u5927\u5E45\u964D\u4F4E\u6D41\u91CF\u4E0E\u7F13\u5B58\u8FC7\u671F\u91CD\u7B97\u6210\u672C\u3002";
          } else {
            descText = en ? "Keep history: sends historical inline media for cross-turn inspection, with an automatic 18 MB inline safeguard (oldest turns downgraded first) when no upload endpoint is configured." : zhHant ? "\u4FDD\u7559\u6B77\u53F2\uFF1A\u96A8\u6703\u8A71\u4FDD\u7559\u6B77\u53F2\u9644\u4EF6\u4EE5\u652F\u63F4\u8DE8\u8F2A\u8B58\u5716\uFF1B\u672A\u8A2D\u5B9A\u81EA\u8A02\u4E0A\u50B3\u7AEF\u9EDE\u6642\u81EA\u52D5\u555F\u7528 18 MB \u5167\u806F\u9AD4\u7A4D\u515C\u5E95\uFF08\u8D85\u9650\u6642\u512A\u5148\u964D\u7D1A\u6700\u820A\u6B77\u53F2\u8F2A\uFF09\u3002" : "\u4FDD\u7559\u5386\u53F2\uFF1A\u968F\u4F1A\u8BDD\u4FDD\u7559\u5386\u53F2\u9644\u4EF6\u4EE5\u652F\u6301\u8DE8\u8F6E\u8BC6\u56FE\uFF1B\u672A\u914D\u7F6E\u81EA\u5B9A\u4E49\u4E0A\u4F20\u7AEF\u70B9\u65F6\u81EA\u52A8\u542F\u7528 18 MB \u5185\u8054\u4F53\u79EF\u515C\u5E95\uFF08\u8D85\u9650\u65F6\u4F18\u5148\u964D\u7EA7\u6700\u65E7\u5386\u53F2\u8F6E\uFF09\u3002";
          }
          const desc = ui.h("p", "tdesc", descText);
          desc.style.margin = "0";
          historyMediaBox.append(head, seg, desc);
        }
        mirror.replaceChildren();
        if (typeof next.mirrorSubscriptionSpend === "boolean" || typeof next.estimateRobinTokens === "boolean") {
          const robinBillingBox = ui.h("div", "ggw-account-card ggw-billing-card");
          const controlsRow = ui.h("div", "ggw-billing-controls");
          if (typeof next.estimateRobinTokens === "boolean") {
            const check = ui.h("input");
            check.type = "checkbox";
            check.checked = next.estimateRobinTokens;
            check.style.cssText = "width:16px;height:16px;accent-color:var(--accent);cursor:pointer;margin:0;flex:none";
            check.setAttribute("aria-label", estimateTitle);
            check.addEventListener("change", () => void saveSwitch("pricing-estimate", check), { signal: ctx.signal });
            const checkLabel = ui.h("label");
            checkLabel.style.cssText = "display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-weight:600;color:var(--ink)";
            const badge = ui.h("span", "ggw-tag warn", estimateBadgeText);
            checkLabel.append(check, ui.h("span", null, estimateTitle), badge);
            controlsRow.append(checkLabel);
          }
          if (typeof next.mirrorSubscriptionSpend === "boolean") {
            const toggle = ui.h("input", "connection-switch");
            toggle.type = "checkbox";
            toggle.checked = next.mirrorSubscriptionSpend;
            toggle.setAttribute("role", "switch");
            toggle.setAttribute("aria-label", mirrorTitle);
            toggle.addEventListener("change", () => void saveSwitch("pricing-mirror", toggle), { signal: ctx.signal });
            const wrapper = ui.field(mirrorTitle, toggle);
            wrapper.classList.add("connection-toggle");
            wrapper.style.cssText = "display:flex;align-items:center;gap:10px;margin:0";
            controlsRow.append(wrapper);
          }
          robinBillingBox.append(controlsRow);
          if (typeof next.estimateRobinTokens === "boolean") {
            const estDesc = ui.h("p", "tdesc", estimateHint);
            estDesc.style.margin = "0";
            robinBillingBox.append(estDesc);
          }
          if (typeof next.mirrorSubscriptionSpend === "boolean") {
            const mirDesc = ui.h("p", "tdesc", mirrorHint);
            mirDesc.style.margin = "0";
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
            const group = ui.h("div", "ggw-pricing-group");
            group.append(ui.section(
              `${definition.currency} \xB7 ${definition.basis === "equivalent" ? en ? "Subscription equivalent" : "\u8BA2\u9605\u989D\u5EA6\u6298\u7B97\u8BA1\u4EF7" : en ? "Marginal API cost" : "\u6309\u91CF\u8D39\u7528\u8BA1\u4EF7"}` + (definition.source ? ` \xB7 ${definition.source}` : "")
            ));
            const grid = ui.h("div", "ggw-pricing-grid ggw-tabular");
            for (const rule of definition.rules) {
              const title = en ? rule.meter : meterNames[rule.meter] ?? rule.meter.replace("detail:cache_write_", "\u7F13\u5B58\u5199\u5165 / ");
              const input = ui.input({ type: "number", value: String(rule.perMillion) });
              input.min = "0";
              input.step = "any";
              input.setAttribute("aria-label", title);
              input.addEventListener("input", () => {
                rateDirty = true;
              }, { signal: ctx.signal });
              input.addEventListener("change", () => {
                if (!state || !input.checkValidity() || !input.value.trim()) return;
                const definitions = structuredClone(state.definitions).map((value) => {
                  const { timeWindows: _, ...editable } = value;
                  return { ...editable, models: [state.model], source: "webui" };
                });
                definitions[index].rules.find((value) => value.meter === rule.meter).perMillion = Number(input.value);
                void save(definitions);
              }, { signal: ctx.signal });
              grid.append(ui.field(title, input));
            }
            group.append(grid);
            if (definition.inputBands?.length || definition.timeWindows?.length) {
              group.append(ui.msgline(en ? "Context tiers (>200K) / time windows are included in the full rules." : "\u542B\u957F\u4E0A\u4E0B\u6587\u9636\u68AF\uFF08>200K\uFF09\u6216\u65F6\u6BB5\u89C4\u5219\uFF0C\u8BE6\u89C1\u4E0B\u65B9\u5B8C\u6574\u8BA1\u4EF7\u89C4\u5219\u3002"));
            }
            fields.append(group);
          }
          if (!next.definitions.length) {
            fields.append(ui.msgline(en ? "No published price for this model; only token usage will be recorded." : "\u6682\u65E0\u8BE5\u6A21\u578B\u7684\u5DF2\u77E5\u516C\u5F00\u4EF7\u683C\uFF0C\u4EC5\u8BB0\u5F55\u7528\u91CF\uFF08\u53EF\u5728\u4E0B\u65B9\u624B\u52A8\u586B\u5199 JSON \u89C4\u5219\uFF09\u3002"));
          }
        }
        if (!jsonDirty) raw.value = JSON.stringify(next.definitions, null, 2);
      }
    }
    async function runMutation(work, onError) {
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
          queueMicrotask(() => {
            void refresh();
          });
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
        const next = await ctx.invoke("pricing-state", [{ name }]);
        if (ctx.signal.aborted || saving || startMutationSeq !== mutationSeq || seq !== refreshSeq) return;
        paint(next, { skipPricingFields: jsonDirty || rateDirty });
      } catch (error) {
        if (!ctx.signal.aborted && !saving && startMutationSeq === mutationSeq) report(error);
      } finally {
        busy = false;
        if (pendingRefresh && !saving && !ctx.signal.aborted) {
          pendingRefresh = false;
          queueMicrotask(() => {
            void refresh();
          });
        }
      }
    }
    async function refreshCatalog() {
      if (ctx.signal.aborted) return;
      refreshBtn.disabled = true;
      status.textContent = en ? "Fetching model declarations & prices\u2026" : "\u6B63\u5728\u4ECE\u76EE\u5F55\u83B7\u53D6\u6A21\u578B\u58F0\u660E\u683C\u5F0F\u4E0E\u516C\u5F00\u4EF7\u683C\u2026";
      status.classList.remove("bad");
      try {
        await runMutation(async (seq) => {
          const next = await ctx.invoke("refresh-catalog", [{ name }]);
          if (ctx.signal.aborted) return;
          state = next;
          if (seq === mutationSeq) {
            fingerprint = "";
            pricingFingerprint = "";
            paint(next, { skipPricingFields: jsonDirty || rateDirty });
            status.textContent = en ? `Loaded ${next.input.length} declared formats (${next.catalogSource}).` : `\u5DF2\u540C\u6B65 ${next.input.length} \u9879\u58F0\u660E\u683C\u5F0F\uFF08\u6765\u6E90\uFF1A${next.catalogSource === "baseline" ? "\u5185\u7F6E\u57FA\u7EBF" : next.catalogSource}\uFF09\u3002`;
          }
        });
      } finally {
        refreshBtn.disabled = false;
      }
    }
    async function applyManualModel(targetModel) {
      if (!state || ctx.signal.aborted) return;
      fillHydrogenBtn.disabled = true;
      status.classList.remove("bad");
      try {
        syncHostModelInput(targetModel);
        await runMutation(async (seq) => {
          const next = await ctx.invoke("model-select", [{ name, model: targetModel }]);
          if (ctx.signal.aborted) return;
          state = next;
          if (seq === mutationSeq) {
            fingerprint = "";
            pricingFingerprint = "";
            paint(next, { skipPricingFields: jsonDirty || rateDirty });
            status.textContent = en ? `Filled ${targetModel} (click Save below if editing connection).` : zhHant ? `\u5DF2\u586B\u5165 ${targetModel}\uFF08\u82E5\u5728\u7DE8\u8F2F\u9801\uFF0C\u8ACB\u540C\u6B65\u78BA\u8A8D\u9801\u9762\u5E95\u90E8\u300C\u5132\u5B58\u300D\uFF09\u3002` : `\u5DF2\u586B\u5165 ${targetModel}\uFF08\u82E5\u5728\u7F16\u8F91\u9875\uFF0C\u8BF7\u540C\u6B65\u786E\u8BA4\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\uFF09\u3002`;
            status.classList.remove("bad");
          }
        }, () => {
          if (state) renderManualRoute(state);
        });
      } finally {
        if (state) renderManualRoute(state);
      }
    }
    async function saveHistoryMedia(mode) {
      if (!state || ctx.signal.aborted) return;
      await runMutation(async (seq) => {
        const next = await ctx.invoke("history-media-save", [{ name, mode }]);
        if (ctx.signal.aborted) return;
        state = next;
        if (seq === mutationSeq) {
          fingerprint = "";
          paint(next, { skipPricingFields: jsonDirty || rateDirty });
          status.textContent = en ? "Connection draft updated (click Save below)" : zhHant ? "\u5DF2\u66F4\u65B0\u7AEF\u9EDE\u8349\u7A3F\uFF08\u8ACB\u9EDE\u64CA\u9801\u9762\u5E95\u90E8\u300C\u5132\u5B58\u300D\u751F\u6548\uFF09" : "\u5DF2\u66F4\u65B0\u7AEF\u70B9\u8349\u7A3F\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09";
          status.classList.remove("bad");
        }
      }, () => {
        if (state) {
          fingerprint = "";
          paint(state, { skipPricingFields: jsonDirty || rateDirty });
        }
      });
    }
    async function saveSwitch(method, toggle, args = {}) {
      if (!state || ctx.signal.aborted) {
        toggle.checked = !toggle.checked;
        return;
      }
      const desired = toggle.checked;
      const modelAtClick = findHostControls().hostModelInput?.value.trim() || state.model;
      toggle.disabled = true;
      if (method === "input-save" && args.kind === "image") {
        syncHostImageSwitch(desired);
      }
      try {
        await runMutation(async (seq) => {
          const next = await ctx.invoke(method, [{ ...args, name, model: modelAtClick, enabled: desired }]);
          if (ctx.signal.aborted) return;
          state = next;
          if (seq === mutationSeq) {
            fingerprint = "";
            paint(next, { skipPricingFields: jsonDirty || rateDirty });
            status.textContent = en ? "Connection draft updated (click Save below)" : "\u5DF2\u66F4\u65B0\u7AEF\u70B9\u8349\u7A3F\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09";
            status.classList.remove("bad");
          }
        }, () => {
          if (state) {
            fingerprint = "";
            paint(state, { skipPricingFields: jsonDirty || rateDirty });
          } else {
            toggle.checked = !desired;
          }
        });
      } finally {
        toggle.disabled = false;
      }
    }
    async function saveImageFromHost(enabled) {
      if (!state || ctx.signal.aborted) return;
      const modelAtClick = findHostControls().hostModelInput?.value.trim() || state.model;
      await runMutation(async (seq) => {
        const next = await ctx.invoke("input-save", [{ name, model: modelAtClick, kind: "image", enabled }]);
        if (ctx.signal.aborted) return;
        state = next;
        if (seq === mutationSeq) {
          fingerprint = "";
          paint(next, { skipPricingFields: jsonDirty || rateDirty });
          status.textContent = en ? "Connection draft updated (click Save below)" : "\u5DF2\u66F4\u65B0\u7AEF\u70B9\u8349\u7A3F\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09";
          status.classList.remove("bad");
        }
      }, () => {
        if (state) {
          fingerprint = "";
          paint(state, { skipPricingFields: jsonDirty || rateDirty });
        }
      });
    }
    async function save(definitions, fromJson = false) {
      if (!state || ctx.signal.aborted) return;
      const modelAtClick = findHostControls().hostModelInput?.value.trim() || state.model;
      await runMutation(async (seq) => {
        const next = await ctx.invoke("pricing-save", [{ name, model: modelAtClick, definitions }]);
        if (ctx.signal.aborted) return;
        state = next;
        rateDirty = false;
        if (fromJson) jsonDirty = false;
        if (seq === mutationSeq) {
          fingerprint = "";
          pricingFingerprint = "";
          paint(next);
          status.textContent = en ? "Custom prices updated (click Save below)" : "\u5DF2\u66F4\u65B0\u81EA\u5B9A\u4E49\u4EF7\u683C\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09";
          status.classList.remove("bad");
        }
      });
    }
    async function saveRaw() {
      try {
        const value = JSON.parse(raw.value);
        if (!Array.isArray(value)) throw new Error(en ? "JSON array required" : "\u9700\u8981 JSON \u6570\u7EC4\u683C\u5F0F");
        await save(value, true);
      } catch (error) {
        report(error);
      }
    }
    async function resetPrices() {
      if (!state || ctx.signal.aborted) return;
      const modelAtClick = findHostControls().hostModelInput?.value.trim() || state.model;
      await runMutation(async (seq) => {
        const next = await ctx.invoke("pricing-reset", [{ name, model: modelAtClick }]);
        if (ctx.signal.aborted) return;
        state = next;
        jsonDirty = false;
        rateDirty = false;
        if (seq === mutationSeq) {
          fingerprint = "";
          pricingFingerprint = "";
          paint(next);
          status.textContent = en ? "Restored automatic prices (click Save below)" : "\u5DF2\u6062\u590D\u81EA\u52A8\u4EF7\u683C\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09";
          status.classList.remove("bad");
        }
      });
    }
    subscribePanelSync((ev) => {
      if (ev.instanceName !== name || ctx.signal.aborted) return;
      if (ev.kind === "gateway" || ev.kind === "quota" || ev.kind === "routing") {
        void refresh();
      }
    }, ctx.signal);
    raw.addEventListener("input", () => {
      jsonDirty = true;
    }, { signal: ctx.signal });
    ctx.guardLeave(() => jsonDirty || rateDirty ? en ? "Unapplied model setting changes" : "\u6A21\u578B\u8BA1\u4EF7\u4FEE\u6539\u5C1A\u672A\u5E94\u7528" : null);
    bindHostControls();
    await refresh();
    ctx.interval(() => {
      void refresh();
    }, 1e3);
  }
};

// src/webui/client.ts
var isZh = (ctx) => ctx.language === "zh" || ctx.language === "zh-Hant";
function setPanelTitle(root, title) {
  const heading = root.closest("details.connection-section")?.querySelector(":scope > summary h3");
  if (heading && heading.textContent !== title) {
    heading.textContent = title;
  }
}
function isQuotaRouting(routing) {
  return routing === "least-used" || routing === "least-used-5h";
}
function sortByQuotaPriority(items, info, mode) {
  return [...items].sort((a, b) => {
    const ia = info(a);
    const ib = info(b);
    if (ia.cooled !== ib.cooled) return ia.cooled ? 1 : -1;
    if (ia.cooled && ib.cooled) return (ia.cooldownUntil ?? 0) - (ib.cooldownUntil ?? 0);
    if (mode === "least-used-5h") {
      const exhA2 = ia.weeklyRemaining !== void 0 && ia.weeklyRemaining <= 5;
      const exhB2 = ib.weeklyRemaining !== void 0 && ib.weeklyRemaining <= 5;
      if (exhA2 !== exhB2) return exhA2 ? 1 : -1;
      const fiveA2 = ia.fiveHourRemaining ?? ia.weeklyRemaining ?? 50;
      const fiveB2 = ib.fiveHourRemaining ?? ib.weeklyRemaining ?? 50;
      if (fiveA2 !== fiveB2) return fiveB2 - fiveA2;
      const weekA2 = ia.weeklyRemaining ?? 50;
      const weekB2 = ib.weeklyRemaining ?? 50;
      return weekB2 - weekA2;
    }
    const exhA = ia.fiveHourRemaining !== void 0 && ia.fiveHourRemaining <= 5;
    const exhB = ib.fiveHourRemaining !== void 0 && ib.fiveHourRemaining <= 5;
    if (exhA !== exhB) return exhA ? 1 : -1;
    const weekA = ia.weeklyRemaining ?? ia.fiveHourRemaining ?? 50;
    const weekB = ib.weeklyRemaining ?? ib.fiveHourRemaining ?? 50;
    if (weekA !== weekB) return weekB - weekA;
    const fiveA = ia.fiveHourRemaining ?? 50;
    const fiveB = ib.fiveHourRemaining ?? 50;
    return fiveB - fiveA;
  });
}
function safeExternalUrl(raw) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Invalid authorization URL");
  }
  return url.href;
}
function formatDuration(ms, zh) {
  if (ms <= 0) return zh ? "\u5373\u5C06\u91CD\u7F6E" : "resetting soon";
  const mins = Math.floor(ms / 6e4);
  if (mins < 60) return zh ? `${mins} \u5206\u949F\u540E\u91CD\u7F6E` : `resets in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return zh ? `${hours} \u5C0F\u65F6 ${mins % 60} \u5206\u949F\u540E\u91CD\u7F6E` : `resets in ${hours}h ${mins % 60}m`;
  const days = Math.floor(hours / 24);
  return zh ? `${days} \u5929 ${hours % 24} \u5C0F\u65F6\u540E\u91CD\u7F6E` : `resets in ${days}d ${hours % 24}h`;
}
function formatShortExpiry(expiresAt, zh) {
  if (!expiresAt) return "\u2014";
  const diff = expiresAt - Date.now();
  if (diff <= 0) return zh ? "\u4EE4\u724C\u5F85\u81EA\u52A8\u7EED\u671F" : "Token auto-refreshes";
  const mins = Math.max(1, Math.round(diff / 6e4));
  return zh ? `\u4EE4\u724C\u7EA6 ${mins} \u5206\u949F\u540E\u7EED\u671F` : `Token ~${mins}m left`;
}
function formatCooldownLeft(until, zh) {
  if (!until) return "";
  const diff = until - Date.now();
  if (diff <= 0) return "";
  const mins = Math.max(1, Math.ceil(diff / 6e4));
  return zh ? `\u51B7\u5374 ${mins}m` : `cooldown ${mins}m`;
}
function accountDisplayName(id, email, zh, masked = true) {
  if (email) return masked ? maskEmail(email) ?? email : email;
  const suffix = id.replace(/^acct_/, "").slice(0, 6);
  return zh ? `Google \u8D26\u53F7 (${suffix})` : `Account (${suffix})`;
}
function createQuotaRingSvg(percent, tone) {
  if (typeof document === "undefined" || typeof document.createElementNS !== "function") return null;
  const ns = "http://www.w3.org/2000/svg";
  const clamped = Math.min(Math.max(percent, 0), 100);
  const r = 5.5;
  const circumference = 2 * Math.PI * r;
  const offset = circumference * (1 - clamped / 100);
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("class", "ggw-ring-svg");
  svg.setAttribute("aria-hidden", "true");
  const track = document.createElementNS(ns, "circle");
  track.setAttribute("cx", "8");
  track.setAttribute("cy", "8");
  track.setAttribute("r", String(r));
  track.setAttribute("class", "ggw-ring-track");
  const arc = document.createElementNS(ns, "circle");
  arc.setAttribute("cx", "8");
  arc.setAttribute("cy", "8");
  arc.setAttribute("r", String(r));
  arc.setAttribute("class", tone ? `ggw-ring-arc ${tone}` : "ggw-ring-arc");
  arc.setAttribute("stroke-dasharray", circumference.toFixed(2));
  arc.setAttribute("stroke-dashoffset", offset.toFixed(2));
  arc.setAttribute("transform", "rotate(-90 8 8)");
  svg.append(track, arc);
  return svg;
}
var authPanel = {
  async mount(ctx) {
    const { ui, root, signal } = ctx;
    const zh = isZh(ctx);
    const t = (cn, en) => zh ? cn : en;
    const name = ctx.scope.instance;
    if (!name) {
      root.append(ui.placeholder(t("\u8BF7\u5148\u65B0\u5EFA\u6216\u9009\u62E9\u4E00\u4E2A\u7F51\u5173\u8FDE\u63A5\u3002", "Select or create a gateway connection first.")));
      return;
    }
    root.classList.add("ggw-panel");
    const headerRow = ui.rowbar();
    const pill = ui.pill(t("\u68C0\u67E5\u4E2D\u2026", "Checking\u2026"), "plain");
    const toggleMaskBtn = ui.button(t("\u663E\u793A\u8D26\u53F7\u540D", "Show account names"), {
      size: "sm",
      onClick: () => void run(async () => {
        const nextMasked = !(state?.emailsMasked ?? true);
        state = await invoke("set-mask", { masked: nextMasked });
        broadcastPanelSync({ kind: "mask", instanceName: name, source: "auth" });
      })
    });
    toggleMaskBtn.hidden = true;
    const refreshQuotasBtn = ui.button(t("\u5237\u65B0\u5404\u53F7\u989D\u5EA6", "Refresh quotas"), {
      size: "sm",
      onClick: () => void run(async () => {
        state = await invoke("refresh-quotas");
        broadcastPanelSync({ kind: "quota", instanceName: name, source: "auth" });
        message.textContent = t("\u5DF2\u66F4\u65B0\u8D26\u53F7\u5468\u989D\u5EA6\u4E0E 5h \u4F59\u91CF\u3002", "Updated weekly and 5h quotas for all accounts.");
      })
    });
    refreshQuotasBtn.hidden = true;
    headerRow.append(pill, toggleMaskBtn, refreshQuotasBtn);
    const actions = ui.rowbar();
    const loginBtn = ui.button(t("\u6253\u5F00\u6D4F\u89C8\u5668\u8BA4\u8BC1", "Sign in with Browser"), {
      variant: "primary",
      onClick: () => void beginLogin({ forceAccountSelect: Boolean(state?.accounts.length) })
    });
    const viewTermsBtn = ui.button(t("\u67E5\u770B\u670D\u52A1\u6761\u6B3E", "View Terms"), {
      onClick: () => {
        const url = "https://policies.google.com/terms";
        try {
          window.open(url, "_blank", "noopener,noreferrer");
        } catch {
        }
      }
    });
    const cancelBtn = ui.button(t("\u53D6\u6D88\u7B49\u5F85", "Cancel"), {
      onClick: () => void run(async () => {
        state = await invoke("cancel-login");
        authLink.hidden = true;
        copyRow.hidden = true;
      })
    });
    const clearAllBtn = ui.button(t("\u6E05\u7A7A\u5168\u90E8\u8D26\u53F7", "Sign out all"), {
      variant: "danger",
      onClick: () => void run(async () => {
        state = await invoke("logout");
        authLink.hidden = true;
        copyRow.hidden = true;
        message.textContent = t("\u5DF2\u6E05\u9664\u5168\u90E8\u672C\u5730 OAuth \u8D26\u53F7\u51ED\u8BC1\u3002", "Cleared all local OAuth tokens.");
        await ctx.refresh();
      })
    });
    actions.append(loginBtn, viewTermsBtn, cancelBtn, clearAllBtn);
    const routingSelect = ui.select({
      options: [
        { value: "failover", label: t("\u4E3B\u5907\u6545\u969C\u8F6C\u79FB\uFF08\u9ED8\u8BA4\uFF1A\u4F18\u5148\u4E3B\u7528\u53F7\uFF0C429 \u6216\u8DEF\u7531\u4E0D\u7B26\u65F6\u5C1D\u8BD5\u5207\u5907\u7528\uFF09", "Failover (default: primary first, switches on 429 or routing mismatch)") },
        { value: "round-robin", label: t("\u8F6E\u8BE2\u5747\u8861\uFF08\u65E0\u4E3B\u4ECE\u533A\u5206\uFF0C\u5E73\u7B49\u8F6E\u6D41\u4F7F\u7528\u5065\u5EB7\u8D26\u53F7\uFF09", "Round-robin (equal peers, rotate healthy accounts)") },
        { value: "least-used", label: t("\u5468\u989D\u5EA6\u4F59\u91CF\u4F18\u5148\uFF08\u4F18\u5148\u4F7F\u7528\u6BCF\u5468\u5269\u4F59\u989D\u5EA6\u6700\u591A\u7684\u53EF\u7528\u8D26\u53F7\uFF09", "Weekly quota first (highest weekly remaining quota first)") },
        { value: "least-used-5h", label: t("5\u5C0F\u65F6\u7A97\u53E3\u4F59\u91CF\u4F18\u5148\uFF08\u4F18\u5148\u4F7F\u7528 5h \u7A97\u53E3\u5269\u4F59\u989D\u5EA6\u6700\u591A\u7684\u53EF\u7528\u8D26\u53F7\uFF09", "5-hour quota first (highest 5-hour window remaining quota first)") }
      ],
      onChange: (value) => {
        const routing = value;
        void run(async () => {
          state = await invoke("set-routing", { routing });
          broadcastPanelSync({ kind: "routing", instanceName: name, routing });
          const needsQuotaFetch = routing !== "failover" && state.signedIn && state.accounts.some((a) => a.weeklyRemaining === void 0 || a.fiveHourRemaining === void 0);
          if (needsQuotaFetch) {
            state = await invoke("refresh-quotas");
            broadcastPanelSync({ kind: "quota", instanceName: name, source: "auth" });
          }
          message.textContent = t(
            "\u5DF2\u5207\u6362\u591A\u8D26\u53F7\u8C03\u5EA6\u7B56\u7565\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09\u3002",
            "Updated multi-account routing strategy. Click Save below to persist."
          );
        });
      }
    });
    const routingField = ui.field(t("\u591A\u8D26\u53F7\u8C03\u5EA6\u7B56\u7565", "Account routing strategy"), routingSelect);
    routingField.hidden = true;
    const routingHint = ui.h("div", "ggw-routing-hint");
    routingHint.hidden = true;
    const pendingNote = ui.h("div", "sh-desc");
    pendingNote.hidden = true;
    let currentCopyUrl = "";
    const setCopyUrl = (u) => {
      currentCopyUrl = u;
    };
    const authLink = ui.h("a", "ggw-link", t("\u70B9\u51FB\u6253\u5F00\u6D4F\u89C8\u5668\u6388\u6743\u9875", "Open authorization page"));
    authLink.target = "_blank";
    authLink.rel = "noopener noreferrer";
    authLink.hidden = true;
    const copyRow = ui.rowbar();
    copyRow.hidden = true;
    copyRow.append(
      authLink,
      ui.copyButton(() => currentCopyUrl, { label: t("\u590D\u5236\u6388\u6743\u94FE\u63A5", "Copy URL") })
    );
    const manualBox = ui.h("div", "ggw-manual");
    manualBox.hidden = true;
    const manualInput = ui.input({
      placeholder: "http://localhost:PORT/?code=...&state=...",
      cls: "mono"
    });
    const manualBtn = ui.button(t("\u63D0\u4EA4\u56DE\u8C03\u5730\u5740", "Submit callback URL"), {
      size: "sm",
      onClick: () => void run(async () => {
        state = await invoke("complete-login", { redirectUrl: manualInput.value });
        manualInput.value = "";
        authLink.hidden = true;
        copyRow.hidden = true;
        message.textContent = t("\u8BA4\u8BC1\u5B8C\u6210\u5E76\u5DF2\u672C\u5730\u4FDD\u5B58\uFF0C\u53EF\u76F4\u63A5\u6D4B\u8BD5\u8FDE\u63A5\u6216\u5BF9\u8BDD\u8C03\u7528\u3002", "Authenticated and saved locally; ready to call.");
        await ctx.refresh();
      })
    });
    const manualRow = ui.rowbar();
    manualRow.append(manualInput, manualBtn);
    manualBox.append(
      ui.h("div", "sh-desc", t("\u82E5\u6D4F\u89C8\u5668\u5728\u5176\u4ED6\u8BBE\u5907\u6216\u56DE\u73AF\u56DE\u8C03\u88AB\u62E6\u622A\uFF0C\u53EF\u5C06\u6388\u6743\u540E\u5730\u5740\u680F\u7684\u5B8C\u6574\u56DE\u8C03 URL \u7C98\u8D34\u5230\u6B64\u5904\uFF1A", "If browser callback cannot reach localhost directly, paste the redirected callback URL here:")),
      manualRow
    );
    const accountsBox = ui.h("div", "ggw-account-list");
    const infoBox = ui.h("div");
    const termsHint = ui.h("div", "sh-desc");
    const termsLink = ui.h("a", "ggw-link", t("Google \u670D\u52A1\u6761\u6B3E (policies.google.com/terms)", "Google Terms of Service"));
    termsLink.href = "https://policies.google.com/terms";
    termsLink.target = "_blank";
    termsLink.rel = "noopener noreferrer";
    termsHint.append(
      t("\u9996\u6B21\u901A\u8FC7 Robin \u684C\u9762\u63A5\u53E3\u8C03\u7528\u65F6\uFF0C\u82E5\u67D0\u4E2A\u8D26\u53F7\u63D0\u793A\u63A5\u53D7\u670D\u52A1\u6761\u6B3E\uFF0C\u53EF\u5148\u70B9\u51FB\u300C\u67E5\u770B\u670D\u52A1\u6761\u6B3E\u300D\uFF08\u6216\u8BBF\u95EE ", 'If Google requests ToS confirmation on first Robin call for an account, click "View Terms" (or open '),
      termsLink,
      t("\uFF09\uFF0C\u786E\u8BA4\u65E0\u8BEF\u540E\u518D\u70B9\u51FB\u8BE5\u8D26\u53F7\u5361\u7247\u4E0A\u7684\u300C\u540C\u610F\u6761\u6B3E\u300D\u3002", ') and then click "Accept Terms" on that account card.')
    );
    termsHint.hidden = true;
    const message = ui.msgline();
    const cfgDetails = ui.h("details", "ggw-details");
    cfgDetails.append(ui.h("summary", "", t("OAuth \u5BA2\u6237\u7AEF\u914D\u7F6E (desktop-oauth.json)", "OAuth client configuration (desktop-oauth.json)")));
    const cfgHint = ui.h("div", "sh-desc");
    const cfgTextarea = ui.textarea({ rows: 10, cls: "mono" });
    const cfgActions = ui.rowbar();
    const saveCfgBtn = ui.button(t("\u4FDD\u5B58 OAuth \u914D\u7F6E", "Save OAuth config"), {
      size: "sm",
      variant: "primary",
      onClick: () => void run(async () => {
        state = await invoke("save-oauth-config", { json: cfgTextarea.value });
        await loadOAuthConfig();
        if (state.configured) cfgDetails.open = false;
        message.textContent = t(
          "OAuth \u5BA2\u6237\u7AEF\u914D\u7F6E\u5DF2\u4FDD\u5B58\u5230\u672C\u5730\uFF0C\u73B0\u5728\u53EF\u4EE5\u70B9\u51FB\u4E0A\u65B9\u300C\u6253\u5F00\u6D4F\u89C8\u5668\u8BA4\u8BC1\u300D\u3002",
          "OAuth configuration saved locally. You can now click Sign in with Browser above."
        );
      })
    });
    const copyCfgBtn = ui.copyButton(() => cfgTextarea.value, {
      label: t("\u590D\u5236\u5F53\u524D\u914D\u7F6E", "Copy config")
    });
    const resetCfgBtn = ui.button(t("\u6E05\u7A7A\u5DF2\u4FDD\u5B58\u914D\u7F6E", "Clear saved config"), {
      size: "sm",
      onClick: () => void run(async () => {
        state = await invoke("reset-oauth-config");
        await loadOAuthConfig();
        message.textContent = state.configured ? t("\u5DF2\u6062\u590D\u9ED8\u8BA4 OAuth \u914D\u7F6E\u3002", "Reset to default OAuth configuration.") : t("\u5DF2\u6E05\u7A7A\u672C\u5730 OAuth \u914D\u7F6E\uFF0C\u8BF7\u586B\u5165\u6709\u6548 JSON \u540E\u91CD\u65B0\u4FDD\u5B58\u3002", "Cleared saved OAuth config. Paste a valid JSON below and save.");
      })
    });
    cfgActions.append(saveCfgBtn, copyCfgBtn, resetCfgBtn);
    cfgDetails.append(cfgHint, cfgTextarea, cfgActions);
    let cfgLoaded = false;
    let autoOpenedCfg = false;
    async function loadOAuthConfig() {
      const cfg = await invoke("oauth-config");
      if (signal.aborted) return;
      cfgTextarea.value = cfg.text;
      cfgHint.textContent = cfg.custom ? t(
        "\u5F53\u524D\u4F7F\u7528\u6B64\u7AEF\u70B9\u672C\u5730\u4FDD\u5B58\u7684 desktop-oauth.json\u3002\u5982\u9700\u5907\u4EFD\u6216\u5206\u4EAB\u7ED9\u5176\u4ED6\u7528\u6237\uFF0C\u53EF\u70B9\u51FB\u300C\u590D\u5236\u5F53\u524D\u914D\u7F6E\u300D\u3002",
        "Using local desktop-oauth.json saved for this endpoint. Click Copy config to export or share."
      ) : t(
        "\u672C\u6269\u5C55\u4E0D\u5185\u7F6E OAuth \u5BA2\u6237\u7AEF\u51ED\u636E\u3002\u8BF7\u5C06\u5B8C\u6574\u7684 desktop-oauth.json\uFF08\u542B clientId / clientSecret\uFF09\u7C98\u8D34\u5230\u4E0B\u65B9\u5E76\u70B9\u51FB\u300C\u4FDD\u5B58 OAuth \u914D\u7F6E\u300D\uFF1B\u6216\u5148\u5728\u7B2C\u4E00\u6B65\u5207\u6362\u81F3\u300CWeb2API Gemini\u300D\u4F7F\u7528\u5B98\u65B9 API Key\u3002",
        "No OAuth credentials are bundled in this package. Paste your desktop-oauth.json (with clientId / clientSecret) below and click Save, or switch Step 1 to Web2API Gemini with an API Key."
      );
      cfgLoaded = true;
    }
    cfgDetails.addEventListener("toggle", () => {
      if (cfgDetails.open && !cfgLoaded) void loadOAuthConfig().catch((err) => {
        message.textContent = String(err);
        message.classList.add("bad");
      });
    }, { signal });
    const oauthSection = ui.h("div", "ggw-section");
    oauthSection.append(actions, routingField, routingHint, pendingNote, copyRow, manualBox, accountsBox, infoBox, termsHint, cfgDetails);
    const apiKeySection = ui.h("div", "ggw-section");
    apiKeySection.hidden = true;
    const apiKeyDesc = ui.h("div", "sh-desc");
    const apiKeyInput = ui.input({
      type: "password",
      cls: "mono",
      placeholder: t("\u7C98\u8D34 API Key\uFF08\u4F8B\u5982 AIzaSy... \u6216 sk-...\uFF09", "Paste API Key (e.g. AIzaSy... or sk-...)")
    });
    const apiKeyField = ui.field(t("API Key", "API Key"), apiKeyInput);
    const headerPresetSelect = ui.select({
      options: [
        { value: "goog", label: t("x-goog-api-key\uFF08Gemini / Web2API \u539F\u751F\u9ED8\u8BA4\uFF09", "x-goog-api-key (Gemini / Web2API default)") },
        { value: "bearer", label: t("Authorization: Bearer <Key>\uFF08\u901A\u7528\u4EE3\u7406\u7F51\u5173\uFF09", "Authorization: Bearer <Key> (Bearer proxy)") },
        { value: "custom", label: t("\u81EA\u5B9A\u4E49\u8BF7\u6C42\u5934\u4E0E\u524D\u7F00", "Custom header & prefix") }
      ],
      onChange: (value) => {
        if (value === "goog") {
          credHeaderInput.value = "x-goog-api-key";
          credPrefixInput.value = "";
        } else if (value === "bearer") {
          credHeaderInput.value = "Authorization";
          credPrefixInput.value = "Bearer ";
        }
        customCredGrid.hidden = value !== "custom" && state?.protocol !== "rpc";
      }
    });
    const headerPresetField = ui.field(t("\u5BC6\u94A5\u8BF7\u6C42\u5934\u683C\u5F0F", "Credential header format"), headerPresetSelect);
    const credHeaderInput = ui.input({ cls: "mono", placeholder: "x-goog-api-key" });
    const credPrefixInput = ui.input({ cls: "mono", placeholder: "Bearer " });
    const customCredGrid = ui.h("div", "ggw-two-col");
    customCredGrid.append(
      ui.field(t("\u8BF7\u6C42\u5934\u540D\u79F0 (credentialHeader)", "Header name (credentialHeader)"), credHeaderInput),
      ui.field(t("\u5BC6\u94A5\u524D\u7F00 (credentialPrefix)", "Key prefix (credentialPrefix)"), credPrefixInput)
    );
    customCredGrid.hidden = true;
    const apiKeyActions = ui.rowbar();
    const saveApiKeyBtn = ui.button(t("\u4FDD\u5B58 API Key", "Save API Key"), {
      size: "sm",
      variant: "primary",
      onClick: () => void run(async () => {
        const typedKey = apiKeyInput.value.trim();
        if (!typedKey && !state?.apiKeyConfigured && !secretVarInput.value.trim()) {
          throw new Error(t("\u8BF7\u5148\u8F93\u5165 API Key \u6216\u586B\u5199\u73AF\u5883\u53D8\u91CF\u540D\u3002", "Enter an API Key or .env variable name first."));
        }
        state = await invoke("save-api-key", {
          ...typedKey ? { apiKey: typedKey } : {},
          credentialHeader: credHeaderInput.value,
          credentialPrefix: credPrefixInput.value,
          secretVar: secretVarInput.value
        });
        apiKeyInput.value = "";
        message.textContent = typedKey ? t("API Key \u5DF2\u672C\u5730\u4FDD\u5B58\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u4EE5\u540C\u6B65\u7AEF\u70B9\u914D\u7F6E\uFF09\u3002", "API Key saved locally. Click Save below to persist endpoint options.") : t("\u9274\u6743\u8BF7\u6C42\u5934\u8BBE\u7F6E\u5DF2\u540C\u6B65\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09\u3002", "Credential header options synced. Click Save below to persist.");
        await ctx.refresh();
      })
    });
    const clearApiKeyBtn = ui.button(t("\u6E05\u9664\u672C\u5730\u5BC6\u94A5", "Clear saved key"), {
      size: "sm",
      variant: "danger",
      onClick: () => void run(async () => {
        state = await invoke("clear-api-key");
        apiKeyInput.value = "";
        message.textContent = t("\u5DF2\u6E05\u9664\u672C\u5730\u4FDD\u5B58\u7684 API Key\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09\u3002", "Cleared saved API Key. Click Save below to persist.");
        await ctx.refresh();
      })
    });
    clearApiKeyBtn.hidden = true;
    apiKeyActions.append(saveApiKeyBtn, clearApiKeyBtn);
    const envDetails = ui.h("details", "ggw-details");
    envDetails.append(ui.h("summary", "", t("\u9AD8\u7EA7\uFF1A\u6539\u7528 .env \u73AF\u5883\u53D8\u91CF\u540D\uFF08\u53EF\u9009\uFF09", "Advanced: use .env secret variable name (optional)")));
    const secretVarInput = ui.input({ cls: "mono", placeholder: "GEMINI_API_KEY" });
    envDetails.append(
      ui.h("div", "sh-desc", t("\u5982\u5E0C\u671B\u7531\u7AEF\u70B9\u76EE\u5F55 .env \u6587\u4EF6\u63D0\u4F9B\u5BC6\u94A5\uFF0C\u53EF\u586B\u5199\u53D8\u91CF\u540D\uFF1B\u4E0A\u65B9\u76F4\u63A5\u586B\u5165\u7684 API Key \u4F18\u5148\u3002", "Optionally reference a variable in the endpoint .env file; a directly saved API Key above takes precedence.")),
      ui.field(t("\u5BC6\u94A5\u73AF\u5883\u53D8\u91CF\u540D (secret)", "Secret env variable (secret)"), secretVarInput)
    );
    apiKeySection.append(apiKeyDesc, apiKeyField, headerPresetField, customCredGrid, apiKeyActions, envDetails);
    root.append(headerRow, oauthSection, apiKeySection, message);
    let state;
    let working = false;
    let polling = false;
    let wasSignedIn = false;
    let wasPending = false;
    let wasAccountCount = 0;
    let accountsFingerprint = "";
    let lastApiKeyFormKey = "";
    async function invoke(method, values = {}) {
      return ctx.invoke(method, [{ name, ...values }]);
    }
    async function beginLogin(opts = {}) {
      await run(async () => {
        const res = await invoke("login", opts);
        if (signal.aborted) return;
        state = res.status;
        const safeUrl = safeExternalUrl(res.url);
        authLink.href = safeUrl;
        authLink.hidden = false;
        setCopyUrl(safeUrl);
        copyRow.hidden = false;
        if (opts.targetAccountId) {
          message.textContent = t(
            "\u5DF2\u8BF7\u6C42\u6253\u5F00\u6D4F\u89C8\u5668\u91CD\u65B0\u8BA4\u8BC1\u8BE5\u8D26\u53F7\uFF1B\u82E5\u672A\u81EA\u52A8\u5F39\u51FA\uFF0C\u53EF\u70B9\u51FB\u4E0B\u65B9\u94FE\u63A5\u6216\u590D\u5236\u5730\u5740\u6253\u5F00\u3002",
            "Opening your browser to re-authenticate this account. Use the link or copy button below if needed."
          );
        } else if (opts.forceAccountSelect) {
          message.textContent = t(
            "\u5DF2\u8BF7\u6C42\u6253\u5F00\u6D4F\u89C8\u5668\u6DFB\u52A0\u65B0\u8D26\u53F7\uFF0C\u8BF7\u5728 Google \u9875\u9762\u9009\u62E9\u8981\u65B0\u589E\u7684\u8D26\u53F7\uFF1B\u82E5\u672A\u81EA\u52A8\u5F39\u51FA\uFF0C\u53EF\u70B9\u51FB\u4E0B\u65B9\u94FE\u63A5\u3002",
            "Opening your browser to add another account. Pick the account to add in Google sign-in."
          );
        } else {
          message.textContent = t(
            "\u5DF2\u8BF7\u6C42\u6253\u5F00\u7CFB\u7EDF\u6D4F\u89C8\u5668\uFF0C\u8BF7\u5B8C\u6210\u6388\u6743\uFF1B\u82E5\u672A\u81EA\u52A8\u5F39\u51FA\uFF0C\u53EF\u70B9\u51FB\u4E0B\u65B9\u94FE\u63A5\u6216\u590D\u5236\u5730\u5740\u6253\u5F00\u3002",
            "Opening your browser for authorization. If nothing opened, use the link or copy button below."
          );
        }
        try {
          window.open(safeUrl, "_blank", "noopener,noreferrer");
        } catch {
        }
      });
    }
    function renderInlineAccountQuota(acct, routing, barMode) {
      const box = ui.h("div", "ggw-acct-quota");
      const head = ui.h("div", "ggw-acct-quota-head");
      const isFiveHourPriority = routing === "least-used-5h";
      const primaryRemainingRaw = isFiveHourPriority ? acct.fiveHourRemaining : acct.weeklyRemaining;
      const secondaryRemainingRaw = isFiveHourPriority ? acct.weeklyRemaining : acct.fiveHourRemaining;
      const primaryResetAt = isFiveHourPriority ? acct.fiveHourResetsAt : acct.weeklyResetsAt;
      const lbl = ui.h(
        "span",
        "ggw-qbar-lbl",
        isFiveHourPriority ? t("5h \u7A97\u53E3\u4F59\u91CF\uFF08\u8C03\u5EA6\u4F9D\u636E\uFF09", "5h quota left (priority)") : routing === "least-used" ? t("\u5468\u989D\u5EA6\u4F59\u91CF\uFF08\u8C03\u5EA6\u4F9D\u636E\uFF09", "Weekly quota left (priority)") : t("\u6BCF\u5468\u989D\u5EA6", "Weekly quota")
      );
      if (primaryRemainingRaw === void 0) {
        const val2 = ui.h("span", "ggw-acct-quota-sub", t("\u5F85\u67E5\u8BE2\uFF08\u70B9\u300C\u5237\u65B0\u5404\u53F7\u989D\u5EA6\u300D\u83B7\u53D6\uFF09", "Not loaded yet"));
        head.append(lbl, val2);
        box.append(head);
        return box;
      }
      const remaining = Math.min(Math.max(primaryRemainingRaw, 0), 100);
      const used = Math.round((100 - remaining) * 10) / 10;
      const showRemaining = barMode !== "used";
      const tone = remaining <= 10 ? "bad" : remaining <= 25 ? "warn" : "";
      const displayPercent = showRemaining ? remaining : used;
      const val = ui.h("span", tone ? `ggw-acct-quota-main ${tone}` : "ggw-acct-quota-main");
      const ring = createQuotaRingSvg(displayPercent, tone);
      if (ring) val.append(ring);
      val.append(
        isFiveHourPriority ? showRemaining ? t(`5h \u5269\u4F59 ${remaining}%`, `5h ${remaining}% left`) : t(`5h \u5DF2\u7528 ${used}%`, `5h ${used}% used`) : showRemaining ? t(`\u5468\u5269\u4F59 ${remaining}%`, `${remaining}% left`) : t(`\u5468\u5DF2\u7528 ${used}%`, `${used}% used`)
      );
      head.append(lbl, val);
      const track = ui.h("div", "ggw-qbar-track");
      const fill = ui.h("div", tone ? `ggw-qbar-fill ${tone}` : "ggw-qbar-fill");
      fill.style.width = `${displayPercent}%`;
      track.append(fill);
      const subParts = [
        showRemaining ? t(`\u5DF2\u7528 ${used}%`, `${used}% used`) : t(`\u5269\u4F59 ${remaining}%`, `${remaining}% left`)
      ];
      if (secondaryRemainingRaw !== void 0) {
        const secRemaining = Math.min(Math.max(secondaryRemainingRaw, 0), 100);
        const secUsed = Math.round((100 - secRemaining) * 10) / 10;
        subParts.push(
          isFiveHourPriority ? showRemaining ? t(`\u5468\u5269\u4F59 ${secRemaining}%`, `weekly left ${secRemaining}%`) : t(`\u5468\u5DF2\u7528 ${secUsed}%`, `weekly used ${secUsed}%`) : showRemaining ? t(`5h \u5269\u4F59 ${secRemaining}%`, `5h left ${secRemaining}%`) : t(`5h \u5DF2\u7528 ${secUsed}%`, `5h used ${secUsed}%`)
        );
      }
      if (primaryResetAt) {
        const resetMs = Date.parse(primaryResetAt) - Date.now();
        if (Number.isFinite(resetMs)) subParts.push(formatDuration(resetMs, zh));
      }
      const sub = ui.h("div", "ggw-acct-quota-sub", subParts.join(" \xB7 "));
      box.append(head, track, sub);
      return box;
    }
    function renderAccountCard(acct, protocol, masked, routing, barMode, index, isTopPriority) {
      const showRemaining = barMode !== "used";
      const highlight = routing === "failover" ? acct.isPrimary : isQuotaRouting(routing) && isTopPriority;
      const card = ui.h("div", highlight ? "ggw-account-card is-primary" : "ggw-account-card");
      const head = ui.h("div", "ggw-account-head");
      const ident = ui.h("div", "ggw-account-ident");
      const display = accountDisplayName(acct.id, acct.email, zh, masked);
      const emailEl = ui.h("span", "ggw-account-email", display);
      emailEl.title = display;
      ident.append(emailEl);
      const leftTags = ui.h("span", "ggw-tags");
      if (routing === "failover") {
        leftTags.append(
          acct.isPrimary ? ui.h("span", "ggw-tag primary", t("\u4E3B\u7528", "Primary")) : ui.h("span", "ggw-tag", t("\u5907\u7528", "Backup"))
        );
      } else if (routing === "round-robin") {
        leftTags.append(ui.h("span", "ggw-tag", t(`\u8F6E\u8BE2 #${index + 1}`, `Pool #${index + 1}`)));
      } else if (isTopPriority) {
        leftTags.append(ui.h("span", "ggw-tag primary", t("\u5F53\u524D\u4F18\u5148", "Next up")));
      } else {
        leftTags.append(ui.h("span", "ggw-tag", t(`\u4F59\u91CF #${index + 1}`, `Rank #${index + 1}`)));
      }
      if (acct.plan) {
        leftTags.append(ui.h("span", "ggw-tag plan", acct.plan));
      }
      ident.append(leftTags);
      const rightTags = ui.h("span", "ggw-tags");
      if (routing === "least-used" && acct.weeklyRemaining !== void 0) {
        const weeklyRem = Math.min(Math.max(acct.weeklyRemaining, 0), 100);
        const weeklyUsed = Math.round((100 - weeklyRem) * 10) / 10;
        const tone = weeklyRem <= 10 ? "bad" : weeklyRem <= 25 ? "warn" : "primary";
        rightTags.append(ui.h(
          "span",
          `ggw-tag ${tone}`,
          showRemaining ? t(`\u5468\u4F59 ${weeklyRem}%`, `${weeklyRem}% wk`) : t(`\u5468\u7528 ${weeklyUsed}%`, `${weeklyUsed}% used`)
        ));
      } else if (routing === "least-used-5h" && acct.fiveHourRemaining !== void 0) {
        const fiveRem = Math.min(Math.max(acct.fiveHourRemaining, 0), 100);
        const fiveUsed = Math.round((100 - fiveRem) * 10) / 10;
        const tone = fiveRem <= 10 ? "bad" : fiveRem <= 25 ? "warn" : "primary";
        rightTags.append(ui.h(
          "span",
          `ggw-tag ${tone}`,
          showRemaining ? t(`5h \u4F59 ${fiveRem}%`, `${fiveRem}% 5h`) : t(`5h \u7528 ${fiveUsed}%`, `${fiveUsed}% 5h used`)
        ));
      }
      if (protocol === "robin") {
        if (acct.termsStatus === "required") {
          const tosTag = ui.h("span", "ggw-tag bad", t("\u672A\u540C\u610F\u6761\u6B3E", "Terms required"));
          tosTag.title = t("\u8C03\u7528\u65F6\u8FD4\u56DE\u672A\u540C\u610F\u670D\u52A1\u6761\u6B3E\uFF0C\u8BF7\u70B9\u51FB\u300C\u540C\u610F\u6761\u6B3E\u300D\u5B8C\u6210\u786E\u8BA4", "Upstream reported Terms of Service not accepted yet; click Accept Terms");
          rightTags.append(tosTag);
        } else if (acct.termsStatus === "pending") {
          const tosTag = ui.h("span", "ggw-tag warn", t("\u5F85\u540C\u610F\u6761\u6B3E", "Terms pending"));
          tosTag.title = t("\u65B0\u5BFC\u5165\u8D26\u53F7\uFF0C\u5EFA\u8BAE\u70B9\u51FB\u300C\u540C\u610F\u6761\u6B3E\u300D\u786E\u8BA4\u670D\u52A1\u6761\u6B3E\uFF08\u6216\u9996\u6B21\u6210\u529F\u8C03\u7528\u540E\u81EA\u52A8\u6807\u8BB0\u5DF2\u540C\u610F\uFF09", "Newly added account; click Accept Terms or confirm automatically on first successful call");
          rightTags.append(tosTag);
        } else {
          const tosTag = ui.h("span", "ggw-tag ok", t("\u5DF2\u540C\u610F\u6761\u6B3E", "Terms accepted"));
          if (acct.termsVersion !== void 0) {
            tosTag.title = t(`\u5DF2\u786E\u8BA4 Gemini \u670D\u52A1\u6761\u6B3E v${acct.termsVersion}`, `Accepted Gemini Terms v${acct.termsVersion}`);
          }
          rightTags.append(tosTag);
        }
      }
      const cdText = formatCooldownLeft(acct.cooldownUntil, zh);
      if (acct.authInvalid) {
        const invTag = ui.h("span", "ggw-tag bad", t("\u9700\u91CD\u65B0\u8BA4\u8BC1", "Re-auth required"));
        invTag.title = acct.authInvalidReason || t("OAuth \u4EE4\u724C\u5DF2\u5931\u6548\uFF0C\u5DF2\u81EA\u52A8\u6682\u505C\u8C03\u5EA6\uFF0C\u8BF7\u91CD\u65B0\u8BA4\u8BC1\u6216\u79FB\u9664\u6B64\u8D26\u53F7", "OAuth token expired/revoked; suspended from routing until re-authenticated");
        rightTags.append(invTag);
      } else if (cdText) {
        const cdTag = ui.h("span", "ggw-tag warn", cdText);
        if (acct.cooldownReason) cdTag.title = acct.cooldownReason;
        rightTags.append(cdTag);
      } else {
        rightTags.append(ui.h("span", "ggw-tag ok", t("\u5C31\u7EEA", "Ready")));
      }
      head.append(ident, rightTags);
      const meta = ui.h("div", "ggw-account-meta");
      meta.append(ui.h("span", "", formatShortExpiry(acct.expiresAt, zh)));
      if (routing === "failover") {
        if (acct.weeklyRemaining !== void 0) {
          const weeklyRem = Math.min(Math.max(acct.weeklyRemaining, 0), 100);
          const weeklyUsed = Math.round((100 - weeklyRem) * 10) / 10;
          meta.append(ui.h(
            "span",
            "mono",
            showRemaining ? t(`\u5468\u5269\u4F59 ${weeklyRem}%`, `Weekly left ${weeklyRem}%`) : t(`\u5468\u5DF2\u7528 ${weeklyUsed}%`, `Weekly used ${weeklyUsed}%`)
          ));
        }
        if (acct.fiveHourRemaining !== void 0) {
          const fiveRem = Math.min(Math.max(acct.fiveHourRemaining, 0), 100);
          const fiveUsed = Math.round((100 - fiveRem) * 10) / 10;
          meta.append(ui.h(
            "span",
            "mono",
            showRemaining ? t(`5h \u5269\u4F59 ${fiveRem}%`, `5h left ${fiveRem}%`) : t(`5h \u5DF2\u7528 ${fiveUsed}%`, `5h used ${fiveUsed}%`)
          ));
        }
      }
      const cardActions = ui.h("div", "ggw-account-actions");
      if (routing === "failover" && !acct.isPrimary) {
        const setPrimaryBtn = ui.button(t("\u8BBE\u4E3A\u4E3B\u7528", "Set primary"), {
          size: "sm",
          variant: "primary",
          onClick: () => void run(async () => {
            state = await invoke("set-primary", { accountId: acct.id });
            message.textContent = state.saved ? t(`\u5DF2\u5C06 ${display} \u8BBE\u4E3A\u4E3B\u7528\u8D26\u53F7\u3002`, `Set ${display} as primary account.`) : t(
              `\u5DF2\u5C06 ${display} \u8BBE\u4E3A\u4E3B\u7528\u8D26\u53F7\uFF08\u5982\u521A\u5207\u6362\u8FC7\u8C03\u5EA6\u7B56\u7565\uFF0C\u8BF7\u8BB0\u5F97\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09\u3002`,
              `Set ${display} as primary account (click Save below if you also changed the routing strategy).`
            );
            await ctx.refresh();
          })
        });
        setPrimaryBtn.disabled = working;
        cardActions.append(setPrimaryBtn);
      }
      if (protocol === "robin" && acct.termsStatus !== "accepted") {
        const termsBtn = ui.button(t("\u540C\u610F\u6761\u6B3E", "Accept Terms"), {
          size: "sm",
          ...acct.termsStatus === "required" ? { variant: "primary" } : {},
          onClick: () => void run(async () => {
            const res = await invoke(
              "accept-terms",
              { accountId: acct.id }
            );
            if (signal.aborted) return;
            state = res.status;
            message.textContent = t(
              `\u5DF2\u4E3A ${display} \u786E\u8BA4 Gemini \u670D\u52A1\u6761\u6B3E\uFF08\u7248\u672C v${res.version}\uFF09\u3002`,
              `Confirmed Gemini Terms of Service (v${res.version}) for ${display}.`
            );
          })
        });
        termsBtn.disabled = working;
        cardActions.append(termsBtn);
      }
      const reauthBtn = ui.button(t("\u91CD\u65B0\u8BA4\u8BC1", "Re-auth"), {
        size: "sm",
        ...acct.authInvalid ? { variant: "primary" } : {},
        onClick: () => void beginLogin({ targetAccountId: acct.id, forceAccountSelect: true })
      });
      reauthBtn.disabled = working || !state?.configured;
      const removeBtn = ui.button(t("\u79FB\u9664", "Remove"), {
        size: "sm",
        variant: "danger",
        onClick: () => void run(async () => {
          state = await invoke("logout", { accountId: acct.id });
          message.textContent = t(`\u5DF2\u79FB\u9664\u8D26\u53F7 ${display}\u3002`, `Removed account ${display}.`);
          await ctx.refresh();
        })
      });
      removeBtn.disabled = working;
      cardActions.append(reauthBtn, removeBtn);
      card.append(head);
      if (routing !== "failover") {
        card.append(renderInlineAccountQuota(acct, routing, barMode));
      }
      card.append(meta);
      const tierHint = protocol === "robin" ? robinTierContextHint(acct.plan) : void 0;
      if (tierHint) {
        card.append(ui.h("div", "ggw-tier-inline", t(
          `${tierHint.planLabel} \u5C42\u7EA7\u5B98\u65B9\u4E0A\u4E0B\u6587\u7A97\u53E3\u4E3A ${tierHint.limitLabel}\uFF08${tierHint.recommendedTokens} tokens\uFF09\uFF0C\u8BF7\u6CE8\u610F\u5728\u4E0B\u65B9\u6A21\u578B\u8BBE\u7F6E\u4E2D\u8C03\u6574\u300C\u4E0A\u4E0B\u6587\u7A97\u53E3\u300D\u3002`,
          `${tierHint.planLabel} tier official context window is ${tierHint.limitLabel} (${tierHint.recommendedTokens} tokens); please adjust Context window below.`
        )));
      }
      if (acct.authInvalidReason || acct.cooldownReason || acct.lastError) {
        const errText = acct.authInvalid ? t(
          `\u8BA4\u8BC1\u5DF2\u5931\u6548\u5E76\u5DF2\u6682\u505C\u8C03\u5EA6\uFF08\u8BF7\u91CD\u65B0\u8BA4\u8BC1\u6216\u79FB\u9664\uFF09\uFF1A${acct.authInvalidReason || acct.lastError || ""}`,
          `Auth invalid (suspended from routing; re-auth or remove): ${acct.authInvalidReason || acct.lastError || ""}`
        ) : acct.cooldownReason || acct.lastError || "";
        card.append(ui.h("div", "ggw-account-err", errText));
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
          isOfficial ? t("\u5B98\u65B9 Gemini API Key", "Official Gemini API Key") : state.protocol === "rpc" ? t("\u81EA\u5B9A\u4E49\u9274\u6743\u4E0E API \u5BC6\u94A5", "Custom Auth & API Key") : t("API \u5BC6\u94A5\u914D\u7F6E", "API Key")
        );
        if (state.apiKeyConfigured) {
          const hintSuffix = state.apiKeyHint ? `\uFF08${state.apiKeyHint}\uFF09` : "";
          pill.textContent = state.apiKeySource === "env" ? t(`API Key \u5DF2\u5C31\u7EEA\uFF08\u73AF\u5883\u53D8\u91CF\uFF09${hintSuffix}`, `API Key ready (env)${hintSuffix}`) : t(`API Key \u5DF2\u4FDD\u5B58${hintSuffix}`, `API Key saved${hintSuffix}`);
          pill.className = "pill on";
        } else {
          pill.textContent = t("\u5F85\u586B\u5199 API Key", "API Key required");
          pill.className = "pill off";
        }
        toggleMaskBtn.hidden = true;
        refreshQuotasBtn.hidden = true;
        apiKeyDesc.textContent = isOfficial ? t("\u76F4\u63A5\u7C98\u8D34\u4F60\u5728 Google AI Studio \u7533\u8BF7\u7684\u5B98\u65B9 Gemini API Key\uFF08AIzaSy...\uFF09\u5E76\u70B9\u51FB\u4FDD\u5B58\uFF0C\u9ED8\u8BA4\u901A\u8FC7\u5B98\u65B9 x-goog-api-key \u8BF7\u6C42\u5934\u76F4\u8FDE generativelanguage.googleapis.com\u3002\u5BC6\u94A5\u4EE5 0600 \u6743\u9650\u4FDD\u5B58\u5728\u672C\u5730\uFF0C\u4E0D\u4F1A\u5199\u5165\u660E\u6587 config.json\u3002", "Paste your official Google AI Studio Gemini API Key (AIzaSy...) and click Save. Connects directly to generativelanguage.googleapis.com via x-goog-api-key.") : state.protocol === "rpc" ? t("\u8F93\u5165\u81EA\u5EFA RPC \u7F51\u5173\u7684 API Key\uFF0C\u5E76\u6309\u9700\u81EA\u5B9A\u4E49\u9274\u6743\u8BF7\u6C42\u5934\u4E0E\u524D\u7F00\u3002\u5BC6\u94A5\u4EE5 0600 \u6743\u9650\u4FDD\u5B58\u4E8E\u672C\u5730\u76EE\u5F55\uFF0C\u4E0D\u5199\u5165 config.json\u3002", "Enter the API Key for your custom RPC gateway and customize the auth header/prefix as needed.") : t("\u7C98\u8D34\u81EA\u5EFA Web2API / \u53CD\u4EE3\u7F51\u5173\u7684\u5BC6\u94A5\u5E76\u70B9\u51FB\u4FDD\u5B58\u3002\u5BC6\u94A5\u4EE5 0600 \u6743\u9650\u4FDD\u5B58\u5728\u672C\u5730\u76EE\u5F55\uFF0C\u4E0D\u4F1A\u5199\u5165\u660E\u6587 config.json\u3002", "Paste your self-hosted Web2API / proxy API Key and click Save. Stored locally with 0600 permissions.");
        apiKeyInput.placeholder = state.apiKeyConfigured ? t(`\u5DF2\u914D\u7F6E\uFF08${state.apiKeyHint ?? "***"}\uFF09\uFF0C\u8F93\u5165\u65B0\u5BC6\u94A5\u53EF\u8986\u76D6`, `Configured (${state.apiKeyHint ?? "***"}); type a new key to replace`) : isOfficial ? t("\u7C98\u8D34\u5B98\u65B9 Gemini API Key\uFF08\u4F8B\u5982 AIzaSy...\uFF09", "Paste official Gemini API Key (e.g. AIzaSy...)") : t("\u7C98\u8D34 API Key\uFF08\u4F8B\u5982 AIzaSy... \u6216 sk-...\uFF09", "Paste API Key (e.g. AIzaSy... or sk-...)");
        saveApiKeyBtn.disabled = working;
        clearApiKeyBtn.disabled = working;
        clearApiKeyBtn.hidden = state.apiKeySource !== "stored";
        headerPresetField.hidden = isOfficial;
        const nextFormKey = JSON.stringify([state.protocol, isOfficial, state.credentialHeader, state.credentialPrefix, state.secretVar ?? ""]);
        if (!working && nextFormKey !== lastApiKeyFormKey) {
          lastApiKeyFormKey = nextFormKey;
          credHeaderInput.value = isOfficial ? "x-goog-api-key" : state.credentialHeader;
          credPrefixInput.value = isOfficial ? "" : state.credentialPrefix;
          secretVarInput.value = state.secretVar ?? "";
          const preset = state.credentialHeader === "x-goog-api-key" && state.credentialPrefix === "" ? "goog" : state.credentialHeader.toLowerCase() === "authorization" && state.credentialPrefix === "Bearer " ? "bearer" : "custom";
          headerPresetSelect.value = preset;
          customCredGrid.hidden = isOfficial || preset !== "custom" && state.protocol !== "rpc";
        }
        wasSignedIn = state.signedIn;
        wasPending = state.pending;
        wasAccountCount = count;
        return;
      }
      setPanelTitle(root, t("\u6D4F\u89C8\u5668 OAuth \u8BA4\u8BC1", "Browser OAuth"));
      if (!state.configured) {
        pill.textContent = t("\u5F85\u586B\u5199 OAuth \u914D\u7F6E", "OAuth config required");
        pill.className = "pill off";
        if (!autoOpenedCfg) {
          autoOpenedCfg = true;
          cfgDetails.open = true;
          if (!cfgLoaded) void loadOAuthConfig().catch(() => {
          });
        }
      } else if (count > 1) {
        pill.textContent = t(`\u5DF2\u8BA4\u8BC1\uFF08${count} \u4E2A\u8D26\u53F7 \xB7 \u8D26\u53F7\u6C60\u5C31\u7EEA\uFF09`, `Signed in (${count} accounts)`);
        pill.className = "pill on";
      } else if (state.signedIn) {
        pill.textContent = t("\u5DF2\u8BA4\u8BC1\uFF081 \u4E2A\u8D26\u53F7 \xB7 \u672C\u5730\u5DF2\u4FDD\u5B58\uFF09", "Signed in (1 account)");
        pill.className = "pill on";
      } else if (state.pending) {
        pill.textContent = t("\u7B49\u5F85\u6D4F\u89C8\u5668\u6388\u6743\u2026", "Waiting for browser\u2026");
        pill.className = "pill plain";
      } else {
        pill.textContent = t("\u672A\u8BA4\u8BC1", "Not signed in");
        pill.className = "pill off";
      }
      const masked = state.emailsMasked !== false;
      toggleMaskBtn.hidden = count === 0;
      toggleMaskBtn.disabled = working;
      toggleMaskBtn.textContent = masked ? t("\u663E\u793A\u8D26\u53F7\u540D", "Show account names") : t("\u9690\u85CF\u8D26\u53F7\u540D\uFF08\u8131\u654F\uFF09", "Mask account names");
      toggleMaskBtn.title = masked ? t("\u5F53\u524D\u5DF2\u5F00\u542F\u8131\u654F\uFF08\u4EC5\u663E\u793A\u9996\u5C3E\u5B57\uFF09\uFF0C\u70B9\u51FB\u663E\u793A\u5168\u90E8\u5B8C\u6574\u8D26\u53F7\u540D", "Emails are masked by default; click to reveal all full account names") : t("\u5F53\u524D\u663E\u793A\u5B8C\u6574\u8D26\u53F7\u540D\uFF0C\u70B9\u51FB\u91CD\u65B0\u9690\u85CF\u4E3A\u8131\u654F\u683C\u5F0F", "Showing full account names; click to mask all names again");
      loginBtn.disabled = working || !state.configured;
      loginBtn.textContent = state.pending ? t("\u91CD\u65B0\u6253\u5F00\u6D4F\u89C8\u5668\u8BA4\u8BC1", "Reopen browser auth") : count > 0 ? t("\u6DFB\u52A0\u8D26\u53F7\uFF08\u6D4F\u89C8\u5668\u767B\u5F55\uFF09", "Add account (Browser)") : t("\u6253\u5F00\u6D4F\u89C8\u5668\u8BA4\u8BC1", "Sign in with Browser");
      const showTerms = state.signedIn && state.protocol === "robin";
      const anyNeedsTerms = showTerms && state.accounts.some((a) => a.termsStatus !== "accepted");
      viewTermsBtn.hidden = !showTerms;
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
      refreshQuotasBtn.hidden = count === 0 || state.protocol !== "robin";
      refreshQuotasBtn.disabled = working;
      routingField.hidden = !state.authEnabled;
      routingSelect.disabled = working;
      if (!working && routingSelect.value !== routing) {
        routingSelect.value = routing;
      }
      routingHint.hidden = !state.authEnabled || count === 0;
      if (routing === "round-robin") {
        routingHint.textContent = t(
          "\u5F53\u524D\u4E3A\u8F6E\u8BE2\u6A21\u5F0F\uFF1A\u6240\u6709\u8D26\u53F7\u8F6E\u6D41\u8C03\u7528\uFF08\u65E0\u4E3B\u4ECE\u533A\u5206\uFF09\uFF1B\u82E5\u5B9E\u6D4B\u8DEF\u7531\u4E0E\u6240\u9009\u4E0D\u7B26\u4E14\u6C60\u5185\u6709\u5176\u4ED6\u53EF\u7528\u8D26\u53F7\uFF0C\u4F1A\u5C1D\u8BD5\u5207\u6362\u91CD\u8BD5\u3002",
          "Round-robin: healthy accounts rotate without primary/backup roles; routing mismatches may fail over when alternatives exist."
        );
      } else if (routing === "least-used") {
        routingHint.textContent = t(
          "\u5F53\u524D\u4E3A\u5468\u989D\u5EA6\u4F59\u91CF\u4F18\u5148\u6A21\u5F0F\uFF1A\u6309\u6BCF\u5468\u5269\u4F59\u989D\u5EA6\u6BD4\u4F8B\u4ECE\u9AD8\u5230\u4F4E\u8C03\u5EA6\uFF08\u907F\u5F00\u51B7\u5374\u4E2D\u6216 5h \u4F59\u91CF\u8017\u5C3D\u8D26\u53F7\uFF09\u3002",
          "Weekly quota first: routes to the available account with the highest weekly quota remaining."
        );
      } else if (routing === "least-used-5h") {
        routingHint.textContent = t(
          "\u5F53\u524D\u4E3A 5 \u5C0F\u65F6\u7A97\u53E3\u4F59\u91CF\u4F18\u5148\u6A21\u5F0F\uFF1A\u6309 5 \u5C0F\u65F6\u7A97\u53E3\u5269\u4F59\u989D\u5EA6\u6BD4\u4F8B\u4ECE\u9AD8\u5230\u4F4E\u8C03\u5EA6\uFF08\u907F\u5F00\u51B7\u5374\u4E2D\u6216\u5468\u989D\u5EA6\u8017\u5C3D\u8D26\u53F7\uFF09\u3002",
          "5-hour quota first: routes to the available account with the highest 5-hour window quota remaining."
        );
      } else {
        routingHint.textContent = t(
          "\u5F53\u524D\u4E3A\u4E3B\u5907\u6545\u969C\u8F6C\u79FB\u6A21\u5F0F\uFF1A\u4F18\u5148\u4F7F\u7528\u300C\u4E3B\u7528\u300D\u8D26\u53F7\uFF0C\u9047 429 / \u8DEF\u7531\u4E0E\u6240\u9009\u4E0D\u7B26 / \u8BA4\u8BC1\u5F02\u5E38\u65F6\u5C1D\u8BD5\u5207\u6362\u5176\u4ED6\u53EF\u7528\u8D26\u53F7\u3002",
          "Failover: uses the primary account first and tries backups on 429, routing mismatch, or auth failures."
        );
      }
      if (state.pending) {
        const target = state.pendingTargetAccountId ? state.accounts.find((a) => a.id === state.pendingTargetAccountId) : void 0;
        pendingNote.textContent = target ? t(`\u6B63\u5728\u7B49\u5F85 ${accountDisplayName(target.id, target.email, zh, masked)} \u91CD\u65B0\u6388\u6743\u2026`, `Waiting to re-authenticate ${accountDisplayName(target.id, target.email, zh, masked)}\u2026`) : count > 0 ? t("\u6B63\u5728\u7B49\u5F85\u65B0\u589E\u8D26\u53F7\u5B8C\u6210\u6D4F\u89C8\u5668\u6388\u6743\u2026", "Waiting for the new account to finish browser authorization\u2026") : t("\u6B63\u5728\u7B49\u5F85\u6D4F\u89C8\u5668\u6388\u6743\u56DE\u8C03\u2026", "Waiting for browser OAuth callback\u2026");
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
      const barMode = state.quotaBarMode === "used" ? "used" : "remaining";
      const minuteBucket = Math.floor(Date.now() / 3e4);
      const nextFp = JSON.stringify({
        working,
        configured: state.configured,
        protocol: state.protocol,
        routing,
        masked,
        barMode,
        accounts: state.accounts,
        cdBucket: state.accounts.some((a) => a.cooldownUntil && a.cooldownUntil > Date.now()) ? minuteBucket : 0
      });
      if (nextFp !== accountsFingerprint) {
        accountsFingerprint = nextFp;
        if (count === 0) {
          accountsBox.replaceChildren();
        } else {
          const now = Date.now();
          const displayed = isQuotaRouting(routing) ? sortByQuotaPriority(state.accounts, (a) => ({
            cooled: Boolean(a.authInvalid || a.cooldownUntil && a.cooldownUntil > now),
            cooldownUntil: a.authInvalid ? Number.MAX_SAFE_INTEGER : a.cooldownUntil,
            fiveHourRemaining: a.fiveHourRemaining,
            weeklyRemaining: a.weeklyRemaining
          }), routing) : state.accounts;
          const topId = isQuotaRouting(routing) ? displayed[0]?.id : void 0;
          accountsBox.replaceChildren(
            ...displayed.map((acct, index) => renderAccountCard(
              acct,
              state.protocol,
              masked,
              routing,
              barMode,
              index,
              Boolean(topId && acct.id === topId && !acct.authInvalid && !(acct.cooldownUntil && acct.cooldownUntil > now))
            ))
          );
        }
      }
      const rows = [
        state.clientId ? { k: t("\u5BA2\u6237\u7AEF ID", "Client ID"), v: state.clientId } : null,
        state.redirectUri ? { k: t("\u56DE\u8C03\u5730\u5740", "Redirect URI"), v: state.redirectUri } : null
      ].filter((r) => Boolean(r));
      infoBox.replaceChildren(...rows.length ? [ui.kv(rows)] : []);
      if (state.error) {
        message.textContent = state.error;
        message.classList.add("bad");
      } else if ((!wasSignedIn || wasPending || count > wasAccountCount) && !state.pending && state.signedIn) {
        message.textContent = count > 1 ? t(`\u8D26\u53F7\u8BA4\u8BC1\u6210\u529F\u5E76\u5DF2\u52A0\u5165\u8D26\u53F7\u6C60\uFF08\u5171 ${count} \u4E2A\u8D26\u53F7\uFF09\uFF0C\u53EF\u70B9\u51FB\u4E0B\u65B9\u300C\u7ACB\u5373\u67E5\u8BE2\u989D\u5EA6\u300D\u67E5\u770B\u5404\u53F7\u4F59\u91CF\u3002`, `Account added to pool (${count} accounts total). Query quota below to inspect all accounts.`) : t("\u8BA4\u8BC1\u6210\u529F\u5E76\u5DF2\u672C\u5730\u4FDD\u5B58\uFF0C\u73B0\u5728\u53EF\u4EE5\u76F4\u63A5\u300C\u6D4B\u8BD5\u8FDE\u63A5\u300D\u6216\u4FDD\u5B58\u540E\u76F4\u63A5\u8C03\u7528\u3002", "Signed in and saved locally. Ready to test or invoke directly.");
        message.classList.remove("bad");
      }
      wasSignedIn = state.signedIn;
      wasPending = state.pending;
      wasAccountCount = count;
    }
    async function refresh() {
      if (polling || working || signal.aborted) return;
      polling = true;
      try {
        const next = await invoke("status");
        if (signal.aborted || working) return;
        const accountChanged = next.signedIn !== wasSignedIn || next.accounts.length !== wasAccountCount;
        state = next;
        paint();
        if (accountChanged) await ctx.refresh();
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add("bad");
        }
      } finally {
        polling = false;
      }
    }
    async function run(action) {
      if (working || signal.aborted) return;
      working = true;
      message.textContent = "";
      message.classList.remove("bad");
      paint();
      try {
        await action();
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add("bad");
        }
      } finally {
        working = false;
        if (!signal.aborted) paint();
      }
    }
    const onPanelSync = (ev) => {
      if (ev.instanceName !== name) return;
      if (ev.kind === "gateway") {
        lastApiKeyFormKey = "";
        void refresh();
      } else if (ev.kind === "quota-bar-mode") {
        if (state) {
          state = { ...state, quotaBarMode: ev.mode };
          paint();
        } else {
          void refresh();
        }
      } else if ((ev.kind === "mask" || ev.kind === "quota") && ev.source !== "auth") {
        void refresh();
      }
    };
    subscribePanelSync(onPanelSync, signal);
    await refresh();
    ctx.interval(() => {
      void refresh();
    }, 2e3);
  }
};
var quotaPanel = {
  async mount(ctx) {
    const { ui, root, signal } = ctx;
    const zh = isZh(ctx);
    const t = (cn, en) => zh ? cn : en;
    const name = ctx.scope.instance;
    if (!name) return;
    root.classList.add("ggw-panel");
    let selectedAccountId = "all";
    let emailsMasked = true;
    let quotaBarMode = "remaining";
    let accountRouting = "failover";
    let currentProtocol = "robin";
    let currentQuotaEndpoint = "";
    let lastSnapshot;
    let savingRoutes = false;
    const customRoutesSection = ui.h("div", "ggw-section");
    customRoutesSection.hidden = true;
    const routesDesc = ui.h("div", "sh-desc");
    const genRouteInput = ui.input({ cls: "mono", placeholder: "generate?$alt=json" });
    const uploadRouteInput = ui.input({ cls: "mono", placeholder: "upload" });
    const deleteRouteInput = ui.input({ cls: "mono", placeholder: "conversations/{conversationId}" });
    const convHeaderInput = ui.input({ cls: "mono", placeholder: "x-conversation-id" });
    const quotaRouteInput = ui.input({ cls: "mono", placeholder: "/quota" });
    const genRouteField = ui.field(t("\u751F\u6210\u8DEF\u7531 (generationEndpoint)", "Generation endpoint"), genRouteInput);
    const uploadRouteField = ui.field(t("\u9644\u4EF6\u4E0A\u4F20\u8DEF\u7531 (uploadEndpoint\uFF0C\u53EF\u9009)", "Upload endpoint (optional)"), uploadRouteInput);
    const deleteRouteField = ui.field(t("\u4F1A\u8BDD\u6E05\u7406\u8DEF\u7531 (deleteEndpoint\uFF0C\u542B {conversationId}\uFF0C\u53EF\u9009)", "Delete endpoint with {conversationId} (optional)"), deleteRouteInput);
    const convHeaderField = ui.field(t("\u4F1A\u8BDD ID \u54CD\u5E94\u5934 (conversationHeader\uFF0C\u53EF\u9009)", "Conversation ID header (optional)"), convHeaderInput);
    const quotaRouteField = ui.field(t("\u81EA\u5B9A\u4E49\u989D\u5EA6\u67E5\u8BE2\u8DEF\u7531 (quotaEndpoint\uFF0C\u53EF\u9009)", "Quota endpoint (optional)"), quotaRouteInput);
    const routesActions = ui.rowbar();
    const saveRoutesBtn = ui.button(t("\u4FDD\u5B58\u81EA\u5B9A\u4E49\u8DEF\u7531", "Save custom routes"), {
      size: "sm",
      variant: "primary",
      onClick: () => void saveRoutes()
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
      routesMsg
    );
    const quotaSection = ui.h("div", "ggw-section");
    const topBar = ui.h("div", "ggw-quota-toolbar");
    const accountSelect = ui.select({
      options: [{ value: "all", label: t("\u5168\u90E8\u8D26\u53F7", "All accounts") }],
      onChange: (value) => {
        selectedAccountId = value || "all";
        void fetchQuota(true);
      }
    });
    accountSelect.classList.add("ggw-quota-select");
    accountSelect.hidden = true;
    const queryBtn = ui.button(t("\u7ACB\u5373\u67E5\u8BE2\u989D\u5EA6", "Query quota"), {
      size: "sm",
      variant: "primary",
      onClick: () => void fetchQuota(true)
    });
    const toggleBarModeBtn = ui.button(t("\u663E\u793A\uFF1A\u5269\u4F59\u989D\u5EA6", "Bars: Remaining"), {
      size: "sm",
      onClick: () => void toggleQuotaBarMode()
    });
    const toggleMaskBtn = ui.button(t("\u663E\u793A\u8D26\u53F7\u540D", "Show account names"), {
      size: "sm",
      onClick: () => void toggleQuotaMask()
    });
    toggleMaskBtn.hidden = true;
    const planPill = ui.pill(t("\u672A\u67E5\u8BE2", "Idle"), "plain");
    topBar.append(accountSelect, queryBtn, toggleBarModeBtn, toggleMaskBtn, planPill);
    const cardsBox = ui.h("div", "ggw-quota-cards");
    const footnote = ui.h("div", "sh-desc");
    const message = ui.msgline();
    quotaSection.append(topBar, cardsBox, footnote, message);
    root.append(customRoutesSection, quotaSection);
    function applyRoutesView(routes) {
      currentProtocol = routes.protocol;
      currentQuotaEndpoint = routes.quotaEndpoint.trim();
      const isRobin = routes.protocol === "robin";
      const isOfficial = routes.isOfficialGemini;
      const isRpc = routes.protocol === "rpc";
      setPanelTitle(
        root,
        isRobin ? t("\u989D\u5EA6\u67E5\u8BE2", "Quota & Usage") : isOfficial ? t("\u5B98\u65B9\u63A5\u53E3\u8BF4\u660E", "Official API Info") : isRpc ? t("\u81EA\u5B9A\u4E49\u8DEF\u7531\u4E0E\u7AEF\u70B9", "Custom RPC Routes") : t("\u81EA\u5B9A\u4E49\u63A5\u53E3\u4E0E\u989D\u5EA6", "Custom Endpoints & Quota")
      );
      customRoutesSection.hidden = isRobin;
      quotaSection.hidden = !isRobin && (isOfficial || !currentQuotaEndpoint);
      if (!isRobin) {
        routesDesc.textContent = isOfficial ? t("\u5F53\u524D\u4F7F\u7528 Google \u5B98\u65B9 Gemini API\uFF08generativelanguage.googleapis.com\uFF09\uFF0C\u8BF7\u6C42\u4F1A\u81EA\u52A8\u6309\u5B98\u65B9 v1beta \u534F\u8BAE\u53D1\u9001\uFF08\u542B 2.5 / 3.x \u601D\u8003\u914D\u7F6E\u4E0E\u5DE5\u5177\u8C03\u7528\u7B7E\u540D\u517C\u5BB9\uFF09\uFF0C\u65E0\u9700\u624B\u52A8\u914D\u7F6E\u81EA\u5B9A\u4E49\u8DEF\u7531\uFF1B\u989D\u5EA6\u4E0E\u8BA1\u8D39\u8BF7\u5728 Google AI Studio / Cloud Console \u67E5\u770B\u3002", "Using official Google Gemini API (generativelanguage.googleapis.com) with native v1beta streaming, thinkingConfig normalization, and thoughtSignature handling. Check usage and billing in Google AI Studio or Cloud Console.") : isRpc ? t("\u914D\u7F6E\u81EA\u5EFA RPC \u7F51\u5173\u7684\u751F\u6210\u3001\u4E0A\u4F20\u3001\u4F1A\u8BDD\u6E05\u7406\u4E0E\u53EF\u9009\u989D\u5EA6\u67E5\u8BE2\u8DEF\u7531\uFF08\u7559\u7A7A\u5219\u4F7F\u7528\u9ED8\u8BA4\u503C\uFF09\u3002", "Customize generation, upload, cleanup, and optional quota routes for your RPC gateway.") : t("\u6309\u9700\u8986\u76D6\u81EA\u5EFA Web2API Gemini \u7F51\u5173\u7684\u6D41\u5F0F\u751F\u6210\u3001\u9644\u4EF6\u4E0A\u4F20\u6216\u989D\u5EA6\u67E5\u8BE2\u8DEF\u7531\uFF08\u7559\u7A7A\u5219\u4F7F\u7528 Gemini \u9ED8\u8BA4\u8DEF\u7531\uFF09\u3002", "Override self-hosted Web2API Gemini generation, upload, or optional quota routes (leave blank for defaults).");
        genRouteField.hidden = isOfficial;
        uploadRouteField.hidden = isOfficial;
        quotaRouteField.hidden = isOfficial;
        routesActions.hidden = isOfficial;
        routesMsg.hidden = isOfficial;
        genRouteInput.placeholder = isRpc ? "generate?$alt=json" : "v1beta/models/{model}:streamGenerateContent?alt=sse";
        genRouteInput.value = routes.generationEndpoint;
        uploadRouteInput.value = routes.uploadEndpoint;
        deleteRouteInput.value = routes.deleteEndpoint;
        convHeaderInput.value = routes.conversationHeader;
        quotaRouteInput.value = routes.quotaEndpoint;
        deleteRouteField.hidden = !isRpc;
        convHeaderField.hidden = !isRpc;
        saveRoutesBtn.textContent = isRpc ? t("\u4FDD\u5B58\u81EA\u5B9A\u4E49\u8DEF\u7531", "Save custom routes") : t("\u4FDD\u5B58\u63A5\u53E3\u914D\u7F6E", "Save endpoints");
      }
    }
    async function loadRoutesState() {
      try {
        const routes = await ctx.invoke("routes-state", [{ name }]);
        if (signal.aborted) return void 0;
        applyRoutesView(routes);
        return routes;
      } catch {
        return void 0;
      }
    }
    async function saveRoutes() {
      if (savingRoutes || signal.aborted) return;
      savingRoutes = true;
      saveRoutesBtn.disabled = true;
      routesMsg.textContent = "";
      routesMsg.classList.remove("bad");
      try {
        const routes = await ctx.invoke("save-routes", [{
          name,
          generationEndpoint: genRouteInput.value,
          uploadEndpoint: uploadRouteInput.value,
          ...currentProtocol === "rpc" ? {
            deleteEndpoint: deleteRouteInput.value,
            conversationHeader: convHeaderInput.value
          } : {},
          quotaEndpoint: quotaRouteInput.value
        }]);
        if (signal.aborted) return;
        applyRoutesView(routes);
        routesMsg.textContent = t("\u81EA\u5B9A\u4E49\u8DEF\u7531\u5DF2\u540C\u6B65\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09\u3002", "Custom routes synced. Click Save below to persist.");
      } catch (err) {
        if (!signal.aborted) {
          routesMsg.textContent = err instanceof Error ? err.message : String(err);
          routesMsg.classList.add("bad");
        }
      } finally {
        savingRoutes = false;
        saveRoutesBtn.disabled = false;
      }
    }
    let loading = false;
    let waitingForAuth = false;
    let autoQueryDone = false;
    function updateBarModeButton() {
      toggleBarModeBtn.hidden = lastSnapshot?.supported === false;
      toggleBarModeBtn.disabled = loading;
      const showRemaining = quotaBarMode !== "used";
      toggleBarModeBtn.textContent = showRemaining ? t("\u663E\u793A\uFF1A\u5269\u4F59\u989D\u5EA6", "Bars: Remaining") : t("\u663E\u793A\uFF1A\u5DF2\u7528\u7528\u91CF", "Bars: Used");
      toggleBarModeBtn.title = showRemaining ? t("\u5F53\u524D\u8FDB\u5EA6\u6761\u6309\u5269\u4F59\u989D\u5EA6\u663E\u793A\uFF08\u6EE1\u683C\u8868\u793A\u4F59\u91CF\u5145\u8DB3\uFF09\uFF0C\u70B9\u51FB\u5207\u6362\u4E3A\u6309\u5DF2\u7528\u7528\u91CF\u663E\u793A", "Showing remaining quota (full bar = plenty left). Click to switch to used quota.") : t("\u5F53\u524D\u8FDB\u5EA6\u6761\u6309\u5DF2\u7528\u7528\u91CF\u663E\u793A\uFF08\u968F\u6D88\u8017\u9012\u589E\uFF09\uFF0C\u70B9\u51FB\u5207\u56DE\u6309\u5269\u4F59\u989D\u5EA6\u663E\u793A", "Showing used quota (grows with usage). Click to switch back to remaining quota.");
    }
    function updateMaskButton() {
      const hasAccounts = Boolean(lastSnapshot?.accountOptions?.length);
      toggleMaskBtn.hidden = !hasAccounts;
      toggleMaskBtn.disabled = loading;
      toggleMaskBtn.textContent = emailsMasked ? t("\u663E\u793A\u8D26\u53F7\u540D", "Show account names") : t("\u9690\u85CF\u8D26\u53F7\u540D\uFF08\u8131\u654F\uFF09", "Mask account names");
      toggleMaskBtn.title = emailsMasked ? t("\u5F53\u524D\u5DF2\u5F00\u542F\u8131\u654F\uFF08\u4EC5\u663E\u793A\u9996\u5C3E\u5B57\uFF09\uFF0C\u70B9\u51FB\u663E\u793A\u5168\u90E8\u5B8C\u6574\u8D26\u53F7\u540D", "Emails are masked by default; click to reveal all full account names") : t("\u5F53\u524D\u663E\u793A\u5B8C\u6574\u8D26\u53F7\u540D\uFF0C\u70B9\u51FB\u91CD\u65B0\u9690\u85CF\u4E3A\u8131\u654F\u683C\u5F0F", "Showing full account names; click to mask all names again");
    }
    function applyLabelsToSnapshot(labels) {
      emailsMasked = labels.emailsMasked;
      quotaBarMode = labels.quotaBarMode === "used" ? "used" : "remaining";
      accountRouting = labels.accountRouting;
      if (!lastSnapshot) {
        updateBarModeButton();
        updateMaskButton();
        return;
      }
      const emailMap = new Map(labels.accountOptions.map((o) => [o.id, o.email]));
      const next = {
        ...lastSnapshot,
        emailsMasked: labels.emailsMasked,
        quotaBarMode: labels.quotaBarMode,
        accountRouting: labels.accountRouting,
        accountOptions: labels.accountOptions,
        ...lastSnapshot.accounts ? {
          accounts: lastSnapshot.accounts.map((acct) => {
            const nextEmail = emailMap.get(acct.accountId);
            return {
              ...acct,
              ...nextEmail !== void 0 ? { email: nextEmail } : {}
            };
          })
        } : {}
      };
      renderSnapshot(next);
    }
    async function toggleQuotaBarMode() {
      if (loading || signal.aborted) return;
      toggleBarModeBtn.disabled = true;
      try {
        const nextMode = quotaBarMode === "used" ? "remaining" : "used";
        const res = await ctx.invoke("set-bar-mode", [{ name, mode: nextMode }]);
        if (signal.aborted) return;
        applyLabelsToSnapshot(res);
        broadcastPanelSync({ kind: "quota-bar-mode", instanceName: name, mode: res.quotaBarMode });
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add("bad");
        }
      } finally {
        if (!signal.aborted) updateBarModeButton();
      }
    }
    async function toggleQuotaMask() {
      if (loading || signal.aborted) return;
      toggleMaskBtn.disabled = true;
      try {
        const res = await ctx.invoke("set-mask", [{ name, masked: !emailsMasked }]);
        if (signal.aborted) return;
        applyLabelsToSnapshot(res);
        broadcastPanelSync({ kind: "mask", instanceName: name, source: "quota" });
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add("bad");
        }
      } finally {
        if (!signal.aborted) updateMaskButton();
      }
    }
    async function syncLabelsFromServer() {
      if (signal.aborted) return;
      try {
        const res = await ctx.invoke("account-labels", [{ name }]);
        if (!signal.aborted) applyLabelsToSnapshot(res);
      } catch {
      }
    }
    function windowTitle(id, title) {
      if (id === "fiveHour") return t("5 \u5C0F\u65F6\u989D\u5EA6", "5-hour");
      if (id === "weekly") return t("\u6BCF\u5468\u989D\u5EA6", "Weekly");
      return title || id;
    }
    function syncAccountSelect(snap) {
      const opts = snap.accountOptions ?? [];
      if (opts.length === 0) {
        accountSelect.hidden = true;
        selectedAccountId = "all";
        return;
      }
      accountSelect.hidden = false;
      const validIds = /* @__PURE__ */ new Set(["all", ...opts.map((o) => o.id)]);
      if (!validIds.has(selectedAccountId)) {
        selectedAccountId = "all";
      }
      const masked = snap.emailsMasked !== false;
      const showPrimary = accountRouting === "failover";
      const nextOptions = [
        { value: "all", label: t(`\u5168\u90E8\u8D26\u53F7 (${opts.length})`, `All accounts (${opts.length})`) },
        ...opts.map((o) => {
          const base = accountDisplayName(o.id, o.email, zh, masked);
          return {
            value: o.id,
            label: showPrimary && o.isPrimary ? `${base} [${t("\u4E3B\u7528", "Primary")}]` : base
          };
        })
      ];
      accountSelect.replaceChildren(
        ...nextOptions.map((item) => {
          const el = document.createElement("option");
          el.value = item.value;
          el.textContent = item.label;
          return el;
        })
      );
      accountSelect.value = selectedAccountId;
    }
    function renderCompactBar(win) {
      const bar = ui.h("div", "ggw-qbar");
      const head = ui.h("div", "ggw-qbar-head");
      const lbl = ui.h("span", "ggw-qbar-lbl", windowTitle(win.id, win.title));
      const valWrap = ui.h("span", "ggw-qbar-val-wrap");
      const val = ui.h("span", "ggw-qbar-val");
      const showRemaining = quotaBarMode !== "used";
      const remaining = Math.min(Math.max(win.remainingPercent, 0), 100);
      const used = Math.min(Math.max(win.usedPercent, 0), 100);
      const barTone = win.usedPercent >= 90 ? "bad" : win.usedPercent >= 75 ? "warn" : "";
      const displayPercent = showRemaining ? remaining : used;
      const mainStrong = ui.h(
        "b",
        "",
        showRemaining ? t(`\u5269\u4F59 ${win.remainingPercent}%`, `${win.remainingPercent}% left`) : t(`\u5DF2\u7528 ${win.usedPercent}%`, `${win.usedPercent}% used`)
      );
      const subText = showRemaining ? t(` \xB7 \u5DF2\u7528 ${win.usedPercent}%`, ` \xB7 ${win.usedPercent}% used`) : t(` \xB7 \u5269\u4F59 ${win.remainingPercent}%`, ` \xB7 ${win.remainingPercent}% left`);
      val.append(mainStrong, subText);
      const ring = createQuotaRingSvg(displayPercent, barTone);
      if (ring) valWrap.append(ring);
      valWrap.append(val);
      head.append(lbl, valWrap);
      const track = ui.h("div", "ggw-qbar-track");
      const fillTone = barTone ? `ggw-qbar-fill ${barTone}` : "ggw-qbar-fill";
      const fill = ui.h("div", fillTone);
      fill.style.width = `${displayPercent}%`;
      track.append(fill);
      bar.append(head, track);
      if (win.resetsAt) {
        const resetMs = Date.parse(win.resetsAt) - Date.now();
        const compactReset = Number.isFinite(resetMs) ? formatDuration(resetMs, zh) : win.resetsAt;
        const foot = ui.h("div", "ggw-qbar-foot", compactReset);
        if (Number.isFinite(resetMs)) {
          foot.title = new Date(win.resetsAt).toLocaleString();
        }
        bar.append(foot);
      }
      return bar;
    }
    function renderAccountQuotaCard(acct, masked, routing, isTopPriority, titleOverride) {
      const highlight = !titleOverride && (routing === "failover" ? acct.isPrimary : isQuotaRouting(routing) && isTopPriority);
      const card = ui.h("div", highlight ? "ggw-quota-card is-primary" : "ggw-quota-card");
      const head = ui.h("div", "ggw-quota-card-head");
      const display = titleOverride ?? accountDisplayName(acct.accountId, acct.email, zh, masked);
      const title = ui.h("div", "ggw-quota-card-title", display);
      title.title = display;
      const tags = ui.h("span", "ggw-tags");
      if (!titleOverride) {
        if (routing === "failover" && acct.isPrimary) {
          tags.append(ui.h("span", "ggw-tag primary", t("\u4E3B\u7528", "Primary")));
        } else if (isQuotaRouting(routing) && isTopPriority) {
          tags.append(ui.h("span", "ggw-tag primary", t("\u5F53\u524D\u4F18\u5148", "Next up")));
        }
      }
      if (acct.plan) tags.append(ui.h("span", "ggw-tag plan", acct.plan));
      const cdText = formatCooldownLeft(acct.cooldownUntil, zh);
      if (cdText) {
        const cdTag = ui.h("span", "ggw-tag warn", cdText);
        if (acct.cooldownReason) cdTag.title = acct.cooldownReason;
        tags.append(cdTag);
      }
      head.append(title, tags);
      card.append(head);
      if (acct.error) {
        card.append(ui.h("div", "ggw-quota-err", acct.error));
      } else if (!acct.windows.length) {
        card.append(ui.h("div", "sh-desc", t("\u63A5\u53E3\u672A\u8FD4\u56DE\u65F6\u95F4\u7A97\u53E3\u989D\u5EA6\u6570\u636E\u3002", "No quota windows returned.")));
      } else {
        const bars = ui.h("div", "ggw-qbars");
        const orderedWins = routing === "least-used-5h" ? [...acct.windows].sort((a, b) => a.id === "fiveHour" ? -1 : b.id === "fiveHour" ? 1 : 0) : routing !== "failover" ? [...acct.windows].sort((a, b) => a.id === "weekly" ? -1 : b.id === "weekly" ? 1 : 0) : acct.windows;
        for (const win of orderedWins) {
          bars.append(renderCompactBar(win));
        }
        card.append(bars);
      }
      const tierHint = currentProtocol === "robin" ? robinTierContextHint(acct.plan, acct.userTier) : void 0;
      if (acct.creditsRemaining !== void 0 || acct.userTier || tierHint) {
        const foot = ui.h("div", "ggw-quota-card-foot");
        if (acct.userTier) foot.append(ui.h("span", "mono", acct.userTier));
        if (tierHint) {
          foot.append(ui.h("span", "ggw-tier-inline", t(
            `\u4E0A\u4E0B\u6587\u7A97\u53E3\uFF1A${tierHint.limitLabel}\uFF08${tierHint.recommendedTokens} tokens\uFF0C\u6CE8\u610F\u8C03\u6574\uFF09`,
            `Context limit: ${tierHint.limitLabel} (${tierHint.recommendedTokens} tokens; adjust accordingly)`
          )));
        }
        if (acct.creditsRemaining !== void 0) {
          foot.append(ui.h("span", "", t(`\u8D85\u989D Credits\uFF1A${acct.creditsRemaining}`, `Overage Credits: ${acct.creditsRemaining}`)));
        }
        card.append(foot);
      }
      return card;
    }
    function renderSnapshot(snap) {
      lastSnapshot = snap;
      if (typeof snap.emailsMasked === "boolean") {
        emailsMasked = snap.emailsMasked;
      }
      if (snap.quotaBarMode === "used" || snap.quotaBarMode === "remaining") {
        quotaBarMode = snap.quotaBarMode;
      }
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
        planPill.textContent = t("\u5F85\u8BA4\u8BC1", "Auth required");
        planPill.className = "pill plain";
        footnote.textContent = t("\u5B8C\u6210\u4E0A\u65B9\u6D4F\u89C8\u5668 OAuth \u8BA4\u8BC1\u540E\uFF0C\u5C06\u81EA\u52A8\u67E5\u8BE2\u989D\u5EA6\u3002", "Quota will load automatically once browser OAuth login completes.");
        return;
      }
      waitingForAuth = false;
      autoQueryDone = true;
      if (!snap.supported) {
        planPill.textContent = t("\u4E0D\u9002\u7528", "N/A");
        planPill.className = "pill plain";
        footnote.textContent = snap.note ?? "";
        return;
      }
      const acctCards = snap.accounts;
      if (acctCards && acctCards.length > 0) {
        const okCount = acctCards.filter((a) => !a.error).length;
        if (okCount === 0) {
          planPill.textContent = t("\u67E5\u8BE2\u5931\u8D25", "Failed");
          planPill.className = "pill off";
        } else if (acctCards.length === 1) {
          planPill.textContent = acctCards[0].plan ? t(`\u8BA2\u9605\uFF1A${acctCards[0].plan}`, `Plan: ${acctCards[0].plan}`) : t("\u5DF2\u67E5\u8BE2", "Loaded");
          planPill.className = "pill on";
        } else {
          planPill.textContent = okCount === acctCards.length ? t(`\u5DF2\u67E5\u8BE2 \xB7 ${okCount} \u4E2A\u8D26\u53F7`, `Loaded \xB7 ${okCount} accounts`) : t(`\u90E8\u5206\u6210\u529F \xB7 ${okCount}/${acctCards.length}`, `Partial \xB7 ${okCount}/${acctCards.length}`);
          planPill.className = okCount > 0 ? "pill on" : "pill off";
        }
        const now = Date.now();
        const orderedCards = isQuotaRouting(accountRouting) ? sortByQuotaPriority(acctCards, (a) => ({
          cooled: Boolean(a.cooldownUntil && a.cooldownUntil > now) || Boolean(a.error),
          cooldownUntil: a.cooldownUntil,
          fiveHourRemaining: a.windows.find((w) => w.id === "fiveHour")?.remainingPercent,
          weeklyRemaining: a.windows.find((w) => w.id === "weekly")?.remainingPercent
        }), accountRouting) : acctCards;
        const topId = isQuotaRouting(accountRouting) ? orderedCards.find((a) => !a.error && !(a.cooldownUntil && a.cooldownUntil > now))?.accountId : void 0;
        for (const acct of orderedCards) {
          cardsBox.append(renderAccountQuotaCard(acct, emailsMasked, accountRouting, acct.accountId === topId));
        }
      } else {
        planPill.textContent = snap.plan ? t(`\u8BA2\u9605\uFF1A${snap.plan}`, `Plan: ${snap.plan}`) : t("\u5DF2\u67E5\u8BE2", "Loaded");
        planPill.className = "pill on";
        cardsBox.append(renderAccountQuotaCard({
          accountId: "gateway",
          isPrimary: true,
          ...snap.plan ? { plan: snap.plan } : {},
          ...snap.userTier ? { userTier: snap.userTier } : {},
          windows: snap.windows,
          ...snap.creditsRemaining !== void 0 ? { creditsRemaining: snap.creditsRemaining } : {},
          fetchedAt: snap.fetchedAt
        }, false, "failover", false, t("\u5F53\u524D\u7F51\u5173\u7AEF\u70B9", "Gateway endpoint")));
      }
      footnote.textContent = t(
        `\u67E5\u8BE2\u4E8E ${new Date(snap.fetchedAt).toLocaleTimeString()}`,
        `Checked at ${new Date(snap.fetchedAt).toLocaleTimeString()}`
      );
    }
    async function fetchQuota(userInitiated) {
      if (loading || signal.aborted) return;
      loading = true;
      queryBtn.disabled = true;
      accountSelect.disabled = true;
      toggleBarModeBtn.disabled = true;
      toggleMaskBtn.disabled = true;
      if (userInitiated) {
        message.textContent = t("\u6B63\u5728\u67E5\u8BE2\u989D\u5EA6\u2026", "Querying quota\u2026");
        message.classList.remove("bad");
      }
      try {
        const args = { name };
        if (selectedAccountId && selectedAccountId !== "all") {
          args.accountId = selectedAccountId;
        } else {
          args.accountId = "all";
        }
        const snap = await ctx.invoke("query", [args]);
        if (signal.aborted) return;
        message.textContent = "";
        message.classList.remove("bad");
        renderSnapshot(snap);
        if (!snap.authRequired) {
          broadcastPanelSync({ kind: "quota", instanceName: name, source: "quota" });
        }
      } catch (err) {
        if (signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        waitingForAuth = false;
        autoQueryDone = true;
        planPill.textContent = t("\u67E5\u8BE2\u5931\u8D25", "Failed");
        planPill.className = "pill off";
        message.textContent = msg;
        message.classList.add("bad");
      } finally {
        loading = false;
        queryBtn.disabled = false;
        accountSelect.disabled = false;
        updateBarModeButton();
        updateMaskButton();
      }
    }
    const onPanelSync = (ev) => {
      if (ev.instanceName !== name) return;
      if (ev.kind === "gateway") {
        void loadRoutesState().then((routes) => {
          if (routes?.protocol === "robin") void fetchQuota(false);
        });
      } else if (ev.kind === "mask" && ev.source !== "quota") {
        void syncLabelsFromServer();
      } else if (ev.kind === "routing") {
        accountRouting = ev.routing;
        if (lastSnapshot) {
          renderSnapshot({ ...lastSnapshot, accountRouting: ev.routing });
        }
      } else if (ev.kind === "quota" && ev.source !== "quota" && currentProtocol === "robin") {
        void fetchQuota(false);
      }
    };
    subscribePanelSync(onPanelSync, signal);
    const initialRoutes = await loadRoutesState();
    if (!initialRoutes || initialRoutes.protocol === "robin" || initialRoutes.quotaEndpoint.trim()) {
      await fetchQuota(false);
    }
    ctx.interval(() => {
      if (currentProtocol === "robin" && waitingForAuth && !autoQueryDone) void fetchQuota(false);
    }, 3e3);
  }
};
var gatewayPanel = {
  async mount(ctx) {
    const { ui, root, signal } = ctx;
    const zh = isZh(ctx);
    const t = (cn, en) => zh ? cn : en;
    const name = ctx.scope.instance;
    if (!name) return;
    root.classList.add("ggw-panel");
    const modeRow = ui.rowbar();
    const robinBtn = ui.button(t("Robin \u684C\u9762\u7AEF (\u81EA\u52A8)", "Robin Desktop (Auto)"), {
      size: "sm",
      onClick: () => void applyPreset("robin")
    });
    const officialBtn = ui.button(t("\u5B98\u65B9 Gemini API", "Official Gemini API"), {
      size: "sm",
      onClick: () => void applyPreset("official")
    });
    const geminiBtn = ui.button(t("Web2API Gemini (\u81EA\u5EFA\u53CD\u4EE3)", "Web2API Gemini (Self-hosted)"), {
      size: "sm",
      onClick: () => void applyPreset("gemini")
    });
    const rpcBtn = ui.button(t("\u81EA\u5B9A\u4E49 RPC", "Custom RPC"), {
      size: "sm",
      onClick: () => void applyPreset("rpc")
    });
    modeRow.append(robinBtn, officialBtn, geminiBtn, rpcBtn);
    const summaryBox = ui.h("div", "ggw-ticket");
    const riskBanner = ui.h("div", "ggw-risk-banner");
    const baseUrlInput = ui.input({
      cls: "mono",
      placeholder: "http://127.0.0.1:8080",
      onChange: () => void saveOptions()
    });
    const baseUrlField = ui.field(t("\u81EA\u5EFA\u7F51\u5173\u5730\u5740 (\u81EA\u52A8\u5339\u914D\u8DEF\u7531)", "Self-hosted gateway URL (auto routes)"), baseUrlInput);
    baseUrlField.hidden = true;
    const authModeSelect = ui.select({
      options: [
        { value: "auto", label: t("auto\uFF08\u81EA\u52A8\u8BC6\u522B OAuth / API \u5BC6\u94A5\uFF09", "auto (detect OAuth or API key)") },
        { value: "oauth", label: t("oauth\uFF08\u684C\u9762\u6D4F\u89C8\u5668 OAuth\uFF09", "oauth (Desktop browser OAuth)") },
        { value: "api-key", label: t("api-key\uFF08\u4EC5\u5BC6\u94A5\u8BF7\u6C42\u5934\uFF09", "api-key (Key header only)") }
      ],
      onChange: (value) => void saveOptions({ authMode: value })
    });
    const authModeField = ui.field(t("\u8BA4\u8BC1\u6A21\u5F0F", "Auth mode"), authModeSelect);
    const tempCheck = ui.checkbox(t("\u542F\u7528\u65E0\u75D5\u4F1A\u8BDD\u6807\u5FD7 (temporary_chat)", "Send temporary_chat flag"), {
      onChange: () => void saveOptions()
    });
    const proxyUrlInput = ui.input({
      cls: "mono",
      placeholder: t("\u7559\u7A7A\u8DDF\u968F\u7CFB\u7EDF\u4EE3\u7406\uFF1B\u652F\u6301 7890 \u6216 http://127.0.0.1:7890", "Leave blank for system proxy; e.g. 7890 or http://127.0.0.1:7890"),
      onChange: () => void saveOptions()
    });
    const proxyUrlField = ui.field(t("\u72EC\u7ACB\u4EE3\u7406\u5730\u5740\uFF08\u53EF\u9009\uFF09", "Dedicated proxy URL (optional)"), proxyUrlInput);
    const testRow = ui.rowbar();
    const testBtn = ui.button(t("\u6D4B\u8BD5\u8FDE\u63A5", "Test connection"), {
      size: "sm",
      onClick: () => void runTest()
    });
    testRow.append(testBtn);
    const message = ui.msgline();
    root.append(
      riskBanner,
      modeRow,
      summaryBox,
      baseUrlField,
      authModeField,
      tempCheck.el,
      proxyUrlField,
      testRow,
      message
    );
    let saving = false;
    let currentProtocol = "robin";
    let currentOfficial = false;
    let lastSavedProxyUrl = "";
    function modeDescription(protocol, isOfficialGemini) {
      if (protocol === "robin") return t("Robin HTTP/2 gRPC\uFF08\u81EA\u52A8\u5207\u6362\u517C\u5BB9\u7AEF\u70B9\u4E0E\u8DEF\u7531\uFF09", "Robin HTTP/2 gRPC (auto endpoint & routes)");
      if (isOfficialGemini) return t("\u5B98\u65B9 Google Gemini REST SSE\uFF08\u4F7F\u7528\u5B98\u65B9 API Key\uFF0C\u65E0\u9700\u81EA\u5EFA\u672C\u5730\u670D\u52A1\uFF09", "Official Google Gemini REST SSE (direct official API Key, no local server)");
      if (protocol === "gemini") return t("\u81EA\u5EFA Web2API Gemini REST SSE\uFF08\u81EA\u52A8\u62FC\u63A5\u6D41\u5F0F\u751F\u6210\u8DEF\u7531\uFF09", "Self-hosted Web2API Gemini REST SSE (auto stream route)");
      return t("\u81EA\u5B9A\u4E49\u4F1A\u8BDD\u5267\u672C RPC\uFF08\u81EA\u52A8\u62FC\u63A5 generate \u8DEF\u7531\uFF09", "Custom session RPC (auto generate route)");
    }
    function updateRiskBanner(state) {
      if (state.isOfficialGemini) {
        riskBanner.hidden = true;
        riskBanner.replaceChildren();
        return;
      }
      const badge = ui.h("span", "ggw-tag");
      badge.setAttribute("data-tone", "sakura");
      badge.textContent = t("\u975E\u5B98\u65B9\u63A5\u53E3\u98CE\u9669", "Unofficial API Risk");
      const heading = ui.h(
        "span",
        "",
        t("\u5F53\u524D\u4E3A\u975E Google \u5B98\u65B9 API \u65B9\u6848\uFF08\u5B58\u5728\u505C\u7528/\u5C01\u7981\u98CE\u9669\uFF09", "Non-official Google API mode (suspension / ban risk)")
      );
      const titleRow = ui.h("div", "ggw-risk-title");
      titleRow.append(badge, heading);
      const bodyText = state.protocol === "robin" ? t(
        "\u684C\u9762 OAuth\uFF08Robin\uFF09\u5C5E\u4E8E\u975E Google \u5B98\u65B9\u5F00\u53D1\u8005 API \u65B9\u6848\uFF0C\u81EA\u52A8\u5316\u8C03\u7528\u6D88\u8D39\u7EA7\u63A5\u53E3\u53EF\u80FD\u89E6\u53D1\u98CE\u63A7\u3001\u9650\u6D41\u3001\u6388\u6743\u5931\u6548\uFF0C\u4E25\u91CD\u65F6\u53EF\u80FD\u5BFC\u81F4\u60A8\u7684 Google \u8D26\u53F7\u53D7\u9650\u3001\u505C\u7528\u751A\u81F3\u6C38\u4E45\u5C01\u7981\u3002\u591A\u53F7\u9891\u7E41\u8F6E\u8BE2\u6216\u624B\u52A8\u6307\u5B9A\u5217\u8868\u5916\u6A21\u578B\u4F1A\u8FDB\u4E00\u6B65\u63D0\u9AD8\u98CE\u63A7\u98CE\u9669\u3002\u8BF7\u52FF\u4F7F\u7528\u91CD\u8981\u4E3B\u529B\u8D26\u53F7\uFF1B\u8FFD\u6C42\u96F6\u8D26\u53F7\u98CE\u9669\u8BF7\u6539\u7528\u300C\u5B98\u65B9 Gemini API\u300D\u3002",
        'Desktop OAuth (Robin) is a non-official Google developer API mode. Automated consumer requests may trigger throttling, revoked sessions, account suspension, or even permanent Google account bans, especially with multi-account pooling or manual unlisted models. Never use primary accounts; choose "Official Gemini API" for official keys.'
      ) : state.protocol === "gemini" ? t(
        "Web2API \u81EA\u5EFA\u53CD\u4EE3\u4F9D\u8D56\u975E\u5B98\u65B9\u6D88\u8D39\u7EA7\u517C\u5BB9\u63A5\u53E3\uFF0C\u4F7F\u7528\u8FC7\u7A0B\u4E2D\u5B58\u5728\u89E6\u53D1\u98CE\u63A7\u5BFC\u81F4\u4E0A\u6E38 Google \u8D26\u53F7\u53D7\u9650\u3001\u505C\u7528\u6216\u6C38\u4E45\u5C01\u7981\u7684\u98CE\u9669\u3002\u8BF7\u52FF\u7ED1\u5B9A\u91CD\u8981\u4E3B\u529B\u8D26\u53F7\uFF1B\u8FFD\u6C42\u5B98\u65B9\u5408\u89C4\u4E0E\u7A33\u5B9A\u8BF7\u5207\u6362\u4E3A\u300C\u5B98\u65B9 Gemini API\u300D\u3002",
        'Self-hosted Web2API proxies rely on non-official consumer compatibility layers and may expose upstream Google accounts to restrictions, suspension, or permanent ban. Avoid primary accounts, or switch to "Official Gemini API".'
      ) : t(
        "\u81EA\u5B9A\u4E49 RPC \u5982\u8FDE\u63A5\u975E\u5B98\u65B9 Gemini \u53CD\u4EE3\u670D\u52A1\uFF0C\u540C\u6837\u5B58\u5728\u89E6\u53D1\u98CE\u63A7\u5BFC\u81F4\u4E0A\u6E38\u8D26\u53F7\u53D7\u9650\u3001\u505C\u7528\u6216\u5C01\u7981\u7684\u98CE\u9669\uFF1B\u8BF7\u786E\u4FDD\u81EA\u5EFA\u7F51\u5173\u7B26\u5408\u5408\u89C4\u4F7F\u7528\u6761\u6B3E\uFF0C\u6216\u5207\u6362\u81F3\u300C\u5B98\u65B9 Gemini API\u300D\u3002",
        "Custom RPC carries upstream account suspension or ban risks whenever pointed at unofficial Gemini reverse-proxy backends."
      );
      const bodyRow = ui.h("div", "ggw-risk-body", bodyText);
      riskBanner.hidden = false;
      riskBanner.replaceChildren(titleRow, bodyRow);
    }
    function fill(state) {
      updateRiskBanner(state);
      currentProtocol = state.protocol;
      currentOfficial = state.isOfficialGemini;
      robinBtn.classList.toggle("primary", state.protocol === "robin");
      officialBtn.classList.toggle("primary", state.isOfficialGemini);
      geminiBtn.classList.toggle("primary", state.protocol === "gemini" && !state.isOfficialGemini);
      rpcBtn.classList.toggle("primary", state.protocol === "rpc");
      authModeSelect.value = state.authMode;
      authModeField.hidden = state.isOfficialGemini;
      tempCheck.setChecked(state.temporaryChat);
      tempCheck.el.hidden = state.isOfficialGemini;
      lastSavedProxyUrl = state.proxyUrl ?? "";
      proxyUrlInput.value = lastSavedProxyUrl;
      baseUrlField.hidden = state.protocol === "robin" || state.isOfficialGemini;
      if (!baseUrlField.hidden) {
        baseUrlInput.value = state.baseUrl;
      }
      const protoTag = ui.h("span", "ggw-tag");
      if (state.protocol === "robin") {
        protoTag.textContent = t("\u77E5\u66F4\u9E1F Robin gRPC", "Robin Desktop gRPC");
        protoTag.setAttribute("data-tone", "lavender");
      } else if (state.isOfficialGemini) {
        protoTag.textContent = t("\u5B98\u65B9 Gemini v1beta", "Official Gemini v1beta");
        protoTag.setAttribute("data-tone", "sky");
      } else if (state.protocol === "gemini") {
        protoTag.textContent = t("Web2API \u53CD\u4EE3 SSE", "Web2API Proxy SSE");
        protoTag.setAttribute("data-tone", "mint");
      } else {
        protoTag.textContent = t("\u81EA\u5B9A\u4E49\u4F1A\u8BDD RPC", "Custom Session RPC");
        protoTag.setAttribute("data-tone", "slate");
      }
      const summaryHead = ui.h("div", "ggw-ticket-head");
      summaryHead.append(
        ui.h("span", "ggw-desc", t("\u5F53\u524D\u8FDE\u63A5\u7AEF\u70B9\u6982\u89C8", "Active connection summary")),
        protoTag
      );
      summaryBox.replaceChildren(
        summaryHead,
        ui.kv([
          { k: t("\u81EA\u52A8\u63A5\u53E3\u5730\u5740", "Active API URL"), v: state.baseUrl },
          { k: t("\u4F20\u8F93\u6A21\u5F0F", "Transport"), v: modeDescription(state.protocol, state.isOfficialGemini) }
        ])
      );
    }
    async function load() {
      const state = await ctx.invoke("state", [{ name }]);
      if (!signal.aborted) fill(state);
    }
    async function applyPreset(preset) {
      if (saving || signal.aborted) return;
      saving = true;
      message.textContent = "";
      message.classList.remove("bad");
      try {
        const state = await ctx.invoke("apply-preset", [{ name, preset }]);
        if (signal.aborted) return;
        fill(state);
        broadcastPanelSync({
          kind: "gateway",
          instanceName: name,
          protocol: state.protocol,
          isOfficialGemini: state.isOfficialGemini,
          authMode: state.authMode,
          authEnabled: state.authEnabled
        });
        const label = preset === "official" ? t("\u5B98\u65B9 Gemini API", "Official Gemini API") : preset === "gemini" ? t("Web2API Gemini", "Web2API Gemini") : preset;
        message.textContent = t(
          `\u5DF2\u81EA\u52A8\u5207\u6362\u81F3 ${label} \u6A21\u5F0F\u5E76\u66F4\u65B0\u63A5\u53E3\u5730\u5740\u4E3A ${state.baseUrl}\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09\u3002`,
          `Switched to ${label} mode (${state.baseUrl}). Click Save below to persist.`
        );
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add("bad");
        }
      } finally {
        saving = false;
      }
    }
    async function saveOptions(overrides = {}) {
      if (saving || signal.aborted) return false;
      saving = true;
      message.textContent = "";
      message.classList.remove("bad");
      try {
        const state = await ctx.invoke("save-options", [{
          name,
          protocol: currentProtocol,
          authMode: currentOfficial ? "api-key" : overrides.authMode ?? authModeSelect.value,
          temporaryChat: currentOfficial ? false : tempCheck.checked,
          proxyUrl: proxyUrlInput.value,
          ...currentProtocol !== "robin" && !currentOfficial ? { baseUrl: baseUrlInput.value } : {}
        }]);
        if (!signal.aborted) {
          fill(state);
          broadcastPanelSync({
            kind: "gateway",
            instanceName: name,
            protocol: state.protocol,
            isOfficialGemini: state.isOfficialGemini,
            authMode: state.authMode,
            authEnabled: state.authEnabled
          });
          message.textContent = t("\u914D\u7F6E\u5DF2\u81EA\u52A8\u540C\u6B65\uFF08\u8BF7\u70B9\u51FB\u9875\u9762\u5E95\u90E8\u300C\u4FDD\u5B58\u300D\u751F\u6548\uFF09\u3002", "Options synced. Click Save below to persist.");
        }
        return true;
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add("bad");
        }
        return false;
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
      message.textContent = t("\u6B63\u5728\u6D4B\u8BD5\u8FDE\u63A5\u2026", "Testing connection\u2026");
      message.classList.remove("bad");
      try {
        const res = await ctx.invoke("test", [{ name }]);
        if (signal.aborted) return;
        message.textContent = `${res.summary} \xB7 ${(res.elapsedMs / 1e3).toFixed(1)}s`;
        message.classList.toggle("bad", !res.ok);
      } catch (err) {
        if (!signal.aborted) {
          message.textContent = err instanceof Error ? err.message : String(err);
          message.classList.add("bad");
        }
      } finally {
        testBtn.disabled = false;
      }
    }
    await load();
  }
};
var client_default = {
  panels: {
    auth: authPanel,
    quota: quotaPanel,
    gateway: gatewayPanel,
    "model-settings": modelSettingsPanel
  }
};
export {
  client_default as default
};
