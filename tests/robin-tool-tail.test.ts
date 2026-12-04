import http2 from 'node:http2';
import { expect, it } from 'vitest';
import { GatewayClient, type GatewayAttempt } from '../src/client.ts';
import { frameGrpcMessage, lengthDelimited, ROBIN_GRPC_PROCESS_QUERY, stringField, varintField } from '../src/robin-grpc.ts';
import { classifyRobinTail } from '../src/robin-idle-shadow.ts';
import type { GeminiPart } from '../src/shim.ts';

const repaired = String.raw`<tool_call>{"name":"lookup","args":{"q":"\circ"}}</tool_call>`;
const invalid = '<tool_call>{"name":"lookup","args":1}</tool_call>';

it('uses the streaming parser to recognize the last closed Robin tool', () => {
  expect(classifyRobinTail(repaired)).toBe('tool');
  expect(classifyRobinTail(repaired.replace('lookup', 'end_turn'))).toBe('end_turn');
  expect(classifyRobinTail(invalid)).toBeUndefined();
  expect(classifyRobinTail('<tool_call>{"name":"lookup","args":{"q":"<tool_call>"}}</tool_call>')).toBe('tool');
  // The inner marker belongs to an unfinished outer argument.
  expect(classifyRobinTail('<tool_call>{"name":"lookup","args":{"q":"<tool_call>{"name":"end_turn"}</tool_call>')).toBeUndefined();
  expect(classifyRobinTail(repaired + ' more')).toBe('text');
  expect(classifyRobinTail(repaired + '<tool_ca')).toBe('open_tool');
});

function frame(text: string, completed = false) {
  const body = lengthDelimited(1, lengthDelimited(2, stringField(1, text)));
  return frameGrpcMessage(lengthDelimited(1003, lengthDelimited(1, Buffer.concat([
    body, varintField(9, completed ? 1 : 0), stringField(30, 'Used 4 Neon model'),
  ]))));
}

it.each(['repaired', 'invalid', 'prose'] as const)('selects the correct idle window for %s on HTTP/2', async kind => {
  const server = http2.createServer();
  const first = kind === 'invalid' ? invalid : kind === 'prose' ? repaired + 'early ' : repaired;
  server.on('stream', stream => {
    stream.resume();
    stream.on('end', () => {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
      stream.write(frame(first));
      // Supply a real completion well after the configured tool window.
      const timer = setTimeout(() => stream.end(frame(first + (kind === 'invalid' ? repaired : 'late'), true)), 350);
      stream.on('close', () => clearTimeout(timer));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = new GatewayClient({
      baseUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
      protocol: 'robin', generationEndpoint: ROBIN_GRPC_PROCESS_QUERY, strictModelRouting: true,
      acceptRoutedOutput: true, robinToolIdleTimeoutMs: 40, auth: { accessToken: async () => 'test' },
    });
    const attempts: GatewayAttempt[] = [], parts: GeminiPart[] = [];
    for await (const chunk of client.stream({ model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: 'test' }] }] },
      { onAttempt: attempt => attempts.push(attempt) })) {
      parts.push(...(chunk.candidates?.[0]?.content?.parts ?? []));
    }
    expect(attempts).toHaveLength(1);
    expect(attempts[0].robinRouting?.streamEnd).toBe(kind === 'repaired' ? 'idle' : 'upstream');
    expect(parts.flatMap(p => p.functionCall ? [p.functionCall] : [])).toEqual([{ name: 'lookup', args: { q: '\\circ' } }]);
    expect(parts.map(p => p.text ?? '').join('')).toBe(kind === 'prose' ? 'early late' : '');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
