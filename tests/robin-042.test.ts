import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { GatewayClient, type GatewayAttempt, type GatewayClientOptions, type RobinRoutePlan } from '../src/client.ts';
import { GatewayControl, type RobinLastRouteReceipt } from '../src/control.ts';
import { configuration } from '../src/options.ts';
import { GatewayError } from '../src/queue.ts';
import * as robin from '../src/robin-grpc.ts';
import type { QuotaSnapshot } from '../src/quota.ts';
import * as quotaModule from '../src/quota.ts';
import type { GeminiChunk, GeminiRequest } from '../src/shim.ts';

const helium = 'gemini-helium';
const hydrogen = 'gemini-4-hydrogen';
const neon = 'gemini-4-neon';
const flashLite = 'gemini-3.5-flash-lite';
const host = { secret: () => '' };
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const flashLiteMode: robin.RobinModeOption = {
  title: 'Flash-Lite', modelName: '3.5 Flash-Lite', modelId: flashLite, modeCategory: 6, entitled: true,
};
const heliumMode: robin.RobinModeOption = {
  title: 'Helium', modelName: '4 Helium', modelId: helium, modeCategory: 1, entitled: true,
};
const neonMode: robin.RobinModeOption = {
  title: 'Neon', modelName: '4 Neon', modelId: neon, modeCategory: 3, entitled: true,
};

function status(modes: robin.RobinModeOption[], policy?: string): robin.RobinUserStatus {
  return {
    thinkingOptions: [], modes, fetchedAt: new Date().toISOString(), hasEntitlementPolicy: true,
    ...(policy ? { policy } : {}),
  };
}

function entry(options: Record<string, unknown> = {}): LLMProviderEntry {
  return {
    kind: 'gemini-gateway',
    baseUrl: 'https://gateway.test',
    spec: { model: helium, thinking: true },
    options: { protocol: 'robin', authMode: 'oauth', ...options },
  };
}

function setup(accounts: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'robin-042-'));
  dirs.push(dir);
  const ctrl = new GatewayControl(dir);
  vi.spyOn(ctrl.auth, 'listAccounts').mockReturnValue(accounts.map((id, i) => ({
    id, termsStatus:'accepted' as const, expiresAt: Date.now() + 3_600_000, isPrimary: i === 0, addedAt: new Date(i).toISOString(),
  })));
  vi.spyOn(ctrl.auth, 'primaryAccountId').mockReturnValue(accounts[0]);
  vi.spyOn(ctrl.auth, 'accessTokenFor').mockImplementation(async id => id);
  vi.spyOn(ctrl, 'authEnabled').mockReturnValue(true);
  return ctrl;
}

function exhaustedQuota(): QuotaSnapshot {
  return {
    supported: true, plan: 'Pro', userTier: 'TIER1', fetchedAt: new Date().toISOString(),
    windows: [{
      id: 'fiveHour', poolType: 'GXU_FIVE_HOURLY', usedPercent: 100, remainingPercent: 0,
      exactUsedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
    }],
  };
}

function availableQuota(): QuotaSnapshot {
  return {
    supported: true, plan: 'Pro', userTier: 'TIER1', fetchedAt: new Date().toISOString(),
    windows: [{
      id: 'fiveHour', poolType: 'GXU_FIVE_HOURLY', usedPercent: 50, remainingPercent: 50,
      exactUsedPercent: 50, resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
    }],
  };
}

function requestFor(model: string, extra: Partial<GeminiRequest> = {}): GeminiRequest {
  return { model, contents: [{ role: 'user', parts: [{ text: 'Hello' }] }], ...extra };
}

function namedPlan(model = helium): RobinRoutePlan {
  return { accounts: ['A'], requestedModel: model, effectiveModel: model };
}

function autoPlan(requestedModel: string, autoReason: 'free' | 'quota'): RobinRoutePlan {
  return { accounts: ['A'], requestedModel, effectiveModel: 'gemini-auto', autoReason };
}

function makeClient(entryOptions: Record<string, unknown>, plan: RobinRoutePlan, extra: Partial<GatewayClientOptions> = {}) {
  return new GatewayClient({
    ...configuration(entry(entryOptions)),
    generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
    verifyRobinOutput: true,
    estimateRobinTokens: true,
    ...extra,
    auth: {
      accessToken: async () => 'test',
      accessTokenFor: async () => 'test',
      selectAccounts: () => [],
      planRobinRoute: async () => plan,
    },
  });
}

function upstream(
  frames: Partial<robin.DecodedProcessQueryFrame>[],
  summary: robin.RobinGrpcStreamSummary = { sawCompleted: true, sawGrpcStatusOk: true, endedByIdleTimeout: false },
) {
  return vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
    options.onStatus?.(200, 'test-request');
    for (const frame of frames) yield { completed: false, ...frame };
    options.onStreamSummary?.(summary);
  });
}

async function collect(stream: AsyncIterable<GeminiChunk>, out: GeminiChunk[]) {
  for await (const chunk of stream) out.push(chunk);
}

function functionCalls(chunks: GeminiChunk[]) {
  return chunks.flatMap(chunk => chunk.candidates?.[0]?.content?.parts ?? [])
    .filter(part => part.functionCall)
    .map(part => part.functionCall);
}

function visibleText(chunks: GeminiChunk[]): string {
  return chunks.flatMap(chunk => chunk.candidates?.[0]?.content?.parts ?? [])
    .filter(part => typeof part.text === 'string' && !part.thought)
    .map(part => part.text!)
    .join('');
}

describe('official Robin route planning', () => {
  it('plans Auto only for an explicit fresh Free pool with only Flash-Lite on hand-entered Helium or old Hydrogen', async () => {
    const ctrl = setup(['free']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue({...status([flashLiteMode], 'Free'),policy:'launch_free_helium_policy'});
    for (const model of [helium, 'gemini-4-helium', hydrogen]) {
      await expect(ctrl.planOfficialRobinRoute(entry(), host, 'failover', model)).resolves.toEqual({
        accounts: ['free'], requestedModel: model, effectiveModel: 'gemini-auto', autoReason: 'free',
      });
    }
  });

  it('does not plan Auto for paid models, strict routing, stale/failed catalogs, or non-Free pools', async () => {
    const free = setup(['free']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status([flashLiteMode], 'Free'));
    await expect(free.planOfficialRobinRoute(entry({ strictModelRouting: true }), host, 'failover', helium))
      .rejects.toMatchObject({ status: 409 });
    await expect(free.planOfficialRobinRoute(entry({ acceptRoutedOutput: true, robinQuotaAutoFallback: true }), host, 'failover', neon))
      .rejects.toMatchObject({ status: 409 });

    const pro = setup(['pro']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status([flashLiteMode], 'Pro'));
    await expect(pro.planOfficialRobinRoute(entry(), host, 'failover', helium))
      .rejects.toMatchObject({ status: 409 });

    const noPolicy = setup(['unknown']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status([flashLiteMode]));
    await expect(noPolicy.planOfficialRobinRoute(entry(), host, 'failover', helium))
      .rejects.toMatchObject({ status: 409 });
  });

  it('only migrates old Hydrogen to listed Helium outside strict mode', async () => {
    const ctrl = setup(['helium-only']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status([heliumMode], 'Pro'));
    await expect(ctrl.planOfficialRobinRoute(entry(), host, 'failover', hydrogen))
      .resolves.toMatchObject({requestedModel:hydrogen,effectiveModel:helium});
    await expect(ctrl.planOfficialRobinRoute(entry({ strictModelRouting: true }), host, 'failover', hydrogen))
      .rejects.toMatchObject({ status: 409 });
  });

  it('always prefers accounts entitled to the same model in a mixed pool', async () => {
    const ctrl = setup(['free', 'pro']);
    const read = vi.spyOn(robin, 'queryRobinUserStatus').mockImplementation(async opts => {
      const auth = opts.headers.get('Authorization') ?? '';
      return auth.endsWith('pro') ? status([heliumMode, neonMode], 'Pro') : status([flashLiteMode], 'Free');
    });
    const plan = await ctrl.planOfficialRobinRoute(
      entry({ acceptRoutedOutput: true, robinQuotaAutoFallback: true }), host, 'failover', helium,
    );
    expect(plan).toEqual({ accounts: ['pro'], requestedModel: helium, effectiveModel: helium });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('plans Auto once with reason quota only when every entitled account is explicitly quota-exhausted and opted in', async () => {
    const ctrl = setup(['A', 'B']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status([heliumMode], 'Pro'));
    vi.spyOn(quotaModule, 'queryGatewayQuota').mockResolvedValue(exhaustedQuota());
    await ctrl.queryQuota(entry(), host);

    const plan = await ctrl.planOfficialRobinRoute(
      entry({ robinQuotaAutoFallback: true }), host, 'failover', helium,
    );
    expect(plan).toEqual({ accounts: ['A', 'B'], requestedModel: helium, effectiveModel: 'gemini-auto', autoReason: 'quota' });

    // Missing opt-in or legacy acceptRoutedOutput alone never authorizes a proactive Auto substitution.
    for (const opts of [{}, { acceptRoutedOutput: true }]) {
      await expect(ctrl.planOfficialRobinRoute(entry(opts), host, 'failover', helium)).rejects.toThrow(/exhausted/);
    }
    // Strict priority suppresses quota Auto fallback.
    await expect(ctrl.planOfficialRobinRoute(
      entry({ strictModelRouting: true, robinQuotaAutoFallback: true }), host, 'failover', helium,
    )).rejects.toThrow(/exhausted/);
    const low=exhaustedQuota();
    Object.assign(low.windows[0],{remainingPercent:2,usedPercent:98,exactUsedPercent:98});
    vi.mocked(quotaModule.queryGatewayQuota).mockResolvedValue(low);
    await ctrl.queryQuota(entry(),host,undefined,'A');
    expect(await ctrl.planOfficialRobinRoute(entry({robinQuotaAutoFallback:true}),host,'failover',helium))
      .toMatchObject({accounts:['A'],effectiveModel:helium});
  });

  it('does not treat partial quota exhaustion, cooldowns, 429s, or failed directories as exhaustion', async () => {
    const partial = setup(['A', 'B']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status([heliumMode], 'Pro'));
    vi.spyOn(quotaModule, 'queryGatewayQuota')
      .mockResolvedValueOnce(exhaustedQuota())
      .mockResolvedValueOnce(availableQuota());
    await partial.queryQuota(entry(), host, undefined, 'A');
    await partial.queryQuota(entry(), host, undefined, 'B');
    const partialPlan = await partial.planOfficialRobinRoute(
      entry({ robinQuotaAutoFallback: true }), host, 'failover', helium,
    );
    expect(partialPlan.effectiveModel).toBe(helium);
    expect(partialPlan.autoReason).toBeUndefined();

    const cooled = setup(['A', 'B']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status([heliumMode], 'Pro'));
    cooled.markAccountCooldown('A', 60_000, 'HTTP 429');
    const cooledPlan = await cooled.planOfficialRobinRoute(
      entry({ robinQuotaAutoFallback: true }), host, 'failover', helium,
    );
    expect(cooledPlan).toEqual({ accounts: ['B'], requestedModel: helium, effectiveModel: helium });
    cooled.markAccountCooldown('B', 60_000, 'HTTP 429');
    await expect(cooled.planOfficialRobinRoute(entry({ robinQuotaAutoFallback: true }), host, 'failover', helium))
      .rejects.toMatchObject({ status: 409 });

    const directoryFailure = setup(['A', 'B']);
    vi.spyOn(quotaModule, 'queryGatewayQuota').mockResolvedValue(exhaustedQuota());
    await directoryFailure.queryQuota(entry(), host, undefined, 'A');
    vi.spyOn(robin, 'queryRobinUserStatus').mockImplementation(async opts => {
      if ((opts.headers.get('Authorization') ?? '').endsWith('B')) {
        throw new GatewayError(502, 'user status', { detail: 'directory unavailable' });
      }
      return status([heliumMode], 'Pro');
    });
    await expect(directoryFailure.planOfficialRobinRoute(
      entry({ robinQuotaAutoFallback: true }), host, 'failover', helium,
    )).rejects.toThrow(/directory unavailable/);
  });

  it('classifies permanent OAuth directory errors without treating transient failures as auth invalidation', async () => {
    const permanent = setup(['bad']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockRejectedValue(
      new GatewayError(401, 'user status', { detail: 'invalid_grant: Token has been expired or revoked' }),
    );
    await expect(permanent.planOfficialRobinRoute(entry(), host, 'failover', helium)).rejects.toThrow();
    expect(permanent.getAccountRuntime('bad').authInvalid).toBe(true);

    const transient = setup(['soft']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockRejectedValue(
      new GatewayError(502, 'user status', { detail: 'directory temporarily offline' }),
    );
    await expect(transient.planOfficialRobinRoute(entry(), host, 'failover', helium)).rejects.toThrow();
    expect(transient.getAccountRuntime('soft').authInvalid).toBeUndefined();
  });
});

describe('planned and active Robin Auto execution', () => {
  it('sends planned Auto as real gemini-auto, validates the Auto label, and preserves metering and receipts', async () => {
    const transport = upstream([{
      responseId: 'rc_1', conversationId: 'cid_1', turnResponseId: 'r_2',
      text: 'Hello', modelVersion: 'Used auto model selection',
      resolvedModeCategory: 6, resolvedThinkingLevel: 1, completed: true,
    }]);
    const attempts: GatewayAttempt[] = [];
    const ctrl = setup(['A']);
    const settled: RobinLastRouteReceipt[] = [];
    const client = makeClient({}, autoPlan(helium, 'free'), {
      onRobinAttemptSettled: info => {
        ctrl.recordRobinAttempt(info);
        settled.push(ctrl.getLastRouteReceipt()!);
      },
    });
    const chunks: GeminiChunk[] = [];
    await collect(client.stream(requestFor(helium, {
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } },
    }),{onAttempt:a=>attempts.push(a)}), chunks);

    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][0].model).toBe('gemini-auto');
    expect(transport.mock.calls[0][0].overrideModeCategory).toBeUndefined();
    expect(visibleText(chunks)).toBe('Hello');
    expect(chunks.at(-1)?.usageMetadata).toMatchObject({ estimated: true, source: 'robin-local-estimate' });
    expect(attempts[0].robinRouting).toMatchObject({
      requestedModel: 'gemini-auto', requestedPreference: helium, autoReason: 'free',
      attribution: 'Used auto model selection', verification: 'confirmed',
      requestedThinkingLevel: 2, resolvedThinkingLevel: 1,
    });
    expect(settled[0]).toEqual({
      preference: helium, effective: 'gemini-auto', reason: 'free',
      attribution: 'Used auto model selection', requestedLevel: 2, resolvedLevel: 1,
      verification: 'confirmed', completed: true, delivered: true,
    });

    const copy = ctrl.getLastRouteReceipt()!;
    copy.preference = 'mutated';
    expect(ctrl.getLastRouteReceipt()?.preference).toBe(helium);
    ctrl.clearRobinCache();
    expect(ctrl.getLastRouteReceipt()).toBeUndefined();
  });

  it('serves active gemini-auto normally under strict model routing', async () => {
    const transport = upstream([{
      text: 'Auto reply', modelVersion: 'Used auto model selection',
      resolvedModeCategory: 6, completed: true,
    }]);
    const attempts: GatewayAttempt[] = [];
    const client = makeClient({ strictModelRouting: true }, namedPlan('gemini-auto'));
    const chunks: GeminiChunk[] = [];
    await collect(client.stream(requestFor('gemini-auto'),{onAttempt:a=>attempts.push(a)}), chunks);
    expect(transport.mock.calls[0][0].model).toBe('gemini-auto');
    expect(visibleText(chunks)).toBe('Auto reply');
    expect(attempts[0].robinRouting).toMatchObject({
      requestedModel: 'gemini-auto', verification: 'confirmed', attribution: 'Used auto model selection',
    });
  });

  it('does not let acceptRoutedOutput loosen planned Auto verification or authorize an unplanned substitution', async () => {
    upstream([{
      text: 'Wrong route', modelVersion: 'Used 4 Neon High model',
      resolvedModeCategory: 1, resolvedThinkingLevel: 2, completed: true,
    }]);
    const chunks: GeminiChunk[] = [];
    const client = makeClient({ acceptRoutedOutput: true }, autoPlan(helium, 'free'));
    await expect(collect(client.stream(requestFor(helium)), chunks)).rejects.toThrow();
    expect(chunks).toEqual([]);

    const ctrl = setup(['A']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status([heliumMode], 'Pro'));
    vi.spyOn(quotaModule, 'queryGatewayQuota').mockResolvedValue(exhaustedQuota());
    await ctrl.queryQuota(entry(), host, undefined, 'A');
    await expect(ctrl.planOfficialRobinRoute(
      entry({ acceptRoutedOutput: true }), host, 'failover', helium,
    )).rejects.toThrow(/exhausted/);
  });

  it('never treats native Auto or legacy text consent as quota fallback for paid routes',async()=>{
    upstream([{text:'rerouted',modelVersion:'Used auto model selection',resolvedModeCategory:6,resolvedThinkingLevel:1,completed:true}]);
    const client=makeClient({acceptRoutedOutput:true,robinSessionMode:'native',robinQuotaAutoFallback:true},namedPlan(neon));
    const out:GeminiChunk[]=[];
    await expect(collect(client.stream(requestFor(neon)),out)).rejects.toThrow();
    expect(out).toEqual([]);
  });
  it('isolates session continuation from named-model cursors and never replays a delivered partial turn', async () => {
    let calls = 0;
    const transport = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
      calls += 1;
      expect(options.continuation).toBeUndefined();
      options.onStatus?.(200, 'req');
      yield {
        completed: false, text: 'Auto hello', modelVersion: 'Used auto model selection',
        conversationId: 'cid_auto', turnResponseId: 'r_auto', responseId: 'rc_auto',
        resolvedModeCategory: 6,
      };
      yield { completed: true };
      options.onStreamSummary?.({ sawCompleted: true, sawGrpcStatusOk: true, endedByIdleTimeout: false });
    });
    const client = makeClient({}, autoPlan(helium, 'free'));
    client.sessionCache.commit({
      sessionKey: 's1', accountId: 'A',
      continuation: { conversationId: 'cid_helium', turnResponseId: 'r_helium', choiceId: 'rc_helium' },
      model: helium, thinkingLevel: 2, systemHash: 'sys', toolsHash: 'tools',
      dialogHashes: ['u1', 'a1', 'u2'], expectedAssistantHash: 'a1',
      previousDepth: 0, previousImages: 0, turnImages: 0,
    });
    const descriptor = {
      sessionKey: 's1', systemHash: 'sys', toolsHash: 'tools',
      dialogHashes: ['u1', 'a1', 'u2'],
      buildDeltaRequest: () => requestFor(helium),
      fullContextEstTokens: 100, fullContextBytes: 100,
    };
    const chunks: GeminiChunk[] = [];
    await collect(client.stream(requestFor(helium), { session: descriptor }), chunks);
    expect(calls).toBe(1);
    expect(transport.mock.calls[0][0].continuation).toBeUndefined();
    expect(visibleText(chunks)).toBe('Auto hello');

    // An ambiguous failure after dispatch must not replay the Auto request on this or another account.
    transport.mockRestore();
    let failedCalls = 0;
    vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
      failedCalls += 1;
      options.onDispatch?.();
      yield { completed: false, text: 'Partial auto', modelVersion: 'Used auto model selection' };
      throw new GatewayError(502, 'generation', { detail: 'connection dropped' });
    });
    const replayClient = new GatewayClient({
      ...configuration(entry()),
      generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
      verifyRobinOutput: true,
      robinTransientRetryDelayMs: 0,
      auth: {
        accessToken: async () => 'test',
        accessTokenFor: async () => 'test',
        selectAccounts: () => ['A', 'B'],
        planRobinRoute: async () => ({ accounts: ['A', 'B'], requestedModel: helium, effectiveModel: 'gemini-auto', autoReason: 'free' }),
      },
    });
    const replayChunks: GeminiChunk[] = [];
    await expect(collect(replayClient.stream(requestFor(helium)), replayChunks)).rejects.toThrow();
    expect(failedCalls).toBe(1);
    expect(replayChunks).toEqual([]);
  });

  it('exposes no arbitrary upstream text in the in-memory last route receipt', async () => {
    upstream([{
      text: 'Reply', modelVersion: 'private upstream text',
      resolvedModeCategory: 6, completed: true,
    }]);
    const ctrl = setup(['A']);
    const client = makeClient({}, autoPlan(helium, 'free'), {
      onRobinAttemptSettled: info => ctrl.recordRobinAttempt(info),
    });
    const chunks: GeminiChunk[] = [];
    await expect(collect(client.stream(requestFor(helium)), chunks)).rejects.toThrow();
    expect(chunks).toEqual([]);
    const receipt = ctrl.getLastRouteReceipt()!;
    expect(receipt.attribution).toBeUndefined();
    expect(receipt.verification).toBe('unconfirmed');
    expect(receipt.completed).toBe(true);
    expect(receipt.delivered).toBe(false);
    expect(JSON.stringify(receipt)).not.toContain('private upstream text');
  });
});

describe('Flash-Lite and known pure thinking adjustments', () => {
  const toolMarkup = '<tool_call>{"name":"reply","args":{"ok":true}}</tool_call>';
  const tools = [{ functionDeclarations: [{ name: 'reply', parameters: { type: 'object' } }] }];

  it('accepts tools for normal Flash-Lite same-mode-6 Auto-labelled Low output without downgrade metadata', async () => {
    upstream([{
      text: toolMarkup, modelVersion: 'Used auto model selection',
      resolvedModeCategory: 6, resolvedThinkingLevel: 1, completed: true,
    }]);
    const client = makeClient({}, namedPlan(flashLite));
    const chunks: GeminiChunk[] = [];
    await collect(client.stream(requestFor(flashLite, {
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } },
      tools,
    })), chunks);
    expect(functionCalls(chunks)).toEqual([{ name: 'reply', args: { ok: true } }]);
  });

  it('does not release tools for the same Flash-Lite Low output under strict routing', async () => {
    upstream([{
      text: toolMarkup, modelVersion: 'Used auto model selection',
      resolvedModeCategory: 6, resolvedThinkingLevel: 1, completed: true,
    }]);
    const client = makeClient({ strictModelRouting: true }, namedPlan(flashLite));
    const chunks: GeminiChunk[] = [];
    await expect(collect(client.stream(requestFor(flashLite, {
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } },
      tools,
    })), chunks)).rejects.toThrow();
    expect(chunks).toEqual([]);
  });

  it('delivers normal named same-model pure thinking clamps with tools and preserves original thinking metrics', async () => {
    upstream([{
      text: toolMarkup, modelVersion: 'Used 4 Neon Low model',
      resolvedModeCategory: 3, resolvedThinkingLevel: 1, downgradeReason: 8, completed: true,
    }]);
    const attempts: GatewayAttempt[] = [];
    const ctrl = setup(['A']);
    const client = makeClient({}, namedPlan(neon), {
      onRobinAttemptSettled: info => ctrl.recordRobinAttempt(info),
    });
    const chunks: GeminiChunk[] = [];
    await collect(client.stream(requestFor(neon, {
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } },
      tools,
    }),{onAttempt:a=>attempts.push(a)}), chunks);
    expect(functionCalls(chunks)).toEqual([{ name: 'reply', args: { ok: true } }]);
    expect(attempts[0].robinRouting).toMatchObject({
      requestedModel: neon, requestedThinkingLevel: 2, resolvedThinkingLevel: 1,
      downgradeReason: 8, verification: 'confirmed',
    });
    expect(ctrl.getLastRouteReceipt()).toMatchObject({
      preference: neon, effective: neon, requestedLevel: 2, resolvedLevel: 1,
      verification: 'confirmed', completed: true, delivered: true,
    });
    expect(ctrl.getLastRouteReceipt()).not.toHaveProperty('reason');
  });
});
