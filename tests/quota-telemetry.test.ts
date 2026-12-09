import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayControl } from '../src/control.ts';
import provider from '../src/index.ts';
import { OAUTH_ACCOUNTS_FILE, type DesktopOAuthConfig } from '../src/oauth.ts';
import { configuration } from '../src/options.ts';
import {
  anonymizeAccountTag,
  DEFAULT_TELEMETRY_SETTLE_DELAY_MS,
  ROBIN_QUOTA_TELEMETRY_FILE,
  RobinQuotaTelemetry,
  type QuotaTelemetrySourceSnapshot,
  type RobinQuotaTelemetryRecord,
} from '../src/quota-telemetry.ts';
import {
  frameGrpcMessage,
  lengthDelimited,
  ROBIN_GRPC_GET_USAGE_INFO,
  ROBIN_GRPC_PROCESS_QUERY,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';
import { MODEL_SETTINGS_PANEL, modelSettings, type ModelSettings } from '../src/webui/model-settings.ts';
import { gatewayWebUi, preservedConnectionOptions } from '../src/webui/server.ts';

const TEST_OAUTH_CFG: DesktopOAuthConfig = {
  clientId: 'test-client-id',
  scopes: ['https://www.googleapis.com/auth/userinfo.email'],
  authEndpoint: 'http://127.0.0.1/auth',
  tokenEndpoint: 'http://127.0.0.1/token',
  redirectPath: '',
};

function profileHash(cfg: DesktopOAuthConfig): string {
  return createHash('sha256').update(JSON.stringify([
    cfg.clientId, new URL(cfg.authEndpoint).href, new URL(cfg.tokenEndpoint).href, [...cfg.scopes].sort(),
  ])).digest('hex');
}

function encodeFloat32Field(fieldNumber: number, value: number): Buffer {
  const key = Buffer.from([(fieldNumber << 3) | 5]);
  const buf = Buffer.alloc(4);
  buf.writeFloatLE(value, 0);
  return Buffer.concat([key, buf]);
}

function encodeUsageInfoResponse(opts: {
  fiveHourFraction: number;
  weeklyFraction: number;
  fiveHourResetIso: string;
  weeklyResetIso: string;
}): Buffer {
  const ts1 = Buffer.concat([varintField(1, Math.floor(Date.parse(opts.fiveHourResetIso) / 1000)), varintField(2, 0)]);
  const ts2 = Buffer.concat([varintField(1, Math.floor(Date.parse(opts.weeklyResetIso) / 1000)), varintField(2, 0)]);
  const row1 = Buffer.concat([lengthDelimited(1, ts1), encodeFloat32Field(2, opts.fiveHourFraction), stringField(3, '5-hour usage')]);
  const row2 = Buffer.concat([lengthDelimited(1, ts2), encodeFloat32Field(2, opts.weeklyFraction), stringField(3, 'Weekly usage')]);
  const group = Buffer.concat([varintField(1, 1), lengthDelimited(2, row1), lengthDelimited(2, row2)]);
  return Buffer.concat([varintField(2, 2), lengthDelimited(3, group)]);
}

function encodeRobinProcessQueryResponse(opts: {
  text: string;
  cid: string;
  r2: string;
  rc: string;
  attribution: string;
  resolvedModeCategory: number;
}): Buffer {
  const modelParts = Buffer.concat([
    stringField(1, opts.rc),
    lengthDelimited(2, stringField(1, opts.text)),
  ]);
  const idParts = Buffer.concat([stringField(1, opts.cid), stringField(2, opts.r2)]);
  const clientParts = Buffer.concat([
    lengthDelimited(1, modelParts),
    lengthDelimited(2, idParts),
    varintField(9, 1),
    stringField(30, opts.attribution),
    varintField(41, opts.resolvedModeCategory),
  ]);
  return frameGrpcMessage(lengthDelimited(1003, lengthDelimited(1, clientParts)));
}

function readTelemetryLines(filePath: string): RobinQuotaTelemetryRecord[] {
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as RobinQuotaTelemetryRecord);
}

function makeSnap(opts: {
  fiveHourExact: number;
  weeklyExact: number;
  fiveHourResetsAt?: string;
  weeklyResetsAt?: string;
  plan?: string;
  userTier?: string;
}): QuotaTelemetrySourceSnapshot {
  return {
    fetchedAt: new Date().toISOString(),
    ...(opts.plan ? { plan: opts.plan } : {}),
    ...(opts.userTier ? { userTier: opts.userTier } : {}),
    windows: [
      {
        id: 'fiveHour',
        poolType: 'GXU_FIVE_HOURLY',
        usedPercent: Math.round(opts.fiveHourExact * 10) / 10,
        remainingPercent: Math.round((100 - opts.fiveHourExact) * 10) / 10,
        exactUsedPercent: opts.fiveHourExact,
        resetsAt: opts.fiveHourResetsAt ?? '2026-12-09T06:00:00Z',
      },
      {
        id: 'weekly',
        poolType: 'GXU_WEEKLY',
        usedPercent: Math.round(opts.weeklyExact * 10) / 10,
        remainingPercent: Math.round((100 - opts.weeklyExact) * 10) / 10,
        exactUsedPercent: opts.weeklyExact,
        resetsAt: opts.weeklyResetsAt ?? '2026-12-16T00:00:00Z',
      },
    ],
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Robin quota telemetry option, WebUI toggle, and logger', () => {
  it('defaults robinQuotaTelemetry to off, exposes it only for Robin, and persists via quota-telemetry-save', async () => {
    const root = makeTempDir('ggw-quota-telemetry-opt-');
    let savedEntry: LLMProviderEntry = {
      kind: provider.id,
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      spec: { model: 'gemini-4-neon', thinking: true },
      options: { protocol: 'robin', authMode: 'oauth' },
    };
    const officialEntry: LLMProviderEntry = {
      kind: provider.id,
      baseUrl: 'https://generativelanguage.googleapis.com',
      spec: { model: 'gemini-2.5-pro', thinking: true },
      options: { protocol: 'gemini', authMode: 'api-key' },
    };

    expect(configuration(savedEntry).robinQuotaTelemetry).toBeUndefined();
    expect(modelSettings(savedEntry, undefined).robinQuotaTelemetry).toBe(false);
    expect(modelSettings(officialEntry, undefined).robinQuotaTelemetry).toBeNull();
    expect(preservedConnectionOptions({ robinQuotaTelemetry: true })).toEqual({
      robinQuotaTelemetry: true,
    });

    const ui = provider.webUi!({
      language: 'zh',
      editing: true,
      entries: () => [{ name: 'robin-main', entry: savedEntry }, { name: 'official', entry: officialEntry }],
      instance: name => provider.create(name, savedEntry, {
        stateDir: join(root, name),
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        log: nullLogger(),
      }),
      save: (_name, next) => {
        savedEntry = structuredClone(next);
      },
    });

    const enabled = await ui.invoke!(MODEL_SETTINGS_PANEL, 'quota-telemetry-save', [{ name: 'robin-main', enabled: true }]) as ModelSettings;
    expect(enabled.robinQuotaTelemetry).toBe(true);
    expect(savedEntry.options?.robinQuotaTelemetry).toBe(true);

    const disabled = await ui.invoke!(MODEL_SETTINGS_PANEL, 'quota-telemetry-save', [{ name: 'robin-main', enabled: false }]) as ModelSettings;
    expect(disabled.robinQuotaTelemetry).toBe(false);
    expect('robinQuotaTelemetry' in (savedEntry.options ?? {})).toBe(false);

    await expect(
      ui.invoke!(MODEL_SETTINGS_PANEL, 'quota-telemetry-save', [{ name: 'official', enabled: true }]),
    ).rejects.toThrow();

    // Standalone webui server factory agrees as well.
    const standalone = gatewayWebUi({
      language: 'en',
      editing: true,
      entries: () => [{ name: 'robin-main', entry: savedEntry }],
      instance: name => provider.create(name, savedEntry, {
        stateDir: join(root, name),
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        log: nullLogger(),
      }),
      save: (_name, next) => {
        savedEntry = structuredClone(next);
      },
    });
    const standaloneOn = await standalone.invoke!(MODEL_SETTINGS_PANEL, 'quota-telemetry-save', [{ name: 'robin-main', enabled: true }]) as ModelSettings;
    expect(standaloneOn.robinQuotaTelemetry).toBe(true);
  });

  it('tracks high-precision cold vs continued deltas, rapid coalescing, window resets, failures, bounded rotation, and privacy', async () => {
    const stateDir = makeTempDir('ggw-telemetry-unit-');
    let clockMs = Date.parse('2026-12-09T01:00:00.000Z');
    const queue: Array<QuotaTelemetrySourceSnapshot | Error> = [];
    const fetchQuota = vi.fn(async (_accountId: string | undefined, _signal: AbortSignal) => {
      const next = queue.shift();
      if (!next) throw new Error('unexpected quota poll');
      if (next instanceof Error) throw next;
      return next;
    });

    const telemetry = new RobinQuotaTelemetry({
      stateDir,
      isEnabled: () => true,
      fetchQuota,
      settleDelayMs: 5,
      minProbeIntervalMs: 15,
      maxLines: 10,
      keepLines: 4,
      now: () => clockMs,
    });

    const secretAccountId = 'google-oauth-sub-999888777';
    expect(anonymizeAccountTag(secretAccountId)).toBe(anonymizeAccountTag(secretAccountId));
    expect(anonymizeAccountTag(secretAccountId)).not.toContain('999888777');
    expect(anonymizeAccountTag(undefined)).toBe('default');

    // 1. Passive baseline seed & duplicate snapshot deduplication (also records plan/userTier without PII).
    telemetry.recordExternalSnapshot(secretAccountId, makeSnap({ fiveHourExact: 10.0, weeklyExact: 5.0, plan: 'Ultra', userTier: 'TIER_NEON' }));
    telemetry.recordExternalSnapshot(secretAccountId, makeSnap({ fiveHourExact: 10.0, weeklyExact: 5.0, plan: 'Ultra', userTier: 'TIER_NEON' }));
    let records = readTelemetryLines(telemetry.filePath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: 'baseline',
      accountTag: anonymizeAccountTag(secretAccountId),
      fiveHourUsedPct: 10,
      weeklyUsedPct: 5,
      plan: 'Ultra',
      userTier: 'TIER_NEON',
    });

    // 2. Single-turn cold request (+0.1094% weekly) followed by continued request (+0.0272% weekly).
    clockMs += 20;
    queue.push(makeSnap({ fiveHourExact: 10.5, weeklyExact: 5.1094, plan: 'Ultra', userTier: 'TIER_NEON' }));
    telemetry.recordTurn({
      accountId: secretAccountId,
      model: 'gemini-4-hydrogen',
      elapsedMs: 4200,
      completed: true,
      aborted: false,
      robinRouting: {
        requestedModel: 'gemini-4-hydrogen',
        verification: 'confirmed',
        resolvedModeCategory: 3,
        sessionReuse: 'cold',
        sessionReason: 'cold-start',
        continuationDepth: 0,
        requestTextBytes: 45_000,
        fullContextBytes: 45_000,
        firstWireTextMs: 1850,
        lastWireTextMs: 4120,
      },
    });
    await new Promise(resolve => setTimeout(resolve, 30));

    clockMs += 20;
    queue.push(makeSnap({ fiveHourExact: 10.625, weeklyExact: 5.1366 }));
    telemetry.recordTurn({
      accountId: secretAccountId,
      model: 'gemini-4-hydrogen',
      elapsedMs: 2100,
      completed: true,
      aborted: false,
      robinRouting: {
        requestedModel: 'gemini-4-hydrogen',
        verification: 'confirmed',
        resolvedModeCategory: 3,
        sessionReuse: 'continued',
        sessionReason: 'matched',
        continuationDepth: 1,
        requestTextBytes: 320,
        fullContextBytes: 48_000,
        firstWireTextMs: 920,
        lastWireTextMs: 2050,
      },
    });
    await new Promise(resolve => setTimeout(resolve, 30));

    records = readTelemetryLines(telemetry.filePath);
    expect(records).toHaveLength(3);
    expect(records[1]).toMatchObject({
      kind: 'sample',
      hasBaseline: true,
      turns: 1,
      sessionReuse: 'cold',
      sessionReason: 'cold-start',
      continuationDepth: 0,
      resolvedModeCategory: 3,
      outcome: 'completed',
      deltaFiveHourPct: 0.5,
      deltaWeeklyPct: 0.1094,
      requestTextBytes: 45_000,
      fullContextBytes: 45_000,
      savedContextBytes: 0,
      firstWireTextMs: 1850,
      lastWireTextMs: 4120,
      elapsedMs: 4200,
    });
    expect(records[2]).toMatchObject({
      kind: 'sample',
      hasBaseline: true,
      turns: 1,
      sessionReuse: 'continued',
      sessionReason: 'matched',
      continuationDepth: 1,
      deltaFiveHourPct: 0.125,
      deltaWeeklyPct: 0.0272,
      requestTextBytes: 320,
      fullContextBytes: 48_000,
      savedContextBytes: 47_680,
      firstWireTextMs: 920,
      elapsedMs: 2100,
    });

    // 3. Rapid back-to-back turns coalesce into a single sample record with exact breakdown.
    clockMs += 20;
    queue.push(makeSnap({ fiveHourExact: 11.0, weeklyExact: 5.2 }));
    telemetry.recordTurn({
      accountId: secretAccountId,
      model: 'gemini-4-hydrogen',
      elapsedMs: 1000,
      completed: false,
      aborted: false,
      robinRouting: {
        requestedModel: 'gemini-4-hydrogen',
        verification: 'unconfirmed',
        sessionReuse: 'fallback-cold',
        requestTextBytes: 5000,
        fullContextBytes: 5000,
      },
    });
    telemetry.recordTurn({
      accountId: secretAccountId,
      model: 'gemini-4-hydrogen',
      elapsedMs: 1500,
      completed: true,
      aborted: false,
      robinRouting: {
        requestedModel: 'gemini-4-hydrogen',
        verification: 'confirmed',
        sessionReuse: 'continued',
        requestTextBytes: 400,
        fullContextBytes: 5400,
      },
    });
    await new Promise(resolve => setTimeout(resolve, 35));

    records = readTelemetryLines(telemetry.filePath);
    expect(records[3]).toMatchObject({
      kind: 'sample',
      turns: 2,
      coldTurns: 0,
      continuedTurns: 1,
      fallbackColdTurns: 1,
      completedTurns: 1,
      failedTurns: 1,
      abortedTurns: 0,
      sumRequestTextBytes: 5400,
      sumFullContextBytes: 10_400,
      savedContextBytes: 5000,
      deltaFiveHourPct: 0.375,
      deltaWeeklyPct: 0.0634,
    });
    expect((records[3] as { sessionReuse?: string }).sessionReuse).toBeUndefined();

    // 4. Independent window reset: 5-hour resets back to 0.25% with new resetsAt while weekly keeps valid delta.
    clockMs += 20;
    queue.push(makeSnap({
      fiveHourExact: 0.25,
      weeklyExact: 5.25,
      fiveHourResetsAt: '2026-12-09T11:00:00Z',
      weeklyResetsAt: '2026-12-16T00:00:00Z',
    }));
    telemetry.recordTurn({
      accountId: secretAccountId,
      model: 'gemini-4-hydrogen',
      elapsedMs: 1200,
      completed: true,
      aborted: false,
      robinRouting: { requestedModel: 'gemini-4-hydrogen', verification: 'confirmed', sessionReuse: 'continued' },
    });
    await new Promise(resolve => setTimeout(resolve, 35));

    records = readTelemetryLines(telemetry.filePath);
    expect(records[4]).toMatchObject({
      kind: 'sample',
      windowReset: true,
      fiveHourReset: true,
      deltaFiveHourPct: null,
      deltaWeeklyPct: 0.05,
    });
    expect((records[4] as { weeklyReset?: boolean }).weeklyReset).toBeUndefined();

    // 5. Transient GetUsageInfo failure retries once cleanly and preserves pending turn batch.
    clockMs += 20;
    queue.push(new Error('temporary usage failure'));
    queue.push(makeSnap({ fiveHourExact: 0.35, weeklyExact: 5.275, fiveHourResetsAt: '2026-12-09T11:00:00Z' }));
    telemetry.recordTurn({
      accountId: secretAccountId,
      model: 'gemini-4-hydrogen',
      elapsedMs: 900,
      completed: true,
      aborted: false,
      robinRouting: { requestedModel: 'gemini-4-hydrogen', verification: 'confirmed', sessionReuse: 'continued' },
    });
    await new Promise(resolve => setTimeout(resolve, 60));

    records = readTelemetryLines(telemetry.filePath);
    expect(records[5]).toMatchObject({
      kind: 'sample',
      deltaFiveHourPct: 0.1,
      deltaWeeklyPct: 0.025,
    });

    // 6. Bounded rotation trims oldest lines once maxLines is reached.
    for (let i = 0; i < 6; i += 1) {
      clockMs += 20;
      telemetry.recordExternalSnapshot(secretAccountId, makeSnap({
        fiveHourExact: roundForTest(0.4 + i * 0.05),
        weeklyExact: roundForTest(5.3 + i * 0.01),
        fiveHourResetsAt: '2026-12-09T11:00:00Z',
      }));
    }
    const afterTrim = readTelemetryLines(telemetry.filePath);
    expect(afterTrim.length).toBeLessThan(10);
    expect(afterTrim[afterTrim.length - 1]?.fiveHourUsedPct).toBe(0.65);

    // 7. Strict privacy audit across raw telemetry file contents.
    const rawText = readFileSync(telemetry.filePath, 'utf8');
    expect(rawText).not.toContain(secretAccountId);
    expect(rawText).not.toContain('999888777');
    expect(rawText).not.toContain('@');
    expect(rawText).not.toContain('token');

    telemetry.dispose();
  });

  it('cancels pending debounce timers and aborts in-flight quota fetches on dispose()', async () => {
    const stateDir = makeTempDir('ggw-telemetry-dispose-');
    let abortedSeen = false;
    const fetchQuota = vi.fn((_accountId: string | undefined, signal: AbortSignal) => new Promise<QuotaTelemetrySourceSnapshot>(
      (_resolve, reject) => {
        signal.addEventListener('abort', () => {
          abortedSeen = true;
          reject(new Error('aborted'));
        }, { once: true });
      },
    ));

    const telemetry = new RobinQuotaTelemetry({
      stateDir,
      isEnabled: () => true,
      fetchQuota,
      settleDelayMs: 5,
      minProbeIntervalMs: 5,
    });

    telemetry.recordTurn({
      accountId: 'acct-1',
      model: 'gemini-4-neon',
      elapsedMs: 500,
      completed: true,
      aborted: false,
      robinRouting: { requestedModel: 'gemini-4-neon', verification: 'confirmed', sessionReuse: 'cold' },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fetchQuota).toHaveBeenCalledTimes(1);

    telemetry.dispose();
    expect(abortedSeen).toBe(true);
    expect(existsSync(telemetry.filePath)).toBe(false);
  });

  it('integrates end-to-end with gatewayProvider.create() and never creates telemetry when disabled', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    let usageIndex = 0;
    const usageSeries = [
      { fiveHourFraction: 0.1, weeklyFraction: 0.05 }, // start() seed baseline
      { fiveHourFraction: 0.105, weeklyFraction: 0.051094 }, // after Turn 1 (cold)
      { fiveHourFraction: 0.10625, weeklyFraction: 0.051366 }, // after Turn 2 (continued)
    ];
    let queryCalls = 0;
    let processCalls = 0;

    const server = http2.createServer();
    server.on('stream', (stream, headers) => {
      const path = String(headers[':path'] ?? '');
      stream.resume();
      stream.on('end', () => {
        if (path === ROBIN_GRPC_GET_USAGE_INFO) {
          const point = usageSeries[Math.min(usageIndex, usageSeries.length - 1)];
          usageIndex += 1;
          queryCalls += 1;
          stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
          stream.write(frameGrpcMessage(encodeUsageInfoResponse({
            ...point,
            fiveHourResetIso: '2026-12-09T06:00:00Z',
            weeklyResetIso: '2026-12-16T00:00:00Z',
          })));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        if (path === ROBIN_GRPC_PROCESS_QUERY) {
          processCalls += 1;
          stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
          stream.write(encodeRobinProcessQueryResponse({
            text: `Reply ${processCalls}`,
            cid: 'c_secret_cid_123',
            r2: `r_turn_${processCalls}`,
            rc: `rc_turn_${processCalls}`,
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
          }));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        stream.respond({ ':status': 404 });
        stream.end();
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Disabled by default: creates no telemetry file and fires zero post-turn GetUsageInfo probes.
      const disabledDir = makeTempDir('ggw-e2e-telemetry-off-');
      new GatewayControl(disabledDir).saveOAuthConfig(JSON.stringify(TEST_OAUTH_CFG));
      writeFileSync(join(disabledDir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
        version: 2,
        profile: profileHash(TEST_OAUTH_CFG),
        primaryId: 'acct_private_off',
        accounts: [{
          id: 'acct_private_off',
          email: 'private.off@example.com',
          accessToken: 'secret-token-off',
          refreshToken: 'refresh-off',
          expiresAt: Date.now() + 3_600_000,
        }],
      }));
      const disabledEntry: LLMProviderEntry = {
        kind: provider.id,
        baseUrl,
        spec: { model: 'gemini-4-neon', thinking: true },
        options: {
          protocol: 'robin',
          authMode: 'oauth',
          generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
          quotaEndpoint: ROBIN_GRPC_GET_USAGE_INFO,
          robinStatefulSession: true,
        },
      };
      const disabledInst = provider.create('telemetry-off', disabledEntry, {
        stateDir: disabledDir,
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        currentEntry: () => disabledEntry,
        log: nullLogger(),
      });
      await disabledInst.client.respond({
        model: 'gemini-4-neon',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Secret off prompt' }] }],
      }, { origin: { instance: 'telemetry-off', module: 'telemetry-off', model: 'gemini-4-neon', compatibilityDomain: 'test' } });
      await new Promise(resolve => setTimeout(resolve, 60));
      await disabledInst.stop?.();
      expect(existsSync(join(disabledDir, ROBIN_QUOTA_TELEMETRY_FILE))).toBe(false);
      expect(queryCalls).toBe(0);

      // Verify default post-turn settle delay is 5s to absorb upstream billing lag.
      expect(DEFAULT_TELEMETRY_SETTLE_DELAY_MS).toBe(5_000);

      // Post-turn auto-refresh runs even when telemetry JSONL is off (debounced by settle delay), without writing JSONL.
      const autoRefreshDir = makeTempDir('ggw-e2e-auto-refresh-');
      new GatewayControl(autoRefreshDir).saveOAuthConfig(JSON.stringify(TEST_OAUTH_CFG));
      writeFileSync(join(autoRefreshDir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
        version: 2,
        profile: profileHash(TEST_OAUTH_CFG),
        primaryId: 'acct_auto_refresh',
        accounts: [{
          id: 'acct_auto_refresh',
          email: 'auto.refresh@example.com',
          accessToken: 'tok-auto',
          refreshToken: 'ref-auto',
          expiresAt: Date.now() + 3_600_000,
        }],
      }));
      const autoRefreshEntry: LLMProviderEntry = {
        kind: provider.id,
        baseUrl,
        spec: { model: 'gemini-4-neon', thinking: true },
        options: {
          protocol: 'robin',
          authMode: 'oauth',
          generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
          quotaEndpoint: ROBIN_GRPC_GET_USAGE_INFO,
          robinQuotaSettleDelayMs: 50,
        },
      };
      const autoInst = provider.create('auto-refresh-only', autoRefreshEntry, {
        stateDir: autoRefreshDir,
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        currentEntry: () => autoRefreshEntry,
        log: nullLogger(),
      });
      await autoInst.client.respond({
        model: 'gemini-4-neon',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Auto refresh turn' }] }],
      }, { origin: { instance: 'auto-refresh-only', module: 'auto-refresh-only', model: 'gemini-4-neon', compatibilityDomain: 'test' } });
      await new Promise(resolve => setTimeout(resolve, 140));
      const cachedAfterTurn = (autoInst.control as { cachedQuota: () => { supported: boolean } | null }).cachedQuota();
      await autoInst.stop?.();
      expect(cachedAfterTurn?.supported).toBe(true);
      expect(queryCalls).toBe(1);
      expect(existsSync(join(autoRefreshDir, ROBIN_QUOTA_TELEMETRY_FILE))).toBe(false);
      usageIndex = 0;

      // Enabled: start() seeds baseline, then post-turn settle records cold turn delta without leaking secrets/prompts.
      const enabledDir = makeTempDir('ggw-e2e-telemetry-on-');
      new GatewayControl(enabledDir).saveOAuthConfig(JSON.stringify(TEST_OAUTH_CFG));
      writeFileSync(join(enabledDir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
        version: 2,
        profile: profileHash(TEST_OAUTH_CFG),
        primaryId: 'acct_secret_id_42',
        accounts: [{
          id: 'acct_secret_id_42',
          email: 'alice.secret@example.com',
          accessToken: 'super-secret-oauth-token',
          refreshToken: 'super-secret-refresh-token',
          expiresAt: Date.now() + 3_600_000,
        }],
      }));
      const enabledEntry: LLMProviderEntry = {
        kind: provider.id,
        baseUrl,
        spec: { model: 'gemini-4-neon', thinking: true },
        options: {
          protocol: 'robin',
          authMode: 'oauth',
          generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
          quotaEndpoint: ROBIN_GRPC_GET_USAGE_INFO,
          robinStatefulSession: true,
          robinQuotaTelemetry: true,
          robinQuotaSettleDelayMs: 60,
        },
      };
      const enabledInst = provider.create('telemetry-on', enabledEntry, {
        stateDir: enabledDir,
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        currentEntry: () => enabledEntry,
        log: nullLogger(),
      });
      await enabledInst.start?.();
      await new Promise(resolve => setTimeout(resolve, 80));

      await enabledInst.client.respond({
        model: 'gemini-4-neon',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Top secret user message' }] }],
      }, { origin: { instance: 'telemetry-on', module: 'telemetry-on', model: 'gemini-4-neon', compatibilityDomain: 'test' } });

      // Wait for configured post-turn settle delay (60ms in test; 5s default in production).
      await new Promise(resolve => setTimeout(resolve, 180));
      await enabledInst.stop?.();

      const telemetryPath = join(enabledDir, ROBIN_QUOTA_TELEMETRY_FILE);
      expect(existsSync(telemetryPath)).toBe(true);
      const e2eRecords = readTelemetryLines(telemetryPath);
      expect(e2eRecords.length).toBeGreaterThanOrEqual(2);
      expect(e2eRecords[0]).toMatchObject({
        kind: 'baseline',
        accountTag: anonymizeAccountTag('acct_secret_id_42'),
        fiveHourUsedPct: 10,
        weeklyUsedPct: 5,
      });
      const sample = e2eRecords.find(r => r.kind === 'sample');
      expect(sample).toMatchObject({
        kind: 'sample',
        hasBaseline: true,
        turns: 1,
        sessionReuse: 'cold',
        outcome: 'completed',
        deltaFiveHourPct: 0.5,
        deltaWeeklyPct: 0.1094,
      });

      const raw = readFileSync(telemetryPath, 'utf8');
      for (const sensitive of [
        'acct_secret_id_42',
        'alice.secret@example.com',
        'super-secret-oauth-token',
        'super-secret-refresh-token',
        'Top secret user message',
        'c_secret_cid_123',
      ]) {
        expect(raw).not.toContain(sensitive);
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

function roundForTest(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
