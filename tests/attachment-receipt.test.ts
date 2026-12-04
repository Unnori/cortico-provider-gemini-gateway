import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { nullLogger } from 'cortico/core/util.ts';
import { record } from 'cortico/protocol/open-responses/context.ts';
import { GatewayClient } from '../src/client.ts';
import { CustomGeminiProvider } from '../src/native.ts';
import { ROBIN_GRPC_PROCESS_QUERY } from '../src/robin-grpc.ts';

it('reports only context handles included in a rejected ProcessQuery and leaves upload rejections unattributed', async () => {
  let origin = '';
  let rejectUpload = false;
  const blobId = '/contrib_service/ttl_1d/fixture';
  const carried: boolean[] = [];
  const server = http2.createServer();
  server.on('stream', (s, h) => {
    const bytes: Buffer[] = [];
    s.on('data', part => bytes.push(Buffer.from(part)));
    s.on('end', () => {
      if (h[':path'] === '/upload/' && !rejectUpload) {
        s.respond({ ':status': 200, 'x-goog-upload-status': 'active', 'x-goog-upload-url': origin + '/upload/fixture' });
      } else if (h[':path'] === '/upload/fixture') {
        s.respond({ ':status': 200, 'x-goog-upload-status': 'final' });
        s.end(blobId);
        return;
      } else {
        if (h[':path'] === ROBIN_GRPC_PROCESS_QUERY) carried.push(Buffer.concat(bytes).includes(Buffer.from(blobId)));
        s.respond({ ':status': 400 });
      }
      s.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local TCP port');
  origin = 'http://127.0.0.1:' + address.port;
  const attached = (handle: string) => record({ type: 'message', role: 'user', content: 'picture' }, {
    blobs: [{ handle, mime: 'image/png', fallbackText: 'picture' }],
  });
  const history = ['a', 'b', 'c', 'd'].map(attached);
  const context = [...history, record({ type: 'message', role: 'assistant', content: 'done' })];
  const request = { model: 'gemini-4-neon', input: 'again' };
  const client = new GatewayClient({
    baseUrl: origin, robinUploadOrigin: origin, protocol: 'robin', generationEndpoint: ROBIN_GRPC_PROCESS_QUERY,
    auth: { accessToken: async () => 'fixture' },
  });
  const provider = new CustomGeminiProvider('test', client, {
    stateDir: tmpdir(), secret: () => '', keepThinking: () => false, log: nullLogger(),
    readBlob: h => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from(h)]),
  }, () => () => true);
  try {
    await expect(provider.respond(request, { context: [...context, record({ type: 'message', role: 'user', content: 'next' })] }))
      .rejects.toMatchObject({ status: 400, sentAttachmentHandles: [] });
    await expect(provider.respond(request, { context: [...context, attached('d')] }))
      .rejects.toMatchObject({ status: 400, sentAttachmentHandles: ['d'] });
    rejectUpload = true;
    const failure = await provider.respond(request, { context: [...context, attached('new')] }).catch(error => error);
    expect(failure).toMatchObject({ status: 502 });
    expect(failure.sentAttachmentHandles).toBeUndefined();
    expect(carried).toEqual([false, true]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
