import http2 from 'node:http2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { GatewayClient, type GatewayAttempt } from '../src/client.ts';
import { configuration } from '../src/options.ts';
import { GatewayError } from '../src/queue.ts';
import * as robin from '../src/robin-grpc.ts';
import type { GeminiChunk, GeminiRequest } from '../src/shim.ts';

const entry: LLMProviderEntry = {
  kind: 'gemini-gateway',
  baseUrl: 'https://gateway.test',
  spec: { model: 'gemini-4-neon', thinking: true },
  options: { protocol: 'robin', strictModelRouting: true },
};
const request: GeminiRequest = {
  model: 'gemini-4-neon',
  contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
  tools: [{ functionDeclarations: [{ name: 'reply', parameters: { type: 'object' } }] }],
};
const neonHigh = { resolvedModeCategory: 3, modelVersion: 'Used 4 Neon High model' };
const legacyLabel = { modelVersion: 'Used Legacy model' };

// Exercise real client output, parser and configuration. Only the upstream RPC is simulated.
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

function client(accountIds?: string[]) {
  return new GatewayClient({
    ...configuration(entry),
    generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
    auth: {
      accessToken: async () => 'test',
      selectAccounts: () => accountIds ?? [],
      accessTokenFor: async () => 'test',
    },
  });
}

async function collect(stream: AsyncIterable<GeminiChunk>, out: GeminiChunk[]) {
  for await (const chunk of stream) out.push(chunk);
}

afterEach(() => vi.restoreAllMocks());

describe('strict Robin model routing', () => {
  it('requires an actual boolean in the gateway configuration', () => {
    expect(() => configuration({ ...entry, options: { ...entry.options, strictModelRouting: 'true' } }))
      .toThrow(/strictModelRouting/);
  });

  it.each([
    ['resolved mode', [{ resolvedModeCategory: 3 }]],
    ['explicit Neon attribution', [{ modelVersion: 'Used 4 Neon model' }]],
    ['Neon High as observed in production', [{ modelVersion: 'Used 4 Neon High model', resolvedModeCategory: 3, resolvedThinkingLevel: 2 }]],
    ['Neon Medium as observed in production', [{ modelVersion: 'Used 4 Neon Medium model', resolvedModeCategory: 3, resolvedThinkingLevel: 4 }]],
    ['same-mode thinking clamp', [{ downgradeReason: 8 }, { resolvedModeCategory: 3, resolvedThinkingLevel: 1 }]],
  ] as const)('returns the complete response once with %s', async (_label, signals) => {
    upstream([{ text: 'Hello' }, ...signals, { text: 'Hello world', completed: true }]);
    const chunks: GeminiChunk[] = [];
    await collect(client().stream(request), chunks);
    const parts = chunks.flatMap(chunk => chunk.candidates?.[0]?.content?.parts ?? []);
    expect(parts.map(part => part.text ?? '').join('')).toBe('Hello world');
    expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe('STOP');
  });

  it.each([
    ['together', [legacyLabel, { text: 'Reply', ...neonHigh, completed: true }]],
    ['in separate frames', [legacyLabel, { text: 'Reply', resolvedModeCategory: 3 }, { modelVersion: 'Used 4 Neon High model', completed: true }]],
    ['after Legacy reports mode 3', [{ ...legacyLabel, resolvedModeCategory: 3 }, { text: 'Reply', ...neonHigh, completed: true }]],
    ['after repeated Legacy between Neon frames', [neonHigh, { text: 'Reply', ...legacyLabel, resolvedModeCategory: 3 },
      legacyLabel, { ...neonHigh, completed: true }]],
  ] as const)('accepts provisional Legacy when terminal Neon identity and mode arrive %s', async (_label, frames) => {
    const transport = upstream([...frames]);
    const chunks: GeminiChunk[] = [];
    const attempts: GatewayAttempt[] = [];
    await collect(client(['first', 'second']).stream(request, { onAttempt: attempt => attempts.push(attempt) }), chunks);
    const parts = chunks.flatMap(chunk => chunk.candidates?.[0]?.content?.parts ?? []);
    expect(parts).toEqual([{ text: 'Reply' }]);
    // Cortico initializes response.model from the first metadata chunk once.
    expect(chunks[0]?.modelVersion).toBe('Used 4 Neon High model');
    expect(Boolean(attempts[0]?.robinRouting?.legacyAfterOtherLabel)).toBe(_label === 'after repeated Legacy between Neon frames');
    expect(chunks.some(chunk => chunk.modelVersion === 'Used Legacy model')).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([expect.objectContaining({
      completed: true,
      robinRouting: expect.objectContaining({
        resolvedModeCategory: 3, attribution: 'Used 4 Neon High model', verification: 'confirmed', provisionalLegacyLabel: true,
      }),
    })]);
  });

  it.each([
    ['fallback on the last candidate', [{ resolvedModeCategory: 3, fallback: 1 }]],
    ['late conflicting mode', [{ resolvedModeCategory: 3 }, { resolvedModeCategory: 6 }]],
    ['conflicting mode overwritten by a later frame', [{ resolvedModeCategory: 6 }, { resolvedModeCategory: 3 }]],
    ['late conflicting attribution', [{ resolvedModeCategory: 3 }, { modelVersion: 'Used 3.1 Pro model' }]],
    ['observed Hydrogen downgrade', [{ resolvedModeCategory: 1, downgradeReason: 5, modelVersion: 'Used 4 Hydrogen High model' }]],
    ['observed auto downgrade', [{ resolvedModeCategory: 6, downgradeReason: 6, modelVersion: 'Used auto model selection' }]],
    ['observed legacy downgrade', [{ resolvedModeCategory: 6, downgradeReason: 6, modelVersion: 'Used Legacy model' }]],
    ['explicit legacy attribution despite a matching mode', [{ ...legacyLabel, resolvedModeCategory: 3 }]],
    ['only Legacy attribution through completion', [legacyLabel]],
    ['last label switches from Neon to Legacy in mode 3', [neonHigh, legacyLabel]],
    ['a provisional Legacy header then hard mode 6 followed by Neon', [legacyLabel, { resolvedModeCategory: 6 }, neonHigh]],
    ['fallback accompanying temporary Legacy', [neonHigh, { ...legacyLabel, fallback: 1 }, { ...neonHigh, fallback: 0 }]],
    ['explicit downgrade accompanying temporary Legacy', [neonHigh, { ...legacyLabel, downgradeReason: 5 }, { ...neonHigh, downgradeReason: 0 }]],
    ['explicit other model between temporary Legacy and terminal Neon', [legacyLabel, { modelVersion: 'Used 4 Hydrogen High model' }, legacyLabel, neonHigh]],
    ['missing route', []],
    ['unrecognized attribution alone', [{ modelVersion: 'unspecified backend' }]],
  ] as const)('publishes zero chunks for %s', async (_label, signals) => {
    upstream([
      { text: 'Reply', thought: 'Checking', responseId: 'r1' },
      { text: 'Reply<tool_call>{"name":"reply","args":{}}</tool_call>' },
      ...signals,
      { completed: true },
    ]);
    const chunks: GeminiChunk[] = [];
    await expect(collect(client().stream(request), chunks)).rejects.toThrow();
    expect(chunks).toEqual([]);
  });

  it('keeps isolated Legacy unconfirmed when the stream ends before upstream completion', async () => {
    upstream([{ text: 'Reply', ...neonHigh }, { ...legacyLabel, resolvedModeCategory: 3 }],
      { sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: true });
    const attempts: GatewayAttempt[] = [];
    const chunks: GeminiChunk[] = [];
    await expect(collect(client().stream(request, { onAttempt: attempt => attempts.push(attempt) }), chunks))
      .rejects.toMatchObject({ status: 504 });
    expect(chunks).toEqual([]);
    expect(attempts).toEqual([expect.objectContaining({
      robinRouting: expect.objectContaining({ verification: 'unconfirmed', provisionalLegacyLabel: true }),
    })]);
  });

  it('ends a policy refusal on a mismatched route without publishing content or calling the next account', async () => {
    const transport = upstream([
      { resolvedModeCategory: 6, downgradeReason: 6, modelVersion: 'Used auto model selection' },
      { text: "I'm just a language model and can't help with that.", completed: true },
    ]);
    const chunks: GeminiChunk[] = [];
    await expect(collect(client(['first', 'second']).stream(request), chunks)).rejects.toMatchObject({ status: 409 });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(chunks).toEqual([]);
  });

  it('checks late routing after a spurious transcript following a tool call', async () => {
    const tool = '<tool_call>{"name":"reply","args":{}}</tool_call>';
    upstream([
      { text: tool, resolvedModeCategory: 3 },
      { text: tool + '\n[User 0002]\nAnother turn' },
      { resolvedModeCategory: 6, completed: true },
    ]);
    const chunks: GeminiChunk[] = [];
    await expect(collect(client().stream(request), chunks)).rejects.toThrow();
    expect(chunks).toEqual([]);
  });

  it('does not publish a tool call on early mode evidence when the transport closes on its own idle timer', async () => {
    upstream(
      [{ resolvedModeCategory: 3, text: '<tool_call>{"name":"reply","args":{}}</tool_call>' }],
      { sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: true },
    );
    const chunks: GeminiChunk[] = [];
    const attempts: GatewayAttempt[] = [];
    await expect(collect(client().stream(request, { onAttempt: attempt => attempts.push(attempt) }), chunks)).rejects.toThrow();
    expect(chunks).toEqual([]);
    expect(attempts).toMatchObject([{ completed: false, robinRouting: { verification: 'unconfirmed' } }]);
  });

  it('waits for a late upstream completion after a closed tool call on a real HTTP/2 stream', async () => {
    const server = http2.createServer();
    const call = '<tool_call>{"name":"reply","args":{"message":"OK"}}</tool_call>';
    const makeFrame = (fields: Buffer[]) =>
      robin.frameGrpcMessage(robin.lengthDelimited(1003, robin.lengthDelimited(1, Buffer.concat(fields))));
    let completedByServer = false;
    server.on('stream', stream => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        const model = robin.lengthDelimited(2, robin.stringField(1, call));
        stream.write(makeFrame([robin.lengthDelimited(1, model), robin.varintField(41, 3)]));
        setTimeout(() => {
          if (stream.closed || stream.destroyed) return;
          completedByServer = true;
          stream.end(makeFrame([robin.varintField(9, 1), robin.stringField(30, 'Used 4 Neon High model')]));
        }, 120);
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const gateway = new GatewayClient({
        baseUrl: `http://127.0.0.1:${port}`,
        protocol: 'robin',
        strictModelRouting: true,
        generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
        robinToolIdleTimeoutMs: 15,
        auth: { accessToken: async () => 'test' },
      });
      const chunks: GeminiChunk[] = [];
      for await (const chunk of gateway.stream(request)) {
        expect(completedByServer).toBe(true);
        chunks.push(chunk);
      }
      const parts = chunks.flatMap(chunk => chunk.candidates?.[0]?.content?.parts ?? []);
      expect(parts).toEqual([{ functionCall: { name: 'reply', args: { message: 'OK' } } }]);
      expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe('STOP');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('does not guess the default Pro route for an unknown fixed model', async () => {
    const transport = upstream([{ text: 'Hello', modelVersion: 'Used 4 Neon model', resolvedModeCategory: 3, completed: true }]);
    const chunks: GeminiChunk[] = [];
    await expect(collect(client().stream({ ...request, model: 'gemini-unlisted-test' }), chunks)).rejects.toThrow();
    expect(chunks).toEqual([]);
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('accepting routed Robin output', () => {
  const incomplete = { sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: false };
  const hydrogen = { resolvedModeCategory: 1, modelVersion: 'Used 4 Hydrogen High model', downgradeReason: 5 };
  function acceptingClient() {
    return new GatewayClient({
      ...configuration({ ...entry, options: { ...entry.options, acceptRoutedOutput: true } }),
      generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
      auth: { accessToken: async () => 'test', selectAccounts: () => ['first', 'backup'], accessTokenFor: async () => 'test' },
    });
  }

  it('accepts a rerouted reply including a policy refusal on its original account', async () => {
    const answer = "I'm just a language model and can't help with that.";
    const transport = upstream([hydrogen, { text: answer, completed: true }]);
    const attempts: GatewayAttempt[] = [];
    const chunks: GeminiChunk[] = [];
    await collect(acceptingClient().stream(request, { onAttempt: a => attempts.push(a) }), chunks);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([{ text: answer }]);
    expect(attempts[0].robinRouting).toMatchObject({ verification: 'different', upstreamCompletion: true, resolvedModeCategory: 1 });
  });

  it('retains ordinary text and sealed tools across EOF without accepting a partial tool', async () => {
    upstream([{ text: 'Hello' }, { text: 'Hello<tool_call>{"name":"reply","args":{}}</tool_call><tool_call>{"name":"unfinished' }], incomplete);
    const attempts: GatewayAttempt[] = [];
    const chunks: GeminiChunk[] = [];
    await collect(acceptingClient().stream(request, { onAttempt: a => attempts.push(a) }), chunks);
    expect(chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([
      { text: 'Hello' }, { functionCall: { name: 'reply', args: {} } },
    ]);
    expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe('ROBIN_INCOMPLETE_STREAM');
    expect(attempts).toHaveLength(1);
    expect(attempts[0].robinRouting).toMatchObject({
      verification: 'unconfirmed', upstreamCompletion: false, streamEnd: 'eof', firstWireTextMs: expect.any(Number), lastWireTextMs: expect.any(Number),
    });
  });

  it('keeps an eager text delta but never releases a tool when the attempt subsequently fails', async () => {
    const transport = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
      options.onStatus?.(200, 'failed');
      yield { ...neonHigh, text: 'Hello', completed: false };
      yield { text: 'Hello<tool_call>{"name":"reply","args":{}}</tool_call>', completed: false };
      throw new GatewayError(502, 'generation', { detail: 'truncated gRPC frame' });
    });
    const chunks: GeminiChunk[] = [];
    await expect(collect(acceptingClient().stream(request), chunks)).rejects.toThrow(/truncated/);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([{ text: 'Hello' }]);
  });

  it('does not reinstate idle cutoffs or relabel observed Neon as terminal confirmation', async () => {
    const transport = upstream([{ ...neonHigh, text: 'Here is a partial sentence' }], incomplete);
    const attempts: GatewayAttempt[] = [];
    await collect(acceptingClient().stream(request, { onAttempt: a => attempts.push(a) }), []);
    expect(transport.mock.calls[0][0]).toMatchObject({
      textIdleTimeoutMs: 0, toolIdleTimeoutMs: 0, endTurnIdleTimeoutMs: 0, openToolIdleTimeoutMs: 0,
    });
    expect(attempts[0].robinRouting).toMatchObject({ attribution: neonHigh.modelVersion, verification: 'unconfirmed', streamEnd: 'eof' });
  });

  it.each(['local', 'upstream'] as const)('retains decoded frames at the %s deadline', async source => {
    const server = http2.createServer();
    server.on('stream', stream => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: source === 'upstream' });
        const model = robin.lengthDelimited(2, robin.stringField(1, 'Already received'));
        stream.write(robin.frameGrpcMessage(robin.lengthDelimited(1003, robin.lengthDelimited(1, robin.lengthDelimited(1, model)))));
        if (source === 'upstream') {
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '4' }));
          stream.end();
        }
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      let summary: robin.RobinGrpcStreamSummary | undefined;
      const port = (server.address() as { port: number }).port;
      const frames = [];
      for await (const f of robin.streamRobinGrpc({
        baseUrl: 'http://127.0.0.1:' + port, headers: new Headers(), model: 'gemini-4-neon', userText: 'Hello',
        keepPartialOnDeadline: true, timeoutMs: 350, textIdleTimeoutMs: 0,
        onStreamSummary: value => { summary = value; },
      })) frames.push(f);
      expect(frames.map(f => f.text)).toEqual(['Already received']);
      expect(summary).toMatchObject({ sawCompleted: false, sawGrpcStatusOk: false, endedByDeadline: source });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('notifying before delivery and rescheduling afterwards', () => {
  function notifying(when: string[]) {
    return new GatewayClient({
      ...configuration(entry), acceptRoutedOutput: true, generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
      auth: { accessToken: async () => 'test', selectAccounts: () => ['A', 'B'], accessTokenFor: async () => 'test' },
      onRobinRouteChange: (obs, id) => when.push('notice ' + id + ' ' + obs.resolvedModeCategory),
      onAcceptedRobinOutput: (_model, id, changed) => when.push('delivered ' + id + ' ' + changed),
    });
  }

  it('notifies once during the stream and defers the scheduling change until after the complete buffered call is returned', async () => {
    const changed = { resolvedModeCategory: 1, modelVersion: 'Used 4 Hydrogen High model' };
    const when: string[] = [];
    const transport = upstream([legacyLabel, neonHigh, changed, changed, { ...neonHigh, text: '<tool_call>{"name":"reply","args":{}}</tool_call>', completed: true }]);
    const attempts: GatewayAttempt[] = [];
    for await (const c of notifying(when).stream(request, { onAttempt: a => attempts.push(a) })) {
      if (c.candidates?.[0]?.content?.parts.some(p => p.functionCall)) when.push('received ' + c.modelVersion);
    }
    expect(when).toEqual(['notice A 1', 'received Used 4 Neon High model', 'delivered A true']);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(attempts[0].robinRouting).toMatchObject({ verification: 'confirmed', attribution: neonHigh.modelVersion,
      detectedChange: { resolvedModeCategory: 1, attribution: changed.modelVersion } });
  });

  it('accepts Hydrogen routed to Carbon once and records the reported model', async () => {
    const carbon = { resolvedModeCategory: 8, modelVersion: 'Used 4 Carbon High model' };
    const transport = upstream([{ ...carbon, text: 'Hello' }, { ...carbon, text: 'Hello world', completed: true }]);
    const when: string[] = [];
    const chunks: GeminiChunk[] = [];
    const attempts: GatewayAttempt[] = [];
    await collect(notifying(when).stream({ ...request, model: 'gemini-4-hydrogen' }, { onAttempt: a => attempts.push(a) }), chunks);
    expect(when).toEqual(['notice A 8', 'delivered A true']);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(chunks.flatMap(c => c.candidates?.[0]?.content?.parts.map(p => p.text) ?? []).join('')).toBe('Hello world');
    expect(attempts[0].robinRouting).toMatchObject({
      verification: 'different', attribution: carbon.modelVersion, upstreamCompletion: true,
    });
  });

  it('keeps transient Legacy and thinking-only clamps out of change notifications and account preferences', async () => {
    upstream([legacyLabel, { downgradeReason: 8 }, neonHigh, legacyLabel, { ...neonHigh, text: 'Reply', completed: true }]);
    const when: string[] = [];
    await collect(notifying(when).stream(request), []);
    expect(when).toEqual(['delivered A false']);
  });
});
