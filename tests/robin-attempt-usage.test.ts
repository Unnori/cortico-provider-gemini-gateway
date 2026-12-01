import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SessionTracker } from 'cortico/core/sessions.ts';
import { UsageLog } from 'cortico/core/usage-log.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { GatewayClient } from '../src/client.ts';
import { CustomGeminiProvider } from '../src/native.ts';
import * as robin from '../src/robin-grpc.ts';

it('writes separate routing evidence for rejected and accepted attempts through the Cortico ledger', async () => {
  let attempt = 0;
  const rpc = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
    attempt++;
    options.onStatus?.(200, 'request-' + attempt);
    if (attempt === 1) {
      yield { text: 'discarded', modelVersion: 'Used 3.1 Pro model', resolvedModeCategory: 3, completed: false };
    }
    yield { text: 'answer', modelVersion: 'Used 4 Neon model', resolvedModeCategory: 3,
      resolvedThinkingLevel: 2, completed: true };
    options.onStreamSummary?.({ sawCompleted: true, sawGrpcStatusOk: true, endedByIdleTimeout: false });
  });
  const dir = mkdtempSync(join(tmpdir(), 'gemini-usage-'));
  try {
    const client = new GatewayClient({
      baseUrl: 'https://gateway.test', protocol: 'robin', generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
      strictModelRouting: true, estimateRobinTokens: true,
      auth: { accessToken: async () => 'mock', selectAccounts: () => ['A', 'B'], accessTokenFor: async () => 'mock' },
    });
    const provider = new CustomGeminiProvider('gemini-gateway', client, {
      stateDir: dir, secret: () => '', readBlob: () => null, keepThinking: () => false, log: nullLogger(),
    }, () => () => true);
    const model = 'gemini-4-neon';
    const result = await provider.respond({ model, input: [{ type: 'message', role: 'user', content: 'hello' }] },
      { nativeSpec: { model, thinking: true, reasoningEffort: 'high' } });
    const path = join(dir, 'usage.jsonl');
    const ledger = new UsageLog(path);
    new SessionTracker('UTC', record => ledger.append(record)).open('main', 'test').recordAttempts(result.attempts);
    const rows = readFileSync(path, 'utf8').trim().split(/\n+/).map(line => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0].attempt.generationId).toBe(rows[1].attempt.generationId);
    expect(rows[0].attempt).toMatchObject({
      origin: { model }, ordinal: 0, requestId: 'request-1', outcome: 'failed',
      meters: { total: null, native: { robinRouting: { requestedModel: model, verification: 'different',
        requestedModeCategory: 3, resolvedModeCategory: 3, attribution: 'Used 3.1 Pro model' } } },
    });
    expect(rows[1].attempt).toMatchObject({
      origin: { model }, ordinal: 1, requestId: 'request-2', outcome: 'completed',
      meters: { native: { estimated: true, source: 'robin-local-estimate', robinRouting: {
        requestedModel: model, verification: 'confirmed', requestedModeCategory: 3, resolvedModeCategory: 3,
        requestedThinkingLevel: 2, resolvedThinkingLevel: 2, attribution: 'Used 4 Neon model',
      } } },
    });
    const sent = rows.map(row => row.attempt.meters.native.robinRouting);
    expect(sent[0].requestTextBytes).toBeGreaterThan(0);
    expect(sent[0].requestTextBytes).toBe(sent[1].requestTextBytes);
    for (const receipt of sent) {
      expect(receipt.upstreamCompletion).toBe(true);
      expect(receipt.streamEnd).toBe('upstream');
      expect(receipt.firstWireTextMs).toBeGreaterThanOrEqual(0);
      expect(receipt.lastWireTextMs).toBeGreaterThanOrEqual(receipt.firstWireTextMs);
      expect(receipt.smartModelSelection).toBe(false);
      expect(receipt.attachmentCount).toBe(0);
    }
    expect(rows[1].attempt.meters.total).toBeGreaterThan(0);
  } finally {
    rpc.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('publishes late model attribution on the incomplete native response and preserves received text', async () => {
  const rpc = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
    options.onStatus?.(200, 'accepted-request');
    yield { text: 'Partial answer', completed: false };
    yield { modelVersion: 'Used 4 Hydrogen High model', resolvedModeCategory: 1, completed: false };
    options.onStreamSummary?.({ sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: false });
  });
  try {
    const client = new GatewayClient({
      baseUrl: 'https://gateway.test', protocol: 'robin', generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
      strictModelRouting: true, acceptRoutedOutput: true, auth: { accessToken: async () => 'mock' },
    });
    const provider = new CustomGeminiProvider('gemini-gateway', client, {
      stateDir: tmpdir(), secret: () => '', readBlob: () => null, keepThinking: () => false, log: nullLogger(),
    }, () => () => true);
    const result = await provider.respond({ model: 'gemini-4-neon', input: [{ type: 'message', role: 'user', content: 'Hello' }] });
    expect(result.response).toMatchObject({
      model: 'Used 4 Hydrogen High model',
      status: 'incomplete',
      incomplete_details: null,
      output: [{ type: 'message', status: 'incomplete', content: [{ type: 'output_text', text: 'Partial answer' }] }],
    });
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toMatchObject({
      outcome: 'incomplete',
      meters: {
        native: { robinRouting: { verification: 'different', upstreamCompletion: false } },
      },
    });
  } finally {
    rpc.mockRestore();
  }
});

it('marks native response incomplete with completed function_call item when a closed tool call ends on idle timeout', async () => {
  const rpc = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
    options.onStatus?.(200, 'idle-tool-request');
    yield {
      text: '<tool_call>{"name":"end_turn","args":{"message":"Done"}}</tool_call>',
      modelVersion: 'Used 4 Neon High model',
      resolvedModeCategory: 3,
      completed: false,
    };
    options.onStreamSummary?.({ sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: true });
  });
  try {
    const client = new GatewayClient({
      baseUrl: 'https://gateway.test', protocol: 'robin', generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
      acceptRoutedOutput: true, auth: { accessToken: async () => 'mock' },
    });
    const provider = new CustomGeminiProvider('gemini-gateway', client, {
      stateDir: tmpdir(), secret: () => '', readBlob: () => null, keepThinking: () => false, log: nullLogger(),
    }, () => () => true);
    const result = await provider.respond({ model: 'gemini-4-neon', input: [{ type: 'message', role: 'user', content: 'Finish' }] });
    expect(result.response.status).toBe('incomplete');
    expect(result.response.incomplete_details).toBeNull();
    expect(result.response.output).toMatchObject([
      {
        type: 'function_call',
        name: 'end_turn',
        arguments: '{"message":"Done"}',
        status: 'completed',
      },
    ]);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toMatchObject({
      outcome: 'incomplete',
      meters: {
        native: {
          robinRouting: {
            streamEnd: 'idle',
            upstreamCompletion: false,
            verification: 'unconfirmed',
          },
        },
      },
    });
  } finally {
    rpc.mockRestore();
  }
});
