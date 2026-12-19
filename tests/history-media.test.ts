import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GenerateOptions } from 'cortico/core/generation.ts';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { record as contextRecord } from 'cortico/protocol/open-responses/context.ts';
import type { Request } from 'cortico/protocol/open-responses/index.ts';
import { describe, expect, it, vi } from 'vitest';
import { GatewayClient } from '../src/client.ts';
import provider from '../src/index.ts';
import {
  OFFICIAL_INLINE_HISTORY_SOFT_LIMIT_BYTES,
  omittedMediaPlaceholder,
  pruneHistoricalInlineMedia,
} from '../src/media-history.ts';
import { toGeminiInput } from '../src/native.ts';
import {
  configuration,
  OFFICIAL_GEMINI_BASE_URL,
  resolveEffectiveHistoryMedia,
  ROBIN_DEFAULT_BASE_URL,
} from '../src/options.ts';
import type { GeminiRequest } from '../src/shim.ts';
import { MODEL_SETTINGS_PANEL, type ModelSettings } from '../src/webui/model-settings.ts';

async function consume<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of stream) out.push(item);
  return out;
}

function sseResponse(text = 'ok'): Response {
  const chunk = { candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text }] } }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('options.historyMedia & Plan B effective resolution', () => {
  it('validates options.historyMedia values and resolves Plan B defaults per protocol', () => {
    expect(resolveEffectiveHistoryMedia('gemini', OFFICIAL_GEMINI_BASE_URL, undefined)).toBe('all');
    expect(resolveEffectiveHistoryMedia('gemini', OFFICIAL_GEMINI_BASE_URL, 'auto')).toBe('all');
    expect(resolveEffectiveHistoryMedia('gemini', OFFICIAL_GEMINI_BASE_URL, 'latest')).toBe('latest');
    expect(resolveEffectiveHistoryMedia('gemini', OFFICIAL_GEMINI_BASE_URL, 'all')).toBe('all');

    expect(resolveEffectiveHistoryMedia('gemini', 'http://127.0.0.1:8080', undefined)).toBe('latest');
    expect(resolveEffectiveHistoryMedia('gemini', 'http://127.0.0.1:8080', 'auto')).toBe('latest');
    expect(resolveEffectiveHistoryMedia('gemini', 'http://127.0.0.1:8080', 'all')).toBe('all');

    expect(resolveEffectiveHistoryMedia('rpc', 'http://127.0.0.1:8080', undefined)).toBe('latest');
    expect(resolveEffectiveHistoryMedia('rpc', 'http://127.0.0.1:8080', 'auto')).toBe('latest');
    expect(resolveEffectiveHistoryMedia('rpc', 'http://127.0.0.1:8080', 'all')).toBe('all');

    expect(resolveEffectiveHistoryMedia('robin', ROBIN_DEFAULT_BASE_URL, undefined)).toBe('latest');
    expect(resolveEffectiveHistoryMedia('robin', ROBIN_DEFAULT_BASE_URL, 'auto')).toBe('latest');
    expect(resolveEffectiveHistoryMedia('robin', ROBIN_DEFAULT_BASE_URL, 'all')).toBe('latest');

    const baseEntry: LLMProviderEntry = {
      kind: provider.id,
      baseUrl: OFFICIAL_GEMINI_BASE_URL,
      options: { protocol: 'gemini', authMode: 'api-key', historyMedia: 'latest' },
    };
    expect(configuration(baseEntry).historyMedia).toBe('latest');

    expect(() => configuration({
      ...baseEntry,
      options: { protocol: 'gemini', authMode: 'api-key', historyMedia: 'keep-3' },
    })).toThrow(/historyMedia/i);
  });
});

describe('pruneHistoricalInlineMedia', () => {
  it('replaces completed-turn inline media with typed placeholders while preserving thoughtSignature and active tool loops', () => {
    const req: GeminiRequest = {
      model: 'gemini-2.5-pro',
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'image/png', data: 'IMG_OLD' } },
            { inlineData: { mimeType: 'audio/wav', data: 'AUD_OLD' } },
            { inlineData: { mimeType: 'video/mp4', data: 'VID_OLD' } },
            { inlineData: { mimeType: 'application/pdf', data: 'PDF_OLD' } },
            { inlineData: { mimeType: 'application/octet-stream', data: 'BIN_OLD' } },
          ],
        },
        {
          role: 'model',
          parts: [
            { thought: true, text: 'thinking' },
            { functionCall: { name: 'inspect', args: { x: 1 } }, thoughtSignature: 'sig-keep-me' },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'inspect', response: { output: 'ok' } } },
            { inlineData: { mimeType: 'image/jpeg', data: 'TOOL_IMG_OLD' } },
          ],
        },
        {
          role: 'model',
          parts: [{ text: 'All analyzed.' }],
        },
        // Active batch: user image + intermediate tool call + tool image (must be kept intact!)
        {
          role: 'user',
          parts: [{ text: 'Now check this one' }, { inlineData: { mimeType: 'image/png', data: 'IMG_ACTIVE' } }],
        },
        {
          role: 'model',
          parts: [{ functionCall: { name: 'crop', args: {} }, thoughtSignature: 'sig-active' }],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'crop', response: { output: 'cropped' } } },
            { inlineData: { mimeType: 'image/png', data: 'TOOL_IMG_ACTIVE' } },
          ],
        },
      ],
    };

    const pruned = pruneHistoricalInlineMedia(req, { mode: 'latest' });

    // Turn 0: image-only/media-only turn never collapses to empty parts[]
    expect(pruned.contents[0].parts).toEqual([
      { text: omittedMediaPlaceholder('image/png') },
      { text: omittedMediaPlaceholder('audio/wav') },
      { text: omittedMediaPlaceholder('video/mp4') },
      { text: omittedMediaPlaceholder('application/pdf') },
      { text: omittedMediaPlaceholder('application/octet-stream') },
    ]);
    // Turn 1: thought & thoughtSignature untouched by reference
    expect(pruned.contents[1]).toBe(req.contents[1]);
    expect(pruned.contents[1].parts[1].thoughtSignature).toBe('sig-keep-me');
    // Turn 2: functionResponse preserved, historical tool image omitted
    expect(pruned.contents[2].parts).toEqual([
      { functionResponse: { name: 'inspect', response: { output: 'ok' } } },
      { text: '[Earlier image omitted]' },
    ]);
    // Active batch turns 4..6 preserved untouched
    expect(pruned.contents[4]).toBe(req.contents[4]);
    expect(pruned.contents[5]).toBe(req.contents[5]);
    expect(pruned.contents[6]).toBe(req.contents[6]);

    // Idempotent when called again
    expect(pruneHistoricalInlineMedia(pruned, { mode: 'latest' })).toBe(pruned);
  });

  it('keeps single-turn requests whose role is omitted (defaults to user)', () => {
    const req: GeminiRequest = {
      model: 'gemini-2.5-pro',
      contents: [{ parts: [{ inlineData: { mimeType: 'audio/wav', data: 'YWJj' } }] }],
    };
    expect(pruneHistoricalInlineMedia(req, { mode: 'latest' })).toBe(req);
  });

  it('enforces the 18MB soft limit in all mode by downgrading oldest historical turns deterministically while keeping active turns', () => {
    expect(OFFICIAL_INLINE_HISTORY_SOFT_LIMIT_BYTES).toBe(18 * 1024 * 1024);

    const makeReq = (extraFollowUp = false): GeminiRequest => ({
      model: 'gemini-2.5-pro',
      contents: [
        { role: 'user', parts: [{ text: 'Turn 0' }, { inlineData: { mimeType: 'image/png', data: 'A'.repeat(600) } }] },
        { role: 'model', parts: [{ text: 'Reply 0' }] },
        { role: 'user', parts: [{ text: 'Turn 2' }, { inlineData: { mimeType: 'image/png', data: 'B'.repeat(600) } }] },
        { role: 'model', parts: [{ text: 'Reply 2' }] },
        { role: 'user', parts: [{ text: 'Turn 4' }, { inlineData: { mimeType: 'image/png', data: 'C'.repeat(600) } }] },
        ...(extraFollowUp
          ? [
              { role: 'model' as const, parts: [{ text: 'Reply 4' }] },
              { role: 'user' as const, parts: [{ text: 'Text follow-up' }] },
            ]
          : []),
      ],
    });

    // Under budget: returns identical reference (prefix untouched)
    const under = makeReq();
    expect(pruneHistoricalInlineMedia(under, { mode: 'all', maxInlineBytes: 2_000 })).toBe(under);

    // Over budget (total 1800 > 1300): evicts Turn 0 (600) -> remaining 1200 <= 1300, keeps Turn 2 & Turn 4!
    const capped = pruneHistoricalInlineMedia(makeReq(), { mode: 'all', maxInlineBytes: 1_300 });
    expect(capped.contents[0].parts).toEqual([{ text: 'Turn 0' }, { text: '[Earlier image omitted]' }]);
    expect(capped.contents[2].parts[1].inlineData?.data).toBe('B'.repeat(600));
    expect(capped.contents[4].parts[1].inlineData?.data).toBe('C'.repeat(600));

    // Subsequent text-only turn computes exact same prefix eviction (cache prefix stays identical!)
    const nextTurnCapped = pruneHistoricalInlineMedia(makeReq(true), { mode: 'all', maxInlineBytes: 1_300 });
    expect(nextTurnCapped.contents.slice(0, 5)).toEqual(capped.contents.slice(0, 5));

    // Even if active batch alone exceeds maxInlineBytes, active turn is NEVER stripped
    const hugeActive = pruneHistoricalInlineMedia(makeReq(), { mode: 'all', maxInlineBytes: 100 });
    expect(hugeActive.contents[0].parts[1]).toEqual({ text: '[Earlier image omitted]' });
    expect(hugeActive.contents[2].parts[1]).toEqual({ text: '[Earlier image omitted]' });
    expect(hugeActive.contents[4].parts[1].inlineData?.data).toBe('C'.repeat(600));
  });
});

describe('toGeminiInput deferred blob reads', () => {
  it('skips host.readBlob for historical blobs when historyMedia is latest, while reading active blobs normally', () => {
    const readBlob = vi.fn((handle: string) => {
      if (handle === 'blob-active') return Buffer.from('ACTIVE_PNG');
      if (handle === 'blob-old') return Buffer.from('OLD_PNG');
      return null;
    });
    const host = { readBlob, keepThinking: () => false };

    const req = { model: 'gemini-2.5-pro' } as unknown as Request;
    const genOpts: GenerateOptions = {
      context: [
        contextRecord(
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'First screenshot' }] },
          { blobs: [{ handle: 'blob-old', mime: 'image/png', fallbackText: '[old image]' }] },
        ),
        contextRecord(
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I see the first screenshot.' }] },
        ),
        contextRecord(
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'Second screenshot' },
              { type: 'input_image', image_url: 'data:image/png;base64,ACTIVE_DATA_URL' },
            ],
          },
          {
            blobs: [
              { handle: 'blob-active', mime: 'image/png', fallbackText: '[active image]' },
              { handle: 'blob-missing', mime: 'image/png', fallbackText: '[missing image]' },
            ],
          },
        ),
      ],
    };

    const latestInput = toGeminiInput(req, genOpts, host, () => true, undefined, 'latest');
    expect(readBlob).not.toHaveBeenCalledWith('blob-old');
    expect(readBlob).toHaveBeenCalledWith('blob-active');
    expect(readBlob).toHaveBeenCalledWith('blob-missing');
    expect(latestInput.contents[0].parts).toEqual([
      { text: 'First screenshot' },
      { text: '[Earlier image omitted]' },
    ]);
    expect(latestInput.contents[2].parts).toEqual([
      { text: 'Second screenshot' },
      { inlineData: { mimeType: 'image/png', data: 'ACTIVE_DATA_URL' } },
      { inlineData: { mimeType: 'image/png', data: Buffer.from('ACTIVE_PNG').toString('base64') } },
    ]);

    readBlob.mockClear();
    const allInput = toGeminiInput(req, genOpts, host, () => true, undefined, 'all');
    expect(readBlob).toHaveBeenCalledWith('blob-old');
    expect(readBlob).toHaveBeenCalledWith('blob-active');
    expect(allInput.contents[0].parts[1].inlineData?.data).toBe(Buffer.from('OLD_PNG').toString('base64'));
  });
});

describe('GatewayClient.stream historical media behavior across protocols', () => {
  const twoTurnWithMedia: GeminiRequest = {
    model: 'gemini-2.5-pro',
    contents: [
      { role: 'user', parts: [{ text: 'Old turn' }, { inlineData: { mimeType: 'image/png', data: 'T0xE' } }] },
      { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { q: '1' } }, thoughtSignature: 'sig-1' }] },
      { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: { output: 'done' } } }] },
      { role: 'model', parts: [{ text: 'Done with old turn.' }] },
      { role: 'user', parts: [{ text: 'New turn' }, { inlineData: { mimeType: 'image/png', data: 'TkVX' } }] },
    ],
  };

  it('prunes historical inlineData by default on Web2API (auto -> latest) and skips historical uploads', async () => {
    const uploadAttachment = vi.fn(async () => 'files/new-only');
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sseResponse('web2api ok'));
    const client = new GatewayClient({
      baseUrl: 'http://gateway.test',
      protocol: 'gemini',
      uploadAttachment,
      fetch,
    });
    expect(client.effectiveHistoryMedia).toBe('latest');

    await consume(client.stream(twoTurnWithMedia));

    expect(uploadAttachment).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body)) as { contents: GeminiRequest['contents'] };
    expect(body.contents[0].parts).toEqual([{ text: 'Old turn' }, { text: '[Earlier image omitted]' }]);
    expect(body.contents[1].parts[0].thoughtSignature).toBe('sig-1');
    expect(body.contents[4].parts[1]).toEqual({ fileData: { fileUri: 'files/new-only', mimeType: 'image/png' } });
  });

  it('prunes historical attachments by default on RPC (auto -> latest) and keeps all when explicitly set to all', async () => {
    const uploadAuto = vi.fn(async () => 'rpc-attach-latest');
    const fetchAuto = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      Response.json({ candidates: [{ content: { parts: [{ text: 'rpc ok' }] }, finishReason: 'STOP' }] }),
    );
    const rpcAuto = new GatewayClient({
      baseUrl: 'http://gateway.test',
      protocol: 'rpc',
      uploadAttachment: uploadAuto,
      fetch: fetchAuto,
    });
    expect(rpcAuto.effectiveHistoryMedia).toBe('latest');
    await consume(rpcAuto.stream(twoTurnWithMedia));
    expect(uploadAuto).toHaveBeenCalledTimes(1);
    const autoBody = JSON.parse(String(fetchAuto.mock.calls[0][1]?.body)) as { script: { turns: { parts: unknown[] }[] } };
    expect(autoBody.script.turns[0].parts).toEqual([
      { type: 'text', text: 'Old turn' },
      { type: 'text', text: '[Earlier image omitted]' },
    ]);

    const uploadAll = vi.fn(async () => 'rpc-attach-all');
    const fetchAll = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      Response.json({ candidates: [{ content: { parts: [{ text: 'rpc all ok' }] }, finishReason: 'STOP' }] }),
    );
    const rpcAll = new GatewayClient({
      baseUrl: 'http://gateway.test',
      protocol: 'rpc',
      historyMedia: 'all',
      uploadAttachment: uploadAll,
      fetch: fetchAll,
    });
    expect(rpcAll.effectiveHistoryMedia).toBe('all');
    await consume(rpcAll.stream(twoTurnWithMedia));
    expect(uploadAll).toHaveBeenCalledTimes(2);
  });

  it('keeps historical inlineData by default on Official Gemini API (auto -> all) and prunes when set to latest', async () => {
    const fetchAll = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sseResponse('official all'));
    const officialAuto = new GatewayClient({
      baseUrl: OFFICIAL_GEMINI_BASE_URL,
      protocol: 'gemini',
      fetch: fetchAll,
    });
    expect(officialAuto.effectiveHistoryMedia).toBe('all');
    await consume(officialAuto.stream(twoTurnWithMedia));
    const allBody = JSON.parse(String(fetchAll.mock.calls[0][1]?.body)) as { contents: GeminiRequest['contents'] };
    expect(allBody.contents[0].parts[1].inlineData?.data).toBe('T0xE');
    expect(allBody.contents[1].parts[0].thoughtSignature).toBe('sig-1');
    expect(allBody.contents[4].parts[1].inlineData?.data).toBe('TkVX');

    const fetchLatest = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sseResponse('official latest'));
    const officialLatest = new GatewayClient({
      baseUrl: OFFICIAL_GEMINI_BASE_URL,
      protocol: 'gemini',
      historyMedia: 'latest',
      fetch: fetchLatest,
    });
    expect(officialLatest.effectiveHistoryMedia).toBe('latest');
    await consume(officialLatest.stream(twoTurnWithMedia));
    const latestBody = JSON.parse(String(fetchLatest.mock.calls[0][1]?.body)) as { contents: GeminiRequest['contents'] };
    expect(latestBody.contents[0].parts).toEqual([{ text: 'Old turn' }, { text: '[Earlier image omitted]' }]);
    expect(latestBody.contents[1].parts[0].thoughtSignature).toBe('sig-1');
    expect(latestBody.contents[4].parts[1].inlineData?.data).toBe('TkVX');
  });

  it('automatically downgrades oldest historical inlineData on Official Gemini API when total exceeds 18MB', async () => {
    const chunk10MiB = 'A'.repeat(10 * 1024 * 1024);
    const chunk9MiB = 'B'.repeat(9 * 1024 * 1024);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sseResponse('official safeguarded'));
    const officialAuto = new GatewayClient({
      baseUrl: OFFICIAL_GEMINI_BASE_URL,
      protocol: 'gemini',
      fetch,
    });
    await consume(officialAuto.stream({
      model: 'gemini-2.5-pro',
      contents: [
        { role: 'user', parts: [{ text: 'Old big image' }, { inlineData: { mimeType: 'image/png', data: chunk10MiB } }] },
        { role: 'model', parts: [{ text: 'Seen old' }] },
        { role: 'user', parts: [{ text: 'Active big image' }, { inlineData: { mimeType: 'image/png', data: chunk9MiB } }] },
      ],
    }));

    const sentBody = JSON.parse(String(fetch.mock.calls[0][1]?.body)) as { contents: GeminiRequest['contents'] };
    expect(sentBody.contents[0].parts).toEqual([{ text: 'Old big image' }, { text: '[Earlier image omitted]' }]);
    expect(sentBody.contents[2].parts[1].inlineData?.data.length).toBe(chunk9MiB.length);
  });
});

describe('WebUI model-settings history-media-save & preset preservation', () => {
  it('validates the attachment count and exposes it only for Robin gRPC connections', () => {
    const entry = {
      kind: provider.id, baseUrl: ROBIN_DEFAULT_BASE_URL, options: { protocol: 'robin' },
    };
    expect(configuration(entry).robinMaxAttachments).toBe(4);
    for (const value of [0, 11, 1.5, null, '5', true, NaN, Infinity]) {
      expect(() => configuration({ ...entry, options: { ...entry.options, robinMaxAttachments: value } }))
        .toThrow(/robinMaxAttachments/);
    }
    expect(configuration({ ...entry, options: { ...entry.options, generationEndpoint: '$rpc/StreamGenerate' } })
      .robinMaxAttachments).toBeUndefined();
  });

  it('exposes Plan B effective defaults and persists auto/latest/all via history-media-save', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gemini-history-media-ui-'));
    try {
      let currentEntry: LLMProviderEntry = {
        kind: provider.id,
        baseUrl: OFFICIAL_GEMINI_BASE_URL,
        multimodal: true,
        spec: { model: 'gemini-2.5-pro', thinking: true },
        options: { protocol: 'gemini', authMode: 'api-key' },
      };

      const ui = provider.webUi!({
        language: 'zh',
        editing: true,
        entries: () => [{ name: 'official', entry: currentEntry }],
        instance: name => provider.create(name, currentEntry, {
          stateDir: join(root, name),
          secret: () => 'test-key',
          readBlob: () => null,
          keepThinking: () => false,
          log: nullLogger(),
        }),
        save: (_name, next) => { currentEntry = structuredClone(next); },
      });

      const initial = await ui.invoke!(MODEL_SETTINGS_PANEL, 'pricing-state', [{ name: 'official' }]) as ModelSettings;
      expect(initial.historyMedia).toBe('auto');
      expect(initial.effectiveHistoryMedia).toBe('all');
      expect(initial.isOfficialGemini).toBe(true);

      const savedLatest = await ui.invoke!(MODEL_SETTINGS_PANEL, 'history-media-save', [{ name: 'official', mode: 'latest' }]) as ModelSettings;
      expect(savedLatest.historyMedia).toBe('latest');
      expect(savedLatest.effectiveHistoryMedia).toBe('latest');
      expect(currentEntry.options?.historyMedia).toBe('latest');

      // Explicit override survives preset switch to Web2API
      await ui.invoke!('gateway', 'apply-preset', [{ name: 'official', preset: 'gemini' }]);
      expect(currentEntry.options?.historyMedia).toBe('latest');

      // Resetting to 'auto' removes the option key and activates Web2API's Plan B default ('latest')
      const resetAuto = await ui.invoke!(MODEL_SETTINGS_PANEL, 'history-media-save', [{ name: 'official', mode: 'auto' }]) as ModelSettings;
      expect(resetAuto.historyMedia).toBe('auto');
      expect(resetAuto.effectiveHistoryMedia).toBe('latest');
      expect(resetAuto.isOfficialGemini).toBe(false);
      expect(currentEntry.options?.historyMedia).toBeUndefined();

      // Switching to Robin rejects history-media-save cleanly
      await ui.invoke!('gateway', 'apply-preset', [{ name: 'official', preset: 'robin' }]);
      await expect(ui.invoke!(MODEL_SETTINGS_PANEL, 'history-media-save', [{ name: 'official', mode: 'all' }]))
        .rejects.toThrow(/Robin/i);

      const saveLimit = (limit: unknown) => ui.invoke!(MODEL_SETTINGS_PANEL, 'robin-attachment-limit-save', [{ name: 'official', limit }]);
      const caps = () => ui.invoke!(MODEL_SETTINGS_PANEL, 'input-capabilities', [{ name: 'official' }]);
      await expect(caps()).resolves.toMatchObject({ robinAttachmentLimit: { value: 4, max: 10, totalMiB: 20 } });
      await expect(saveLimit(1)).resolves.toMatchObject({ robinAttachmentLimit: { value: 1 } });
      await expect(saveLimit(10)).resolves.toMatchObject({ robinAttachmentLimit: { value: 10 } });
      for (const value of [undefined, 0, 11, 1.5, '6']) await expect(saveLimit(value)).rejects.toThrow(/Robin/);
      expect(currentEntry.options?.robinMaxAttachments).toBe(10);
      await ui.invoke!('gateway', 'apply-preset', [{ name: 'official', preset: 'official' }]);
      await expect(caps()).resolves.not.toHaveProperty('robinAttachmentLimit');
      await expect(saveLimit(5)).rejects.toThrow(/Robin/);
      await ui.invoke!('gateway', 'apply-preset', [{ name: 'official', preset: 'robin' }]);
      await expect(caps()).resolves.toMatchObject({ robinAttachmentLimit: { value: 10 } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
