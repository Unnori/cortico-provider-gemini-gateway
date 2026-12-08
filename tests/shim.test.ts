import { describe, expect, it, vi } from 'vitest';
import {
  decodeGatewayEvent,
  escapeRobinJsonPoison,
  restoreRobinPlainTextPoison,
  RobinPartFilter,
  sanitizeRobinPlainTextPoison,
  SKIP_THOUGHT_SIGNATURE,
  toGeminiRequest,
  toOfficialGeminiRequest,
  toRobinContinuationRequest,
  toRobinRequest,
  toRpcRequest,
  ToolCallStream,
  unwrapRobinAutoLinks,
  type GeminiRequest,
} from '../src/shim.ts';

describe('Gemini request adapters', () => {
  const schema = { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false };
  const request: GeminiRequest = {
    model: 'gemini-custom', systemInstruction: { parts: [{ text: 'Use the document.' }] },
    tools: [{ functionDeclarations: [{ name: 'lookup', description: 'Find a passage', parametersJsonSchema: schema }] }],
    contents: [
      { role: 'user', parts: [{ text: 'First' }, { inlineData: { mimeType: 'application/pdf', data: 'YWJj' } }] },
      { role: 'model', parts: [{ text: 'Checking' }, { functionCall: { name: 'lookup', id: 'call-1', args: { q: 'term' } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'lookup', id: 'call-1', response: { match: 'found' } } }, { text: 'Next' }] },
    ],
  };

  it('replays all roles and tool history as a single session script and replaces attachment bytes', async () => {
    const original = structuredClone(request);
    const upload = vi.fn(async (blob: Blob, mime: string) => {
      expect(mime).toBe('application/pdf');
      expect(await blob.text()).toBe('abc');
      return 'file-1';
    });
    const body = await toRpcRequest(request, upload);
    expect(body).toMatchObject({
      model: 'gemini-custom', temporary_chat: true, stream: true, script: {
        system: [{ type: 'text', text: 'Use the document.' }],
        tools: [{ name: 'lookup', description: 'Find a passage', parameters: schema }],
        turns: [
          { role: 'user', parts: [{ type: 'text', text: 'First' }, { type: 'attachment', id: 'file-1', mimeType: 'application/pdf' }] },
          { role: 'model', parts: [{ type: 'text', text: 'Checking' }, { type: 'function_call', call: { name: 'lookup', id: 'call-1', args: { q: 'term' } } }] },
          { role: 'user', parts: [{ type: 'function_response', result: { name: 'lookup', id: 'call-1', response: { match: 'found' } } }, { type: 'text', text: 'Next' }] },
        ],
      },
    });
    expect(body.script.toolCallFormat).toContain('<tool_call>');
    expect(JSON.stringify(body)).not.toContain('YWJj');
    expect(request).toEqual(original);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('preserves native inlineData unless a gateway upload hook returns a reference', async () => {
    expect(await toGeminiRequest(request)).toMatchObject({ contents: request.contents, temporary_chat: true });
    expect(await toGeminiRequest(request, async () => 'files/ref', false)).toMatchObject({
      contents: [{ parts: [{ text: 'First' }, { fileData: { fileUri: 'files/ref', mimeType: 'application/pdf' } }] }, ...request.contents.slice(1)],
      temporary_chat: false,
    });
    await expect(toRpcRequest(request)).rejects.toThrow('upload');
    await expect(toRpcRequest(request, async () => '')).rejects.toThrow('reference ID');
  });

  it('builds strict official Gemini REST v1beta payloads without temporary_chat, normalizes thinkingConfig by model generation, and handles thoughtSignature', async () => {
    const baseReq: GeminiRequest = {
      model: 'gemini-3.1-pro',
      systemInstruction: { parts: [{ text: 'Be helpful.' }] },
      tools: request.tools,
      contents: [
        { role: 'user', parts: [{ text: 'Check docs' }] },
        {
          role: 'model',
          parts: [
            { functionCall: { name: 'lookup', id: 'call_synth_1', args: { q: 'a' } } },
            { functionCall: { name: 'lookup', id: 'call_real_2', args: { q: 'b' } }, thoughtSignature: 'sig_real_2' },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'lookup', id: 'call_synth_1', response: { output: 'r1' } } },
            { functionResponse: { name: 'lookup', id: 'call_real_2', response: { output: 'r2' } } },
          ],
        },
      ],
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } },
    };

    const g3 = await toOfficialGeminiRequest(baseReq);
    expect('temporary_chat' in g3).toBe(false);
    expect(g3.generationConfig).toEqual({ thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } });
    // Function call/response IDs stripped; missing first signature receives Google's official bypass; real signature preserved.
    expect(g3.contents).toEqual([
      { role: 'user', parts: [{ text: 'Check docs' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'lookup', args: { q: 'a' } }, thoughtSignature: SKIP_THOUGHT_SIGNATURE },
          { functionCall: { name: 'lookup', args: { q: 'b' } }, thoughtSignature: 'sig_real_2' },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'lookup', response: { output: 'r1' } } },
          { functionResponse: { name: 'lookup', response: { output: 'r2' } } },
        ],
      },
    ]);

    // Gemini 3 Flash thinking=off -> minimal; Gemini 3 Pro thinking=off -> low.
    expect((await toOfficialGeminiRequest({
      ...baseReq,
      model: 'gemini-3-flash',
      generationConfig: { thinkingConfig: { includeThoughts: false } },
    })).generationConfig).toEqual({ thinkingConfig: { includeThoughts: false, thinkingLevel: 'minimal' } });
    expect((await toOfficialGeminiRequest({
      ...baseReq,
      model: 'gemini-3-pro',
      generationConfig: { thinkingConfig: { includeThoughts: false } },
    })).generationConfig).toEqual({ thinkingConfig: { includeThoughts: false, thinkingLevel: 'low' } });

    // Gemini 2.5 Pro maps thinkingLevel -> thinkingBudget, and NEVER sends thinkingBudget: 0 when off.
    expect((await toOfficialGeminiRequest({
      ...baseReq,
      model: 'gemini-2.5-pro',
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'medium' } },
    })).generationConfig).toEqual({ thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 } });
    expect((await toOfficialGeminiRequest({
      ...baseReq,
      model: 'gemini-2.5-pro',
      generationConfig: { thinkingConfig: { includeThoughts: false } },
    })).generationConfig).toEqual({ thinkingConfig: { includeThoughts: false } });

    // Gemini 2.5 Flash thinking=off uses thinkingBudget: 0.
    expect((await toOfficialGeminiRequest({
      ...baseReq,
      model: 'gemini-2.5-flash',
      generationConfig: { thinkingConfig: { includeThoughts: false } },
    })).generationConfig).toEqual({ thinkingConfig: { thinkingBudget: 0 } });

    // Legacy non-thinking Gemini 2.0 Flash strips thinkingConfig and does not attach thoughtSignature fallback.
    const g20 = await toOfficialGeminiRequest({
      ...baseReq,
      model: 'gemini-2.0-flash',
      contents: [
        { role: 'user', parts: [{ text: 'hi' }] },
        { role: 'model', parts: [{ functionCall: { name: 'lookup', id: 'c1', args: { q: 'x' } } }] },
      ],
      generationConfig: { temperature: 0.5, thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } },
    });
    expect(g20.generationConfig).toEqual({ temperature: 0.5 });
    expect((g20.contents as Array<{ parts: unknown[] }>)[1].parts).toEqual([
      { functionCall: { name: 'lookup', args: { q: 'x' } } },
    ]);
  });

  it('encodes RobinService StreamGenerate query payload and decodes modelResponses', async () => {
    const simple: GeminiRequest = { model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'What is 9*7?' }] }] };
    expect(await toRobinRequest(simple)).toEqual({ query: { text: 'What is 9*7?' } });

    const withTools = await toRobinRequest(request, async () => 'att-1');
    expect(withTools.query.text).toContain('<system_instruction>');
    expect(withTools.query.text).toContain('<available_tools>');
    expect(withTools.query.text).toContain('<tool_protocol>');
    expect(withTools.query.text).toContain('<tool_call>');
    expect(withTools.query.text).toContain('[Caller Tool Result]');
    expect(withTools.query.attachments).toEqual([{ id: 'att-1', mimeType: 'application/pdf' }]);

    const event = decodeGatewayEvent({
      conversationId: 'c_1234567890abcdef',
      modelResponses: [{
        responseId: 'rc_abc',
        modelAttributionName: '3.5 Flash-Lite',
        textResponse: { text: '63' },
      }],
    });
    expect(event).toMatchObject({
      conversationId: 'c_1234567890abcdef',
      responseId: 'rc_abc',
      modelVersion: '3.5 Flash-Lite',
      finishReason: 'STOP',
      parts: [{ text: '63' }],
    });
  });
});

describe('streamed tool calls', () => {
  it('emits text immediately and parses tags split at every character', () => {
    const parser = new ToolCallStream();
    const args = { code: 'line 1\n```js\nconst x = "literal </tool_call>";\n```', nested: [{ slash: '\\', quote: '"', object: { a: true } }] };
    const call = { name: 'run', args };
    expect(parser.feed('ordinary <to')).toEqual([{ text: 'ordinary ' }]);
    const parts = Array.from(`ol_call>\n${JSON.stringify(call, null, 2)}\n</tool_call>tail`).flatMap(char => parser.feed(char));
    expect(parts.filter(part => part.functionCall)).toEqual([{ functionCall: call }]);
    expect(parts.flatMap(part => part.text ?? []).join('')).toBe('tail');
    expect(parser.finish()).toEqual([]);
  });

  it('preserves order for multiple calls and text in the same frame', () => {
    const parser = new ToolCallStream();
    const call = '<tool_call>{"name":"x","args":{}}</tool_call>';
    expect(parser.feed(`a${call}b${call}c`)).toEqual([
      { text: 'a' }, { functionCall: { name: 'x', args: {} } }, { text: 'b' },
      { functionCall: { name: 'x', args: {} } }, { text: 'c' },
    ]);
  });

  it('returns invalid or incomplete markup intact without executing it', () => {
    const parser = new ToolCallStream();
    expect(parser.feed('<tool_call>{"name":"x","args":[]}</tool_call>')).toEqual([{ text: '<tool_call>{"name":"x","args":[]}</tool_call>' }]);
    expect(parser.feed('<tool_call>{"name":"x","args":{"a":1</tool_call>')).toEqual([{ text: '<tool_call>{"name":"x","args":{"a":1</tool_call>' }]);
    expect(parser.feed('keep <tool_')).toEqual([{ text: 'keep ' }]);
    expect(parser.finish()).toEqual([{ text: '<tool_' }]);
    expect(parser.feed('<tool_call>{"name":')).toEqual([]);
    expect(parser.finish()).toEqual([{ text: '<tool_call>{"name":' }]);
  });

  it('repairs unescaped LaTeX, hex, invalid \\u escapes, and raw newlines inside closed tool_call JSON strings', () => {
    const parser = new ToolCallStream();

    // Case 1: LaTeX commands with single backslashes (\circ, \Leftrightarrow, \Rightarrow, \sqrt, \usepackage) + valid \n and \u4f60
    const latexRaw = String.raw`<tool_call>{"name":"wechat_send","args":{"text":"第一行\n1. 5^(\circ)C 和 \Leftrightarrow / \Rightarrow / \sqrt{LC} / \usepackage / \u4f60"}}</tool_call>`;
    const latexParts = parser.feed(latexRaw);
    expect(latexParts).toEqual([{
      functionCall: {
        name: 'wechat_send',
        args: {
          text: '第一行\n1. 5^(\\circ)C 和 \\Leftrightarrow / \\Rightarrow / \\sqrt{LC} / \\usepackage / 你',
        },
      },
    }]);

    // Case 2: Hex byte literals (\x02, \xff\xff) + already-escaped \\x03 preserved without double-escaping
    const hexRaw = String.raw`<tool_call>{"name":"wechat_send","args":{"text":"缺 \x02 头或多了 \xff\xff 尾，已转义 \\x03 保持不变"}}</tool_call>`;
    const hexParts = parser.feed(hexRaw);
    expect(hexParts).toEqual([{
      functionCall: {
        name: 'wechat_send',
        args: {
          text: '缺 \\x02 头或多了 \\xff\\xff 尾，已转义 \\x03 保持不变',
        },
      },
    }]);

    // Case 3: Raw unescaped newline inside JSON string value
    const rawNewline = '<tool_call>{"name":"pet_say","args":{"script":"第一行\n第二行"}}</tool_call>';
    expect(parser.feed(rawNewline)).toEqual([{
      functionCall: {
        name: 'pet_say',
        args: { script: '第一行\n第二行' },
      },
    }]);
  });

  it('repairs unescaped ASCII double quotes (even & odd), embedded JSON, code fences, and trailing commas in tool_call payloads', () => {
    const repairs: { name: string; strategy: string }[] = [];
    const run = (raw: string, charByChar = false) => {
      const parser = new ToolCallStream({ onRepair: info => repairs.push(info) });
      const parts = charByChar
        ? Array.from(raw).flatMap(ch => parser.feed(ch))
        : parser.feed(raw);
      parts.push(...parser.finish());
      return { parts, unrecovered: parser.hadUnrecoveredToolMarkup };
    };

    // Real incident regression: unescaped quotes inside inline code (`inputSupport.model: "gemini-4-neon"`)
    const realIncident = '<tool_call>{"name":"wechat_send","id":"call_0_provider_detect","args":{"text":"刚刚调了 `wechat_status`，里面只暴露了模型名（`inputSupport.model: "gemini-4-neon"`），**没有 Provider 名称**。\\n\\n收尾喵~"}}</tool_call>';
    const incidentRes = run(realIncident, true);
    expect(incidentRes.unrecovered).toBe(false);
    expect(incidentRes.parts).toEqual([{
      functionCall: {
        name: 'wechat_send',
        id: 'call_0_provider_detect',
        args: {
          text: '刚刚调了 `wechat_status`，里面只暴露了模型名（`inputSupport.model: "gemini-4-neon"`），**没有 Provider 名称**。\n\n收尾喵~',
        },
      },
    }]);
    expect(repairs.at(-1)).toEqual({ name: 'wechat_send', strategy: 'lenient-json' });

    // Embedded JSON object inside string value (both with trailing text and ending right at `}"}}`)
    const embeddedWithTail = '<tool_call>{"name":"wechat_send","args":{"text":"返回了 {"ok": true, "msg": "done"} 给你"}}</tool_call>';
    expect(run(embeddedWithTail).parts).toEqual([{
      functionCall: { name: 'wechat_send', args: { text: '返回了 {"ok": true, "msg": "done"} 给你' } },
    }]);

    const embeddedAtEnd = '<tool_call>{"name":"wechat_send","args":{"text":"示例：{"a": "1", "b": "2"}"}}</tool_call>';
    expect(run(embeddedAtEnd).parts).toEqual([{
      functionCall: { name: 'wechat_send', args: { text: '示例：{"a": "1", "b": "2"}' } },
    }]);

    // Multi-field args where multiple string values contain unescaped quotes & comma-separated quotes
    const multiField = '<tool_call>{"name":"edit_file","args":{"target":"const a = "1"","replacement":"const a = "2"","note":"他说 "你好"，我说 "ok""}}</tool_call>';
    expect(run(multiField).parts).toEqual([{
      functionCall: {
        name: 'edit_file',
        args: { target: 'const a = "1"', replacement: 'const a = "2"', note: '他说 "你好"，我说 "ok"' },
      },
    }]);

    // Combined unescaped quotes + unescaped LaTeX backslashes + raw newline
    const combined = String.raw`<tool_call>{"name":"wechat_send","args":{"text":"公式 \circ 和模型 "gemini-4-neon"` + '\n第二行"}}</tool_call>';
    expect(run(combined).parts).toEqual([{
      functionCall: { name: 'wechat_send', args: { text: '公式 \\circ 和模型 "gemini-4-neon"\n第二行' } },
    }]);

    // Odd unescaped quote (e.g. inch mark 15") inverts quote parity during feed(), recovered cleanly in finish()
    const oddSingle = '<tool_call>{"name":"wechat_send","args":{"text":"买了个 15" 屏幕，真香"}}</tool_call>';
    const oddSingleRes = run(oddSingle, true);
    expect(oddSingleRes.unrecovered).toBe(false);
    expect(oddSingleRes.parts).toEqual([{
      functionCall: { name: 'wechat_send', args: { text: '买了个 15" 屏幕，真香' } },
    }]);

    // Odd unescaped quote in first call followed by a second call back-to-back
    const oddMulti = '<tool_call>{"name":"wechat_send","args":{"text":"15" 屏幕"}}</tool_call>\n<tool_call>{"name":"end_turn","args":{}}</tool_call>';
    const oddMultiRes = run(oddMulti, true);
    expect(oddMultiRes.unrecovered).toBe(false);
    expect(oddMultiRes.parts.filter(p => p.functionCall)).toEqual([
      { functionCall: { name: 'wechat_send', args: { text: '15" 屏幕' } } },
      { functionCall: { name: 'end_turn', args: {} } },
    ]);

    // Embedded unescaped <tool_call>...</tool_call> + odd quote inside outer message does not split prematurely
    const embeddedTagAndOddQuote = '<tool_call>{"name":"wechat_send","args":{"text":"示例 <tool_call>{"name":"x","args":{}}</tool_call> 还有 15" 屏幕"}}</tool_call>';
    const embeddedTagRes = run(embeddedTagAndOddQuote);
    expect(embeddedTagRes.unrecovered).toBe(false);
    expect(embeddedTagRes.parts).toEqual([{
      functionCall: { name: 'wechat_send', args: { text: '示例 <tool_call>{"name":"x","args":{}}</tool_call> 还有 15" 屏幕' } },
    }]);

    // Call 1 with odd quote + Call 2 genuinely truncated mid-JSON -> flags unrecovered markup for Call 2
    const oddThenTruncated = '<tool_call>{"name":"wechat_send","args":{"text":"15" 屏幕"}}</tool_call><tool_call>{"name":"end_turn","args":{';
    const oddTruncRes = run(oddThenTruncated);
    expect(oddTruncRes.unrecovered).toBe(true);
    expect(oddTruncRes.parts).toEqual([
      { functionCall: { name: 'wechat_send', args: { text: '15" 屏幕' } } },
      { text: '<tool_call>{"name":"end_turn","args":{' },
    ]);

    // Code-fenced JSON, trailing comma, double-encoded arguments string, and zero-arg omitted args
    expect(run('<tool_call>\n```json\n{"name":"wechat_send","args":{"text":"ok",}}\n```\n</tool_call>').parts).toEqual([
      { functionCall: { name: 'wechat_send', args: { text: 'ok' } } },
    ]);
    expect(run('<tool_call>{"name":"wechat_send","arguments":"{\\"text\\":\\"hi\\"}"}</tool_call>').parts).toEqual([
      { functionCall: { name: 'wechat_send', args: { text: 'hi' } } },
    ]);
    // Stringified arguments requiring inner repair propagate their worst repair strategy
    const innerLenientBefore = repairs.length;
    expect(run('<tool_call>{"name":"wechat_send","arguments":"{\\"text\\":\\"hi\\",}"}</tool_call>').parts).toEqual([
      { functionCall: { name: 'wechat_send', args: { text: 'hi' } } },
    ]);
    expect(repairs.slice(innerLenientBefore)).toEqual([{ name: 'wechat_send', strategy: 'lenient-json' }]);
    const innerEscapeBefore = repairs.length;
    expect(run(String.raw`<tool_call>{"name":"wechat_send","arguments":"{\"text\":\"5^(\\\\circ)C\"}"}</tool_call>`).parts).toEqual([
      { functionCall: { name: 'wechat_send', args: { text: '5^(\\circ)C' } } },
    ]);
    expect(repairs.slice(innerEscapeBefore)).toEqual([]);
    const innerEscapeAfterValid = repairs.length;
    expect(run(String.raw`<tool_call>{"name":"wechat_send","arguments":"{\"text\":\"5^(\\circ)C\"}"}</tool_call>`).parts).toEqual([
      { functionCall: { name: 'wechat_send', args: { text: '5^(\\circ)C' } } },
    ]);
    expect(repairs.slice(innerEscapeAfterValid)).toEqual([{ name: 'wechat_send', strategy: 'escape-repair' }]);
    expect(run('<tool_call>{"name":"end_turn"}</tool_call>').parts).toEqual([
      { functionCall: { name: 'end_turn', args: {} } },
    ]);

    // Safety: truncated/invalid calls and pathological backtracking inputs stay bounded & safe
    const truncated = run('<tool_call>{"name":"wechat_send","args":{"text":"说到一半');
    expect(truncated.unrecovered).toBe(true);
    expect(truncated.parts.filter(p => p.functionCall)).toEqual([]);

    const startMs = Date.now();
    const pathological = `<tool_call>{"name":"x","args":{"a":"${'", "k":"v'.repeat(80)}}</tool_call>`;
    const pathRes = run(pathological);
    expect(Date.now() - startMs).toBeLessThan(200);
    expect(pathRes.parts.filter(p => p.functionCall)).toEqual([]);
  });

  it('unwraps Robin server-side Markdown auto-links while preserving intentional links and images', () => {
    expect(unwrapRobinAutoLinks(
      '<tool_call>{"name":"workspace_run","args":{"command":"bash","args":["-lc","curl -s -m 6 [http://127.0.0.1:7788/health](http://127.0.0.1:7788/health) && echo [www.google.com](https://www.google.com)"]}}</tool_call>',
    )).toBe(
      '<tool_call>{"name":"workspace_run","args":{"command":"bash","args":["-lc","curl -s -m 6 http://127.0.0.1:7788/health && echo www.google.com"]}}</tool_call>',
    );
    expect(unwrapRobinAutoLinks(
      'See [https://en.wikipedia.org/wiki/Foo_(bar)](https://en.wikipedia.org/wiki/Foo_(bar)), [www.example.com](http://www.example.com/), and [a@b.com](mailto:a@b.com).',
    )).toBe(
      'See https://en.wikipedia.org/wiki/Foo_(bar), www.example.com, and a@b.com.',
    );
    // Intentional Markdown links with distinct labels, different targets, and images remain intact.
    const intentional = 'Read [Docs](https://example.com), [https://a.com](https://b.com), and ![https://a.com/x.png](https://a.com/x.png).';
    expect(unwrapRobinAutoLinks(intentional)).toBe(intentional);
  });

  it('accepts arguments alias in tool_call JSON and truncates Robin hallucinated follow-up turns & echoed stop cues', async () => {
    const run = (raw: string) => {
      const parser = new ToolCallStream();
      const filter = new RobinPartFilter();
      const parts = [];
      for (const ch of raw) parts.push(...filter.feed(parser.feed(ch)));
      parts.push(...filter.feed(parser.finish()), ...filter.finish());
      return parts;
    };

    // Hallucinated [User N] continuation truncates both fake prose and hallucinated next-turn tool calls.
    const leaked1 = '<tool_call>{"name":"pet_say","args":{"script":"好嘞~"}}</tool_call>\n\n\n[User 0003]\n好嘞~那俺就乖乖守着你！\n<tool_call>{"name":"end_turn","arguments":{}}</tool_call>';
    expect(run(leaked1)).toEqual([
      { functionCall: { name: 'pet_say', args: { script: '好嘞~' } } },
    ]);

    // Echoed protocol stop slogan (doubled) + hallucinated second turn after read_file.
    const round3Leak = [
      '<tool_call>{"name":"read_file","id":"call_0_read_img","args":{"path":"a.jpg"}}</tool_call>',
      'STOP immediately and wait for the caller to return the real tool results. STOP immediately and wait for the caller to return the real tool results.',
      '<tool_call>{"name":"wechat_send","id":"call_0_wx_img","args":{"text":"看不见"}}</tool_call>',
      '<tool_call>{"name":"pet_say","id":"call_1_pet_img","args":{"script":"看不见"}}</tool_call>',
      '<tool_call>{"name":"end_turn","id":"call_2_end","args":{}}</tool_call>',
    ].join('\n');
    expect(run(round3Leak)).toEqual([
      { functionCall: { name: 'read_file', id: 'call_0_read_img', args: { path: 'a.jpg' } } },
    ]);

    // Hallucinated Turn 2 signaled purely by call_0_ ordinal reset with no text marker between calls.
    const resetOrdinal = '<tool_call>{"name":"read_file","id":"call_0_a","args":{"path":"a.txt"}}</tool_call>\n<tool_call>{"name":"wechat_send","id":"call_0_b","args":{"text":"hi"}}</tool_call>';
    expect(run(resetOrdinal)).toEqual([
      { functionCall: { name: 'read_file', id: 'call_0_a', args: { path: 'a.txt' } } },
    ]);

    // Legitimate parallel calls in the same turn with monotonic call ordinals are all preserved.
    const validParallel = [
      '<tool_call>{"name":"wechat_send","id":"call_0_wx","args":{"text":"路上小心"}}</tool_call>',
      '<tool_call>{"name":"pet_say","id":"call_1_pet","args":{"script":"路上小心"}}</tool_call>',
      '<tool_call>{"name":"end_turn","id":"call_2_end","arguments":{}}</tool_call>',
    ].join('\n');
    expect(run(validParallel)).toEqual([
      { functionCall: { name: 'wechat_send', id: 'call_0_wx', args: { text: '路上小心' } } },
      { functionCall: { name: 'pet_say', id: 'call_1_pet', args: { script: '路上小心' } } },
      { functionCall: { name: 'end_turn', id: 'call_2_end', args: {} } },
    ]);

    const normalProse = run('你好！这是一段正常回复，没有工具调用。');
    expect(normalProse.map(p => p.text).join('')).toBe('你好！这是一段正常回复，没有工具调用。');

    // Legitimate English sentence starting with "Stop immediately" is not falsely stripped.
    const normalStop = run('Stop immediately if you smell smoke and call 911.');
    expect(normalStop.map(p => p.text).join('')).toBe('Stop immediately if you smell smoke and call 911.');

    const proseBeforeCall = run('我帮你查一下\n<tool_call>{"name":"search","args":{"q":"hi"}}</tool_call>\n\n');
    expect(proseBeforeCall.filter(p => p.functionCall)).toEqual([{ functionCall: { name: 'search', args: { q: 'hi' } } }]);
    expect(proseBeforeCall.filter(p => p.text).map(p => p.text).join('')).toBe('我帮你查一下');

    // Historical leaked protocol stop echoes are stripped before replaying history back to Robin.
    const replayed = await toRobinRequest({
      model: 'gemini-4-neon',
      tools: [{ functionDeclarations: [{ name: 'end_turn', parametersJsonSchema: { type: 'object' } }] }],
      contents: [
        { role: 'user', parts: [{ text: 'hello' }] },
        {
          role: 'model',
          parts: [
            { text: 'STOP immediately and wait for the caller to return the real tool results. STOP immediately and wait for the caller to return the real tool results.' },
            { functionCall: { name: 'end_turn', id: 'call_0_end', args: {} } },
          ],
        },
        { role: 'user', parts: [{ text: 'next' }] },
      ],
    });
    expect(replayed.query.text).not.toContain('STOP immediately');
  });

  it('strips historical thought traces from Robin plain-text replays while preserving replies and tool calls', async () => {
    const req: GeminiRequest = {
      model: 'gemini-4-hydrogen',
      contents: [
        { role: 'user', parts: [{ text: 'First question' }] },
        {
          role: 'model',
          parts: [
            { text: 'Long private chain of thought that should not be re-sent', thought: true },
            { text: 'Short final answer' },
          ],
        },
        { role: 'user', parts: [{ text: 'Tool step' }] },
        {
          role: 'model',
          parts: [{ text: 'Thought-only step with no visible text', thought: true }],
        },
        {
          role: 'model',
          parts: [
            { text: 'Secret planning before tool call', thought: true },
            { functionCall: { name: 'lookup', id: 'c1', args: { q: 'hi' } } },
          ],
        },
        { role: 'user', parts: [{ text: 'Latest question' }] },
      ],
    };
    const robin = await toRobinRequest(req);
    expect(robin.query.text).not.toContain('<thought>');
    expect(robin.query.text).not.toContain('Long private chain of thought');
    expect(robin.query.text).not.toContain('Thought-only step');
    expect(robin.query.text).not.toContain('Secret planning');
    expect(robin.query.text).toContain('Short final answer');
    expect(robin.query.text).toContain('<tool_call>{"name":"lookup","id":"c1","args":{"q":"hi"}}</tool_call>');
    expect(robin.query.text).toContain('Latest question');
    // Thought-only model turn does not leave an empty [Assistant] header.
    expect(robin.query.text).not.toMatch(/\[Assistant\]\s*\n\s*\[Assistant\]/);

    // Native Gemini REST & generic RPC adapters remain unaffected.
    const nativeBody = await toGeminiRequest(req) as { contents: GeminiRequest['contents'] };
    expect(nativeBody.contents[1].parts[0]).toEqual({ text: 'Long private chain of thought that should not be re-sent', thought: true });
    const rpcBody = await toRpcRequest(req);
    expect(rpcBody.script.turns[1].parts[0]).toEqual({ type: 'text', text: 'Long private chain of thought that should not be re-sent', thought: true });
  });

  it('losslessly prunes JSON Schema boilerplate in Robin tool declarations without dropping semantics or parameter names', async () => {
    const req: GeminiRequest = {
      model: 'gemini-4-hydrogen',
      tools: [{
        functionDeclarations: [
          {
            name: 'pet_say',
            description: 'Speak aloud',
            parametersJsonSchema: {
              $schema: 'http://json-schema.org/draft-07/schema#',
              $id: 'pet_say_schema',
              $comment: 'auto generated',
              title: 'pet_say',
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string', title: 'title', description: 'Dialog heading' },
                mood: { type: 'string', enum: ['happy', 'calm'], description: '   ' },
                extra: { type: 'object', additionalProperties: { type: 'string', $comment: 'val' } },
                tags: { type: 'array', items: { type: 'string', additionalProperties: false } },
                fallbackLabel: { type: 'string', title: 'Display label when no description' },
              },
              required: ['title'],
            },
          },
          {
            name: 'end_turn',
            description: '   ',
            parametersJsonSchema: {
              $schema: 'http://json-schema.org/draft-07/schema#',
              type: 'object',
              properties: {},
              required: [],
              additionalProperties: false,
            },
          },
        ],
      }],
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    };

    const robin = await toRobinRequest(req);
    const match = /<available_tools>\n([\s\S]*?)\n<\/available_tools>/.exec(robin.query.text);
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![1]) as unknown[];
    expect(parsed).toEqual([
      {
        name: 'pet_say',
        description: 'Speak aloud',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Dialog heading' },
            mood: { type: 'string', enum: ['happy', 'calm'] },
            extra: { type: 'object', additionalProperties: { type: 'string' } },
            tags: { type: 'array', items: { type: 'string' } },
            fallbackLabel: { type: 'string', title: 'Display label when no description' },
          },
          required: ['title'],
        },
      },
      {
        name: 'end_turn',
        parameters: { type: 'object' },
      },
    ]);
  });

  it('escapes standalone sheet words losslessly in JSON and neutralizes/restores them in Robin plain text', async () => {
    const rawSheetRe = /(?<![A-Za-z0-9_])sheet(?![A-Za-z0-9_])/i;

    // 1) JSON Unicode escaping preserves exact JSON semantics while removing raw standalone `sheet`.
    const sample = {
      sheet: 'Sheet1',
      Sheet: 'SHEET',
      mixed: 'sHeEt',
      winPath: 'C:\\docs\\sheet.xlsx',
      hyphen: 'sheet-2',
      cjk: '仅电子表格可指定sheet名',
      safe: ['sheets', 'worksheet', 'spreadsheet', 'sheet1', 'my_sheet'],
    };
    const escapedJson = escapeRobinJsonPoison(JSON.stringify(sample));
    expect(rawSheetRe.test(escapedJson)).toBe(false);
    expect(escapedJson).toContain('"\\u0073heet":"Sheet1"');
    expect(escapedJson).toContain('"\\u0053heet":"\\u0053HEET"');
    expect(escapedJson).toContain('"\\u0073HeEt"');
    expect(escapedJson).toContain('C:\\\\docs\\\\\\u0073heet.xlsx');
    expect(escapedJson).toContain('"sheets","worksheet","spreadsheet","sheet1","my_sheet"');
    expect(JSON.parse(escapedJson)).toEqual(sample);

    // 2) Plain-text ZWSP sanitization & round-trip restoration (including mid-word partial hold).
    const plain = 'Read Excel sheet, Sheet, SHEET, C:\\a\\sheet.xlsx, 表格sheet名, sheets, worksheet, my_sheet';
    const guarded = sanitizeRobinPlainTextPoison(plain);
    expect(rawSheetRe.test(guarded)).toBe(false);
    expect(guarded).toContain('s\u200Bheet');
    expect(guarded).toContain('S\u200Bheet');
    expect(guarded).toContain('S\u200BHEET');
    expect(guarded).toContain('sheets, worksheet, my_sheet');
    expect(restoreRobinPlainTextPoison(guarded)).toBe(plain);
    expect(restoreRobinPlainTextPoison('keep\u200Bunrelated and s\u200Bheet')).toBe('keep\u200Bunrelated and sheet');
    expect(restoreRobinPlainTextPoison('opening s\u200B', { holdTrailingPartial: true })).toBe('opening ');
    expect(restoreRobinPlainTextPoison('opening s\u200Bhee', { holdTrailingPartial: true })).toBe('opening ');
    expect(restoreRobinPlainTextPoison('opening s\u200Bheet', { holdTrailingPartial: true })).toBe('opening sheet');
    expect(restoreRobinPlainTextPoison('opening s\u200Bfoo', { holdTrailingPartial: true })).toBe('opening s\u200Bfoo');

    // 3) Full Robin request: JSON layer (\u0073heet) for tools/calls/results, ZWSP layer for system/user/assistant/xlsx MIME.
    const robinReq: GeminiRequest = {
      model: 'gemini-4-neon',
      systemInstruction: { parts: [{ text: 'Inspect any Excel sheet when asked.' }] },
      tools: [{
        functionDeclarations: [{
          name: 'office_read',
          description: 'Read a workbook sheet or sheets.',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              sheet: { type: 'string', description: 'Optional sheet name.' },
            },
          },
        }],
      }],
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'Check this sheet please.' },
            {
              fileData: {
                fileUri: 'blob-xlsx-1',
                mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              },
            },
          ],
        },
        {
          role: 'model',
          parts: [
            { text: 'Reading the Sheet now.' },
            { functionCall: { name: 'office_read', id: 'c1', args: { path: 'a/sheet.xlsx', sheet: 'Sheet' } } },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'office_read', id: 'c1', response: { error: '只有电子表格可指定 sheet' } } },
            { text: 'Try the other SHEET.' },
          ],
        },
      ],
    };
    const serialized = await toRobinRequest(robinReq);
    expect(rawSheetRe.test(serialized.query.text)).toBe(false);
    const toolsJson = /<available_tools>\n([\s\S]*?)\n<\/available_tools>/.exec(serialized.query.text)?.[1];
    expect(toolsJson).toBeTruthy();
    expect(toolsJson).toContain('"\\u0073heet"');
    const parsedTools = JSON.parse(toolsJson!) as { parameters: { properties: Record<string, unknown> } }[];
    expect(parsedTools[0].parameters.properties).toHaveProperty('sheet');
    expect(serialized.query.text).toContain('spreadsheetml.s\u200Bheet');

    // 4) Incremental Robin continuation delta is also guarded.
    const cont = await toRobinContinuationRequest({
      model: 'gemini-4-neon',
      contents: robinReq.contents.slice(-1),
    }, undefined, true, { hasTools: true });
    expect(rawSheetRe.test(cont.query.text)).toBe(false);
    expect(cont.query.text).toContain('\\u0073heet');
    expect(cont.query.text).toContain('S\u200BHEET');

    // 5) Bare single-turn chat (no system, no tools) and non-Robin protocols remain verbatim.
    const bare = await toRobinRequest({
      model: 'gemini-4-neon',
      contents: [{ role: 'user', parts: [{ text: 'Plain sheet chat' }] }],
    });
    expect(bare.query.text).toBe('Plain sheet chat');
    const rpc = await toRpcRequest(robinReq);
    expect(JSON.stringify(rpc)).toContain('"sheet"');
    const official = await toOfficialGeminiRequest(robinReq);
    expect(JSON.stringify(official)).toContain('"sheet"');
  });

  it('anchors ASCII pipe | in ROBIN_TOOL_PROTOCOL to prevent LaTeX \\vert{} escapes', async () => {
    const serialized = await toRobinRequest({
      model: 'gemini-4-neon',
      tools: [{ functionDeclarations: [{ name: 'run_cmd', parametersJsonSchema: { type: 'object' } }] }],
      contents: [{ role: 'user', parts: [{ text: 'list files' }] }],
    });
    expect(serialized.query.text).toContain('write ASCII pipe | directly, never LaTeX \\vert{}');
  });
});
