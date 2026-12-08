import * as http2 from 'node:http2';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { describe, expect, it } from 'vitest';
import type { Http2Connector } from '../src/http.ts';
import { configuration } from '../src/options.ts';
import {
  frameGrpcMessage,
  lengthDelimited,
  ROBIN_GRPC_PROCESS_QUERY,
  streamRobinGrpc,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';
import {
  DEFAULT_ROBIN_STREAM_TIMEOUT_MS,
  EXTENDED_ROBIN_STREAM_TIMEOUT_MS,
  ROBIN_LARGE_CONTEXT_BYTES,
  resolveRobinStreamTimeouts,
} from '../src/robin-stream-helpers.ts';

function encodeTextFrame(text: string, completed = false): Buffer {
  const modelParts = [lengthDelimited(2, stringField(1, text))];
  const clientParts = [
    lengthDelimited(1, Buffer.concat(modelParts)),
    ...(completed ? [varintField(9, 1)] : []),
  ];
  return frameGrpcMessage(lengthDelimited(1003, lengthDelimited(1, Buffer.concat(clientParts))));
}

describe('Robin stream total timeout and open-<tool_call> soft extension (P1-2)', () => {
  it('validates robinStreamTimeoutMs bounds in configuration()', () => {
    const baseEntry: LLMProviderEntry = {
      kind: 'gemini-gateway',
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      options: { protocol: 'robin' },
    };
    expect(configuration({ ...baseEntry, options: { protocol: 'robin', robinStreamTimeoutMs: 240_000 } }).robinStreamTimeoutMs)
      .toBe(240_000);
    expect(() => configuration({ ...baseEntry, options: { protocol: 'robin', robinStreamTimeoutMs: 10_000 } }))
      .toThrow(/robinStreamTimeoutMs/);
    expect(() => configuration({ ...baseEntry, options: { protocol: 'robin', robinStreamTimeoutMs: 600_000 } }))
      .toThrow(/robinStreamTimeoutMs/);
  });

  it('auto-extends default timeout to 240s for Carbon (mode 8) or large context (>500KB) while honoring explicit override', () => {
    expect(resolveRobinStreamTimeouts({}, { strict: false, acceptRoutedOutput: true, requestedModeCategory: 3, requestTextBytes: 10_000 }).timeoutMs)
      .toBe(DEFAULT_ROBIN_STREAM_TIMEOUT_MS);
    expect(resolveRobinStreamTimeouts({}, { strict: false, acceptRoutedOutput: true, requestedModeCategory: 8, requestTextBytes: 10_000 }).timeoutMs)
      .toBe(EXTENDED_ROBIN_STREAM_TIMEOUT_MS);
    expect(resolveRobinStreamTimeouts({}, { strict: false, acceptRoutedOutput: true, requestedModeCategory: 3, requestTextBytes: ROBIN_LARGE_CONTEXT_BYTES + 1 }).timeoutMs)
      .toBe(EXTENDED_ROBIN_STREAM_TIMEOUT_MS);
    expect(resolveRobinStreamTimeouts({ robinStreamTimeoutMs: 120_000 }, { strict: false, acceptRoutedOutput: true, requestedModeCategory: 8, requestTextBytes: 900_000 }).timeoutMs)
      .toBe(120_000);
  });

  it('soft-extends deadline once while streaming an unclosed <tool_call> near timeout so it completes cleanly', async () => {
    const openStreams = new Set<http2.ServerHttp2Stream>();
    const server = http2.createServer();
    server.on('stream', stream => {
      openStreams.add(stream);
      stream.on('close', () => openStreams.delete(stream));
      stream.on('data', () => {});
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        // At t=120ms (remaining 80ms < 100ms threshold), emit unclosed <tool_call> to trigger one-time +200ms extension.
        setTimeout(() => {
          if (stream.destroyed) return;
          stream.write(encodeTextFrame('<tool_call>{"name":"edit","args":{"text":"part1'));
        }, 120);
        // At t=260ms (past original 200ms deadline, within extended 400ms), close </tool_call> and finish.
        setTimeout(() => {
          if (stream.destroyed) return;
          stream.write(encodeTextFrame('<tool_call>{"name":"edit","args":{"text":"part1"}}</tool_call>', true));
          stream.end();
        }, 260);
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${address.port}`);

    try {
      const frames: string[] = [];
      for await (const frame of streamRobinGrpc({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        path: ROBIN_GRPC_PROCESS_QUERY,
        headers: new Headers(),
        userText: 'hello',
        model: 'gemini-4-carbon',
        timeoutMs: 200,
        openToolDeadlineThresholdMs: 100,
        openToolDeadlineExtensionMs: 200,
        maxTimeoutMs: 400,
        completedGraceMs: 50,
        connectHttp2,
      })) {
        if (frame.text) frames.push(frame.text);
      }
      expect(frames.at(-1)).toBe('<tool_call>{"name":"edit","args":{"text":"part1"}}</tool_call>');
    } finally {
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('clamps effective timeout and grpc-timeout header to maxTimeoutMs when maxTimeoutMs < timeoutMs', async () => {
    let observedGrpcTimeout = '';
    const openStreams = new Set<http2.ServerHttp2Stream>();
    const server = http2.createServer();
    server.on('stream', (stream, headers) => {
      openStreams.add(stream);
      stream.on('close', () => openStreams.delete(stream));
      observedGrpcTimeout = String(headers['grpc-timeout'] ?? '');
      stream.on('data', () => {});
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${address.port}`);

    const t0 = performance.now();
    try {
      await expect(async () => {
        for await (const _ of streamRobinGrpc({
          baseUrl: 'https://robinfrontend-pa.googleapis.com',
          path: ROBIN_GRPC_PROCESS_QUERY,
          headers: new Headers(),
          userText: 'clamp check',
          model: 'gemini-4-carbon',
          timeoutMs: 600,
          maxTimeoutMs: 140,
          connectHttp2,
        })) {
          // wait for deadline
        }
      }).rejects.toMatchObject({ status: 504 });
      const elapsed = performance.now() - t0;
      expect(observedGrpcTimeout).toBe('140m');
      expect(elapsed).toBeLessThan(450);
    } finally {
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
