import { canonicalMime } from './catalog.ts';
import type { EffectiveHistoryMediaMode } from './options.ts';
import { findLatestMediaBatchStart } from './robin-stream-helpers.ts';
import type { GeminiPart, GeminiRequest } from './shim.ts';

/**
 * 18 MiB base64 soft limit for inline historical attachments when no upload endpoint
 * is configured, leaving ~2 MiB headroom under Official Gemini API's 20 MB HTTP body limit.
 */
export const OFFICIAL_INLINE_HISTORY_SOFT_LIMIT_BYTES = 18 * 1024 * 1024;

export interface PruneHistoricalInlineMediaOptions {
  mode: EffectiveHistoryMediaMode;
  /** Optional inline base64 byte budget applied when `mode === 'all'` (evicts oldest historical turns first). */
  maxInlineBytes?: number;
}

export function omittedMediaPlaceholder(mimeType: string): string {
  const norm = canonicalMime(mimeType);
  if (norm.startsWith('image/')) return '[Earlier image omitted]';
  if (norm.startsWith('audio/')) return '[Earlier audio omitted]';
  if (norm.startsWith('video/')) return '[Earlier video omitted]';
  if (norm === 'application/pdf') return '[Earlier PDF omitted]';
  return '[Earlier attachment omitted]';
}

function inlineDataBytes(parts: readonly GeminiPart[] | undefined): number {
  if (!parts?.length) return 0;
  let total = 0;
  for (const part of parts) {
    if (part.inlineData) total += part.inlineData.data.length;
  }
  return total;
}

/**
 * Prunes historical `inlineData` payloads before request encoding or attachment upload.
 *
 * - In `'latest'` mode, all `inlineData` parts in completed turns before
 *   `findLatestMediaBatchStart(request.contents)` are replaced with fixed placeholders.
 * - In `'all'` mode, historical `inlineData` parts are kept intact unless total inline
 *   base64 size exceeds `maxInlineBytes`, in which case oldest historical turns before
 *   the active batch are deterministically downgraded until the total fits within budget.
 * - Never touches active-turn media, `functionCall` / `thoughtSignature`, `functionResponse`,
 *   `thought`, or already-uploaded `fileData`, and never leaves an empty `parts: []` array.
 */
export function pruneHistoricalInlineMedia(
  request: GeminiRequest,
  options: PruneHistoricalInlineMediaOptions,
): GeminiRequest {
  const cutoff = findLatestMediaBatchStart(request.contents);
  if (cutoff <= 0) return request;

  if (options.mode === 'latest') {
    let changed = false;
    const contents = request.contents.map((turn, index) => {
      if (index >= cutoff) return turn;
      if (!turn.parts.some(part => Boolean(part.inlineData))) return turn;
      changed = true;
      const parts: GeminiPart[] = turn.parts.map(part => (
        part.inlineData
          ? { text: omittedMediaPlaceholder(part.inlineData.mimeType) }
          : part
      ));
      return { ...turn, parts };
    });
    return changed ? { ...request, contents } : request;
  }

  const maxInlineBytes = options.maxInlineBytes;
  if (maxInlineBytes === undefined || !Number.isFinite(maxInlineBytes) || maxInlineBytes <= 0) {
    return request;
  }

  let totalBytes = inlineDataBytes(request.systemInstruction?.parts);
  for (const turn of request.contents) {
    totalBytes += inlineDataBytes(turn.parts);
  }
  if (totalBytes <= maxInlineBytes) return request;

  let changed = false;
  const contents = request.contents.map((turn, index) => {
    if (index >= cutoff || totalBytes <= maxInlineBytes) return turn;
    if (!turn.parts.some(part => Boolean(part.inlineData))) return turn;
    let turnChanged = false;
    const parts: GeminiPart[] = turn.parts.map(part => {
      if (!part.inlineData || totalBytes <= maxInlineBytes) return part;
      totalBytes -= part.inlineData.data.length;
      turnChanged = true;
      changed = true;
      return { text: omittedMediaPlaceholder(part.inlineData.mimeType) };
    });
    return turnChanged ? { ...turn, parts } : turn;
  });

  return changed ? { ...request, contents } : request;
}
