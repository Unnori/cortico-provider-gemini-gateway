import { randomUUID } from 'node:crypto';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { validatePrices } from 'cortico/providers/pricebook.ts';
import { connectionBlocks } from 'cortico/providers/webui/config.ts';
import type { ProviderWebUiHost } from 'cortico/providers/webui/types.ts';
import type { WebUiPageContribution } from 'cortico/web/shared/webui-protocol.ts';
import type { GatewayInstanceControl } from './index.ts';
import { geminiBaseline, geminiModelId } from './catalog.ts';
import { maskProxyDisplay, parseProxyUrlInput } from './http.ts';
import type { AccountTermsStatus } from './oauth.ts';
import {
  configuration,
  isOfficialGeminiBaseUrl,
  presetEntryPatch,
  resolveAutoBaseUrl,
  type AccountRoutingMode,
  type AuthMode,
  type GatewayPresetId,
} from './options.ts';
import type { AccountQuotaOption, QuotaBarMode, QuotaSnapshot } from './quota.ts';
import { MAX_GATEWAY_CONCURRENCY, normalizeMaxConcurrency } from './queue.ts';
import type { QuotaHistoryPeriod, QuotaHistoryResponse } from './quota-history.ts';
import { isRobinAttachmentLimit, ROBIN_MAX_ATTACHMENTS_PER_REQUEST } from './robin-grpc.ts';
import { planTierRank } from './robin-models.ts';
import type { GatewayProtocol } from './shim.ts';
import {
  httpUrl,
  isLongGraceArmed,
  isTestFastCutArmed,
  record,
  setLongGraceArmed,
  setTestFastCutArmed,
} from './state.ts';
import {
  inputCapabilities,
  MODEL_SETTINGS_PANEL,
  modelSettings,
  type InputCapabilities,
  type ModelSettings,
} from './webui/model-settings.ts';

export interface AuthAccountItem {
  id: string;
  email?: string;
  expiresAt: number;
  isPrimary: boolean;
  addedAt: string;
  termsStatus: AccountTermsStatus;
  termsVersion?: number;
  termsAcceptedAt?: string;
  plan?: string;
  userTier?: string;
  cooldownUntil?: number;
  cooldownReason?: string;
  authInvalid?: boolean;
  authInvalidReason?: string;
  lastError?: string;
  fiveHourRemaining?: number;
  fiveHourResetsAt?: string;
  weeklyRemaining?: number;
  weeklyResetsAt?: string;
}

function syncRobinPrivacy(options: Record<string,unknown>) {
  if(options.robinLegacyOrdinary===true) {
    delete options.robinSessionMode;
    options.temporaryChat=false;
  } else if(options.robinSessionMode) options.temporaryChat=options.robinSessionMode!=='fast';
}

export function preservedConnectionOptions(
  rawOptions: Record<string, unknown> | undefined,
  opts?: { clearCredentials?: boolean },
): Record<string, unknown> {
  if (!rawOptions) return {};
  const preserved: Record<string, unknown> = {};
  for (const key of ['robinSessionMode','robinIdleMinutes','robinGzip','robinPool','robinLegacyOrdinary']) {
    if (rawOptions[key] !== undefined) preserved[key]=rawOptions[key];
  }
  if (rawOptions.protocol==='robin' && rawOptions.robinSessionMode===undefined) {
    if (rawOptions.temporaryChat===false) preserved.robinLegacyOrdinary=true;
    else preserved.robinSessionMode='compatible';
  }
  for (const key of ['oauthProfile', 'accountRouting', 'proxyUrl', 'historyMedia'] as const) {
    if (typeof rawOptions[key] === 'string' && rawOptions[key]) preserved[key] = rawOptions[key];
  }
  if (!opts?.clearCredentials) {
    for (const key of ['credentialHeader', 'credentialPrefix'] as const) {
      if (typeof rawOptions[key] === 'string' && rawOptions[key]) preserved[key] = rawOptions[key];
    }
  }
  for (const key of ['apiKeyConfigured', 'strictModelRouting', 'acceptRoutedOutput', 'robinQuotaAutoFallback', 'robinIdleShadow', 'robinStatefulSession', 'robinQuotaTelemetry'] as const) {
    if (typeof rawOptions[key] === 'boolean') preserved[key] = rawOptions[key];
  }
  const rawConcurrency = rawOptions.maxConcurrency;
  if (
    typeof rawConcurrency === 'number'
    && Number.isInteger(rawConcurrency)
    && rawConcurrency >= 2
    && rawConcurrency <= MAX_GATEWAY_CONCURRENCY
  ) {
    preserved.maxConcurrency = rawConcurrency;
  }
  if (isRobinAttachmentLimit(rawOptions.robinMaxAttachments)) {
    preserved.robinMaxAttachments = rawOptions.robinMaxAttachments;
  }
  return preserved;
}

export interface AuthPanelStatus {
  saved: boolean;
  protocol: GatewayProtocol;
  acceptRoutedOutput?: boolean;
  isOfficialGemini: boolean;
  authMode: AuthMode;
  accountRouting: AccountRoutingMode;
  emailsMasked: boolean;
  quotaBarMode: QuotaBarMode;
  configured: boolean;
  customConfig: boolean;
  signedIn: boolean;
  pending: boolean;
  pendingTargetAccountId?: string;
  authEnabled: boolean;
  apiKeyConfigured: boolean;
  apiKeySource: 'stored' | 'env' | 'none';
  apiKeyHint?: string;
  secretVar?: string;
  credentialHeader: string;
  credentialPrefix: string;
  authUrl?: string;
  redirectUri?: string;
  clientId?: string;
  expiresAt?: number;
  email?: string;
  primaryAccountId?: string;
  accounts: AuthAccountItem[];
  error?: string;
}

export interface QuotaAccountLabels {
  emailsMasked: boolean;
  quotaBarMode: QuotaBarMode;
  accountRouting: AccountRoutingMode;
  accountOptions: AccountQuotaOption[];
}

export interface CustomRoutesState {
  protocol: GatewayProtocol;
  isOfficialGemini: boolean;
  baseUrl: string;
  generationEndpoint: string;
  uploadEndpoint: string;
  deleteEndpoint: string;
  conversationHeader: string;
  quotaEndpoint: string;
}

export interface GatewayPanelState {
  nativeSession?: boolean;
  baseUrl: string;
  model: string;
  protocol: GatewayProtocol;
  isOfficialGemini: boolean;
  authMode: AuthMode;
  generationEndpoint: string;
  uploadEndpoint: string;
  deleteEndpoint: string;
  quotaEndpoint: string;
  proxyUrl: string;
  temporaryChat: boolean;
  /** Configured concurrency limit (1 = off / serial default, 2-3 = optional concurrency). */
  maxConcurrency: number;
  /** True when Robin stateful session continuation is active (forces effective concurrency back to 1). */
  robinStatefulSession: boolean;
  authEnabled: boolean;
  /** Process-local TEST switch (fast-cut); never persisted, resets to `false` on host restart. */
  testFastCut: boolean;
  /** Process-local long-writing grace switch (600s); never persisted, resets to `false` on restart. */
  longGrace: boolean;
}

export interface GatewayTestResult {
  ok: boolean;
  elapsedMs: number;
  summary: string;
}

const STRING_OPTION_KEYS = [
  'generationEndpoint',
  'uploadEndpoint',
  'deleteEndpoint',
  'quotaEndpoint',
  'conversationHeader',
  'authHeader',
  'authPrefix',
  'credentialHeader',
  'credentialPrefix',
  'modelsDevUrl',
  'openRouterUrl',
] as const;

function asGatewayState(entry: LLMProviderEntry, authEnabled: boolean): GatewayPanelState {
  const cfg = configuration(entry);
  const isOfficialGemini = cfg.protocol === 'gemini' && isOfficialGeminiBaseUrl(entry.baseUrl);
  return {
    baseUrl: entry.baseUrl,
    model: entry.spec?.model ?? '',
    protocol: cfg.protocol,
    isOfficialGemini,
    authMode: cfg.authMode,
    generationEndpoint: cfg.generationEndpoint ?? '',
    uploadEndpoint: cfg.uploadEndpoint ?? '',
    deleteEndpoint: cfg.deleteEndpoint ?? '',
    quotaEndpoint: cfg.quotaEndpoint ?? '',
    proxyUrl: cfg.proxyUrl ?? '',
    temporaryChat: cfg.temporaryChat ?? !isOfficialGemini,
    nativeSession:!!cfg.robinIdleMinutes,
    maxConcurrency: normalizeMaxConcurrency(cfg.maxConcurrency),
    robinStatefulSession: cfg.protocol === 'robin' && cfg.robinStatefulSession !== false,
    authEnabled,
    testFastCut: isTestFastCutArmed(),
    longGrace: isLongGraceArmed(),
  };
}

function asCustomRoutesState(entry: LLMProviderEntry): CustomRoutesState {
  const cfg = configuration(entry);
  return {
    protocol: cfg.protocol,
    isOfficialGemini: cfg.protocol === 'gemini' && isOfficialGeminiBaseUrl(entry.baseUrl),
    baseUrl: entry.baseUrl,
    generationEndpoint: cfg.generationEndpoint ?? '',
    uploadEndpoint: cfg.uploadEndpoint ?? '',
    deleteEndpoint: cfg.deleteEndpoint ?? '',
    conversationHeader: cfg.conversationHeader ?? '',
    quotaEndpoint: cfg.quotaEndpoint ?? '',
  };
}

function asAuthStatus(control: GatewayInstanceControl, entry: LLMProviderEntry, saved: boolean): AuthPanelStatus {
  const status = control.status();
  const keyInfo = control.apiKeyStatus();
  const cfg = configuration(entry);
  const accounts: AuthAccountItem[] = status.accounts.map(acct => {
    const rt = control.oauth.getAccountRuntime(acct.id);
    return {
      id: acct.id,
      ...(acct.email ? { email: acct.email } : {}),
      expiresAt: acct.expiresAt,
      isPrimary: acct.isPrimary,
      addedAt: acct.addedAt,
      termsStatus: acct.termsStatus,
      ...(acct.termsVersion !== undefined ? { termsVersion: acct.termsVersion } : {}),
      ...(acct.termsAcceptedAt ? { termsAcceptedAt: acct.termsAcceptedAt } : {}),
      ...(rt.plan ? { plan: rt.plan } : {}),
      ...(rt.userTier ? { userTier: rt.userTier } : {}),
      ...(rt.cooldownUntil ? { cooldownUntil: rt.cooldownUntil } : {}),
      ...(rt.cooldownReason ? { cooldownReason: rt.cooldownReason } : {}),
      ...(rt.authInvalid ? { authInvalid: true } : {}),
      ...(rt.authInvalidReason ? { authInvalidReason: rt.authInvalidReason } : {}),
      ...(rt.lastError ? { lastError: rt.lastError } : {}),
      ...(rt.fiveHourRemaining !== undefined ? { fiveHourRemaining: rt.fiveHourRemaining } : {}),
      ...(rt.fiveHourResetsAt ? { fiveHourResetsAt: rt.fiveHourResetsAt } : {}),
      ...(rt.weeklyRemaining !== undefined ? { weeklyRemaining: rt.weeklyRemaining } : {}),
      ...(rt.weeklyResetsAt ? { weeklyResetsAt: rt.weeklyResetsAt } : {}),
    };
  });
  return {
    saved,
    protocol: cfg.protocol,
    isOfficialGemini: cfg.protocol === 'gemini' && isOfficialGeminiBaseUrl(entry.baseUrl),
    ...(cfg.acceptRoutedOutput ? { acceptRoutedOutput: true } : {}),
    authMode: cfg.authMode,
    accountRouting: cfg.accountRouting,
    emailsMasked: status.emailsMasked,
    quotaBarMode: status.quotaBarMode,
    configured: status.configured,
    customConfig: status.customConfig,
    signedIn: status.signedIn,
    pending: status.pending,
    ...(status.pendingTargetAccountId ? { pendingTargetAccountId: status.pendingTargetAccountId } : {}),
    authEnabled: status.authEnabled,
    apiKeyConfigured: keyInfo.configured,
    apiKeySource: keyInfo.source,
    ...(keyInfo.hint ? { apiKeyHint: keyInfo.hint } : {}),
    ...(entry.secret ? { secretVar: entry.secret } : {}),
    credentialHeader: cfg.credentialHeader ?? 'x-goog-api-key',
    credentialPrefix: cfg.credentialPrefix ?? '',
    ...(status.authUrl ? { authUrl: status.authUrl } : {}),
    ...(status.redirectUri ? { redirectUri: status.redirectUri } : {}),
    ...(status.clientId ? { clientId: status.clientId } : {}),
    ...(status.expiresAt !== undefined ? { expiresAt: status.expiresAt } : {}),
    ...(status.email ? { email: status.email } : {}),
    ...(status.primaryAccountId ? { primaryAccountId: status.primaryAccountId } : {}),
    accounts,
    ...(status.error ? { error: status.error } : {}),
  };
}

export function gatewayWebUi(host: ProviderWebUiHost): Partial<WebUiPageContribution> {
  const en = host.language !== 'zh' && host.language !== 'zh-Hant';
  const blocks = connectionBlocks(host.language);

  const findEntry = (args: unknown[]): { name: string; entry: LLMProviderEntry } => {
    const raw = record(args[0]);
    if (!raw || typeof raw.name !== 'string' || !raw.name) {
      throw new Error(en ? 'Select a Custom Gemini Gateway connection first.' : '请先选择一个 Custom Gemini Gateway 连接。');
    }
    const found = host.entries().find(item => item.name === raw.name);
    if (!found) throw new Error(en ? 'Gateway connection does not exist.' : '该网关连接不存在。');
    return found;
  };

  const ensureDraftDefaults = (name: string, entry: LLMProviderEntry): LLMProviderEntry => {
    if (!host.editing || name !== 'draft') return entry;
    let next = entry;
    if (entry.options === undefined && new URL(entry.baseUrl).origin==='https://robinfrontend-pa.googleapis.com') {
      const preset = presetEntryPatch('robin', entry.baseUrl);
      next = {
        ...next,
        baseUrl: preset.baseUrl,
        multimodal: next.multimodal ?? true,
        spec: {
          thinking: next.spec?.thinking ?? true,
          ...next.spec,
          model: next.spec?.model || preset.model,
        },
        options: {
          ...preset.options,
          oauthProfile: randomUUID(),
        },
      };
      host.save(name, next);
    } else if (!next.options?.oauthProfile) {
      next = {
        ...next,
        options: { ...next.options, oauthProfile: randomUUID() },
      };
      host.save(name, next);
    }
    return next;
  };

  return {
    panels: [
      { id: 'auth', title: en ? 'Connection & accounts' : '接入与账号', defaultOpen: true },
      { id: 'quota', title: en ? 'Quota & statistics' : '额度与统计', defaultOpen: false, getMethods: ['quota-history', 'cached-quota'] },
      blocks.model,
      {
        id: MODEL_SETTINGS_PANEL,
        title: en ? 'Session & model settings' : '会话与模型设置',
        defaultOpen: true,
        getMethods: ['input-capabilities'],
      },
      blocks.protocol,
    ],
    invoke: async (panel, method, args): Promise<
      | AuthPanelStatus
      | Record<string,unknown>
      | QuotaSnapshot
      | null
      | QuotaHistoryResponse
      | QuotaAccountLabels
      | CustomRoutesState
      | GatewayPanelState
      | GatewayTestResult
      | ModelSettings
      | InputCapabilities
      | { url: string; redirectUri: string; status: AuthPanelStatus }
      | { accepted: boolean; version: number; acceptedAt: string; status: AuthPanelStatus }
      | { text: string; custom: boolean }
    > => {
      if (!['auth', 'quota', 'gateway', MODEL_SETTINGS_PANEL].includes(panel)) {
        throw new Error(en ? 'Unknown gateway panel' : '未知网关面板');
      }

      const raw = record(args[0]) ?? {};
      let { name, entry } = findEntry(args);
      if (panel==='auth' && method.startsWith('connection:')) {
        panel='gateway';
        method=method.slice('connection:'.length);
      }

      if (panel === MODEL_SETTINGS_PANEL) {
        entry = ensureDraftDefaults(name, entry);
        const control = host.instance(name).control as GatewayInstanceControl;
        const model = entry.spec?.model ?? '';
        if (method==='session-state' || method==='session-update' || method==='cleanup-retry' || method==='cleanup-ack') {
          if (method==='session-update') {
            if (!configuration(entry).robinIdleMinutes) throw Error('Robin session settings unavailable');
            const opts: Record<string,unknown>={...entry.options};
            for (const key of ['robinSessionMode','robinIdleMinutes','robinGzip','robinPool']) {
              if (raw[key]!==undefined) opts[key]=raw[key];
            }
            if (raw.robinSessionMode!==undefined) {
              delete opts.robinLegacyOrdinary;
              opts.temporaryChat=raw.robinSessionMode!=='fast';
            }
            entry={...entry,options:opts};
            configuration(entry);
            host.save(name,entry);
          }
          if (method==='cleanup-retry') await control.cleanup?.()?.retry();
          if (method==='cleanup-ack') control.cleanup?.()?.acknowledge(raw.lastUncertain);
          const cfg=configuration(entry);
          return {available:!!cfg.robinIdleMinutes,mode:cfg.robinSessionMode,minutes:cfg.robinIdleMinutes,
            pool:cfg.robinPool,gzip:cfg.robinGzip,diagnostics:control.diagnostics?.()};
        }
        const metaFor = (target: LLMProviderEntry) => control.metadata(target.spec?.model ?? '');
        const settingsFor = (target: LLMProviderEntry) => {
          const result = modelSettings(target, metaFor(target), control.robinRouteSummary(target.spec?.model ?? ''));
          if (result.routing) result.routing.receipt = control.getLastRouteReceipt?.();
          return result;
        };
        const syncDefaultMultimodal = (target: LLMProviderEntry): LLMProviderEntry => {
          if (target.multimodal !== undefined) return target;
          const image = settingsFor(target).inputs.find(item => item.kind === 'image');
          if (!image?.available || !image.enabled) return target;
          const next: LLMProviderEntry = { ...target, multimodal: true };
          host.save(name, next);
          return next;
        };

        if (method === 'input-capabilities') {
          const mimes = raw.mimes === undefined ? [] : raw.mimes;
          if (!Array.isArray(mimes) || mimes.length > 128
              || mimes.some(mime => typeof mime !== 'string' || !mime.includes('/') || mime.length > 256)) {
            throw new Error(en ? 'Invalid MIME query' : '无效的 MIME 查询参数');
          }
          return inputCapabilities(entry, metaFor(entry), mimes as string[]);
        }
        if (method === 'pricing-state') {
          entry = syncDefaultMultimodal(entry);
          const cfg=configuration(entry);
          return {...settingsFor(entry),session:{available:!!cfg.robinIdleMinutes,mode:cfg.robinSessionMode,
            minutes:cfg.robinIdleMinutes,pool:cfg.robinPool,gzip:cfg.robinGzip,diagnostics:control.diagnostics?.()}};
        }
        if (method === 'refresh-catalog') {
          await control.refreshCatalog();
          entry = syncDefaultMultimodal(entry);
          return settingsFor(entry);
        }
        if (method === 'model-select') {
          const requestedModel = typeof raw.model === 'string' ? geminiModelId(raw.model.trim()) : '';
          if (!requestedModel || !geminiBaseline(requestedModel)) {
            throw new Error(en ? 'Invalid Gemini model ID' : '无效的 Gemini 模型 ID');
          }
          const next: LLMProviderEntry = {
            ...entry,
            spec: {
              ...entry.spec,
              thinking: entry.spec?.thinking ?? true,
              model: requestedModel,
            },
          };
          host.save(name, next);
          return settingsFor(syncDefaultMultimodal(next));
        }
        if (method === 'pricing-mirror') {
          const enabled = raw.enabled;
          if (configuration(entry).protocol !== 'robin' || typeof enabled !== 'boolean') {
            throw new Error(en ? 'Invalid subscription mirror setting' : '无效的订阅折算同步设置');
          }
          const next: LLMProviderEntry = { ...entry, options: { ...entry.options, mirrorSubscriptionSpend: enabled } };
          configuration(next);
          host.save(name, next);
          return settingsFor(next);
        }
        if (method === 'pricing-estimate') {
          const enabled = raw.enabled;
          if (configuration(entry).protocol !== 'robin' || typeof enabled !== 'boolean') {
            throw new Error(en ? 'Invalid Robin token estimation setting' : '无效的 Robin 本地 Token 估算设置');
          }
          const next: LLMProviderEntry = { ...entry, options: { ...entry.options, estimateRobinTokens: enabled } };
          configuration(next);
          host.save(name, next);
          return settingsFor(next);
        }
        if (method === 'robin-routing-save') {
          const cfg = configuration(entry);
          const key = raw.key;
          if (!cfg.robinIdleMinutes || typeof raw.enabled !== 'boolean'
            || (key !== 'strictModelRouting' && key !== 'robinQuotaAutoFallback')
            || (key === 'robinQuotaAutoFallback' && cfg.strictModelRouting)) {
            throw Error(en ? 'Invalid route policy' : '当前不能更改此路由策略');
          }
          const next = {...entry, options:{...entry.options, [key]:raw.enabled}};
          configuration(next);
          host.save(name,next);
          return settingsFor(next);
        }
        if (method === 'robin-session-save') {
          const enabled = raw.enabled;
          if (configuration(entry).protocol !== 'robin' || typeof enabled !== 'boolean') {
            throw new Error(en ? 'Invalid Robin stateful session setting' : '无效的 Robin 同会话续接设置');
          }
          const options: Record<string, unknown> = { ...entry.options };
          options.robinStatefulSession = enabled;
          const next: LLMProviderEntry = { ...entry, options };
          configuration(next);
          host.save(name, next);
          return settingsFor(next);
        }
        if (method === 'quota-telemetry-save') {
          const enabled = raw.enabled;
          if (configuration(entry).protocol !== 'robin' || typeof enabled !== 'boolean') {
            throw new Error(en ? 'Invalid Robin quota telemetry setting' : '无效的本地额度快照记录设置');
          }
          const options: Record<string, unknown> = { ...entry.options };
          if (enabled) options.robinQuotaTelemetry = true;
          else delete options.robinQuotaTelemetry;
          const next: LLMProviderEntry = { ...entry, options };
          configuration(next);
          host.save(name, next);
          return settingsFor(next);
        }
        if (method === 'robin-attachment-limit-save') {
          if (configuration(entry).robinMaxAttachments === undefined) {
            throw new Error(en ? 'Attachment limits require Robin gRPC' : '仅 Robin gRPC 支持设置单次附件上限');
          }
          if (!isRobinAttachmentLimit(raw.limit)) {
            throw new Error(en
              ? `Robin attachment limit must be an integer between 1 and ${ROBIN_MAX_ATTACHMENTS_PER_REQUEST}`
              : `Robin 单次附件上限必须是 1 到 ${ROBIN_MAX_ATTACHMENTS_PER_REQUEST} 之间的整数`);
          }
          const next: LLMProviderEntry = { ...entry, options: { ...entry.options, robinMaxAttachments: raw.limit } };
          host.save(name, next);
          return settingsFor(next);
        }
        if (method === 'history-media-save') {
          const mode = raw.mode;
          if (mode !== 'auto' && mode !== 'latest' && mode !== 'all') {
            throw new Error(en ? 'Invalid historical media setting' : '无效的历史附件策略设置');
          }
          if (configuration(entry).protocol === 'robin') {
            throw new Error(en
              ? 'Robin protocol always sends only the current turn attachments'
              : 'Robin 协议固定仅发送当前轮附件，无需修改历史附件策略');
          }
          const options: Record<string, unknown> = { ...entry.options };
          if (mode === 'auto') delete options.historyMedia;
          else options.historyMedia = mode;
          const next: LLMProviderEntry = { ...entry, options };
          configuration(next);
          host.save(name, next);
          return settingsFor(next);
        }
        if (method === 'input-save') {
          const kind = String(raw.kind ?? '');
          const enabled = raw.enabled;
          if (!['image', 'audio', 'video', 'file'].includes(kind) || typeof enabled !== 'boolean') {
            throw new Error(en ? 'Invalid input setting' : '无效的输入类型设置');
          }
          const currentState = settingsFor(entry);
          if (enabled && !currentState.inputs.find(item => item.kind === kind)?.available) {
            throw new Error(en ? 'Input type is not supported by the model or protocol' : '当前模型或协议不支持该输入类型');
          }
          const options: Record<string, unknown> = { ...entry.options };
          if (enabled) options.attachments = 'auto';
          if (kind !== 'image') {
            options[kind === 'audio' ? 'inputAudio' : kind === 'video' ? 'inputVideo' : 'inputFiles'] = enabled;
          }
          const defaultImage = entry.multimodal === undefined
            && currentState.inputs.find(item => item.kind === 'image')?.available
            && currentState.inputs.find(item => item.kind === 'image')?.enabled
            ? true
            : undefined;
          const next: LLMProviderEntry = {
            ...entry,
            options,
            ...(kind === 'image' ? { multimodal: enabled } : defaultImage ? { multimodal: true } : {}),
          };
          configuration(next);
          host.save(name, next);
          return settingsFor(next);
        }
        if (raw.model !== model) {
          throw new Error(en ? 'Model changed; refresh pricing before applying' : '模型已变更，请刷新后再应用计价');
        }
        if (method === 'pricing-reset') {
          const next: LLMProviderEntry = {
            ...entry,
            pricing: (entry.pricing ?? []).filter(def => !def.models.includes(model) && !def.models.includes('*')),
          };
          host.save(name, next);
          return settingsFor(next);
        }
        if (method === 'pricing-save') {
          const definitions = validatePrices(raw.definitions, host.language);
          if (definitions.some(def => def.models.length !== 1 || def.models[0] !== model)) {
            throw new Error(en ? 'Custom prices must name the selected model' : '自定义计价规则必须指定当前选中的模型');
          }
          const next: LLMProviderEntry = {
            ...entry,
            pricing: [
              ...(entry.pricing ?? []).filter(def => !def.models.includes(model) && !def.models.includes('*')),
              ...definitions,
            ],
          };
          host.save(name, next);
          return settingsFor(next);
        }
        throw new Error(en ? 'Unknown model settings action' : '未知模型计价操作');
      }

      if (panel === 'gateway') {
        entry = ensureDraftDefaults(name, entry);
        const supportsUpload = (protocol: string, uploadEndpoint?: unknown) => protocol === 'robin'
          || protocol === 'gemini'
          || (protocol === 'rpc' && typeof uploadEndpoint === 'string' && uploadEndpoint.trim().length > 0);
        const nextPresetMultimodal = (
          prevEntry: LLMProviderEntry,
          nextProtocol: GatewayProtocol,
          nextOpts: Record<string, unknown>,
        ): boolean | undefined => {
          const prevCfg = configuration(prevEntry);
          const wasCapable = supportsUpload(prevCfg.protocol, prevCfg.uploadEndpoint);
          const willCapable = nextOpts.attachments !== 'off' && supportsUpload(nextProtocol, nextOpts.uploadEndpoint);
          if (!wasCapable && willCapable) return true;
          return prevEntry.multimodal ?? (willCapable ? true : undefined);
        };
        if (method === 'state') {
          const control = host.instance(name).control as GatewayInstanceControl;
          return asGatewayState(entry, control.oauth.authEnabled(entry));
        }
        if (method === 'test-fast-cut') {
          // TEST ONLY: arms a process-local flag. Intentionally never written to storage, so a host
          // restart or extension reload falls back to the default completion grace.
          if (typeof raw.armed !== 'boolean') {
            throw new Error(en ? 'Invalid fast-cut flag' : '无效的快速收尾开关参数');
          }
          setTestFastCutArmed(raw.armed);
          const control = host.instance(name).control as GatewayInstanceControl;
          return asGatewayState(entry, control.oauth.authEnabled(entry));
        }
        if (method === 'long-grace') {
          // Temporary long-writing mode: process-local only, never persisted. A host restart or
          // extension reload restores the default 180s generation budget.
          if (typeof raw.armed !== 'boolean') {
            throw new Error(en ? 'Invalid long-grace flag' : '无效的长文本宽限开关参数');
          }
          setLongGraceArmed(raw.armed);
          const control = host.instance(name).control as GatewayInstanceControl;
          return asGatewayState(entry, control.oauth.authEnabled(entry));
        }
        if (method === 'apply-preset') {
          const presetId = raw.preset;
          if (presetId !== 'robin' && presetId !== 'official' && presetId !== 'gemini' && presetId !== 'rpc') {
            throw new Error(en ? 'Unknown gateway preset' : '未知预设类型');
          }
          const preset = presetEntryPatch(presetId as GatewayPresetId, entry.baseUrl);
          const nextOptions: Record<string, unknown> = {
            ...preset.options,
            ...preservedConnectionOptions(entry.options, { clearCredentials: presetId === 'official' }),
          };
          if (presetId==='robin') syncRobinPrivacy(nextOptions);
          const multimodal = nextPresetMultimodal(entry, preset.options.protocol as GatewayProtocol, nextOptions);
          const next: LLMProviderEntry = {
            ...entry,
            baseUrl: preset.baseUrl,
            ...(multimodal !== undefined ? { multimodal } : {}),
            spec: {
              thinking: entry.spec?.thinking ?? true,
              ...entry.spec,
              model: entry.spec?.model || preset.model,
            },
            options: nextOptions,
          };
          configuration(next);
          host.save(name, next);
          const control = host.instance(name).control as GatewayInstanceControl;
          return asGatewayState(next, control.oauth.authEnabled(next));
        }
        if (method === 'save-options') {
          const currentCfg = configuration(entry);
          const nextProtocol = (raw.protocol !== undefined ? raw.protocol : currentCfg.protocol) as GatewayProtocol;
          const protocolChanged = raw.protocol !== undefined && raw.protocol !== currentCfg.protocol;
          const preset = presetEntryPatch(nextProtocol, entry.baseUrl);

          const nextOptions: Record<string, unknown> = protocolChanged
            ? {
                ...preset.options,
                ...preservedConnectionOptions(entry.options),
              }
            : { ...entry.options };

          if (raw.protocol !== undefined) nextOptions.protocol = raw.protocol;
          if (raw.authMode !== undefined) nextOptions.authMode = raw.authMode;
          if (raw.temporaryChat !== undefined) nextOptions.temporaryChat = raw.temporaryChat;
          if (nextProtocol==='robin') syncRobinPrivacy(nextOptions);
          if (raw.maxConcurrency !== undefined) {
            if (
              typeof raw.maxConcurrency !== 'number'
              || !Number.isInteger(raw.maxConcurrency)
              || raw.maxConcurrency < 1
              || raw.maxConcurrency > MAX_GATEWAY_CONCURRENCY
            ) {
              throw new Error(
                en
                  ? `Option maxConcurrency must be an integer between 1 and ${MAX_GATEWAY_CONCURRENCY}`
                  : `并发上限必须是 1 到 ${MAX_GATEWAY_CONCURRENCY} 之间的整数`,
              );
            }
            if (raw.maxConcurrency <= 1) delete nextOptions.maxConcurrency;
            else nextOptions.maxConcurrency = raw.maxConcurrency;
          }
          if (raw.proxyUrl !== undefined) {
            if (typeof raw.proxyUrl !== 'string') throw new Error('Option proxyUrl must be a string');
            const normalizedProxy = parseProxyUrlInput(raw.proxyUrl);
            if (normalizedProxy) nextOptions.proxyUrl = normalizedProxy;
            else delete nextOptions.proxyUrl;
          }
          for (const key of STRING_OPTION_KEYS) {
            if (raw[key] === undefined) continue;
            if (typeof raw[key] !== 'string') throw new Error(`Option ${key} must be a string`);
            const trimmed = (raw[key] as string).trim();
            if (trimmed) nextOptions[key] = trimmed;
            else delete nextOptions[key];
          }

          let nextBaseUrl = entry.baseUrl;
          if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim() && nextProtocol !== 'robin') {
            nextBaseUrl = httpUrl(raw.baseUrl.trim()).href.replace(/\/+$/, '');
          } else if (protocolChanged || nextProtocol === 'robin') {
            nextBaseUrl = resolveAutoBaseUrl(nextProtocol, entry.baseUrl);
          }

          if (nextProtocol === 'gemini' && isOfficialGeminiBaseUrl(nextBaseUrl)) {
            nextOptions.authMode = 'api-key';
            nextOptions.temporaryChat = false;
            delete nextOptions.credentialHeader;
            delete nextOptions.credentialPrefix;
          }

          const multimodal = nextPresetMultimodal(entry, nextProtocol, nextOptions);
          const next: LLMProviderEntry = {
            ...entry,
            baseUrl: nextBaseUrl,
            ...(multimodal !== undefined ? { multimodal } : {}),
            options: nextOptions,
          };
          const nextCfg = configuration(next);
          host.save(name, next);
          const control = host.instance(name).control as GatewayInstanceControl;
          control.oauth.setProxyUrl(nextCfg.proxyUrl);
          return asGatewayState(next, control.oauth.authEnabled(next));
        }
        if (method === 'test') {
          const started = Date.now();
          const cfg = configuration(entry);
          const control = host.instance(name).control as GatewayInstanceControl;
          control.oauth.setProxyUrl(cfg.proxyUrl);
          const proxyNote = cfg.proxyUrl
            ? (en ? ` · via ${maskProxyDisplay(cfg.proxyUrl)}` : ` · 经代理 ${maskProxyDisplay(cfg.proxyUrl)}`)
            : '';
          if (cfg.protocol === 'robin') {
            const quota = await control.queryQuota();
            if (quota.authRequired) {
              return {
                ok: false,
                elapsedMs: Date.now() - started,
                summary: en ? 'Sign in with Browser OAuth below first.' : '请先在下方完成浏览器 OAuth 认证。',
              };
            }
            const accounts = quota.accounts ?? [];
            const okCount = accounts.filter(a => !a.error).length;
            if (accounts.length > 0 && okCount === 0) {
              return {
                ok: false,
                elapsedMs: Date.now() - started,
                summary: accounts[0].error || (en ? 'All accounts failed quota check.' : '全部账号连接检测均失败。'),
              };
            }
            const healthyPlans = [...new Map(
              accounts
                .filter(a => !a.error && a.plan)
                .map(a => [a.plan!, planTierRank(a.plan, a.userTier)] as const),
            ).entries()]
              .sort((a, b) => b[1] - a[1])
              .map(([label]) => label);
            const planLabel = healthyPlans.length ? healthyPlans.join(' / ') : quota.plan;
            const plan = planLabel ? ` · ${planLabel}` : '';
            const poolNote = accounts.length > 1
              ? (en ? ` · ${okCount}/${accounts.length} accounts ready` : ` · ${okCount}/${accounts.length} 个账号可用`)
              : '';
            return {
              ok: true,
              elapsedMs: Date.now() - started,
              summary: en
                ? `Connected (Robin HTTP/2 gRPC${plan}${poolNote}${proxyNote})`
                : `连接正常（Robin HTTP/2 gRPC${plan}${poolNote}${proxyNote}）`,
            };
          }
          if (cfg.authMode === 'api-key') {
            const keyInfo = control.apiKeyStatus();
            if (!keyInfo.configured) {
              return {
                ok: false,
                elapsedMs: Date.now() - started,
                summary: en ? 'Enter an API Key in Step 2 first.' : '请先在第二步填写并保存 API Key。',
              };
            }
            if (cfg.protocol === 'gemini' && isOfficialGeminiBaseUrl(entry.baseUrl)) {
              try {
                const probe = await control.testOfficialConnection();
                const sample = probe.sampleModels.length ? ` · ${probe.sampleModels.join(', ')}` : '';
                return {
                  ok: true,
                  elapsedMs: Date.now() - started,
                  summary: en
                    ? `Connected (Official Gemini API · ${probe.modelCount} models ready${proxyNote}${sample})`
                    : `连接正常（官方 Gemini API · 共 ${probe.modelCount} 个模型可用${proxyNote}${sample}）`,
                };
              } catch (err) {
                return {
                  ok: false,
                  elapsedMs: Date.now() - started,
                  summary: err instanceof Error ? err.message : String(err),
                };
              }
            }
            return {
              ok: true,
              elapsedMs: Date.now() - started,
              summary: en
                ? `Configuration valid (${cfg.protocol.toUpperCase()} · API Key ready${proxyNote} -> ${entry.baseUrl})`
                : `配置有效（${cfg.protocol.toUpperCase()} · API Key 已就绪${proxyNote} -> ${entry.baseUrl}）`,
            };
          }
          return {
            ok: true,
            elapsedMs: Date.now() - started,
            summary: en
              ? `Configuration valid (${cfg.protocol.toUpperCase()}${proxyNote} -> ${entry.baseUrl})`
              : `配置有效（${cfg.protocol.toUpperCase()}${proxyNote} -> ${entry.baseUrl}）`,
          };
        }
        throw new Error(en ? 'Unknown gateway action' : '未知配置操作');
      }

      if (panel === 'quota') {
        entry = ensureDraftDefaults(name, entry);
        const control = host.instance(name).control as GatewayInstanceControl;
        if (method === 'query') {
          const accountId = typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : undefined;
          return control.queryQuota(undefined, accountId);
        }
        if (method === 'cached-quota') {
          const accountId = typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : undefined;
          return control.cachedQuota(accountId);
        }
        if (method === 'quota-history') {
          const period: QuotaHistoryPeriod = raw.period === 'weekly' ? 'weekly' : 'fiveHour';
          const accountId = typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : 'all';
          const windowIndex = typeof raw.windowIndex === 'number' && Number.isFinite(raw.windowIndex)
            ? Math.max(0, Math.trunc(raw.windowIndex))
            : 0;
          const tzOffsetMinutes = typeof raw.tzOffsetMinutes === 'number' && Number.isFinite(raw.tzOffsetMinutes)
            ? Math.trunc(raw.tzOffsetMinutes)
            : undefined;
          return control.queryQuotaHistory({
            period,
            accountId,
            windowIndex,
            tzOffsetMinutes,
            language: host.language,
          });
        }
        if (method === 'account-labels') {
          return {
            emailsMasked: control.oauth.isEmailsMasked(),
            quotaBarMode: control.oauth.getQuotaBarMode(),
            accountRouting: configuration(entry).accountRouting,
            accountOptions: control.oauth.listAccountOptions(),
          };
        }
        if (method === 'set-mask') {
          if (typeof raw.masked !== 'boolean') {
            throw new Error(en ? 'Invalid email masking value.' : '无效的脱敏开关参数。');
          }
          const emailsMasked = control.oauth.setEmailsMasked(raw.masked);
          return {
            emailsMasked,
            quotaBarMode: control.oauth.getQuotaBarMode(),
            accountRouting: configuration(entry).accountRouting,
            accountOptions: control.oauth.listAccountOptions(),
          };
        }
        if (method === 'set-bar-mode') {
          if (raw.mode !== 'remaining' && raw.mode !== 'used') {
            throw new Error(en ? 'Invalid quota bar display mode.' : '无效的额度显示模式参数。');
          }
          const quotaBarMode = control.oauth.setQuotaBarMode(raw.mode);
          return {
            emailsMasked: control.oauth.isEmailsMasked(),
            quotaBarMode,
            accountRouting: configuration(entry).accountRouting,
            accountOptions: control.oauth.listAccountOptions(),
          };
        }
        if (method === 'routes-state') {
          return asCustomRoutesState(entry);
        }
        if (method === 'save-routes') {
          const nextOptions: Record<string, unknown> = { ...entry.options };
          const routeKeys = ['generationEndpoint', 'uploadEndpoint', 'deleteEndpoint', 'conversationHeader', 'quotaEndpoint'] as const;
          for (const key of routeKeys) {
            if (raw[key] === undefined) continue;
            if (typeof raw[key] !== 'string') throw new Error(`Option ${key} must be a string`);
            const trimmed = (raw[key] as string).trim();
            if (trimmed) nextOptions[key] = trimmed;
            else delete nextOptions[key];
          }
          const next: LLMProviderEntry = { ...entry, options: nextOptions };
          configuration(next);
          host.save(name, next);
          return asCustomRoutesState(next);
        }
        throw new Error(en ? 'Unknown quota action' : '未知额度操作');
      }

      // panel === 'auth'
      if (method === 'status') {
        entry = ensureDraftDefaults(name, entry);
        const control = host.instance(name).control as GatewayInstanceControl;
        return asAuthStatus(control, entry, !host.editing);
      }
      if (method === 'oauth-config') {
        entry = ensureDraftDefaults(name, entry);
        const control = host.instance(name).control as GatewayInstanceControl;
        return control.oauth.readOAuthConfigText();
      }
      if (method === 'save-oauth-config') {
        if (typeof raw.json !== 'string' || raw.json.length > 64 * 1024) {
          throw new Error(en ? 'OAuth JSON is invalid or too large' : 'OAuth 配置 JSON 格式无效或过大');
        }
        if (name === 'draft') entry = ensureDraftDefaults(name, entry);
        const control = host.instance(name).control as GatewayInstanceControl;
        control.oauth.saveOAuthConfig(raw.json);
        return asAuthStatus(control, entry, !host.editing);
      }
      if (method === 'reset-oauth-config') {
        const control = host.instance(name).control as GatewayInstanceControl;
        control.oauth.resetOAuthConfig();
        return asAuthStatus(control, entry, !host.editing);
      }
      if (method === 'login') {
        if (host.editing && !entry.options?.oauthProfile && name === 'draft') {
          entry = ensureDraftDefaults(name, entry);
        }
        const control = host.instance(name).control as GatewayInstanceControl;
        control.oauth.setProxyUrl(configuration(entry).proxyUrl);
        control.oauth.refreshBundledConfig();
        if (!control.status().configured) {
          throw new Error(
            en
              ? 'Paste your desktop-oauth.json (with clientId) in OAuth client configuration below and click Save before signing in.'
              : '请先在下方「OAuth 客户端配置 (desktop-oauth.json)」填入有效配置并点击「保存 OAuth 配置」，再进行浏览器登录。',
          );
        }
        const targetAccountId = typeof raw.targetAccountId === 'string' && raw.targetAccountId.trim()
          ? raw.targetAccountId.trim()
          : undefined;
        const forceAccountSelect = raw.forceAccountSelect === true;
        const started = await control.oauth.auth.startLogin(undefined, {
          ...(targetAccountId ? { targetAccountId } : {}),
          ...(forceAccountSelect ? { forceAccountSelect: true } : {}),
        });
        return { ...started, status: asAuthStatus(control, entry, !host.editing) };
      }
      if (method === 'complete-login') {
        if (typeof raw.redirectUrl !== 'string' || !raw.redirectUrl.trim()) {
          throw new Error(en ? 'Paste the callback URL from your browser address bar.' : '请粘贴浏览器地址栏里的回调地址。');
        }
        const control = host.instance(name).control as GatewayInstanceControl;
        control.oauth.setProxyUrl(configuration(entry).proxyUrl);
        await control.oauth.auth.completeLogin(raw.redirectUrl);
        return asAuthStatus(control, entry, !host.editing);
      }
      if (method === 'cancel-login') {
        const control = host.instance(name).control as GatewayInstanceControl;
        control.oauth.auth.cancelLogin();
        return asAuthStatus(control, entry, !host.editing);
      }
      if (method === 'set-primary') {
        const accountId = typeof raw.accountId === 'string' ? raw.accountId.trim() : '';
        if (!accountId) throw new Error(en ? 'Select an account to set as primary.' : '请指定要设为主用的账号。');
        const control = host.instance(name).control as GatewayInstanceControl;
        control.oauth.auth.setPrimaryAccount(accountId);
        if (configuration(entry).protocol === 'robin') {
          void control.queryUserStatus(undefined, false, accountId).catch(() => null);
        }
        return asAuthStatus(control, entry, !host.editing);
      }
      if (method === 'set-routing') {
        const routing = raw.routing;
        if (
          routing !== 'failover'
          && routing !== 'round-robin'
          && routing !== 'least-used'
          && routing !== 'least-used-5h'
        ) {
          throw new Error(en ? 'Invalid account routing strategy.' : '无效的多账号调度策略。');
        }
        entry = ensureDraftDefaults(name, entry);
        const next: LLMProviderEntry = {
          ...entry,
          options: { ...entry.options, accountRouting: routing },
        };
        configuration(next);
        host.save(name, next);
        const control = host.instance(name).control as GatewayInstanceControl;
        return asAuthStatus(control, next, !host.editing);
      }
      if (method === 'set-mask') {
        if (typeof raw.masked !== 'boolean') {
          throw new Error(en ? 'Invalid email masking value.' : '无效的脱敏开关参数。');
        }
        const control = host.instance(name).control as GatewayInstanceControl;
        control.oauth.setEmailsMasked(raw.masked);
        return asAuthStatus(control, entry, !host.editing);
      }
      if (method === 'refresh-quotas') {
        entry = ensureDraftDefaults(name, entry);
        const control = host.instance(name).control as GatewayInstanceControl;
        await control.queryQuota().catch(() => null);
        return asAuthStatus(control, entry, !host.editing);
      }
      if (method === 'save-api-key') {
        entry = ensureDraftDefaults(name, entry);
        const control = host.instance(name).control as GatewayInstanceControl;
        const nextOptions: Record<string, unknown> = { ...entry.options };
        if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) {
          control.oauth.saveApiKey(raw.apiKey);
          nextOptions.apiKeyConfigured = true;
        }
        if (typeof raw.credentialHeader === 'string') {
          const header = raw.credentialHeader.trim();
          if (header && header !== 'x-goog-api-key') nextOptions.credentialHeader = header;
          else delete nextOptions.credentialHeader;
        }
        if (typeof raw.credentialPrefix === 'string') {
          if (raw.credentialPrefix) nextOptions.credentialPrefix = raw.credentialPrefix;
          else delete nextOptions.credentialPrefix;
        }
        const next: LLMProviderEntry = { ...entry, options: nextOptions };
        if (typeof raw.secretVar === 'string') {
          const sec = raw.secretVar.trim();
          if (sec) next.secret = sec;
          else delete next.secret;
        }
        configuration(next);
        host.save(name, next);
        const refreshed = host.instance(name).control as GatewayInstanceControl;
        return asAuthStatus(refreshed, next, !host.editing);
      }
      if (method === 'clear-api-key') {
        entry = ensureDraftDefaults(name, entry);
        const control = host.instance(name).control as GatewayInstanceControl;
        control.oauth.removeApiKey();
        const nextOptions: Record<string, unknown> = { ...entry.options };
        delete nextOptions.apiKeyConfigured;
        const next: LLMProviderEntry = { ...entry, options: nextOptions };
        configuration(next);
        host.save(name, next);
        const refreshed = host.instance(name).control as GatewayInstanceControl;
        return asAuthStatus(refreshed, next, !host.editing);
      }
      if (method === 'logout') {
        const control = host.instance(name).control as GatewayInstanceControl;
        const accountId = typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : undefined;
        const queue=control.cleanup?.();
        if (queue && queue.status(accountId).pending && raw.confirmPending!==true) {
          const ids=accountId?[accountId]:control.oauth.auth.listAccounts().map(a=>a.id);
          for(const id of ids) await queue.retry(id);
          if (queue.status(accountId).pending) throw Error(`PENDING_CLEANUP:${queue.status(accountId).pending}`);
        }
        if (accountId) {
          control.oauth.auth.removeAccount(accountId);
          control.oauth.removeAccountState(accountId);
        } else {
          control.oauth.auth.logout();
          control.oauth.clearRobinCache();
        }
        return asAuthStatus(control, entry, !host.editing);
      }
      if (method === 'accept-terms') {
        const control = host.instance(name).control as GatewayInstanceControl;
        const accountId = typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : undefined;
        const result = await control.acceptTerms('en', undefined, accountId);
        return { ...result, status: asAuthStatus(control, entry, !host.editing) };
      }
      throw new Error(en ? 'Unknown auth action' : '未知认证操作');
    },
  };
}
