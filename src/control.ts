import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import type { ProviderHost } from 'cortico/providers/base.ts';
import { createHttp2Connector, createProxyFetchFor, normalizeProxyUrl } from './http.ts';
import {
  API_KEY_FILE,
  maskSecretHint,
  readStoredApiKeyInfo,
  removeStoredApiKey,
  saveStoredApiKey,
  type StoredApiKeyInfo,
} from './api-key.ts';
import {
  DesktopOAuth,
  OAUTH_ACCOUNTS_FILE,
  OAUTH_CONFIG_FILE,
  OAUTH_TOKENS_FILE,
  type OAuthAccountSummary,
  type OAuthStatus,
  readBundledOAuthConfig,
  readOAuthConfig,
  readRawOAuthConfigText,
  removeOAuthConfig,
  saveOAuthConfig,
} from './oauth.ts';
import { configuration, resolveHeaders, shouldUseOAuth, type AccountRoutingMode } from './options.ts';
import { GatewayError, isRobinTermsError } from './queue.ts';
import { geminiModelId } from './catalog.ts';
import {
  canonicalRobinModelId,
  detectRobinRoutingMismatch,
  inferRobinPlanFromPolicy,
  isRobinThinkingClampOnly,
  isUltraOnlyRobinModel,
  isUltraPlan,
  knownRobinModel,
  planTierRank,
} from './robin-models.ts';
import { isFreePlan } from './robin-tier.ts';
import type { RobinAttemptRouting } from './robin-stream-helpers.ts';
import type { RobinRoutePlan } from './client.ts';
import {
  type AccountQuotaOption,
  type AccountQuotaSnapshot,
  type QuotaBarMode,
  type QuotaSnapshot,
  queryGatewayQuota,
} from './quota.ts';
import {
  acceptRobinTermsOfService,
  queryRobinUserStatus,
  resolveRobinMode,
  type RobinPassiveQuotaObservation,
  type RobinRoutingObservation,
  type RobinTermsResult,
  type RobinUserStatus,
} from './robin-grpc.ts';
import { readState, record, writeState } from './state.ts';

export const UI_PREFS_FILE = 'ui-prefs.json';
const controls = new Map<string, GatewayControl>();

export function resolveOAuthDir(hostStateDir: string, entry: LLMProviderEntry): string {
  const profile = entry.options?.oauthProfile;
  if (typeof profile === 'string' && /^[a-f0-9-]{36}$/.test(profile)) {
    const profileDir = join(dirname(hostStateDir), '.gemini-gateway-oauth', profile);
    // Preserve CLI-written credentials if the endpoint was logged in via stateDir before adopting oauthProfile.
    const hasProfileCreds = existsSync(join(profileDir, OAUTH_ACCOUNTS_FILE))
      || existsSync(join(profileDir, OAUTH_TOKENS_FILE));
    const hasHostCreds = existsSync(join(hostStateDir, OAUTH_ACCOUNTS_FILE))
      || existsSync(join(hostStateDir, OAUTH_TOKENS_FILE));
    if (!hasProfileCreds && hasHostCreds) {
      mkdirSync(profileDir, { recursive: true, mode: 0o700 });
      if (existsSync(join(hostStateDir, OAUTH_ACCOUNTS_FILE))) {
        copyFileSync(join(hostStateDir, OAUTH_ACCOUNTS_FILE), join(profileDir, OAUTH_ACCOUNTS_FILE));
      }
      if (existsSync(join(hostStateDir, OAUTH_TOKENS_FILE))) {
        copyFileSync(join(hostStateDir, OAUTH_TOKENS_FILE), join(profileDir, OAUTH_TOKENS_FILE));
      }
      if (!existsSync(join(profileDir, OAUTH_CONFIG_FILE)) && existsSync(join(hostStateDir, OAUTH_CONFIG_FILE))) {
        copyFileSync(join(hostStateDir, OAUTH_CONFIG_FILE), join(profileDir, OAUTH_CONFIG_FILE));
      }
      if (!existsSync(join(profileDir, API_KEY_FILE)) && existsSync(join(hostStateDir, API_KEY_FILE))) {
        copyFileSync(join(hostStateDir, API_KEY_FILE), join(profileDir, API_KEY_FILE));
      }
      if (!existsSync(join(profileDir, UI_PREFS_FILE)) && existsSync(join(hostStateDir, UI_PREFS_FILE))) {
        copyFileSync(join(hostStateDir, UI_PREFS_FILE), join(profileDir, UI_PREFS_FILE));
      }
    }
    return profileDir;
  }
  return hostStateDir;
}

export function gatewayControl(host: Pick<ProviderHost, 'stateDir'>, entry: LLMProviderEntry): GatewayControl {
  const oauthDir = resolveOAuthDir(host.stateDir, entry);
  const key = resolve(oauthDir);
  let control = controls.get(key);
  if (!control) {
    control = new GatewayControl(oauthDir);
    controls.set(key, control);
  }
  const rawProxy = typeof entry.options?.proxyUrl === 'string' ? entry.options.proxyUrl : undefined;
  control.setProxyUrl(rawProxy ? normalizeProxyUrl(rawProxy) : undefined);
  return control;
}

export interface GatewayOAuthStatus extends OAuthStatus {
  authEnabled: boolean;
  oauthDir: string;
  emailsMasked: boolean;
  quotaBarMode: QuotaBarMode;
}

export interface AccountRuntimeInfo {
  plan?: string;
  userTier?: string;
  userStatus?: RobinUserStatus;
  quota?: QuotaSnapshot;
  cooldownUntil?: number;
  cooldownSetAt?: number;
  cooldownReason?: string;
  authInvalid?: boolean;
  authInvalidReason?: string;
  lastError?: string;
  fiveHourRemaining?: number;
  fiveHourResetsAt?: string;
  weeklyRemaining?: number;
  weeklyResetsAt?: string;
  quotaFetchedAt?: string;
  lastUsedAt?: number;
}

interface AccountRuntimeState {
  userStatus?: { value: RobinUserStatus; expiresAt: number };
  plan?: { plan?: string; userTier?: string; expiresAt: number };
  quota?: QuotaSnapshot;
  cooldownUntil?: number;
  cooldownSetAt?: number;
  cooldownReason?: string;
  consecutiveDowngrades?: number;
  lastDowngradeAt?: number;
  lastDowngradeIsQuota?: boolean;
  authInvalid?: { reason: string; tokenExpiresAt?: number; since: number };
  lastError?: string;
  quotaError?: string;
  lastUsedAt?: number;
  passiveRefillAt?: string;
  passiveRefillsByMode?: Record<number, string>;
}

const PERMANENT_OAUTH_FAILURE_RE = /\b(?:invalid_grant|unauthorized_client|invalid_client|deleted_client)\b|token has been expired or revoked/i;

export function isPermanentOAuthFailure(detail?: string): boolean {
  return Boolean(detail && PERMANENT_OAUTH_FAILURE_RE.test(detail));
}

const ROBIN_STATUS_TTL_MS = 5 * 60_000;

function waitForDirectory<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return request;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve,reject)=>{
    const cancel=()=>reject(signal.reason);
    signal.addEventListener('abort',cancel,{once:true});
    request.then(resolve,reject).finally(()=>signal.removeEventListener('abort',cancel));
  });
}
const ROBIN_SELECTION_STATUS_TIMEOUT_MS = 3_000;
const ROBIN_SELECTION_RECHECK_MS = 30_000;
const ROBIN_QUOTA_DOWNGRADE_REASONS = new Set([2, 3, 6]);
const ROBIN_QUOTA_DOWNGRADE_DETAIL_RE = /\bdowngradeReason=(?:2|3|6)\b|\bcode\s+(?:2|3|6)\b/i;
export const ROBIN_DOWNGRADE_COOLDOWN_MS = 5 * 60_000;
const ROBIN_DOWNGRADE_BACKOFF_STEPS_MS = [
  ROBIN_DOWNGRADE_COOLDOWN_MS,
  15 * 60_000,
  30 * 60_000,
] as const;
const ROBIN_QUOTA_RESET_COOLDOWN_CAP_MS = 60 * 60_000;
const ROBIN_QUOTA_EXHAUSTED_FALLBACK_COOLDOWN_MS = 30 * 60_000;
const ROBIN_FIVE_HOUR_EXHAUSTED_THRESHOLD = 5;
const ROBIN_STICKY_FIVE_HOUR_LOW_THRESHOLD = 10;
const ROBIN_DOWNGRADE_DEDUPE_MS = 2_000;

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

function orderPrimaryFirst(accounts: readonly OAuthAccountSummary[]): OAuthAccountSummary[] {
  const primary = accounts.find(a => a.isPrimary);
  if (!primary) return [...accounts];
  return [primary, ...accounts.filter(a => a.id !== primary.id)];
}

export interface RecordedRobinRouting extends RobinRoutingObservation {
  confirmedChange?: boolean;
  accountId?: string;
}

export interface RobinLastRouteReceipt {
  preference: string;
  effective: string;
  reason?: 'free' | 'quota';
  attribution?: string;
  requestedLevel?: number;
  resolvedLevel?: number;
  verification: string;
  completed: boolean;
  delivered: boolean;
}

const ROBIN_RECEIPT_ATTRIBUTION_RE = /^(?:(?:used |gemini[- ]){0,2}(?:\d+(?:\.\d+)?[- ])?(?:neon|helium|hydrogen|argon|carbon|pro|flash(?:[- ]lite)?)(?:[- ](?:low|medium|high))?(?: model)?|used auto model selection|used legacy model)$/i;
const ROBIN_RECEIPT_MODEL_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;

function receiptModelLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return ROBIN_RECEIPT_MODEL_RE.test(trimmed) ? trimmed : undefined;
}

function isFlashLiteRobinMode(mode: RobinUserStatus['modes'][number]): boolean {
  return mode.entitled !== false && mode.modeCategory === 6
    && canonicalRobinModelId(mode.modelId) === 'gemini-3.5-flash-lite';
}

export class GatewayControl {
  readonly oauthDir: string;
  readonly auth: DesktopOAuth;
  private readonly accountRuntime = new Map<string, AccountRuntimeState>();
  private readonly directories = new Map<string, { scope: string; request?: Promise<RobinUserStatus | null>; updated?: number; failed?: boolean }>();
  private readonly selectionProbes = new Map<string, { at: number; promise: Promise<void>; denied?: boolean }>();
  private readonly observedRouting = new Map<string, RecordedRobinRouting>();
  // Preferences from delivered generations are separate from auth, terms, and rate-limit cooldowns.
  private readonly deliveredRoutes = new Map<string, { lastAccount: string; lastChanged: boolean; changedUntil: Map<string, number> }>();
  private readonly quotaListeners = new Set<(accountId: string | undefined, snapshot: QuotaSnapshot) => void>();
  private rrCursor = 0;
  private emailsMasked = true;
  private quotaBarMode: QuotaBarMode = 'remaining';
  private activeProxyUrl?: string;
  private cachedProxyFetch?: { proxyUrl?: string; fn: typeof fetch };
  private lastNonOAuthQuota?: { key: string; snapshot: QuotaSnapshot };
  private lastRouteReceipt?: RobinLastRouteReceipt;

  private static emptyOAuthConfig() {
    return {
      clientId: '',
      scopes: [],
      authEndpoint: 'https://accounts.google.com/o/oauth2/auth',
      tokenEndpoint: 'https://www.googleapis.com/oauth2/v4/token',
    };
  }

  constructor(oauthDir: string, request?: typeof fetch) {
    this.oauthDir = oauthDir;
    try {
      const prefs = record(readState(join(oauthDir, UI_PREFS_FILE)));
      if (prefs?.quotaBarMode === 'used' || prefs?.quotaBarMode === 'remaining') {
        this.quotaBarMode = prefs.quotaBarMode;
      }
    } catch {
      // Ignore malformed UI preferences and keep the default remaining-quota display.
    }
    const custom = readOAuthConfig(oauthDir);
    const bundled = custom ? undefined : readBundledOAuthConfig();
    const config = custom ?? bundled ?? GatewayControl.emptyOAuthConfig();
    const oauthFetch: typeof fetch = request ?? ((input, init) => this.fetchForProxy()(input, init));
    this.auth = new DesktopOAuth(config, oauthDir, oauthFetch, Boolean(custom));
    this.auth.setOnAccountUpdated(accountId => this.clearAccountAuthInvalid(accountId));
  }

  private fetchForProxy(): typeof fetch {
    if (!this.cachedProxyFetch || this.cachedProxyFetch.proxyUrl !== this.activeProxyUrl) {
      this.cachedProxyFetch = {
        proxyUrl: this.activeProxyUrl,
        fn: createProxyFetchFor(this.activeProxyUrl),
      };
    }
    return this.cachedProxyFetch.fn;
  }

  setProxyUrl(proxyUrl?: string): void {
    const normalized = proxyUrl ? normalizeProxyUrl(proxyUrl) : undefined;
    if (this.activeProxyUrl !== normalized) {
      this.activeProxyUrl = normalized;
      this.cachedProxyFetch = undefined;
    }
  }

  private ensureRuntime(accountId: string): AccountRuntimeState {
    let rt = this.accountRuntime.get(accountId);
    if (!rt) {
      rt = {};
      this.accountRuntime.set(accountId, rt);
    }
    return rt;
  }

  private activeCooldown(rt: AccountRuntimeState | undefined, now = Date.now()): { until: number; reason?: string } | undefined {
    if (!rt?.cooldownUntil) return undefined;
    if (rt.cooldownUntil <= now) {
      rt.cooldownUntil = undefined;
      rt.cooldownSetAt = undefined;
      rt.cooldownReason = undefined;
      return undefined;
    }
    return { until: rt.cooldownUntil, ...(rt.cooldownReason ? { reason: rt.cooldownReason } : {}) };
  }

  isEmailsMasked(): boolean {
    return this.emailsMasked;
  }

  onQuotaSnapshot(listener: (accountId: string | undefined, snapshot: QuotaSnapshot) => void): () => void {
    this.quotaListeners.add(listener);
    return () => {
      this.quotaListeners.delete(listener);
    };
  }

  private emitQuotaSnapshot(accountId: string | undefined, snapshot: QuotaSnapshot): void {
    for (const listener of this.quotaListeners) {
      try {
        listener(accountId, snapshot);
      } catch {}
    }
  }

  setEmailsMasked(masked: boolean): boolean {
    this.emailsMasked = Boolean(masked);
    return this.emailsMasked;
  }

  getQuotaBarMode(): QuotaBarMode {
    return this.quotaBarMode;
  }

  setQuotaBarMode(mode: QuotaBarMode): QuotaBarMode {
    this.quotaBarMode = mode === 'used' ? 'used' : 'remaining';
    writeState(join(this.oauthDir, UI_PREFS_FILE), { quotaBarMode: this.quotaBarMode });
    return this.quotaBarMode;
  }

  listAccountOptions(): AccountQuotaOption[] {
    const ordered = orderPrimaryFirst(this.auth.listAccounts({ revealEmail: !this.emailsMasked }));
    return ordered.map(acct => {
      const rt = this.accountRuntime.get(acct.id);
      const plan = rt?.plan?.plan ?? rt?.quota?.plan ?? (this.isAccountUltra(acct.id) ? 'Ultra' : undefined);
      const userTier = rt?.plan?.userTier ?? rt?.quota?.userTier;
      return {
        id: acct.id,
        ...(acct.email ? { email: acct.email } : {}),
        isPrimary: acct.isPrimary,
        ...(plan ? { plan } : {}),
        ...(userTier ? { userTier } : {}),
      };
    });
  }

  authEnabled(entry: LLMProviderEntry): boolean {
    return shouldUseOAuth(entry, this.oauthDir);
  }

  status(entry: LLMProviderEntry): GatewayOAuthStatus {
    this.refreshBundledConfig();
    const base = this.auth.status({ revealEmail: !this.emailsMasked });
    return {
      ...base,
      configured: base.configured,
      authEnabled: this.authEnabled(entry),
      oauthDir: this.oauthDir,
      emailsMasked: this.emailsMasked,
      quotaBarMode: this.quotaBarMode,
    };
  }

  refreshBundledConfig(): void {
    if (this.auth.status().customConfig || this.auth.status().pending) return;
    const bundled = readBundledOAuthConfig();
    if (bundled) this.auth.reconfigure(bundled, false);
  }

  readOAuthConfigText(): { text: string; custom: boolean } {
    return readRawOAuthConfigText(this.oauthDir);
  }

  apiKeyStatus(entry: LLMProviderEntry, host: Pick<ProviderHost, 'secret'>): {
    configured: boolean;
    source: 'stored' | 'env' | 'none';
    hint?: string;
    updatedAt?: string;
  } {
    const stored = readStoredApiKeyInfo(this.oauthDir);
    if (stored.configured) {
      return {
        configured: true,
        source: 'stored',
        ...(stored.hint ? { hint: stored.hint } : {}),
        ...(stored.updatedAt ? { updatedAt: stored.updatedAt } : {}),
      };
    }
    if (entry.secret) {
      const envVal = host.secret(entry.secret);
      if (envVal) {
        return { configured: true, source: 'env', hint: maskSecretHint(envVal) };
      }
    }
    return { configured: false, source: 'none' };
  }

  saveApiKey(apiKey: string): StoredApiKeyInfo {
    return saveStoredApiKey(this.oauthDir, apiKey);
  }

  removeApiKey(): StoredApiKeyInfo {
    return removeStoredApiKey(this.oauthDir);
  }

  saveOAuthConfig(jsonText: string): OAuthStatus {
    const raw: unknown = JSON.parse(jsonText);
    const parsed = saveOAuthConfig(this.oauthDir, raw);
    this.auth.reconfigure(parsed, true);
    this.clearRobinCache();
    return this.auth.status({ revealEmail: !this.emailsMasked });
  }

  resetOAuthConfig(): OAuthStatus {
    removeOAuthConfig(this.oauthDir);
    const bundled = readBundledOAuthConfig();
    this.auth.reconfigure(bundled ?? GatewayControl.emptyOAuthConfig(), false);
    this.clearRobinCache();
    return this.auth.status({ revealEmail: !this.emailsMasked });
  }

  clearRobinCache(): void {
    this.accountRuntime.clear();
    this.directories.clear();
    this.selectionProbes.clear();
    this.observedRouting.clear();
    this.deliveredRoutes.clear();
    this.lastRouteReceipt = undefined;
    this.rrCursor = 0;
  }

  removeAccountState(accountId: string): void {
    this.accountRuntime.delete(accountId);
    this.directories.delete(accountId);
    this.selectionProbes.delete(accountId);
    for (const [model, route] of this.deliveredRoutes) {
      route.changedUntil.delete(accountId);
      if (route.lastAccount === accountId) this.deliveredRoutes.delete(model);
    }
  }

  private activeAuthInvalid(
    accountId: string,
    rt: AccountRuntimeState | undefined,
    currentExpiresAt?: number,
  ): { reason: string; since: number } | undefined {
    const invalid = rt?.authInvalid;
    if (!invalid) return undefined;
    const storedExpiresAt = currentExpiresAt ?? this.auth.listAccounts().find(a => a.id === accountId)?.expiresAt;
    // Automatically lift suspension if the stored token on disk was replaced (e.g. re-auth via CLI or WebUI).
    if (
      invalid.tokenExpiresAt !== undefined
      && storedExpiresAt !== undefined
      && storedExpiresAt !== invalid.tokenExpiresAt
    ) {
      rt.authInvalid = undefined;
      rt.cooldownUntil = undefined;
      rt.cooldownSetAt = undefined;
      rt.cooldownReason = undefined;
      rt.lastError = undefined;
      rt.quotaError = undefined;
      return undefined;
    }
    return { reason: invalid.reason, since: invalid.since };
  }

  markAccountAuthInvalid(accountId: string, reason: string): void {
    const rt = this.ensureRuntime(accountId);
    const storedExpiresAt = this.auth.listAccounts().find(a => a.id === accountId)?.expiresAt;
    const cleanReason = reason.trim() || 'OAuth 令牌已失效（invalid_grant），请重新认证或移除此账号';
    rt.authInvalid = {
      reason: cleanReason,
      ...(storedExpiresAt !== undefined ? { tokenExpiresAt: storedExpiresAt } : {}),
      since: Date.now(),
    };
    rt.cooldownUntil = undefined;
    rt.cooldownSetAt = undefined;
    rt.cooldownReason = undefined;
    rt.lastError = cleanReason;
  }

  clearAccountAuthInvalid(accountId: string): void {
    const rt = this.accountRuntime.get(accountId);
    if (!rt) return;
    rt.authInvalid = undefined;
    rt.cooldownUntil = undefined;
    rt.cooldownSetAt = undefined;
    rt.cooldownReason = undefined;
    rt.lastError = undefined;
    rt.quotaError = undefined;
  }

  markAccountCooldown(accountId: string, durationMs: number, reason: string): void {
    const rt = this.ensureRuntime(accountId);
    const now = Date.now();
    const until = now + Math.max(1_000, durationMs);
    rt.cooldownUntil = Math.max(rt.cooldownUntil ?? 0, until);
    rt.cooldownSetAt = now;
    rt.cooldownReason = reason;
    rt.lastError = reason;
  }

  private isQuotaWindowExhausted(
    window: { remainingPercent: number; resetsAt?: string } | undefined,
    now: number,
    threshold = ROBIN_FIVE_HOUR_EXHAUSTED_THRESHOLD,
  ): boolean {
    if (!window || window.remainingPercent > threshold) return false;
    if (window.resetsAt) {
      const resetAtMs = Date.parse(window.resetsAt);
      if (Number.isFinite(resetAtMs) && resetAtMs <= now) return false;
    }
    return true;
  }

  private isAccountQuotaExhausted(accountId: string, now = Date.now()): boolean {
    const rt = this.accountRuntime.get(accountId);
    if (!rt?.quota) return false;
    const fiveHour = rt.quota.windows.find(w => w.id === 'fiveHour');
    const weekly = rt.quota.windows.find(w => w.id === 'weekly');
    return this.isQuotaWindowExhausted(fiveHour, now) || this.isQuotaWindowExhausted(weekly, now);
  }

  /**
   * Returns true when `accountId` is healthy enough to retain a sticky stateful Robin session:
   * not auth-invalid, terms accepted, not cooling down, not recently downgraded on `model`,
   * entitled for `model`, and above the low-quota threshold (5h > 10% and weekly > 5% when known).
   */
  isAccountStickyHealthy(accountId: string, model?: string, now = Date.now()): boolean {
    const account = this.auth.listAccounts().find(a => a.id === accountId);
    if (!account || account.termsStatus === 'required') return false;
    const rt = this.accountRuntime.get(accountId);
    if (this.activeAuthInvalid(accountId, rt, account.expiresAt)) return false;
    if (this.activeCooldown(rt, now)) return false;
    if (model) {
      if (this.isAccountEntitledForModel(accountId, model) === false) return false;
      const delivered = this.deliveredRoutes.get(geminiModelId(model).toLowerCase());
      if (delivered) {
        const deferred = (delivered.lastAccount === accountId && delivered.lastChanged)
          || (delivered.changedUntil.get(accountId) ?? 0) > now;
        if (deferred) return false;
      }
    }
    if (rt?.quota) {
      const fiveHour = rt.quota.windows.find(w => w.id === 'fiveHour');
      const weekly = rt.quota.windows.find(w => w.id === 'weekly');
      if (this.isQuotaWindowExhausted(fiveHour, now, ROBIN_STICKY_FIVE_HOUR_LOW_THRESHOLD)) return false;
      if (this.isQuotaWindowExhausted(weekly, now, ROBIN_FIVE_HOUR_EXHAUSTED_THRESHOLD)) return false;
    }
    return true;
  }

  clientInstanceIdFor(accountId: string): string | undefined {
    return this.auth.clientInstanceIdFor(accountId);
  }

  recordAccountPassiveQuota(
    accountId: string,
    observation: RobinPassiveQuotaObservation,
    modeCategory?: number,
    now = Date.now(),
  ): void {
    const rt = this.ensureRuntime(accountId);
    const pickEarlierFuture = (existing: string | undefined, candidate: string): string | undefined => {
      const candMs = Date.parse(candidate);
      if (!Number.isFinite(candMs) || candMs <= now) return existing;
      if (!existing) return candidate;
      const existMs = Date.parse(existing);
      if (!Number.isFinite(existMs) || existMs <= now || candMs < existMs) return candidate;
      return existing;
    };
    let nextGeneral = rt.passiveRefillAt;
    if (nextGeneral) {
      const ms = Date.parse(nextGeneral);
      if (!Number.isFinite(ms) || ms <= now) nextGeneral = undefined;
    }
    const nextByMode: Record<number, string> = {};
    for (const [k, iso] of Object.entries(rt.passiveRefillsByMode ?? {})) {
      const ms = Date.parse(iso);
      if (Number.isFinite(ms) && ms > now) nextByMode[Number(k)] = iso;
    }
    for (const budget of observation.budgets) {
      if (budget.refillAt) nextGeneral = pickEarlierFuture(nextGeneral, budget.refillAt);
    }
    for (const refill of observation.refills) {
      nextGeneral = pickEarlierFuture(nextGeneral, refill.refillAt);
      const scopedMode = refill.featureMode ?? modeCategory;
      if (scopedMode !== undefined && Number.isInteger(scopedMode)) {
        const updated = pickEarlierFuture(nextByMode[scopedMode], refill.refillAt);
        if (updated) nextByMode[scopedMode] = updated;
      }
    }
    rt.passiveRefillAt = nextGeneral;
    rt.passiveRefillsByMode = Object.keys(nextByMode).length ? nextByMode : undefined;
  }

  getAccountPassiveRefillAt(accountId: string, modeCategory?: number, now = Date.now()): string | undefined {
    const rt = this.accountRuntime.get(accountId);
    if (!rt) return undefined;
    if (modeCategory !== undefined && rt.passiveRefillsByMode?.[modeCategory]) {
      const scoped = rt.passiveRefillsByMode[modeCategory];
      const ms = Date.parse(scoped);
      if (Number.isFinite(ms) && ms > now) return scoped;
    }
    if (rt.passiveRefillAt) {
      const ms = Date.parse(rt.passiveRefillAt);
      if (Number.isFinite(ms) && ms > now) return rt.passiveRefillAt;
    }
    return undefined;
  }

  private computeQuotaResetCooldownMs(rt: AccountRuntimeState, now: number, modeCategory?: number): number | undefined {
    const fiveHour = rt.quota?.windows.find(w => w.id === 'fiveHour');
    const weekly = rt.quota?.windows.find(w => w.id === 'weekly');
    const exhaustedWindow = this.isQuotaWindowExhausted(fiveHour, now)
      ? fiveHour
      : this.isQuotaWindowExhausted(weekly, now)
        ? weekly
        : undefined;
    if (exhaustedWindow) {
      const resetMs = exhaustedWindow.resetsAt ? Date.parse(exhaustedWindow.resetsAt) - now : NaN;
      if (Number.isFinite(resetMs) && resetMs > ROBIN_DOWNGRADE_COOLDOWN_MS) {
        return Math.min(resetMs + 15_000, ROBIN_QUOTA_RESET_COOLDOWN_CAP_MS);
      }
      return ROBIN_QUOTA_EXHAUSTED_FALLBACK_COOLDOWN_MS;
    }
    const candidates: (string | undefined)[] = [
      modeCategory !== undefined ? rt.passiveRefillsByMode?.[modeCategory] : undefined,
      rt.passiveRefillAt,
    ];
    for (const iso of candidates) {
      if (!iso) continue;
      const resetMs = Date.parse(iso) - now;
      if (Number.isFinite(resetMs) && resetMs > ROBIN_DOWNGRADE_COOLDOWN_MS) {
        return Math.min(resetMs + 15_000, ROBIN_QUOTA_RESET_COOLDOWN_CAP_MS);
      }
    }
    return undefined;
  }

  /**
   * Applies escalating cooldown on repeated Robin routing downgrades (5m -> 15m -> 30m),
   * and aligns quota downgrades (reason 2/3/6) to the cached 5h/weekly reset window (up to 60m)
   * when remaining quota is already exhausted (<= 5%), falling back to passive in-stream
   * `refillAt` when no `GetUsageInfo` reset timestamp is available.
   */
  recordAccountDowngradeCooldown(
    accountId: string,
    detail: string,
    isQuotaDowngrade?: boolean,
    modeCategory?: number,
  ): number {
    const rt = this.ensureRuntime(accountId);
    const now = Date.now();
    const quotaDowngrade = isQuotaDowngrade ?? ROBIN_QUOTA_DOWNGRADE_DETAIL_RE.test(detail);
    const isDuplicateSignal = rt.lastDowngradeAt !== undefined && now - rt.lastDowngradeAt < ROBIN_DOWNGRADE_DEDUPE_MS;
    if (!isDuplicateSignal) {
      rt.consecutiveDowngrades = (rt.consecutiveDowngrades ?? 0) + 1;
      rt.lastDowngradeAt = now;
    }
    rt.lastDowngradeIsQuota = Boolean(rt.lastDowngradeIsQuota || quotaDowngrade);
    const stepIndex = Math.min(
      Math.max(0, (rt.consecutiveDowngrades ?? 1) - 1),
      ROBIN_DOWNGRADE_BACKOFF_STEPS_MS.length - 1,
    );
    let durationMs = ROBIN_DOWNGRADE_BACKOFF_STEPS_MS[stepIndex];
    if (rt.lastDowngradeIsQuota) {
      const quotaResetMs = this.computeQuotaResetCooldownMs(rt, now, modeCategory);
      if (quotaResetMs !== undefined) durationMs = Math.max(durationMs, quotaResetMs);
    }
    if (this.auth.listAccounts().length > 1) {
      this.markAccountCooldown(accountId, durationMs, `路由与所选不符：${detail}`);
    }
    return durationMs;
  }

  markAccountTermsRequired(accountId: string): void {
    this.auth.setAccountTermsStatus(accountId, 'required');
  }

  markAccountTermsAccepted(accountId: string, meta?: { version?: number; acceptedAt?: string }): void {
    const existing = this.auth.listAccounts().find(a => a.id === accountId);
    if (!existing) return;
    if (existing.termsStatus !== 'accepted' || meta?.version !== undefined) {
      this.auth.setAccountTermsStatus(accountId, 'accepted', meta);
    }
  }

  clearAccountCooldown(accountId: string, attemptStartedAt?: number): void {
    const rt = this.ensureRuntime(accountId);
    const now = Date.now();
    // Under concurrency, a slower stream started before a sibling recorded a fresh
    // authInvalid or cooldown verdict must not wipe that newer failure state.
    if (attemptStartedAt !== undefined) {
      if (rt.authInvalid && rt.authInvalid.since > attemptStartedAt) {
        rt.lastUsedAt = now;
        return;
      }
      if (
        rt.cooldownUntil
        && rt.cooldownUntil > now
        && rt.cooldownSetAt !== undefined
        && rt.cooldownSetAt > attemptStartedAt
      ) {
        rt.lastUsedAt = now;
        return;
      }
    }
    rt.authInvalid = undefined;
    rt.cooldownUntil = undefined;
    rt.cooldownSetAt = undefined;
    rt.cooldownReason = undefined;
    rt.consecutiveDowngrades = 0;
    rt.lastDowngradeAt = undefined;
    rt.lastDowngradeIsQuota = undefined;
    rt.passiveRefillAt = undefined;
    rt.passiveRefillsByMode = undefined;
    rt.lastError = undefined;
    rt.lastUsedAt = now;
  }

  recordAccountError(accountId: string, message: string): void {
    const rt = this.ensureRuntime(accountId);
    rt.lastError = message;
  }

  getAccountRuntime(accountId: string): AccountRuntimeInfo {
    const rt = this.accountRuntime.get(accountId);
    if (!rt) return {};
    const authInvalid = this.activeAuthInvalid(accountId, rt);
    const cd = authInvalid ? undefined : this.activeCooldown(rt);
    const fiveHour = rt.quota?.windows.find(w => w.id === 'fiveHour');
    const weekly = rt.quota?.windows.find(w => w.id === 'weekly');
    const visibleError = authInvalid?.reason ?? rt.lastError ?? rt.quotaError;
    return {
      ...(rt.plan?.plan ? { plan: rt.plan.plan } : {}),
      ...(rt.plan?.userTier ? { userTier: rt.plan.userTier } : {}),
      ...(rt.userStatus?.value ? { userStatus: rt.userStatus.value } : {}),
      ...(rt.quota ? { quota: rt.quota, quotaFetchedAt: rt.quota.fetchedAt } : {}),
      ...(cd ? { cooldownUntil: cd.until, ...(cd.reason ? { cooldownReason: cd.reason } : {}) } : {}),
      ...(authInvalid ? { authInvalid: true, authInvalidReason: authInvalid.reason } : {}),
      ...(visibleError ? { lastError: visibleError } : {}),
      ...(fiveHour ? {
        fiveHourRemaining: fiveHour.remainingPercent,
        ...(fiveHour.resetsAt ? { fiveHourResetsAt: fiveHour.resetsAt } : {}),
      } : {}),
      ...(weekly ? {
        weeklyRemaining: weekly.remainingPercent,
        ...(weekly.resetsAt ? { weeklyResetsAt: weekly.resetsAt } : {}),
      } : {}),
      ...(rt.lastUsedAt !== undefined ? { lastUsedAt: rt.lastUsedAt } : {}),
    };
  }

  isAccountUltra(accountId: string): boolean {
    const rt = this.accountRuntime.get(accountId);
    if (!rt) return false;
    if (isUltraPlan(rt.plan?.plan, rt.plan?.userTier)) return true;
    const status = rt.userStatus?.value;
    if (status?.policy?.toLowerCase().includes('ultra')) return true;
    if (status?.modes.some(m => m.modeCategory === 8 && m.entitled !== false)) return true;
    return false;
  }

  isAccountEntitledForModel(accountId: string, model?: string): boolean | undefined {
    if (!model) return undefined;
    const targetMode = resolveRobinMode(model).modeCategory;
    if (targetMode === undefined) return undefined;
    const rt = this.accountRuntime.get(accountId);
    if (isUltraOnlyRobinModel(model, targetMode)) {
      if (this.isAccountUltra(accountId)) return true;
      if (rt?.userStatus?.value || rt?.plan?.plan || rt?.plan?.userTier) return false;
      return undefined;
    }
    if (targetMode === 3 || targetMode === 1) {
      const modes = rt?.userStatus?.value?.modes;
      if (modes && modes.length > 0) {
        return modes.some(m => m.modeCategory === targetMode && m.entitled !== false);
      }
      if (rt?.plan?.plan || rt?.plan?.userTier) {
        const rank = planTierRank(rt.plan.plan, rt.plan.userTier);
        if (rank <= 1) return false;
        if (targetMode === 3) return rank >= 3;
        return rank >= 2;
      }
    }
    return undefined;
  }

  getPoolPlans(): string[] {
    const seen = new Map<string, number>();
    for (const acct of this.auth.listAccounts()) {
      const rt = this.accountRuntime.get(acct.id);
      const plan = rt?.plan?.plan ?? (this.isAccountUltra(acct.id) ? 'Ultra' : undefined);
      if (!plan) continue;
      const rank = planTierRank(plan, rt?.plan?.userTier);
      if (!seen.has(plan) || (seen.get(plan) ?? 0) < rank) seen.set(plan, rank);
    }
    return [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([plan]) => plan);
  }

  findHighestTierAccountId(): string | undefined {
    const accounts = orderPrimaryFirst(this.auth.listAccounts());
    let bestId: string | undefined;
    let bestRank = -1;
    for (const acct of accounts) {
      const rt = this.accountRuntime.get(acct.id);
      const plan = rt?.plan?.plan ?? (this.isAccountUltra(acct.id) ? 'Ultra' : undefined);
      const rank = planTierRank(plan, rt?.plan?.userTier);
      if (rank > bestRank) {
        bestRank = rank;
        bestId = acct.id;
      }
    }
    return bestId ?? this.auth.primaryAccountId();
  }

  private rankAccounts(routing: AccountRoutingMode, model: string | undefined, advanceCursor: boolean): string[] {
    const ordered = routing === 'failover'
      ? orderPrimaryFirst(this.auth.listAccounts())
      : this.auth.listAccounts();
    if (ordered.length <= 1) return ordered.map(a => a.id);

    const now = Date.now();
    const healthy: OAuthAccountSummary[] = [];
    const cooled: { acct: OAuthAccountSummary; until: number }[] = [];
    const invalidAuth: OAuthAccountSummary[] = [];
    for (const acct of ordered) {
      const rt = this.accountRuntime.get(acct.id);
      if (this.activeAuthInvalid(acct.id, rt, acct.expiresAt)) {
        invalidAuth.push(acct);
        continue;
      }
      const cd = this.activeCooldown(rt, now);
      if (cd) cooled.push({ acct, until: cd.until });
      else healthy.push(acct);
    }

    if (healthy.length === 0 && cooled.length === 0) {
      return invalidAuth.map(a => a.id);
    }

    cooled.sort((a, b) => a.until - b.until);

    let orderedHealthy = healthy;
    if (routing === 'round-robin' && healthy.length > 1) {
      const cursor = advanceCursor ? this.rrCursor++ : this.rrCursor;
      const offset = cursor % healthy.length;
      orderedHealthy = [...healthy.slice(offset), ...healthy.slice(0, offset)];
    } else if (routing === 'least-used' && healthy.length > 1) {
      orderedHealthy = [...healthy].sort((a, b) => {
        const ra = this.getAccountRuntime(a.id);
        const rb = this.getAccountRuntime(b.id);
        const exhaustedA = ra.fiveHourRemaining !== undefined && ra.fiveHourRemaining <= 5;
        const exhaustedB = rb.fiveHourRemaining !== undefined && rb.fiveHourRemaining <= 5;
        if (exhaustedA !== exhaustedB) return exhaustedA ? 1 : -1;
        const weekA = ra.weeklyRemaining ?? ra.fiveHourRemaining ?? 50;
        const weekB = rb.weeklyRemaining ?? rb.fiveHourRemaining ?? 50;
        if (weekA !== weekB) return weekB - weekA;
        const fiveA = ra.fiveHourRemaining ?? 50;
        const fiveB = rb.fiveHourRemaining ?? 50;
        if (fiveA !== fiveB) return fiveB - fiveA;
        return 0;
      });
    } else if (routing === 'least-used-5h' && healthy.length > 1) {
      orderedHealthy = [...healthy].sort((a, b) => {
        const ra = this.getAccountRuntime(a.id);
        const rb = this.getAccountRuntime(b.id);
        const exhaustedA = ra.weeklyRemaining !== undefined && ra.weeklyRemaining <= 5;
        const exhaustedB = rb.weeklyRemaining !== undefined && rb.weeklyRemaining <= 5;
        if (exhaustedA !== exhaustedB) return exhaustedA ? 1 : -1;
        const fiveA = ra.fiveHourRemaining ?? ra.weeklyRemaining ?? 50;
        const fiveB = rb.fiveHourRemaining ?? rb.weeklyRemaining ?? 50;
        if (fiveA !== fiveB) return fiveB - fiveA;
        const weekA = ra.weeklyRemaining ?? 50;
        const weekB = rb.weeklyRemaining ?? 50;
        if (weekA !== weekB) return weekB - weekA;
        return 0;
      });
    }

    // Avoid routing to accounts whose cached 5h/weekly quota is already exhausted (<= 5% and not yet reset)
    // when non-exhausted healthy backups exist (applies to failover & round-robin as well as least-used).
    if (orderedHealthy.length > 1) {
      const nonExhausted = orderedHealthy.filter(a => !this.isAccountQuotaExhausted(a.id, now));
      if (nonExhausted.length > 0 && nonExhausted.length < orderedHealthy.length) {
        const exhausted = orderedHealthy.filter(a => this.isAccountQuotaExhausted(a.id, now));
        orderedHealthy = [...nonExhausted, ...exhausted];
      }
    }

    // Prioritize entitled accounts for tier-restricted models:
    // - Ultra-only models (e.g. gemini-4-carbon / mode 8) prefer Ultra accounts first.
    // - Paid Pro/Ultra models (mode 3 / mode 1) push known Free/unentitled accounts behind entitled ones
    //   so an expired Free account's 100% free quota never outranks healthy Pro/Ultra accounts.
    if (isUltraOnlyRobinModel(model) && orderedHealthy.length > 1) {
      const ultraHealthy = orderedHealthy.filter(a => this.isAccountUltra(a.id));
      if (ultraHealthy.length > 0 && ultraHealthy.length < orderedHealthy.length) {
        const otherHealthy = orderedHealthy.filter(a => !this.isAccountUltra(a.id));
        orderedHealthy = [...ultraHealthy, ...otherHealthy];
      }
    } else if (model && orderedHealthy.length > 1) {
      const qualified = orderedHealthy.filter(a => this.isAccountEntitledForModel(a.id, model) !== false);
      if (qualified.length > 0 && qualified.length < orderedHealthy.length) {
        const disqualified = orderedHealthy.filter(a => this.isAccountEntitledForModel(a.id, model) === false);
        orderedHealthy = [...qualified, ...disqualified];
      }
    }

    return [...orderedHealthy.map(a => a.id), ...cooled.map(c => c.acct.id)];
  }

  pickAccountOrder(routing: AccountRoutingMode, model?: string): string[] {
    return this.rankAccounts(routing, model, true);
  }

  // A number is a mode from this account's current catalog. null indicates an
  // unavailable model. An absent catalog leaves the route unknown.
  catalogDiagnostics() {
    return this.auth.listAccounts().map(({ id }, index) => {
      const cached = this.accountRuntime.get(id)?.userStatus;
      const record = this.directories.get(id);
      const plan=this.getAccountRuntime(id).plan;
      return { account: index + 1, plan:plan && /^(free|plus|pro|ultra)$/i.test(plan)?plan:undefined,
        updated: record?.updated, state: record?.failed ? 'failed'
        : !cached ? 'unknown' : cached.expiresAt <= Date.now() ? 'expired' : cached.value.modes.length ? 'fresh' : 'empty',
        modes: cached?.value.modes.map(m => ({ mode: m.modeCategory, entitled: m.entitled !== false,
          name: knownRobinModel(m.modelId) ? canonicalRobinModelId(m.modelId) : 'other' })) };
    });
  }

  async refreshDirectories(entry: LLMProviderEntry, host: Pick<ProviderHost, 'secret'>, ids: string[], force: boolean, signal?: AbortSignal) {
    const result = new Map<string,RobinUserStatus>();
    const todo = [...new Set(ids)];
    await Promise.all(Array.from({length: Math.min(3,todo.length)}, async () => {
      while (todo.length) {
        signal?.throwIfAborted();
        const id = todo.shift()!;
        const status = await this.queryUserStatus(entry,host,signal,force,id).catch(() => null);
        if (status) result.set(id,status);
      }
    }));
    signal?.throwIfAborted();
    return result;
  }

  effectiveModel(model: string, id: string): string {
    if (canonicalRobinModelId(model) !== 'gemini-4-hydrogen') return model;
    const cached = this.accountRuntime.get(id)?.userStatus;
    return cached && cached.expiresAt > Date.now()
      && !cached.value.modes.some(m => canonicalRobinModelId(m.modelId) === 'gemini-4-hydrogen')
      && typeof this.strictCatalogMode('gemini-helium',id) === 'number' ? 'gemini-helium' : model;
  }

  async selectCatalogAccounts(entry: LLMProviderEntry, host: Pick<ProviderHost,'secret'>, model: string, signal?: AbortSignal) {
    const ids = this.pickAccountOrder(configuration(entry).accountRouting, model).filter(id =>
      this.auth.listAccounts().some(a => a.id === id && a.termsStatus !== 'required')
      && !this.isAccountCoolingDown(id) && !this.getAccountRuntime(id).authInvalid);
    const live = await this.refreshDirectories(entry,host,ids,false,signal);
    const exact = ids.filter(id => live.has(id) && typeof this.strictCatalogMode(model,id) === 'number');
    if (exact.length) return exact;
    // Strict official sessions never migrate across model generations.
    const migrated = configuration(entry).robinIdleMinutes && configuration(entry).strictModelRouting
      ? []
      : ids.filter(id => live.has(id) && this.effectiveModel(model,id) !== model);
    if (migrated.length) return migrated;
    throw new GatewayError(409,'model selection',{detail:'No fresh authorized Robin model. Refresh the account catalogs.'});
  }

  strictCatalogMode(model: string, accountId: string): number | null | undefined {
    const runtime = this.accountRuntime.get(accountId);
    const now = Date.now();
    const status = runtime?.userStatus;
    const modelId = geminiModelId(model).toLowerCase();
    const canonicalRequested = canonicalRobinModelId(model);
    if (status && status.expiresAt > now && status.value.modes.length) {
      const modes = status.value.modes;
      const exact = modes.filter(mode => mode.modelId.toLowerCase() === modelId);
      const eligible = exact.length
        ? exact
        : modes.filter(mode => canonicalRobinModelId(mode.modelId) === canonicalRequested);
      const matched = eligible.find(mode => mode.entitled !== false);
      if (matched) return matched.modeCategory;
      return eligible.length || status.value.hasEntitlementPolicy ? null : undefined;
    }
    return undefined;
  }

  private isExplicitFreeRobinStatus(accountId: string, status: RobinUserStatus): boolean {
    const plan = this.accountRuntime.get(accountId)?.plan;
    if (plan && plan.expiresAt > Date.now() && plan.plan && !isFreePlan(plan.plan)) return false;
    const fromPolicy = inferRobinPlanFromPolicy(status.policy);
    if (fromPolicy) return isFreePlan(fromPolicy.plan, fromPolicy.userTier);
    if (!plan || (!plan.plan && !plan.userTier)) return false;
    if (plan.expiresAt !== undefined && plan.expiresAt <= Date.now()) return false;
    return isFreePlan(plan.plan, plan.userTier);
  }

  private modeCategoryEntitledForStatus(status: RobinUserStatus, model: string): number | null | undefined {
    const modelId = geminiModelId(model).toLowerCase();
    const canonical = canonicalRobinModelId(model);
    const modes = status.modes;
    const exact = modes.filter(mode => mode.modelId.toLowerCase() === modelId);
    const eligible = exact.length
      ? exact
      : modes.filter(mode => canonicalRobinModelId(mode.modelId) === canonical);
    const matched = eligible.find(mode => mode.entitled !== false);
    if (matched) return matched.modeCategory;
    return eligible.length || status.hasEntitlementPolicy ? null : undefined;
  }

  private isAccountQuotaDefinitelyExhausted(accountId: string, now = Date.now()): boolean {
    const rt = this.accountRuntime.get(accountId);
    const quota = rt?.quota;
    if (!quota || rt?.quotaError || quota.windows.length === 0) return false;
    return quota.windows.some(w => (w.id === 'fiveHour' || w.id === 'weekly')
      && w.remainingPercent === 0 && (w.exactUsedPercent ?? w.usedPercent) >= 100
      && !!w.resetsAt && Date.parse(w.resetsAt) > now);
  }

  private async refreshRobinDirectoryEvidence(
    entry: LLMProviderEntry,
    host: Pick<ProviderHost, 'secret'>,
    ids: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, RobinUserStatus>> {
    const found = new Map<string, RobinUserStatus>();
    const todo = [...ids];
    const worker = async () => {
      while (todo.length) {
        signal?.throwIfAborted();
        const id = todo.shift()!;
        try {
          const status = await this.queryUserStatus(entry, host, signal, false, id);
          if (status) found.set(id, status);
        } catch (error) {
          signal?.throwIfAborted();
          this.classifyRobinDirectoryError(id, error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, todo.length) }, () => worker()));
    signal?.throwIfAborted();
    return found;
  }

  private classifyRobinDirectoryError(accountId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const body = error instanceof GatewayError ? (error as unknown as { body?: unknown }).body : undefined;
    const detail = typeof body === 'string' && body && !message.includes(body) ? `${message} ${body}` : message;
    if (isRobinTermsError(detail)) {
      this.markAccountTermsRequired(accountId);
      return;
    }
    if (error instanceof GatewayError && error.status === 401 && isPermanentOAuthFailure(detail)) {
      this.markAccountAuthInvalid(accountId, detail);
    }
  }

  /**
   * Plans the official Robin account route before dispatch. Named entitlements always win.
   * Only explicit Free+Flash-Lite-only pools for hand-entered Helium/old Hydrogen, or an
   * explicitly exhausted eligible pool with `robinQuotaAutoFallback === true`, may plan
   * one Auto request. Strict routing never plans Auto and never migrates Hydrogen across
   * model generations.
   */
  async planOfficialRobinRoute(
    entry: LLMProviderEntry,
    host: Pick<ProviderHost, 'secret'>,
    routing: AccountRoutingMode,
    model: string,
    signal?: AbortSignal,
  ): Promise<RobinRoutePlan> {
    signal?.throwIfAborted();
    this.refreshBundledConfig();
    const config = configuration(entry);
    this.setProxyUrl(config.proxyUrl);
    const requestedModel = model.trim();
    const canonical = canonicalRobinModelId(requestedModel);
    const accounts = this.auth.listAccounts();
    const allIds = accounts.map(account => account.id);
    const orderedIds = this.pickAccountOrder(routing, requestedModel);

    if (!allIds.length) {
      throw new GatewayError(409, 'model selection', { detail: 'No fresh authorized Robin model. Refresh the account catalogs.' });
    }

    const strict = config.strictModelRouting === true;
    const accountById = new Map(accounts.map(account => [account.id, account]));
    const usable = (id: string): boolean => {
      const account = accountById.get(id);
      if (!account || account.termsStatus === 'required') return false;
      const rt = this.accountRuntime.get(id);
      if (this.activeAuthInvalid(id, rt, account.expiresAt)) return false;
      return !this.isAccountCoolingDown(id);
    };
    const selectOrdered = (ids: readonly string[]): string[] => {
      const wanted = new Set(ids);
      return orderedIds.filter(id => wanted.has(id) && usable(id));
    };

    if (canonical === 'gemini-auto') {
      const selected=selectOrdered(allIds);
      if (!selected.length) throw new GatewayError(503,'model selection',{detail:'No available Robin account for Auto.'});
      return {accounts:selected,requestedModel,effectiveModel:'gemini-auto'};
    }
    const evidence = await this.refreshRobinDirectoryEvidence(entry, host, allIds, signal);
    const allFresh = allIds.every(id => !!evidence.get(id)?.modes.length);
    let effectiveModel = requestedModel;
    let entitledIds = allIds.filter(id => {
      const status = evidence.get(id);
      return status !== undefined && typeof this.modeCategoryEntitledForStatus(status, requestedModel) === 'number';
    });

    if (!strict && !entitledIds.length && canonical === 'gemini-4-hydrogen') {
      entitledIds = allIds.filter(id => evidence.has(id) && this.effectiveModel(requestedModel,id) === 'gemini-helium');
      if (entitledIds.length) effectiveModel = 'gemini-helium';
    }
    if (entitledIds.length > 0) {
      const selected = selectOrdered(entitledIds).filter(id=>!this.isAccountQuotaDefinitelyExhausted(id));
      const allExhausted = entitledIds.every(id => this.isAccountQuotaDefinitelyExhausted(id));
      if (allExhausted && allFresh) {
        const candidates = selectOrdered(allIds).filter(id=>evidence.get(id)?.modes.some(m=>m.entitled!==false));
        if (!strict && config.robinQuotaAutoFallback === true && candidates.length) {
          return { accounts: candidates, requestedModel, effectiveModel: 'gemini-auto', autoReason: 'quota' };
        }
        throw new GatewayError(409,'model selection',{detail:'Matching Robin accounts have exhausted their quota. Auto fallback is unavailable.'});
      }
      if (selected.length > 0) {
        return { accounts: selected, requestedModel, effectiveModel };
      }
      throw new GatewayError(409, 'model selection', { detail: allFresh ? 'Matching accounts unavailable: check cooldown, quota or sign-in.' : 'Robin directory unavailable. Refresh the account catalogs.' });
    }

    const pureFreePool = allFresh && allIds.length > 0 && allIds.every(id => {
      const status = evidence.get(id)!;
      return this.isExplicitFreeRobinStatus(id, status)
        && status.modes.length > 0
        && status.modes.every(isFlashLiteRobinMode);
    });
    const freeAutoEligible = canonical === 'gemini-helium'
      || canonical === 'gemini-4-helium'
      || canonical === 'gemini-4-hydrogen';
    if (!strict && pureFreePool && freeAutoEligible) {
      const selected = selectOrdered(allIds);
      if (selected.length > 0) {
        return { accounts: selected, requestedModel, effectiveModel: 'gemini-auto', autoReason: 'free' };
      }
    }
    throw new GatewayError(409, 'model selection', { detail: !allFresh ? 'Robin directory unavailable. Refresh the account catalogs.'
      : strict && canonical==='gemini-4-hydrogen' ? 'Strict routing cannot migrate Hydrogen. Select Helium explicitly.'
      : knownRobinModel(model) ? 'No account lists this Robin model as available.' : 'Unknown Robin model. Refresh the account catalogs.' });
  }

  recordRobinAttempt(info: {
    accountId?: string;
    model?: string;
    completed?: boolean;
    delivered?: boolean;
    robinRouting?: RobinAttemptRouting;
  }): void {
    const r = info.robinRouting;
    if (!r) return;
    const preference = receiptModelLabel(r.requestedPreference)
      ?? receiptModelLabel(info.model)
      ?? receiptModelLabel(r.requestedModel)
      ?? 'unknown';
    const effective = receiptModelLabel(r.requestedModel) ?? preference;
    const reason = r.autoReason === 'free' || r.autoReason === 'quota' ? r.autoReason : undefined;
    const attribution = typeof r.attribution === 'string' && ROBIN_RECEIPT_ATTRIBUTION_RE.test(r.attribution)
      ? r.attribution
      : undefined;
    const requestedLevel = typeof r.requestedThinkingLevel === 'number' && Number.isFinite(r.requestedThinkingLevel)
      ? r.requestedThinkingLevel
      : undefined;
    const resolvedLevel = typeof r.resolvedThinkingLevel === 'number' && Number.isFinite(r.resolvedThinkingLevel)
      ? r.resolvedThinkingLevel
      : undefined;
    const verification = r.verification === 'confirmed' || r.verification === 'unconfirmed' || r.verification === 'different'
      ? r.verification
      : 'unconfirmed';
    this.lastRouteReceipt = {
      preference,
      effective,
      ...(reason ? { reason } : {}),
      ...(attribution ? { attribution } : {}),
      ...(requestedLevel !== undefined ? { requestedLevel } : {}),
      ...(resolvedLevel !== undefined ? { resolvedLevel } : {}),
      verification,
      completed: r.upstreamCompletion ?? info.completed === true,
      delivered: info.delivered === undefined ? info.completed === true : info.delivered === true,
    };
  }

  getLastRouteReceipt(): RobinLastRouteReceipt | undefined {
    return this.lastRouteReceipt ? { ...this.lastRouteReceipt } : undefined;
  }

  rememberAcceptedRoute(model: string, accountId: string, changed: boolean, confirmedMatch = false): void {
    const key = geminiModelId(model).toLowerCase();
    const route = this.deliveredRoutes.get(key) ?? { lastAccount: accountId, lastChanged: false, changedUntil: new Map<string, number>() };
    // An idle interval must not consume the next request's preference. Unknown output on
    // the same account cannot prove recovery. Older accounts remain eligible for a timed recheck.
    route.lastChanged = changed || (!confirmedMatch && route.lastAccount === accountId && route.lastChanged);
    route.lastAccount = accountId;
    if (changed) route.changedUntil.set(accountId, Date.now() + ROBIN_DOWNGRADE_COOLDOWN_MS);
    else if (confirmedMatch) route.changedUntil.delete(accountId);
    this.deliveredRoutes.set(key, route);
    if (this.deliveredRoutes.size > 32) this.deliveredRoutes.delete(this.deliveredRoutes.keys().next().value!);
  }

  async pickStrictRobinAccounts(
    entry: LLMProviderEntry, host: Pick<ProviderHost, 'secret'>,
    routing: AccountRoutingMode, model: string, signal?: AbortSignal,
  ): Promise<string[]> {
    signal?.throwIfAborted();
    if (canonicalRobinModelId(model) === 'gemini-auto') {
      const ordered = this.rankAccounts(routing, model, true);
      if (!ordered.length) {
        throw new GatewayError(503, 'model selection', { detail: 'No available Robin account for this request' });
      }
      return ordered;
    }
    let ordered = this.rankAccounts(routing, model, true);
    const accepting = entry.options?.acceptRoutedOutput === true;
    const last = accepting ? this.deliveredRoutes.get(geminiModelId(model).toLowerCase()) : undefined;
    const deferred = (id: string) => (last?.lastAccount === id && last.lastChanged) || (last?.changedUntil.get(id) ?? 0) > Date.now();
    if (accepting) {
      const accounts = this.auth.listAccounts();
      ordered = ordered.filter(id => {
        const account = accounts.find(a => a.id === id);
        const runtime = this.getAccountRuntime(id);
        const probe = this.selectionProbes.get(id);
        if (probe?.denied && Date.now() - probe.at < ROBIN_SELECTION_RECHECK_MS) return false;
        return account && account.termsStatus !== 'required' && !runtime.authInvalid && !runtime.cooldownUntil;
      });
      if (!ordered.length) throw new GatewayError(503, 'model selection', { detail: 'No available Robin account for this request' });
      const preferred = ordered.filter(id => !deferred(id));
      const deferredAccounts = ordered.filter(deferred);
      ordered = last && deferredAccounts.includes(last.lastAccount)
        ? [...preferred, last.lastAccount, ...deferredAccounts.filter(id => id !== last.lastAccount)]
        : [...preferred, ...deferredAccounts];
    }
    const confirmed = ordered.filter(id =>
      this.accountRuntime.get(id)?.userStatus?.value.hasEntitlementPolicy === true
      && typeof this.strictCatalogMode(model, id) === 'number',
    );
    if (confirmed.some(id => !this.isAccountCoolingDown(id) && !deferred(id))) return confirmed;
    const unknown = ordered.filter(id => !confirmed.includes(id) && this.strictCatalogMode(model, id) !== null);
    const candidate = unknown.find(id => !this.isAccountCoolingDown(id) && !deferred(id)) ?? (confirmed.length ? undefined : unknown[0]);
    if (candidate) {
      let probe = this.selectionProbes.get(candidate);
      if (!probe || Date.now() - probe.at >= ROBIN_SELECTION_RECHECK_MS) {
        const deadline = AbortSignal.timeout(ROBIN_SELECTION_STATUS_TIMEOUT_MS);
        const promise = this.queryUserStatus(entry, host, deadline, false, candidate).then(() => {}, error => {
          if (error instanceof GatewayError && (error.status === 401 || error.status === 403 || (accepting && error.status === 429))) throw error;
          // Directory transport failure leaves known fixed models available.
        });
        probe = { at: Date.now(), promise };
        this.selectionProbes.set(candidate, probe);
      }
      // OAuth token refresh and a concurrent caller may outlive this selection.
      // Bound this caller's wait without cancelling a probe shared by other requests.
      const timeLimit = AbortSignal.timeout(ROBIN_SELECTION_STATUS_TIMEOUT_MS);
      const waiter = signal ? AbortSignal.any([timeLimit, signal]) : timeLimit;
      const { promise: stopped, resolve } = Promise.withResolvers<void>();
      const wake = () => resolve();
      waiter.addEventListener('abort', wake, { once: true });
      try {
        await Promise.race([probe.promise, stopped]);
      } catch (error) {
        signal?.throwIfAborted();
        if (!accepting || !(error instanceof GatewayError) || ![401, 403, 429].includes(error.status)) throw error;
        probe.denied = true;
        // The probe belongs to this backup. Its denial must not invalidate a usable previous account.
        const previous = last && ordered.includes(last.lastAccount) ? last.lastAccount : undefined;
        const alternative = confirmed.find(id => id !== candidate)
          ?? (knownRobinModel(model)
            ? (previous !== candidate ? previous : undefined) ?? ordered.find(id => id !== candidate)
            : undefined);
        if (!alternative || this.isAccountCoolingDown(alternative) || this.getAccountRuntime(alternative).authInvalid) throw error;
        return [alternative];
      } finally {
        waiter.removeEventListener('abort', wake);
      }
      signal?.throwIfAborted();
      const mode = this.strictCatalogMode(model, candidate);
      if (typeof mode === 'number' || (mode === undefined && knownRobinModel(model))) {
        return [candidate, ...confirmed];
      }
    }
    if (confirmed.length) return confirmed;
    if (accepting && knownRobinModel(model)) {
      // The standard fixed wire mode lets the upstream authorize and route the request.
      // A catalog preference alone must not strand the last operational account.
      const fallback = last && ordered.includes(last.lastAccount) ? last.lastAccount : ordered[0];
      return [fallback];
    }
    throw new GatewayError(400, 'model selection', { detail: 'No suitable Robin route has been confirmed for the requested model on the checked accounts' });
  }

  resolveEffectiveAccountId(
    routing: AccountRoutingMode,
    model?: string,
    preferredAccountId?: string,
  ): string | undefined {
    const accounts = this.auth.listAccounts();
    if (preferredAccountId && accounts.some(a => a.id === preferredAccountId)) {
      return preferredAccountId;
    }
    return this.rankAccounts(routing, model, false)[0] ?? this.auth.primaryAccountId();
  }

  isAccountCoolingDown(accountId: string): boolean {
    return Boolean(this.activeCooldown(this.accountRuntime.get(accountId)));
  }

  recordRouting(
    observation: RobinRoutingObservation,
    accountId?: string,
    applyCooldown = true,
    confirmedChange?: boolean,
  ): void {
    const key = geminiModelId(observation.requestedModel).toLowerCase();
    this.observedRouting.set(key, {
      ...observation,
      ...(confirmedChange !== undefined ? { confirmedChange } : {}),
      ...(accountId ? { accountId } : {}),
    });
    if (this.observedRouting.size > 32) {
      const oldest = this.observedRouting.keys().next().value;
      if (oldest !== undefined) this.observedRouting.delete(oldest);
    }
    const thinkingClampOnly = isRobinThinkingClampOnly(observation);
    const isQuotaDowngrade = observation.downgradeReason !== undefined
      && ROBIN_QUOTA_DOWNGRADE_REASONS.has(observation.downgradeReason);
    const mismatchDetail = thinkingClampOnly
      ? null
      : (detectRobinRoutingMismatch(observation)
        ?? (isQuotaDowngrade
          ? `code ${observation.downgradeReason}`
          : null));
    if (applyCooldown && accountId && mismatchDetail && this.auth.listAccounts().length > 1) {
      this.recordAccountDowngradeCooldown(accountId, mismatchDetail, isQuotaDowngrade);
    }
  }

  getObservedRouting(model: string): RecordedRobinRouting | undefined {
    return this.observedRouting.get(geminiModelId(model).toLowerCase());
  }

  describeAccount(accountId: string | undefined): string | undefined {
    if (!accountId) return undefined;
    const acct = this.auth.listAccounts({ revealEmail: !this.emailsMasked }).find(a => a.id === accountId);
    if (acct?.email) return acct.email;
    return accountId.replace(/^acct_/, '').slice(0, 6);
  }

  getCachedAccountInfo(accountId?: string): { plan?: string; userTier?: string; userStatus?: RobinUserStatus } {
    const resolvedId = accountId ?? this.auth.primaryAccountId();
    const primaryRt = resolvedId ? this.accountRuntime.get(resolvedId) : undefined;
    let userStatus = primaryRt?.userStatus && primaryRt.userStatus.expiresAt > Date.now() ? primaryRt.userStatus.value : undefined;
    let plan = primaryRt?.plan?.plan;
    let userTier = primaryRt?.plan?.userTier;
    if (!plan && resolvedId && this.isAccountUltra(resolvedId)) {
      plan = 'Ultra';
      userTier ??= 'TIER2';
    }
    if (!accountId && (!userStatus || !plan)) {
      for (const rt of this.accountRuntime.values()) {
        if (!plan && rt.plan?.plan) plan = rt.plan.plan;
        if (!userTier && rt.plan?.userTier) userTier = rt.plan.userTier;
      }
    }
    return {
      ...(plan ? { plan } : {}),
      ...(userTier ? { userTier } : {}),
      ...(userStatus ? { userStatus } : {}),
    };
  }

  resolveDiscoveredModeCategory(model: string, accountId?: string, strict = false, accepting = false): number | undefined {
    if (canonicalRobinModelId(model) === 'gemini-auto') return undefined;
    const id = geminiModelId(model).toLowerCase();
    const resolvedId = accountId ?? this.auth.primaryAccountId();
    if (strict) {
      if (!resolvedId) return undefined;
      const mode = this.strictCatalogMode(model, resolvedId);
      if (mode === null && accepting && knownRobinModel(model)) return undefined;
      if (mode === null) throw new GatewayError(400, 'model selection', { detail: 'Requested model unavailable on the selected Robin account' });
      return mode;
    }
    return resolvedId ? this.strictCatalogMode(this.effectiveModel(id,resolvedId),resolvedId) ?? undefined : undefined;
  }

  async queryUserStatus(
    entry: LLMProviderEntry,
    host: Pick<ProviderHost, 'secret'>,
    signal?: AbortSignal,
    force = false,
    accountId?: string,
  ): Promise<RobinUserStatus | null> {
    this.refreshBundledConfig();
    const config = configuration(entry);
    this.setProxyUrl(config.proxyUrl);
    if (config.protocol !== 'robin') return null;
    if (!this.authEnabled(entry)) return null;
    const resolvedId = accountId ?? this.auth.primaryAccountId();
    if (!resolvedId) return null;
    const rt = this.ensureRuntime(resolvedId);
    const now = Date.now();
    const scope = JSON.stringify([config.baseUrl, config.proxyUrl, config.oauthProfile]);
    const previous = this.directories.get(resolvedId);
    if (previous && previous.scope !== scope) rt.userStatus = undefined;
    signal?.throwIfAborted();
    if (previous?.scope === scope && previous.request) return waitForDirectory(previous.request,signal);
    if (!force && rt.userStatus && rt.userStatus.expiresAt > now) {
      return rt.userStatus.value;
    }
    const record = { scope, updated: previous?.scope === scope ? previous.updated : undefined, failed: false,
      request: undefined as Promise<RobinUserStatus | null> | undefined };
    this.directories.set(resolvedId, record);
    const deadline=AbortSignal.timeout(12_000);
    const load = async (): Promise<RobinUserStatus | null> => {
    const baseHeaders = resolveHeaders(entry, host, false);
    const h2Connector = createHttp2Connector(config.proxyUrl);
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = new Headers(baseHeaders);
      const token = await this.auth.accessTokenFor(resolvedId, attempt === 1);
      deadline.throwIfAborted();
      headers.set(config.authHeader ?? 'Authorization', `${config.authPrefix ?? 'Bearer '}${token}`);
      try {
        const status = await queryRobinUserStatus({
          baseUrl: config.baseUrl,
          headers,
          signal:deadline,
          connectHttp2: h2Connector,
        });
        deadline.throwIfAborted();
        if (this.directories.get(resolvedId) !== record || this.accountRuntime.get(resolvedId) !== rt) return null;
        record.updated = Date.now();
        rt.userStatus = { value: status, expiresAt: Date.now() + ROBIN_STATUS_TTL_MS };
        if (!rt.plan?.plan) {
          const inferred = inferRobinPlanFromPolicy(status.policy);
          if (inferred) rt.plan = { ...inferred, expiresAt: Date.now() + ROBIN_STATUS_TTL_MS };
        }
        return status;
      } catch (error) {
        if (error instanceof GatewayError && error.status === 401 && attempt === 0 && !deadline.aborted) {
          continue;
        }
        throw error;
      }
    }
    return null;
    };
    record.request = waitForDirectory(load(),deadline).catch(error => {
      record.failed = true;
      if (this.directories.get(resolvedId) === record && rt.userStatus) rt.userStatus.expiresAt = 0;
      throw error;
    }).finally(() => { record.request = undefined; });
    return waitForDirectory(record.request,signal);
  }

  async queryQuota(
    entry: LLMProviderEntry,
    host: Pick<ProviderHost, 'secret'>,
    signal?: AbortSignal,
    targetAccountId?: string,
  ): Promise<QuotaSnapshot> {
    this.refreshBundledConfig();
    const config = configuration(entry);
    this.setProxyUrl(config.proxyUrl);
    const useOAuth = this.authEnabled(entry);
    const headers = resolveHeaders(entry, host, false, this.oauthDir);

    if (!useOAuth) {
      const snapshot = await queryGatewayQuota({
        baseUrl: config.baseUrl,
        protocol: config.protocol,
        quotaEndpoint: config.quotaEndpoint,
        headers,
        authHeader: config.authHeader,
        authPrefix: config.authPrefix,
        ...(config.proxyUrl ? { proxyUrl: config.proxyUrl } : {}),
      }, signal);
      if (snapshot.plan || snapshot.userTier) {
        this.ensureRuntime('__default__').plan = {
          plan: snapshot.plan,
          userTier: snapshot.userTier,
          expiresAt: Date.now() + ROBIN_STATUS_TTL_MS,
        };
      }
      this.lastNonOAuthQuota = {
        key: `${config.protocol}|${config.baseUrl}|${config.quotaEndpoint ?? ''}`,
        snapshot,
      };
      this.emitQuotaSnapshot(undefined, snapshot);
      return { ...snapshot, quotaBarMode: this.quotaBarMode };
    }

    const orderedAccounts = config.accountRouting === 'failover'
      ? orderPrimaryFirst(this.auth.listAccounts({ revealEmail: !this.emailsMasked }))
      : this.auth.listAccounts({ revealEmail: !this.emailsMasked });
    if (orderedAccounts.length === 0) {
      return {
        supported: true,
        authRequired: true,
        windows: [],
        fetchedAt: new Date().toISOString(),
        totalAccounts: 0,
        emailsMasked: this.emailsMasked,
        quotaBarMode: this.quotaBarMode,
        accountRouting: config.accountRouting,
        accountOptions: [],
        accounts: [],
        note: '完成上方浏览器 OAuth 认证后，将自动查询额度。',
      };
    }

    const accountOptions: AccountQuotaOption[] = orderedAccounts.map(acct => ({
      id: acct.id,
      ...(acct.email ? { email: acct.email } : {}),
      isPrimary: acct.isPrimary,
    }));

    const wantsSingle = Boolean(targetAccountId && targetAccountId !== 'all');
    const targets = wantsSingle
      ? orderedAccounts.filter(acct => acct.id === targetAccountId)
      : orderedAccounts;
    if (wantsSingle && targets.length === 0) {
      throw new Error('Selected OAuth account does not exist');
    }

    const results = await mapLimit(targets, 3, async (acct): Promise<AccountQuotaSnapshot> => {
      const rt = this.ensureRuntime(acct.id);
      const invalid = this.activeAuthInvalid(acct.id, rt, acct.expiresAt);
      if (invalid && !wantsSingle) {
        return {
          accountId: acct.id,
          ...(acct.email ? { email: acct.email } : {}),
          isPrimary: acct.isPrimary,
          ...(rt.plan?.plan ? { plan: rt.plan.plan } : {}),
          ...(rt.plan?.userTier ? { userTier: rt.plan.userTier } : {}),
          windows: [],
          fetchedAt: new Date().toISOString(),
          error: invalid.reason,
        };
      }
      try {
        const snap = await queryGatewayQuota({
          baseUrl: config.baseUrl,
          protocol: config.protocol,
          quotaEndpoint: config.quotaEndpoint,
          headers,
          auth: { accessToken: force => this.auth.accessTokenFor(acct.id, force) },
          authHeader: config.authHeader,
          authPrefix: config.authPrefix,
          ...(config.proxyUrl ? { proxyUrl: config.proxyUrl } : {}),
        }, signal);
        rt.quota = snap;
        rt.quotaError = undefined;
        rt.authInvalid = undefined;
        this.emitQuotaSnapshot(acct.id, snap);
        if (snap.plan || snap.userTier) {
          rt.plan = {
            plan: snap.plan,
            userTier: snap.userTier,
            expiresAt: Date.now() + ROBIN_STATUS_TTL_MS,
          };
        }
        // If this account is currently cooling down from a quota downgrade and the refreshed
        // snapshot confirms 5h/weekly exhaustion (<= 5%), align cooldown to resetsAt (up to 60m)
        // immediately so we stop re-probing an exhausted account every 5 minutes.
        if (orderedAccounts.length > 1 && rt.lastDowngradeIsQuota && this.activeCooldown(rt)) {
          const now = Date.now();
          const quotaResetMs = this.computeQuotaResetCooldownMs(rt, now);
          if (quotaResetMs !== undefined) {
            rt.cooldownUntil = Math.max(rt.cooldownUntil ?? 0, now + quotaResetMs);
          }
        }
        const cd = this.activeCooldown(rt);
        return {
          accountId: acct.id,
          ...(acct.email ? { email: acct.email } : {}),
          isPrimary: acct.isPrimary,
          ...(snap.plan ? { plan: snap.plan } : {}),
          ...(snap.userTier ? { userTier: snap.userTier } : {}),
          windows: snap.windows,
          ...(snap.creditsRemaining !== undefined ? { creditsRemaining: snap.creditsRemaining } : {}),
          ...(snap.useOverageAiCredits !== undefined ? { useOverageAiCredits: snap.useOverageAiCredits } : {}),
          ...(cd ? { cooldownUntil: cd.until, ...(cd.reason ? { cooldownReason: cd.reason } : {}) } : {}),
          fetchedAt: snap.fetchedAt,
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        const msg = error instanceof Error ? error.message : String(error);
        if (isPermanentOAuthFailure(msg)) {
          this.markAccountAuthInvalid(acct.id, msg);
        } else {
          rt.quotaError = msg;
        }
        if (isRobinTermsError(msg)) {
          this.markAccountTermsRequired(acct.id);
        }
        const cd = this.activeCooldown(rt);
        return {
          accountId: acct.id,
          ...(acct.email ? { email: acct.email } : {}),
          isPrimary: acct.isPrimary,
          ...(rt.plan?.plan ? { plan: rt.plan.plan } : {}),
          ...(rt.plan?.userTier ? { userTier: rt.plan.userTier } : {}),
          windows: [],
          ...(cd ? { cooldownUntil: cd.until, ...(cd.reason ? { cooldownReason: cd.reason } : {}) } : {}),
          fetchedAt: new Date().toISOString(),
          error: msg,
        };
      }
    });

    // Preserve single-account error throwing semantics for callers & gateway test.
    if (orderedAccounts.length === 1 && results.length === 1 && results[0].error) {
      throw new Error(results[0].error);
    }

    const head = results.find(r => r.isPrimary && !r.error) ?? results.find(r => !r.error) ?? results[0];
    return {
      supported: true,
      ...(head.plan ? { plan: head.plan } : {}),
      ...(head.userTier ? { userTier: head.userTier } : {}),
      windows: head.windows,
      ...(head.creditsRemaining !== undefined ? { creditsRemaining: head.creditsRemaining } : {}),
      ...(head.useOverageAiCredits !== undefined ? { useOverageAiCredits: head.useOverageAiCredits } : {}),
      fetchedAt: head.fetchedAt,
      selectedAccountId: wantsSingle ? targetAccountId : 'all',
      totalAccounts: orderedAccounts.length,
      emailsMasked: this.emailsMasked,
      quotaBarMode: this.quotaBarMode,
      accountRouting: config.accountRouting,
      accountOptions,
      accounts: results,
    };
  }

  cachedQuotaSnapshot(
    entry: LLMProviderEntry,
    targetAccountId?: string,
  ): QuotaSnapshot | null {
    const config = configuration(entry);
    const useOAuth = this.authEnabled(entry);
    if (!useOAuth) {
      const cacheKey = `${config.protocol}|${config.baseUrl}|${config.quotaEndpoint ?? ''}`;
      if (!this.lastNonOAuthQuota || this.lastNonOAuthQuota.key !== cacheKey) return null;
      return { ...this.lastNonOAuthQuota.snapshot, quotaBarMode: this.quotaBarMode };
    }

    const orderedAccounts = config.accountRouting === 'failover'
      ? orderPrimaryFirst(this.auth.listAccounts({ revealEmail: !this.emailsMasked }))
      : this.auth.listAccounts({ revealEmail: !this.emailsMasked });
    if (orderedAccounts.length === 0) return null;

    const accountOptions: AccountQuotaOption[] = orderedAccounts.map(acct => ({
      id: acct.id,
      ...(acct.email ? { email: acct.email } : {}),
      isPrimary: acct.isPrimary,
    }));

    const wantsSingle = Boolean(targetAccountId && targetAccountId !== 'all');
    const targets = wantsSingle
      ? orderedAccounts.filter(acct => acct.id === targetAccountId)
      : orderedAccounts;
    if (targets.length === 0) return null;

    const results: AccountQuotaSnapshot[] = [];
    for (const acct of targets) {
      const rt = this.accountRuntime.get(acct.id);
      const invalid = this.activeAuthInvalid(acct.id, rt, acct.expiresAt);
      if (invalid && !wantsSingle) {
        results.push({
          accountId: acct.id,
          ...(acct.email ? { email: acct.email } : {}),
          isPrimary: acct.isPrimary,
          ...(rt?.plan?.plan ? { plan: rt.plan.plan } : {}),
          ...(rt?.plan?.userTier ? { userTier: rt.plan.userTier } : {}),
          windows: [],
          fetchedAt: new Date(invalid.since).toISOString(),
          error: invalid.reason,
        });
        continue;
      }
      const snap = rt?.quota;
      if (!snap) continue;
      const cd = this.activeCooldown(rt);
      results.push({
        accountId: acct.id,
        ...(acct.email ? { email: acct.email } : {}),
        isPrimary: acct.isPrimary,
        ...(snap.plan ? { plan: snap.plan } : {}),
        ...(snap.userTier ? { userTier: snap.userTier } : {}),
        windows: snap.windows,
        ...(snap.creditsRemaining !== undefined ? { creditsRemaining: snap.creditsRemaining } : {}),
        ...(snap.useOverageAiCredits !== undefined ? { useOverageAiCredits: snap.useOverageAiCredits } : {}),
        ...(cd ? { cooldownUntil: cd.until, ...(cd.reason ? { cooldownReason: cd.reason } : {}) } : {}),
        fetchedAt: snap.fetchedAt,
      });
    }
    if (results.length === 0) return null;

    const head = results.find(r => r.isPrimary && !r.error) ?? results.find(r => !r.error) ?? results[0];
    return {
      supported: true,
      ...(head.plan ? { plan: head.plan } : {}),
      ...(head.userTier ? { userTier: head.userTier } : {}),
      windows: head.windows,
      ...(head.creditsRemaining !== undefined ? { creditsRemaining: head.creditsRemaining } : {}),
      ...(head.useOverageAiCredits !== undefined ? { useOverageAiCredits: head.useOverageAiCredits } : {}),
      fetchedAt: head.fetchedAt,
      selectedAccountId: wantsSingle ? targetAccountId : 'all',
      totalAccounts: orderedAccounts.length,
      emailsMasked: this.emailsMasked,
      quotaBarMode: this.quotaBarMode,
      accountRouting: config.accountRouting,
      accountOptions,
      accounts: results,
    };
  }

  async acceptTerms(
    entry: LLMProviderEntry,
    host: Pick<ProviderHost, 'secret'>,
    language = 'en',
    signal?: AbortSignal,
    accountId?: string,
  ): Promise<RobinTermsResult> {
    this.refreshBundledConfig();
    const config = configuration(entry);
    this.setProxyUrl(config.proxyUrl);
    if (config.protocol !== 'robin') {
      throw new Error('仅 Robin 协议需要确认 Gemini 桌面服务条款。');
    }
    const resolvedId = accountId ?? this.auth.primaryAccountId();
    if (!this.authEnabled(entry) || !resolvedId) {
      throw new Error('请先完成浏览器 OAuth 认证后再确认服务条款。');
    }
    const baseHeaders = resolveHeaders(entry, host, false);
    const h2Connector = createHttp2Connector(config.proxyUrl);
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = new Headers(baseHeaders);
      const token = await this.auth.accessTokenFor(resolvedId, attempt === 1);
      headers.set(config.authHeader ?? 'Authorization', `${config.authPrefix ?? 'Bearer '}${token}`);
      try {
        const result = await acceptRobinTermsOfService({
          baseUrl: config.baseUrl,
          headers,
          language,
          signal,
          connectHttp2: h2Connector,
        });
        this.markAccountTermsAccepted(resolvedId, { version: result.version, acceptedAt: result.acceptedAt });
        this.clearAccountCooldown(resolvedId);
        this.ensureRuntime(resolvedId).quotaError = undefined;
        return result;
      } catch (error) {
        if (error instanceof GatewayError && error.status === 401 && attempt === 0 && !signal?.aborted) {
          continue;
        }
        throw error;
      }
    }
    throw new GatewayError(401, 'terms accept');
  }
}
