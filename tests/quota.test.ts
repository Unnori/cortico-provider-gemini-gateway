import http2 from 'node:http2';
import { describe, expect, it, vi } from 'vitest';
import {
  isTransientQuotaTransportError,
  parseQuotaResponse,
  queryGatewayQuota,
  robinPlanName,
} from '../src/quota.ts';
import { GatewayError } from '../src/queue.ts';
import {
  frameGrpcMessage,
  lengthDelimited,
  ROBIN_GRPC_GET_USAGE_INFO,
  stringField,
  varintField,
} from '../src/robin-grpc.ts';

function encodeFloat32Field(fieldNumber: number, value: number): Buffer {
  const key = Buffer.from([(fieldNumber << 3) | 5]);
  const buf = Buffer.alloc(4);
  buf.writeFloatLE(value, 0);
  return Buffer.concat([key, buf]);
}

function encodeUsageInfoResponse(): Buffer {
  const ts1 = Buffer.concat([varintField(1, Math.floor(Date.parse('2026-11-19T12:00:00Z') / 1000)), varintField(2, 0)]);
  const ts2 = Buffer.concat([varintField(1, Math.floor(Date.parse('2026-11-26T00:00:00Z') / 1000)), varintField(2, 0)]);
  const row1 = Buffer.concat([lengthDelimited(1, ts1), encodeFloat32Field(2, 0.25), stringField(3, '5-hour usage')]);
  const row2 = Buffer.concat([lengthDelimited(1, ts2), encodeFloat32Field(2, 0.6), stringField(3, 'Weekly usage')]);
  const group = Buffer.concat([varintField(1, 1), lengthDelimited(2, row1), lengthDelimited(2, row2)]);
  return Buffer.concat([varintField(2, 2), lengthDelimited(3, group)]);
}

describe('gateway quota querying', () => {
  it('parses Robin GetUsageInfo GXU pools, userTier, and overage credits', () => {
    expect(robinPlanName('TIER_PRO')).toBe('Pro');
    expect(robinPlanName('TIER_ULTRA')).toBe('Ultra');
    expect(robinPlanName('TIER_LITE')).toBe('Plus');
    expect(robinPlanName('TIER_BASIC')).toBe('Free');

    const snapshot = parseQuotaResponse({
      userTier: 'TIER1',
      usage: [
        { budgetPoolType: 'GXU_WEEKLY', gxu: { pctUsed: 0.425, windowRefreshesAt: '2026-11-25T00:00:00Z', title: 'Weekly' } },
        { budgetPoolType: 'GXU_FIVE_HOURLY', gxu: { pctUsed: 0.15, windowRefreshesAt: '2026-11-19T08:00:00Z', title: '5-hour' } },
        { budgetPoolType: 'OVERAGE_CREDITS', credits: { creditsRemaining: '120', useOverageAiCredits: true } },
      ],
    }, 'https://robinfrontend-pa.googleapis.com/$rpc/assistant.mobile.robin.RobinService/GetUsageInfo?$alt=json');

    expect(snapshot.supported).toBe(true);
    expect(snapshot.plan).toBe('Pro');
    expect(snapshot.userTier).toBe('TIER1');
    expect(snapshot.creditsRemaining).toBe(120);
    expect(snapshot.useOverageAiCredits).toBe(true);
    expect(snapshot.windows.map(w => ({ id: w.id, usedPercent: w.usedPercent, remainingPercent: w.remainingPercent }))).toEqual([
      { id: 'fiveHour', usedPercent: 15, remainingPercent: 85 },
      { id: 'weekly', usedPercent: 42.5, remainingPercent: 57.5 },
    ]);
  });

  it('retries 401 once with forced token refresh against GetUsageInfo', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({
        userTier: 'TIER_PRO',
        usage: [{ budgetPoolType: 'GXU_FIVE_HOURLY', gxu: { pctUsed: 0.2 } }],
      }));
    const accessToken = vi.fn(async (force?: boolean) => (force ? 'fresh-tok' : 'stale-tok'));
    const snap = await queryGatewayQuota({
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      protocol: 'robin',
      auth: { accessToken },
      fetch,
    });
    expect(snap.plan).toBe('Pro');
    expect(snap.windows[0]?.usedPercent).toBe(20);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[0][0])).toBe('https://robinfrontend-pa.googleapis.com/$rpc/assistant.mobile.robin.RobinService/GetUsageInfo?$alt=json');
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('Authorization')).toBe('Bearer fresh-tok');
    expect(accessToken.mock.calls).toEqual([[false], [true]]);
  });

  it('returns unsupported cleanly for non-Robin protocols without a custom quotaEndpoint', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const snap = await queryGatewayQuota({
      baseUrl: 'http://127.0.0.1:8080',
      protocol: 'gemini',
      fetch,
    });
    expect(snap.supported).toBe(false);
    expect(snap.windows).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('surfaces upstream Google 403 PERMISSION_DENIED reason and scope hint', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      error: {
        code: 403,
        message: 'Permission denied on the service.',
        status: 'PERMISSION_DENIED',
        details: [{ reason: 'ACCESS_DENIED', metadata: { service: 'robinfrontend-pa.googleapis.com' } }],
      },
    }, { status: 403 }));
    await expect(queryGatewayQuota({
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      protocol: 'robin',
      quotaEndpoint: '/$rpc/assistant.mobile.robin.RobinService/GetUsageInfo?$alt=json',
      fetch,
    })).rejects.toThrow(/HTTP 403.*PERMISSION_DENIED.*Scope/);
  });

  it('defaults Robin HTTPS quota queries to gRPC GetUsageInfo when both fetch and connectHttp2 are injected', async () => {
    const seenPaths: string[] = [];
    const server = http2.createServer();
    server.on('stream', (stream, headers) => {
      seenPaths.push(String(headers[':path'] ?? ''));
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(frameGrpcMessage(encodeUsageInfoResponse()));
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    const localPort = addr.port;

    try {
      const unusedFetch = vi.fn<typeof globalThis.fetch>(async () => {
        throw new Error('fetch should not be called when connectHttp2 is provided for Robin HTTPS');
      });
      const snap = await queryGatewayQuota({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        auth: { accessToken: async () => 'fresh-tok' },
        fetch: unusedFetch,
        connectHttp2: (_origin, opts) => {
          const session = http2.connect(`http://127.0.0.1:${localPort}`);
          opts?.signal?.addEventListener('abort', () => {
            try { session.close(); } catch { /* ignore */ }
          }, { once: true });
          return Promise.resolve(session);
        },
      });
      expect(unusedFetch).not.toHaveBeenCalled();
      expect(seenPaths).toEqual([ROBIN_GRPC_GET_USAGE_INFO]);
      expect(snap.plan).toBe('Pro');
      expect(snap.windows.map(w => w.usedPercent)).toEqual([25, 60]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('retries Robin gRPC and REST quota queries once on transient TLS/socket disconnect without force-refreshing token', async () => {
    // 1. Classifier unit checks (positives & negatives).
    expect(isTransientQuotaTransportError(new Error('Client network socket disconnected before secure TLS connection was established'))).toBe(true);
    expect(isTransientQuotaTransportError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransientQuotaTransportError(new GatewayError(502, 'quota', { detail: 'HTTP/2 connection failed: socket hang up' }))).toBe(true);
    expect(isTransientQuotaTransportError(new GatewayError(502, 'quota', { detail: 'Endpoint returned HTTP 502' }))).toBe(false);
    expect(isTransientQuotaTransportError(new GatewayError(500, 'quota', { detail: 'Internal error' }))).toBe(false);
    expect(isTransientQuotaTransportError(new GatewayError(403, 'quota', { detail: 'Permission denied' }))).toBe(false);
    expect(isTransientQuotaTransportError(Object.assign(new Error('Aborted'), { name: 'AbortError' }))).toBe(false);

    // 2. Robin gRPC: first connect fails TLS handshake before secureConnect, second succeeds.
    const server = http2.createServer();
    server.on('stream', (stream) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.write(frameGrpcMessage(encodeUsageInfoResponse()));
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const localPort = (server.address() as { port: number }).port;

    try {
      let connectAttempts = 0;
      const accessToken = vi.fn(async (force?: boolean) => (force ? 'refreshed-tok' : 'cached-tok'));
      const snap = await queryGatewayQuota({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        auth: { accessToken },
        transientRetryDelayMs: 0,
        connectHttp2: (_origin, opts) => {
          connectAttempts += 1;
          if (connectAttempts === 1) {
            return Promise.reject(new Error('Client network socket disconnected before secure TLS connection was established'));
          }
          const session = http2.connect(`http://127.0.0.1:${localPort}`);
          opts?.signal?.addEventListener('abort', () => {
            try { session.close(); } catch { /* ignore */ }
          }, { once: true });
          return Promise.resolve(session);
        },
      });
      expect(connectAttempts).toBe(2);
      expect(accessToken.mock.calls).toEqual([[false], [false]]);
      expect(snap.plan).toBe('Pro');
      expect(snap.windows.map(w => w.usedPercent)).toEqual([25, 60]);

      // Persistent TLS disconnect fails after exactly 1 retry (2 total attempts).
      let persistentAttempts = 0;
      await expect(queryGatewayQuota({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        auth: { accessToken: async () => 'cached-tok' },
        transientRetryDelayMs: 0,
        connectHttp2: () => {
          persistentAttempts += 1;
          return Promise.reject(new Error('Client network socket disconnected before secure TLS connection was established'));
        },
      })).rejects.toThrow(/before secure TLS connection was established/);
      expect(persistentAttempts).toBe(2);

      // 3. REST fetch path also retries once on transient ECONNRESET.
      const fetch = vi.fn<typeof globalThis.fetch>()
        .mockRejectedValueOnce(new TypeError('fetch failed', {
          cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
        }))
        .mockResolvedValueOnce(Response.json({
          userTier: 'TIER_PRO',
          usage: [{ budgetPoolType: 'GXU_FIVE_HOURLY', gxu: { pctUsed: 0.1 } }],
        }));
      const restSnap = await queryGatewayQuota({
        baseUrl: 'https://robinfrontend-pa.googleapis.com',
        protocol: 'robin',
        quotaEndpoint: '/$rpc/assistant.mobile.robin.RobinService/GetUsageInfo?$alt=json',
        transientRetryDelayMs: 0,
        fetch,
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(restSnap.windows[0]?.remainingPercent).toBe(90);

      // 4. Preserves 0.0001% precision in exactUsedPercent while keeping 0.1% usedPercent for UI bars.
      const fineRest = parseQuotaResponse({
        userTier: 'TIER_PRO',
        usage: [
          { budgetPoolType: 'GXU_FIVE_HOURLY', gxu: { pctUsed: 0.000272 } },
          { budgetPoolType: 'GXU_WEEKLY', gxu: { pctUsed: 0.001094 } },
        ],
      }, 'https://robinfrontend-pa.googleapis.com/$rpc/assistant.mobile.robin.RobinService/GetUsageInfo?$alt=json');
      expect(fineRest.windows).toEqual([
        { id: 'fiveHour', poolType: 'GXU_FIVE_HOURLY', usedPercent: 0, remainingPercent: 100, exactUsedPercent: 0.0272 },
        { id: 'weekly', poolType: 'GXU_WEEKLY', usedPercent: 0.1, remainingPercent: 99.9, exactUsedPercent: 0.1094 },
      ]);

      const fineRow5h = Buffer.concat([encodeFloat32Field(2, 0.000272), stringField(3, '5-hour usage')]);
      const fineRowWeekly = Buffer.concat([encodeFloat32Field(2, 0.001094), stringField(3, 'Weekly usage')]);
      const fineGroup = Buffer.concat([varintField(1, 1), lengthDelimited(2, fineRow5h), lengthDelimited(2, fineRowWeekly)]);
      const fineGrpcBody = Buffer.concat([varintField(2, 2), lengthDelimited(3, fineGroup)]);
      const fineGrpcServer = http2.createServer();
      fineGrpcServer.on('stream', stream => {
        stream.resume();
        stream.on('end', () => {
          stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
          stream.write(frameGrpcMessage(fineGrpcBody));
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
          stream.end();
        });
      });
      await new Promise<void>(resolve => fineGrpcServer.listen(0, '127.0.0.1', resolve));
      try {
        const fineAddr = fineGrpcServer.address();
        if (!fineAddr || typeof fineAddr === 'string') throw new Error('Expected TCP address');
        const fineGrpc = await queryGatewayQuota({
          baseUrl: 'https://robinfrontend-pa.googleapis.com',
          protocol: 'robin',
          auth: { accessToken: async () => 'tok-fine' },
          connectHttp2: () => Promise.resolve(http2.connect(`http://127.0.0.1:${fineAddr.port}`)),
        });
        expect(fineGrpc.windows[0]?.usedPercent).toBe(0);
        expect(fineGrpc.windows[0]?.exactUsedPercent).toBe(0.0272);
        expect(fineGrpc.windows[1]?.usedPercent).toBe(0.1);
        expect(fineGrpc.windows[1]?.exactUsedPercent).toBe(0.1094);
      } finally {
        await new Promise<void>(resolve => fineGrpcServer.close(() => resolve()));
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
