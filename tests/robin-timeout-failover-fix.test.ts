import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyRobinCannedRejection,
  GatewayClient,
  shouldHoldRobinCannedCandidate,
} from '../src/client.ts';
import { GatewayControl } from '../src/control.ts';
import { configuration } from '../src/options.ts';
import provider from '../src/index.ts';
import { OAUTH_ACCOUNTS_FILE, type DesktopOAuthConfig } from '../src/oauth.ts';
import {
  frameGrpcMessage,
  lengthDelimited,
  ROBIN_GRPC_PROCESS_QUERY,
  streamRobinGrpc,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';
import {
  resolveRobinGenerationTimeoutMs,
  resolveRobinStreamTimeouts,
  ROBIN_DEFAULT_GENERATION_TIMEOUT_MS,
  ROBIN_LONG_GRACE_TIMEOUT_MS,
} from '../src/robin-stream-helpers.ts';
import { isLongGraceArmed, setLongGraceArmed } from '../src/state.ts';
import { type GeminiPart, type GeminiRequest } from '../src/shim.ts';

function encodeProcessQueryResponse(opts: {
  text?: string;
  thought?: string;
  responseId?: string;
  conversationId?: string;
  attribution?: string;
  completed?: boolean;
}): Buffer {
  const modelParts: Buffer[] = [];
  if (opts.responseId) modelParts.push(stringField(1, opts.responseId));
  if (opts.text !== undefined) modelParts.push(lengthDelimited(2, stringField(1, opts.text)));
  if (opts.thought !== undefined) modelParts.push(lengthDelimited(12, stringField(1, opts.thought)));
  const clientParts: Buffer[] = [lengthDelimited(1, Buffer.concat(modelParts))];
  if (opts.conversationId) clientParts.push(lengthDelimited(2, stringField(1, opts.conversationId)));
  if (opts.completed !== undefined) clientParts.push(varintField(9, opts.completed ? 1 : 0));
  if (opts.attribution) clientParts.push(stringField(30, opts.attribution));
  return lengthDelimited(1003, lengthDelimited(1, Buffer.concat(clientParts)));
}

const consume = async <T>(stream: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of stream) out.push(item);
  return out;
};

const TEST_OAUTH_CFG: DesktopOAuthConfig = {
  clientId: 'robin-timeout-fix-test.apps.googleusercontent.com',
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

describe('Robin first-progress timeout, 504/502 failover cooldown, and safety refusal coverage', () => {
  it('fires 504 quickly via firstProgressTimeoutMs on HTTP 200 black-hole/heartbeat hangs, while preserving long-thinking streams', async () => {
    type Mode = 'zero-frames' | 'heartbeat-only' | 'long-thinking-then-text' | 'text-clears-first-progress';
    let mode: Mode = 'zero-frames';
    const openStreams: http2.ServerHttp2Stream[] = [];
    const intervals: ReturnType<typeof setInterval>[] = [];
    const server = http2.createServer();

    server.on('stream', (stream, headers) => {
      stream.on('error', () => {});
      if (headers[':path'] !== ROBIN_GRPC_PROCESS_QUERY) {
        stream.respond({ ':status': 404 });
        stream.end();
        return;
      }
      openStreams.push(stream);
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        if (mode === 'zero-frames') {
          // HTTP 200 headers sent, zero frames ever written.
          return;
        }
        if (mode === 'heartbeat-only') {
          const iv = setInterval(() => {
            if (stream.closed || stream.destroyed) {
              clearInterval(iv);
              return;
            }
            stream.write(frameGrpcMessage(lengthDelimited(1014, Buffer.from('hb'))));
          }, 30);
          intervals.push(iv);
          return;
        }
        if (mode === 'long-thinking-then-text') {
          // Periodic thought progress every 70ms (< firstProgressTimeoutMs=140ms) for 280ms total (> 140ms), then visible text.
          const send = (opts: Parameters<typeof encodeProcessQueryResponse>[0]) => {
            if (stream.closed || stream.destroyed) return;
            stream.write(frameGrpcMessage(encodeProcessQueryResponse({ responseId: 'rc_think', ...opts })));
          };
          send({ thought: 'step 1...' });
          setTimeout(() => send({ thought: 'step 1... step 2...' }), 70);
          setTimeout(() => send({ thought: 'step 1... step 2... step 3...' }), 140);
          setTimeout(() => send({ thought: 'step 1... step 2... step 3... step 4...' }), 210);
          setTimeout(() => {
            if (stream.closed || stream.destroyed) return;
            send({ thought: 'step 1... step 2... step 3... step 4...', text: '思考完成啦', completed: true });
            stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
            stream.end();
          }, 270);
          return;
        }
        // text-clears-first-progress: visible text arrives quickly, then pauses 180ms (> firstProgressTimeoutMs=100ms, < textIdleTimeoutMs=350ms).
        stream.write(frameGrpcMessage(encodeProcessQueryResponse({
          responseId: 'rc_text_pause',
          text: '前半段',
          completed: false,
        })));
        setTimeout(() => {
          if (stream.closed || stream.destroyed) return;
          stream.write(frameGrpcMessage(encodeProcessQueryResponse({
            responseId: 'rc_text_pause',
            text: '前半段和后半段',
            completed: true,
          })));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
        }, 180);
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Direct streamRobinGrpc on HTTP 200 zero-frame hang -> 504 well before total timeoutMs.
      const t0 = Date.now();
      await expect(consume(streamRobinGrpc({
        baseUrl,
        headers: new Headers({ authorization: 'Bearer tok-1' }),
        userText: 'hi',
        model: 'gemini-4-neon',
        timeoutMs: 5_000,
        firstProgressTimeoutMs: 120,
      }))).rejects.toMatchObject({
        name: 'GatewayError',
        status: 504,
        message: expect.stringContaining('timed out waiting for progress'),
      });
      expect(Date.now() - t0).toBeLessThan(1_000);

      // 2. Empty heartbeat frames do NOT reset firstProgressTimer.
      mode = 'heartbeat-only';
      const t1 = Date.now();
      await expect(consume(streamRobinGrpc({
        baseUrl,
        headers: new Headers({ authorization: 'Bearer tok-1' }),
        userText: 'hb',
        model: 'gemini-4-neon',
        timeoutMs: 5_000,
        firstProgressTimeoutMs: 120,
      }))).rejects.toMatchObject({
        status: 504,
        message: expect.stringContaining('timed out waiting for progress'),
      });
      expect(Date.now() - t1).toBeLessThan(1_000);

      // 3. firstProgressTimeoutMs <= 0 disables progress timeout (aborted by signal or total timeoutMs).
      mode = 'zero-frames';
      await expect(consume(streamRobinGrpc({
        baseUrl,
        headers: new Headers({ authorization: 'Bearer tok-1' }),
        userText: 'disabled',
        model: 'gemini-4-neon',
        timeoutMs: 180,
        firstProgressTimeoutMs: 0,
      }))).rejects.toMatchObject({
        status: 504,
        message: expect.stringContaining('Robin gRPC stream timed out'),
      });

      // 4. Legitimate long-thinking stream (> firstProgressTimeoutMs total) survives because thought chunks reset progress timer.
      mode = 'long-thinking-then-text';
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinFirstProgressTimeoutMs: 140,
        robinTextIdleTimeoutMs: 350,
        auth: { accessToken: async () => 'tok-1' },
      });
      const thinkReq: GeminiRequest = {
        model: 'gemini-4-neon',
        contents: [{ role: 'user', parts: [{ text: 'think hard' }] }],
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      };
      const thinkChunks = await consume(client.stream(thinkReq));
      const thinkParts = thinkChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []);
      expect(thinkParts.filter(p => p.thought).map(p => p.text).join('')).toBe('step 1... step 2... step 3... step 4...');
      expect(thinkParts.filter(p => !p.thought).map(p => p.text).join('')).toBe('思考完成啦');
      expect(thinkChunks.at(-1)?.candidates?.[0]?.finishReason).toBe('STOP');

      // 5. Once visible text starts arriving, firstProgressTimer is cleared and textIdleTimeoutMs governs instead.
      mode = 'text-clears-first-progress';
      const textPauseClient = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinFirstProgressTimeoutMs: 100,
        robinTextIdleTimeoutMs: 350,
        auth: { accessToken: async () => 'tok-1' },
      });
      const textChunks = await consume(textPauseClient.stream({
        model: 'gemini-4-neon',
        contents: [{ role: 'user', parts: [{ text: 'pause after text' }] }],
      }));
      expect(
        textChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join(''),
      ).toBe('前半段和后半段');
    } finally {
      for (const iv of intervals) clearInterval(iv);
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('fails over and applies 90s cooldown on 504 timeout, 502 truncated stream, and !received empty stream when !observed, but never after partial output', async () => {
    type Scenario = '504-hang' | '504-grpc-deadline' | '502-truncated' | '502-empty' | 'partial-then-502' | 'thought-then-504';
    let scenario: Scenario = '504-hang';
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
        if (token === 'tok-A') {
          if (scenario === '504-hang') {
            stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
            return;
          }
          if (scenario === '504-grpc-deadline') {
            stream.respond({
              ':status': 200,
              'content-type': 'application/grpc',
              'grpc-status': '4',
              'grpc-message': 'Deadline Exceeded',
            }, { endStream: true });
            return;
          }
          if (scenario === '502-truncated') {
            stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
            // Write incomplete gRPC frame header + 1 byte, then close stream -> Truncated gRPC stream (502).
            stream.write(Buffer.from([0, 0, 0, 0, 10, 0x08]));
            stream.end();
            return;
          }
          if (scenario === '502-empty') {
            stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
            stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
            stream.end();
            return;
          }
          if (scenario === 'partial-then-502') {
            stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
            stream.write(frameGrpcMessage(encodeProcessQueryResponse({
              responseId: 'rc_partial',
              text: '已输出一半的正文',
              completed: false,
            })));
            setTimeout(() => {
              if (!stream.closed && !stream.destroyed) stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
            }, 25);
            return;
          }
          if (scenario === 'thought-then-504') {
            // Thought chunk yielded (observed = true), then stream closes without visible text/completion -> client.ts:934 throws 504.
            stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
            stream.write(frameGrpcMessage(encodeProcessQueryResponse({
              responseId: 'rc_thought_504',
              thought: '先想一下...',
              completed: false,
            })));
            stream.end();
            return;
          }
        }
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(frameGrpcMessage(encodeProcessQueryResponse({
          responseId: 'rc_ok_b',
          text: `ok from ${token}`,
          completed: true,
        })));
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const req: GeminiRequest = { model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: 'ping' }] }] };

    try {
      // 1. Direct GatewayClient failover tests across 504 timeout, 502 truncated, 502 !received, and partial-observed guard.
      const failures: { accountId: string; status: number | null; detail?: string }[] = [];
      const successes: string[] = [];
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinFirstProgressTimeoutMs: 90,
        auth: {
          accessToken: async () => 'tok-A',
          selectAccounts: () => ['acct_A', 'acct_B'],
          accessTokenFor: async id => (id === 'acct_A' ? 'tok-A' : 'tok-B'),
          onAccountFailure: (accountId, status, detail) => failures.push({ accountId, status, detail }),
          onAccountSuccess: accountId => successes.push(accountId),
        },
      });

      // 1a. 504 timeout (!observed) -> fails over to acct_B.
      scenario = '504-hang';
      const r504 = await consume(client.stream(req));
      expect(r504.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text).join('')).toBe('ok from tok-B');
      expect(seenTokens).toEqual(['tok-A', 'tok-B']);
      expect(failures).toEqual([expect.objectContaining({ accountId: 'acct_A', status: 504 })]);
      expect(successes).toEqual(['acct_B']);

      // 1b. 502 truncated stream (!observed) -> fails over to acct_B.
      scenario = '502-truncated';
      seenTokens.length = 0;
      failures.length = 0;
      successes.length = 0;
      const rTrunc = await consume(client.stream(req));
      expect(rTrunc.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text).join('')).toBe('ok from tok-B');
      expect(seenTokens).toEqual(['tok-A', 'tok-B']);
      expect(failures).toEqual([expect.objectContaining({ accountId: 'acct_A', status: 502 })]);
      expect(successes).toEqual(['acct_B']);

      // 1c. !received empty stream -> throws GatewayError(502) preserving exact detail substring, fails over to acct_B.
      scenario = '502-empty';
      seenTokens.length = 0;
      failures.length = 0;
      successes.length = 0;
      const rEmpty = await consume(client.stream(req));
      expect(rEmpty.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text).join('')).toBe('ok from tok-B');
      expect(seenTokens).toEqual(['tok-A', 'tok-B']);
      expect(failures).toEqual([expect.objectContaining({
        accountId: 'acct_A',
        status: 502,
        detail: expect.stringContaining('Gemini gateway stream ended without a complete response'),
      })]);
      expect(successes).toEqual(['acct_B']);

      // 1d. Single-account mode (!hasNextAccount): throws GatewayError(502/504) without extra failover/retry.
      const singleClient = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinFirstProgressTimeoutMs: 90,
        auth: {
          accessToken: async () => 'tok-A',
          selectAccounts: () => ['acct_A'],
          accessTokenFor: async () => 'tok-A',
        },
      });
      seenTokens.length = 0;
      await expect(consume(singleClient.stream(req))).rejects.toMatchObject({
        name: 'GatewayError',
        status: 502,
        message: expect.stringContaining('Gemini gateway stream ended without a complete response'),
      });
      expect(seenTokens).toEqual(['tok-A']);

      scenario = '504-hang';
      seenTokens.length = 0;
      await expect(consume(singleClient.stream(req))).rejects.toMatchObject({
        name: 'GatewayError',
        status: 504,
        message: expect.stringContaining('timed out waiting for progress'),
      });
      expect(seenTokens).toEqual(['tok-A']);

      // 1e. Partial output already observed -> 502/504 MUST NOT failover or record account failure cooldown.
      scenario = 'partial-then-502';
      seenTokens.length = 0;
      failures.length = 0;
      successes.length = 0;
      const partialEmitted: string[] = [];
      await expect((async () => {
        for await (const chunk of client.stream(req)) {
          for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
            if (p.text) partialEmitted.push(p.text);
          }
        }
      })()).rejects.toMatchObject({ status: 502 });
      expect(partialEmitted.join('')).toBe('已输出一半的正文');
      expect(seenTokens).toEqual(['tok-A']);
      expect(failures).toEqual([]);
      expect(successes).toEqual([]);

      scenario = 'thought-then-504';
      seenTokens.length = 0;
      failures.length = 0;
      successes.length = 0;
      const thoughtEmitted: string[] = [];
      await expect((async () => {
        for await (const chunk of client.stream({
          ...req,
          generationConfig: { thinkingConfig: { includeThoughts: true } },
        })) {
          for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
            if (p.text) thoughtEmitted.push(p.text);
          }
        }
      })()).rejects.toMatchObject({ status: 504 });
      expect(thoughtEmitted.join('')).toBe('先想一下...');
      expect(seenTokens).toEqual(['tok-A']);
      expect(failures).toEqual([]);
      expect(successes).toEqual([]);

      // 2. End-to-end provider integration (index.ts onAccountFailure): verifies 90s cooldown for both 504 and 502 and least-used-5h rotation.
      const dir = mkdtempSync(join(tmpdir(), 'ggw-504-cooldown-'));
      try {
        new GatewayControl(dir).saveOAuthConfig(JSON.stringify(TEST_OAUTH_CFG));
        writeFileSync(join(dir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
          version: 2,
          profile: profileHash(TEST_OAUTH_CFG),
          primaryId: 'acct_A',
          accounts: [
            { id: 'acct_A', email: 'a@example.com', accessToken: 'tok-A', refreshToken: 'ra', expiresAt: Date.now() + 3_600_000 },
            { id: 'acct_B', email: 'b@example.com', accessToken: 'tok-B', refreshToken: 'rb', expiresAt: Date.now() + 3_600_000 },
          ],
        }));

        const warns: unknown[] = [];
        const entry: LLMProviderEntry = {
          kind: 'gemini-gateway',
          baseUrl,
          spec: { model: 'gemini-4-neon', thinking: true },
          options: {
            protocol: 'robin',
            authMode: 'oauth',
            accountRouting: 'least-used-5h',
            generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
          },
        };
        const instance = provider.create('gemini-gateway', entry, {
          stateDir: dir,
          secret: () => '',
          readBlob: () => null,
          keepThinking: () => false,
          currentEntry: () => entry,
          log: { ...nullLogger(), warn: (...args: unknown[]) => warns.push(args) },
        });

        scenario = '504-grpc-deadline';
        seenTokens.length = 0;
        const beforeMs = Date.now();
        const res1 = await instance.client.respond({
          model: 'gemini-4-neon',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }] }],
        }, { origin: { instance: 'gemini-gateway', module: 'gemini-gateway', model: 'gemini-4-neon', compatibilityDomain: 'test' } });
        expect(res1.response.status).toBe('completed');
        expect(seenTokens).toEqual(['tok-A', 'tok-B']);

        const control = instance.control as { oauth: GatewayControl };
        const rtA = control.oauth.getAccountRuntime('acct_A');
        expect(rtA.cooldownUntil).toBeDefined();
        const remainingMs = (rtA.cooldownUntil ?? 0) - beforeMs;
        // 90_000ms short cooldown (definitely not 5m = 300_000ms).
        expect(remainingMs).toBeGreaterThanOrEqual(85_000);
        expect(remainingMs).toBeLessThanOrEqual(95_000);
        expect(warns.some(w => JSON.stringify(w).includes('"status":504') && JSON.stringify(w).includes('"cooldownSec":90'))).toBe(true);

        // Next turn under least-used-5h skips cooled acct_A and hits tok-B directly on the first attempt.
        seenTokens.length = 0;
        const res2 = await instance.client.respond({
          model: 'gemini-4-neon',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second' }] }],
        }, { origin: { instance: 'gemini-gateway', module: 'gemini-gateway', model: 'gemini-4-neon', compatibilityDomain: 'test' } });
        expect(res2.response.status).toBe('completed');
        expect(seenTokens).toEqual(['tok-B']);

        // Also verify 502 (!received) gets the 90s cooldown via index.ts onAccountFailure.
        control.oauth.clearAccountCooldown('acct_A');
        warns.length = 0;
        scenario = '502-empty';
        seenTokens.length = 0;
        const before502Ms = Date.now();
        const res3 = await instance.client.respond({
          model: 'gemini-4-neon',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'third' }] }],
        }, { origin: { instance: 'gemini-gateway', module: 'gemini-gateway', model: 'gemini-4-neon', compatibilityDomain: 'test' } });
        expect(res3.response.status).toBe('completed');
        expect(seenTokens).toEqual(['tok-A', 'tok-B']);
        const rem502 = (control.oauth.getAccountRuntime('acct_A').cooldownUntil ?? 0) - before502Ms;
        expect(rem502).toBeGreaterThanOrEqual(85_000);
        expect(rem502).toBeLessThanOrEqual(95_000);
        expect(warns.some(w => JSON.stringify(w).includes('"status":502') && JSON.stringify(w).includes('"cooldownSec":90'))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('catches all newly observed Robin safety refusal variants in classifier & streaming hold without breaking quoted replies', async () => {
    const variants = [
      'Your request may go against my [guidelines](https://gemini.google/policy-guidelines/). Would you like to try something else?',
      'I can help with all sorts of things, but that request may go against my [guidelines](https://gemini.google/policy-guidelines/).',
      'I can help with many kinds of requests, but it appears this one would go against my [guidelines](https://gemini.google/policy-guidelines/). Is there something else I can try for you?',
      'Your request may go against my [guidelines](https://gemini.google/policy-guidelines/). Would you like me to help with anything else?',
      'Your request may go against my [guidelines](https://gemini.google/policy-guidelines/). Would you like to try anything else?',
    ];

    for (const v of variants) {
      expect(classifyRobinCannedRejection(v)).toBe('safety-refusal');
      expect(shouldHoldRobinCannedCandidate(v)).toBe(true);
    }

    // Streaming prefixes are held cleanly before releasing partial text.
    expect(shouldHoldRobinCannedCandidate('I can')).toBe(true);
    expect(shouldHoldRobinCannedCandidate('I can help with')).toBe(true);
    expect(shouldHoldRobinCannedCandidate('I can help with all sorts of things,')).toBe(true);
    expect(shouldHoldRobinCannedCandidate('Your request')).toBe(true);
    expect(shouldHoldRobinCannedCandidate('Your request may go against my [guidelines](https://gemini.google/policy-guidelines/).')).toBe(true);

    // Genuine replies quoting or discussing the refusal text must pass through (null).
    expect(classifyRobinCannedRejection(
      'Your request may go against my [guidelines](https://gemini.google/policy-guidelines/). Would you like to try something else? 这句是日志里捕获到的拒答文本。',
    )).toBeNull();
    expect(classifyRobinCannedRejection(
      'I can help with all sorts of things, but that request may go against my [guidelines](https://gemini.google/policy-guidelines/).\n\n以上是上游安全过滤器返回的一句常见拒答。',
    )).toBeNull();
    expect(classifyRobinCannedRejection(
      'I can help with many kinds of requests, let me know what TypeScript bug you want me to inspect today.',
    )).toBeNull();
    expect(shouldHoldRobinCannedCandidate(
      'I can help with all sorts of things, but that request may go against my [guidelines](https://gemini.google/policy-guidelines/).\n\n以上是上游安全过滤器返回的一句常见拒答。',
    )).toBe(false);

    // Streaming end-to-end verification: partial chunks held -> failover on 422 -> genuine quoted reply intact.
    let mode: 'refusal-failover' | 'quoted-intact' = 'refusal-failover';
    let attempt = 0;
    const seenTokens: string[] = [];
    const server = http2.createServer();
    server.on('stream', (stream, headers) => {
      stream.on('error', () => {});
      if (headers[':path'] !== ROBIN_GRPC_PROCESS_QUERY) {
        stream.respond({ ':status': 404 });
        stream.end();
        return;
      }
      attempt += 1;
      const curAttempt = attempt;
      seenTokens.push(String(headers.authorization ?? ''));
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        const send = (text: string, completed = false) => {
          stream.write(frameGrpcMessage(encodeProcessQueryResponse({
            responseId: `rc_v_${curAttempt}`,
            text,
            attribution: 'Used 4 Neon model',
            completed,
          })));
        };
        if (mode === 'refusal-failover') {
          if (curAttempt === 1) {
            send('I can help with');
            send('I can help with all sorts of things, but that request may go against my [guidelines](https://gemini.google/policy-guidelines/).', true);
          } else if (curAttempt === 2) {
            send('Your request may go against my [guidelines](https://gemini.google/policy-guidelines/). ');
            send('Your request may go against my [guidelines](https://gemini.google/policy-guidelines/). Would you like to try something else?', true);
          } else {
            send('三号账号正常回复！', true);
          }
        } else {
          send('Your request may go against my [guidelines](https://gemini.google/policy-guidelines/). Would you like to try something else? 这是引用原文。', true);
        }
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinTransientRetryDelayMs: 0,
        auth: {
          accessToken: async () => 'tok-1',
          selectAccounts: () => ['acct_1', 'acct_2', 'acct_3'],
          accessTokenFor: async id => `tok-${id}`,
        },
      });
      await expect(consume(client.stream({
        model: 'gemini-4-neon',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      }))).rejects.toMatchObject({ status: 422 });
      // Streaming partial chunks held cleanly; 422 safety refusal stops on acct_1 without burning acct_2/acct_3.
      expect(seenTokens).toEqual(['Bearer tok-acct_1']);

      mode = 'quoted-intact';
      attempt = 0;
      seenTokens.length = 0;
      const quoted = await consume(client.stream({
        model: 'gemini-4-neon',
        contents: [{ role: 'user', parts: [{ text: 'quote' }] }],
      }));
      expect(seenTokens).toEqual(['Bearer tok-acct_1']);
      expect(quoted.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join('')).toBe(
        'Your request may go against my [guidelines](https://gemini.google/policy-guidelines/). Would you like to try something else? 这是引用原文。',
      );
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('keeps firstProgressTimeoutMs disabled by default for silent-thinking streams, wires options.robinFirstProgressTimeoutMs, and caps 504/502 failover cascades', async () => {
    // 1. configuration() validates and forwards options.robinFirstProgressTimeoutMs.
    const baseEntry: LLMProviderEntry = {
      kind: 'gemini-gateway',
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      spec: { model: 'gemini-4-neon', thinking: true },
      options: { protocol: 'robin', authMode: 'oauth' },
    };
    expect(configuration(baseEntry).robinFirstProgressTimeoutMs).toBeUndefined();
    expect(configuration({
      ...baseEntry,
      options: { ...baseEntry.options, robinFirstProgressTimeoutMs: 0 },
    }).robinFirstProgressTimeoutMs).toBe(0);
    expect(configuration({
      ...baseEntry,
      options: { ...baseEntry.options, robinFirstProgressTimeoutMs: 120_000 },
    }).robinFirstProgressTimeoutMs).toBe(120_000);
    expect(() => configuration({
      ...baseEntry,
      options: { ...baseEntry.options, robinFirstProgressTimeoutMs: -1 },
    })).toThrow(/non-negative number/i);
    expect(() => configuration({
      ...baseEntry,
      options: { ...baseEntry.options, robinFirstProgressTimeoutMs: '60000' as unknown as number },
    })).toThrow(/non-negative number/i);

    // 2. Local HTTP/2 server testing default opt-in behavior, provider option forwarding, and 504/502 cascade guards.
    type Mode = 'silent-think-then-ok' | 'hang-all' | '502-empty-all';
    let mode: Mode = 'silent-think-then-ok';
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
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        if (mode === 'silent-think-then-ok') {
          // Simulate Robin high-reasoning silent thinking: empty heartbeat frame, then 160ms silence before visible text.
          stream.write(frameGrpcMessage(lengthDelimited(1014, Buffer.from('hb'))));
          setTimeout(() => {
            if (stream.closed || stream.destroyed) return;
            stream.write(frameGrpcMessage(encodeProcessQueryResponse({
              responseId: 'rc_silent_ok',
              text: '静音深思考完成',
              completed: true,
            })));
            stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
            stream.end();
          }, 160);
          return;
        }
        if (mode === 'hang-all') {
          return;
        }
        // 502-empty-all
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const req: GeminiRequest = { model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };

    try {
      // 2a. Default streamRobinGrpc (firstProgressTimeoutMs omitted -> 0) survives silent thinking.
      const frames = await consume(streamRobinGrpc({
        baseUrl,
        headers: new Headers({ authorization: 'Bearer tok-default' }),
        userText: 'hi',
        model: 'gemini-4-neon',
        timeoutMs: 2_000,
      }));
      expect(frames.some(f => f.text === '静音深思考完成')).toBe(true);

      // 2b. End-to-end provider.create() forwards options.robinFirstProgressTimeoutMs when explicitly configured.
      const dir = mkdtempSync(join(tmpdir(), 'ggw-opt-first-progress-'));
      try {
        new GatewayControl(dir).saveOAuthConfig(JSON.stringify(TEST_OAUTH_CFG));
        writeFileSync(join(dir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
          version: 2,
          profile: profileHash(TEST_OAUTH_CFG),
          primaryId: 'acct_A',
          accounts: [
            { id: 'acct_A', email: 'a@example.com', accessToken: 'tok-A', refreshToken: 'ra', expiresAt: Date.now() + 3_600_000 },
          ],
        }));
        const optEntry: LLMProviderEntry = {
          kind: 'gemini-gateway',
          baseUrl,
          spec: { model: 'gemini-4-neon', thinking: true },
          options: {
            protocol: 'robin',
            authMode: 'oauth',
            generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
            robinFirstProgressTimeoutMs: 70,
            robinIdleShadow: true,
          },
        };
        const logger = nullLogger();
        const info = vi.spyOn(logger, 'info');
        const instance = provider.create('gemini-gateway', optEntry, {
          stateDir: dir,
          secret: () => '',
          readBlob: () => null,
          keepThinking: () => false,
          currentEntry: () => optEntry,
          log: logger,
        });
        mode = 'hang-all';
        seenTokens.length = 0;
        const t0 = Date.now();
        await expect(instance.client.respond({
          model: 'gemini-4-neon',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'opt-in' }] }],
        }, { origin: { instance: 'gemini-gateway', module: 'gemini-gateway', model: 'gemini-4-neon', compatibilityDomain: 'test' } })).rejects.toThrow(/timed out waiting for progress/i);
        expect(Date.now() - t0).toBeLessThan(1_000);
        expect(seenTokens).toEqual(['tok-A']);
        expect(info).toHaveBeenCalledWith('Robin idle shadow', expect.objectContaining({ end: 'first_progress', censored: true, candidates: [] }));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }

      // 2c. 3-account healthy pool all timing out (504): caps failover to 1 backup (2 attempts total), cools only acct_A, never touches acct_C.
      mode = 'hang-all';
      seenTokens.length = 0;
      const cooled = new Set<string>();
      const failures: { accountId: string; status: number | null }[] = [];
      const poolClient = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinFirstProgressTimeoutMs: 70,
        auth: {
          accessToken: async () => 'tok-A',
          selectAccounts: () => ['acct_A', 'acct_B', 'acct_C'],
          isAccountCoolingDown: id => cooled.has(id),
          accessTokenFor: async id => `tok-${id.slice(-1)}`,
          onAccountFailure: (accountId, status) => {
            cooled.add(accountId);
            failures.push({ accountId, status });
          },
        },
      });
      await expect(consume(poolClient.stream(req))).rejects.toMatchObject({ name: 'GatewayError', status: 504 });
      expect(seenTokens).toEqual(['tok-A', 'tok-B']);
      expect(failures).toEqual([{ accountId: 'acct_A', status: 504 }]);
      expect([...cooled]).toEqual(['acct_A']);

      // 2d. When all remaining backups are already in cooldown, pre-output 504 and 502 do NOT cascade into cooled accounts.
      seenTokens.length = 0;
      failures.length = 0;
      cooled.clear();
      cooled.add('acct_B');
      cooled.add('acct_C');
      await expect(consume(poolClient.stream(req))).rejects.toMatchObject({ name: 'GatewayError', status: 504 });
      expect(seenTokens).toEqual(['tok-A']);
      expect(failures).toEqual([{ accountId: 'acct_A', status: 504 }]);

      mode = '502-empty-all';
      seenTokens.length = 0;
      failures.length = 0;
      await expect(consume(poolClient.stream(req))).rejects.toMatchObject({ name: 'GatewayError', status: 502 });
      expect(seenTokens).toEqual(['tok-A']);
      expect(failures).toEqual([{ accountId: 'acct_A', status: 502 }]);
    } finally {
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each([
    { mode: 'completed frame', recover: true, requests: 2 },
    { mode: 'OK trailers only', recover: true, requests: 2 },
    { mode: 'repeated empty', recover: false, requests: 2 },
    { mode: 'delivered thought', recover: false, requests: 1 },
  ])('handles an empty accepted response with $mode', async ({ mode, recover, requests }) => {
    let attempts = 0;
    const sessions: http2.ServerHttp2Session[] = [];
    const server = http2.createServer();
    server.on('session', s => sessions.push(s));
    server.on('stream', stream => {
      stream.on('error', () => {});
      stream.resume();
      stream.on('end', () => {
        attempts++;
        const trailersOnly = mode === 'OK trailers only' && attempts === 1;
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: trailersOnly });
        if (trailersOnly) {
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        stream.end(frameGrpcMessage(encodeProcessQueryResponse({
          completed: true,
          text: attempts === 2 && recover ? 'Recovered' : undefined,
          thought: mode === 'delivered thought' ? 'Thinking' : undefined,
        })));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = new GatewayClient({
        baseUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
        protocol: 'robin', generationEndpoint: ROBIN_GRPC_PROCESS_QUERY, acceptRoutedOutput: true,
        auth: { accessToken: async () => 'example' }, robinTransientRetryDelayMs: 0,
      });
      const parts: GeminiPart[] = [];
      const drain = async () => {
        for await (const chunk of client.stream({
          model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
        })) parts.push(...(chunk.candidates?.[0]?.content?.parts ?? []));
      };
      if (recover) {
        await drain();
        expect(parts).toEqual([{ text: 'Recovered' }]);
      } else {
        await expect(drain()).rejects.toMatchObject({ status: 502, message: expect.stringContaining('without visible text or a tool call') });
        expect(parts).toEqual(mode === 'delivered thought' ? [{ thought: true, text: 'Thinking' }] : []);
      }
      expect(attempts).toBe(requests);
    } finally {
      for (const s of sessions) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each([13, 4])('rechecks backup cooldowns on an accepted stream after gRPC status %i', async status => {
    const used: string[] = [];
    let bCooling = false;
    const sessions: http2.ServerHttp2Session[] = [];
    const server = http2.createServer();
    server.on('session', s => sessions.push(s));
    server.on('stream', (stream, headers) => {
      stream.on('error', () => {});
      const id = String(headers.authorization).replace('Bearer ', '');
      used.push(id);
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        if (id === 'A') bCooling = true;
        if (id === 'C' || (id === 'A' && status === 13)) {
          // A's tool is complete locally but stays buffered until the attempt can be delivered.
          stream.write(frameGrpcMessage(encodeProcessQueryResponse({
            text: '<tool_call>{"name":"reply","args":{"from":"' + id + '"}}</tool_call>', completed: id === 'C',
          })));
        }
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': id === 'C' ? '0' : String(status) }));
        stream.end();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = new GatewayClient({
        baseUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
        protocol: 'robin', generationEndpoint: ROBIN_GRPC_PROCESS_QUERY, acceptRoutedOutput: true,
        auth: {
          accessToken: async () => 'A', accessTokenFor: async id => id,
          selectAccounts: () => ['A', 'B', 'C'], isAccountCoolingDown: id => id === 'B' && bCooling,
        },
      });
      const result = await consume(client.stream({
        model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
        tools: [{ functionDeclarations: [{ name: 'reply', parameters: { type: 'object' } }] }],
      }));
      expect(used).toEqual(['A', 'C']);
      expect(result.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([
        { functionCall: { name: 'reply', args: { from: 'C' } } },
      ]);
    } finally {
      for (const s of sessions) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('catches "having trouble [with that] right now" transient canned errors without catching quoted prose', () => {
    const transients = [
      "I'm having trouble right now. Would you like to try something else?",
      "I'm having trouble with that right now. Would you like to try something else?",
      "I'm having trouble with that right now. Can I try something else for you?",
      "I'm having trouble with that right now. Please try again.",
      "I'm having trouble completing your request right now. Please try again.",
      "Sorry, I'm having trouble with that right now. Please try again.",
      'I am having a hard time right now. Could you try again?',
    ];
    for (const text of transients) {
      expect(classifyRobinCannedRejection(text)).toBe('transient-error');
      expect(shouldHoldRobinCannedCandidate(text)).toBe(true);
    }
    expect(shouldHoldRobinCannedCandidate("I'm having trouble with")).toBe(true);
    // Genuine replies discussing or quoting the phrase pass through cleanly.
    expect(classifyRobinCannedRejection(
      "I'm having trouble with that right now. Would you like to try something else? 这句是上游返回的瞬时错误。",
    )).toBeNull();
    expect(classifyRobinCannedRejection(
      "I'm having trouble with that right now. Please try again.\n\n上面是报错示例。",
    )).toBeNull();
    expect(shouldHoldRobinCannedCandidate(
      "I'm having trouble with that right now. Please try again.\n\n上面是报错示例。",
    )).toBe(false);
  });

  it('retries a sole healthy account once on pre-output transport 502 without cooling it, shares single-retry budget, and never retries 504', async () => {
    let scenario: '502-then-ok' | '502-twice' | '503-then-502' | '504-once' = '502-then-ok';
    let attempt = 0;
    const sessions: http2.ServerHttp2Session[] = [];
    const server = http2.createServer();
    server.on('session', s => sessions.push(s));
    server.on('stream', stream => {
      stream.on('error', () => {});
      attempt += 1;
      const cur = attempt;
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        if (scenario === '502-then-ok') {
          if (cur === 1) {
            // Bare pre-output EOF 502 (no frames emitted).
            stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
            stream.end();
            return;
          }
          stream.write(frameGrpcMessage(encodeProcessQueryResponse({
            text: 'Recovered on solo retry',
            attribution: 'Used 4 Neon model',
            completed: true,
          })));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        if (scenario === '502-twice') {
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        if (scenario === '503-then-502') {
          if (cur === 1) {
            stream.write(frameGrpcMessage(encodeProcessQueryResponse({
              text: "I'm having trouble with that right now. Would you like to try something else?",
              attribution: 'Used 4 Neon model',
              completed: true,
            })));
          }
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        // 504-once: gRPC DEADLINE_EXCEEDED (status 4)
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '4', 'grpc-message': 'deadline' }));
        stream.end();
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const failures: Array<{ id: string; status: number | null }> = [];
      const transientEvents: string[] = [];
      const makeClient = () => new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        acceptRoutedOutput: true,
        robinTransientRetryDelayMs: 0,
        onRobinTransientError: ev => transientEvents.push(ev.action),
        auth: {
          accessToken: async () => 'solo',
          accessTokenFor: async () => 'solo',
          selectAccounts: () => ['solo'],
          onAccountFailure: (id, status) => failures.push({ id, status }),
        },
      });

      // 1) Sole account pre-output 502 recovers on single retry without cooling the account.
      scenario = '502-then-ok';
      attempt = 0;
      const okChunks = await consume(makeClient().stream({
        model: 'gemini-4-neon',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      }));
      expect(attempt).toBe(2);
      expect(failures).toEqual([]);
      expect(transientEvents).toEqual(['retry']);
      expect(okChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join('')).toBe('Recovered on solo retry');

      // 2) Persistent pre-output 502 caps strictly at 1 retry (2 attempts total).
      scenario = '502-twice';
      attempt = 0;
      await expect(consume(makeClient().stream({
        model: 'gemini-4-neon',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      }))).rejects.toMatchObject({ status: 502 });
      expect(attempt).toBe(2);

      // 3) 503 canned retry + pre-output 502 share the single retry budget (2 attempts total, never 3).
      scenario = '503-then-502';
      attempt = 0;
      await expect(consume(makeClient().stream({
        model: 'gemini-4-neon',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      }))).rejects.toMatchObject({ status: 502 });
      expect(attempt).toBe(2);

      // 4) Pre-output 504 (upstream deadline) never retries on a sole account.
      scenario = '504-once';
      attempt = 0;
      await expect(consume(makeClient().stream({
        model: 'gemini-4-neon',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      }))).rejects.toMatchObject({ status: 504 });
      expect(attempt).toBe(1);
    } finally {
      for (const s of sessions) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('defaults the Robin generation budget to 180s, forwards robinTimeoutMs, and keeps long grace process-local', () => {
    const baseEntry: LLMProviderEntry = {
      kind: 'gemini-gateway',
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      spec: { model: 'gemini-4-neon', thinking: true },
      options: { protocol: 'robin', authMode: 'oauth' },
    };
    const standard = { strict: false, acceptRoutedOutput: false };
    expect(ROBIN_DEFAULT_GENERATION_TIMEOUT_MS).toBe(180_000);
    expect(ROBIN_LONG_GRACE_TIMEOUT_MS).toBe(600_000);
    expect(resolveRobinStreamTimeouts({}, standard).timeoutMs).toBe(180_000);
    expect(resolveRobinStreamTimeouts({ robinTimeoutMs: 900_000 }, standard).timeoutMs).toBe(900_000);
    expect(resolveRobinStreamTimeouts({ robinTimeoutMs: 0 }, standard).timeoutMs).toBe(0);
    expect(resolveRobinStreamTimeouts({ robinTimeoutMs: 900_000 }, { strict: true, acceptRoutedOutput: false }).timeoutMs)
      .toBe(900_000);
    expect(resolveRobinStreamTimeouts({ robinTimeoutMs: 900_000 }, { strict: false, acceptRoutedOutput: true }).timeoutMs)
      .toBe(900_000);
    expect(resolveRobinGenerationTimeoutMs({}, false)).toBe(180_000);
    expect(resolveRobinGenerationTimeoutMs({ robinTimeoutMs: 900_000 }, false)).toBe(900_000);
    expect(resolveRobinGenerationTimeoutMs({ robinTimeoutMs: 900_000 }, true)).toBe(600_000);

    expect(configuration(baseEntry).robinTimeoutMs).toBeUndefined();
    expect(configuration({
      ...baseEntry,
      options: { ...baseEntry.options, robinTimeoutMs: 900_000 },
    }).robinTimeoutMs).toBe(900_000);
    expect(() => configuration({
      ...baseEntry,
      options: { ...baseEntry.options, robinTimeoutMs: -1 },
    })).toThrow(/non-negative number/i);

    try {
      expect(isLongGraceArmed()).toBe(false);
      setLongGraceArmed(true);
      expect(isLongGraceArmed()).toBe(true);
    } finally {
      setLongGraceArmed(false);
    }
    expect(isLongGraceArmed()).toBe(false);
  });
});
