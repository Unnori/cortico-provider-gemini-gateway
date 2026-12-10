import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { nullLogger } from 'cortico/core/util.ts';
import {
  functionResult,
  message,
  responseRecords,
  type ContextRecord,
} from 'cortico/protocol/open-responses/context.ts';
import type { Request } from 'cortico/protocol/open-responses/index.ts';
import { describe, expect, it } from 'vitest';

import { GatewayClient } from '../src/client.ts';
import { CustomGeminiProvider } from '../src/native.ts';
import {
  frameGrpcMessage,
  lengthDelimited,
  parseProtobuf,
  ROBIN_GRPC_PROCESS_QUERY,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';
import {
  RobinPartFilter,
  ToolCallStream,
  toRobinContinuationRequest,
  type ToolCallRepairStrategy,
} from '../src/shim.ts';

function parseContinuationFromWire(body: Buffer): { cid: string; r2: string; rc: string } | undefined {
  const len = body.readUInt32BE(1);
  const frame0 = body.subarray(5, 5 + len);
  const f1 = parseProtobuf(frame0);
  const initial = parseProtobuf(f1.find(f => f.number === 1000)!.payload);
  const w1001 = parseProtobuf(initial.find(f => f.number === 1001)!.payload);
  const cg = parseProtobuf(w1001.find(f => f.number === 1)!.payload);
  const convField = cg.find(f => f.number === 4);
  if (!convField) return undefined;
  const cf = parseProtobuf(convField.payload);
  return {
    cid: cf.find(f => f.number === 1)?.payload.toString('utf8') ?? '',
    r2: cf.find(f => f.number === 2)?.payload.toString('utf8') ?? '',
    rc: cf.find(f => f.number === 3)?.payload.toString('utf8') ?? '',
  };
}

function encodeRobinResponseFrame(opts: {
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

describe('Robin tool_call JSON repair blindspots (backslash-control escapes & concatenated/unclosed calls)', () => {
  it('Blindspot B: repairs backslash + raw control chars (\\<LF>, \\<CRLF>, \\<TAB>, \\<0x01>) via deterministic escape-repair and preserves Robin stateful cursor', async () => {
    const cases: { label: string; rawValue: string; expectedText: string }[] = [
      { label: 'backslash+LF', rawValue: 'echo a \\\necho b', expectedText: 'echo a \\\necho b' },
      { label: 'backslash+CRLF', rawValue: 'echo a \\\r\necho b', expectedText: 'echo a \\\r\necho b' },
      { label: 'backslash+TAB', rawValue: 'col1 \\\tcol2', expectedText: 'col1 \\\tcol2' },
      { label: 'backslash+0x01', rawValue: 'head \\\x01tail', expectedText: 'head \\\x01tail' },
    ];

    for (const c of cases) {
      const repairs: { name: string; strategy: ToolCallRepairStrategy }[] = [];
      const parser = new ToolCallStream({ onRepair: info => repairs.push(info) });
      const raw = `<tool_call>{"name":"workspace_write","args":{"path":"run.sh","text":"${c.rawValue}"}}</tool_call>`;
      const parts = Array.from(raw).flatMap(ch => parser.feed(ch));
      parts.push(...parser.finish());
      expect(parts, c.label).toEqual([{
        functionCall: {
          name: 'workspace_write',
          args: { path: 'run.sh', text: c.expectedText },
        },
      }]);
      expect(repairs, c.label).toEqual([{ name: 'workspace_write', strategy: 'escape-repair' }]);
    }

    // End-to-end stateful session verification: \<LF> and \<CRLF> stay on deterministic escape-repair,
    // do NOT trigger hadStructuralToolCallRepair, and preserve the Robin 25-turn stateful cursor.
    const seenContinuations: ({ cid: string; r2: string; rc: string } | undefined)[] = [];
    const seenRepairs: string[] = [];
    const sessions: http2.ServerHttp2Session[] = [];
    const server = http2.createServer();
    server.on('session', s => sessions.push(s));
    let turnIdx = 0;
    server.on('stream', stream => {
      const chunks: Buffer[] = [];
      stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => {
        seenContinuations.push(parseContinuationFromWire(Buffer.concat(chunks)));
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.on('wantTrailers', () => {
          stream.sendTrailers({ 'grpc-status': '0' });
        });
        if (turnIdx === 0) {
          turnIdx += 1;
          stream.write(encodeRobinResponseFrame({
            text: '<tool_call>{"name":"workspace_write","args":{"path":"doc.md","text":"line1 \\\nline2 \\\r\nline3 \\\tcol2"}}</tool_call>',
            cid: 'c_repair_b1',
            r2: 'r_repair_b1',
            rc: 'rc_repair_b1',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          }));
        } else {
          stream.write(encodeRobinResponseFrame({
            text: 'Done writing.',
            cid: 'c_repair_b1',
            r2: 'r_repair_b2',
            rc: 'rc_repair_b2',
            attribution: 'Used 4 Neon model',
            resolvedModeCategory: 3,
            completed: true,
          }));
        }
        stream.end();
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const client = new GatewayClient({
        baseUrl,
        protocol: 'robin',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStatefulSession: true,
        onToolCallRepair: info => seenRepairs.push(`${info.name}:${info.strategy}`),
        auth: { accessToken: async () => 'tok_1' },
      });
      const host = {
        stateDir: '',
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        log: nullLogger(),
      };
      const provider = new CustomGeminiProvider('robin', client, host as never, () => () => true);
      const tools: Request['tools'] = [
        { type: 'function', name: 'workspace_write', description: 'Write file', parameters: { type: 'object' } },
      ];
      const ctx: ContextRecord[] = [message('user', 'Write multiline script')];

      const r1 = await provider.respond({ model: 'gemini-4-neon', tools, input: [] }, { sessionId: 'main', context: ctx });
      expect(seenRepairs).toEqual(['workspace_write:escape-repair']);
      expect(client.sessionCache.size).toBe(1);
      const call1 = r1.response.output.find(item => item.type === 'function_call')!;
      expect(JSON.parse((call1 as { arguments: string }).arguments)).toEqual({
        path: 'doc.md',
        text: 'line1 \\\nline2 \\\r\nline3 \\\tcol2',
      });

      ctx.push(...responseRecords(r1.response, r1.origin), functionResult(call1.call_id, 'ok'));
      await provider.respond({ model: 'gemini-4-neon', tools, input: [] }, { sessionId: 'main', context: ctx });
      expect(seenContinuations[1]).toEqual({ cid: 'c_repair_b1', r2: 'r_repair_b1', rc: 'rc_repair_b1' });
    } finally {
      for (const s of sessions) s.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('Blindspot A-1: splits 2 and 3 concatenated top-level tool calls inside a single <tool_call> tag with 100% parameter fidelity', () => {
    const runStream = (raw: string, charByChar = true) => {
      const repairs: { name: string; strategy: ToolCallRepairStrategy }[] = [];
      const parser = new ToolCallStream({ onRepair: info => repairs.push(info) });
      const filter = new RobinPartFilter();
      const rawParts = charByChar
        ? Array.from(raw).flatMap(ch => parser.feed(ch))
        : parser.feed(raw);
      rawParts.push(...parser.finish());
      const parts = [...filter.feed(rawParts), ...filter.finish()];
      return { parts, repairs, unrecovered: parser.hadUnrecoveredToolMarkup };
    };

    // 1. Comma-separated multi-call payload: workspace_run (nested steps array) + workspace_read
    const commaTwo =
      '<tool_call>{"name":"workspace_run","args":{"steps":[{"label":"audit","script":"ls -la | head -n 5"}]}},{"name":"workspace_read","args":{"endLine":140,"path":"run.log","startLine":1}}</tool_call>';
    const res1 = runStream(commaTwo, true);
    expect(res1.unrecovered).toBe(false);
    expect(res1.parts).toEqual([
      { functionCall: { name: 'workspace_run', args: { steps: [{ label: 'audit', script: 'ls -la | head -n 5' }] } } },
      { functionCall: { name: 'workspace_read', args: { endLine: 140, path: 'run.log', startLine: 1 } } },
    ]);
    expect(res1.repairs).toEqual([
      { name: 'workspace_run', strategy: 'lenient-json' },
      { name: 'workspace_read', strategy: 'lenient-json' },
    ]);

    // 2. Whitespace-separated 2 calls + nested braces inside string literals
    const spaceTwo =
      '<tool_call>{"name":"workspace_write","args":{"path":"f.ts","text":"export function f() { return { a: 1, b: \\"}\\" }; }"}} {"name":"end_turn","args":{}}</tool_call>';
    const res2 = runStream(spaceTwo, true);
    expect(res2.parts).toEqual([
      { functionCall: { name: 'workspace_write', args: { path: 'f.ts', text: 'export function f() { return { a: 1, b: "}" }; }' } } },
      { functionCall: { name: 'end_turn', args: {} } },
    ]);

    // 3. Three concatenated calls with mixed comma and newline separators
    const mixedThree = [
      '<tool_call>{"name":"workspace_read","id":"call_0_r","args":{"path":"a.ts"}},',
      '{"name":"workspace_edit","id":"call_1_e","args":{"path":"a.ts","edits":[{"oldString":"1","newString":"2"}]}}',
      '{"name":"end_turn","id":"call_2_done","args":{}}</tool_call>',
    ].join('\n');
    const res3 = runStream(mixedThree, false);
    expect(res3.parts).toEqual([
      { functionCall: { name: 'workspace_read', id: 'call_0_r', args: { path: 'a.ts' } } },
      { functionCall: { name: 'workspace_edit', id: 'call_1_e', args: { path: 'a.ts', edits: [{ oldString: '1', newString: '2' }] } } },
      { functionCall: { name: 'end_turn', id: 'call_2_done', args: {} } },
    ]);

    // 4. Concatenated calls where Call 1 contains an odd unescaped quote (15") followed by another normal <tool_call>
    const oddQuoteConcat =
      '<tool_call>{"name":"wechat_send","args":{"text":"15" 屏幕"}},{"name":"pet_say","args":{"script":"真香"}}</tool_call>\n<tool_call>{"name":"end_turn","args":{}}</tool_call>';
    const res4 = runStream(oddQuoteConcat, true);
    expect(res4.unrecovered).toBe(false);
    expect(res4.parts).toEqual([
      { functionCall: { name: 'wechat_send', args: { text: '15" 屏幕' } } },
      { functionCall: { name: 'pet_say', args: { script: '真香' } } },
      { functionCall: { name: 'end_turn', args: {} } },
    ]);
  });

  it('Blindspot A-2: rejects unclosed inner objects/arrays instead of synthesizing mangled keys or swallowed fields, with zero regression on complex valid/lenient strings', async () => {
    const parseAll = (raw: string) => {
      const parser = new ToolCallStream();
      return [...parser.feed(raw), ...parser.finish()];
    };

    // Malformed payloads missing inner closing braces/brackets MUST fail cleanly (returned as unexecuted text),
    // never fabricating keys like `steps":[{"label` or `args":{"endLine` or swallowing fields into values.
    const brokenPayloads = [
      '<tool_call>{"name":"workspace_run","args":{"steps":[{"label":"a","script":"echo 1"}]}\n</tool_call>',
      '<tool_call>{"name":"workspace_read","args":{"path":"a.ts","args":{"endLine":10}}</tool_call>',
      '<tool_call>{"name":"workspace_read","args":{"path":"a.ts","nested":{"mode":"fast"}}</tool_call>',
      '<tool_call>{"name":"workspace_write","args":{"path":"a.md","args":{"text":"hello"}}</tool_call>',
      '<tool_call>{"name":"workspace_run","args":{"steps":[{"label":"a","script":"echo 1"],"cwd":"/tmp"}}</tool_call>',
      '<tool_call>{"name":"workspace_run","args":{"args":["a","b","cwd":"/tmp"}}</tool_call>',
    ];

    for (const raw of brokenPayloads) {
      const parts = parseAll(raw);
      expect(parts.filter(p => p.functionCall), raw).toEqual([]);
      expect(parts, raw).toEqual([{ text: raw }]);
    }

    // Zero regression on valid/lenient calls containing quotes, pipes, regexes, multiline code, and prose JSON examples.
    const normalRegexAndPipes = String.raw`<tool_call>{"name":"workspace_run","args":{"script":"grep -E 'a|b' foo\.ts | sed 's/"/\\"/g'\necho ok"}}</tool_call>`;
    expect(parseAll(normalRegexAndPipes)).toEqual([{
      functionCall: {
        name: 'workspace_run',
        args: { script: "grep -E 'a|b' foo\\.ts | sed 's/\"/\\\"/g'\necho ok" },
      },
    }]);

    const proseWithBraceAndQuotes = '<tool_call>{"name":"wechat_send","args":{"text":"他说 "你好", {顺便发个左花括号给你"}}</tool_call>';
    expect(parseAll(proseWithBraceAndQuotes)).toEqual([{
      functionCall: {
        name: 'wechat_send',
        args: { text: '他说 "你好", {顺便发个左花括号给你' },
      },
    }]);

    const proseWithBacktickedTruncatedJson = '<tool_call>{"name":"wechat_send","args":{"text":"报错载荷是：`{"name":"x","args":{"a":1`（少了个右括号）"}}</tool_call>';
    expect(parseAll(proseWithBacktickedTruncatedJson)).toEqual([{
      functionCall: {
        name: 'wechat_send',
        args: { text: '报错载荷是：`{"name":"x","args":{"a":1`（少了个右括号）' },
      },
    }]);

    // Continuation anchor explicitly instructs keeping each tool call in its own <tool_call> tag.
    const cont = await toRobinContinuationRequest({
      model: 'gemini-4-neon',
      contents: [{ role: 'user', parts: [{ functionResponse: { name: 'workspace_run', id: 'c1', response: { ok: true } } }] }],
    }, undefined, true, { hasTools: true });
    expect(cont.query.text).toContain(
      'Keep each tool call in its own <tool_call>{"name":"...","args":{}}</tool_call> tag.',
    );
  });
});
