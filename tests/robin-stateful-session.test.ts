import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import {
  functionCall,
  functionResult,
  message,
  responseRecords,
  type ContextRecord,
} from 'cortico/protocol/open-responses/context.ts';
import type { Request } from 'cortico/protocol/open-responses/index.ts';
import { describe, expect, it, vi } from 'vitest';
import { GatewayClient } from '../src/client.ts';
import { GatewayControl } from '../src/control.ts';
import type { Http2Connector } from '../src/http.ts';
import gatewayProvider from '../src/index.ts';
import { CustomGeminiProvider } from '../src/native.ts';
import { OAUTH_ACCOUNTS_FILE, type DesktopOAuthConfig } from '../src/oauth.ts';
import { configuration } from '../src/options.ts';
import {
  buildProcessQueryWire,
  decodeProcessQueryFrame,
  frameGrpcMessage,
  lengthDelimited,
  parseProtobuf,
  ROBIN_GRPC_PROCESS_QUERY,
  streamRobinGrpc,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';
import {
  ROBIN_SESSION_MAX_DEPTH,
  ROBIN_SESSION_MAX_IMAGES,
  RobinSessionCache,
} from '../src/robin-session-cache.ts';
import { modelSettings } from '../src/webui/model-settings.ts';
import { gatewayWebUi } from '../src/webui/server.ts';

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

interface ParsedWireRequest {
  userText: string;
  temporaryChat: boolean;
  continuation?: { cid: string; r2: string; rc: string };
}

function parseProcessQueryWire(body: Buffer): ParsedWireRequest {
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
  return { userText, temporaryChat, continuation };
}

function encodeRobinResponseFrame(opts: {
  text?: string;
  thought?: string;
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
  if (opts.thought !== undefined) modelParts.push(lengthDelimited(12, stringField(1, opts.thought)));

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

interface MockTurnHandler {
  (req: ParsedWireRequest, headers: http2.IncomingHttpHeaders, callIndex: number): {
    status?: number;
    grpcStatus?: number;
    frames?: Buffer[];
  };
}

async function withMockRobinServer(
  handler: MockTurnHandler,
  fn: (opts: {
    baseUrl: string;
    connectHttp2: Http2Connector;
    requests: ParsedWireRequest[];
    authHeaders: string[];
  }) => Promise<void>,
): Promise<void> {
  const requests: ParsedWireRequest[] = [];
  const authHeaders: string[] = [];
  let callIndex = 0;
  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => {
      const parsed = parseProcessQueryWire(Buffer.concat(chunks));
      requests.push(parsed);
      authHeaders.push(String(headers.authorization ?? ''));
      const result = handler(parsed, headers, callIndex++);
      const httpStatus = result.status ?? 200;
      const grpcStatus = result.grpcStatus ?? 0;
      stream.respond({ ':status': httpStatus, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      for (const frame of result.frames ?? []) stream.write(frame);
      stream.on('wantTrailers', () => {
        stream.sendTrailers({ 'grpc-status': String(grpcStatus) });
      });
      stream.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  const baseUrl = 'https://robinfrontend-pa.googleapis.com';
  const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${address.port}`);
  try {
    await fn({ baseUrl, connectHttp2, requests, authHeaders });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function makeProviderHost(blobs: Record<string, Buffer> = {}, onReadBlob?: (handle: string) => void) {
  return {
    log: nullLogger(),
    stateDir: tmpdir(),
    secret: () => undefined,
    readBlob: (handle: string) => {
      onReadBlob?.(handle);
      return blobs[handle] ?? null;
    },
    keepThinking: () => false,
    save: () => {},
  };
}

describe('Robin stateful temporary-session continuation', () => {
  it('encodes field 4 continuation alongside temporaryChat=true and decodes turnResponseId (r2)', () => {
    const wire = buildProcessQueryWire({
      userText: 'Incremental delta',
      model: 'gemini-4-neon',
      thinking: true,
      reasoningEffort: 'low',
      temporaryChat: true,
      continuation: { conversationId: 'c_abc123', turnResponseId: 'r_def456', choiceId: 'rc_ghi789' },
    });
    const parsed = parseProcessQueryWire(wire);
    expect(parsed.userText).toBe('Incremental delta');
    expect(parsed.temporaryChat).toBe(true);
    expect(parsed.continuation).toEqual({ cid: 'c_abc123', r2: 'r_def456', rc: 'rc_ghi789' });

    const rawFrame = encodeRobinResponseFrame({
      text: 'Hello',
      cid: 'c_abc123',
      r2: 'r_next999',
      rc: 'rc_next888',
      attribution: 'Used 4 Neon model',
      resolvedModeCategory: 3,
      completed: true,
    });
    const decoded = decodeProcessQueryFrame(rawFrame.subarray(5));
    expect(decoded?.conversationId).toBe('c_abc123');
    expect(decoded?.turnResponseId).toBe('r_next999');
    expect(decoded?.responseId).toBe('rc_next888');
    expect(decoded?.completed).toBe(true);
  });

  it('continues across single-turn tool loops and cross-turn external_event_frame while keeping full-context token anchor honest', async () => {
    await withMockRobinServer((_req, _headers, idx) => {
      if (idx === 0) {
        return {
          frames: [encodeRobinResponseFrame({
            text: '<tool_call>{"name":"read_file","args":{"path":"notes.md"}}</tool_call>',
            cid: 'c_sess_1',
            r2: 'r_turn_1',
            rc: 'rc_turn_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          })],
        };
      }
      if (idx === 1) {
        return {
          frames: [encodeRobinResponseFrame({
            text: '<tool_call>{"name":"pet_say","args":{"text":"Done reading"}}</tool_call><tool_call>{"name":"end_turn","args":{}}</tool_call>',
            cid: 'c_sess_1',
            r2: 'r_turn_2',
            rc: 'rc_turn_2',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          })],
        };
      }
      return {
        frames: [encodeRobinResponseFrame({
          text: 'Got your new QQ message!',
          cid: 'c_sess_1',
          r2: 'r_turn_3',
          rc: 'rc_turn_3',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        })],
      };
    }, async ({ baseUrl, connectHttp2, requests }) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        temporaryChat: true,
        estimateRobinTokens: true,
        robinStatefulSession: true,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const longSystem = 'System rulebook: ' + 'context-line '.repeat(600);
      const tools: Request['tools'] = [
        { type: 'function', name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
        { type: 'function', name: 'pet_say', description: 'Say text', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
        { type: 'function', name: 'end_turn', description: 'End turn', parameters: { type: 'object' } },
      ];

      const ctx: ContextRecord[] = [
        message('system', longSystem),
        message('user', 'Please check notes.md'),
      ];

      // Turn 1: cold start
      const r1 = await provider.respond({ model: 'gemini-4-neon', tools, input: [] }, { sessionId: 'main', context: ctx });
      expect(requests[0].continuation).toBeUndefined();
      expect(requests[0].temporaryChat).toBe(true);
      expect(requests[0].userText).toContain('<system_instruction>');
      expect(requests[0].userText).toContain('<available_tools>');
      const call1 = r1.response.output.find(item => item.type === 'function_call')!;
      expect(call1.type).toBe('function_call');
      const r1Native = (r1.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(r1Native?.sessionReuse).toBe('cold');
      expect(r1.attempts[0].meters.input).toBeGreaterThan(1_000);

      // Turn 2: same-turn tool result continuation
      ctx.push(...responseRecords(r1.response, r1.origin), functionResult(call1.call_id, 'Secret note: alpha-42'));
      const r2 = await provider.respond({ model: 'gemini-4-neon', tools, input: [] }, { sessionId: 'main', context: ctx });

      expect(requests[1].continuation).toEqual({ cid: 'c_sess_1', r2: 'r_turn_1', rc: 'rc_turn_1' });
      expect(requests[1].temporaryChat).toBe(true);
      expect(requests[1].userText).not.toContain('<system_instruction>');
      expect(requests[1].userText).not.toContain('<available_tools>');
      expect(requests[1].userText).not.toContain('Please check notes.md');
      expect(requests[1].userText).toContain('[Caller Tool Result]');
      expect(requests[1].userText).toContain('name="read_file"');
      expect(requests[1].userText).toContain('Secret note: alpha-42');
      expect(requests[1].userText).toContain('Keep tool calls in <tool_call>{"name":"...","args":{}}</tool_call> tags.');
      const r2Native = (r2.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(r2Native?.sessionReuse).toBe('continued');
      expect(r2Native?.continuationDepth).toBe(2);
      expect(Number(r2Native?.requestTextBytes)).toBeLessThan(Number(r2Native?.fullContextBytes) / 10);
      expect(r2.attempts[0].meters.input).toBeGreaterThan(1_000);
      expect(r2.attempts[0].meters.cachedInput).toBe(0);

      // Turn 3: cross-turn after end_turn + synthetic external_event_frame
      const r2Calls = r2.response.output.filter(item => item.type === 'function_call');
      ctx.push(
        ...responseRecords(r2.response, r2.origin),
        functionResult(r2Calls[0].call_id, 'sent'),
        functionResult(r2Calls[1].call_id, 'ok'),
        functionCall('evf_9', 'external_event_frame', '{}'),
        functionResult('evf_9', '[External events (1)]\n[22:45] QQ: Hello again!'),
      );
      const r3 = await provider.respond({ model: 'gemini-4-neon', tools, input: [] }, { sessionId: 'main', context: ctx });

      expect(requests[2].continuation).toEqual({ cid: 'c_sess_1', r2: 'r_turn_2', rc: 'rc_turn_2' });
      expect(requests[2].userText).not.toContain('Secret note: alpha-42');
      expect(requests[2].userText).toContain('external_event_frame');
      expect(requests[2].userText).toContain('QQ: Hello again!');
      const r3Native = (r3.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(r3Native?.sessionReuse).toBe('continued');
      expect(r3Native?.continuationDepth).toBe(3);
    });
  });

  it('does not suffer false prefix drift when historyMedia=latest omits an earlier-turn image blob', async () => {
    const readHandles: string[] = [];
    await withMockRobinServer((_req, _headers, idx) => ({
      frames: [encodeRobinResponseFrame({
        text: idx === 0 ? 'That is a red pixel.' : 'Yes, still red.',
        cid: 'c_img_1',
        r2: `r_img_${idx + 1}`,
        rc: `rc_img_${idx + 1}`,
        attribution: 'Used 4 Neon model',
        resolvedModeCategory: 3,
        completed: true,
      })],
    }), async ({ baseUrl, connectHttp2, requests }) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        temporaryChat: true,
        robinStatefulSession: true,
        uploadAttachment: async () => 'blob_uploaded_1',
        connectHttp2,
      });
      const provider = new CustomGeminiProvider(
        'robin',
        client,
        makeProviderHost({ img_blob_1: TINY_PNG_BYTES }, h => readHandles.push(h)) as never,
        () => () => true,
      );

      const ctx: ContextRecord[] = [
        message('system', 'Visual helper'),
        {
          version: 2,
          item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What is in this screenshot?' }] },
          context: { blobs: [{ handle: 'img_blob_1', mime: 'image/png', fallbackText: '[image]' }] },
        },
      ];

      const r1 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(readHandles).toEqual(['img_blob_1']);
      expect(requests[0].continuation).toBeUndefined();

      readHandles.length = 0;

      ctx.push(...responseRecords(r1.response, r1.origin), message('user', 'Are you sure it was red?'));
      const r2 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });

      expect(readHandles).toEqual([]);
      expect(requests[1].continuation).toEqual({ cid: 'c_img_1', r2: 'r_img_1', rc: 'rc_img_1' });
      expect(requests[1].userText).not.toContain('[Earlier image omitted]');
      expect(requests[1].userText).toContain('Are you sure it was red?');
      // Tool-less chats must NOT receive the <tool_call> continuation anchor.
      expect(requests[1].userText).not.toContain('<tool_call>');
      const r2Native = (r2.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(r2Native?.sessionReuse).toBe('continued');
    });
  });

  it('aborts silently expired temporary chats on first-frame cid mismatch and falls back cleanly to cold replay with zero leaked text', async () => {
    const streamedDeltas: string[] = [];
    await withMockRobinServer((req, _headers, idx) => {
      if (idx === 0) {
        return {
          frames: [encodeRobinResponseFrame({
            text: 'Noted secret code SKY-99.',
            cid: 'c_old_1',
            r2: 'r_old_1',
            rc: 'rc_old_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          })],
        };
      }
      if (idx === 1) {
        expect(req.continuation?.cid).toBe('c_old_1');
        return {
          frames: [encodeRobinResponseFrame({
            text: 'AMNESIA: Which secret code are you talking about?',
            cid: 'c_unexpected_brand_new',
            r2: 'r_bad_1',
            rc: 'rc_bad_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          })],
        };
      }
      expect(req.continuation).toBeUndefined();
      expect(req.userText).toContain('SKY-99');
      return {
        frames: [encodeRobinResponseFrame({
          text: 'The secret code is SKY-99.',
          cid: 'c_fresh_2',
          r2: 'r_fresh_2',
          rc: 'rc_fresh_2',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        })],
      };
    }, async ({ baseUrl, connectHttp2, requests }) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        temporaryChat: true,
        robinStatefulSession: true,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);

      const ctx: ContextRecord[] = [message('user', 'Remember SKY-99.')];
      const r1 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });

      ctx.push(...responseRecords(r1.response, r1.origin), message('user', 'Repeat the code.'));
      const r2 = await provider.respond({ model: 'gemini-4-neon', input: [] }, {
        sessionId: 'main',
        context: ctx,
        onEvent: ev => {
          if (ev.type === 'response.output_text.delta') streamedDeltas.push(ev.delta);
        },
      });

      expect(requests).toHaveLength(3);
      expect(streamedDeltas.join('')).toBe('The secret code is SKY-99.');
      expect(streamedDeltas.join('')).not.toContain('AMNESIA');
      expect(r2.attempts).toHaveLength(2);
      const fallbackRouting = (r2.attempts[1].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(fallbackRouting?.sessionReuse).toBe('fallback-cold');
      expect(fallbackRouting?.sessionReason).toBe('cid-mismatch');
    });
  });

  it('retries cold on pre-output continuation 500 error, never cold-retries 422 safety refusals, and skips committing truncated turns', async () => {
    // 1) Pre-output 500 on continuation -> transparent cold fallback
    await withMockRobinServer((_req, _headers, idx) => {
      if (idx === 0) {
        return {
          frames: [encodeRobinResponseFrame({
            text: 'First reply.',
            cid: 'c_err_1',
            r2: 'r_err_1',
            rc: 'rc_err_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          })],
        };
      }
      if (idx === 1) return { status: 500, grpcStatus: 13 };
      return {
        frames: [encodeRobinResponseFrame({
          text: 'Recovered via cold start.',
          cid: 'c_err_2',
          r2: 'r_err_2',
          rc: 'rc_err_2',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        })],
      };
    }, async ({ baseUrl, connectHttp2, requests }) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const ctx: ContextRecord[] = [message('user', 'Hi')];
      const r1 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      ctx.push(...responseRecords(r1.response, r1.origin), message('user', 'Next'));
      const r2 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(requests).toHaveLength(3);
      expect(requests[1].continuation?.cid).toBe('c_err_1');
      expect(requests[2].continuation).toBeUndefined();
      const text = r2.response.output
        .filter(i => i.type === 'message')
        .map(i => (i.content[0] as { text: string }).text)
        .join('');
      expect(text).toBe('Recovered via cold start.');
    });

    // 2) Truncated hallucinated multi-turn output -> cursor must NOT be committed
    await withMockRobinServer((_req, _headers, idx) => ({
      frames: [encodeRobinResponseFrame({
        text: idx === 0 ? 'Clean part.\n[User]\nHallucinated follow-up' : 'Fresh cold turn.',
        cid: `c_trunc_${idx + 1}`,
        r2: `r_trunc_${idx + 1}`,
        rc: `rc_trunc_${idx + 1}`,
        attribution: 'Used 4 Neon model',
        resolvedModeCategory: 3,
        completed: true,
      })],
    }), async ({ baseUrl, connectHttp2, requests }) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const ctx: ContextRecord[] = [message('user', 'Hello')];
      const r1 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      ctx.push(...responseRecords(r1.response, r1.origin), message('user', 'Follow up'));
      await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(requests[1].continuation).toBeUndefined();
    });

    // 3) 422 safety refusal on continuation -> fail immediately without cold retry
    await withMockRobinServer((_req, _headers, idx) => ({
      frames: [encodeRobinResponseFrame({
        text: idx === 0
          ? 'Normal turn 1.'
          : 'I can help with many kinds of requests, but it appears this one would go against my [guidelines](https://gemini.google/policy-guidelines/).',
        cid: 'c_safe_1',
        r2: `r_safe_${idx + 1}`,
        rc: `rc_safe_${idx + 1}`,
        attribution: 'Used 4 Neon model',
        resolvedModeCategory: 3,
        completed: true,
      })],
    }), async ({ baseUrl, connectHttp2, requests }) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const ctx: ContextRecord[] = [message('user', 'Start')];
      const r1 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      ctx.push(...responseRecords(r1.response, r1.origin), message('user', 'Unsafe prompt'));
      await expect(provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx }))
        .rejects.toMatchObject({ status: 422 });
      expect(requests).toHaveLength(2);
    });
  });

  it('isolates main vs fork sessions, bypasses diagnostic probes, and falls back cold on system/prefix drift', async () => {
    await withMockRobinServer((req, _headers, idx) => ({
      frames: [encodeRobinResponseFrame({
        text: `Reply ${idx + 1}`,
        cid: req.continuation?.cid ?? `c_iso_${idx + 1}`,
        r2: `r_iso_${idx + 1}`,
        rc: `rc_iso_${idx + 1}`,
        attribution: 'Used 4 Neon model',
        resolvedModeCategory: 3,
        completed: true,
      })],
    }), async ({ baseUrl, connectHttp2, requests }) => {
      const cache = new RobinSessionCache();
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        robinSessionCache: cache,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);

      const mainCtx: ContextRecord[] = [message('system', 'Sys A'), message('user', 'Main 1')];
      const m1 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: mainCtx });

      // Fork session gets its own cold start & cursor without touching main.
      const forkCtx: ContextRecord[] = [message('system', 'Sys Fork'), message('user', 'Fork 1')];
      await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'fork-1', context: forkCtx });
      expect(requests[1].continuation).toBeUndefined();

      // Diagnostic probe ignores and never pollutes main cursor.
      await provider.respond({ model: 'gemini-4-neon', input: [] }, {
        sessionId: 'main',
        diagnostic: true,
        context: [...mainCtx, ...responseRecords(m1.response, m1.origin), message('user', 'Ping')],
      });
      expect(requests[2].continuation).toBeUndefined();

      // Real main turn 2 still hits main's cursor!
      mainCtx.push(...responseRecords(m1.response, m1.origin), message('user', 'Main 2'));
      const m2 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: mainCtx });
      expect(requests[3].continuation?.cid).toBe('c_iso_1');

      // System prompt change (e.g. handoff / reload) cleanly resets to cold.
      const reloadedCtx: ContextRecord[] = [
        message('system', 'Sys B (reloaded)'),
        ...mainCtx.slice(1),
        ...responseRecords(m2.response, m2.origin),
        message('user', 'Main 3'),
      ];
      const m3 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: reloadedCtx });
      expect(requests[4].continuation).toBeUndefined();
      const m3Routing = (m3.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(m3Routing?.sessionReuse).toBe('cold');
      expect(m3Routing?.sessionReason).toBe('system-changed');
    });
  });

  it('pins healthy account under round-robin and breaks stickiness cleanly when 5h quota drops <= 10%', async () => {
    let acctAHealthy = true;
    let rr = 0;
    await withMockRobinServer((req, headers, idx) => {
      const who = String(headers.authorization ?? '').includes('tok-a') ? 'A' : 'B';
      return {
        frames: [encodeRobinResponseFrame({
          text: `Reply from ${who} #${idx + 1}`,
          cid: req.continuation?.cid ?? `c_${who}_${idx + 1}`,
          r2: `r_${who}_${idx + 1}`,
          rc: `rc_${who}_${idx + 1}`,
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        })],
      };
    }, async ({ baseUrl, connectHttp2, requests, authHeaders }) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        connectHttp2,
        auth: {
          accessToken: async () => 'tok-a',
          selectAccounts: () => (rr++ % 2 === 0 ? ['acctA', 'acctB'] : ['acctB', 'acctA']),
          accessTokenFor: async id => (id === 'acctA' ? 'tok-a' : 'tok-b'),
          isAccountStickyHealthy: id => (id === 'acctA' ? acctAHealthy : true),
        },
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);

      const ctx: ContextRecord[] = [message('user', 'Turn 1')];
      const t1 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(authHeaders[0]).toBe('Bearer tok-a');
      expect(requests[0].continuation).toBeUndefined();

      // Turn 2: round-robin would rotate to acctB, but sticky-healthy promotes acctA to keep hot cache!
      ctx.push(...responseRecords(t1.response, t1.origin), message('user', 'Turn 2'));
      const t2 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(authHeaders[1]).toBe('Bearer tok-a');
      expect(requests[1].continuation?.cid).toBe('c_A_1');

      // Now acctA becomes unhealthy (e.g. 5h <= 10% or cooled down) -> stickiness breaks, rotates to acctB cold!
      acctAHealthy = false;
      rr = 1;
      ctx.push(...responseRecords(t2.response, t2.origin), message('user', 'Turn 3'));
      const t3 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(authHeaders[2]).toBe('Bearer tok-b');
      expect(requests[2].continuation).toBeUndefined();

      // Turn 4: now sticks to healthy acctB even if router offers acctA first!
      rr = 0;
      ctx.push(...responseRecords(t3.response, t3.origin), message('user', 'Turn 4'));
      await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(authHeaders[3]).toBe('Bearer tok-b');
      expect(requests[3].continuation?.cid).toBe('c_B_3');
    });
  });

  it('evaluates GatewayControl.isAccountStickyHealthy against 5h <= 10%, weekly <= 5%, reset expiry, and cooldown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ggw-sticky-health-'));
    try {
      const oauthCfg: DesktopOAuthConfig = {
        clientId: 'cid',
        scopes: ['openid'],
        authEndpoint: 'https://accounts.google.com/o/oauth2/auth',
        tokenEndpoint: 'https://www.googleapis.com/oauth2/v4/token',
      };
      writeFileSync(join(dir, 'desktop-oauth.json'), JSON.stringify(oauthCfg));
      const profileHash = createHash('sha256')
        .update(JSON.stringify([
          oauthCfg.clientId,
          new URL(oauthCfg.authEndpoint).href,
          new URL(oauthCfg.tokenEndpoint).href,
          [...oauthCfg.scopes].sort(),
        ]))
        .digest('hex');
      writeFileSync(join(dir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
        version: 1,
        profile: profileHash,
        primaryId: 'acct_a',
        accounts: [
          {
            id: 'acct_a',
            email: 'a@example.com',
            refreshToken: 'rt_a',
            accessToken: 'at_a',
            expiresAt: Date.now() + 3600_000,
            addedAt: '2026-12-01T00:00:00Z',
            termsStatus: 'accepted',
          },
        ],
      }));
      const control = new GatewayControl(dir);
      const now = Date.now();
      expect(control.isAccountStickyHealthy('acct_a', 'gemini-4-neon', now)).toBe(true);

      const runtimeMap = (control as unknown as { accountRuntime: Map<string, Record<string, unknown>> }).accountRuntime;
      runtimeMap.set('acct_a', {
        quota: {
          fetchedAt: new Date(now).toISOString(),
          windows: [
            { id: 'fiveHour', label: '5-hour', remainingPercent: 10, usedPercent: 90, resetsAt: new Date(now + 1800_000).toISOString() },
            { id: 'weekly', label: 'Weekly', remainingPercent: 80, usedPercent: 20, resetsAt: new Date(now + 86400_000).toISOString() },
          ],
        },
      });
      expect(control.isAccountStickyHealthy('acct_a', 'gemini-4-neon', now)).toBe(false);
      expect(control.isAccountStickyHealthy('acct_a', 'gemini-4-neon', now + 3600_000)).toBe(true);

      runtimeMap.set('acct_a', {
        quota: {
          fetchedAt: new Date(now).toISOString(),
          windows: [
            { id: 'fiveHour', label: '5-hour', remainingPercent: 15, usedPercent: 85, resetsAt: new Date(now + 1800_000).toISOString() },
            { id: 'weekly', label: 'Weekly', remainingPercent: 40, usedPercent: 60, resetsAt: new Date(now + 86400_000).toISOString() },
          ],
        },
      });
      expect(control.isAccountStickyHealthy('acct_a', 'gemini-4-neon', now)).toBe(true);

      control.markAccountCooldown('acct_a', 60_000, 'rate limited');
      expect(control.isAccountStickyHealthy('acct_a', 'gemini-4-neon', now)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults robinStatefulSession to off and wires Step 3 WebUI robin-session-save cleanly', async () => {
    const robinEntry: LLMProviderEntry = {
      kind: 'gemini-gateway',
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      spec: { model: 'gemini-4-neon', thinking: true },
      options: { protocol: 'robin', authMode: 'oauth', temporaryChat: true },
    };
    expect(configuration(robinEntry).robinStatefulSession).toBeUndefined();
    expect(modelSettings(robinEntry, undefined).robinStatefulSession).toBe(false);

    const officialEntry: LLMProviderEntry = {
      kind: 'gemini-gateway',
      baseUrl: 'https://generativelanguage.googleapis.com',
      spec: { model: 'gemini-2.5-pro', thinking: true },
      options: { protocol: 'gemini', authMode: 'api-key' },
    };
    expect(modelSettings(officialEntry, undefined).robinStatefulSession).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'ggw-session-ui-'));
    try {
      let savedEntry: LLMProviderEntry = robinEntry;
      const ui = gatewayWebUi({
        language: 'zh',
        editing: true,
        entries: () => [{ name: 'robin', entry: savedEntry }],
        instance: name => gatewayProvider.create(name, savedEntry, {
          stateDir: join(dir, name),
          secret: () => '',
          readBlob: () => null,
          keepThinking: () => false,
          log: nullLogger(),
        }),
        save: (_name, next) => { savedEntry = structuredClone(next); },
      });

      const enabledRes = await ui.invoke!('model-settings', 'robin-session-save', [{ name: 'robin', enabled: true }]) as { robinStatefulSession: boolean };
      expect(enabledRes.robinStatefulSession).toBe(true);
      expect(savedEntry.options?.robinStatefulSession).toBe(true);

      const disabledRes = await ui.invoke!('model-settings', 'robin-session-save', [{ name: 'robin', enabled: false }]) as { robinStatefulSession: boolean };
      expect(disabledRes.robinStatefulSession).toBe(false);
      expect('robinStatefulSession' in (savedEntry.options ?? {})).toBe(false);

      // Rejects non-Robin protocol
      savedEntry = officialEntry;
      await expect(ui.invoke!('model-settings', 'robin-session-save', [{ name: 'robin', enabled: true }])).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hardens long tool chains: skips cursor commit on malformed JSON repair, enforces 25-turn depth cap, and rotates cold at 4 cumulative images', async () => {
    expect(ROBIN_SESSION_MAX_DEPTH).toBe(25);
    expect(ROBIN_SESSION_MAX_IMAGES).toBe(4);

    // 1) Malformed tool-call JSON auto-repaired by ToolCallStream must NOT advance/commit cursor.
    const repairedCalls: string[] = [];
    await withMockRobinServer((req, _headers, idx) => {
      if (idx === 0) {
        return {
          frames: [encodeRobinResponseFrame({
            // Unescaped inner quotes trigger lenient JSON repair.
            text: '<tool_call>{"name":"pet_say","args":{"text":"hello "world""}}</tool_call>',
            cid: 'c_repair_1',
            r2: 'r_repair_1',
            rc: 'rc_repair_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          })],
        };
      }
      return {
        frames: [encodeRobinResponseFrame({
          text: 'Clean next turn.',
          cid: req.continuation?.cid ?? 'c_repair_2',
          r2: 'r_repair_2',
          rc: 'rc_repair_2',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        })],
      };
    }, async ({ baseUrl, connectHttp2, requests }) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        onToolCallRepair: info => repairedCalls.push(`${info.name}:${info.strategy}`),
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const tools: Request['tools'] = [
        { type: 'function', name: 'pet_say', description: 'Say text', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
      ];
      const ctx: ContextRecord[] = [message('user', 'Say hello world in quotes')];
      const r1 = await provider.respond({ model: 'gemini-4-neon', tools, input: [] }, { sessionId: 'main', context: ctx });
      expect(repairedCalls.length).toBe(1);
      expect(client.sessionCache.size).toBe(0);
      const call1 = r1.response.output.find(item => item.type === 'function_call')!;
      ctx.push(...responseRecords(r1.response, r1.origin), functionResult(call1.call_id, 'ok'));
      await provider.respond({ model: 'gemini-4-neon', tools, input: [] }, { sessionId: 'main', context: ctx });
      expect(requests[1].continuation).toBeUndefined();
    });

    // 1b) Deterministic escape-repair (e.g. unescaped regex backslashes or raw newlines inside valid
    //     JSON strings) still fires onToolCallRepair telemetry, while preserving the stateful cursor.
    //     Mixed turns containing both escape-repair and lenient-json still skip cursor commit.
    const escapeRepairs: string[] = [];
    await withMockRobinServer((req, _headers, idx) => {
      if (idx === 0) {
        return {
          frames: [encodeRobinResponseFrame({
            text: String.raw`<tool_call>{"name":"workspace_edit","args":{"pattern":"foo\s+bar\.ts","note":"line1` + '\nline2"}}</tool_call>',
            cid: 'c_escape_1',
            r2: 'r_escape_1',
            rc: 'rc_escape_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          })],
        };
      }
      if (idx === 1) {
        return {
          frames: [encodeRobinResponseFrame({
            text: String.raw`<tool_call>{"name":"workspace_edit","args":{"pattern":"a\db"}}</tool_call>`
              + '<tool_call>{"name":"pet_say","args":{"text":"hello "world""}}</tool_call>',
            cid: req.continuation?.cid ?? 'c_unexpected',
            r2: 'r_escape_2',
            rc: 'rc_escape_2',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          })],
        };
      }
      return {
        frames: [encodeRobinResponseFrame({
          text: 'Cold recovered after mixed lenient repair.',
          cid: req.continuation?.cid ?? 'c_escape_3',
          r2: 'r_escape_3',
          rc: 'rc_escape_3',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        })],
      };
    }, async ({ baseUrl, connectHttp2, requests }) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        onToolCallRepair: info => escapeRepairs.push(`${info.name}:${info.strategy}`),
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const tools: Request['tools'] = [
        { type: 'function', name: 'workspace_edit', description: 'Edit code', parameters: { type: 'object' } },
        { type: 'function', name: 'pet_say', description: 'Say text', parameters: { type: 'object' } },
      ];
      const ctx: ContextRecord[] = [message('user', 'Edit regex pattern')];
      const r1 = await provider.respond({ model: 'gemini-4-neon', tools, input: [] }, { sessionId: 'main', context: ctx });
      expect(escapeRepairs).toEqual(['workspace_edit:escape-repair']);
      expect(client.sessionCache.size).toBe(1);
      const call1 = r1.response.output.find(item => item.type === 'function_call')!;
      expect(JSON.parse((call1 as { arguments: string }).arguments)).toEqual({
        pattern: 'foo\\s+bar\\.ts',
        note: 'line1\nline2',
      });

      // Turn 2 continues statefully on c_escape_1 despite Turn 1's escape-repair!
      ctx.push(...responseRecords(r1.response, r1.origin), functionResult(call1.call_id, 'edited'));
      const r2 = await provider.respond({ model: 'gemini-4-neon', tools, input: [] }, { sessionId: 'main', context: ctx });
      expect(requests[1].continuation).toEqual({ cid: 'c_escape_1', r2: 'r_escape_1', rc: 'rc_escape_1' });
      const r2Native = (r2.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(r2Native?.sessionReuse).toBe('continued');
      expect(r2Native?.continuationDepth).toBe(2);

      // Turn 2 included a lenient-json call alongside escape-repair -> cursor MUST be invalidated.
      expect(escapeRepairs).toEqual([
        'workspace_edit:escape-repair',
        'workspace_edit:escape-repair',
        'pet_say:lenient-json',
      ]);
      expect(client.sessionCache.size).toBe(0);
      const r2Calls = r2.response.output.filter(item => item.type === 'function_call');
      ctx.push(
        ...responseRecords(r2.response, r2.origin),
        functionResult(r2Calls[0].call_id, 'ok'),
        functionResult(r2Calls[1].call_id, 'ok'),
      );
      const r3 = await provider.respond({ model: 'gemini-4-neon', tools, input: [] }, { sessionId: 'main', context: ctx });
      expect(requests[2].continuation).toBeUndefined();
      const r3Native = (r3.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(r3Native?.sessionReuse).toBe('cold');
      expect(r3Native?.sessionReason).toBe('no-cursor');
    });

    // 2) Depth limit rotates cold cleanly with sessionReason = 'depth-limit'.
    await withMockRobinServer((req, _headers, idx) => ({
      frames: [encodeRobinResponseFrame({
        text: `Depth reply ${idx + 1}`,
        cid: req.continuation?.cid ?? `c_depth_${idx + 1}`,
        r2: `r_depth_${idx + 1}`,
        rc: `rc_depth_${idx + 1}`,
        attribution: 'Used 4 Neon model',
        resolvedModeCategory: 3,
        completed: true,
      })],
    }), async ({ baseUrl, connectHttp2, requests }) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        robinSessionCache: new RobinSessionCache({ maxDepth: 2 }),
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const ctx: ContextRecord[] = [message('user', 'Turn 1')];
      const t1 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      ctx.push(...responseRecords(t1.response, t1.origin), message('user', 'Turn 2'));
      const t2 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(requests[1].continuation?.cid).toBe('c_depth_1');
      ctx.push(...responseRecords(t2.response, t2.origin), message('user', 'Turn 3'));
      const t3 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(requests[2].continuation).toBeUndefined();
      const t3Routing = (t3.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(t3Routing?.sessionReuse).toBe('cold');
      expect(t3Routing?.sessionReason).toBe('depth-limit');
    });

    // 3) Reaching 4 cumulative images rotates cold cleanly (sessionReason = 'media-limit') so older images are pruned.
    const blobs: Record<string, Buffer> = {
      img_1: TINY_PNG_BYTES,
      img_2: TINY_PNG_BYTES,
      img_3: TINY_PNG_BYTES,
      img_4: TINY_PNG_BYTES,
    };
    const readOnTurn: string[][] = [];
    let currentReads: string[] = [];
    await withMockRobinServer((req, _headers, idx) => ({
      frames: [encodeRobinResponseFrame({
        text: `Saw image ${idx + 1}`,
        cid: req.continuation?.cid ?? `c_media_${idx + 1}`,
        r2: `r_media_${idx + 1}`,
        rc: `rc_media_${idx + 1}`,
        attribution: 'Used 4 Neon model',
        resolvedModeCategory: 3,
        completed: true,
      })],
    }), async ({ baseUrl, connectHttp2, requests }) => {
      let uploadSeq = 0;
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        uploadAttachment: async () => `blob_media_${++uploadSeq}`,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider(
        'robin',
        client,
        makeProviderHost(blobs, h => currentReads.push(h)) as never,
        () => () => true,
      );
      const ctx: ContextRecord[] = [];
      let lastRes: Awaited<ReturnType<CustomGeminiProvider['respond']>> | undefined;
      for (let i = 1; i <= 4; i++) {
        currentReads = [];
        ctx.push({
          version: 2,
          item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Inspect screenshot ${i}` }] },
          context: { blobs: [{ handle: `img_${i}`, mime: 'image/png', fallbackText: `[img ${i}]` }] },
        });
        lastRes = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
        readOnTurn.push(currentReads);
        ctx.push(...responseRecords(lastRes.response, lastRes.origin));
      }
      // Turns 1..3 share c_media_1 (cumulative images 1 -> 2 -> 3); Turn 4 hits 3 + 1 >= 4 and rotates cold!
      expect(requests[0].continuation).toBeUndefined();
      expect(requests[1].continuation?.cid).toBe('c_media_1');
      expect(requests[2].continuation?.cid).toBe('c_media_1');
      expect(requests[3].continuation).toBeUndefined();
      const t4Routing = (lastRes!.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(t4Routing?.sessionReuse).toBe('cold');
      expect(t4Routing?.sessionReason).toBe('media-limit');
      // On Turn 4 cold rebuild, historyMedia=latest reads only img_4 from disk, omitting img_1..img_3!
      expect(readOnTurn[3]).toEqual(['img_4']);
    });
  });

  it('extends post-completed grace via sessionCursorGraceMs until trailing cursor arrives, then tightens back to completedGraceMs', async () => {
    let scenario: 'delayed-cursor' | 'missing-cursor' = 'delayed-cursor';
    const openStreams: http2.ServerHttp2Stream[] = [];
    const timers: ReturnType<typeof setTimeout>[] = [];
    const server = http2.createServer();
    server.on('stream', stream => {
      openStreams.push(stream);
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(encodeRobinResponseFrame({
          text: 'All done!',
          rc: 'rc_grace_1',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        }));
        if (scenario === 'delayed-cursor') {
          const t = setTimeout(() => {
            if (!stream.destroyed && !stream.closed) {
              try {
                stream.write(encodeRobinResponseFrame({
                  cid: 'c_late_1',
                  r2: 'r_late_1',
                  completed: true,
                }));
              } catch { /* stream already aborted by client */ }
            }
          }, 220);
          timers.push(t);
        }
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${address.port}`);
    const baseUrl = 'https://robinfrontend-pa.googleapis.com';

    try {
      // 1) Stateful cursor grace waits past completedGraceMs (120ms) for the 220ms trailing cursor,
      //    then tightens back to 120ms instead of waiting the full 1200ms again.
      const t0 = Date.now();
      const frames1 = [];
      for await (const frame of streamRobinGrpc({
        baseUrl,
        headers: new Headers({ authorization: 'Bearer tok' }),
        userText: 'hi',
        model: 'gemini-4-neon',
        completedGraceMs: 120,
        sessionCursorGraceMs: 1200,
        connectHttp2,
      })) {
        frames1.push(frame);
      }
      const elapsed1 = Date.now() - t0;
      expect(frames1.some(f => f.conversationId === 'c_late_1')).toBe(true);
      expect(frames1.some(f => f.turnResponseId === 'r_late_1')).toBe(true);
      expect(elapsed1).toBeGreaterThanOrEqual(280);
      expect(elapsed1).toBeLessThan(950);

      // 2) Without sessionCursorGraceMs, stream still closes at completedGraceMs (~120ms) without waiting.
      const t1 = Date.now();
      const frames2 = [];
      for await (const frame of streamRobinGrpc({
        baseUrl,
        headers: new Headers({ authorization: 'Bearer tok' }),
        userText: 'hi',
        model: 'gemini-4-neon',
        completedGraceMs: 120,
        connectHttp2,
      })) {
        frames2.push(frame);
      }
      const elapsed2 = Date.now() - t1;
      expect(frames2.some(f => f.conversationId === 'c_late_1')).toBe(false);
      expect(elapsed2).toBeLessThan(500);

      // 3) If cursor never arrives, stream still terminates cleanly at sessionCursorGraceMs.
      scenario = 'missing-cursor';
      const t2 = Date.now();
      const frames3 = [];
      for await (const frame of streamRobinGrpc({
        baseUrl,
        headers: new Headers({ authorization: 'Bearer tok' }),
        userText: 'hi',
        model: 'gemini-4-neon',
        completedGraceMs: 100,
        sessionCursorGraceMs: 320,
        connectHttp2,
      })) {
        frames3.push(frame);
      }
      const elapsed3 = Date.now() - t2;
      expect(frames3.some(f => f.text === 'All done!')).toBe(true);
      expect(elapsed3).toBeGreaterThanOrEqual(260);
      expect(elapsed3).toBeLessThan(900);
    } finally {
      for (const t of timers) clearTimeout(t);
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('preserves stateful continuation when trailing (cid, r2) arrives after the default 1000ms completed grace window', async () => {
    const requests: ParsedWireRequest[] = [];
    const timers: ReturnType<typeof setTimeout>[] = [];
    const openStreams: http2.ServerHttp2Stream[] = [];
    let callIndex = 0;
    const server = http2.createServer();
    server.on('stream', stream => {
      openStreams.push(stream);
      const chunks: Buffer[] = [];
      stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => {
        const parsed = parseProcessQueryWire(Buffer.concat(chunks));
        requests.push(parsed);
        const idx = callIndex++;
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.on('wantTrailers', () => {
          stream.sendTrailers({ 'grpc-status': '0' });
        });
        if (idx === 0) {
          stream.write(encodeRobinResponseFrame({
            text: 'First turn done.',
            rc: 'rc_delayed_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          }));
          const t = setTimeout(() => {
            if (!stream.destroyed && !stream.closed) {
              try {
                stream.write(encodeRobinResponseFrame({
                  cid: 'c_delayed_1',
                  r2: 'r_delayed_1',
                  completed: true,
                }));
                stream.end();
              } catch { /* stream already closed by client */ }
            }
          }, 1150);
          timers.push(t);
          return;
        }
        stream.write(encodeRobinResponseFrame({
          text: 'Second turn continued!',
          cid: parsed.continuation?.cid ?? 'c_unexpected',
          r2: 'r_delayed_2',
          rc: 'rc_delayed_2',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        }));
        stream.end();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${address.port}`);
    const baseUrl = 'https://robinfrontend-pa.googleapis.com';

    try {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        temporaryChat: true,
        robinStatefulSession: true,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const ctx: ContextRecord[] = [
        message('system', 'You are a helpful assistant.'),
        message('user', 'Remember secret ALPHA-9.'),
      ];
      const r1 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(requests[0].continuation).toBeUndefined();
      expect(client.sessionCache.size).toBe(1);

      ctx.push(...responseRecords(r1.response, r1.origin), message('user', 'Repeat secret.'));
      const r2 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(requests[1].continuation).toEqual({ cid: 'c_delayed_1', r2: 'r_delayed_1', rc: 'rc_delayed_1' });
      const r2Native = (r2.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(r2Native?.sessionReuse).toBe('continued');
      expect(r2Native?.continuationDepth).toBe(2);
    } finally {
      for (const t of timers) clearTimeout(t);
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('sanitizes standalone sheet tokens on the Robin wire and transparently restores split ZWSP echoes across stateful turns', async () => {
    const rawSheetRe = /(?<![A-Za-z0-9_])sheet(?![A-Za-z0-9_])/i;
    const requests: ParsedWireRequest[] = [];
    const openStreams: http2.ServerHttp2Stream[] = [];
    let callIndex = 0;
    const server = http2.createServer();
    server.on('stream', stream => {
      openStreams.push(stream);
      const chunks: Buffer[] = [];
      stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => {
        const parsed = parseProcessQueryWire(Buffer.concat(chunks));
        requests.push(parsed);
        const idx = callIndex++;
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.on('wantTrailers', () => {
          stream.sendTrailers({ 'grpc-status': '0' });
        });
        if (idx === 0) {
          // Frames 1-2 split thought right after `s\u200B` to test mid-word hold-back on thoughts.
          stream.write(encodeRobinResponseFrame({
            thought: 'Checking s\u200B',
            rc: 'rc_sheet_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
          }));
          stream.write(encodeRobinResponseFrame({
            thought: 'Checking s\u200Bheet tab',
            rc: 'rc_sheet_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
          }));
          // Frames 3-4 split text right after `s\u200B`, then complete text + <tool_call> + cursor.
          stream.write(encodeRobinResponseFrame({
            thought: 'Checking s\u200Bheet tab',
            text: 'Opening s\u200B',
            rc: 'rc_sheet_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
          }));
          stream.write(encodeRobinResponseFrame({
            thought: 'Checking s\u200Bheet tab',
            text: 'Opening s\u200Bheet now.<tool_call>{"name":"office_read","args":{"path":"s\u200Bheet.xlsx","sheet":"S\u200Bheet"}}</tool_call>',
            cid: 'c_sheet_1',
            r2: 'r_sheet_1',
            rc: 'rc_sheet_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          }));
          stream.end();
          return;
        }
        stream.write(encodeRobinResponseFrame({
          text: 'Done reading the s\u200Bheet.',
          cid: parsed.continuation?.cid ?? 'c_unexpected',
          r2: 'r_sheet_2',
          rc: 'rc_sheet_2',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        }));
        stream.end();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${address.port}`);
    const baseUrl = 'https://robinfrontend-pa.googleapis.com';

    const tools: Request['tools'] = [{
      type: 'function',
      name: 'office_read',
      description: 'Read a workbook sheet.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          sheet: { type: 'string', description: 'Optional sheet name.' },
        },
        required: ['path'],
      },
    }];

    try {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        temporaryChat: true,
        robinStatefulSession: true,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const ctx: ContextRecord[] = [
        message('system', 'You can inspect any Excel sheet.'),
        message('user', 'Read the budget sheet for me.'),
      ];
      const r1 = await provider.respond({ model: 'gemini-4-neon', input: [], tools }, { sessionId: 'main', context: ctx });
      expect(rawSheetRe.test(requests[0].userText)).toBe(false);
      expect(requests[0].userText).toContain('"\\u0073heet"');
      expect(requests[0].userText).toContain('budget s\u200Bheet');

      // Delivered output items must have zero stray ZWSP characters.
      const r1Json = JSON.stringify(r1.response.output);
      expect(r1Json).not.toContain('\u200B');
      expect(r1Json).toContain('Opening sheet now.');
      expect(r1Json).toContain('Checking sheet tab');
      const fnItem = r1.response.output.find(item => item.type === 'function_call');
      expect(fnItem).toBeDefined();
      expect(JSON.parse((fnItem as { arguments: string }).arguments)).toEqual({ path: 'sheet.xlsx', sheet: 'Sheet' });

      // Turn 2: continuation carries tool result + follow-up mentioning `sheet`, still zero raw `sheet` on wire!
      const callId = (fnItem as { call_id: string }).call_id;
      ctx.push(
        ...responseRecords(r1.response, r1.origin),
        functionResult(callId, JSON.stringify({ note: 'Loaded sheet summary' })),
        message('user', 'Summarize that Sheet.'),
      );
      const r2 = await provider.respond({ model: 'gemini-4-neon', input: [], tools }, { sessionId: 'main', context: ctx });
      expect(requests[1].continuation).toEqual({ cid: 'c_sheet_1', r2: 'r_sheet_1', rc: 'rc_sheet_1' });
      expect(rawSheetRe.test(requests[1].userText)).toBe(false);
      const r2Json = JSON.stringify(r2.response.output);
      expect(r2Json).not.toContain('\u200B');
      expect(r2Json).toContain('Done reading the sheet.');
      const r2Native = (r2.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting;
      expect(r2Native?.sessionReuse).toBe('continued');
      expect(r2Native?.continuationDepth).toBe(2);
    } finally {
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('delivers complete idle-ended continuation output without cid and invalidates cursor for next turn', async () => {
    const requests: { userText: string; continuation?: { cid: string; r2: string; rc: string } }[] = [];
    const openStreams = new Set<http2.ServerHttp2Stream>();
    const server = http2.createServer();
    server.on('stream', stream => {
      openStreams.add(stream);
      stream.on('close', () => openStreams.delete(stream));
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        const parsed = parseProcessQueryWire(Buffer.concat(chunks));
        const idx = requests.length;
        requests.push({ userText: parsed.userText, continuation: parsed.continuation });
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        if (idx === 0) {
          stream.write(encodeRobinResponseFrame({
            text: 'Turn 1 ok',
            cid: 'c_idle_1',
            r2: 'r_idle_1',
            rc: 'rc_idle_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          }));
          stream.end();
          return;
        }
        if (idx === 1) {
          // Continuation turn: complete <tool_call> delivered, no cid, no completed -> ends via toolIdleTimeoutMs.
          stream.write(encodeRobinResponseFrame({
            text: '<tool_call>{"name":"ping","args":{"ok":true}}</tool_call>',
            rc: 'rc_idle_2',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
          }));
          return;
        }
        stream.write(encodeRobinResponseFrame({
          text: 'Turn 3 cold ok',
          cid: 'c_idle_3',
          r2: 'r_idle_3',
          rc: 'rc_idle_3',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        }));
        stream.end();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${address.port}`);
    const tools: Request['tools'] = [{ type: 'function', name: 'ping', parameters: { type: 'object' } }];
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const client = new GatewayClient({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        temporaryChat: true,
        acceptRoutedOutput: true,
        robinStatefulSession: true,
        robinToolIdleTimeoutMs: 120,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const ctx: ContextRecord[] = [message('user', 'Start')];
      const r1 = await provider.respond({ model: 'gemini-4-neon', input: [], tools }, { sessionId: 'main', context: ctx });
      ctx.push(...responseRecords(r1.response, r1.origin), message('user', 'Call ping'));

      const r2 = await provider.respond({ model: 'gemini-4-neon', input: [], tools }, { sessionId: 'main', context: ctx });
      expect(requests).toHaveLength(2); // Delivered directly without cold replay!
      const fnItem = r2.response.output.find(item => item.type === 'function_call') as { name: string; call_id: string } | undefined;
      expect(fnItem?.name).toBe('ping');
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('idle-ended without cid'));

      // Next turn must fall back to cold start since cursor was invalidated.
      ctx.push(...responseRecords(r2.response, r2.origin), functionResult(fnItem!.call_id, '{"pong":true}'));
      const r3 = await provider.respond({ model: 'gemini-4-neon', input: [], tools }, { sessionId: 'main', context: ctx });
      expect(requests).toHaveLength(3);
      expect(requests[2].continuation).toBeUndefined();
      expect(JSON.stringify(r3.response.output)).toContain('Turn 3 cold ok');
    } finally {
      infoSpy.mockRestore();
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('still falls back to cold replay on cid-mismatch or unclosed <tool_call> idle end without cid', async () => {
    const requests: { userText: string; continuation?: { cid: string; r2: string; rc: string } }[] = [];
    const openStreams = new Set<http2.ServerHttp2Stream>();
    const server = http2.createServer();
    server.on('stream', stream => {
      openStreams.add(stream);
      stream.on('close', () => openStreams.delete(stream));
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        const parsed = parseProcessQueryWire(Buffer.concat(chunks));
        const idx = requests.length;
        requests.push({ userText: parsed.userText, continuation: parsed.continuation });
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        if (idx === 0) {
          stream.write(encodeRobinResponseFrame({
            text: 'Turn 1 ok',
            cid: 'c_guard_1',
            r2: 'r_guard_1',
            rc: 'rc_guard_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          }));
          stream.end();
          return;
        }
        if (idx === 1) {
          // Continuation ends via idle with unclosed <tool_call> and no cid -> must NOT deliver; must fall back to cold.
          stream.write(encodeRobinResponseFrame({
            text: '<tool_call>{"name":"ping","args":{',
            rc: 'rc_guard_2',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
          }));
          return;
        }
        // Cold replay succeeds.
        stream.write(encodeRobinResponseFrame({
          text: 'Recovered via cold replay',
          cid: 'c_guard_cold',
          r2: 'r_guard_cold',
          rc: 'rc_guard_cold',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        }));
        stream.end();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${address.port}`);
    const tools: Request['tools'] = [{ type: 'function', name: 'ping', parameters: { type: 'object' } }];
    try {
      const client = new GatewayClient({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        temporaryChat: true,
        robinStatefulSession: true,
        robinOpenToolIdleTimeoutMs: 120,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const ctx: ContextRecord[] = [message('user', 'Start')];
      const r1 = await provider.respond({ model: 'gemini-4-neon', input: [], tools }, { sessionId: 'main', context: ctx });
      ctx.push(...responseRecords(r1.response, r1.origin), message('user', 'Next'));

      const r2 = await provider.respond({ model: 'gemini-4-neon', input: [], tools }, { sessionId: 'main', context: ctx });
      expect(requests).toHaveLength(3);
      expect(requests[1].continuation).toEqual({ cid: 'c_guard_1', r2: 'r_guard_1', rc: 'rc_guard_1' });
      expect(requests[2].continuation).toBeUndefined();
      expect(JSON.stringify(r2.response.output)).toContain('Recovered via cold replay');
    } finally {
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('delivers short heldCannedText reply (e.g. "Sorry, let me fix that.") on idle-ended continuation without cid and classifies genuine canned errors first', async () => {
    let turn2Text = 'Sorry, let me check that right away.';
    const requests: { userText: string; continuation?: { cid: string; r2: string; rc: string } }[] = [];
    const openStreams = new Set<http2.ServerHttp2Stream>();
    const server = http2.createServer();
    server.on('stream', stream => {
      openStreams.add(stream);
      stream.on('close', () => openStreams.delete(stream));
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        const parsed = parseProcessQueryWire(Buffer.concat(chunks));
        const idx = requests.length;
        requests.push({ userText: parsed.userText, continuation: parsed.continuation });
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        if (idx === 0) {
          stream.write(encodeRobinResponseFrame({
            text: 'Turn 1 ready',
            cid: 'c_short_1',
            r2: 'r_short_1',
            rc: 'rc_short_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          }));
          stream.end();
          return;
        }
        if (idx === 1) {
          // Short prose starting with 'Sorry,' stays in heldCannedText during streaming; no cid, ends via textIdleTimeoutMs.
          stream.write(encodeRobinResponseFrame({
            text: turn2Text,
            rc: 'rc_short_2',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
          }));
          return;
        }
        stream.write(encodeRobinResponseFrame({
          text: 'Cold fallback answer',
          cid: 'c_short_cold',
          r2: 'r_short_cold',
          rc: 'rc_short_cold',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        }));
        stream.end();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${address.port}`);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const client = new GatewayClient({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        temporaryChat: true,
        acceptRoutedOutput: true,
        robinStatefulSession: true,
        robinTextIdleTimeoutMs: 100,
        connectHttp2,
      });
      const provider = new CustomGeminiProvider('robin', client, makeProviderHost() as never, () => () => true);
      const ctx: ContextRecord[] = [message('user', 'Start')];
      const r1 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      ctx.push(...responseRecords(r1.response, r1.origin), message('user', 'Short reply test'));

      const r2 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main', context: ctx });
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(r2.response.output)).toContain('Sorry, let me check that right away.');

      // Now test genuine canned transient error on continuation idle end without cid -> triggers cold fallback (idx 2)
      requests.length = 0;
      turn2Text = "I'm having trouble with that right now. Would you like to try something else?";
      const ctxB: ContextRecord[] = [message('user', 'Start B')];
      const b1 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main-b', context: ctxB });
      ctxB.push(...responseRecords(b1.response, b1.origin), message('user', 'Canned error test'));
      const b2 = await provider.respond({ model: 'gemini-4-neon', input: [] }, { sessionId: 'main-b', context: ctxB });
      expect(requests).toHaveLength(3);
      expect(JSON.stringify(b2.response.output)).toContain('Cold fallback answer');
    } finally {
      infoSpy.mockRestore();
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
