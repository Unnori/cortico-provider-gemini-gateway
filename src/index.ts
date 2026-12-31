import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { RobinCleanup, MissingCleanupAccount } from './robin-cleanup.ts';
import { deleteRobinConversation } from './robin-grpc.ts';
import { ROBIN_DEFAULT_BASE_URL } from './options.ts';
import { GatewayError } from './queue.ts';
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { Language } from 'cortico/core/language.ts';
import type { LLMProviderEntry, ReasoningTier } from 'cortico/core/types.ts';
import type { ProviderModule } from 'cortico/providers/base.ts';
import { fetchOfficialGeminiModels, geminiBaseline, ModelCatalog, type ModelMetadata } from './catalog.ts';
import { GatewayClient } from './client.ts';
import {
  gatewayControl,
  isPermanentOAuthFailure,
  ROBIN_DOWNGRADE_COOLDOWN_MS,
  type GatewayControl,
} from './control.ts';
import { createHttp2Connector, createProxyFetchFor } from './http.ts';
import { CustomGeminiProvider } from './native.ts';
import { configuration, isOfficialGeminiBaseUrl, option, resolveHeaders } from './options.ts';
import { resolveProviderPrices } from './pricing.ts';
import { isRobinTermsError } from './queue.ts';
import type { QuotaSnapshot } from './quota.ts';
import {
  queryQuotaHistory,
  type QuotaHistoryPeriod,
  type QuotaHistoryResponse,
} from './quota-history.ts';
import {
  DEFAULT_TELEMETRY_MIN_PROBE_INTERVAL_MS,
  DEFAULT_TELEMETRY_SETTLE_DELAY_MS,
  RobinQuotaTelemetry,
} from './quota-telemetry.ts';
import type { RobinTermsResult, RobinUserStatus } from './robin-grpc.ts';
import {
  buildRobinListedModels,
  buildRobinRouteSummary,
  detectRobinRoutingMismatch,
  isRobinThinkingClampOnly,
  knownRobinModel,
  canonicalRobinModelId,
  robinCatalogLookupIds,
  type RobinRouteSummary,
} from './robin-models.ts';
import { acceptsGatewayMime } from './webui/model-settings.ts';
import { gatewayWebUi } from './webui-server.ts';

const MAX_CATALOG_CACHE = 32;
const catalogs = new Map<string, ModelCatalog>();
const processCatalogs = new Map<string, ModelCatalog>();
const processTelemetries = new Map<string, { oauth: GatewayControl; telemetry: RobinQuotaTelemetry; unsubscribeQuota: () => void }>();
const robinAccounts = new Map<string, GatewayControl>();
const activeCleanup = new Map<string, RobinCleanup>();
const recentRoutes = new Map<string, Record<string,unknown>>();

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
const catalogKey = (entry: LLMProviderEntry) => JSON.stringify([
  entry.baseUrl, entry.options?.modelsDevUrl, entry.options?.openRouterUrl, entry.options?.proxyUrl,
]);
const accountKey = (entry: LLMProviderEntry) => JSON.stringify([
  entry.baseUrl, entry.options?.oauthProfile ?? '',
]);
function lookupModelMetadata(
  catalog: ModelCatalog | undefined,
  oauth: GatewayControl | undefined,
  entry: LLMProviderEntry,
  model: string,
): ModelMetadata | undefined {
  const cfg = configuration(entry);
  let fallbacks: string[] | undefined;
  if (cfg.protocol === 'robin' && oauth) {
    const observed = oauth.getObservedRouting(model);
    const targetId = oauth.resolveEffectiveAccountId(cfg.accountRouting, model, observed?.accountId);
    const acct = oauth.getCachedAccountInfo(targetId);
    fallbacks = robinCatalogLookupIds(model, acct.plan, acct.userTier, observed?.attribution);
  }
  return catalog?.get(model, fallbacks) ?? geminiBaseline(model);
}

const metadata = (entry: LLMProviderEntry, model: string): ModelMetadata | undefined =>
  lookupModelMetadata(catalogs.get(catalogKey(entry)), robinAccounts.get(accountKey(entry)), entry, model);

function tiers(language: Language): ReasoningTier[] {
  const en = language !== 'zh' && language !== 'zh-Hant';
  return [
    { id: 'off', label: en ? 'Off' : '不思考', thinking: false },
    { id: 'default', label: en ? 'Thinking · default' : '思考 · 默认', thinking: true },
    { id: 'low', label: en ? 'Thinking · fast' : '思考 · 快', thinking: true, effort: 'low' },
    { id: 'medium', label: en ? 'Thinking · standard' : '思考 · 标准', thinking: true, effort: 'medium' },
    { id: 'high', label: en ? 'Thinking · deep' : '思考 · 深入', thinking: true, effort: 'high' },
  ];
}

function normalize(entry: LLMProviderEntry): LLMProviderEntry {
  const proto = entry.options?.protocol;
  const uploadEp = entry.options?.uploadEndpoint;
  const attachmentsOff = entry.options?.attachments === 'off';
  const supportsImagesByDefault = !attachmentsOff && (
    proto === 'robin'
    || proto === 'gemini'
    || ((proto === 'rpc' || proto === undefined) && typeof uploadEp === 'string' && uploadEp.trim().length > 0)
  );
  const baseEntry = entry.multimodal === undefined && supportsImagesByDefault
    ? { ...entry, multimodal: true }
    : entry;
  const spec = baseEntry.spec;
  if (spec === undefined) return baseEntry;
  const model = (spec as { model?: unknown }).model;
  if (typeof model !== 'string' || !model.trim()) return { ...baseEntry, spec: undefined };
  const nextSpec = { ...spec };
  const rawEffort = typeof nextSpec.reasoningEffort === 'string' ? nextSpec.reasoningEffort.trim().toLowerCase() : undefined;
  if (!nextSpec.thinking) {
    delete nextSpec.reasoningEffort;
  } else if (rawEffort === undefined || rawEffort === '' || rawEffort === 'default' || rawEffort === 'auto') {
    delete nextSpec.reasoningEffort;
  } else if (rawEffort === 'off' || rawEffort === 'none' || rawEffort === 'minimal') {
    nextSpec.thinking = false;
    delete nextSpec.reasoningEffort;
  } else if (rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high') {
    nextSpec.reasoningEffort = rawEffort;
  } else if (rawEffort === 'max' || rawEffort === 'xhigh') {
    nextSpec.reasoningEffort = 'high';
  }
  return { ...baseEntry, spec: nextSpec };
}

export interface GatewayInstanceControl {
  cleanup?: () => RobinCleanup | undefined;
  diagnostics?: () => Record<string, unknown>;
  oauth: GatewayControl;
  getLastRouteReceipt: () => ReturnType<GatewayControl['getLastRouteReceipt']>;
  status: () => ReturnType<GatewayControl['status']>;
  apiKeyStatus: () => ReturnType<GatewayControl['apiKeyStatus']>;
  queryQuota: (signal?: AbortSignal, accountId?: string) => Promise<QuotaSnapshot>;
  cachedQuota: (accountId?: string) => QuotaSnapshot | null;
  queryQuotaHistory: (opts?: {
    period?: QuotaHistoryPeriod;
    accountId?: string;
    windowIndex?: number;
    tzOffsetMinutes?: number;
    language?: Language;
  }) => QuotaHistoryResponse;
  queryUserStatus: (signal?: AbortSignal, force?: boolean, accountId?: string) => Promise<RobinUserStatus | null>;
  robinRouteSummary: (model: string) => RobinRouteSummary | undefined;
  acceptTerms: (language?: string, signal?: AbortSignal, accountId?: string) => Promise<RobinTermsResult>;
  testOfficialConnection: (signal?: AbortSignal) => Promise<{ modelCount: number; sampleModels: string[] }>;
  metadata: (model: string) => ModelMetadata | undefined;
  refreshCatalog: () => Promise<void>;
}

function gatewayConfigGroups(name: string, language: Language): ConfigGroup[] {
  const en = language !== 'zh' && language !== 'zh-Hant';
  const prefix = `providers.${name}.options.`;
  return [{
    id: `llm.gemini-gateway.${name}.headers`,
    owner: 'provider:gemini-gateway',
    schema: {
      type: 'object',
      title: en ? 'Gateway Headers' : '网关请求头',
      properties: {
        [`${prefix}headers`]: {
          type: 'object',
          title: en ? 'Headers (JSON)' : '自定义请求头 (JSON)',
          description: en ? 'Plain HTTP headers sent with generation and quota requests.' : '随生成与额度请求一起发送的明文请求头。',
        },
        [`${prefix}secretHeaders`]: {
          type: 'object',
          title: en ? 'Secret Headers (JSON)' : '密钥请求头映射 (JSON)',
          description: en ? 'Map header names to .env secret variable names.' : '将请求头名称映射到端点 .env 中的密钥变量名。',
        },
      },
    },
  }];
}

export const GEMINI_GATEWAY = {
  id: 'gemini-gateway',
  title: 'Custom Gemini Gateway',
  description: 'Self-hosted Gemini REST and session RPC with configurable desktop OAuth.',
  defaultBaseUrl: 'https://robinfrontend-pa.googleapis.com',
  baseUrlSuggestions: ['https://robinfrontend-pa.googleapis.com', 'http://127.0.0.1:8080'],
  describe: { protocols: ['gemini', 'custom-gemini-rpc'], auth: ['oauth', 'api-key'], local: false, input: ['text', 'image', 'audio', 'video'] },
  localize: (language: Language) => {
    const en = language !== 'zh' && language !== 'zh-Hant';
    return {
      title: 'Custom Gemini Gateway',
      description: en
        ? 'Gemini Robin desktop OAuth & self-hosted Gemini REST / RPC gateway with automatic formats, pricing and quota.'
        : '支持 Robin 桌面 OAuth 与自建 Gemini REST/RPC 网关，内置额度查询、格式声明与自动计价。',
      reasoningTiers: tiers(language),
    };
  },
  reasoningTiers: tiers('zh'),
  serviceTiers: [],
  normalize,
  validateEntry(entry) { configuration(entry); },
  validateModel(_entry, spec) {
    if (!geminiBaseline(spec.model)) throw new Error('Expected a Gemini model ID');
  },
  availability(_name, entry, language) {
    const en = language !== 'zh' && language !== 'zh-Hant';
    const config = configuration(entry);
    if (config.authMode === 'api-key' && !entry.secret && !config.apiKeyConfigured) {
      return {
        ready: false,
        reason: en
          ? 'Enter an API Key in Step 2 or switch auth mode to OAuth.'
          : '请在第二步填写 API Key，或将认证模式切换为 OAuth。',
      };
    }
    return { ready: true };
  },
  accepts: (entry, spec, mime) => acceptsGatewayMime(entry, metadata(entry, spec.model), mime),
  config: (name, _entry, language) => gatewayConfigGroups(name, language),
  webUi: gatewayWebUi,
  prices(entry, request) {
    const model = request.model ?? entry.spec?.model ?? '';
    return resolveProviderPrices(entry, model, metadata(entry, model));
  },
  create(name, entry, host) {
    const current = () => host.currentEntry?.() ?? entry;
    const options = configuration(entry);
    const oauth = gatewayControl(host, entry);
    const headers = resolveHeaders(entry, host, true, oauth.oauthDir);
    const useOAuth = oauth.authEnabled(entry);
    const key = catalogKey(entry);
    const processCatalogKey = JSON.stringify([resolve(host.stateDir), key]);
    const constructCatalog = () => {
      const existing = processCatalogs.get(processCatalogKey);
      if (existing) return existing;
      const created = new ModelCatalog(host.stateDir, {
        modelsDevUrl: option(entry, 'modelsDevUrl'), openRouterUrl: option(entry, 'openRouterUrl'),
        fetch: createProxyFetchFor(options.proxyUrl),
        warn: message => host.log.warn(message),
      });
      setBoundedMap(processCatalogs, processCatalogKey, created, MAX_CATALOG_CACHE);
      return created;
    };
    const catalog = host.resource?.(`gemini-catalog:${key}`, constructCatalog) ?? constructCatalog();
    setBoundedMap(catalogs, key, catalog, MAX_CATALOG_CACHE);
    if (options.protocol === 'robin') robinAccounts.set(accountKey(entry), oauth);
    const resolveModelMeta = (model: string): ModelMetadata | undefined =>
      lookupModelMetadata(catalog, oauth, current(), model);
    const keyRobinStatusIds = (cur: LLMProviderEntry): string[] => {
      const activeId = oauth.resolveEffectiveAccountId(configuration(cur).accountRouting, cur.spec?.model);
      const ids=oauth.auth.listAccounts().filter(a=>a.termsStatus!=='required').map(a=>a.id);
      return activeId && ids.includes(activeId) ? [activeId,...ids.filter(id=>id!==activeId)] : ids;
    };
    const refreshKeyRobinStatuses = async (cur: LLMProviderEntry, force: boolean): Promise<void> => {
      await oauth.queryQuota(cur, host).catch(() => null);
      const statusIds = keyRobinStatusIds(cur);
      await oauth.refreshDirectories(cur,host,statusIds,force);
    };
    const downgradeRefreshAt = new Map<string, number>();
    const postTurnQuotaTimers = new Map<string, { timer?: ReturnType<typeof setTimeout>; controller?: AbortController }>();
    let stopped = false;
    const cancelPostTurnQuotaRefreshes = () => {
      for (const slot of postTurnQuotaTimers.values()) {
        if (slot.timer) clearTimeout(slot.timer);
        slot.controller?.abort();
      }
      postTurnQuotaTimers.clear();
    };
    const schedulePostTurnQuotaRefresh = (accountId: string | undefined) => {
      if (stopped) return;
      const cur = current();
      const curCfg = configuration(cur);
      if (curCfg.protocol !== 'robin') return;
      // When local quota telemetry is active, RobinQuotaTelemetry already runs the debounced post-turn queryQuota probe.
      if (curCfg.robinQuotaTelemetry === true) return;
      const useOAuthNow = oauth.authEnabled(cur);
      if (useOAuthNow) {
        if (!accountId) return;
      } else if (!curCfg.quotaEndpoint) {
        return;
      }
      const keyId = useOAuthNow ? accountId! : '__default__';
      const delayMs = curCfg.robinQuotaSettleDelayMs ?? DEFAULT_TELEMETRY_SETTLE_DELAY_MS;
      const existing = postTurnQuotaTimers.get(keyId);
      if (existing?.timer) clearTimeout(existing.timer);
      const slot: { timer?: ReturnType<typeof setTimeout>; controller?: AbortController } = {
        controller: existing?.controller,
      };
      slot.timer = setTimeout(() => {
        slot.timer = undefined;
        if (stopped) return;
        const liveEntry = current();
        const liveCfg = configuration(liveEntry);
        if (liveCfg.protocol !== 'robin' || liveCfg.robinQuotaTelemetry === true) return;
        slot.controller?.abort();
        const ctrl = new AbortController();
        slot.controller = ctrl;
        const target = oauth.authEnabled(liveEntry) ? accountId : undefined;
        void oauth.queryQuota(liveEntry, host, ctrl.signal, target).catch(() => {}).finally(() => {
          if (slot.controller === ctrl) slot.controller = undefined;
        });
      }, delayMs);
      slot.timer.unref?.();
      postTurnQuotaTimers.set(keyId, slot);
    };
    const telemetryKey = resolve(host.stateDir);
    const telemetryRuntime = {
      isEnabled: () => {
        const curCfg = configuration(current());
        return curCfg.protocol === 'robin' && curCfg.robinQuotaTelemetry === true;
      },
      fetchQuota: async (accountId: string | undefined, signal: AbortSignal) => {
        const cur = current();
        const curCfg = configuration(cur);
        if (curCfg.protocol !== 'robin' || curCfg.robinQuotaTelemetry !== true) return undefined;
        if (oauth.authEnabled(cur)) {
          if (!accountId) return undefined;
          return oauth.queryQuota(cur, host, signal, accountId);
        }
        return oauth.queryQuota(cur, host, signal);
      },
      onError: (error: unknown) => host.log.debug('Robin quota telemetry skipped', {
        error: error instanceof Error ? error.message : String(error),
      }),
    };
    const configuredSettleMs = options.robinQuotaSettleDelayMs;
    let telemetrySlot = processTelemetries.get(telemetryKey);
    if (telemetrySlot && telemetrySlot.oauth !== oauth) {
      telemetrySlot.unsubscribeQuota();
      telemetrySlot.telemetry.dispose();
      processTelemetries.delete(telemetryKey);
      telemetrySlot = undefined;
    }
    if (!telemetrySlot) {
      const created = new RobinQuotaTelemetry({
        stateDir: host.stateDir,
        ...(configuredSettleMs !== undefined ? {
          settleDelayMs: configuredSettleMs,
          minProbeIntervalMs: Math.min(configuredSettleMs, DEFAULT_TELEMETRY_MIN_PROBE_INTERVAL_MS),
        } : {}),
        ...telemetryRuntime,
      });
      const unsubscribeQuota = oauth.onQuotaSnapshot((accountId, snapshot) => {
        created.recordExternalSnapshot(accountId, snapshot);
      });
      telemetrySlot = { oauth, telemetry: created, unsubscribeQuota };
      if (processTelemetries.size >= MAX_CATALOG_CACHE) {
        const oldestKey = processTelemetries.keys().next().value;
        if (oldestKey !== undefined) {
          const evicted = processTelemetries.get(oldestKey);
          evicted?.unsubscribeQuota();
          evicted?.telemetry.dispose();
          processTelemetries.delete(oldestKey);
        }
      }
      processTelemetries.set(telemetryKey, telemetrySlot);
    } else {
      telemetrySlot.telemetry.updateRuntime(telemetryRuntime);
    }
    const telemetry = telemetrySlot.telemetry;
    const scope=createHash('sha256').update(resolve(oauth.oauthDir)).digest('hex').slice(0,24);
    const cleanupDir=resolve(host.stateDir,'robin-sessions',scope);
    let owned: RobinCleanup | undefined;
    let detach: (()=>boolean) | undefined;
    const ensureCleanup=(): RobinCleanup | undefined=>{
      if (stopped || !options.robinIdleMinutes || !useOAuth) return;
      if (owned) return owned;
      owned=activeCleanup.get(cleanupDir) ?? new RobinCleanup(cleanupDir,async(account,cid)=>{
        if (!oauth.auth.listAccounts().some(a=>a.id===account)) throw new MissingCleanupAccount();
        const token=await oauth.auth.accessTokenFor(account,false);
        const headers=new Headers({Authorization:`Bearer ${token}`});
        await deleteRobinConversation({baseUrl:ROBIN_DEFAULT_BASE_URL,headers,signal:AbortSignal.timeout(6000),
          connectHttp2:createHttp2Connector(options.proxyUrl)},cid);
      },()=>{});
      detach=owned.attach(cid=>gateway.sessionCache.forget(cid));
      activeCleanup.set(cleanupDir,owned);
      return owned;
    };
    const gateway: GatewayClient = new GatewayClient({
      ...options,
      get robinCleanup(){return ensureCleanup();},
      verifyRobinOutput: !!options.robinIdleMinutes,
      get robinSessionMode(){return configuration(current()).robinSessionMode;},
      get robinIdleMinutes(){return configuration(current()).robinIdleMinutes;},
      get robinPool(){return configuration(current()).robinPool;},
      get robinGzip(){return configuration(current()).robinGzip;},
      get proxyUrl(){return configuration(current()).proxyUrl;},
      effectiveRobinModel:(model,id)=>oauth.effectiveModel(model,id),
      get acceptRoutedOutput() { return configuration(current()).acceptRoutedOutput; },
      get strictModelRouting() { return configuration(current()).strictModelRouting; },
      get historyMedia() { return configuration(current()).historyMedia; },
      get temporaryChat() { return configuration(current()).temporaryChat; },
      get maxConcurrency() { return configuration(current()).maxConcurrency; },
      get robinMaxAttachments() { return configuration(current()).robinMaxAttachments; },
      get robinStatefulSession() { return configuration(current()).robinStatefulSession === true; },
      headers,
      fetch: (input, init) => createProxyFetchFor(configuration(current()).proxyUrl)(input, init),
      connectHttp2: (origin, h2Opts) => createHttp2Connector(configuration(current()).proxyUrl)(origin, h2Opts),
      resolveHeaders: () => resolveHeaders(current(), host, true, oauth.oauthDir),
      auth: {
        enabled: () => oauth.authEnabled(current()),
        accessToken: force => {
          oauth.refreshBundledConfig();
          oauth.setProxyUrl(configuration(current()).proxyUrl);
          return oauth.auth.accessToken(force);
        },
        selectAccounts: async (model, signal) => {
          oauth.refreshBundledConfig();
          const cur = current();
          const cfg = configuration(cur);
          oauth.setProxyUrl(cfg.proxyUrl);
          if (cfg.robinIdleMinutes && model && model!=='gemini-auto') {
            return oauth.selectCatalogAccounts(cur,host,model,signal);
          }
          if (cfg.protocol === 'robin' && cfg.strictModelRouting && model) {
            return oauth.pickStrictRobinAccounts(cur, host, cfg.accountRouting, model, signal);
          }
          return oauth.pickAccountOrder(cfg.accountRouting, model);
        },
        get planRobinRoute() {
          // Capture the endpoint policy before the call waits for a queue slot.
          const cur = current();
          const cfg = configuration(cur);
          if (!cfg.robinIdleMinutes) return undefined;
          const snapshot = {...cur,options:{...cur.options}};
          return (model?:string,signal?:AbortSignal) => model
            ? oauth.planOfficialRobinRoute(snapshot,host,cfg.accountRouting,model,signal)
            : undefined;
        },
        isAccountCoolingDown: accountId => oauth.isAccountCoolingDown(accountId),
        isAccountStickyHealthy: (accountId, model) => oauth.isAccountStickyHealthy(accountId, model),
        accessTokenFor: (accountId, force, failedToken) => {
          oauth.refreshBundledConfig();
          oauth.setProxyUrl(configuration(current()).proxyUrl);
          return oauth.auth.accessTokenFor(accountId, force, failedToken);
        },
        clientInstanceIdFor: accountId => oauth.clientInstanceIdFor(accountId),
        onAccountPassiveQuota: (accountId, quota, modeCategory) => {
          oauth.recordAccountPassiveQuota(accountId, quota, modeCategory);
        },
        onAccountSuccess: (accountId, preserveHardStatus, attemptStartedAt) => {
          if (!preserveHardStatus) oauth.clearAccountCooldown(accountId, attemptStartedAt);
          const cur = current();
          const curCfg = configuration(cur);
          if (curCfg.protocol === 'robin' && (!preserveHardStatus || !oauth.auth.listAccounts().some(a => a.id === accountId && a.termsStatus === 'required'))) {
            oauth.markAccountTermsAccepted(accountId);
          }
        },
        onAccountDowngrade: (accountId, detail, modeCategory) => {
          const cur = current();
          const curCfg = configuration(cur);
          if (curCfg.protocol === 'robin') {
            oauth.markAccountTermsAccepted(accountId);
          }
          const cooldownMs = oauth.auth.listAccounts().length > 1
            ? oauth.recordAccountDowngradeCooldown(accountId, detail, undefined, modeCategory)
            : ROBIN_DOWNGRADE_COOLDOWN_MS;
          host.log.warn('Robin routing differed from requested model; trying another account', {
            accountId,
            detail,
            cooldownSec: Math.round(cooldownMs / 1000),
          });
          const now = Date.now();
          if (curCfg.protocol === 'robin' && now - (downgradeRefreshAt.get(accountId) ?? 0) > 60_000) {
            downgradeRefreshAt.set(accountId, now);
            void oauth.queryUserStatus(cur, host, undefined, true, accountId).catch(() => null);
            void oauth.queryQuota(cur, host, undefined, accountId).catch(() => {});
          }
        },
        onAccountFailure: (accountId, status, detail) => {
          if (status === 401 && isPermanentOAuthFailure(detail)) {
            const label = detail?.trim() || 'OAuth 令牌已失效（invalid_grant），请重新认证或移除';
            oauth.markAccountAuthInvalid(accountId, label);
            host.log.warn('Gemini gateway account OAuth token permanently invalid; suspended until re-authenticated', {
              accountId,
              status,
              detail: label,
            });
            return;
          }
          const isTermsError = isRobinTermsError(detail);
          if (isTermsError) {
            oauth.markAccountTermsRequired(accountId);
          }
          let cooldownMs = 5 * 60_000;
          if (isTermsError) {
            cooldownMs = 15 * 60_000;
          } else if (status === 429) {
            const rt = oauth.getAccountRuntime(accountId);
            const fiveHr = rt.quota?.windows.find(w => w.id === 'fiveHour');
            const fallbackRefill = oauth.getAccountPassiveRefillAt(accountId);
            const resetIso = fiveHr?.resetsAt ?? fallbackRefill;
            const resetMs = resetIso ? Date.parse(resetIso) - Date.now() : NaN;
            if (Number.isFinite(resetMs) && resetMs > 60_000) {
              cooldownMs = Math.min(resetMs, 30 * 60_000);
            }
          } else if (status === 403) {
            cooldownMs = 15 * 60_000;
          } else if (status === 401) {
            cooldownMs = 10 * 60_000;
          } else if (status === 504 || status === 502) {
            cooldownMs = 90_000;
          }
          const label = detail?.trim() || (status ? `HTTP ${status}` : '请求失败');
          oauth.markAccountCooldown(accountId, cooldownMs, label);
          host.log.warn('Gemini gateway account entered cooldown', {
            accountId,
            status,
            cooldownSec: Math.round(cooldownMs / 1000),
            detail,
          });
        },
      },
      resolveRobinModeCategory: (model, accountId) => {
        const cfg = configuration(current());
        if (canonicalRobinModelId(model) === 'gemini-auto') return undefined;
        if (cfg.robinIdleMinutes && accountId && model!=='gemini-auto') {
          const exact=oauth.strictCatalogMode(model,accountId);
          if (typeof exact!=='number') throw new GatewayError(409,'generation',{detail:'Robin catalog expired or unavailable'});
          return exact;
        }
        if (cfg.robinIdleMinutes && !knownRobinModel(model) && model!=='gemini-auto' && !accountId) {
          throw new GatewayError(409,'generation',{detail:'Missing Robin model catalog'});
        }
        return oauth.resolveDiscoveredModeCategory(model, accountId, cfg.strictModelRouting, cfg.acceptRoutedOutput);
      },
      onRobinRouteChange: (obs, accountId) => {
        oauth.recordRouting(obs, accountId, false, true);
        host.log.warn('Robin model changed; continuing current generation', {
          accountId,
          requestedModel: obs.requestedModel,
          requestedMode: obs.requestedModeCategory,
          resolvedMode: obs.resolvedModeCategory,
          attribution: obs.attribution,
          downgradeReason: obs.downgradeReason,
          fallback: obs.fallback,
        });
      },
      onAcceptedRobinOutput: (model, accountId, changed, matched) =>
        oauth.rememberAcceptedRoute(model, accountId, changed, matched),
      estimateRobinTokens: () => configuration(current()).estimateRobinTokens !== false,
      onRobinRouting: (obs, accountId, accepting = false, confirmedChange) => {
        oauth.recordRouting(obs, accountId, !accepting, accepting ? confirmedChange : undefined);
        const routingData = {
          ...(accountId ? { accountId } : {}),
          requestedModel: obs.requestedModel,
          requestedModeCategory: obs.requestedModeCategory,
          resolvedModeCategory: obs.resolvedModeCategory,
          requestedThinkingLevel: obs.requestedThinkingLevel,
          resolvedThinkingLevel: obs.resolvedThinkingLevel,
          attribution: obs.attribution,
          thoughtChars: obs.thoughtChars ?? 0,
          ...(obs.fallback !== undefined ? { fallback: obs.fallback } : {}),
          ...(obs.downgradeReason !== undefined ? { downgradeReason: obs.downgradeReason } : {}),
        };
        host.log.debug('Robin routing observed', routingData);
        if (!accepting && detectRobinRoutingMismatch(obs)) {
          host.log.warn('Robin routing differed from requested model', routingData);
        } else if (isRobinThinkingClampOnly(obs)) {
          host.log.info('Robin thinking level clamped by backend', routingData);
        }
      },
      onRobinTransientError: info => host.log.warn('Robin backend transient failure', info),
      onRobinAttemptSettled: info => {
        oauth.recordRobinAttempt(info);
        const r=info.robinRouting;
        if (configuration(current()).robinQuotaTelemetry) setBoundedMap(recentRoutes,cleanupDir,{
          model:knownRobinModel(info.model)?canonicalRobinModelId(info.model):'other', migrated:!!r.migratedFrom,
          ...(r.migratedFrom?{target:'gemini-helium'}:{}),
          ...(r.autoReason ? {autoReason:r.autoReason} : {}),
          account:oauth.auth.listAccounts().findIndex(a=>a.id===info.accountId)+1,
          verification:r.verification, attribution:r.attribution, requested:r.requestedModeCategory, actual:r.resolvedModeCategory,
          requestedLevel:r.requestedThinkingLevel, level:r.resolvedThinkingLevel,
          connectMs:r.connectMs, reused:r.reusedConnection, firstWireMs:r.firstWireTextMs, firstBodyMs:r.firstBodyMs,
          firstToolMs:r.firstToolMs, upstreamMs:r.upstreamMs, tailMs:r.tailMs, totalMs:info.elapsedMs, session:r.sessionReuse,
          ...(r.passiveRefillAt ? {passiveRefillAt:r.passiveRefillAt} : {}),
          ...(r.passiveBudgetCount !== undefined ? {passiveBudgetCount:r.passiveBudgetCount} : {}),
          completed:info.completed,
        },MAX_CATALOG_CACHE);
        telemetry.recordTurn(info);
        schedulePostTurnQuotaRefresh(info.accountId);
      },
      onRobinIdleShadow: sample => host.log.info('Robin idle shadow', { ...sample }),
      onToolCallRepair: info => host.log.info('Repaired malformed tool_call JSON', info),
      onCleanupError: error => host.log.warn('Gemini gateway conversation cleanup failed', {
        error: error instanceof Error ? error.message : String(error),
      }),
    });
    const control: GatewayInstanceControl = {
      cleanup:()=>activeCleanup.get(cleanupDir),
      diagnostics:()=>({catalogs:oauth.catalogDiagnostics(),cleanup:activeCleanup.get(cleanupDir)?.status(),
        recent:configuration(current()).robinQuotaTelemetry?recentRoutes.get(cleanupDir):undefined}),
      oauth,
      getLastRouteReceipt: () => oauth.getLastRouteReceipt(),
      status: () => oauth.status(current()),
      apiKeyStatus: () => oauth.apiKeyStatus(current(), host),
      queryQuota: (signal, accountId) => oauth.queryQuota(current(), host, signal, accountId),
      cachedQuota: accountId => oauth.cachedQuotaSnapshot(current(), accountId),
      queryQuotaHistory: opts => {
        const cur = current();
        const curCfg = configuration(cur);
        return queryQuotaHistory({
          filePath: telemetry.filePath,
          enabled: curCfg.protocol === 'robin' && curCfg.robinQuotaTelemetry === true,
          period: opts?.period === 'weekly' ? 'weekly' : 'fiveHour',
          accountId: opts?.accountId,
          windowIndex: opts?.windowIndex,
          tzOffsetMinutes: opts?.tzOffsetMinutes,
          accounts: oauth.listAccountOptions(),
          language: opts?.language,
        });
      },
      queryUserStatus: (signal, force, accountId) => oauth.queryUserStatus(current(), host, signal, force, accountId),
      robinRouteSummary: model => {
        const cur = current();
        const curCfg = configuration(cur);
        if (curCfg.protocol !== 'robin') return undefined;
        const observed = oauth.getObservedRouting(model);
        const targetId = oauth.resolveEffectiveAccountId(curCfg.accountRouting, model, observed?.accountId);
        const acct = oauth.getCachedAccountInfo(targetId);
        const observedAccount = oauth.describeAccount(observed?.accountId);
        return buildRobinRouteSummary({
          model,
          acceptRoutedOutput: curCfg.acceptRoutedOutput,
          thinking: cur.spec?.thinking,
          reasoningEffort: cur.spec?.reasoningEffort,
          userStatus: acct.userStatus,
          plan: acct.plan,
          userTier: acct.userTier,
          observed,
          observedAccount,
          overrideModeCategory: curCfg.strictModelRouting
            ? (targetId ? oauth.strictCatalogMode(model, targetId) ?? undefined : undefined)
            : oauth.resolveDiscoveredModeCategory(model, targetId),
        });
      },
      acceptTerms: (language, signal, accountId) => oauth.acceptTerms(current(), host, language, signal, accountId),
      testOfficialConnection: async signal => {
        const cur = current();
        const curCfg = configuration(cur);
        const headers = resolveHeaders(cur, host, true, oauth.oauthDir);
        const models = await fetchOfficialGeminiModels(
          cur.baseUrl,
          headers,
          createProxyFetchFor(curCfg.proxyUrl),
          signal,
          50,
        );
        return {
          modelCount: models.length,
          sampleModels: models.slice(0, 3).map(m => m.id),
        };
      },
      metadata: model => resolveModelMeta(model),
      refreshCatalog: async () => {
        const cur = current();
        const curCfg = configuration(cur);
        const tasks: Promise<unknown>[] = [catalog.refresh(true)];
        if (curCfg.protocol === 'robin' && oauth.authEnabled(cur) && oauth.auth.status().signedIn) {
          tasks.push(refreshKeyRobinStatuses(cur, true));
        }
        await Promise.all(tasks);
      },
    };
    return {
      client: new CustomGeminiProvider(name, gateway, host, model => {
        void catalog.refresh();
        return mime => acceptsGatewayMime(current(), resolveModelMeta(model), mime);
      }),
      control,
      start: () => {
        ensureCleanup();
        const cur = current();
        const curCfg = configuration(cur);
        if (curCfg.protocol === 'robin') {
          if (oauth.authEnabled(cur) && oauth.auth.listAccounts().length > 0) {
            void refreshKeyRobinStatuses(cur, false);
          } else if (curCfg.robinQuotaTelemetry === true && curCfg.quotaEndpoint) {
            void oauth.queryQuota(cur, host).catch(() => {});
          }
        }
        return catalog.refresh();
      },
      stop: async () => {
        stopped = true;
        gateway.stop();
        if (owned && detach?.() && activeCleanup.get(cleanupDir)===owned) {
          const queue=owned;
          const drain=queue.stop().finally(()=>{
            if (!queue.active && activeCleanup.get(cleanupDir)===queue) activeCleanup.delete(cleanupDir);
          });
          await Promise.race([drain,new Promise<void>(resolve=>setTimeout(resolve,6500).unref())]);
        }
        cancelPostTurnQuotaRefreshes();
        const activeSlot = processTelemetries.get(telemetryKey);
        if (activeSlot?.telemetry === telemetry) {
          activeSlot.unsubscribeQuota();
          activeSlot.telemetry.dispose();
          processTelemetries.delete(telemetryKey);
        }
        oauth.auth.cancelLogin();
      },
      listModels: async () => {
        const cur = current();
        const curCfg = configuration(cur);
        const isRobin = curCfg.protocol === 'robin';
        if (isRobin) {
          const signedIn = oauth.authEnabled(cur) && oauth.auth.status().signedIn;
          if (!signedIn) return [];
          const [quota] = await Promise.all([
            oauth.queryQuota(cur, host).catch(() => null),
            catalog.refresh().catch(() => undefined),
          ]);
          const activeId = oauth.resolveEffectiveAccountId(curCfg.accountRouting, cur.spec?.model);
          const refreshed=await oauth.refreshDirectories(cur,host,keyRobinStatusIds(cur),true);
          const userStatus=activeId?refreshed.get(activeId) ?? null:null;
          const poolStatuses=[...refreshed.values()];
          const acct = oauth.getCachedAccountInfo(activeId);
          return buildRobinListedModels({
            includeAuto: !!curCfg.robinIdleMinutes,
            userStatus,
            poolStatuses,
            plan: acct.plan ?? quota?.plan,
            userTier: acct.userTier ?? quota?.userTier,
            poolPlans: oauth.getPoolPlans(),
            resolveMeta: id => resolveModelMeta(id),
            observedRouting: id => oauth.getObservedRouting(id),
          });
        }
        if (curCfg.protocol === 'gemini' && isOfficialGeminiBaseUrl(cur.baseUrl) && oauth.apiKeyStatus(cur, host).configured) {
          const [officialModels] = await Promise.all([
            fetchOfficialGeminiModels(
              cur.baseUrl,
              resolveHeaders(cur, host, false, oauth.oauthDir),
              createProxyFetchFor(curCfg.proxyUrl),
            ).catch(err => {
              host.log.warn('Official Gemini model listing failed; falling back to public catalog', {
                error: err instanceof Error ? err.message : String(err),
              });
              return null;
            }),
            catalog.refresh().catch(() => undefined),
          ]);
          if (officialModels && officialModels.length > 0) {
            const seen = new Set<string>();
            const listed = officialModels.map(item => {
              seen.add(item.id);
              const meta = resolveModelMeta(item.id);
              return {
                id: item.id,
                displayName: item.displayName ?? meta?.displayName,
                contextWindow: item.contextWindow || meta?.contextWindow || 1_048_576,
                maxOutputTokens: item.maxOutputTokens || meta?.maxOutputTokens || 65_536,
                inputImages: (meta?.inputMimeTypes ?? item.inputMimeTypes).some(mime => mime.startsWith('image/')),
              };
            });
            const configured = cur.spec?.model?.trim();
            if (configured) {
              const cfgMeta = resolveModelMeta(configured);
              if (cfgMeta && !seen.has(cfgMeta.id)) {
                listed.push({
                  id: cfgMeta.id,
                  displayName: cfgMeta.displayName,
                  contextWindow: cfgMeta.contextWindow,
                  maxOutputTokens: cfgMeta.maxOutputTokens,
                  inputImages: cfgMeta.inputMimeTypes.some(mime => mime.startsWith('image/')),
                });
              }
            }
            return listed;
          }
        }
        return (await catalog.list(cur.spec?.model, false)).map(model => ({
          id: model.id,
          displayName: model.displayName,
          contextWindow: model.contextWindow,
          maxOutputTokens: model.maxOutputTokens,
          inputImages: model.inputMimeTypes.some(mime => mime.startsWith('image/')),
        }));
      },
      contextWindow: model => resolveModelMeta(model)?.contextWindow,
      compatibilityKey: () => [options.protocol, options.authMode, useOAuth, options.generationEndpoint, isOfficialGeminiBaseUrl(current().baseUrl), oauth.oauthDir],
    };
  },
} satisfies ProviderModule;

export default GEMINI_GATEWAY;
export { GatewayClient } from './client.ts';
export type { GatewayClientOptions } from './client.ts';
export type { GeminiChunk, GeminiRequest } from './shim.ts';
