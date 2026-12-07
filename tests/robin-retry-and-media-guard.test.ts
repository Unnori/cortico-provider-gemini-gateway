import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GenerationError } from 'cortico/core/generation.ts';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import type { Request } from 'cortico/protocol/open-responses/index.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { describe, expect, it, vi } from 'vitest';
import { findLatestMediaBatchStart, GatewayClient } from '../src/client.ts';
import { GatewayControl, ROBIN_DOWNGRADE_COOLDOWN_MS } from '../src/control.ts';
import { CustomGeminiProvider, toGeminiInput } from '../src/native.ts';
import { OAUTH_ACCOUNTS_FILE, type DesktopOAuthConfig } from '../src/oauth.ts';
import {
  frameGrpcMessage,
  lengthDelimited,
  ROBIN_GRPC_GET_USAGE_INFO,
  ROBIN_GRPC_PROCESS_QUERY,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';
import { toRobinRequest, type GeminiRequest } from '../src/shim.ts';

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function encodeRobinFrame(opts: {
  text?: string;
  thought?: string;
  responseId?: string;
  resolvedModeCategory?: number;
  fallback?: number;
  downgradeReason?: number;
  attribution?: string;
  completed?: boolean;
}): Buffer {
  const modelParts: Buffer[] = [];
  if (opts.responseId) modelParts.push(stringField(1, opts.responseId));
  if (opts.text !== undefined) modelParts.push(lengthDelimited(2, stringField(1, opts.text)));
  if (opts.thought !== undefined) modelParts.push(lengthDelimited(12, stringField(1, opts.thought)));
  const clientParts: Buffer[] = [lengthDelimited(1, Buffer.concat(modelParts))];
  if (opts.completed !== undefined) clientParts.push(varintField(9, opts.completed ? 1 : 0));
  if (opts.resolvedModeCategory !== undefined) clientParts.push(varintField(22, opts.resolvedModeCategory));
  if (opts.fallback !== undefined) clientParts.push(varintField(26, opts.fallback));
  if (opts.downgradeReason !== undefined) clientParts.push(varintField(27, opts.downgradeReason));
  if (opts.attribution) clientParts.push(stringField(30, opts.attribution));
  return frameGrpcMessage(lengthDelimited(1003, lengthDelimited(1, Buffer.concat(clientParts))));
}

const consume = async <T>(stream: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of stream) out.push(item);
  return out;
};

describe('Robin historical attachment boundary and retry stop-loss guards', () => {
  it('does not leak earlier-turn attachments when toGeminiInput merges a tool result with a new user message', () => {
    const req: Request = {
      model: 'gemini-4-neon',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'Look at this old screenshot' },
            { type: 'input_image', image_url: `data:image/png;base64,${TINY_PNG_BASE64}` },
          ],
        },
        {
          type: 'function_call',
          call_id: 'call_prev_1',
          name: 'pet_say',
          arguments: '{"text":"seen"}',
        },
        {
          type: 'function_call_output',
          call_id: 'call_prev_1',
          output: 'ok',
        },
        // New user turn starts after a previous round that ended without end_turn.
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Brand new text-only topic later' }],
        },
      ],
    };

    const converted = toGeminiInput(
      req,
      {},
      { readBlob: () => null, keepThinking: () => false },
      () => true,
    );
    // toGeminiInput merges the tool output and new user message into contents[2].
    expect(converted.contents).toHaveLength(3);
    expect(converted.contents[2].role).toBe('user');
    expect(findLatestMediaBatchStart(converted.contents)).toBe(2);

    // Pure intermediate tool turns (no plain user text) still keep the current batch's media.
    expect(findLatestMediaBatchStart([
      { role: 'user', parts: [{ text: 'Look' }, { inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }] },
      { role: 'model', parts: [{ functionCall: { name: 'read_file', id: 'c1', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'read_file', id: 'c1', response: { output: 'file body' } } }] },
    ])).toBe(0);

    // Pure intermediate tool turn that returns an image blob (without user text) also keeps media.
    expect(findLatestMediaBatchStart([
      { role: 'user', parts: [{ text: 'Inspect' }, { inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }] },
      { role: 'model', parts: [{ functionCall: { name: 'capture', id: 'c2', args: {} } }] },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'capture', id: 'c2', response: { output: 'captured' } } },
          { inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } },
        ],
      },
    ])).toBe(0);

    // Unmerged tool result followed by a separate plain user message also stops before the old model turn.
    expect(findLatestMediaBatchStart([
      { role: 'user', parts: [{ text: 'Old turn' }, { inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }] },
      { role: 'model', parts: [{ functionCall: { name: 'pet_say', id: 'c3', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'pet_say', id: 'c3', response: { output: 'ok' } } }] },
      { role: 'user', parts: [{ text: 'New user message' }] },
    ])).toBe(2);

    // Aborted/interrupted rounds still preserve the just-sent image across the interrupt marker.
    expect(findLatestMediaBatchStart([
      { role: 'user', parts: [{ text: 'Check this' }, { inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }] },
      { role: 'model', parts: [{ functionCall: { name: 'read_file', id: 'c4', args: {} } }] },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'read_file', id: 'c4', response: { output: '[not executed: interrupted by a new event]' } } },
          { text: 'Wait, look closer at that image' },
        ],
      },
    ])).toBe(0);
  });

  it('caps Robin inner failover pools and prevents Cortico outer retry multiplication via 424/409', async () => {
    type Mode =
      | 'canned-503'
      | 'refusal-422'
      | 'stalled-tool-504'
      | 'empty-502'
      | 'downgrade-all'
      | 'fast-http-502'
      | '401-then-fast-502';
    let mode: Mode = 'canned-503';
    const seenTokens: string[] = [];
    const openStreams: http2.ServerHttp2Stream[] = [];
    const server = http2.createServer();

    server.on('stream', (stream, headers) => {
      stream.on('error', () => {});
      if (headers[':path'] !== ROBIN_GRPC_PROCESS_QUERY) {
        stream.respond({ ':status': 404 });
        stream.end();
        return;
      }
      openStreams.push(stream);
      const token = String(headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      stream.resume();
      stream.on('end', () => {
        seenTokens.push(token);
        if (mode === '401-then-fast-502' && token === 'stale-tok') {
          stream.respond({ ':status': 401 });
          stream.end();
          return;
        }
        if (mode === 'fast-http-502' || mode === '401-then-fast-502') {
          stream.respond({ ':status': 502 });
          stream.end();
          return;
        }
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        if (mode === 'canned-503') {
          stream.write(encodeRobinFrame({
            responseId: 'r_canned',
            text: 'Sorry, something went wrong. Please try your request again.',
            attribution: 'Used 4 Neon model',
            completed: true,
          }));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        if (mode === 'refusal-422') {
          stream.write(encodeRobinFrame({
            responseId: 'r_refusal',
            text: "I'm sorry, I can't help with that.",
            attribution: 'Used 4 Neon model',
            completed: true,
          }));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        if (mode === 'stalled-tool-504') {
          stream.write(encodeRobinFrame({
            responseId: 'r_stall',
            text: '<tool_call>{"name":"incomplete',
            resolvedModeCategory: 3,
            completed: false,
          }));
          return;
        }
        if (mode === 'empty-502') {
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        // downgrade-all
        stream.write(encodeRobinFrame({
          responseId: 'r_down',
          text: 'Downgraded response text',
          resolvedModeCategory: 6,
          fallback: 1,
          attribution: 'Used 3.5 Flash-Lite model',
          completed: true,
        }));
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const fiveAccounts = ['acct_1', 'acct_2', 'acct_3', 'acct_4', 'acct_5'];
    const req: GeminiRequest = {
      model: 'gemini-4-neon',
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    };

    const makeClient = (accounts: string[], opts: { strict?: boolean } = {}) => new GatewayClient({
      baseUrl,
      protocol: 'robin',
      generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
      strictModelRouting: opts.strict,
      robinTransientRetryDelayMs: 0,
      robinOpenToolIdleTimeoutMs: 40,
      auth: {
        accessToken: async force => (force ? 'fresh-tok' : accounts[0] === 'stale' ? 'stale-tok' : `tok-${accounts[0]}`),
        ...(accounts.length > 1 ? {
          selectAccounts: () => accounts,
          accessTokenFor: async id => `tok-${id}`,
        } : {}),
      },
    });

    const host = {
      stateDir: '',
      secret: () => '',
      readBlob: () => null,
      keepThinking: () => false,
      log: nullLogger(),
    };
    const openReq: Request = {
      model: 'gemini-4-neon',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    };

    try {
      // 1. 5-account pool canned 503 -> capped at 2 failovers (3 attempts total, down from 5).
      mode = 'canned-503';
      seenTokens.length = 0;
      await expect(consume(makeClient(fiveAccounts).stream(req))).rejects.toMatchObject({ status: 503 });
      expect(seenTokens).toEqual(['tok-acct_1', 'tok-acct_2', 'tok-acct_3']);

      // 2. 5-account pool safety refusal 422 -> stops immediately on acct_1 without failing over to backups.
      mode = 'refusal-422';
      seenTokens.length = 0;
      await expect(consume(makeClient(fiveAccounts).stream(req))).rejects.toMatchObject({ status: 422 });
      expect(seenTokens).toEqual(['tok-acct_1']);

      // 3. 5-account pool stalled mid-<tool_call> 504 -> capped at 1 failover (2 attempts total); single account runs 1 attempt only.
      mode = 'stalled-tool-504';
      seenTokens.length = 0;
      await expect(consume(makeClient(fiveAccounts).stream(req))).rejects.toMatchObject({ status: 504 });
      expect(seenTokens).toEqual(['tok-acct_1', 'tok-acct_2']);

      seenTokens.length = 0;
      await expect(consume(makeClient(['single']).stream(req))).rejects.toMatchObject({ status: 504 });
      expect(seenTokens).toEqual(['tok-single']);

      // 4. 5-account pool pre-output empty 502 -> capped at 1 failover (2 attempts total).
      mode = 'empty-502';
      seenTokens.length = 0;
      await expect(consume(makeClient(fiveAccounts).stream(req))).rejects.toMatchObject({ status: 502 });
      expect(seenTokens).toEqual(['tok-acct_1', 'tok-acct_2']);

      // 5. Downgrade failover caps: strict mode <= 1 failover (2 total), standard mode <= 2 failovers (3 total), both reject with non-retryable 409.
      mode = 'downgrade-all';
      seenTokens.length = 0;
      await expect(consume(makeClient(fiveAccounts, { strict: true }).stream(req))).rejects.toMatchObject({ status: 409 });
      expect(seenTokens).toEqual(['tok-acct_1', 'tok-acct_2']);

      seenTokens.length = 0;
      await expect(consume(makeClient(fiveAccounts).stream(req))).rejects.toMatchObject({ status: 409 });
      expect(seenTokens).toEqual(['tok-acct_1', 'tok-acct_2', 'tok-acct_3']);

      // 6. CustomGeminiProvider.respond() demotes exhausted multi-attempt Robin 5xx to non-retryable 424
      //    so Cortico Core does not resubmit 2 more times, while preserving real attempt statuses in error.attempts.
      mode = 'canned-503';
      seenTokens.length = 0;
      const singleProvider = new CustomGeminiProvider('gemini-gateway', makeClient(['single']), host, () => () => true);
      let caughtCanned: unknown;
      try {
        await singleProvider.respond(openReq);
      } catch (err) {
        caughtCanned = err;
      }
      expect(caughtCanned).toBeInstanceOf(GenerationError);
      const genCanned = caughtCanned as GenerationError;
      expect(genCanned.status).toBe(424);
      expect(genCanned.attempts.map(a => a.status)).toEqual([503, 503]);
      expect(seenTokens).toEqual(['tok-single', 'tok-single']);

      // 7. Single-account stalled mid-<tool_call> 504 (already generated wire text & hit idle cutoff) -> outer 424 (1 call total).
      mode = 'stalled-tool-504';
      seenTokens.length = 0;
      let caughtStall: unknown;
      try {
        await singleProvider.respond(openReq);
      } catch (err) {
        caughtStall = err;
      }
      expect(caughtStall).toBeInstanceOf(GenerationError);
      const genStall = caughtStall as GenerationError;
      expect(genStall.status).toBe(424);
      expect(genStall.attempts.map(a => a.status)).toEqual([504]);
      expect(seenTokens).toEqual(['tok-single']);

      // 8. Genuine fast pre-generation HTTP 502 (single attempt, no wire text, no timeout) keeps retryable 502 for Cortico backoff.
      mode = 'fast-http-502';
      seenTokens.length = 0;
      let caughtFast502: unknown;
      try {
        await singleProvider.respond(openReq);
      } catch (err) {
        caughtFast502 = err;
      }
      expect(caughtFast502).toBeInstanceOf(GenerationError);
      expect((caughtFast502 as GenerationError).status).toBe(502);
      expect((caughtFast502 as GenerationError).attempts.map(a => a.status)).toEqual([502]);

      // 9. Single 401 token refresh + fast pre-generation HTTP 502 still counts as only 1 generation attempt -> keeps retryable 502.
      mode = '401-then-fast-502';
      seenTokens.length = 0;
      const refreshProvider = new CustomGeminiProvider('gemini-gateway', makeClient(['stale']), host, () => () => true);
      let caughtRefresh502: unknown;
      try {
        await refreshProvider.respond(openReq);
      } catch (err) {
        caughtRefresh502 = err;
      }
      expect(caughtRefresh502).toBeInstanceOf(GenerationError);
      expect((caughtRefresh502 as GenerationError).status).toBe(502);
      expect((caughtRefresh502 as GenerationError).attempts.map(a => a.status)).toEqual([401, 502]);
    } finally {
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('escalates consecutive Robin downgrade cooldowns, aligns quota exhaustion to 5h resetsAt, and avoids exhausted accounts in failover/round-robin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-downgrade-cooldown-'));
    const oauthConfig: DesktopOAuthConfig = {
      clientId: 'downgrade-client.apps.googleusercontent.com',
      clientSecret: 'test-secret',
      authEndpoint: 'https://accounts.google.com/o/oauth2/auth',
      tokenEndpoint: 'https://www.googleapis.com/oauth2/v4/token',
      scopes: ['openid'],
    };
    const profileHash = createHash('sha256')
      .update(JSON.stringify([
        oauthConfig.clientId,
        new URL(oauthConfig.authEndpoint).href,
        new URL(oauthConfig.tokenEndpoint).href,
        [...oauthConfig.scopes].sort(),
      ]))
      .digest('hex');

    const encodeFloat32 = (field: number, value: number): Buffer => {
      const buf = Buffer.alloc(4);
      buf.writeFloatLE(value, 0);
      return Buffer.concat([Buffer.from([(field << 3) | 5]), buf]);
    };
    const encodeUsageWithReset = (tier: number, fiveHrUsed: number, resetEpochSec: number): Buffer => {
      const ts1 = Buffer.concat([varintField(1, resetEpochSec), varintField(2, 0)]);
      const ts2 = Buffer.concat([varintField(1, resetEpochSec + 7 * 86_400), varintField(2, 0)]);
      const row1 = Buffer.concat([lengthDelimited(1, ts1), encodeFloat32(2, fiveHrUsed), stringField(3, '5-hour')]);
      const row2 = Buffer.concat([lengthDelimited(1, ts2), encodeFloat32(2, 0.2), stringField(3, 'Weekly')]);
      const group = Buffer.concat([varintField(1, 1), lengthDelimited(2, row1), lengthDelimited(2, row2)]);
      return Buffer.concat([varintField(2, tier), lengthDelimited(3, group)]);
    };

    const quotaServer = http2.createServer();
    let fiveHourResetAtMs = 0;
    quotaServer.on('stream', (stream, headers) => {
      stream.on('error', () => {});
      const auth = String(headers.authorization ?? '');
      stream.resume();
      stream.on('end', () => {
        if (headers[':path'] !== ROBIN_GRPC_GET_USAGE_INFO) {
          stream.respond({ ':status': 404 });
          stream.end();
          return;
        }
        const usedRatio = auth.includes('tok-a') ? 1.0 : 0.1;
        const payload = encodeUsageWithReset(2, usedRatio, Math.floor(fiveHourResetAtMs / 1000));
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(frameGrpcMessage(payload));
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    });

    await new Promise<void>(resolve => quotaServer.listen(0, '127.0.0.1', resolve));
    const port = (quotaServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const realNow = Date.now();
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-03T15:30:00.000Z'));
      const tokenExpiresAt = Math.max(realNow, Date.now()) + 86_400_000;

      writeFileSync(join(dir, 'desktop-oauth.json'), JSON.stringify(oauthConfig));
      writeFileSync(join(dir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
        version: 1,
        profile: profileHash,
        primaryId: 'acct_a',
        accounts: [
          { id: 'acct_a', accessToken: 'tok-a', refreshToken: 'ra', expiresAt: tokenExpiresAt, email: 'a@example.com', addedAt: '2026-12-01T00:00:00Z' },
          { id: 'acct_b', accessToken: 'tok-b', refreshToken: 'rb', expiresAt: tokenExpiresAt, email: 'b@example.com', addedAt: '2026-12-01T00:01:00Z' },
        ],
      }));

      const ctrl = new GatewayControl(dir);

      // 1. Consecutive downgrade backoff without quota cache: 5m -> 15m -> 30m, deduplicating rapid double-signals (<2s).
      const d1 = ctrl.recordAccountDowngradeCooldown('acct_a', 'downgradeReason=6 (Used auto model selection)');
      expect(d1).toBe(ROBIN_DOWNGRADE_COOLDOWN_MS); // 5m
      const d1Dup = ctrl.recordAccountDowngradeCooldown('acct_a', 'downgradeReason=6 (Used auto model selection)');
      expect(d1Dup).toBe(ROBIN_DOWNGRADE_COOLDOWN_MS); // deduped, stays 5m

      vi.advanceTimersByTime(5 * 60_000 + 1_000);
      const d2 = ctrl.recordAccountDowngradeCooldown('acct_a', 'downgradeReason=6 (Used auto model selection)');
      expect(d2).toBe(15 * 60_000); // 15m

      vi.advanceTimersByTime(15 * 60_000 + 1_000);
      const d3 = ctrl.recordAccountDowngradeCooldown('acct_a', 'downgradeReason=6 (Used auto model selection)');
      expect(d3).toBe(30 * 60_000); // 30m

      // Success clears consecutive backoff counter cleanly.
      ctrl.clearAccountCooldown('acct_a');
      vi.useRealTimers();
      const dAfterClear = ctrl.recordAccountDowngradeCooldown('acct_a', 'downgradeReason=6 (Used auto model selection)');
      expect(dAfterClear).toBe(ROBIN_DOWNGRADE_COOLDOWN_MS); // back to 5m

      // 2. Refreshing quota while quota-downgrade cooldown is active extends cooldown to 5h resetsAt (~45m, capped at 60m).
      fiveHourResetAtMs = Date.now() + 45 * 60_000;
      const entry: LLMProviderEntry = {
        kind: 'gemini-gateway',
        baseUrl,
        options: {
          protocol: 'robin',
          authMode: 'oauth',
          quotaEndpoint: ROBIN_GRPC_GET_USAGE_INFO,
        },
      };
      const snap1 = await ctrl.queryQuota(entry, { secret: () => '' });
      expect(snap1.accounts?.every(a => !a.error)).toBe(true);
      const extendedRemainingMs = (ctrl.getAccountRuntime('acct_a').cooldownUntil ?? 0) - Date.now();
      expect(extendedRemainingMs).toBeGreaterThan(44 * 60_000);
      expect(extendedRemainingMs).toBeLessThanOrEqual(46 * 60_000);

      // 3. If resetsAt is > 60m away (e.g. 3h), quota cooldown caps cleanly at 60m.
      fiveHourResetAtMs = Date.now() + 3 * 60 * 60_000;
      const snap2 = await ctrl.queryQuota(entry, { secret: () => '' });
      expect(snap2.accounts?.every(a => !a.error)).toBe(true);
      const cappedRemainingMs = (ctrl.getAccountRuntime('acct_a').cooldownUntil ?? 0) - Date.now();
      expect(cappedRemainingMs).toBeGreaterThan(59 * 60_000);
      expect(cappedRemainingMs).toBeLessThanOrEqual(60 * 60_000 + 2_000);

      // 4. Even after temporary cooldown is cleared, failover & round-robin avoid acct_a while cached 5h quota is <= 5% and not yet reset.
      ctrl.clearAccountCooldown('acct_a');
      expect(ctrl.pickAccountOrder('failover')).toEqual(['acct_b', 'acct_a']);
      expect(ctrl.pickAccountOrder('round-robin')).toEqual(['acct_b', 'acct_a']);

      // 5. Once fiveHour resetsAt passes, acct_a automatically returns to primary position in failover mode!
      fiveHourResetAtMs = Date.now() - 10_000;
      await ctrl.queryQuota(entry, { secret: () => '' });
      expect(ctrl.pickAccountOrder('failover')).toEqual(['acct_a', 'acct_b']);
    } finally {
      vi.useRealTimers();
      await new Promise<void>(resolve => quotaServer.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds gentle end_turn batching hint to ROBIN_TOOL_PROTOCOL only when end_turn is declared', async () => {
    const withEndTurn = await toRobinRequest({
      model: 'gemini-4-hydrogen',
      tools: [{
        functionDeclarations: [
          { name: 'pet_say', parametersJsonSchema: { type: 'object' } },
          { name: 'end_turn', parametersJsonSchema: { type: 'object' } },
        ],
      }],
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    });
    expect(withEndTurn.query.text).toContain('<tool_protocol>');
    expect(withEndTurn.query.text).toContain('append <tool_call>{"name":"end_turn","args":{}}</tool_call>');

    const withoutEndTurn = await toRobinRequest({
      model: 'gemini-4-hydrogen',
      tools: [{
        functionDeclarations: [
          { name: 'lookup', parametersJsonSchema: { type: 'object' } },
        ],
      }],
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    });
    expect(withoutEndTurn.query.text).toContain('<tool_protocol>');
    expect(withoutEndTurn.query.text).not.toContain('end_turn');
  });
});
