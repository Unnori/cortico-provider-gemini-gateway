import http2 from 'node:http2';
import { nullLogger } from 'cortico/core/util.ts';
import {
  functionResult,
  message,
  responseRecords,
  type ContextRecord,
} from 'cortico/protocol/open-responses/context.ts';
import type { Request } from 'cortico/protocol/open-responses/index.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayClient, type GatewayAttempt } from '../src/client.ts';
import type { Http2Connector } from '../src/http.ts';
import { CustomGeminiProvider } from '../src/native.ts';
import { GatewayError } from '../src/queue.ts';
import * as robin from '../src/robin-grpc.ts';
import {
  ROBIN_GRPC_PROCESS_QUERY,
  frameGrpcMessage,
  lengthDelimited,
  parseProtobuf,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';
import type { GeminiChunk, GeminiRequest } from '../src/shim.ts';

interface DecodedQueryWire {
  userText: string;
  continuation?: { cid: string; r2: string; rc: string };
}

function decodeProcessQueryWire(body: Buffer): DecodedQueryWire {
  let off = 0;
  const frames: Buffer[] = [];
  while (off + 5 <= body.length) {
    const len = body.readUInt32BE(off + 1);
    frames.push(body.subarray(off + 5, off + 5 + len));
    off += 5 + len;
  }
  const f1 = parseProtobuf(frames[0]);
  const initial = parseProtobuf(f1.find(f => f.number === 1000)!.payload);
  const w1001 = parseProtobuf(initial.find(f => f.number === 1001)!.payload);
  const cg = parseProtobuf(w1001.find(f => f.number === 1)!.payload);
  const uq = parseProtobuf(cg.find(f => f.number === 1)!.payload);
  const userText = uq.find(f => f.number === 1)!.payload.toString('utf8');
  const convField = cg.find(f => f.number === 4);
  let continuation: DecodedQueryWire['continuation'];
  if (convField) {
    const cf = parseProtobuf(convField.payload);
    continuation = {
      cid: cf.find(f => f.number === 1)?.payload.toString('utf8') ?? '',
      r2: cf.find(f => f.number === 2)?.payload.toString('utf8') ?? '',
      rc: cf.find(f => f.number === 3)?.payload.toString('utf8') ?? '',
    };
  }
  return { userText, continuation };
}
function encodeRobinResponseFrame(opts: {
  text?: string;
  thought?: string;
  cid?: string;
  r2?: string;
  rc?: string;
  resolvedModeCategory?: number;
  attribution?: string;
  completed?: boolean;
}): Buffer {
  const modelParts: Buffer[] = [];
  if (opts.rc) modelParts.push(stringField(1, opts.rc));
  if (opts.text !== undefined) modelParts.push(lengthDelimited(2, stringField(1, opts.text)));
  if (opts.thought !== undefined) modelParts.push(lengthDelimited(12, stringField(1, opts.thought)));
  const clientParts: Buffer[] = [];
  if (modelParts.length > 0) clientParts.push(lengthDelimited(1, Buffer.concat(modelParts)));
  if (opts.cid || opts.r2) {
    const ids: Buffer[] = [];
    if (opts.cid) ids.push(stringField(1, opts.cid));
    if (opts.r2) ids.push(stringField(2, opts.r2));
    clientParts.push(lengthDelimited(2, Buffer.concat(ids)));
  }
  if (opts.completed) clientParts.push(varintField(9, 1));
  if (opts.attribution) clientParts.push(stringField(30, opts.attribution));
  if (opts.resolvedModeCategory !== undefined) clientParts.push(varintField(41, opts.resolvedModeCategory));
  return frameGrpcMessage(lengthDelimited(1003, lengthDelimited(1, Buffer.concat(clientParts))));
}

const consume = async (stream: AsyncIterable<GeminiChunk>): Promise<GeminiChunk[]> => {
  const out: GeminiChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
};

const request: GeminiRequest = {
  model: 'gemini-4-carbon',
  contents: [{ role: 'user', parts: [{ text: 'Inspect single-account 502 recovery' }] }],
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Robin P1.7 single-account pre-output 502 transport retry', () => {
  it('recovers when a single-account stateful continuation hits 503 canned error -> cold-start bare EOF 502 -> single-account retry succeeds without cooling account', async () => {
    const requests: DecodedQueryWire[] = [];
    const sessions = new Set<http2.Http2Session>();
    const server = http2.createServer();
    let callIdx = 0;

    server.on('session', s => {
      sessions.add(s);
      s.on('close', () => sessions.delete(s));
    });
    server.on('stream', (stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on('error', () => {});
      if (headers[':path'] !== ROBIN_GRPC_PROCESS_QUERY) {
        stream.resume();
        stream.on('end', () => {
          stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end(frameGrpcMessage(Buffer.alloc(0)));
        });
        return;
      }
      stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => {
        const idx = callIdx++;
        requests.push(decodeProcessQueryWire(Buffer.concat(chunks)));
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        if (idx === 0) {
          // Turn 1 cold start succeeds with a tool call and establishes stateful cursor.
          stream.write(encodeRobinResponseFrame({
            text: '<tool_call>{"name":"read_log","args":{"lines":20}}</tool_call>',
            cid: 'c_carbon_14',
            r2: 'r_turn_13',
            rc: 'rc_turn_13',
            resolvedModeCategory: 8,
            attribution: 'Used 4 Carbon High model',
            completed: true,
          }));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        if (idx === 1) {
          // Turn 2 attempt 1 (stateful continuation): upstream transient canned error -> 503 fallback to cold start.
          stream.write(encodeRobinResponseFrame({
            text: 'I encountered an error doing what you asked. Could you try again?',
            cid: 'c_carbon_14',
            r2: 'r_canned',
            rc: 'rc_canned',
            resolvedModeCategory: 8,
            attribution: 'Used 4 Carbon High model',
            completed: true,
          }));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        if (idx === 2) {
          // Turn 2 attempt 2 (cold start): bare EOF without frames or trailers -> pre-output 502.
          stream.end();
          return;
        }
        // Turn 2 attempt 3 (P1.7 single-account transport retry): succeeds cleanly!
        stream.write(encodeRobinResponseFrame({
          text: 'Recovered cleanly after single-account 502 retry.',
          cid: 'c_carbon_15',
          r2: 'r_turn_14',
          rc: 'rc_turn_14',
          resolvedModeCategory: 8,
          attribution: 'Used 4 Carbon High model',
          completed: true,
        }));
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const connectHttp2: Http2Connector = async () => {
      const client = http2.connect(`http://127.0.0.1:${port}`);
      sessions.add(client);
      client.on('close', () => sessions.delete(client));
      return client;
    };

    const transientEvents: { accountId?: string; detail: string; action: 'retry' | 'failover' | 'fail' }[] = [];
    const onAccountFailure = vi.fn();

    try {
      const client = new GatewayClient({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        strictModelRouting: true,
        acceptRoutedOutput: true,
        robinStatefulSession: true,
        robinTransientRetryDelayMs: 0,
        connectHttp2,
        onRobinTransientError: info => transientEvents.push(info),
        auth: {
          accessToken: async () => 'tok-carbon-only',
          selectAccounts: () => ['acct_carbon_only'],
          accessTokenFor: async () => 'tok-carbon-only',
          onAccountFailure,
        },
      });
      const provider = new CustomGeminiProvider('robin', client, {
        stateDir: '/tmp',
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        log: nullLogger(),
      } as never, () => () => true);

      const tools: NonNullable<Request['tools']> = [
        { type: 'function', name: 'read_log', description: 'Read log', parameters: { type: 'object' } },
      ];
      const ctx: ContextRecord[] = [message('system', 'Carbon worker'), message('user', 'Audit round 14')];
      const r1 = await provider.respond({ model: 'gemini-4-carbon', tools, input: [] }, { sessionId: 'worker-carbon', context: ctx });
      const call1 = r1.response.output.find(item => item.type === 'function_call')!;
      expect(call1).toBeDefined();

      transientEvents.length = 0;
      ctx.push(...responseRecords(r1.response, r1.origin), functionResult(call1.call_id, 'log line ok'));
      const r2 = await provider.respond({ model: 'gemini-4-carbon', tools, input: [] }, { sessionId: 'worker-carbon', context: ctx });

      expect(requests).toHaveLength(4);
      expect(requests[1].continuation?.cid).toBe('c_carbon_14');
      expect(requests[2].continuation).toBeUndefined();
      expect(requests[3].continuation).toBeUndefined();

      const replyText = r2.response.output
        .filter(item => item.type === 'message')
        .map(item => (item.content[0] as { text: string }).text)
        .join('');
      expect(replyText).toBe('Recovered cleanly after single-account 502 retry.');
      expect(r2.attempts).toHaveLength(3);
      expect(r2.attempts.map(a => a.status)).toEqual([503, 502, 200]);
      expect(onAccountFailure).not.toHaveBeenCalled();
      expect(transientEvents).toEqual([
        expect.objectContaining({
          accountId: 'acct_carbon_only',
          action: 'retry',
          detail: expect.stringContaining('Robin continuation fallback to cold start'),
        }),
        expect.objectContaining({
          accountId: 'acct_carbon_only',
          action: 'retry',
          detail: expect.stringContaining('Gemini gateway stream ended without a complete response'),
        }),
      ]);
    } finally {
      for (const s of sessions) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('caps single-account pre-output 502 retry at 1 (2 attempts total) and throws 502 on the second failure without looping', async () => {
    const rpc = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
      options.onStatus?.(200, 'req-502');
      options.onStreamSummary?.({ sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: false });
      // Bare EOF without any frame -> client throws pre-output 502.
    });
    const transientEvents: { accountId?: string; detail: string; action: string }[] = [];
    const onAccountFailure = vi.fn();
    const attempts: GatewayAttempt[] = [];

    const client = new GatewayClient({
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      protocol: 'robin',
      generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
      strictModelRouting: true,
      acceptRoutedOutput: true,
      robinTransientRetryDelayMs: 0,
      onRobinTransientError: info => transientEvents.push(info),
      auth: {
        accessToken: async () => 'tok-sole',
        selectAccounts: () => ['acct_sole'],
        accessTokenFor: async () => 'tok-sole',
        onAccountFailure,
      },
    });

    await expect(consume(client.stream(request, { onAttempt: a => attempts.push(a) }))).rejects.toMatchObject({
      name: 'GatewayError',
      status: 502,
    });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(attempts).toHaveLength(2);
    expect(attempts.map(a => a.status)).toEqual([502, 502]);
    expect(onAccountFailure).not.toHaveBeenCalled();
    expect(transientEvents).toHaveLength(1);
    expect(transientEvents[0]).toMatchObject({ accountId: 'acct_sole', action: 'retry' });
    rpc.mockRestore();

    // Cold 503 transient canned error followed by bare-EOF 502 shares the single-account retry cap (2 attempts total, no amplification).
    let coldCall = 0;
    const rpcMixed = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
      coldCall += 1;
      options.onStatus?.(200, `req-mixed-${coldCall}`);
      if (coldCall === 1) {
        yield { text: 'I encountered an error doing what you asked. Could you try again?', completed: true };
        options.onStreamSummary?.({ sawCompleted: true, sawGrpcStatusOk: true, endedByIdleTimeout: false });
        return;
      }
      options.onStreamSummary?.({ sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: false });
    });
    const mixedAttempts: GatewayAttempt[] = [];
    await expect(consume(client.stream(request, { onAttempt: a => mixedAttempts.push(a) }))).rejects.toMatchObject({
      name: 'GatewayError',
      status: 502,
    });
    expect(rpcMixed).toHaveBeenCalledTimes(2);
    expect(mixedAttempts.map(a => a.status)).toEqual([503, 502]);
  });

  it('never retries single-account pre-output 504, partial-output (observed=true) 502, or upstream_deadline', async () => {
    const makeSingleClient = (
      onAccountFailure: (id: string, status: number | null, detail?: string) => void,
      transientEvents: { action: string }[],
    ) => new GatewayClient({
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      protocol: 'robin',
      generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
      strictModelRouting: true,
      acceptRoutedOutput: true,
      robinTransientRetryDelayMs: 0,
      onRobinTransientError: info => transientEvents.push(info),
      auth: {
        accessToken: async () => 'tok-sole',
        selectAccounts: () => ['acct_sole'],
        accessTokenFor: async () => 'tok-sole',
        onAccountFailure,
      },
    });

    // 3a. Pre-output 504 must NOT retry on single account.
    const fail504 = vi.fn();
    const events504: { action: string }[] = [];
    const rpc504 = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
      options.onStatus?.(200, 'req-504');
      options.onStreamSummary?.({
        sawCompleted: false,
        sawGrpcStatusOk: false,
        endedByIdleTimeout: false,
        endedByDeadline: 'local',
      });
      throw new GatewayError(504, 'generation', { detail: 'Robin gRPC stream timed out after 240000ms' });
    });
    const attempts504: GatewayAttempt[] = [];
    await expect(consume(makeSingleClient(fail504, events504).stream(request, { onAttempt: a => attempts504.push(a) })))
      .rejects.toMatchObject({ status: 504 });
    expect(rpc504).toHaveBeenCalledTimes(1);
    expect(attempts504).toHaveLength(1);
    expect(events504).toEqual([]);
    expect(fail504).not.toHaveBeenCalled();
    rpc504.mockRestore();

    // 3b. Partial output (observed=true) followed by 502 must NOT retry.
    const failObserved = vi.fn();
    const eventsObserved: { action: string }[] = [];
    const rpcObserved = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
      options.onStatus?.(200, 'req-partial-502');
      yield { resolvedModeCategory: 8, modelVersion: 'Used 4 Carbon High model', text: 'Partial visible output', completed: false };
      throw new GatewayError(502, 'generation', { detail: 'Truncated mid-stream frame' });
    });
    const emittedChunks: GeminiChunk[] = [];
    const attemptsObserved: GatewayAttempt[] = [];
    await expect((async () => {
      for await (const c of makeSingleClient(failObserved, eventsObserved).stream(request, { onAttempt: a => attemptsObserved.push(a) })) {
        emittedChunks.push(c);
      }
    })()).rejects.toMatchObject({ status: 502 });
    expect(rpcObserved).toHaveBeenCalledTimes(1);
    expect(attemptsObserved).toHaveLength(1);
    expect(eventsObserved).toEqual([]);
    expect(emittedChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([{ text: 'Partial visible output' }]);
    rpcObserved.mockRestore();

    // 3c. upstream_deadline (non-transportOnly) must NOT retry and DOES record account failure.
    const failUpstreamDeadline = vi.fn();
    const eventsUpstreamDeadline: { action: string }[] = [];
    const rpcUpstreamDeadline = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
      options.onStatus?.(200, 'req-up-deadline');
      options.onStreamSummary?.({
        sawCompleted: false,
        sawGrpcStatusOk: false,
        endedByIdleTimeout: false,
        endedByDeadline: 'upstream',
      });
      throw new GatewayError(502, 'generation', { detail: 'Upstream deadline before output' });
    });
    const attemptsUpstreamDeadline: GatewayAttempt[] = [];
    await expect(consume(makeSingleClient(failUpstreamDeadline, eventsUpstreamDeadline).stream(request, { onAttempt: a => attemptsUpstreamDeadline.push(a) })))
      .rejects.toMatchObject({ status: 502 });
    expect(rpcUpstreamDeadline).toHaveBeenCalledTimes(1);
    expect(attemptsUpstreamDeadline).toHaveLength(1);
    expect(eventsUpstreamDeadline).toEqual([]);
    expect(failUpstreamDeadline).toHaveBeenCalledTimes(1);
    expect(failUpstreamDeadline).toHaveBeenCalledWith('acct_sole', 502, expect.stringContaining('Upstream deadline'));
  });

  it('prefers cross-account backup failover over single-account retry when multiple healthy accounts are available', async () => {
    const usedTokens: string[] = [];
    const rpc = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
      const token = String(options.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
      usedTokens.push(token);
      options.onStatus?.(200, `req-${token}`);
      if (token === 'tok-A') {
        options.onStreamSummary?.({ sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: false });
        throw new GatewayError(502, 'generation', { detail: 'Robin gRPC stream closed early' });
      }
      yield { resolvedModeCategory: 8, modelVersion: 'Used 4 Carbon High model', text: 'Delivered by backup B', completed: true };
      options.onStreamSummary?.({ sawCompleted: true, sawGrpcStatusOk: true, endedByIdleTimeout: false });
    });

    const transientEvents: { accountId?: string; action: string }[] = [];
    const onAccountFailure = vi.fn();
    const attempts: GatewayAttempt[] = [];
    const client = new GatewayClient({
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      protocol: 'robin',
      generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
      strictModelRouting: true,
      acceptRoutedOutput: true,
      robinTransientRetryDelayMs: 0,
      onRobinTransientError: info => transientEvents.push(info),
      auth: {
        accessToken: async () => 'tok-A',
        selectAccounts: () => ['acct_A', 'acct_B'],
        accessTokenFor: async id => (id === 'acct_A' ? 'tok-A' : 'tok-B'),
        isAccountCoolingDown: () => false,
        onAccountFailure,
      },
    });

    const chunks = await consume(client.stream(request, { onAttempt: a => attempts.push(a) }));
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(usedTokens).toEqual(['tok-A', 'tok-B']);
    expect(attempts.map(a => a.status)).toEqual([502, 200]);
    expect(transientEvents).toEqual([]);
    expect(onAccountFailure).not.toHaveBeenCalled();
    expect(chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join('')).toBe('Delivered by backup B');
  });
});
