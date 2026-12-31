import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, gzipSync } from 'node:zlib';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { describe, expect, it } from 'vitest';
import { GatewayControl } from '../src/control.ts';
import { DesktopOAuth, OAUTH_ACCOUNTS_FILE } from '../src/oauth.ts';
import {
  buildProcessQueryWire,
  decodeProcessQueryFrame,
  detectRobinOoxmlMime,
  encodeRobinAttachments,
  frameGrpcMessage,
  GrpcMessageReader,
  parseProtobuf,
  resolveRobinAttachmentMime,
  resolveRobinBlobFileType,
  ROBIN_CLIENT_VERSION,
} from '../src/robin-grpc.ts';
import {
  ROBIN_SESSION_IDLE_TTL_MS,
  ROBIN_SESSION_MAX_AGE_MS,
  RobinSessionCache,
} from '../src/robin-session-cache.ts';
import {
  classifyRobinCannedRejection,
  RobinAttemptTracker,
  shouldHoldRobinCannedCandidate,
} from '../src/robin-stream-helpers.ts';
import { sanitizeRobinPlainTextPoison, toRobinRequest } from '../src/shim.ts';
import { acceptsGatewayMime } from '../src/webui/model-settings.ts';

function varint(value: number): Buffer {
  let n = BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Buffer.from(out);
}

function fieldVarint(num: number, value: number): Buffer {
  return Buffer.concat([varint((num << 3) | 0), varint(value)]);
}

function fieldBytes(num: number, payload: Buffer): Buffer {
  return Buffer.concat([varint((num << 3) | 2), varint(payload.length), payload]);
}

function fieldString(num: number, text: string): Buffer {
  return fieldBytes(num, Buffer.from(text, 'utf8'));
}

function fieldFloat32(num: number, value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeFloatLE(value, 0);
  return Buffer.concat([varint((num << 3) | 5), buf]);
}

function timestampMsg(iso: string): Buffer {
  const ms = Date.parse(iso);
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return Buffer.concat([fieldVarint(1, seconds), ...(nanos ? [fieldVarint(2, nanos)] : [])]);
}

function buildMinimalZip(entries: readonly { name: string; content: string }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.from(entry.content, 'utf8');

    const sum = crc32(dataBuf) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function gzipFrame(payload: Buffer): Buffer {
  const compressed = gzipSync(payload);
  const header = Buffer.alloc(5);
  header[0] = 1;
  header.writeUInt32BE(compressed.length, 1);
  return Buffer.concat([header, compressed]);
}

function extractClientGenerateFields(wire: Buffer) {
  const frameLen = wire.readUInt32BE(1);
  const frame1 = wire.subarray(5, 5 + frameLen);
  const outer = parseProtobuf(frame1);
  const initial = outer.find(f => f.number === 1000 && f.wire === 2)!;
  const initFields = parseProtobuf(initial.payload);
  const meta = initFields.find(f => f.number === 1 && f.wire === 2)!;
  const ext1001 = initFields.find(f => f.number === 1001 && f.wire === 2)!;
  const templateWrapper = parseProtobuf(ext1001.payload).find(f => f.number === 1 && f.wire === 2)!;
  return {
    metaFields: parseProtobuf(meta.payload),
    templateFields: parseProtobuf(templateWrapper.payload),
  };
}

describe('Gemini Gateway v0.4.3 Robin updates', () => {
  it('sends field 39=1, ROBIN_CLIENT_VERSION 1.159.4.1815, and explicit clientInstanceId across all session modes', () => {
    expect(ROBIN_CLIENT_VERSION).toBe('1.159.4.1815');
    const fixedId = '11111111-2222-4333-8444-555555555555';

    for (const opts of [
      { temporaryChat: false, nativeTemporary: false },
      { temporaryChat: true, nativeTemporary: false },
      { temporaryChat: true, nativeTemporary: true },
    ]) {
      const wire = buildProcessQueryWire({
        userText: 'hello',
        model: 'gemini-4-neon',
        clientInstanceId: fixedId,
        ...opts,
      });
      const { metaFields, templateFields } = extractClientGenerateFields(wire);
      const personalDisabled = templateFields.find(f => f.number === 39 && f.wire === 0);
      expect(personalDisabled?.payload).toEqual(Buffer.from([1]));

      const versionField = parseProtobuf(metaFields.find(f => f.number === 3 && f.wire === 2)!.payload)
        .find(f => f.number === 1 && f.wire === 2)!;
      expect(versionField.payload.toString('utf8')).toBe('1.159.4.1815');

      const instanceField = metaFields.find(f => f.number === 23 && f.wire === 2)!;
      expect(instanceField.payload.toString('utf8')).toBe(fixedId);
    }
  });

  it('persists per-account clientInstanceId lazily without exposing it in public account summaries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ggw-044-oauth-'));
    try {
      mkdirSync(dir, { recursive: true });
      const config = {
        clientId: 'client-id',
        clientSecret: 'client-secret',
        scopes: ['openid', 'email'],
        authEndpoint: 'https://accounts.google.com/o/oauth2/auth',
        tokenEndpoint: 'https://www.googleapis.com/oauth2/v4/token',
      };
      const oauth = new DesktopOAuth(config, dir);
      // Compute profile hash by triggering a login-free store write matching current profile via internal cast.
      const profile = (oauth as unknown as { profile: string }).profile;
      writeFileSync(join(dir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
        version: 1,
        profile,
        primaryId: 'acct_legacy',
        accounts: [{
          id: 'acct_legacy',
          accessToken: 'at',
          refreshToken: 'rt',
          expiresAt: Date.now() + 3_600_000,
          email: 'user@example.com',
          addedAt: '2026-12-01T00:00:00.000Z',
          termsStatus: 'accepted',
        }],
      }));

      const first = oauth.clientInstanceIdFor('acct_legacy');
      const second = oauth.clientInstanceIdFor('acct_legacy');
      expect(first).toMatch(/^[a-f0-9-]{36}$/i);
      expect(second).toBe(first);

      const persisted = JSON.parse(readFileSync(join(dir, OAUTH_ACCOUNTS_FILE), 'utf8'));
      expect(persisted.accounts[0].clientInstanceId).toBe(first);
      expect(oauth.listAccounts()[0]).not.toHaveProperty('clientInstanceId');
      expect(oauth.status().accounts[0]).not.toHaveProperty('clientInstanceId');
      expect(oauth.clientInstanceIdFor('missing')).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('decompresses flag=1 gzip gRPC frames across split chunks and mixed streams while enforcing safety bounds', () => {
    const reader = new GrpcMessageReader(64 * 1024);
    const plain = Buffer.from('plain-frame-payload');
    const compPayload = Buffer.from('compressed-frame-payload-'.repeat(20));
    const combined = Buffer.concat([frameGrpcMessage(plain), gzipFrame(compPayload)]);

    const out: Buffer[] = [];
    for (let i = 0; i < combined.length; i += 7) {
      out.push(...reader.push(combined.subarray(i, i + 7)));
    }
    reader.finish();
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual(plain);
    expect(out[1]).toEqual(compPayload);

    const emptyFlag1 = Buffer.from([1, 0, 0, 0, 0]);
    expect(() => new GrpcMessageReader().push(emptyFlag1)).toThrow(/empty/i);

    const badFlag = Buffer.from([2, 0, 0, 0, 0]);
    expect(() => new GrpcMessageReader().push(badFlag)).toThrow(/compression flag/i);

    const bombReader = new GrpcMessageReader(1024, 1024);
    const bomb = gzipFrame(Buffer.alloc(16 * 1024, 0x41));
    expect(() => bombReader.push(bomb)).toThrow(/budget/i);
  });

  it('classifies the #88 safety-filters refusal variant without flagging normal prose', () => {
    const refusal = "I'm getting stuck on this one because of my safety filters. What else is on your mind? Let's see if I can be more helpful with something else.";
    expect(shouldHoldRobinCannedCandidate(refusal)).toBe(true);
    expect(classifyRobinCannedRejection(refusal)).toBe('safety-refusal');

    const discussion = `${refusal}\n\nHere is a multi-paragraph explanation of how safety filters work in general.`;
    expect(classifyRobinCannedRejection(discussion)).toBeNull();
    expect(shouldHoldRobinCannedCandidate(discussion)).toBe(false);
  });

  it('maps Blob.FileType=11 for PDF and xlsx, sniffs OOXML safely, and gates OOXML strictly to native Robin', async () => {
    const pdfMime = 'application/pdf';
    const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const pptxMime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

    expect(resolveRobinBlobFileType(pdfMime)).toBe(11);
    expect(resolveRobinBlobFileType(xlsxMime)).toBe(11);
    expect(resolveRobinBlobFileType(docxMime)).toBe(1);
    expect(resolveRobinBlobFileType(pptxMime)).toBe(1);
    expect(resolveRobinBlobFileType('image/png')).toBe(1);

    const encoded = encodeRobinAttachments([
      { blobId: 'b_pdf', mimeType: pdfMime },
      { blobId: 'b_xlsx', mimeType: xlsxMime },
      { blobId: 'b_docx', mimeType: docxMime },
    ]);
    const types = encoded.map(buf => {
      const att = parseProtobuf(buf);
      const outer = att.find(f => f.number === 3 && f.wire === 2)!;
      const blob = parseProtobuf(outer.payload).find(f => f.number === 1 && f.wire === 2)!;
      const bf = parseProtobuf(blob.payload);
      return {
        fileType: bf.find(f => f.number === 2 && f.wire === 0)!.payload[0],
        mime: bf.find(f => f.number === 3 && f.wire === 2)!.payload.toString('utf8'),
      };
    });
    expect(types).toEqual([
      { fileType: 11, mime: pdfMime },
      { fileType: 11, mime: xlsxMime },
      { fileType: 1, mime: docxMime },
    ]);
    // Plain-text prompt descriptors still neutralize `sheet`, while binary Blob.mimeType stays intact.
    expect(sanitizeRobinPlainTextPoison(`type=${xlsxMime}`)).toContain('s\u200Bheet');

    const robinReq = await toRobinRequest({
      model: 'gemini-helium',
      contents: [{
        role: 'user',
        parts: [
          { text: 'Check this workbook.' },
          { fileData: { fileUri: 'blob_xlsx_1', mimeType: xlsxMime } },
        ],
      }],
      tools: [{
        functionDeclarations: [{
          name: 'demo_number',
          description: 'Return demo number.',
          parametersJsonSchema: { type: 'object', properties: {} },
        }],
      }],
    }, undefined, false);
    expect(robinReq.query.text).toContain('s\u200Bheet');
    expect(robinReq.query.text).not.toContain('spreadsheetml.sheet');

    const docxZip = buildMinimalZip([
      { name: '[Content_Types].xml', content: '<Types/>' },
      { name: 'word/document.xml', content: '<document/>' },
    ]);
    const xlsxZip = buildMinimalZip([
      { name: '[Content_Types].xml', content: '<Types/>' },
      { name: 'xl/workbook.xml', content: '<workbook/>' },
    ]);
    const pptxZip = buildMinimalZip([
      { name: '[Content_Types].xml', content: '<Types/>' },
      { name: 'ppt/presentation.xml', content: '<presentation/>' },
    ]);
    const plainZip = buildMinimalZip([{ name: 'hello.txt', content: 'hi' }]);

    expect(detectRobinOoxmlMime(docxZip)).toBe(docxMime);
    expect(detectRobinOoxmlMime(xlsxZip)).toBe(xlsxMime);
    expect(detectRobinOoxmlMime(pptxZip)).toBe(pptxMime);
    expect(detectRobinOoxmlMime(plainZip)).toBeNull();
    expect(resolveRobinAttachmentMime(plainZip, docxMime)).toBeNull();
    expect(resolveRobinAttachmentMime(Buffer.from('not-a-zip'), xlsxMime)).toBeNull();
    expect(resolveRobinAttachmentMime(xlsxZip, 'application/octet-stream')).toBe(xlsxMime);

    const meta = {
      id: 'gemini-4-neon',
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      inputMimeTypes: ['text/plain', 'image/png', 'application/pdf'],
      source: 'baseline' as const,
    };
    const robinEntry = {
      id: 'r1',
      name: 'Robin',
      protocol: 'custom-gemini-rpc',
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      options: { protocol: 'robin' },
      spec: { model: 'gemini-4-neon' },
    } as unknown as LLMProviderEntry;
    const robinFilesOff = {
      ...robinEntry,
      options: { protocol: 'robin', inputFiles: false },
    } as unknown as LLMProviderEntry;
    const officialEntry = {
      ...robinEntry,
      baseUrl: 'https://generativelanguage.googleapis.com',
      options: { protocol: 'gemini' },
    } as unknown as LLMProviderEntry;

    expect(acceptsGatewayMime(robinEntry, meta, docxMime)).toBe(true);
    expect(acceptsGatewayMime(robinEntry, meta, xlsxMime)).toBe(true);
    expect(acceptsGatewayMime(robinEntry, meta, pptxMime)).toBe(true);
    expect(acceptsGatewayMime(robinFilesOff, meta, xlsxMime)).toBe(false);
    expect(acceptsGatewayMime(officialEntry, meta, xlsxMime)).toBe(false);
    expect(acceptsGatewayMime(officialEntry, meta, docxMime)).toBe(false);
  });

  it('decodes passive quota fields 20/29/33 safely, isolates malformed metadata, and aligns cooldown without mutating GetUsageInfo', () => {
    const futureGeneral = new Date(Date.now() + 20 * 60_000).toISOString();
    const futureMode3 = new Date(Date.now() + 12 * 60_000).toISOString();
    const budgetRow = Buffer.concat([
      fieldVarint(2, 1),
      fieldVarint(4, 42),
      fieldBytes(5, timestampMsg(futureGeneral)),
      fieldFloat32(7, 30),
      fieldFloat32(8, 100),
    ]);
    const f20 = fieldBytes(20, fieldBytes(1, budgetRow));
    const f29 = fieldBytes(29, fieldBytes(2, Buffer.concat([
      fieldBytes(1, timestampMsg(futureGeneral)),
      fieldVarint(2, 3),
    ])));
    const f33 = fieldBytes(33, Buffer.concat([
      fieldBytes(6, timestampMsg(futureGeneral)),
      fieldBytes(4, Buffer.concat([
        fieldVarint(1, 3),
        fieldBytes(2, timestampMsg(futureMode3)),
      ])),
    ]));
    const inner = Buffer.concat([
      fieldBytes(1, fieldBytes(2, fieldString(1, 'ok'))),
      f20, f29, f33,
      fieldVarint(9, 1),
    ]);
    const frame = fieldBytes(1003, fieldBytes(1, inner));
    const decoded = decodeProcessQueryFrame(frame);
    expect(decoded?.text).toBe('ok');
    expect(decoded?.passiveQuota?.budgets).toHaveLength(1);
    expect(decoded?.passiveQuota?.budgets[0].remainingPercent).toBe(30);
    expect(decoded?.passiveQuota?.budgets[0].providerPercent).toBe(42);
    expect(decoded?.passiveQuota?.refills.some(r => r.featureMode === 3 && r.refillAt === futureMode3)).toBe(true);

    // Malformed field 20 must be isolated without breaking text/cursor decode.
    const malformed = fieldBytes(1003, fieldBytes(1, Buffer.concat([
      fieldBytes(1, fieldBytes(2, fieldString(1, 'safe-text'))),
      fieldVarint(20, 999),
      fieldVarint(9, 1),
    ])));
    const decodedBad = decodeProcessQueryFrame(malformed);
    expect(decodedBad?.text).toBe('safe-text');
    expect(decodedBad?.passiveQuota).toBeUndefined();

    // Receipt records whitelisted passive summary.
    const tracker = new RobinAttemptTracker({
      requestedModel: 'gemini-4-neon',
      requestedMode: { modeCategory: 3, thinkingLevel: 2, smartModelSelection: false },
      requestTextBytes: 10,
      attachmentCount: 0,
    });
    tracker.observeFrame(decoded!, 123);
    const receipt = tracker.buildReceipt({ strict: false, acceptRoutedOutput: false, streamSummary: undefined });
    expect(receipt.passiveBudgetCount).toBe(1);
    expect(receipt.passiveRefillAt).toBe(futureMode3);

    // GatewayControl uses passive refillAt for quota downgrade cooldown without mutating rt.quota.
    const dir = mkdtempSync(join(tmpdir(), 'ggw-044-ctrl-'));
    try {
      const control = new GatewayControl(dir);
      const acctProfile = (control.auth as unknown as { profile: string }).profile;
      writeFileSync(join(dir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
        version: 1,
        profile: acctProfile,
        primaryId: 'acct_1',
        accounts: [
          { id: 'acct_1', accessToken: 'a1', refreshToken: 'r1', expiresAt: Date.now() + 3_600_000, addedAt: '2026-12-01T00:00:00.000Z', termsStatus: 'accepted' },
          { id: 'acct_2', accessToken: 'a2', refreshToken: 'r2', expiresAt: Date.now() + 3_600_000, addedAt: '2026-12-01T00:00:00.000Z', termsStatus: 'accepted' },
        ],
      }));
      control.recordAccountPassiveQuota('acct_1', decoded!.passiveQuota!, 3);
      expect(control.getAccountRuntime('acct_1').quota).toBeUndefined();
      const cooldownMs = control.recordAccountDowngradeCooldown('acct_1', 'downgradeReason=3', true, 3);
      expect(cooldownMs).toBeGreaterThan(10 * 60_000);
      expect(cooldownMs).toBeLessThanOrEqual(60 * 60_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces 60m idle TTL and 180m max session age while preserving createdAt across continuations', () => {
    expect(ROBIN_SESSION_IDLE_TTL_MS).toBe(60 * 60_000);
    expect(ROBIN_SESSION_MAX_AGE_MS).toBe(180 * 60_000);

    const cache = new RobinSessionCache();
    const t0 = 1_700_000_000_000;
    cache.commit({
      sessionKey: 'age-check',
      accountId: 'acct-a',
      continuation: { conversationId: 'c_age', turnResponseId: 'r_1', choiceId: 'rc_1' },
      model: 'gemini-4-neon',
      thinkingLevel: 2,
      systemHash: 'sys',
      toolsHash: 'tools',
      dialogHashes: ['u1'],
      expectedAssistantHash: 'a1',
      now: t0,
    });
    // Active every 50m keeps idle TTL alive, but total age passes 180m at t0 + 180m + 1s.
    cache.commit({
      sessionKey: 'age-check',
      accountId: 'acct-a',
      continuation: { conversationId: 'c_age', turnResponseId: 'r_2', choiceId: 'rc_2' },
      model: 'gemini-4-neon',
      thinkingLevel: 2,
      systemHash: 'sys',
      toolsHash: 'tools',
      dialogHashes: ['u1', 'a1', 'u2'],
      expectedAssistantHash: 'a2',
      previousDepth: 1,
      now: t0 + 50 * 60_000,
    });
    cache.commit({
      sessionKey: 'age-check',
      accountId: 'acct-a',
      continuation: { conversationId: 'c_age', turnResponseId: 'r_3', choiceId: 'rc_3' },
      model: 'gemini-4-neon',
      thinkingLevel: 2,
      systemHash: 'sys',
      toolsHash: 'tools',
      dialogHashes: ['u1', 'a1', 'u2', 'a2', 'u3'],
      expectedAssistantHash: 'a3',
      previousDepth: 2,
      now: t0 + 100 * 60_000,
    });
    cache.commit({
      sessionKey: 'age-check',
      accountId: 'acct-a',
      continuation: { conversationId: 'c_age', turnResponseId: 'r_4', choiceId: 'rc_4' },
      model: 'gemini-4-neon',
      thinkingLevel: 2,
      systemHash: 'sys',
      toolsHash: 'tools',
      dialogHashes: ['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4'],
      expectedAssistantHash: 'a4',
      previousDepth: 3,
      now: t0 + 150 * 60_000,
    });
    const desc = {
      sessionKey: 'age-check',
      systemHash: 'sys',
      toolsHash: 'tools',
      dialogHashes: ['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5'],
      buildDeltaRequest: () => ({ model: 'gemini-4-neon', contents: [{ role: 'user' as const, parts: [{ text: 'next' }] }] }),
      fullContextEstTokens: 1000,
      fullContextBytes: 4000,
    };
    expect(cache.plan(desc, 'acct-a', 'gemini-4-neon', 2, { now: t0 + 175 * 60_000 }).mode).toBe('continue');
    expect(cache.plan(desc, 'acct-a', 'gemini-4-neon', 2, { now: t0 + 180 * 60_000 + 1_000 })).toMatchObject({
      mode: 'cold',
      reason: 'max-age-expired',
    });
  });
});
