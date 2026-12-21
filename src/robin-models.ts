import type { ListedModel } from 'cortico/providers/base.ts';
import { geminiModelId, type ModelMetadata } from './catalog.ts';
import {
  resolveRobinMode,
  type RobinModeOption,
  type RobinRoutingObservation,
  type RobinUserStatus,
} from './robin-grpc.ts';
import {
  inferRobinPlanFromPolicy,
  isFreePlan,
  isPlusPlan,
  robinTierContextHint,
  type RobinTierContextHint,
} from './robin-tier.ts';

export { inferRobinPlanFromPolicy, robinTierContextHint, type RobinTierContextHint };

export const ROBIN_PRO_MODEL_ID = 'gemini-robin-pro';
export const ROBIN_FAST_MODEL_ID = 'gemini-robin-fast';
export const ROBIN_FLASH_LITE_MODEL_ID = 'gemini-robin-flash-lite';

export interface RobinRouteSummary {
  plan?: string;
  userTier?: string;
  policy?: string;
  requestedModeCategory?: number;
  requestedThinkingLevel?: number;
  officialEntitled?: boolean;
  officialLabel?: string;
  /** Mode categories explicitly entitled in the active account's live `GetUserStatus`. */
  officialModeCategories?: number[];
  ultraOnly?: boolean;
  contextHint?: RobinTierContextHint;
  lastAttribution?: string;
  lastObservedAt?: string;
  lastAccount?: string;
  lastResolvedModeCategory?: number;
  lastResolvedThinkingLevel?: number;
  lastThoughtChars?: number;
  lastDowngradeReason?: number;
  lastFallback?: number;
  /** Objective indicator that observed upstream routing/attribution differed from the requested model/mode. */
  routeMismatch?: boolean;
  acceptRoutedOutput?: boolean;
  /** Concise detail describing the observed routing difference, when any. */
  routeMismatchDetail?: string;
  /** Compatibility alias mirroring `routeMismatch`. */
  downgraded?: boolean;
}

export interface BuildRobinListedModelsOptions {
  includeAuto?: boolean;
  userStatus?: RobinUserStatus | null;
  /** Additional live `GetUserStatus` snapshots from other accounts in the pool. */
  poolStatuses?: readonly (RobinUserStatus | null | undefined)[];
  plan?: string;
  userTier?: string;
  poolPlans?: readonly string[];
  configuredModel?: string;
  resolveMeta: (id: string) => ModelMetadata | undefined;
  observedRouting?: (id: string) => RobinRoutingObservation | undefined;
}

export function isUltraPlan(plan?: string, userTier?: string): boolean {
  const tier = userTier?.trim().toUpperCase();
  return tier === 'TIER2' || tier === 'TIER_NEON' || tier === 'TIER_ULTRA'
    || plan?.trim().toLowerCase() === 'ultra';
}

export function planTierRank(plan?: string, userTier?: string): number {
  if (isUltraPlan(plan, userTier)) return 4;
  const tier = userTier?.trim().toUpperCase();
  const p = plan?.trim().toLowerCase();
  if (tier === 'TIER1' || tier === 'TIER_PRO' || tier === 'TIER_PREMIUM' || p === 'pro') return 3;
  if (isPlusPlan(plan, userTier)) return 2;
  if (isFreePlan(plan, userTier)) return 1;
  return p ? 1 : 0;
}

export function isUltraOnlyRobinModel(modelOrName?: string, modeCategory?: number): boolean {
  if (modeCategory === 8) return true;
  if (!modelOrName) return false;
  return /\bcarbon\b/i.test(modelOrName);
}

export interface RobinDowngradeCheckInput {
  requestedModel: string;
  requestedModeCategory?: number;
  resolvedModeCategory?: number;
  fallback?: number;
  downgradeReason?: number;
  attribution?: string;
}

function detectRobinAttributionMismatch(input: RobinDowngradeCheckInput): string | null {
  if (input.requestedModeCategory === undefined || !input.attribution) return null;
  const attr = input.attribution.toLowerCase();
  const model = geminiModelId(input.requestedModel).toLowerCase();
  if (
    input.requestedModeCategory !== 6
    && !model.includes('flash-lite')
    && attr.includes('auto model selection')
  ) {
    return `mode ${input.requestedModeCategory} -> ${input.attribution}`;
  }
  if (input.requestedModeCategory === 8 || model.includes('carbon')) {
    if (
      !attr.includes('carbon')
      && (attr.includes('neon') || attr.includes('hydrogen') || attr.includes('flash') || attr.includes('3.1 pro') || attr.includes('2.5'))
    ) {
      return `mode 8 -> ${input.attribution}`;
    }
  }
  if (input.requestedModeCategory === 3 && (model.includes('neon') || model === ROBIN_PRO_MODEL_ID || model.includes('argon'))) {
    if (attr.includes('3.1 pro') || attr.includes('2.5') || attr.includes('flash-lite') || attr.includes('flash') || attr.includes('hydrogen')) {
      return `mode 3 -> ${input.attribution}`;
    }
  }
  if (input.requestedModeCategory === 1 && (model.includes('hydrogen') || model === ROBIN_FAST_MODEL_ID)) {
    if (attr.includes('flash-lite') || attr.includes('2.5')) {
      return `mode 1 -> ${input.attribution}`;
    }
  }
  return null;
}

/**
 * Returns true when `downgradeReason=8` only clamped thinking depth on the exact same
 * requested model tier (`resolvedModeCategory === requestedModeCategory`, no `fallback=1`,
 * and attribution does not indicate a lower model tier).
 */
export function isRobinThinkingClampOnly(input: RobinDowngradeCheckInput): boolean {
  return input.downgradeReason === 8
    && input.fallback !== 1
    && input.requestedModeCategory !== undefined
    && input.resolvedModeCategory !== undefined
    && input.resolvedModeCategory === input.requestedModeCategory
    && detectRobinAttributionMismatch(input) === null;
}

/**
 * Detects an objective difference between the requested Robin model/mode and what the
 * backend reported (`fallback`, `downgradeReason`, `resolvedModeCategory`, or attribution
 * naming a different model series). Note: `mode 6` (`3.5 Flash-Lite`) normally reports
 * `"Used auto model selection"` with `resolvedModeCategory=6` and is not a mismatch,
 * and same-tier thinking-depth clamps (`downgradeReason=8` on the requested mode) are
 * treated as thinking clamps rather than model-tier mismatches.
 */
export function detectRobinRoutingMismatch(input: RobinDowngradeCheckInput): string | null {
  if (input.fallback === 1) {
    return `fallback=1${input.attribution ? ` (${input.attribution})` : ''}`;
  }
  if (isRobinThinkingClampOnly(input)) {
    return null;
  }
  if (input.downgradeReason !== undefined && input.downgradeReason > 0) {
    return `downgradeReason=${input.downgradeReason}${input.attribution ? ` (${input.attribution})` : ''}`;
  }
  if (
    input.requestedModeCategory !== undefined
    && input.resolvedModeCategory !== undefined
    && input.resolvedModeCategory !== input.requestedModeCategory
  ) {
    return `mode ${input.requestedModeCategory} -> ${input.resolvedModeCategory}${input.attribution ? ` (${input.attribution})` : ''}`;
  }
  return detectRobinAttributionMismatch(input);
}

const ROBIN_CANONICAL_MODEL_ALIASES: Readonly<Record<string, string>> = {
  'gemini-neon': 'gemini-4-neon',
  'gemini-carbon': 'gemini-4-carbon',
  'gemini-hydrogen': 'gemini-4-hydrogen',
  'gemini-4-helium': 'gemini-helium',
  'gemini-robin-pro': 'gemini-4-neon',
  'gemini-robin-fast': 'gemini-4-hydrogen',
  'gemini-robin-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-flash-lite': 'gemini-3.5-flash-lite',
};

export function canonicalRobinModelId(model: string): string {
  const id = geminiModelId(model).trim().toLowerCase();
  return ROBIN_CANONICAL_MODEL_ALIASES[id] ?? id;
}

// These aliases have an explicit mapping in resolveRobinMode. Other model IDs must
// come from the upstream catalog before strict routing can encode them.
export function knownRobinModel(model: string): boolean {
  return /^gemini-(?:helium|4-(?:carbon|neon|hydrogen|argon)|3\.5-flash-lite)$/i.test(canonicalRobinModelId(model));
}

export function checkStrictRobinRoute(input: RobinDowngradeCheckInput): 'confirmed' | 'unconfirmed' | 'different' {
  const requested = input.requestedModeCategory;
  const resolved = input.resolvedModeCategory;
  const attr = input.attribution?.trim().toLowerCase() ?? '';
  // ProcessQuery normally says "Used 4 Neon model". Only grant a positive
  // match for a recognized full label, never for a substring in arbitrary text.
  const label = attr.replace(/^used /, '').replace(/ model$/, '').replace(/^gemini[ -]/, '')
    .replace(/[- ](?:low|medium|high)$/, '').replace(/\s+/g, '-');
  // Named models and dynamic catalog models must agree with any explicit known attribution.
  const expected = canonicalRobinModelId(input.requestedModel).replace(/^gemini-/, '');
  if (label === 'legacy' && expected !== 'legacy') return 'different';
  const named = canonicalRobinModelId(`gemini-${label}`).replace(/^gemini-/, '');
  if (expected === 'auto') {
    if (input.fallback || input.downgradeReason || requested !== undefined) return 'different';
    if (attr === 'used auto model selection') return 'confirmed';
    // Auto can disclose a concrete choice. Only accept consistent, known labels.
    if (knownRobinModel(`gemini-${label}`) && /^used .+ model$/.test(attr)) {
      if (resolved === undefined) return 'unconfirmed';
      return resolveRobinMode(`gemini-${named}`,true).modeCategory === resolved ? 'confirmed' : 'different';
    }
    return 'unconfirmed';
  }
  // Mode 6 reports the Auto label even when Flash-Lite was explicitly selected.
  // Confirm the route, not an undisclosed underlying model.
  if (expected === '3.5-flash-lite' && requested === 6 && attr === 'used auto model selection') {
    if (input.fallback || input.downgradeReason) return 'different';
    if (resolved === undefined) return 'unconfirmed';
    return resolved === 6 ? 'confirmed' : 'different';
  }
  if (label === 'auto-model-selection') return 'different';
  if (label && named !== expected && /^(?:\d+(?:\.\d+)?-)?(?:neon|helium|hydrogen|carbon|argon|pro|flash(?:-lite)?)$/.test(label)) {
    return 'different';
  }
  if (requested !== undefined && resolved !== undefined && resolved !== requested) return 'different';
  return label && named === expected ? 'confirmed' : 'unconfirmed';
}

/** Backwards-compatible alias for `detectRobinRoutingMismatch`. */
export function detectRobinDowngrade(input: RobinDowngradeCheckInput): string | null {
  return detectRobinRoutingMismatch(input);
}

function formatOfficialDisplayName(
  mode: RobinModeOption,
  opts: {
    plan?: string;
    activeEntitled: boolean;
    poolEntitled: boolean;
    poolHasUltra: boolean;
  },
): string {
  const base = /^gemini\b/i.test(mode.modelName)
    ? mode.modelName
    : mode.modelName
      ? `Gemini ${mode.modelName}`
      : `Gemini ${mode.title}`;

  if (opts.activeEntitled && mode.entitled !== false) {
    const tierNote = opts.plan ? ` · ${opts.plan}` : '';
    return `${base} [官方下发 · mode ${mode.modeCategory}${tierNote}]`;
  }

  const ultraInPool = isUltraOnlyRobinModel(mode.modelId, mode.modeCategory)
    || isUltraOnlyRobinModel(mode.modelName, mode.modeCategory);
  if (opts.poolEntitled || (ultraInPool && opts.poolHasUltra)) {
    return `${base} [官方目录 · mode ${mode.modeCategory} · 当前账号未列为可用，池内存在已授权账号]`;
  }

  return `${base} [官方目录 · mode ${mode.modeCategory} · 当前账号权限列表未包含]`;
}

/**
 * Builds the Robin model list strictly from live `RobinService/GetUserStatus` entries
 * (optionally merged across accounts in the pool), without injecting hardcoded presets.
 */
export function buildRobinListedModels(options: BuildRobinListedModelsOptions): ListedModel[] {
  const { userStatus, poolStatuses, plan, userTier, poolPlans, resolveMeta } = options;
  const statuses: RobinUserStatus[] = [];
  if (userStatus) statuses.push(userStatus);
  for (const status of poolStatuses ?? []) {
    if (status && !statuses.includes(status)) statuses.push(status);
  }
  if (statuses.length === 0) return [];

  const result: ListedModel[] = [];
  const merged = new Map<string, { mode: RobinModeOption; activeEntitled: boolean; poolEntitled: boolean }>();
  const poolHasUltra = Boolean(
    isUltraPlan(plan, userTier)
    || poolPlans?.some(p => isUltraPlan(p)),
  );

  for (const [index, status] of statuses.entries()) {
    const isActive = index === 0 && Boolean(userStatus);
    for (const mode of status.modes ?? []) {
      const entitledHere = mode.entitled !== false;
      const prev = merged.get(mode.modelId);
      if (!prev) {
        merged.set(mode.modelId, {
          mode,
          activeEntitled: isActive && entitledHere,
          poolEntitled: entitledHere,
        });
      } else {
        if (isActive && entitledHere) prev.activeEntitled = true;
        if (entitledHere) prev.poolEntitled = true;
      }
    }
  }

  for (const entry of merged.values()) {
    const meta = resolveMeta(entry.mode.modelId);
    result.push({
      id: entry.mode.modelId,
      displayName: formatOfficialDisplayName(entry.mode, {
        plan,
        activeEntitled: entry.activeEntitled,
        poolEntitled: entry.poolEntitled,
        poolHasUltra,
      }),
      contextWindow: meta?.contextWindow ?? 1_048_576,
      maxOutputTokens: meta?.maxOutputTokens ?? 65_536,
      inputImages: true,
    });
  }

  if (options.includeAuto && result.length && !merged.has('gemini-auto')) {
    const meta = resolveMeta('gemini-auto');
    const hint = robinTierContextHint(plan,userTier);
    const auto = {
      id:'gemini-auto', displayName:'Gemini Auto [自动调度 · 上游选择模型与思考深度]',
      contextWindow:hint?.recommendedTokens ?? meta?.contextWindow ?? 1_048_576,
      maxOutputTokens:meta?.maxOutputTokens ?? 65_536, inputImages:true,
    };
    if (isFreePlan(plan,userTier)) result.unshift(auto);
    else result.push(auto);
  }
  return result;
}

/**
 * Resolves ordered external catalog / pricebook lookup IDs for a Robin model so input declarations
 * and reference pricing align with the model Robin actually routes to.
 */
export function robinCatalogLookupIds(
  model: string,
  plan?: string,
  userTier?: string,
  observedAttribution?: string,
): string[] {
  const id = geminiModelId(model).toLowerCase();
  const candidates: string[] = [];
  const add = (candidate: string) => {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
  };

  // Prefer the real server-observed model attribution when available.
  if (observedAttribution) {
    const attr = observedAttribution.toLowerCase();
    if (attr.includes('4 carbon') || attr.includes('carbon')) add('gemini-4-carbon');
    else if (attr.includes('4 neon') || attr.includes('neon')) add('gemini-4-neon');
    else if (attr.includes('4 hydrogen') || attr.includes('hydrogen')) add('gemini-4-hydrogen');
    else if (attr.includes('3.5 flash-lite')) add('gemini-3.5-flash-lite');
    else if (attr.includes('3.1 pro')) add('gemini-3.1-pro');
    else if (attr.includes('3.8 flash')) add('gemini-3.8-flash');
    else if (attr.includes('2.5 pro')) add('gemini-2.5-pro');
    else if (attr.includes('2.5 flash-lite')) add('gemini-2.5-flash-lite');
    else if (attr.includes('2.5 flash')) add('gemini-2.5-flash');
  }

  add(id);
  const free = isFreePlan(plan, userTier);

  if (id === 'gemini-4-carbon') {
    add('gemini-4-neon');
    add('gemini-3.1-pro');
    add('gemini-3.1-pro-preview');
    add('gemini-2.5-pro');
  } else if (id === ROBIN_PRO_MODEL_ID || id === 'gemini-4-neon' || id === 'gemini-4-argon') {
    if (free) {
      add('gemini-3.1-pro');
      add('gemini-3.1-pro-preview');
      add('gemini-2.5-pro');
    } else {
      add('gemini-4-neon');
      add('gemini-3.1-pro');
      add('gemini-3.1-pro-preview');
      add('gemini-2.5-pro');
    }
  } else if (id === ROBIN_FAST_MODEL_ID || id === 'gemini-4-hydrogen') {
    add('gemini-4-hydrogen');
    add('gemini-3-flash');
    add('gemini-3-flash-preview');
    add('gemini-2.5-flash');
  } else if (id === ROBIN_FLASH_LITE_MODEL_ID || id === 'gemini-3.5-flash-lite' || id === 'gemini-flash-lite') {
    add('gemini-3.5-flash-lite');
    add('gemini-flash-lite');
    add('gemini-2.5-flash-lite');
  } else if (id.includes('3.1-pro')) {
    add('gemini-3.1-pro-preview');
    add('gemini-2.5-pro');
  }

  return candidates;
}

export function buildRobinRouteSummary(opts: {
  model: string;
  acceptRoutedOutput?: boolean;
  thinking?: boolean;
  reasoningEffort?: string;
  userStatus?: RobinUserStatus | null;
  plan?: string;
  userTier?: string;
  observed?: RobinRoutingObservation & { confirmedChange?: boolean };
  observedAccount?: string;
  overrideModeCategory?: number;
}): RobinRouteSummary {
  const { model, thinking, reasoningEffort, userStatus, plan, userTier, observed, observedAccount, overrideModeCategory } = opts;
  const resolved = resolveRobinMode(model, thinking ?? true, reasoningEffort, overrideModeCategory);
  const ultraOnly = isUltraOnlyRobinModel(model, resolved.modeCategory);
  const official = userStatus?.modes.find(m =>
    m.entitled !== false && canonicalRobinModelId(m.modelId) === canonicalRobinModelId(model),
  );
  const officialModeCategories = userStatus
    ? [...new Set(userStatus.modes.filter(m => m.entitled !== false).map(m => m.modeCategory))]
    : undefined;
  const mismatchDetail = observed ? detectRobinRoutingMismatch(observed) : null;
  const routeMismatch = observed?.confirmedChange ?? Boolean(mismatchDetail);
  const requestedThinkingLevel = observed?.requestedThinkingLevel ?? resolved.thinkingLevel;
  const contextHint = robinTierContextHint(plan, userTier);
  return {
    ...(plan ? { plan } : {}),
    ...(userTier ? { userTier } : {}),
    ...(userStatus?.policy ? { policy: userStatus.policy } : {}),
    ...(resolved.modeCategory !== undefined ? { requestedModeCategory: resolved.modeCategory } : {}),
    ...(requestedThinkingLevel !== undefined ? { requestedThinkingLevel } : {}),
    ...(userStatus && model !== 'gemini-auto' ? { officialEntitled: Boolean(official) } : {}),
    ...(officialModeCategories ? { officialModeCategories } : {}),
    ...(official ? { officialLabel: `${official.modelName} (mode ${official.modeCategory})` } : {}),
    ...(ultraOnly ? { ultraOnly: true } : {}),
    ...(contextHint ? { contextHint } : {}),
    ...(observed?.attribution ? { lastAttribution: observed.attribution } : {}),
    ...(observed?.observedAt ? { lastObservedAt: observed.observedAt } : {}),
    ...(observedAccount ? { lastAccount: observedAccount } : {}),
    ...(observed?.resolvedModeCategory !== undefined ? { lastResolvedModeCategory: observed.resolvedModeCategory } : {}),
    ...(observed?.resolvedThinkingLevel !== undefined ? { lastResolvedThinkingLevel: observed.resolvedThinkingLevel } : {}),
    ...(observed?.thoughtChars !== undefined ? { lastThoughtChars: observed.thoughtChars } : {}),
    ...(observed?.downgradeReason !== undefined ? { lastDowngradeReason: observed.downgradeReason } : {}),
    ...(observed?.fallback !== undefined ? { lastFallback: observed.fallback } : {}),
    ...(observed ? { routeMismatch, downgraded: routeMismatch } : {}),
    ...(opts.acceptRoutedOutput ? { acceptRoutedOutput: true } : {}),
    ...(routeMismatch && mismatchDetail ? { routeMismatchDetail: mismatchDetail } : {}),
  };
}
