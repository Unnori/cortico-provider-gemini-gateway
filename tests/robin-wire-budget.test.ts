import * as http2 from 'node:http2';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { describe, expect, it } from 'vitest';
import type { Http2Connector } from '../src/http.ts';
import { nullLogger } from 'cortico/core/util.ts';
import provider from '../src/index.ts';
import { configuration } from '../src/options.ts';
import {
  DEFAULT_MAX_WIRE_BYTES,
  MAX_ROBIN_MAX_WIRE_BYTES,
  MIN_ROBIN_MAX_WIRE_BYTES,
  ROBIN_GRPC_PROCESS_QUERY,
  frameGrpcMessage,
  lengthDelimited,
  streamRobinGrpc,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';

function encodeTextFrame(text: string, completed = false): Buffer {
  const modelParts = [lengthDelimited(2, stringField(1, text))];
  const clientParts = [
    lengthDelimited(1, Buffer.concat(modelParts)),
    ...(completed ? [varintField(9, 1)] : []),
  ];
  return frameGrpcMessage(lengthDelimited(1003, lengthDelimited(1, Buffer.concat(clientParts))));
}

describe('Robin cumulative wire budget hardening (W-299 P1.5 / W-306)', () => {
  it('defaults DEFAULT_MAX_WIRE_BYTES to 128 MiB and validates robinMaxWireBytes bounds (16~512 MiB)', () => {
    expect(DEFAULT_MAX_WIRE_BYTES).toBe(128 * 1024 * 1024);
    expect(MIN_ROBIN_MAX_WIRE_BYTES).toBe(16 * 1024 * 1024);
    expect(MAX_ROBIN_MAX_WIRE_BYTES).toBe(512 * 1024 * 1024);

    const baseEntry: LLMProviderEntry = {
      kind: 'gemini-gateway',
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      options: { protocol: 'robin' },
    };
    expect(configuration({
      ...baseEntry,
      options: { protocol: 'robin', robinMaxWireBytes: 256 * 1024 * 1024 },
    }).robinMaxWireBytes).toBe(256 * 1024 * 1024);

    expect(() => configuration({
      ...baseEntry,
      options: { protocol: 'robin', robinMaxWireBytes: MIN_ROBIN_MAX_WIRE_BYTES - 1 },
    })).toThrow(/robinMaxWireBytes/);

    expect(() => configuration({
      ...baseEntry,
      options: { protocol: 'robin', robinMaxWireBytes: MAX_ROBIN_MAX_WIRE_BYTES + 1 },
    })).toThrow(/robinMaxWireBytes/);
  });

  it('survives >32 MiB cumulative Robin frames under default 128 MiB budget', async () => {
    const openStreams = new Set<http2.ServerHttp2Stream>();
    const server = http2.createServer();
    const framePayload = encodeTextFrame('A'.repeat(1024 * 1024));
    const finalFrame = encodeTextFrame('A'.repeat(1024 * 1024) + '-done', true);

    server.on('stream', stream => {
      openStreams.add(stream);
      stream.on('close', () => openStreams.delete(stream));
      stream.on('data', () => {});
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        // Send 34 frames (~34 MiB total > old 32 MiB hard cap, well within 128 MiB default).
        let sent = 0;
        const pump = () => {
          while (sent < 34) {
            if (stream.destroyed) return;
            sent += 1;
            const ok = stream.write(sent === 34 ? finalFrame : framePayload);
            if (!ok) {
              stream.once('drain', pump);
              return;
            }
          }
          stream.end();
        };
        pump();
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${address.port}`);

    try {
      let count = 0;
      let lastText = '';
      for await (const frame of streamRobinGrpc({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        path: ROBIN_GRPC_PROCESS_QUERY,
        headers: new Headers(),
        userText: 'long cumulative thinking',
        model: 'gemini-4-carbon',
        completedGraceMs: 50,
        connectHttp2,
      })) {
        count += 1;
        if (frame.text) lastText = frame.text;
      }
      expect(count).toBe(34);
      expect(lastText.endsWith('-done')).toBe(true);
    } finally {
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('reports received and limit byte counts in 502 error when maxWireBytes is exceeded', async () => {
    const openStreams = new Set<http2.ServerHttp2Stream>();
    const server = http2.createServer();
    const bigFrame = encodeTextFrame('B'.repeat(4096));

    server.on('stream', stream => {
      openStreams.add(stream);
      stream.on('close', () => openStreams.delete(stream));
      stream.on('data', () => {});
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        stream.write(bigFrame);
        stream.write(bigFrame);
        stream.end();
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const connectHttp2: Http2Connector = async () => http2.connect(`http://127.0.0.1:${address.port}`);

    try {
      await expect(async () => {
        for await (const _ of streamRobinGrpc({
          baseUrl: 'https://robinfrontend-pa.googleapis.com',
          path: ROBIN_GRPC_PROCESS_QUERY,
          headers: new Headers(),
          userText: 'budget check',
          model: 'gemini-4-carbon',
          maxWireBytes: 5000,
          connectHttp2,
        })) {
          // consume
        }
      }).rejects.toThrow(/Robin gRPC response exceeded size budget \(received=\d+ bytes, limit=5000 bytes\)/);
    } finally {
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('hot-reloads robinMaxWireBytes and robinStreamTimeoutMs via provider.create currentEntry()', async () => {
    const openStreams = new Set<http2.ServerHttp2Stream>();
    let observedGrpcTimeout = '';
    const server = http2.createServer();
    server.on('stream', (stream, headers) => {
      openStreams.add(stream);
      stream.on('close', () => openStreams.delete(stream));
      observedGrpcTimeout = String(headers['grpc-timeout'] ?? '');
      stream.on('data', () => {});
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        stream.write(encodeTextFrame('hot-reloaded ok', true));
        stream.end();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    let liveEntry: LLMProviderEntry = {
      kind: 'gemini-gateway',
      baseUrl: `http://127.0.0.1:${port}`,
      options: {
        protocol: 'robin',
        authMode: 'api-key',
        generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
        robinStreamTimeoutMs: 60_000,
      },
    };
    try {
      const inst = provider.create('gemini-gateway', liveEntry, {
        stateDir: '/tmp',
        secret: () => '',
        readBlob: () => null,
        keepThinking: () => false,
        currentEntry: () => liveEntry,
        log: nullLogger(),
      });
      await inst.client.respond({
        model: 'gemini-4-neon',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }] }],
      }, { origin: { instance: 'gw', module: 'gemini-gateway', model: 'gemini-4-neon', compatibilityDomain: 'test' } });
      expect(observedGrpcTimeout).toBe('120000m'); // 60_000 + 60_000 soft-extension headroom

      // Mutate liveEntry without recreating provider instance
      liveEntry = {
        ...liveEntry,
        options: { ...liveEntry.options, robinStreamTimeoutMs: 210_000, robinMaxWireBytes: 64 * 1024 * 1024 },
      };
      await inst.client.respond({
        model: 'gemini-4-neon',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second' }] }],
      }, { origin: { instance: 'gw', module: 'gemini-gateway', model: 'gemini-4-neon', compatibilityDomain: 'test' } });
      expect(observedGrpcTimeout).toBe('270000m'); // 210_000 + 60_000 dynamically picked up!
    } finally {
      for (const s of openStreams) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
