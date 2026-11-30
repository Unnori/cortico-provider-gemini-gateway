import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { describe, expect, it } from 'vitest';
import { GatewayControl } from '../src/control.ts';
import provider from '../src/index.ts';
import { OAUTH_ACCOUNTS_FILE, type DesktopOAuthConfig } from '../src/oauth.ts';
import {
  frameGrpcMessage,
  lengthDelimited,
  ROBIN_GRPC_PROCESS_QUERY,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';
import { detectRobinDowngrade, isRobinThinkingClampOnly } from '../src/robin-models.ts';

const TEST_OAUTH_CFG: DesktopOAuthConfig = {
  clientId: 'downgrade-fix-test.apps.googleusercontent.com',
  clientSecret: 'test-secret',
  authEndpoint: 'https://accounts.google.com/o/oauth2/auth',
  tokenEndpoint: 'https://www.googleapis.com/oauth2/v4/token',
  scopes: ['openid', 'email'],
  redirectHost: 'localhost',
  redirectPath: '',
};

function profileHash(cfg: DesktopOAuthConfig): string {
  return createHash('sha256').update(JSON.stringify([
    cfg.clientId, new URL(cfg.authEndpoint).href, new URL(cfg.tokenEndpoint).href, [...cfg.scopes].sort(),
  ])).digest('hex');
}

function encodeRobinFrame(
  text: string,
  opts: {
    attribution: string;
    downgradeReason?: number;
    fallback?: number;
    resolvedModeCategory?: number;
    resolvedThinkingLevel?: number;
  },
): Buffer {
  const model = Buffer.concat([stringField(1, 'r_1'), lengthDelimited(2, stringField(1, text))]);
  const parts: Buffer[] = [
    lengthDelimited(1, model),
    lengthDelimited(2, stringField(1, 'c_test_1')),
    varintField(9, 1),
    stringField(30, opts.attribution),
  ];
  if (opts.fallback !== undefined) parts.push(varintField(11, opts.fallback));
  if (opts.downgradeReason !== undefined) parts.push(varintField(31, opts.downgradeReason));
  if (opts.resolvedModeCategory !== undefined) parts.push(varintField(41, opts.resolvedModeCategory));
  if (opts.resolvedThinkingLevel !== undefined) parts.push(varintField(42, opts.resolvedThinkingLevel));
  return lengthDelimited(1003, lengthDelimited(1, Buffer.concat(parts)));
}

async function createPoolFixture(
  accountCount: number,
  replyForToken: (token: string, callIndex: number) => Buffer,
) {
  const dir = mkdtempSync(join(tmpdir(), 'ggw-downgrade-fix-'));
  const seenTokens: string[] = [];
  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    const token = String(headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    stream.resume();
    stream.on('end', () => {
      if (headers[':path'] === ROBIN_GRPC_PROCESS_QUERY) {
        seenTokens.push(token);
        const payload = replyForToken(token, seenTokens.length);
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(frameGrpcMessage(payload));
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
        return;
      }
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  new GatewayControl(dir).saveOAuthConfig(JSON.stringify(TEST_OAUTH_CFG));
  const accounts = Array.from({ length: accountCount }, (_, i) => {
    const label = String.fromCharCode(65 + i);
    return {
      id: `acct_${label}`,
      email: `${label.toLowerCase()}@example.com`,
      accessToken: `tok-${label}`,
      refreshToken: `ref-${label}`,
      expiresAt: Date.now() + 3_600_000,
    };
  });
  writeFileSync(join(dir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
    version: 2,
    profile: profileHash(TEST_OAUTH_CFG),
    primaryId: 'acct_A',
    accounts,
  }));

  const entry: LLMProviderEntry = {
    kind: 'gemini-gateway',
    baseUrl: `http://127.0.0.1:${port}`,
    spec: { model: 'gemini-4-neon', thinking: true, reasoningEffort: 'medium' },
    options: {
      protocol: 'robin',
      authMode: 'oauth',
      accountRouting: 'failover',
      generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
    },
  };

  const instance = provider.create('gemini-gateway', entry, {
    stateDir: dir,
    log: nullLogger(),
    secret: () => '',
    readBlob: () => null,
    keepThinking: () => true,
    currentEntry: () => entry,
  });

  return {
    seenTokens,
    instance,
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Robin thinking-clamp vs model-downgrade handling', () => {
  it('distinguishes same-mode thinking-depth clamp (downgradeReason=8) from true model downgrades', () => {
    expect(isRobinThinkingClampOnly({
      requestedModel: 'gemini-4-neon',
      requestedModeCategory: 3,
      resolvedModeCategory: 3,
      downgradeReason: 8,
      attribution: 'Used 4 Neon model',
    })).toBe(true);
    expect(detectRobinDowngrade({
      requestedModel: 'gemini-4-neon',
      requestedModeCategory: 3,
      resolvedModeCategory: 3,
      downgradeReason: 8,
      attribution: 'Used 4 Neon model',
    })).toBeNull();

    // Cross-tier downgradeReason=8 (e.g. Carbon -> Neon, or Neon -> 3.1 Pro, or missing resolvedModeCategory) still triggers downgrade.
    expect(isRobinThinkingClampOnly({
      requestedModel: 'gemini-4-carbon',
      requestedModeCategory: 8,
      resolvedModeCategory: 3,
      downgradeReason: 8,
      attribution: 'Used 4 Neon model',
    })).toBe(false);
    expect(detectRobinDowngrade({
      requestedModel: 'gemini-4-carbon',
      requestedModeCategory: 8,
      resolvedModeCategory: 3,
      downgradeReason: 8,
      attribution: 'Used 4 Neon model',
    })).toContain('downgradeReason=8');

    expect(detectRobinDowngrade({
      requestedModel: 'gemini-4-neon',
      requestedModeCategory: 3,
      resolvedModeCategory: 3,
      downgradeReason: 8,
      attribution: 'Used 3.1 Pro model',
    })).toContain('downgradeReason=8');

    expect(detectRobinDowngrade({
      requestedModel: 'gemini-4-neon',
      requestedModeCategory: 3,
      resolvedModeCategory: 3,
      fallback: 1,
      downgradeReason: 8,
      attribution: 'Used 4 Neon model',
    })).toContain('fallback=1');

    expect(detectRobinDowngrade({
      requestedModel: 'gemini-4-neon',
      requestedModeCategory: 3,
      resolvedModeCategory: 6,
      downgradeReason: 6,
      attribution: 'Used auto model selection',
    })).toContain('downgradeReason=6');
  });

  it('accepts same-mode Neon thinking clamp (downgradeReason=8) without failover or cooldown', async () => {
    const fixture = await createPoolFixture(3, () => encodeRobinFrame('ok from neon low', {
      attribution: 'Used 4 Neon model',
      downgradeReason: 8,
      resolvedModeCategory: 3,
      resolvedThinkingLevel: 1,
    }));
    try {
      const req = {
        model: 'gemini-4-neon',
        input: [{ type: 'message' as const, role: 'user' as const, content: [{ type: 'input_text' as const, text: 'hi' }] }],
        thinking: true,
        reasoningEffort: 'medium' as const,
      };
      const opts = {
        origin: { instance: 'gemini-gateway', module: 'gemini-gateway', model: 'gemini-4-neon', compatibilityDomain: 'test' },
      };

      const g1 = await fixture.instance.client.respond(req, opts);
      expect(g1.attempts).toHaveLength(1);
      expect(fixture.seenTokens).toEqual(['tok-A']);

      const g2 = await fixture.instance.client.respond(req, opts);
      expect(g2.attempts).toHaveLength(1);
      expect(fixture.seenTokens).toEqual(['tok-A', 'tok-A']);
      expect(fixture.instance.control.oauth.isAccountCoolingDown('acct_A')).toBe(false);

      const summary = fixture.instance.control.robinRouteSummary('gemini-4-neon');
      expect(summary?.routeMismatch).toBe(false);
      expect(summary?.downgraded).toBe(false);
      expect(summary?.lastResolvedModeCategory).toBe(3);
      expect(summary?.lastResolvedThinkingLevel).toBe(1);
      expect(summary?.lastDowngradeReason).toBe(8);
    } finally {
      await fixture.close();
    }
  });

  it('fails over to healthy backup on downgradeReason=6, then skips cascading into already-cooled backups', async () => {
    // 1. Healthy backup acct_B recovers from acct_A's downgradeReason=6.
    const mixed = await createPoolFixture(2, token => {
      if (token === 'tok-A') {
        return encodeRobinFrame('auto fallback', {
          attribution: 'Used auto model selection',
          downgradeReason: 6,
          resolvedModeCategory: 6,
          resolvedThinkingLevel: 1,
        });
      }
      return encodeRobinFrame('ok neon medium', {
        attribution: 'Used 4 Neon Medium model',
        resolvedModeCategory: 3,
        resolvedThinkingLevel: 4,
      });
    });
    try {
      const req = {
        model: 'gemini-4-neon',
        input: [{ type: 'message' as const, role: 'user' as const, content: [{ type: 'input_text' as const, text: 'hi' }] }],
      };
      const opts = {
        origin: { instance: 'gemini-gateway', module: 'gemini-gateway', model: 'gemini-4-neon', compatibilityDomain: 'test' },
      };
      const res = await mixed.instance.client.respond(req, opts);
      expect(res.attempts).toHaveLength(2);
      expect(mixed.seenTokens).toEqual(['tok-A', 'tok-B']);
      expect(mixed.instance.control.oauth.isAccountCoolingDown('acct_A')).toBe(true);
      expect(mixed.instance.control.oauth.isAccountCoolingDown('acct_B')).toBe(false);
    } finally {
      await mixed.close();
    }

    // 2. Pool-wide downgradeReason=6: Turn 1 probes A -> B -> C; Turn 2 avoids cascade and rotates cleanly.
    const poolWide = await createPoolFixture(3, () => encodeRobinFrame('auto fallback', {
      attribution: 'Used auto model selection',
      downgradeReason: 6,
      resolvedModeCategory: 6,
      resolvedThinkingLevel: 1,
    }));
    try {
      const req = {
        model: 'gemini-4-neon',
        input: [{ type: 'message' as const, role: 'user' as const, content: [{ type: 'input_text' as const, text: 'hi' }] }],
      };
      const opts = {
        origin: { instance: 'gemini-gateway', module: 'gemini-gateway', model: 'gemini-4-neon', compatibilityDomain: 'test' },
      };

      const t1 = await poolWide.instance.client.respond(req, opts);
      expect(t1.attempts).toHaveLength(3);
      expect(poolWide.seenTokens).toEqual(['tok-A', 'tok-B', 'tok-C']);

      // Turn 2: all accounts already cooled -> single attempt on oldest-cooled acct_A, no 503 cascade.
      const t2 = await poolWide.instance.client.respond(req, opts);
      expect(t2.attempts).toHaveLength(1);
      expect(poolWide.seenTokens).toEqual(['tok-A', 'tok-B', 'tok-C', 'tok-A']);

      // Turn 3: acct_A refreshed its cooldown to newest -> rotates cleanly to tok-B in 1 attempt.
      const t3 = await poolWide.instance.client.respond(req, opts);
      expect(t3.attempts).toHaveLength(1);
      expect(poolWide.seenTokens).toEqual(['tok-A', 'tok-B', 'tok-C', 'tok-A', 'tok-B']);
    } finally {
      await poolWide.close();
    }
  });
});
