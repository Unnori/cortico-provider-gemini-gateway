import { mkdtempSync, rmSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { message, responseRecords, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import type { Request } from 'cortico/protocol/open-responses/index.ts';
import { describe, expect, it, vi } from 'vitest';
import { GatewayClient } from '../src/client.ts';
import { GatewayControl } from '../src/control.ts';
import type { Http2Connector } from '../src/http.ts';
import gatewayProvider from '../src/index.ts';
import { CustomGeminiProvider } from '../src/native.ts';
import { DesktopOAuth, type DesktopOAuthConfig } from '../src/oauth.ts';
import { configuration } from '../src/options.ts';
import { ConcurrencySemaphore, KeyedSerialQueue } from '../src/queue.ts';
import {
  frameGrpcMessage,
  lengthDelimited,
  markSharedHttp2Session,
  parseProtobuf,
  ROBIN_GRPC_PROCESS_QUERY,
  ROBIN_UPLOAD_PATH,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';
import type { GeminiRequest } from '../src/shim.ts';
import { writeState } from '../src/state.ts';
import { gatewayWebUi, preservedConnectionOptions, type GatewayPanelState } from '../src/webui/server.ts';

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const consume = async <T>(stream: AsyncIterable<T>): Promise<T[]> => {
  const chunks: T[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
};

interface ParsedWire {
  userText: string;
  temporaryChat: boolean;
  blobIds: string[];
  continuation?: { cid: string; r2: string; rc: string };
}

function parseProcessQueryWire(body: Buffer): ParsedWire {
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
  const blobIds = uq
    .filter(f => f.number === 3 && f.wire === 2)
    .map(att => {
      const attFields = parseProtobuf(att.payload);
      const blob = parseProtobuf(attFields.find(f => f.number === 1)!.payload);
      return blob.find(f => f.number === 1)!.payload.toString('utf8');
    });
  const tempField = cg.find(f => f.number === 31);
  const temporaryChat = Boolean(tempField && tempField.payload[0] === 1);
  const convField = cg.find(f => f.number === 4);
  let continuation: { cid: string; r2: string; rc: string } | undefined;
  if (convField) {
    const cf = parseProtobuf(convField.payload);
    continuation = {
      cid: cf.find(f => f.number === 1)?.payload.toString('utf8') ?? '',
      r2: cf.find(f => f.number === 2)?.payload.toString('utf8') ?? '',
      rc: cf.find(f => f.number === 3)?.payload.toString('utf8') ?? '',
    };
  }
  return { userText, temporaryChat, blobIds, continuation };
}

function encodeRobinFrame(opts: {
  text?: string;
  cid?: string;
  r2?: string;
  rc?: string;
  attribution?: string;
  resolvedModeCategory?: number;
  completed?: boolean;
}): Buffer {
  const modelParts: Buffer[] = [];
  if (opts.rc) modelParts.push(stringField(1, opts.rc));
  if (opts.text !== undefined) modelParts.push(lengthDelimited(2, stringField(1, opts.text)));

  const clientParts: Buffer[] = [];
  if (modelParts.length) clientParts.push(lengthDelimited(1, Buffer.concat(modelParts)));
  if (opts.cid || opts.r2) {
    const idParts: Buffer[] = [];
    if (opts.cid) idParts.push(stringField(1, opts.cid));
    if (opts.r2) idParts.push(stringField(2, opts.r2));
    clientParts.push(lengthDelimited(2, Buffer.concat(idParts)));
  }
  if (opts.completed) clientParts.push(varintField(9, 1));
  if (opts.attribution) clientParts.push(stringField(30, opts.attribution));
  if (opts.resolvedModeCategory !== undefined) clientParts.push(varintField(41, opts.resolvedModeCategory));
  return frameGrpcMessage(lengthDelimited(1003, lengthDelimited(1, Buffer.concat(clientParts))));
}

async function startH2Server(
  onStream: (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => void,
): Promise<{
  port: number;
  connectHttp2: Http2Connector;
  close: () => Promise<void>;
}> {
  const openStreams = new Set<http2.ServerHttp2Stream>();
  const openSessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer();
  server.on('session', session => {
    openSessions.add(session);
    session.on('close', () => openSessions.delete(session));
  });
  server.on('stream', (stream, headers) => {
    openStreams.add(stream);
    stream.on('close', () => openStreams.delete(stream));
    stream.on('error', () => {});
    onStream(stream, headers);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  const port = address.port;
  const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${port}`);
  return {
    port,
    connectHttp2,
    close: async () => {
      for (const stream of openStreams) {
        try { stream.destroy(); } catch {}
      }
      for (const session of openSessions) {
        try { session.destroy(); } catch {}
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function makeProviderHost() {
  return {
    stateDir: tmpdir(),
    log: nullLogger(),
    secret: () => undefined,
    readBlob: () => null,
    keepThinking: () => false,
  };
}

describe('1. ConcurrencySemaphore & KeyedSerialQueue', () => {
  it('supports configurable maxConcurrency (2/3), abortable waiting, and idempotent release()', async () => {
    const sem = new ConcurrencySemaphore(2);
    const r1 = await sem.acquire();
    const r2 = await sem.acquire();
    expect(sem.activeCount).toBe(2);

    const aborted = new AbortController();
    const wAborted = sem.acquire(aborted.signal);
    const w3 = sem.acquire();
    expect(sem.waitingCount).toBe(2);

    aborted.abort(new Error('waiter-aborted'));
    await expect(wAborted).rejects.toThrow('waiter-aborted');
    expect(sem.waitingCount).toBe(1);

    // Calling release multiple times must be strictly idempotent and must not over-decrement activeCount.
    r1();
    r1();
    r1();
    const r3 = await w3;
    expect(sem.activeCount).toBe(2);

    r2();
    r3();
    r3();
    expect(sem.activeCount).toBe(0);
    expect(sem.waitingCount).toBe(0);
  });

  it('enforces exclusive limit=1 barrier without starving or blocking after abort', async () => {
    const sem = new ConcurrencySemaphore(3);
    const r1 = await sem.acquire(undefined, 3);
    const r2 = await sem.acquire(undefined, 3);
    expect(sem.activeCount).toBe(2);

    const exclusiveCtrl = new AbortController();
    const wExclusive = sem.acquire(exclusiveCtrl.signal, 1);
    const w3 = sem.acquire(undefined, 3);
    // w3 waits behind the exclusive barrier (FIFO fairness).
    expect(sem.waitingCount).toBe(2);

    // Aborting the blocked exclusive waiter immediately unblocks w3.
    exclusiveCtrl.abort(new Error('exclusive-canceled'));
    await expect(wExclusive).rejects.toThrow('exclusive-canceled');
    const r3 = await w3;
    expect(sem.activeCount).toBe(3);

    // A non-aborted exclusive waiter waits for all 3 concurrent holders to finish.
    let exclusiveGranted = false;
    const wExclusive2 = sem.acquire(undefined, 1).then(rel => {
      exclusiveGranted = true;
      return rel;
    });
    r1();
    r2();
    await Promise.resolve();
    expect(exclusiveGranted).toBe(false);
    r3();
    const rEx = await wExclusive2;
    expect(exclusiveGranted).toBe(true);
    expect(sem.activeCount).toBe(1);

    // While exclusive is held, a limit=3 caller must wait.
    let afterExclusive = false;
    const wAfter = sem.acquire(undefined, 3).then(rel => {
      afterExclusive = true;
      return rel;
    });
    await Promise.resolve();
    expect(afterExclusive).toBe(false);
    rEx();
    const rAfter = await wAfter;
    expect(afterExclusive).toBe(true);
    rAfter();
    expect(sem.activeCount).toBe(0);
  });

  it('KeyedSerialQueue serializes identical keys, runs distinct keys in parallel, and evicts idle keys', async () => {
    const keyed = new KeyedSerialQueue();
    const a1 = await keyed.acquire('group-a');
    const b1 = await keyed.acquire('group-b');
    expect(keyed.size).toBe(2);

    let a2Entered = false;
    const a2Promise = keyed.acquire('group-a').then(rel => {
      a2Entered = true;
      return rel;
    });
    await Promise.resolve();
    expect(a2Entered).toBe(false);

    b1();
    expect(keyed.size).toBe(1);
    a1();
    const a2 = await a2Promise;
    expect(a2Entered).toBe(true);
    a2();
    expect(keyed.size).toBe(0);
  });
});

describe('2. Concurrency gating, config validation, and per-sessionKey commit lock', () => {
  it('validates options.maxConcurrency (default omitted, allows 1-3, rejects invalid values)', () => {
    const baseEntry: LLMProviderEntry = {
      kind: 'gemini-gateway',
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      options: { protocol: 'robin' },
    };
    expect(configuration(baseEntry).maxConcurrency).toBeUndefined();
    for (const valid of [1, 2, 3]) {
      expect(configuration({ ...baseEntry, options: { protocol: 'robin', maxConcurrency: valid } }).maxConcurrency).toBe(valid);
    }
    for (const invalid of [0, 4, -1, 1.5, '2', NaN]) {
      expect(() => configuration({ ...baseEntry, options: { protocol: 'robin', maxConcurrency: invalid as never } })).toThrow(/maxConcurrency/);
    }
  });

  it('defaults to serial (1), unlocks concurrency only for stateless temporary chat or Official Gemini REST, and falls back to 1 when stateful', async () => {
    const req: GeminiRequest = { model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };

    const measureMaxConcurrency = async (client: GatewayClient, makeResponse: () => Response, gate: Promise<void>) => {
      let inFlight = 0;
      let maxInFlight = 0;
      let started = 0;
      const bothEntered = Promise.withResolvers<void>();
      const fetchMock = vi.fn<typeof globalThis.fetch>(async () => {
        inFlight += 1;
        started += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (started >= 2) bothEntered.resolve();
        await gate;
        inFlight -= 1;
        return makeResponse();
      });
      return { fetchMock, getMax: () => maxInFlight, bothEntered: bothEntered.promise, client };
    };

    // Case A: Default (maxConcurrency unset) -> serial (1).
    {
      const g1 = Promise.withResolvers<void>();
      let inFlight = 0;
      let maxInFlight = 0;
      const fetch = vi.fn<typeof globalThis.fetch>(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === 1) await g1.promise;
        inFlight -= 1;
        return Response.json({ text: 'ok', done: true });
      });
      const client = new GatewayClient({ baseUrl: 'http://gw.test', protocol: 'rpc', temporaryChat: true, fetch });
      const p1 = consume(client.stream(req));
      const p2 = consume(client.stream(req));
      await new Promise(r => setTimeout(r, 20));
      expect(maxInFlight).toBe(1);
      g1.resolve();
      await Promise.all([p1, p2]);
      expect(maxInFlight).toBe(1);
    }

    // Case B: temporaryChat=true + maxConcurrency=2 (stateless RPC) -> runs 2 in parallel.
    {
      const gate = Promise.withResolvers<void>();
      let inFlight = 0;
      let maxInFlight = 0;
      const both = Promise.withResolvers<void>();
      const fetch = vi.fn<typeof globalThis.fetch>(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === 2) both.resolve();
        await gate.promise;
        inFlight -= 1;
        return Response.json({ text: 'ok', done: true });
      });
      const client = new GatewayClient({ baseUrl: 'http://gw.test', protocol: 'rpc', temporaryChat: true, maxConcurrency: 2, fetch });
      const p1 = consume(client.stream(req));
      const p2 = consume(client.stream(req));
      await both.promise;
      expect(maxInFlight).toBe(2);
      gate.resolve();
      await Promise.all([p1, p2]);
    }

    // Case C: temporaryChat=false + maxConcurrency=3 (non-official) -> strictly falls back to serial 1.
    {
      const gate = Promise.withResolvers<void>();
      let inFlight = 0;
      let maxInFlight = 0;
      const fetch = vi.fn<typeof globalThis.fetch>(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === 1) await gate.promise;
        inFlight -= 1;
        return Response.json({ text: 'ok', done: true });
      });
      const client = new GatewayClient({ baseUrl: 'http://gw.test', protocol: 'rpc', temporaryChat: false, maxConcurrency: 3, fetch });
      expect(client.resolveEffectiveConcurrency()).toBe(1);
      const p1 = consume(client.stream(req));
      const p2 = consume(client.stream(req));
      await new Promise(r => setTimeout(r, 20));
      expect(maxInFlight).toBe(1);
      gate.resolve();
      await Promise.all([p1, p2]);
    }

    // Case D: Official Gemini REST (temporaryChat=false) + maxConcurrency=2 -> allows concurrency 2.
    {
      const gate = Promise.withResolvers<void>();
      const officialReply = () => new Response(
        `data: ${JSON.stringify({ candidates: [{ index: 0, finishReason: 'STOP', content: { parts: [{ text: 'hi' }] } }] })}\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
      const client = new GatewayClient({
        baseUrl: 'https://generativelanguage.googleapis.com',
        protocol: 'gemini',
        temporaryChat: false,
        maxConcurrency: 2,
        fetch: async () => officialReply(),
      });
      expect(client.resolveEffectiveConcurrency()).toBe(2);
      const probe = await measureMaxConcurrency(client, officialReply, gate.promise);
      const officialClient = new GatewayClient({
        baseUrl: 'https://generativelanguage.googleapis.com',
        protocol: 'gemini',
        temporaryChat: false,
        maxConcurrency: 2,
        fetch: probe.fetchMock,
      });
      const p1 = consume(officialClient.stream(req));
      const p2 = consume(officialClient.stream(req));
      await probe.bothEntered;
      expect(probe.getMax()).toBe(2);
      gate.resolve();
      await Promise.all([p1, p2]);
    }
  });

  it('Robin stateless (temporaryChat=true, robinStatefulSession=false) runs 2 streams in parallel without parser/tracker cross-talk, while stateful falls back to serial 1 and holds sessionKey lock through commit()', async () => {
    const streamGate = Promise.withResolvers<void>();
    let activeStreams = 0;
    let maxActive = 0;
    const twoActive = Promise.withResolvers<void>();
    const seenWires: ParsedWire[] = [];

    const server = await startH2Server((stream, headers) => {
      if (headers[':path'] !== ROBIN_GRPC_PROCESS_QUERY) {
        stream.respond({ ':status': 404 });
        stream.end();
        return;
      }
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        const wire = parseProcessQueryWire(Buffer.concat(chunks));
        seenWires.push(wire);
        activeStreams += 1;
        maxActive = Math.max(maxActive, activeStreams);
        if (activeStreams === 2) twoActive.resolve();

        const isGroupA = wire.userText.includes('GROUP_A');
        const replyText = isGroupA
          ? 'Reply-A <tool_call>{"name":"ping","args":{"group":"A"}}</tool_call>'
          : 'Reply-B <tool_call>{"name":"ping","args":{"group":"B"}}</tool_call>';

        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(encodeRobinFrame({
          text: isGroupA ? 'Reply-A ' : 'Reply-B ',
          cid: isGroupA ? 'c_group_a' : 'c_group_b',
          r2: isGroupA ? 'r_a_1' : 'r_b_1',
          rc: isGroupA ? 'rc_a_1' : 'rc_b_1',
          attribution: 'gemini-2.5-pro',
          resolvedModeCategory: 3,
        }));
        void streamGate.promise.then(() => {
          stream.write(encodeRobinFrame({
            text: replyText,
            cid: isGroupA ? 'c_group_a' : 'c_group_b',
            r2: isGroupA ? 'r_a_1' : 'r_b_1',
            rc: isGroupA ? 'rc_a_1' : 'rc_b_1',
            attribution: 'gemini-2.5-pro',
            resolvedModeCategory: 3,
            completed: true,
          }));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          activeStreams -= 1;
          stream.end();
        });
      });
    });

    try {
      // 1) Stateless Robin (temporaryChat=true, robinStatefulSession=false, maxConcurrency=2): runs concurrently with zero cross-talk.
      const statelessClient = new GatewayClient({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        temporaryChat: true,
        robinStatefulSession: false,
        maxConcurrency: 2,
        robinCompletedGraceMs: 50,
        connectHttp2: server.connectHttp2,
        auth: { accessToken: async () => 'tok-stateless' },
      });
      expect(statelessClient.resolveEffectiveConcurrency()).toBe(2);

      const reqA: GeminiRequest = { model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'GROUP_A hello' }] }] };
      const reqB: GeminiRequest = { model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'GROUP_B hello' }] }] };

      const pA = consume(statelessClient.stream(reqA));
      const pB = consume(statelessClient.stream(reqB));
      await twoActive.promise;
      expect(maxActive).toBe(2);
      streamGate.resolve();

      const [chunksA, chunksB] = await Promise.all([pA, pB]);
      const partsA = chunksA.flatMap(c => c.candidates?.[0]?.content?.parts ?? []);
      const partsB = chunksB.flatMap(c => c.candidates?.[0]?.content?.parts ?? []);
      expect(partsA.some(p => p.functionCall?.args?.group === 'A')).toBe(true);
      expect(partsA.some(p => p.functionCall?.args?.group === 'B')).toBe(false);
      expect(partsB.some(p => p.functionCall?.args?.group === 'B')).toBe(true);
      expect(partsB.some(p => p.functionCall?.args?.group === 'A')).toBe(false);
    } finally {
      await server.close();
    }

    // 2) Stateful Robin (robinStatefulSession=true, maxConcurrency=3): strictly serial (1) AND holds per-sessionKey lock through commit().
    const turn1Gate = Promise.withResolvers<void>();
    const turnWires: ParsedWire[] = [];
    let statefulActive = 0;
    let statefulMax = 0;
    const statefulServer = await startH2Server((stream, headers) => {
      if (headers[':path'] !== ROBIN_GRPC_PROCESS_QUERY) {
        stream.respond({ ':status': 404 });
        stream.end();
        return;
      }
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        const wire = parseProcessQueryWire(Buffer.concat(chunks));
        turnWires.push(wire);
        const turnNo = turnWires.length;
        statefulActive += 1;
        statefulMax = Math.max(statefulMax, statefulActive);
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        const finishTurn = () => {
          stream.write(encodeRobinFrame({
            text: `answer-${turnNo}`,
            cid: 'c_stateful_1',
            r2: `r_turn_${turnNo}`,
            rc: `rc_turn_${turnNo}`,
            attribution: 'gemini-2.5-pro',
            resolvedModeCategory: 3,
            completed: true,
          }));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          statefulActive -= 1;
          stream.end();
        };
        if (turnNo === 1) void turn1Gate.promise.then(finishTurn);
        else finishTurn();
      });
    });

    try {
      const statefulClient = new GatewayClient({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        temporaryChat: true,
        robinStatefulSession: true,
        maxConcurrency: 3,
        robinCompletedGraceMs: 50,
        connectHttp2: statefulServer.connectHttp2,
        auth: { accessToken: async () => 'tok-stateful' },
      });
      expect(statefulClient.resolveEffectiveConcurrency()).toBe(1);
      const provider = new CustomGeminiProvider('robin', statefulClient, makeProviderHost() as never, () => () => true);

      const ctx1: ContextRecord[] = [message('user', 'Turn 1')];
      const turn1Promise = provider.respond(
        { model: 'gemini-2.5-pro', input: [] } as unknown as Request,
        { context: ctx1, sessionId: 'same-group' },
      );

      // Build Turn 2 context with Turn 1's expected assistant output already appended (queued while Turn 1 is still in flight!).
      // Because Turn 1 holds the per-sessionKey lock until commit() finishes, Turn 2 must observe Turn 1's committed cursor!
      const turn1SyntheticResponse = {
        id: 'rc_turn_1',
        object: 'response',
        created_at: 0,
        status: 'completed',
        model: 'gemini-2.5-pro',
        output: [{
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'answer-1', annotations: [] }],
        }],
      };
      const origin = { instance: 'robin', module: 'gemini-gateway', model: 'gemini-2.5-pro', compatibilityDomain: 'robin' };
      const ctx2: ContextRecord[] = [
        ...ctx1,
        ...responseRecords(turn1SyntheticResponse as never, origin),
        message('user', 'Turn 2'),
      ];

      // Start Turn 2 BEFORE Turn 1 finishes streaming.
      const turn2Promise = provider.respond(
        { model: 'gemini-2.5-pro', input: [] } as unknown as Request,
        { context: ctx2, sessionId: 'same-group' },
      );

      await new Promise(r => setTimeout(r, 30));
      expect(statefulMax).toBe(1);
      expect(turnWires).toHaveLength(1);

      turn1Gate.resolve();
      const [gen1, gen2] = await Promise.all([turn1Promise, turn2Promise]);
      expect(gen1.response.status).toBe('completed');
      expect(gen2.response.status).toBe('completed');
      expect(statefulMax).toBe(1);
      expect(turnWires).toHaveLength(2);
      // Turn 2 received Turn 1's committed cursor (proving sessionKey lock held through commit()!).
      expect(turnWires[1].continuation).toEqual({
        cid: 'c_stateful_1',
        r2: 'r_turn_1',
        rc: 'rc_turn_1',
      });
    } finally {
      await statefulServer.close();
    }
  });
});

describe('3. robinAttachmentCache per-account isolation & request-local resolvedBlobs', () => {
  it('isolates uploaded blobIds by accountId across concurrent requests with identical image bytes', async () => {
    const uploadGate = Promise.withResolvers<void>();
    let uploadsInFlight = 0;
    const bothUploading = Promise.withResolvers<void>();
    const uploadedByAuth: string[] = [];
    const queryByAuth = new Map<string, string[]>();

    const server = await startH2Server((stream, headers) => {
      const path = String(headers[':path'] ?? '');
      const auth = String(headers.authorization ?? '');
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        if (path === ROBIN_UPLOAD_PATH) {
          uploadsInFlight += 1;
          uploadedByAuth.push(auth);
          if (uploadsInFlight === 2) bothUploading.resolve();
          const tokenTag = auth.includes('tok-A') ? 'A' : 'B';
          void uploadGate.promise.then(() => {
            stream.respond({
              ':status': 200,
              'x-goog-upload-status': 'active',
              'x-goog-upload-url': `http://127.0.0.1:${server.port}/upload/session-${tokenTag}`,
            });
            stream.end();
          });
          return;
        }
        if (path.startsWith('/upload/session-')) {
          const tag = path.endsWith('-A') ? 'A' : 'B';
          stream.respond({ ':status': 200, 'x-goog-upload-status': 'final' });
          stream.end(`blob-for-account-${tag}`);
          return;
        }
        if (path === ROBIN_GRPC_PROCESS_QUERY) {
          const wire = parseProcessQueryWire(Buffer.concat(chunks));
          queryByAuth.set(auth, wire.blobIds);
          stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
          stream.write(encodeRobinFrame({
            text: `saw-${wire.blobIds.join(',')}`,
            cid: `c_${auth}`,
            r2: 'r_1',
            rc: 'rc_1',
            completed: true,
          }));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
          return;
        }
        stream.respond({ ':status': 404 });
        stream.end();
      });
    });

    try {
      let pick = 0;
      const client = new GatewayClient({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        robinUploadOrigin: `http://127.0.0.1:${server.port}`,
        protocol: 'robin',
        temporaryChat: true,
        robinStatefulSession: false,
        maxConcurrency: 2,
        robinCompletedGraceMs: 20,
        connectHttp2: server.connectHttp2,
        auth: {
          accessToken: async () => 'unused',
          selectAccounts: () => (pick++ === 0 ? ['acct_A', 'acct_B'] : ['acct_B', 'acct_A']),
          accessTokenFor: async id => (id === 'acct_A' ? 'tok-A' : 'tok-B'),
        },
      });

      const imgReq: GeminiRequest = {
        model: 'gemini-2.5-pro',
        contents: [{
          role: 'user',
          parts: [
            { text: 'describe' },
            { inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 } },
          ],
        }],
      };

      const pA = consume(client.stream(imgReq));
      const pB = consume(client.stream(imgReq));
      await bothUploading.promise;
      uploadGate.resolve();

      await Promise.all([pA, pB]);
      expect(uploadedByAuth).toHaveLength(2);
      expect(queryByAuth.get('Bearer tok-A')).toEqual(['blob-for-account-A']);
      expect(queryByAuth.get('Bearer tok-B')).toEqual(['blob-for-account-B']);
    } finally {
      await server.close();
    }
  });

  it('survives concurrent 401 cache clear while another request on the same account is finishing attachment upload', async () => {
    const uploadStarted = Promise.withResolvers<void>();
    const allowUploadFinish = Promise.withResolvers<void>();
    let saw401Cleared = false;

    const server = await startH2Server((stream, headers) => {
      const path = String(headers[':path'] ?? '');
      const auth = String(headers.authorization ?? '');
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        if (path === ROBIN_UPLOAD_PATH) {
          uploadStarted.resolve();
          void allowUploadFinish.promise.then(() => {
            stream.respond({
              ':status': 200,
              'x-goog-upload-status': 'active',
              'x-goog-upload-url': `http://127.0.0.1:${server.port}/upload/local-snap`,
            });
            stream.end();
          });
          return;
        }
        if (path === '/upload/local-snap') {
          stream.respond({ ':status': 200, 'x-goog-upload-status': 'final' });
          stream.end('blob-local-survived');
          return;
        }
        if (path === ROBIN_GRPC_PROCESS_QUERY) {
          const wire = parseProcessQueryWire(Buffer.concat(chunks));
          // The sibling text-only request hits 401 first, triggering clearRobinAttachmentCacheFor('acct_A').
          if (wire.userText.includes('TRIGGER_401') && auth === 'Bearer tok-1') {
            saw401Cleared = true;
            stream.respond({ ':status': 401 });
            stream.end();
            return;
          }
          stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
          stream.write(encodeRobinFrame({
            text: wire.blobIds.length ? `ok:${wire.blobIds[0]}` : 'ok:text',
            cid: 'c_ok',
            r2: 'r_ok',
            rc: 'rc_ok',
            completed: true,
          }));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
        }
      });
    });

    try {
      const client = new GatewayClient({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        robinUploadOrigin: `http://127.0.0.1:${server.port}`,
        protocol: 'robin',
        temporaryChat: true,
        robinStatefulSession: false,
        maxConcurrency: 2,
        robinCompletedGraceMs: 20,
        connectHttp2: server.connectHttp2,
        auth: {
          accessToken: async () => 'tok-1',
          selectAccounts: () => ['acct_A'],
          accessTokenFor: async (_id, force) => (force ? 'tok-2' : 'tok-1'),
        },
      });

      const imgReq: GeminiRequest = {
        model: 'gemini-2.5-pro',
        contents: [{ role: 'user', parts: [{ text: 'image-req' }, { inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 } }] }],
      };
      const trigger401Req: GeminiRequest = {
        model: 'gemini-2.5-pro',
        contents: [{ role: 'user', parts: [{ text: 'TRIGGER_401' }] }],
      };

      const pImg = consume(client.stream(imgReq));
      await uploadStarted.promise;
      // Run 401 request while pImg is mid-upload; it clears robinAttachmentCache for acct_A.
      const p401 = consume(client.stream(trigger401Req));
      await vi.waitFor(() => expect(saw401Cleared).toBe(true));
      allowUploadFinish.resolve();

      const [imgChunks, retryChunks] = await Promise.all([pImg, p401]);
      expect(imgChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text).join('')).toContain('ok:blob-local-survived');
      expect(retryChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text).join('')).toContain('ok:text');
    } finally {
      await server.close();
    }
  });
});

describe('4. OAuth single-flight refresh, stale-401 dedupe, fresh merge, and cooldown timestamp guard', () => {
  const oauthConfig: DesktopOAuthConfig = {
    clientId: 'test-client',
    scopes: ['openid', 'email'],
    authEndpoint: 'https://oauth.test/auth',
    tokenEndpoint: 'https://oauth.test/token',
  };

  function seedAccount(dir: string, overrides: Partial<{
    id: string;
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    termsStatus: 'accepted' | 'pending' | 'required';
  }> = {}) {
    const oauth = new DesktopOAuth(oauthConfig, dir);
    // Compute matching profile hash via read/write through initial state file.
    const tmpAuth = oauth;
    void tmpAuth;
    const profile = (oauth as unknown as { profile: string }).profile;
    writeState(join(dir, 'oauth-accounts.json'), {
      version: 1,
      profile,
      primaryId: overrides.id ?? 'acct_A',
      accounts: [{
        id: overrides.id ?? 'acct_A',
        accessToken: overrides.accessToken ?? 'tok-old',
        refreshToken: overrides.refreshToken ?? 'ref-1',
        expiresAt: overrides.expiresAt ?? (Date.now() - 1_000),
        addedAt: '2026-01-01T00:00:00.000Z',
        termsStatus: overrides.termsStatus ?? 'pending',
      }],
    });
  }

  it('coalesces concurrent expiry refreshes and skips duplicate forced refresh for staggered 401s on the same failed token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ggw-oauth-conc-'));
    try {
      seedAccount(dir, { accessToken: 'tok-old', expiresAt: Date.now() - 1_000 });
      const gate = Promise.withResolvers<void>();
      let refreshCalls = 0;
      const tokenFetch = vi.fn<typeof globalThis.fetch>(async () => {
        refreshCalls += 1;
        await gate.promise;
        return Response.json({
          access_token: `tok-new-${refreshCalls}`,
          refresh_token: `ref-${refreshCalls + 1}`,
          expires_in: 3600,
        });
      });

      const oauth = new DesktopOAuth(oauthConfig, dir, tokenFetch);
      // 3 concurrent callers hit expiry simultaneously -> exactly 1 refresh HTTP call.
      const p1 = oauth.accessTokenFor('acct_A');
      const p2 = oauth.accessTokenFor('acct_A');
      const p3 = oauth.accessTokenFor('acct_A');
      gate.resolve();
      const tokens = await Promise.all([p1, p2, p3]);
      expect(tokens).toEqual(['tok-new-1', 'tok-new-1', 'tok-new-1']);
      expect(refreshCalls).toBe(1);

      // Staggered 401 arrives AFTER refresh finished, still reporting failedToken='tok-old':
      // must reuse 'tok-new-1' without triggering a second refresh!
      const staggered = await oauth.accessTokenFor('acct_A', true, 'tok-old');
      expect(staggered).toBe('tok-new-1');
      expect(refreshCalls).toBe(1);

      // A genuine 401 on the NEW token ('tok-new-1') DOES trigger a refresh.
      const genuine = await oauth.accessTokenFor('acct_A', true, 'tok-new-1');
      expect(genuine).toBe('tok-new-2');
      expect(refreshCalls).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('dedupes staggered 401 refreshes end-to-end across 2 concurrent GatewayClient streams on the same account', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ggw-e2e-401-'));
    try {
      seedAccount(dir, { accessToken: 'tok-stale', expiresAt: Date.now() + 600_000 });
      let refreshCalls = 0;
      const oauth = new DesktopOAuth(oauthConfig, dir, async () => {
        refreshCalls += 1;
        return Response.json({
          access_token: `tok-rotated-${refreshCalls}`,
          refresh_token: 'ref-2',
          expires_in: 3600,
        });
      });

      const stream2Hold401 = Promise.withResolvers<void>();
      let stream1RefreshedSeen = false;
      const fetchMock = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
        const auth = new Headers(init?.headers).get('Authorization');
        const body = String(init?.body ?? '');
        if (auth === 'Bearer tok-stale') {
          // Stream 2 waits until Stream 1 has already finished refreshing and succeeded with tok-rotated-1.
          if (body.includes('STREAM_B')) await stream2Hold401.promise;
          return new Response(null, { status: 401 });
        }
        if (auth === 'Bearer tok-rotated-1') {
          if (body.includes('STREAM_A')) {
            stream1RefreshedSeen = true;
            stream2Hold401.resolve();
          }
          return Response.json({ text: body.includes('STREAM_A') ? 'ok-A' : 'ok-B', done: true });
        }
        return new Response(null, { status: 401 });
      });

      const client = new GatewayClient({
        baseUrl: 'http://gw.test',
        protocol: 'rpc',
        temporaryChat: true,
        maxConcurrency: 2,
        fetch: fetchMock,
        auth: {
          accessToken: force => oauth.accessToken(force),
          selectAccounts: () => ['acct_A'],
          accessTokenFor: (id, force, failedToken) => oauth.accessTokenFor(id, force, failedToken),
        },
      });

      const reqA: GeminiRequest = { model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'STREAM_A' }] }] };
      const reqB: GeminiRequest = { model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'STREAM_B' }] }] };

      const [resA, resB] = await Promise.all([consume(client.stream(reqA)), consume(client.stream(reqB))]);
      expect(stream1RefreshedSeen).toBe(true);
      expect(refreshCalls).toBe(1);
      expect(resA.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text).join('')).toBe('ok-A');
      expect(resB.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text).join('')).toBe('ok-B');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves concurrent termsStatus updates and never resurrects an account deleted during an in-flight refresh', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ggw-oauth-merge-'));
    try {
      // Sub-case A: termsStatus updated while refresh is in flight.
      seedAccount(dir, { accessToken: 'tok-old', expiresAt: Date.now() - 1_000, termsStatus: 'pending' });
      const gateA = Promise.withResolvers<void>();
      const oauthA = new DesktopOAuth(oauthConfig, dir, async () => {
        await gateA.promise;
        return Response.json({ access_token: 'tok-fresh', expires_in: 3600 });
      });
      const refreshA = oauthA.accessTokenFor('acct_A');
      oauthA.setAccountTermsStatus('acct_A', 'accepted', { version: 7 });
      gateA.resolve();
      expect(await refreshA).toBe('tok-fresh');
      const acctAfter = oauthA.listAccounts().find(a => a.id === 'acct_A');
      expect(acctAfter?.termsStatus).toBe('accepted');
      expect(acctAfter?.termsVersion).toBe(7);

      // Sub-case B: account removed while refresh is in flight -> must NOT be resurrected.
      seedAccount(dir, { accessToken: 'tok-old', expiresAt: Date.now() - 1_000 });
      const gateB = Promise.withResolvers<void>();
      const oauthB = new DesktopOAuth(oauthConfig, dir, async () => {
        await gateB.promise;
        return Response.json({ access_token: 'tok-ghost', expires_in: 3600 });
      });
      const refreshB = oauthB.accessTokenFor('acct_A');
      oauthB.removeAccount('acct_A');
      gateB.resolve();
      await refreshB;
      expect(oauthB.listAccounts()).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents an older concurrent stream success from wiping a fresher cooldown or authInvalid verdict', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ggw-ctrl-cd-'));
    try {
      const ctrl = new GatewayControl(dir);
      const startedBefore = Date.now() - 500;
      ctrl.markAccountCooldown('acct_A', 60_000, 'HTTP 429');
      expect(ctrl.isAccountCoolingDown('acct_A')).toBe(true);

      // Older stream (startedBefore) finishing later must NOT wipe the newer cooldown.
      ctrl.clearAccountCooldown('acct_A', startedBefore);
      expect(ctrl.isAccountCoolingDown('acct_A')).toBe(true);

      // Newer stream (started after cooldown) finishing DOES clear cooldown.
      ctrl.clearAccountCooldown('acct_A', Date.now() + 10);
      expect(ctrl.isAccountCoolingDown('acct_A')).toBe(false);

      // Same protection for permanent authInvalid.
      const beforeInvalid = Date.now() - 500;
      ctrl.markAccountAuthInvalid('acct_A', 'invalid_grant');
      ctrl.clearAccountCooldown('acct_A', beforeInvalid);
      expect(ctrl.getAccountRuntime('acct_A').authInvalid).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('5. HTTP/2 single-stream cancel never destroys shared ClientHttp2Session', () => {
  it('cancels only the aborted stream with NGHTTP2_CANCEL while sibling stream on the same shared ClientHttp2Session finishes cleanly', async () => {
    const bothOpen = Promise.withResolvers<void>();
    const stream1Canceled = Promise.withResolvers<number>();
    let openCount = 0;
    let stream2Handle: http2.ServerHttp2Stream | undefined;

    const server = await startH2Server((stream, headers) => {
      if (headers[':path'] !== ROBIN_GRPC_PROCESS_QUERY) {
        stream.respond({ ':status': 404 });
        stream.end();
        return;
      }
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        const wire = parseProcessQueryWire(Buffer.concat(chunks));
        const isFirst = wire.userText.includes('STREAM_ONE');
        openCount += 1;
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(encodeRobinFrame({
          text: isFirst ? 'part-1 ' : 'part-2 ',
          cid: isFirst ? 'c_1' : 'c_2',
          r2: isFirst ? 'r_1' : 'r_2',
          rc: isFirst ? 'rc_1' : 'rc_2',
        }));

        if (isFirst) {
          stream.on('close', () => {
            stream1Canceled.resolve(stream.rstCode);
          });
        } else {
          stream2Handle = stream;
        }
        if (openCount === 2) bothOpen.resolve();
      });
    });

    const sharedSession = http2.connect(`http://127.0.0.1:${server.port}`);
    const baselineErrorListeners = sharedSession.listenerCount('error');

    try {
      const client = new GatewayClient({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        temporaryChat: true,
        robinStatefulSession: false,
        maxConcurrency: 2,
        robinCompletedGraceMs: 20,
        connectHttp2: async () => sharedSession,
        auth: { accessToken: async () => 'tok-h2' },
      });

      const ctrl1 = new AbortController();
      const s1 = client.stream(
        { model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'STREAM_ONE' }] }] },
        { signal: ctrl1.signal },
      );
      const s2 = client.stream(
        { model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'STREAM_TWO' }] }] },
      );

      // Start consuming both streams so both open concurrently on sharedSession.
      const firstChunk1 = s1.next();
      const firstChunk2 = s2.next();
      await bothOpen.promise;
      expect((await firstChunk1).done).toBe(false);
      expect((await firstChunk2).done).toBe(false);

      // Abort Stream 1: must cancel ONLY Stream 1 (NGHTTP2_CANCEL) and keep sharedSession alive!
      ctrl1.abort(new Error('group-1-abort'));
      await expect(consume(s1)).rejects.toThrow('group-1-abort');
      const rstCode = await stream1Canceled.promise;
      expect(rstCode).toBe(http2.constants.NGHTTP2_CANCEL);

      // Wait longer than closeSessionGracefully's 250ms destroy timeout to guarantee sharedSession is never torn down.
      await new Promise(r => setTimeout(r, 320));
      expect(sharedSession.closed).toBe(false);
      expect(sharedSession.destroyed).toBe(false);

      // Now complete Stream 2 on that exact same sharedSession!
      stream2Handle!.write(encodeRobinFrame({
        text: 'part-2 finished-intact',
        cid: 'c_2',
        r2: 'r_2',
        rc: 'rc_2',
        completed: true,
      }));
      stream2Handle!.on('wantTrailers', () => stream2Handle!.sendTrailers({ 'grpc-status': '0' }));
      stream2Handle!.end();

      const rest2 = await consume(s2);
      const text2 = rest2.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join('');
      expect(text2).toContain('finished-intact');
      expect(sharedSession.closed).toBe(false);
      expect(sharedSession.destroyed).toBe(false);
      // Zero leaked session 'error' listeners after both streams exit.
      expect(sharedSession.listenerCount('error')).toBe(baselineErrorListeners);

      // Explicitly marked shared session also survives single-stream exit.
      const markedSession = http2.connect(`http://127.0.0.1:${server.port}`);
      markSharedHttp2Session(markedSession);
      const markedClient = new GatewayClient({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        temporaryChat: true,
        robinStatefulSession: false,
        maxConcurrency: 2,
        connectHttp2: async () => markedSession,
        auth: { accessToken: async () => 'tok-h2' },
      });
      const soloAbort = new AbortController();
      soloAbort.abort(new Error('pre-abort'));
      await expect(consume(markedClient.stream(
        { model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'STREAM_ONE' }] }] },
        { signal: soloAbort.signal },
      ))).rejects.toThrow('pre-abort');
      expect(markedSession.destroyed).toBe(false);
      markedSession.destroy();
    } finally {
      sharedSession.destroy();
      await server.close();
    }
  });
});

describe('6. WebUI maxConcurrency default-off persistence and validation', () => {
  it('defaults to 1 (omitted from persisted options), saves 2/3, preserves across presets, and clears back on 1', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ggw-webui-conc-'));
    try {
      let currentEntry: LLMProviderEntry = {
        kind: 'gemini-gateway',
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        spec: { model: 'gemini-2.5-pro', thinking: true },
        options: { protocol: 'robin', authMode: 'oauth', temporaryChat: true },
      };
      const host = {
        stateDir,
        log: nullLogger(),
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        currentEntry: () => currentEntry,
      };
      const instance = gatewayProvider.create('draft', currentEntry, host);
      const ui = gatewayWebUi({
        language: 'zh',
        editing: true,
        entries: () => [{ name: 'draft', entry: currentEntry }],
        save: (_name: string, next: LLMProviderEntry) => { currentEntry = next; },
        instance: () => instance,
      });

      // Default is 1 (off) and Robin stateful continuation defaults to true.
      const initial = await ui.invoke!('gateway', 'state', [{ name: 'draft' }]) as GatewayPanelState;
      expect(initial.maxConcurrency).toBe(1);
      expect(initial.robinStatefulSession).toBe(true);
      expect(currentEntry.options?.maxConcurrency).toBeUndefined();

      // Enable 2 concurrent requests.
      const saved2 = await ui.invoke!('gateway', 'save-options', [{
        name: 'draft',
        protocol: 'robin',
        authMode: 'oauth',
        temporaryChat: true,
        maxConcurrency: 2,
      }]) as GatewayPanelState;
      expect(saved2.maxConcurrency).toBe(2);
      expect(currentEntry.options?.maxConcurrency).toBe(2);

      // Preset switch preserves maxConcurrency via preservedConnectionOptions.
      expect(preservedConnectionOptions(currentEntry.options)).toMatchObject({ maxConcurrency: 2 });
      const switchedOfficial = await ui.invoke!('gateway', 'apply-preset', [{
        name: 'draft',
        preset: 'official',
      }]) as GatewayPanelState;
      expect(switchedOfficial.isOfficialGemini).toBe(true);
      expect(switchedOfficial.maxConcurrency).toBe(2);
      expect(switchedOfficial.robinStatefulSession).toBe(false);

      // Resetting back to 1 cleans up options.maxConcurrency.
      const reset1 = await ui.invoke!('gateway', 'save-options', [{
        name: 'draft',
        protocol: 'gemini',
        maxConcurrency: 1,
      }]) as GatewayPanelState;
      expect(reset1.maxConcurrency).toBe(1);
      expect(currentEntry.options?.maxConcurrency).toBeUndefined();

      // Reject out-of-range values.
      await expect(ui.invoke!('gateway', 'save-options', [{
        name: 'draft',
        protocol: 'gemini',
        maxConcurrency: 4,
      }])).rejects.toThrow();
      await expect(ui.invoke!('gateway', 'save-options', [{
        name: 'draft',
        protocol: 'gemini',
        maxConcurrency: 0,
      }])).rejects.toThrow();

      await instance.stop?.();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
