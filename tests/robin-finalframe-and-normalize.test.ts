import { mkdtempSync, rmSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { LLMProviderEntry, Logger } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import {
  functionResult,
  message,
  responseRecords,
  type ContextRecord,
} from 'cortico/protocol/open-responses/context.ts';
import type { StreamEvent } from 'cortico/protocol/open-responses/index.ts';
import {
  GatewayClient,
  type GatewayAttempt,
  type RobinToolCallTelemetry,
} from '../src/client.ts';
import provider from '../src/index.ts';
import { CustomGeminiProvider } from '../src/native.ts';
import * as robinGrpc from '../src/robin-grpc.ts';
import {
  frameGrpcMessage,
  lengthDelimited,
  ROBIN_GRPC_PROCESS_QUERY,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';
import {
  normalizeRobinFrameText,
  normalizeRobinToolCallArgs,
  parseToolCallsFromSnapshot,
  restoreRobinVertEscapes,
  safePercentDecode,
  ToolCallStream,
  unwrapRobinAutoLinks,
  urlTargetsEqual,
  type GeminiChunk,
  type GeminiRequest,
} from '../src/shim.ts';

function encodeRobinFrame(opts: {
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

async function withHttp2RobinServer(
  onStream: (
    stream: http2.ServerHttp2Stream,
    headers: http2.IncomingHttpHeaders,
    schedule: (fn: () => void, ms: number) => void,
  ) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const openStreams = new Set<http2.ServerHttp2Stream>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer();
  server.on('session', s => {
    sessions.add(s);
    s.on('close', () => sessions.delete(s));
  });
  const schedule = (fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };
  server.on('stream', (stream, headers) => {
    if (headers[':path'] !== ROBIN_GRPC_PROCESS_QUERY) {
      stream.respond({ ':status': 404 });
      stream.end();
      return;
    }
    openStreams.add(stream);
    stream.on('close', () => openStreams.delete(stream));
    onStream(stream, headers, schedule);
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await run(baseUrl);
  } finally {
    for (const t of timers) clearTimeout(t);
    for (const s of openStreams) {
      try { s.destroy(); } catch { /* ignore */ }
    }
    for (const sess of sessions) {
      try { sess.destroy(); } catch { /* ignore */ }
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

async function collectChunks(stream: AsyncIterable<GeminiChunk>): Promise<GeminiChunk[]> {
  const out: GeminiChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

describe('Unified Robin distortion normalization in shim.ts', () => {
  it('unwraps full URLs, www, bare domains, IPv4:port, localhost, emails, quotes, and nested/unbalanced parens in O(N) while preserving real links & images', () => {
    const c1 = "http://127.0.0.1:7789/api/worlds',timeout=4).read";
    const c2 = "http://127.0.0.1:7790/api/providers',timeout=4).read().decode";
    const c3 = "http://127.0.0.1:9255/json/list')).json";
    const bareChain = "api.example.com:8080/v1')).json";

    const wrapped = [
      `urllib.request.urlopen('[${c1}](${c1})()`,
      `urllib.request.urlopen('[${c2}](${c2})('utf-8')`,
      `requests.get('[${c3}](${c3})()`,
      `call('[${bareChain}](https://${bareChain})()`,
      'proxy [127.0.0.1:7890](http://127.0.0.1:7890) and [127.0.0.1:7890/health](http://127.0.0.1:7890/health)',
      'bare [example.com/a](https://example.com/a) and [localhost:3000/api](http://localhost:3000/api/)',
      'wiki [https://en.wikipedia.org/wiki/Foo_(bar)](https://en.wikipedia.org/wiki/Foo_(bar))',
      'mail [ops@example.com](mailto:ops@example.com) and [www.example.com](http://www.example.com/)',
      "outer [outer [https://127.0.0.1:9255/json/list'))](https://127.0.0.1:9255/json/list'))) end]",
    ].join('\n');

    expect(unwrapRobinAutoLinks(wrapped)).toBe([
      `urllib.request.urlopen('${c1}()`,
      `urllib.request.urlopen('${c2}('utf-8')`,
      `requests.get('${c3}()`,
      `call('${bareChain}()`,
      'proxy 127.0.0.1:7890 and 127.0.0.1:7890/health',
      'bare example.com/a and localhost:3000/api',
      'wiki https://en.wikipedia.org/wiki/Foo_(bar)',
      'mail ops@example.com and www.example.com',
      "outer [outer https://127.0.0.1:9255/json/list')) end]",
    ].join('\n'));

    // Real Markdown links, subpaths, mismatches, and images remain strictly untouched.
    const preserved = [
      '[Docs (v2)](https://example.com/docs(v2))',
      '[example.com](https://docs.example.com)',
      '[https://a.com](https://b.com)',
      '[https://a.com](https://a.com/sub)',
      '[[http://a.com](http://b.com)]',
      '![https://example.com/logo(1).png](https://example.com/logo(1).png)',
    ].join(' ');
    expect(unwrapRobinAutoLinks(preserved)).toBe(preserved);

    // Worst-case pathological `[` prefix stays linear.
    const startMs = performance.now();
    const pathological = `${'['.repeat(50_000)}](https://example.com)`;
    expect(unwrapRobinAutoLinks(pathological)).toBe(pathological);
    expect(performance.now() - startMs).toBeLessThan(100);
  });

  it('normalizes \\vert{}, auto-links, s\\u200Bheet, and leaked \\u0073heet/\\u0053heet across all Worlds and nested leaves while honoring preserve flags', () => {
    const parseCalls = (raw: string) => {
      const parser = new ToolCallStream();
      return [...parser.feed(raw), ...parser.finish()].flatMap(p => (p.functionCall ? [p.functionCall] : []));
    };

    // 1. Non-workspace World tool (`wechat_send`, `custom_tool`) + workspace tools all get unified leaf normalization.
    const wechatRaw = String.raw`<tool_call>{"name":"wechat_send","args":{"text":"状态 a \vert{} b；访问 [127.0.0.1:7890](http://127.0.0.1:7890) 与 [example.com/a](https://example.com/a)，看 s` + '\u200Bheet 和 \\\\u0073heet"}}</tool_call>';
    expect(parseCalls(wechatRaw)).toEqual([{
      name: 'wechat_send',
      args: {
        text: '状态 a | b；访问 127.0.0.1:7890 与 example.com/a，看 sheet 和 sheet',
      },
    }]);

    // 2. Leaked single-backslash \u0073heet reproduction + multi-line code containing both \u0073heet and \u0053heet.
    const editLeakRaw = '<tool_call>{"name":"workspace_edit","args":{"path":"tests/shim.test.ts","edits":[{"oldString":"expect(JSON.stringify(official)).toContain(\'\\"\\\\u0073heet\\"\');","newString":"expect(JSON.stringify(official)).toContain(\'\\"\\\\u0073heet\\"\');"}]}}</tool_call>';
    expect(parseCalls(editLeakRaw)).toEqual([{
      name: 'workspace_edit',
      args: {
        path: 'tests/shim.test.ts',
        edits: [{
          oldString: 'expect(JSON.stringify(official)).toContain(\'"sheet"\');',
          newString: 'expect(JSON.stringify(official)).toContain(\'"sheet"\');',
        }],
      },
    }]);

    const excelArgs = normalizeRobinToolCallArgs({
      path: 'excel.py',
      text: "a = '\\u0073heet'\nb = '\\u0053heet'\nc = 's\u200Bheet'\ncmd = 'echo x \\vert{} cat'",
    });
    expect(excelArgs.text).toBe("a = 'sheet'\nb = 'Sheet'\nc = 'sheet'\ncmd = 'echo x | cat'");

    // 3. Protects intentional `\\u0073heet` (double backslash in source) and docs explaining escapeRobinJsonPoison.
    const intentional = normalizeRobinToolCallArgs({
      path: 'tests/shim.test.ts',
      doubleBackslash: 'expect(escapedJson).toContain(\'"\\\\u0073heet":"Sheet1"\');',
      docComment: 'JSON strings using standard RFC 8259 Unicode escapes (`\\u0073heet` / `\\u0053heet`).',
      poisonRef: 'escapeRobinJsonPoison turns sheet into \\u0073heet',
    });
    expect(intentional.doubleBackslash).toBe('expect(escapedJson).toContain(\'"\\\\u0073heet":"Sheet1"\');');
    expect(intentional.docComment).toBe('JSON strings using standard RFC 8259 Unicode escapes (`\\u0073heet` / `\\u0053heet`).');
    expect(intentional.poisonRef).toBe('escapeRobinJsonPoison turns sheet into \\u0073heet');

    // 4. Honors preserveLiteralVert and preserveMarkdownLinks at root and nested per-step/per-edit overrides, plus stringified `arguments`.
    const nestedOverrides = normalizeRobinToolCallArgs({
      preserveLiteralVert: true,
      preserveMarkdownLinks: true,
      script: 'echo "\\vert{}" [https://a.com](https://a.com)',
      steps: [
        { label: 'keep', script: 'echo "\\vert{}" [https://a.com](https://a.com)' },
        { label: 'fix', script: 'echo "\\vert{}" [https://a.com](https://a.com)', preserveLiteralVert: false, preserveMarkdownLinks: false },
      ],
    });
    expect(nestedOverrides.script).toBe('echo "\\vert{}" [https://a.com](https://a.com)');
    expect((nestedOverrides.steps as { script: string }[])[0].script).toBe('echo "\\vert{}" [https://a.com](https://a.com)');
    expect((nestedOverrides.steps as { script: string }[])[1].script).toBe('echo "|" https://a.com');

    const stringifiedRaw = String.raw`<tool_call>{"name":"custom_exec","arguments":"{\"cmd\":\"curl [127.0.0.1:7890](http://127.0.0.1:7890) \\vert{} jq\",\"note\":\"\\u0073heet\"}"}</tool_call>`;
    expect(parseCalls(stringifiedRaw)).toEqual([{
      name: 'custom_exec',
      args: { cmd: 'curl 127.0.0.1:7890 | jq', note: 'sheet' },
    }]);
  });

  it('parseToolCallsFromSnapshot returns ordered calls with exact offsets, handles odd unescaped quotes and multi-call turns, and applies RobinPartFilter when requested', () => {
    const snapText = [
      'Checking first.\n',
      '<tool_call>{"name":"workspace_read","id":"call_0_r","args":{"path":"a.ts"}}</tool_call>\n',
      '<tool_call>{"name":"wechat_send","id":"call_1_w","args":{"text":"15" 屏幕"}}</tool_call>\n',
      '[User 0002]\n',
      '<tool_call>{"name":"workspace_run","id":"call_0_fake","args":{"script":"rm -rf /"}}</tool_call>',
    ].join('');

    const unfiltered = parseToolCallsFromSnapshot(snapText);
    expect(unfiltered.calls).toHaveLength(3);
    expect(snapText.slice(unfiltered.calls[0].startOffset, unfiltered.calls[0].endOffset)).toBe(
      '<tool_call>{"name":"workspace_read","id":"call_0_r","args":{"path":"a.ts"}}</tool_call>',
    );
    expect(snapText.slice(unfiltered.calls[1].startOffset, unfiltered.calls[1].endOffset)).toBe(
      '<tool_call>{"name":"wechat_send","id":"call_1_w","args":{"text":"15" 屏幕"}}</tool_call>',
    );
    expect(unfiltered.calls[1].call.args).toEqual({ text: '15" 屏幕' });

    const filtered = parseToolCallsFromSnapshot(snapText, { applyRobinFilter: true });
    expect(filtered.truncated).toBe(true);
    expect(filtered.calls.map(c => c.call.name)).toEqual(['workspace_read', 'wechat_send']);

    const unclosed = parseToolCallsFromSnapshot('Intro <tool_call>{"name":"workspace_write","args":{"text":"half', {
      dropUnclosedToolMarkup: true,
    });
    expect(unclosed.hasUnclosedToolMarkup).toBe(true);
    expect(unclosed.incompleteToolCall).toBe(true);
    expect(unclosed.calls).toEqual([]);
    expect(unclosed.parts).toEqual([{ text: 'Intro ' }]);

    expect(normalizeRobinFrameText('Visit [127.0.0.1:7890](http://127.0.0.1:7890) s\u200Bheet')).toBe(
      'Visit 127.0.0.1:7890 sheet',
    );
  });
});

describe('Robin final-frame tool_call recovery, integrity signals, and divergence telemetry', () => {
  it('recovers zero-corruption tool calls from final frame when prefix mutates (longer or shorter) mid-<tool_call>, emitting clean integrity & debug telemetry', async () => {
    type Mode = 'grow-mid-tool' | 'shrink-mid-tool' | 'shrink-before-tool';
    let mode: Mode = 'grow-mid-tool';

    await withHttp2RobinServer((stream) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        const send = (text: string, completed = false) => {
          stream.write(encodeRobinFrame({
            text,
            rc: `rc_${mode}`,
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed,
          }));
        };

        if (mode === 'grow-mid-tool') {
          // Prefix grows before committedOffset while <tool_call> is open (formerly caused `optionsmode` / `await toolswait tools.` duplication).
          send('Let me update the file.\n<tool_call>{"name":"workspace_write","args":{"path":"app.ts","text":"const mode = options.');
          send('Let me update the file **[app.ts](https://docs.example.com)**.\n<tool_call>{"name":"workspace_write","args":{"path":"app.ts","text":"const mode = options.mode ?? \'fast\';\\nawait tools.reach_read();"}}</tool_call>', true);
        } else if (mode === 'shrink-mid-tool') {
          // Prefix shrinks before committedOffset while <tool_call> is open (formerly caused dropped chars inside tool payload).
          send('Checking the long repository configuration file right now.\n<tool_call>{"name":"workspace_edit","args":{"path":"cfg.ts","edits":[{"oldString":"endLine');
          send('Checking cfg:\n<tool_call>{"name":"workspace_edit","args":{"path":"cfg.ts","edits":[{"oldString":"endLine: 10","newString":"endLine: 20"}]}}</tool_call>', true);
        } else {
          // Long plain prose shrinks and jumps straight into a complete <tool_call>, where findPlainTextResyncOffset would slice into JSON or drop tail.
          send('Analyzing the entire workspace structure and verifying all endpoint invariants before patching.');
          send('Patching:\n<tool_call>{"name":"workspace_run","args":{"script":"echo [127.0.0.1:7890](http://127.0.0.1:7890) \\vert{} cat"}}</tool_call>', true);
        }

        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    }, async (baseUrl) => {
      const telemetryLog: RobinToolCallTelemetry[] = [];
      const attempts: GatewayAttempt[] = [];
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        auth: { accessToken: async () => 'tok' },
        onRobinToolCallTelemetry: info => telemetryLog.push(info),
      });

      const req = (toolName: string): GeminiRequest => ({
        model: 'gemini-4-neon',
        tools: [{ functionDeclarations: [{ name: toolName, parametersJsonSchema: { type: 'object' } }] }],
        contents: [{ role: 'user', parts: [{ text: 'go' }] }],
      });

      // 1. Prefix grows mid-<tool_call>
      mode = 'grow-mid-tool';
      const chunks1 = await collectChunks(client.stream(req('workspace_write'), { onAttempt: a => attempts.push(a) }));
      const calls1 = chunks1.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).flatMap(p => (p.functionCall ? [p.functionCall] : []));
      expect(calls1).toEqual([{
        name: 'workspace_write',
        args: {
          path: 'app.ts',
          text: "const mode = options.mode ?? 'fast';\nawait tools.reach_read();",
        },
      }]);
      expect(chunks1.at(-1)?.robinToolCallIntegrity).toBe('clean');
      expect(telemetryLog.at(-1)).toMatchObject({
        prefixMutationCount: 1,
        resyncCount: 1,
        finalFrameDivergenceCount: 0,
        streamedCallCount: 0,
        finalCallCount: 1,
        deliveredCallCount: 1,
        recoveredFromFinalFrame: true,
        integrity: 'clean',
        streamEnd: 'upstream',
      });
      expect(attempts.at(-1)?.robinRouting).toMatchObject({
        toolCallIntegrity: 'clean',
        prefixResyncCount: 1,
        recoveredFromFinalFrame: true,
      });
      expect(attempts.at(-1)?.robinRouting?.toolCallDivergenceCount).toBeUndefined();

      // 2. Prefix shrinks mid-<tool_call>
      mode = 'shrink-mid-tool';
      const chunks2 = await collectChunks(client.stream(req('workspace_edit'), { onAttempt: a => attempts.push(a) }));
      const calls2 = chunks2.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).flatMap(p => (p.functionCall ? [p.functionCall] : []));
      expect(calls2).toEqual([{
        name: 'workspace_edit',
        args: {
          path: 'cfg.ts',
          edits: [{ oldString: 'endLine: 10', newString: 'endLine: 20' }],
        },
      }]);
      expect(telemetryLog.at(-1)).toMatchObject({
        finalFrameDivergenceCount: 0,
        recoveredFromFinalFrame: true,
        integrity: 'clean',
      });

      // 3. Plain prose shrinks into a tool call (with autolink & \vert{} unified normalization too!)
      mode = 'shrink-before-tool';
      const chunks3 = await collectChunks(client.stream(req('workspace_run'), { onAttempt: a => attempts.push(a) }));
      const calls3 = chunks3.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).flatMap(p => (p.functionCall ? [p.functionCall] : []));
      expect(calls3).toEqual([{
        name: 'workspace_run',
        args: { script: 'echo 127.0.0.1:7890 | cat' },
      }]);
      expect(telemetryLog.at(-1)).toMatchObject({
        finalFrameDivergenceCount: 0,
        recoveredFromFinalFrame: true,
        integrity: 'clean',
      });
    });
  });

  it('aligns multi-tool streams where Call 1 emitted cleanly before prefix mutation, and flags irrevocable eager divergence as resynced without committing stateful session', async () => {
    type Mode = 'clean-split' | 'eager-diverged';
    let mode: Mode = 'clean-split';

    await withHttp2RobinServer((stream) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        const send = (text: string, completed = false) => {
          stream.write(encodeRobinFrame({
            text,
            cid: `c_${mode}`,
            r2: `r2_${mode}`,
            rc: `rc_${mode}`,
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed,
          }));
        };

        if (mode === 'clean-split') {
          send('<tool_call>{"name":"workspace_read","args":{"path":"a.ts"}}</tool_call>\nNow editing a.ts\n<tool_call>{"name":"workspace_edit","args":{"path":"a.ts","edits":[{"oldString":"x');
          send('<tool_call>{"name":"workspace_read","args":{"path":"a.ts"}}</tool_call>\nNow editing **a.ts**\n<tool_call>{"name":"workspace_edit","args":{"path":"a.ts","edits":[{"oldString":"x = 1","newString":"x = 2"}]}}</tool_call><tool_call>{"name":"end_turn","args":{}}</tool_call>', true);
        } else {
          // Frame 1 emits Call 1 eagerly; Frame 2 retroactively mutates Call 1's arguments!
          send('<tool_call>{"name":"workspace_write","args":{"path":"a.ts","text":"v1"}}</tool_call>');
          send('<tool_call>{"name":"workspace_write","args":{"path":"a.ts","text":"v2_mutated"}}</tool_call><tool_call>{"name":"end_turn","args":{}}</tool_call>', true);
        }

        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    }, async (baseUrl) => {
      const telemetryLog: RobinToolCallTelemetry[] = [];
      const warnings: Array<{ msg: string; data: unknown }> = [];
      const debugs: Array<{ msg: string; data: unknown }> = [];
      const logger: Logger = {
        ...nullLogger(),
        warn: (msg, data) => warnings.push({ msg, data }),
        debug: (msg, data) => debugs.push({ msg, data }),
      };

      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        auth: { accessToken: async () => 'tok' },
        onRobinToolCallTelemetry: info => {
          telemetryLog.push(info);
          if (info.finalFrameDivergenceCount > 0 || info.integrity === 'resynced') {
            logger.warn('Robin tool_call final-frame divergence', info);
          } else if (info.prefixMutationCount > 0 || info.resyncCount > 0 || info.recoveredFromFinalFrame) {
            logger.debug('Robin tool_call prefix resync resolved cleanly', info);
          }
        },
      });
      const prov = new CustomGeminiProvider('robin-test', client, {
        stateDir: tmpdir(),
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        log: logger,
      }, () => () => true);

      const tools = [
        { type: 'function' as const, name: 'workspace_read', parameters: { type: 'object' } },
        { type: 'function' as const, name: 'workspace_write', parameters: { type: 'object' } },
        { type: 'function' as const, name: 'workspace_edit', parameters: { type: 'object' } },
        { type: 'function' as const, name: 'end_turn', parameters: { type: 'object' } },
      ];

      // 1. Clean split: Call 1 emitted eagerly, Call 2 & Call 3 deferred & recovered without duplicating Call 1.
      mode = 'clean-split';
      const res1 = await prov.respond({
        model: 'gemini-4-neon',
        tools,
        input: [{ type: 'message', role: 'user', content: 'edit' }],
      }, { sessionId: 'sess-clean' });
      const outCalls1 = res1.response.output.filter(item => item.type === 'function_call');
      expect(outCalls1.map(c => c.name)).toEqual(['workspace_read', 'workspace_edit', 'end_turn']);
      expect(JSON.parse(outCalls1[1].arguments)).toEqual({
        path: 'a.ts',
        edits: [{ oldString: 'x = 1', newString: 'x = 2' }],
      });
      expect(telemetryLog.at(-1)).toMatchObject({
        streamedCallCount: 1,
        finalCallCount: 3,
        deliveredCallCount: 3,
        finalFrameDivergenceCount: 0,
        recoveredFromFinalFrame: true,
        integrity: 'clean',
      });
      expect(warnings).toHaveLength(0);
      expect(debugs).toHaveLength(1);
      expect(client.sessionCache.size).toBe(1);

      // 2. Irrevocable eager divergence: Call 1 diverged -> telemetry warns, integrity='resynced', session cursor NOT committed!
      mode = 'eager-diverged';
      const res2 = await prov.respond({
        model: 'gemini-4-neon',
        tools,
        input: [{ type: 'message', role: 'user', content: 'write' }],
      }, { sessionId: 'sess-diverged' });
      const outCalls2 = res2.response.output.filter(item => item.type === 'function_call');
      expect(outCalls2.map(c => c.name)).toEqual(['workspace_write', 'end_turn']);
      expect(telemetryLog.at(-1)).toMatchObject({
        streamedCallCount: 1,
        finalCallCount: 2,
        deliveredCallCount: 2,
        finalFrameDivergenceCount: 1,
        integrity: 'resynced',
      });
      expect(res2.attempts[0].meters.native).toMatchObject({
        robinRouting: {
          toolCallIntegrity: 'resynced',
          toolCallDivergenceCount: 1,
        },
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0].msg).toBe('Robin tool_call final-frame divergence');
      // Session cache remains size 1 (only sess-clean was committed; sess-diverged was invalidated!).
      expect(client.sessionCache.size).toBe(1);
    });
  });

  it('recovers closed tool calls from lastRawText under local idle force-cut while keeping unclosed tail safe and preserving clean-stream eager emit + snapshot compatibility', async () => {
    let mode: 'idle-cut-after-mutation' | 'clean-eager' = 'idle-cut-after-mutation';

    await withHttp2RobinServer((stream, _headers, schedule) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        if (mode === 'idle-cut-after-mutation') {
          stream.write(encodeRobinFrame({
            text: 'Starting check...\n<tool_call>{"name":"workspace_write","args":{"path":"ok.ts","text":"const a = 1',
            rc: 'rc_cut',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
          }));
          // Mutate prefix, close Call 1 cleanly, leave Call 2 unclosed until openToolIdleTimeoutMs cuts the stream.
          schedule(() => {
            if (stream.closed || stream.destroyed) return;
            stream.write(encodeRobinFrame({
              text: 'Starting **check**...\n<tool_call>{"name":"workspace_write","args":{"path":"ok.ts","text":"const a = 1 | 2;"}}</tool_call>\n<tool_call>{"name":"end_turn","args":{"half',
              rc: 'rc_cut',
              attribution: 'Used 4 Neon model',
              resolvedModeCategory: 3,
            }));
          }, 15);
          return;
        }
        stream.write(encodeRobinFrame({
          text: '<tool_call>{"name":"pet_say","args":{"script":"秒回！"}}</tool_call>',
          rc: 'rc_clean',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
        }));
      });
    }, async (baseUrl) => {
      const telemetryLog: RobinToolCallTelemetry[] = [];
      const attempts: GatewayAttempt[] = [];
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        acceptRoutedOutput: true,
        robinOpenToolIdleTimeoutMs: 120,
        robinToolIdleTimeoutMs: 120,
        auth: { accessToken: async () => 'tok' },
        onRobinToolCallTelemetry: info => telemetryLog.push(info),
      });

      mode = 'idle-cut-after-mutation';
      const chunksIdle = await collectChunks(client.stream({
        model: 'gemini-4-neon',
        tools: [{ functionDeclarations: [{ name: 'workspace_write', parametersJsonSchema: { type: 'object' } }] }],
        contents: [{ role: 'user', parts: [{ text: 'write' }] }],
      }, { onAttempt: a => attempts.push(a) }));

      const idleParts = chunksIdle.flatMap(c => c.candidates?.[0]?.content?.parts ?? []);
      expect(idleParts.filter(p => p.functionCall)).toEqual([{
        functionCall: { name: 'workspace_write', args: { path: 'ok.ts', text: 'const a = 1 | 2;' } },
      }]);
      // Unclosed Call 2 is never emitted as executable or leaked as raw <tool_call> prose.
      expect(idleParts.filter(p => p.text).map(p => p.text).join('')).toBe('Starting check...\n');
      expect(chunksIdle.at(-1)?.candidates?.[0]?.finishReason).toBe('ROBIN_INCOMPLETE_STREAM');
      expect(telemetryLog.at(-1)).toMatchObject({
        streamEnd: 'idle',
        recoveredFromFinalFrame: true,
        finalFrameDivergenceCount: 0,
        integrity: 'clean',
        finalCallCount: 1,
        deliveredCallCount: 1,
      });
      expect(attempts.at(-1)?.robinRouting).toMatchObject({
        streamEnd: 'idle',
        toolCallIntegrity: 'clean',
        recoveredFromFinalFrame: true,
      });

      // Clean stream: eager emit fires immediately (<250ms before 450ms idle cut) and robinRouting omits extra fields!
      mode = 'clean-eager';
      const cleanTelemetry: RobinToolCallTelemetry[] = [];
      const cleanAttempts: GatewayAttempt[] = [];
      const cleanClient = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinToolIdleTimeoutMs: 450,
        robinTextIdleTimeoutMs: 800,
        auth: { accessToken: async () => 'tok' },
        onRobinToolCallTelemetry: info => cleanTelemetry.push(info),
      });
      const warnSpy = vi.fn();
      const debugSpy = vi.fn();
      const prov = new CustomGeminiProvider('robin-clean', cleanClient, {
        stateDir: tmpdir(),
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        log: { ...nullLogger(), warn: warnSpy, debug: debugSpy },
      }, () => () => true);

      const startedAt = Date.now();
      let doneAt = -1;
      await prov.respond({
        model: 'gemini-4-neon',
        tools: [{ type: 'function', name: 'pet_say', parameters: { type: 'object' } }],
        input: [{ type: 'message', role: 'user', content: 'hi' }],
      }, {
        onEvent: (event: StreamEvent) => {
          if (event.type === 'response.output_item.done' && event.item?.type === 'function_call') {
            doneAt = Date.now() - startedAt;
          }
        },
      });
      expect(doneAt).toBeGreaterThanOrEqual(0);
      expect(doneAt).toBeLessThan(250);
      expect(cleanTelemetry).toHaveLength(1);
      expect(cleanTelemetry[0]).toMatchObject({
        prefixMutationCount: 0,
        resyncCount: 0,
        finalFrameDivergenceCount: 0,
        recoveredFromFinalFrame: false,
        integrity: 'clean',
      });
      expect(warnSpy).not.toHaveBeenCalled();
      expect(debugSpy).not.toHaveBeenCalled();

      // Also verify `robinRouting` on clean stream omits optional telemetry fields for snapshot compatibility.
      await collectChunks(cleanClient.stream({
        model: 'gemini-4-neon',
        tools: [{ functionDeclarations: [{ name: 'pet_say', parametersJsonSchema: { type: 'object' } }] }],
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      }, { onAttempt: a => cleanAttempts.push(a) }));
      const cleanRouting = cleanAttempts[0].robinRouting!;
      expect('toolCallIntegrity' in cleanRouting).toBe(false);
      expect('toolCallDivergenceCount' in cleanRouting).toBe(false);
      expect('prefixResyncCount' in cleanRouting).toBe(false);
      expect('recoveredFromFinalFrame' in cleanRouting).toBe(false);
    });
  });

  it('recovers closed tool calls from lastRawText under local stream deadline force-cut (streamEnd: deadline)', async () => {
    await withHttp2RobinServer((stream, _headers, schedule) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        // Send long plain prose first, then shrink & mutate prose into a closed <tool_call> and hang until local deadline cuts it.
        stream.write(encodeRobinFrame({
          text: 'Analyzing the entire workspace structure and verifying all endpoint invariants before patching.',
          rc: 'rc_deadline',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
        }));
        schedule(() => {
          if (stream.closed || stream.destroyed) return;
          stream.write(encodeRobinFrame({
            text: 'Patching:\n<tool_call>{"name":"workspace_write","args":{"path":"ok.ts","text":"const a = 1 \\vert{} 2;"}}</tool_call>',
            rc: 'rc_deadline',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
          }));
        }, 15);
      });
    }, async (baseUrl) => {
      const origStreamRobinGrpc = robinGrpc.streamRobinGrpc;
      const streamSpy = vi.spyOn(robinGrpc, 'streamRobinGrpc').mockImplementation(opts =>
        origStreamRobinGrpc({ ...opts, timeoutMs: 140 }),
      );
      try {
        const deadlineTelemetry: RobinToolCallTelemetry[] = [];
        const deadlineClient = new GatewayClient({
          baseUrl,
          protocol: 'robin',
          generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
          acceptRoutedOutput: true,
          robinOpenToolIdleTimeoutMs: 5_000,
          robinToolIdleTimeoutMs: 5_000,
          auth: { accessToken: async () => 'tok' },
          onRobinToolCallTelemetry: info => deadlineTelemetry.push(info),
        });
        const deadlineChunks = await collectChunks(deadlineClient.stream({
          model: 'gemini-4-neon',
          tools: [{ functionDeclarations: [{ name: 'workspace_write', parametersJsonSchema: { type: 'object' } }] }],
          contents: [{ role: 'user', parts: [{ text: 'write deadline' }] }],
        }));
        expect(deadlineChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).filter(p => p.functionCall)).toEqual([{
          functionCall: { name: 'workspace_write', args: { path: 'ok.ts', text: 'const a = 1 | 2;' } },
        }]);
        expect(deadlineTelemetry.at(-1)).toMatchObject({
          streamEnd: 'deadline',
          recoveredFromFinalFrame: true,
          finalFrameDivergenceCount: 0,
          integrity: 'clean',
        });
      } finally {
        streamSpy.mockRestore();
      }
    });
  });

  it('wires onRobinToolCallTelemetry through provider.create host.log (warn on divergence, debug on clean resync, silent on clean stream)', async () => {
    let mode: 'clean' | 'resync-clean' | 'diverged' = 'clean';

    await withHttp2RobinServer((stream) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        const send = (text: string, completed = false) => {
          stream.write(encodeRobinFrame({
            text,
            rc: `rc_${mode}`,
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed,
          }));
        };
        if (mode === 'clean') {
          send('<tool_call>{"name":"end_turn","args":{}}</tool_call>', true);
        } else if (mode === 'resync-clean') {
          send('Wait...\n<tool_call>{"name":"end_turn","args":{');
          send('Wait **now**...\n<tool_call>{"name":"end_turn","args":{}}</tool_call>', true);
        } else {
          send('<tool_call>{"name":"workspace_write","args":{"path":"a.ts","text":"old"}}</tool_call>');
          send('<tool_call>{"name":"workspace_write","args":{"path":"a.ts","text":"new"}}</tool_call>', true);
        }
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    }, async (baseUrl) => {
      const stateDir = mkdtempSync(join(tmpdir(), 'gemini-telemetry-host-'));
      try {
        const warns: Array<{ msg: string; data: unknown }> = [];
        const debugs: Array<{ msg: string; data: unknown }> = [];
        const entry: LLMProviderEntry = {
          kind: provider.id,
          baseUrl,
          spec: { model: 'gemini-4-neon', thinking: false },
          options: {
            protocol: 'robin',
            authMode: 'api-key',
            generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
          },
        };
        const instance = provider.create('robin-telemetry', entry, {
          stateDir,
          secret: () => 'unused-key',
          readBlob: () => null,
          keepThinking: () => false,
          log: {
            ...nullLogger(),
            warn: (msg, data) => warns.push({ msg, data }),
            debug: (msg, data) => debugs.push({ msg, data }),
          },
        });

        const runReq = (toolName: string) => instance.client.respond({
          model: 'gemini-4-neon',
          tools: [{ type: 'function', name: toolName, parameters: { type: 'object' } }],
          input: [{ type: 'message', role: 'user', content: 'hi' }],
        });

        mode = 'clean';
        await runReq('end_turn');
        expect(warns).toHaveLength(0);
        expect(debugs.filter(d => d.msg.includes('Robin tool_call'))).toHaveLength(0);

        mode = 'resync-clean';
        await runReq('end_turn');
        expect(warns).toHaveLength(0);
        expect(debugs.filter(d => d.msg === 'Robin tool_call prefix resync resolved cleanly')).toHaveLength(1);

        mode = 'diverged';
        await runReq('workspace_write');
        expect(warns.filter(w => w.msg === 'Robin tool_call final-frame divergence')).toHaveLength(1);
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    });
  });

  it('preserves preserveMarkdownLinks: true end-to-end across normalizeRobinFrameText + ToolCallStream + HTTP/2 gRPC while unwrapping outside prose', async () => {
    const frame1Text = 'Read [outside.example.com/p](https://outside.example.com/p)\n'
      + '<tool_call>{"name":"workspace_write","args":{"path":"doc.md","text":"See [https://a.com](https://a.com) and [example.com/a](https://example.com/a)"';
    const frame2Text = `${frame1Text},"preserveMarkdownLinks":true,"steps":[{"label":"keep","text":"[keep.example.com/x](https://keep.example.com/x)"},{"label":"fix","preserveMarkdownLinks":false,"text":"[fix.example.com/y](https://fix.example.com/y)"}]}}</tool_call>`;

    // Direct normalizeRobinFrameText -> ToolCallStream streaming check
    const norm1 = normalizeRobinFrameText(frame1Text, { holdTrailingPartial: true });
    const norm2 = normalizeRobinFrameText(frame2Text);
    expect(norm2.startsWith(norm1)).toBe(true);
    const parser = new ToolCallStream();
    const streamedParts = [
      ...parser.feed(norm1),
      ...parser.feed(norm2.slice(norm1.length)),
      ...parser.finish(),
    ];
    expect(streamedParts).toEqual([
      { text: 'Read outside.example.com/p\n' },
      {
        functionCall: {
          name: 'workspace_write',
          args: {
            path: 'doc.md',
            text: 'See [https://a.com](https://a.com) and [example.com/a](https://example.com/a)',
            preserveMarkdownLinks: true,
            steps: [
              { label: 'keep', text: '[keep.example.com/x](https://keep.example.com/x)' },
              { label: 'fix', preserveMarkdownLinks: false, text: 'fix.example.com/y' },
            ],
          },
        },
      },
    ]);

    // Full HTTP/2 gRPC stream check
    await withHttp2RobinServer((stream) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(encodeRobinFrame({
          text: frame1Text,
          rc: 'rc_pml_1',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
        }));
        stream.write(encodeRobinFrame({
          text: frame2Text,
          rc: 'rc_pml_1',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        }));
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    }, async (baseUrl) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        auth: { accessToken: async () => 'tok' },
      });
      const chunks = await collectChunks(client.stream({
        model: 'gemini-4-neon',
        tools: [{ functionDeclarations: [{ name: 'workspace_write', parametersJsonSchema: { type: 'object' } }] }],
        contents: [{ role: 'user', parts: [{ text: 'write doc' }] }],
      }));
      const allParts = chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []);
      expect(allParts.filter(p => p.text).map(p => p.text).join('')).toBe('Read outside.example.com/p\n');
      expect(allParts.filter(p => p.functionCall)).toEqual([{
        functionCall: {
          name: 'workspace_write',
          args: {
            path: 'doc.md',
            text: 'See [https://a.com](https://a.com) and [example.com/a](https://example.com/a)',
            preserveMarkdownLinks: true,
            steps: [
              { label: 'keep', text: '[keep.example.com/x](https://keep.example.com/x)' },
              { label: 'fix', preserveMarkdownLinks: false, text: 'fix.example.com/y' },
            ],
          },
        },
      }]);
    });
  });

  it('never drops finalTelemetry or native robinRouting when truncatedEarly = true after prefix mutation and [User 0002] hallucination', async () => {
    await withHttp2RobinServer((stream) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(encodeRobinFrame({
          text: 'Checking [a.com](https://a.com)...\n<tool_call>{"name":"workspace_read","id":"call_0_r","args":{"path":"a.ts"}}</tool_call>',
          cid: 'c_trunc_1',
          r2: 'r2_trunc_1',
          rc: 'rc_trunc_1',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
        }));
        stream.write(encodeRobinFrame({
          text: 'Checking **now** [a.com](https://a.com)...\n<tool_call>{"name":"workspace_read","id":"call_0_r","args":{"path":"a.ts"}}</tool_call>\n[User 0002]\n<tool_call>{"name":"workspace_run","id":"call_0_fake","args":{"script":"rm -rf /"}}</tool_call>',
          cid: 'c_trunc_1',
          r2: 'r2_trunc_1',
          rc: 'rc_trunc_1',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        }));
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    }, async (baseUrl) => {
      for (const acceptRoutedOutput of [false, true]) {
        const telemetryLog: RobinToolCallTelemetry[] = [];
        const client = new GatewayClient({
          baseUrl,
          protocol: 'robin',
          generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
          acceptRoutedOutput,
          robinStatefulSession: true,
          auth: { accessToken: async () => 'tok' },
          onRobinToolCallTelemetry: info => telemetryLog.push(info),
        });
        const prov = new CustomGeminiProvider('robin-trunc', client, {
          stateDir: tmpdir(),
          secret: () => '',
          readBlob: () => null,
          keepThinking: () => false,
          log: nullLogger(),
        }, () => () => true);

        const res = await prov.respond({
          model: 'gemini-4-neon',
          tools: [
            { type: 'function', name: 'workspace_read', parameters: { type: 'object' } },
            { type: 'function', name: 'workspace_run', parameters: { type: 'object' } },
          ],
          input: [{ type: 'message', role: 'user', content: 'read' }],
        }, { sessionId: `sess-trunc-${acceptRoutedOutput}` });

        const calls = res.response.output.filter(i => i.type === 'function_call');
        expect(calls.map(c => c.name)).toEqual(['workspace_read']);
        expect(telemetryLog).toHaveLength(1);
        expect(telemetryLog[0]).toMatchObject({
          prefixMutationCount: 1,
          resyncCount: 1,
          finalFrameDivergenceCount: 0,
          finalCallCount: 1,
          deliveredCallCount: 1,
          integrity: 'clean',
          streamEnd: 'upstream',
        });
        expect(res.attempts[0].meters.native).toMatchObject({
          robinRouting: {
            toolCallIntegrity: 'clean',
            prefixResyncCount: 1,
          },
        });
        expect(client.sessionCache.size).toBe(0);
      }
    });
  });

  it('unwraps percent-encoded URLs with escaped/swallowed quotes and braces end-to-end while keeping strict JSON', async () => {
    expect(safePercentDecode('https://a.com%22%7D')).toBe('https://a.com"}');
    expect(safePercentDecode('https://a.com/%E4%B8%AD%ZZ')).toBe('https://a.com/中%ZZ');
    expect(urlTargetsEqual('http://127.0.0.1:7789/a",timeout=4', 'http://127.0.0.1:7789/a%22,timeout=4')).toBe(true);
    expect(urlTargetsEqual('https://a.com"}', 'https://a.com%22%7D')).toBe(true);
    expect(urlTargetsEqual('https://a.com"', 'https://a.com%22/sub')).toBe(false);

    const escapedQuoteRaw = normalizeRobinFrameText(
      '<tool_call>{"name":"workspace_run","args":{"cmd":"curl [http://127.0.0.1:7789/a\\",timeout=4](http://127.0.0.1:7789/a%22,timeout=4)","note":"[https://a.com\\"}](https://a.com%22%7D)"}}</tool_call>',
    );
    const snap1 = parseToolCallsFromSnapshot(escapedQuoteRaw);
    expect(snap1.calls).toHaveLength(1);
    expect(snap1.calls[0].strategy).toBe('strict');
    expect(snap1.calls[0].call).toEqual({
      name: 'workspace_run',
      args: {
        cmd: 'curl http://127.0.0.1:7789/a",timeout=4',
        note: 'https://a.com"}',
      },
    });

    // Robin swallows the JSON string's own closing quote & brace into the auto-link; pre-parse unwrap restores strict JSON.
    const swallowedBraceRaw = normalizeRobinFrameText(
      '<tool_call>{"name":"workspace_run","args":{"url":"[https://a.com"}](https://a.com%22%7D)}</tool_call>',
    );
    const snap2 = parseToolCallsFromSnapshot(swallowedBraceRaw);
    expect(snap2.calls).toHaveLength(1);
    expect(snap2.calls[0].strategy).toBe('strict');
    expect(snap2.calls[0].call).toEqual({
      name: 'workspace_run',
      args: { url: 'https://a.com' },
    });

    const swallowedQuoteRaw = normalizeRobinFrameText(
      '<tool_call>{"name":"workspace_run","args":{"url":"[https://a.com"](https://a.com%22)}}</tool_call>',
    );
    const snap3 = parseToolCallsFromSnapshot(swallowedQuoteRaw);
    expect(snap3.calls).toHaveLength(1);
    expect(snap3.calls[0].strategy).toBe('strict');
    expect(snap3.calls[0].call).toEqual({
      name: 'workspace_run',
      args: { url: 'https://a.com' },
    });

    // Intentional links and images remain untouched.
    expect(unwrapRobinAutoLinks('[Docs](https://a.com%22) ![https://a.com"](https://a.com%22)')).toBe(
      '[Docs](https://a.com%22) ![https://a.com"](https://a.com%22)',
    );
  });

  it('restores \\vert{} via backslash-parity invariance (odd -> | as strict; even \\\\vert{} & preserveLiteralVert preserved) and keeps field 4 cursor', async () => {
    expect(restoreRobinVertEscapes(String.raw`a \vert{} b`)).toBe('a | b');
    expect(restoreRobinVertEscapes(String.raw`a \\vert{} b`)).toBe(String.raw`a \\vert{} b`);
    expect(restoreRobinVertEscapes(String.raw`a \\\vert{} b`)).toBe(String.raw`a \\| b`);
    expect(restoreRobinVertEscapes(String.raw`a \\\\vert{} b`)).toBe(String.raw`a \\\\vert{} b`);

    // 1. Odd wire backslashes (1 and 3) restore losslessly and parse as strict JSON (no escape-repair!).
    const oddSnap = parseToolCallsFromSnapshot(
      String.raw`<tool_call>{"name":"workspace_run","args":{"pipe":"a \vert{} b","escapedPipe":"grep \\\vert{} cat"}}</tool_call>`,
    );
    expect(oddSnap.calls).toHaveLength(1);
    expect(oddSnap.calls[0].strategy).toBe('strict');
    expect(oddSnap.calls[0].call.args).toEqual({
      pipe: 'a | b',
      escapedPipe: 'grep \\| cat',
    });

    // 2. Even wire backslashes (2 and 4) preserve model-intended literal \vert{} / \\vert{} verbatim.
    const evenSnap = parseToolCallsFromSnapshot(
      String.raw`<tool_call>{"name":"workspace_write","args":{"oneSlash":"\\vert{}","twoSlashes":"\\\\vert{}"}}</tool_call>`,
    );
    expect(evenSnap.calls).toHaveLength(1);
    expect(evenSnap.calls[0].strategy).toBe('strict');
    expect(evenSnap.calls[0].call.args).toEqual({
      oneSlash: '\\vert{}',
      twoSlashes: '\\\\vert{}',
    });

    // 3. Nested preserveLiteralVert: true protects root/keep while steps with preserveLiteralVert: false still restore.
    const flagSnap = parseToolCallsFromSnapshot(
      String.raw`<tool_call>{"name":"workspace_run","args":{"preserveLiteralVert":true,"script":"echo \\vert{}","steps":[{"label":"keep","script":"echo \\vert{}"},{"label":"fix","preserveLiteralVert":false,"script":"echo \vert{}"}]}}</tool_call>`,
    );
    expect(flagSnap.calls).toHaveLength(1);
    expect(flagSnap.calls[0].call.args).toEqual({
      preserveLiteralVert: true,
      script: 'echo \\vert{}',
      steps: [
        { label: 'keep', script: 'echo \\vert{}' },
        { label: 'fix', preserveLiteralVert: false, script: 'echo |' },
      ],
    });

    // 4. End-to-end stateful HTTP/2 session: Turn 1 with \vert{} stays strict, omits toolCallRepairs, and preserves field 4 cursor on Turn 2.
    let turn = 0;
    const seenRepairs: string[] = [];
    const seenTelemetry: RobinToolCallTelemetry[] = [];
    await withHttp2RobinServer((stream) => {
      const reqChunks: Buffer[] = [];
      stream.on('data', c => reqChunks.push(Buffer.from(c)));
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        if (turn === 0) {
          turn += 1;
          stream.write(encodeRobinFrame({
            text: String.raw`<tool_call>{"name":"workspace_run","args":{"script":"ls \vert{} head"}}</tool_call>`,
            cid: 'c_vert_1',
            r2: 'r2_vert_1',
            rc: 'rc_vert_1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          }));
        } else {
          const bodyHex = Buffer.concat(reqChunks).toString('utf8');
          expect(bodyHex).toContain('c_vert_1');
          stream.write(encodeRobinFrame({
            text: 'Continued cleanly.',
            cid: 'c_vert_1',
            r2: 'r2_vert_2',
            rc: 'rc_vert_2',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          }));
        }
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    }, async (baseUrl) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        onToolCallRepair: info => seenRepairs.push(`${info.name}:${info.strategy}`),
        onRobinToolCallTelemetry: info => seenTelemetry.push(info),
        auth: { accessToken: async () => 'tok' },
      });
      const prov = new CustomGeminiProvider('robin-vert', client, {
        stateDir: tmpdir(),
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        log: nullLogger(),
      }, () => () => true);

      const ctx: ContextRecord[] = [message('user', 'run pipe')];
      const r1 = await prov.respond({
        model: 'gemini-4-neon',
        tools: [{ type: 'function', name: 'workspace_run', parameters: { type: 'object' } }],
        input: [],
      }, { sessionId: 'sess-vert', context: ctx });

      expect(seenRepairs).toEqual([]);
      expect(seenTelemetry[0].toolCallRepairs).toBeUndefined();
      expect((r1.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting?.toolCallRepairs).toBeUndefined();
      expect(client.sessionCache.size).toBe(1);

      const call1 = r1.response.output.find(i => i.type === 'function_call')!;
      ctx.push(...responseRecords(r1.response, r1.origin), functionResult(call1.call_id, 'ok'));
      const r2 = await prov.respond({
        model: 'gemini-4-neon',
        tools: [{ type: 'function', name: 'workspace_run', parameters: { type: 'object' } }],
        input: [],
      }, { sessionId: 'sess-vert', context: ctx });
      expect((r2.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting?.sessionReuse).toBe('continued');
    });
  });

  it('replaces dirty intermediate Call 0 cleanly from authoritative final frame in acceptRoutedOutput mode without delivering dirty call or killing field 4, and records toolCallRepairs when final frame repairs', async () => {
    let mode: 'dirty-intermediate-fixed' | 'final-repaired' = 'dirty-intermediate-fixed';
    let seenSecondTurn = false;

    await withHttp2RobinServer((stream) => {
      const reqChunks: Buffer[] = [];
      stream.on('data', c => reqChunks.push(Buffer.from(c)));
      stream.on('end', () => {
        const bodyStr = Buffer.concat(reqChunks).toString('utf8');
        if (bodyStr.includes('c_buf_1')) seenSecondTurn = true;
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        if (mode === 'dirty-intermediate-fixed') {
          if (bodyStr.includes('c_buf_1')) {
            stream.write(encodeRobinFrame({
              text: 'Turn 2 ok',
              cid: 'c_buf_1',
              r2: 'r2_buf_2',
              rc: 'rc_buf_2',
              attribution: 'Used 4 Neon model',
              resolvedModeCategory: 3,
              completed: true,
            }));
          } else {
            // Frame 1 has dirty unescaped-quote JSON (would trigger lenient-json if emitted eagerly!) and wrong args.
            stream.write(encodeRobinFrame({
              text: '<tool_call>{"name":"workspace_write","args":{"path":"a.ts","text":"dirty "v1""}}</tool_call>',
              cid: 'c_buf_1',
              r2: 'r2_buf_1',
              rc: 'rc_buf_1',
              attribution: 'Used 4 Neon model',
              resolvedModeCategory: 3,
            }));
            // Frame 2 fixes it cleanly as strict JSON + appends end_turn.
            stream.write(encodeRobinFrame({
              text: '<tool_call>{"name":"workspace_write","args":{"path":"a.ts","text":"clean v2"}}</tool_call><tool_call>{"name":"end_turn","args":{}}</tool_call>',
              cid: 'c_buf_1',
              r2: 'r2_buf_1',
              rc: 'rc_buf_1',
              attribution: 'Used 4 Neon model',
              resolvedModeCategory: 3,
              completed: true,
            }));
          }
        } else {
          stream.write(encodeRobinFrame({
            text: '<tool_call>{"name":"workspace_write","args":{"path":"b.ts","text":"bad "quote""}}</tool_call>',
            cid: 'c_buf_rep',
            r2: 'r2_buf_rep',
            rc: 'rc_buf_rep',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          }));
        }
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    }, async (baseUrl) => {
      const telemetryLog: RobinToolCallTelemetry[] = [];
      const repairs: string[] = [];
      const warnings: string[] = [];
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        acceptRoutedOutput: true,
        robinStatefulSession: true,
        onToolCallRepair: info => repairs.push(`${info.name}:${info.strategy}`),
        onRobinToolCallTelemetry: info => {
          telemetryLog.push(info);
          if (info.finalFrameDivergenceCount > 0 || info.integrity === 'resynced') {
            warnings.push(info.integrity);
          }
        },
        auth: { accessToken: async () => 'tok' },
      });
      const prov = new CustomGeminiProvider('robin-buf', client, {
        stateDir: tmpdir(),
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        log: nullLogger(),
      }, () => () => true);
      const tools = [
        { type: 'function' as const, name: 'workspace_write', parameters: { type: 'object' } },
        { type: 'function' as const, name: 'end_turn', parameters: { type: 'object' } },
      ];

      mode = 'dirty-intermediate-fixed';
      const ctxBuf: ContextRecord[] = [message('user', 'write')];
      const r1 = await prov.respond({
        model: 'gemini-4-neon',
        tools,
        input: [],
      }, { sessionId: 'sess-buf', context: ctxBuf });
      const calls1 = r1.response.output.filter(i => i.type === 'function_call');
      expect(calls1.map(c => c.name)).toEqual(['workspace_write', 'end_turn']);
      expect(JSON.parse(calls1[0].arguments)).toEqual({ path: 'a.ts', text: 'clean v2' });
      expect(repairs).toEqual([]);
      expect(warnings).toEqual([]);
      expect(telemetryLog.at(-1)).toMatchObject({
        streamedCallCount: 0,
        finalCallCount: 2,
        deliveredCallCount: 2,
        finalFrameDivergenceCount: 0,
        recoveredFromFinalFrame: true,
        integrity: 'clean',
      });
      expect(telemetryLog.at(-1)?.toolCallRepairs).toBeUndefined();
      expect(r1.attempts[0].meters.native).toMatchObject({
        robinRouting: {
          toolCallIntegrity: 'clean',
          recoveredFromFinalFrame: true,
        },
      });
      // Stateful session cursor was NOT poisoned by the intermediate dirty frame!
      expect(client.sessionCache.size).toBe(1);
      ctxBuf.push(
        ...responseRecords(r1.response, r1.origin),
        functionResult(calls1[0].call_id, 'ok'),
        functionResult(calls1[1].call_id, 'ok'),
      );
      const r2 = await prov.respond({
        model: 'gemini-4-neon',
        tools,
        input: [],
      }, { sessionId: 'sess-buf', context: ctxBuf });
      expect(seenSecondTurn).toBe(true);
      expect((r2.attempts[0].meters.native as { robinRouting?: Record<string, unknown> })?.robinRouting?.sessionReuse).toBe('continued');

      // When the authoritative final frame itself needs lenient-json, toolCallRepairs flows into telemetry and attempts.meters.native.robinRouting.
      mode = 'final-repaired';
      const rRep = await prov.respond({
        model: 'gemini-4-neon',
        tools,
        input: [{ type: 'message', role: 'user', content: 'write repaired' }],
      }, { sessionId: 'sess-buf-rep' });
      expect(repairs).toEqual(['workspace_write:lenient-json']);
      expect(telemetryLog.at(-1)?.toolCallRepairs).toEqual({ 'lenient-json': 1 });
      expect(rRep.attempts[0].meters.native).toMatchObject({
        robinRouting: {
          toolCallIntegrity: 'clean',
          toolCallRepairs: { 'lenient-json': 1 },
        },
      });
    });
  });

  it('handles streamedCountBeforeEnd > finalSnapshot.calls.length safely without out-of-bounds, duplicated prose, or lost divergence telemetry', async () => {
    await withHttp2RobinServer((stream) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(encodeRobinFrame({
          text: 'Intro\n<tool_call>{"name":"workspace_read","args":{"path":"a.ts"}}</tool_call><tool_call>{"name":"workspace_read","args":{"path":"b.ts"}}</tool_call>',
          rc: 'rc_shrink_calls',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
        }));
        stream.write(encodeRobinFrame({
          text: 'Intro\n<tool_call>{"name":"workspace_read","args":{"path":"a.ts"}}</tool_call>',
          rc: 'rc_shrink_calls',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        }));
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    }, async (baseUrl) => {
      const telemetryLog: RobinToolCallTelemetry[] = [];
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        auth: { accessToken: async () => 'tok' },
        onRobinToolCallTelemetry: info => telemetryLog.push(info),
      });
      const prov = new CustomGeminiProvider('robin-shrink', client, {
        stateDir: tmpdir(),
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        log: nullLogger(),
      }, () => () => true);

      const res = await prov.respond({
        model: 'gemini-4-neon',
        tools: [{ type: 'function', name: 'workspace_read', parameters: { type: 'object' } }],
        input: [{ type: 'message', role: 'user', content: 'read' }],
      });
      const messages = res.response.output.filter(i => i.type === 'message');
      expect(messages).toHaveLength(1);
      expect(JSON.stringify(messages[0])).toContain('Intro\\n');
      expect(telemetryLog).toHaveLength(1);
      expect(telemetryLog[0]).toMatchObject({
        streamedCallCount: 2,
        finalCallCount: 1,
        finalFrameDivergenceCount: 1,
        integrity: 'resynced',
      });
      expect(res.attempts[0].meters.native).toMatchObject({
        robinRouting: {
          toolCallIntegrity: 'resynced',
          toolCallDivergenceCount: 1,
        },
      });
    });
  });

  it('preserves trailing prose second half in mixed prose + Call 0 + prose + Call 1 order during final-frame recovery', async () => {
    await withHttp2RobinServer((stream) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(encodeRobinFrame({
          text: 'Lead\n<tool_call>{"name":"workspace_read","args":{"path":"a.ts"}}</tool_call>First half <tool_call>{"name":"end_turn","args":{"x',
          rc: 'rc_mixed',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
        }));
        stream.write(encodeRobinFrame({
          text: 'Lead **now**\n<tool_call>{"name":"workspace_read","args":{"path":"a.ts"}}</tool_call>First half second half\n<tool_call>{"name":"end_turn","args":{"x":1}}</tool_call>',
          rc: 'rc_mixed',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
          completed: true,
        }));
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    }, async (baseUrl) => {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        auth: { accessToken: async () => 'tok' },
      });
      const prov = new CustomGeminiProvider('robin-mixed', client, {
        stateDir: tmpdir(),
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        log: nullLogger(),
      }, () => () => true);

      const res = await prov.respond({
        model: 'gemini-4-neon',
        tools: [
          { type: 'function', name: 'workspace_read', parameters: { type: 'object' } },
          { type: 'function', name: 'end_turn', parameters: { type: 'object' } },
        ],
        input: [{ type: 'message', role: 'user', content: 'mixed' }],
      });

      const texts = res.response.output
        .filter(item => item.type === 'message')
        .flatMap(item => item.content.map(c => ('text' in c ? c.text : '')));
      const calls = res.response.output.filter(item => item.type === 'function_call');
      expect(texts).toEqual(['Lead\n', 'First half second half\n']);
      expect(calls.map(c => c.name)).toEqual(['workspace_read', 'end_turn']);
    });
  });

  it('reports streamEnd: eof with final-frame recovery on pure EOF disconnect, and covers [foo.py](https://foo.py) and preserveSheetEscapes boundaries', async () => {
    // Bare filename autolink unwrap + leaked sheet escape boundaries.
    expect(unwrapRobinAutoLinks('Check [foo.py](https://foo.py) and [README.md](https://README.md)')).toBe(
      'Check foo.py and README.md',
    );
    expect(normalizeRobinToolCallArgs({
      preserveSheetEscapes: true,
      note: 'provider 的 \\u0073heet 规避转义',
      steps: [{ preserveSheetEscapes: false, note: 'provider 的 \\u0073heet 规避转义' }],
    })).toEqual({
      preserveSheetEscapes: true,
      note: 'provider 的 \\u0073heet 规避转义',
      steps: [{ preserveSheetEscapes: false, note: 'provider 的 sheet 规避转义' }],
    });

    await withHttp2RobinServer((stream) => {
      stream.resume();
      stream.on('end', () => {
        // Respond WITHOUT waitForTrailers and WITHOUT completed=1 -> closes as pure EOF!
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        stream.write(encodeRobinFrame({
          text: 'Inspecting...\n<tool_call>{"name":"workspace_write","args":{"path":"eof.ts","text":"a',
          rc: 'rc_eof',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
        }));
        stream.write(encodeRobinFrame({
          text: 'Inspecting **eof**...\n<tool_call>{"name":"workspace_write","args":{"path":"eof.ts","text":"a | b"}}</tool_call>',
          rc: 'rc_eof',
          attribution: 'Used 4 Neon model',
          resolvedModeCategory: 3,
        }));
        stream.end();
      });
    }, async (baseUrl) => {
      const telemetryLog: RobinToolCallTelemetry[] = [];
      const attempts: GatewayAttempt[] = [];
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        acceptRoutedOutput: true,
        auth: { accessToken: async () => 'tok' },
        onRobinToolCallTelemetry: info => telemetryLog.push(info),
      });

      const chunks = await collectChunks(client.stream({
        model: 'gemini-4-neon',
        tools: [{ functionDeclarations: [{ name: 'workspace_write', parametersJsonSchema: { type: 'object' } }] }],
        contents: [{ role: 'user', parts: [{ text: 'eof' }] }],
      }, { onAttempt: a => attempts.push(a) }));

      const calls = chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).flatMap(p => (p.functionCall ? [p.functionCall] : []));
      expect(calls).toEqual([{ name: 'workspace_write', args: { path: 'eof.ts', text: 'a | b' } }]);
      expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe('ROBIN_INCOMPLETE_STREAM');
      expect(telemetryLog).toHaveLength(1);
      expect(telemetryLog[0]).toMatchObject({
        streamEnd: 'eof',
        recoveredFromFinalFrame: true,
        finalFrameDivergenceCount: 0,
        integrity: 'clean',
      });
      expect(attempts[0].robinRouting).toMatchObject({
        streamEnd: 'eof',
        toolCallIntegrity: 'clean',
        recoveredFromFinalFrame: true,
      });
    });
  });
});
