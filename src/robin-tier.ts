export interface RobinTierContextHint {
  tier: 'free' | 'plus';
  planLabel: string;
  recommendedTokens: number;
  limitLabel: string;
}

export function isFreePlan(plan?: string, userTier?: string): boolean {
  const tier = userTier?.trim().toUpperCase();
  return tier === 'TIER_BASIC' || tier === 'TIER_FREE' || tier === 'TIER0'
    || plan?.trim().toLowerCase() === 'free';
}

export function isPlusPlan(plan?: string, userTier?: string): boolean {
  const tier = userTier?.trim().toUpperCase();
  return tier === 'TIER_PLUS' || tier === 'TIER_LITE' || tier === 'TIER_HELIUM'
    || plan?.trim().toLowerCase() === 'plus';
}

export function inferRobinPlanFromPolicy(policy?: string): { plan: string; userTier: string } | undefined {
  const lower = policy?.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower.includes('ultra')) return { plan: 'Ultra', userTier: 'TIER2' };
  if (lower.includes('pro')) return { plan: 'Pro', userTier: 'TIER1' };
  // launch_free_helium_policy describes Free eligibility, not a Plus subscription.
  if (/(?:^|[_-])free(?:[_-]|$)/.test(lower)) return { plan: 'Free', userTier: 'TIER_BASIC' };
  if (lower.includes('plus') || lower.includes('lite') || lower.includes('helium')) {
    return { plan: 'Plus', userTier: 'TIER_PLUS' };
  }
  if (lower.includes('free')) return { plan: 'Free', userTier: 'TIER_BASIC' };
  return undefined;
}

/**
 * Returns a context-window warning metadata entry for Robin consumer tiers whose official
 * Gemini web/desktop context limit (Free: 32K, Plus: 128K) is smaller than the 1M default.
 */
export function robinTierContextHint(plan?: string, userTier?: string): RobinTierContextHint | undefined {
  if (isFreePlan(plan, userTier)) {
    return {
      tier: 'free',
      planLabel: plan?.trim() || 'Free',
      recommendedTokens: 32_768,
      limitLabel: '32K',
    };
  }
  if (isPlusPlan(plan, userTier)) {
    return {
      tier: 'plus',
      planLabel: plan?.trim() || 'Plus',
      recommendedTokens: 131_072,
      limitLabel: '128K',
    };
  }
  return undefined;
}
