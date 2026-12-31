import { createHash } from 'node:crypto';
import type { ToolSchema } from 'cortico/core/types.ts';
import type { Response } from 'cortico/protocol/open-responses/index.ts';
import { estimateTokens } from 'cortico/protocol/open-responses/tokens.ts';
import type { NativeChatMessage } from 'cortico/providers/transport/native-types.ts';
import { canonicalMime } from './catalog.ts';
import type { RobinContinuation } from './robin-grpc.ts';
import type { GeminiRequest } from './shim.ts';
import { record } from './state.ts';

export const ROBIN_SESSION_MAX_ENTRIES = 16;
export const ROBIN_SESSION_IDLE_TTL_MS = 60 * 60_000;
export const ROBIN_SESSION_MAX_AGE_MS = 180 * 60_000;
export const ROBIN_SESSION_MAX_DEPTH = 25;
export const ROBIN_SESSION_MAX_IMAGES = 4;

export type RobinSessionColdReason =
  | 'no-cursor'
  | 'ttl-expired'
  | 'max-age-expired'
  | 'depth-limit'
  | 'media-limit'
  | 'model-changed'
  | 'thinking-changed'
  | 'system-changed'
  | 'tools-changed'
  | 'prefix-drift'
  | 'assistant-mismatch'
  | 'empty-delta'
  | 'forced-cold';

export interface RobinSessionDescriptor {
  sessionKey: string;
  diagnostic?: boolean;
  systemHash: string;
  toolsHash: string;
  /** Canonical hashes of non-system dialog messages BEFORE `historyMedia: 'latest'` pruning and `user` turn merging. */
  dialogHashes: readonly string[];
  /** Builds a delta `GeminiRequest` containing only `dialogMessages.slice(startIndex)` (resolving tool names from full history). */
  buildDeltaRequest: (startIndex: number) => GeminiRequest;
  /** Full logical context token estimate so Cortico's `anchor` context meter stays accurate on continuation turns. */
  fullContextEstTokens: number;
  /** Approximate UTF-8 byte size of the full logical context for diagnostic receipts. */
  fullContextBytes: number;
}

export interface RobinSessionCursor {
  sessionKey: string;
  accountId: string;
  conversationId: string;
  turnResponseId: string;
  choiceId: string;
  model: string;
  thinkingLevel: number;
  resolvedModeCategory?: number;
  systemHash: string;
  toolsHash: string;
  /** Number of non-system dialog messages sent BEFORE the last assistant reply. */
  syncedDialogCount: number;
  /** Cumulative hash of `dialogHashes[0 .. syncedDialogCount - 1]`. */
  syncedPrefixHash: string;
  /** Canonical hash of the assistant reply delivered to Cortico on that turn (`dialogHashes[syncedDialogCount]`). */
  expectedAssistantHash: string;
  turnDepth: number;
  /** Cumulative image attachments already sent into this temporary Robin conversation. */
  cumulativeImages: number;
  createdAt: number;
  lastUsedAt: number;
}

export type RobinSessionPlan =
  | {
    mode: 'continue';
    continuation: RobinContinuation;
    deltaStartIndex: number;
    deltaInput: GeminiRequest;
    turnDepth: number;
    previousImages: number;
    fullContextEstTokens: number;
    fullContextBytes: number;
  }
  | {
    mode: 'cold';
    reason: RobinSessionColdReason;
    fullContextEstTokens: number;
    fullContextBytes: number;
  };

export interface RobinSessionCommitInput {
  sessionKey: string;
  accountId: string;
  continuation: RobinContinuation;
  model: string;
  thinkingLevel: number;
  resolvedModeCategory?: number;
  systemHash: string;
  toolsHash: string;
  dialogHashes: readonly string[];
  expectedAssistantHash: string;
  previousDepth?: number;
  previousImages?: number;
  turnImages?: number;
  now?: number;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function canonicalizeToolArgs(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '{}';
  try {
    return JSON.stringify(JSON.parse(trimmed));
  } catch {
    return trimmed;
  }
}

/**
 * Computes a deterministic pre-pruning fingerprint for a single `NativeChatMessage`.
 *
 * - Excludes `reasoning_content` because Robin strips `part.thought` on replay and
 *   Cortico's `keepPastThinking` toggle must not break prefix continuity.
 * - Represents `blobs` by `(handle, canonicalMime)` and inline `parts` media by SHA-256
 *   so `historyMedia: 'latest'` placeholder substitution never causes false prefix drift.
 */
export function hashCanonicalMessage(message: NativeChatMessage): string {
  const parts = message.parts?.map(part => {
    const type = typeof part.type === 'string' ? part.type : '';
    if (type === 'text' && typeof part.text === 'string') {
      return { type: 'text', text: part.text };
    }
    if (type === 'image_url') {
      const url = record(part.image_url)?.url;
      return { type: 'image_url', sha256: typeof url === 'string' ? sha256(url) : '' };
    }
    if (type === 'file') {
      const file = record(part.file);
      const data = file?.file_data;
      const filename = typeof file?.filename === 'string' ? file.filename : '';
      return { type: 'file', filename, sha256: typeof data === 'string' ? sha256(data) : '' };
    }
    return part;
  });
  const blobs = message.blobs?.map(blob => ({
    handle: blob.handle,
    mime: canonicalMime(blob.mime),
  }));
  const toolCalls = message.tool_calls?.map(call => ({
    id: call.id,
    name: call.function.name,
    arguments: canonicalizeToolArgs(call.function.arguments),
  }));
  return sha256(JSON.stringify({
    role: message.role,
    ...(message.head ? { head: true } : {}),
    content: message.content ?? '',
    ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
    ...(toolCalls?.length ? { tool_calls: toolCalls } : {}),
    ...(parts?.length ? { parts } : {}),
    ...(blobs?.length ? { blobs } : {}),
  }));
}

/**
 * Computes the exact canonical assistant hash matching how Cortico's `nativeChatInput()`
 * will replay `response.output` on the subsequent turn (grouping all assistant text +
 * `function_call` items while excluding `reasoning` items).
 */
export function hashAssistantResponse(response: Response): string | null {
  let content = '';
  const toolCalls: NonNullable<NativeChatMessage['tool_calls']> = [];
  for (const item of response.output ?? []) {
    if (item.type === 'message' && item.role === 'assistant') {
      if (typeof item.content === 'string') {
        content += item.content;
      } else if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if ('text' in part && typeof part.text === 'string') content += part.text;
          else if ('refusal' in part && typeof part.refusal === 'string') content += part.refusal;
        }
      }
    } else if (item.type === 'function_call') {
      toolCalls.push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments },
      });
    }
  }
  if (!content && toolCalls.length === 0) return null;
  const synthetic: NativeChatMessage = {
    role: 'assistant',
    content,
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
  };
  return hashCanonicalMessage(synthetic);
}

export function hashTools(tools: readonly ToolSchema[] | undefined): string {
  if (!tools?.length) return 'none';
  return sha256(JSON.stringify(tools.map(t => ({
    name: t.name,
    description: t.description ?? '',
    parameters: t.parameters ?? {},
  }))));
}

export function hashSystemMessages(messages: readonly NativeChatMessage[]): string {
  const sys = messages.filter(m => m.role === 'system');
  if (!sys.length) return 'none';
  return sha256(sys.map(hashCanonicalMessage).join('\n'));
}

export function cumulativePrefixHash(dialogHashes: readonly string[], count: number): string {
  if (count <= 0) return 'empty';
  return sha256(dialogHashes.slice(0, count).join('\n'));
}

/**
 * Fast, deterministic full-context token & byte estimator over the canonical message array
 * and tool definitions so continuation turns report truthful logical context size to Cortico.
 */
export function estimateCanonicalContextMetrics(
  messages: readonly NativeChatMessage[],
  tools: readonly ToolSchema[] | undefined,
): { estTokens: number; estBytes: number } {
  let textTokens = 0;
  let bytes = 0;
  let mediaTokens = 0;
  const addText = (text: string) => {
    if (!text) return;
    textTokens += estimateTokens(text);
    bytes += Buffer.byteLength(text, 'utf8');
  };
  for (const msg of messages) {
    if (msg.content) addText(msg.content);
    if (msg.tool_calls) {
      for (const call of msg.tool_calls) {
        addText(`${call.function.name}${call.function.arguments}`);
        textTokens += 8;
        bytes += 32;
      }
    }
    if (msg.parts) {
      for (const part of msg.parts) {
        if (part.type === 'text' && typeof part.text === 'string') {
          addText(part.text);
        } else if (part.type === 'image_url') {
          mediaTokens += 258;
        } else if (part.type === 'file') {
          mediaTokens += 512;
        }
      }
    }
    if (msg.blobs) {
      for (const blob of msg.blobs) {
        const mime = canonicalMime(blob.mime);
        mediaTokens += mime.startsWith('image/') ? 258 : 512;
      }
    }
    // Account for Robin role markers (`[User]\n`, `[Assistant]\n`, `[Caller Tool Result]\n`).
    textTokens += 6;
    bytes += 24;
  }
  if (tools?.length) {
    const toolsJson = JSON.stringify(tools.map(t => ({
      name: t.name,
      description: t.description ?? '',
      parameters: t.parameters ?? {},
    })));
    addText(toolsJson);
    // Approximate ROBIN_TOOL_PROTOCOL wrapper overhead.
    textTokens += 160;
    bytes += 650;
  }
  return { estTokens: textTokens + mediaTokens, estBytes: bytes };
}

function countRequestImages(request: GeminiRequest): number {
  let count = 0;
  for (const turn of request.contents) {
    for (const part of turn.parts) {
      const mime = part.inlineData?.mimeType ?? part.fileData?.mimeType;
      if (mime && canonicalMime(mime).startsWith('image/')) count += 1;
    }
  }
  return count;
}

export class RobinSessionCache {
  onRetire?: (cid: string) => void;
  private drop(key: string) {
    const old=this.cursors.get(key);
    this.cursors.delete(key);
    if (old) this.onRetire?.(old.conversationId);
  }

  forget(cid?: string) {
    for (const [k,v] of this.cursors) {
      if (cid === undefined) this.drop(k);
      else if (v.conversationId===cid) this.cursors.delete(k);
    }
  }

  retireOthers(sessionKey: string, account: string) {
    for (const [k,v] of this.cursors) if (v.sessionKey===sessionKey && v.accountId!==account) this.drop(k);
  }
  private readonly cursors = new Map<string, RobinSessionCursor>();
  private readonly maxEntries: number;
  private readonly idleTtlMs: number;
  private readonly maxAgeMs: number;
  private readonly maxDepth: number;
  private readonly maxImages: number;

  constructor(options?: { maxEntries?: number; idleTtlMs?: number; maxAgeMs?: number; maxDepth?: number; maxImages?: number }) {
    this.maxEntries = options?.maxEntries ?? ROBIN_SESSION_MAX_ENTRIES;
    this.idleTtlMs = options?.idleTtlMs ?? ROBIN_SESSION_IDLE_TTL_MS;
    this.maxAgeMs = options?.maxAgeMs ?? ROBIN_SESSION_MAX_AGE_MS;
    this.maxDepth = options?.maxDepth ?? ROBIN_SESSION_MAX_DEPTH;
    this.maxImages = options?.maxImages ?? ROBIN_SESSION_MAX_IMAGES;
  }

  private key(sessionKey: string, accountId: string): string {
    return `${sessionKey}::${accountId}`;
  }

  private pruneExpired(now: number): void {
    for (const [k, cursor] of this.cursors) {
      if (now - cursor.lastUsedAt > this.idleTtlMs || now - cursor.createdAt > this.maxAgeMs) {
        this.drop(k);
      }
    }
    while (this.cursors.size > this.maxEntries) {
      const oldest = this.cursors.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
  }

  private checkCursorMatch(
    cursor: RobinSessionCursor,
    descriptor: RobinSessionDescriptor,
    model: string,
    thinkingLevel: number,
    now: number,
  ): { ok: true; deltaStartIndex: number } | { ok: false; reason: RobinSessionColdReason } {
    if (now - cursor.lastUsedAt > this.idleTtlMs) return { ok: false, reason: 'ttl-expired' };
    if (now - cursor.createdAt > this.maxAgeMs) return { ok: false, reason: 'max-age-expired' };
    if (cursor.turnDepth >= this.maxDepth) return { ok: false, reason: 'depth-limit' };
    if (cursor.cumulativeImages >= this.maxImages) return { ok: false, reason: 'media-limit' };
    if (cursor.model !== model) return { ok: false, reason: 'model-changed' };
    if (cursor.thinkingLevel !== thinkingLevel) return { ok: false, reason: 'thinking-changed' };
    if (cursor.systemHash !== descriptor.systemHash) return { ok: false, reason: 'system-changed' };
    if (cursor.toolsHash !== descriptor.toolsHash) return { ok: false, reason: 'tools-changed' };
    if (descriptor.dialogHashes.length <= cursor.syncedDialogCount + 1) {
      return { ok: false, reason: 'prefix-drift' };
    }
    const prefixHash = cumulativePrefixHash(descriptor.dialogHashes, cursor.syncedDialogCount);
    if (prefixHash !== cursor.syncedPrefixHash) {
      return { ok: false, reason: 'prefix-drift' };
    }
    if (descriptor.dialogHashes[cursor.syncedDialogCount] !== cursor.expectedAssistantHash) {
      return { ok: false, reason: 'assistant-mismatch' };
    }
    return { ok: true, deltaStartIndex: cursor.syncedDialogCount + 1 };
  }

  /**
   * Finds the best existing sticky account from `candidates` that holds a valid,
   * prefix-matching cursor for this session and passes the caller's health predicate.
   */
  findStickyAccount(
    descriptor: RobinSessionDescriptor,
    model: string,
    thinkingLevel: number,
    candidates: readonly (string | undefined)[],
    isHealthy: (accountId: string) => boolean,
    now = Date.now(),
  ): string | undefined {
    if (descriptor.diagnostic) return undefined;
    this.pruneExpired(now);
    let best: { accountId: string; lastUsedAt: number } | undefined;
    for (const candidate of candidates) {
      if (!candidate || !isHealthy(candidate)) continue;
      const cursor = this.cursors.get(this.key(descriptor.sessionKey, candidate));
      if (!cursor) continue;
      const check = this.checkCursorMatch(cursor, descriptor, model, thinkingLevel, now);
      if (!check.ok) continue;
      if (!best || cursor.lastUsedAt > best.lastUsedAt) {
        best = { accountId: candidate, lastUsedAt: cursor.lastUsedAt };
      }
    }
    return best?.accountId;
  }

  plan(
    descriptor: RobinSessionDescriptor,
    accountId: string,
    model: string,
    thinkingLevel: number,
    opts?: { forceCold?: boolean; now?: number },
  ): RobinSessionPlan {
    const now = opts?.now ?? Date.now();
    const { fullContextEstTokens, fullContextBytes } = descriptor;
    if (opts?.forceCold) {
      return { mode: 'cold', reason: 'forced-cold', fullContextEstTokens, fullContextBytes };
    }
    if (descriptor.diagnostic) {
      return { mode: 'cold', reason: 'no-cursor', fullContextEstTokens, fullContextBytes };
    }
    const cacheKey = this.key(descriptor.sessionKey, accountId);
    const cursor = this.cursors.get(cacheKey);
    if (!cursor) {
      return { mode: 'cold', reason: 'no-cursor', fullContextEstTokens, fullContextBytes };
    }
    const check = this.checkCursorMatch(cursor, descriptor, model, thinkingLevel, now);
    if (!check.ok) {
      this.drop(cacheKey);
      return { mode: 'cold', reason: check.reason, fullContextEstTokens, fullContextBytes };
    }
    const deltaInput = descriptor.buildDeltaRequest(check.deltaStartIndex);
    if (!deltaInput.contents.length) {
      this.drop(cacheKey);
      return { mode: 'cold', reason: 'empty-delta', fullContextEstTokens, fullContextBytes };
    }
    const deltaImages = countRequestImages(deltaInput);
    if (deltaImages > 0 && cursor.cumulativeImages + deltaImages >= this.maxImages) {
      this.drop(cacheKey);
      return { mode: 'cold', reason: 'media-limit', fullContextEstTokens, fullContextBytes };
    }
    return {
      mode: 'continue',
      continuation: {
        conversationId: cursor.conversationId,
        turnResponseId: cursor.turnResponseId,
        choiceId: cursor.choiceId,
      },
      deltaStartIndex: check.deltaStartIndex,
      deltaInput,
      turnDepth: cursor.turnDepth + 1,
      previousImages: cursor.cumulativeImages,
      fullContextEstTokens,
      fullContextBytes,
    };
  }

  commit(input: RobinSessionCommitInput): void {
    const now = input.now ?? Date.now();
    const cacheKey = this.key(input.sessionKey, input.accountId);
    const syncedDialogCount = input.dialogHashes.length;
    const existing = this.cursors.get(cacheKey);
    const createdAt = existing
      && existing.accountId === input.accountId
      && existing.conversationId === input.continuation.conversationId
      ? existing.createdAt
      : now;
    const cursor: RobinSessionCursor = {
      sessionKey: input.sessionKey,
      accountId: input.accountId,
      conversationId: input.continuation.conversationId,
      turnResponseId: input.continuation.turnResponseId,
      choiceId: input.continuation.choiceId,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      ...(input.resolvedModeCategory !== undefined ? { resolvedModeCategory: input.resolvedModeCategory } : {}),
      systemHash: input.systemHash,
      toolsHash: input.toolsHash,
      syncedDialogCount,
      syncedPrefixHash: cumulativePrefixHash(input.dialogHashes, syncedDialogCount),
      expectedAssistantHash: input.expectedAssistantHash,
      turnDepth: (input.previousDepth ?? 0) + 1,
      cumulativeImages: (input.previousImages ?? 0) + (input.turnImages ?? 0),
      createdAt,
      lastUsedAt: now,
    };
    if (existing?.conversationId !== cursor.conversationId) this.drop(cacheKey);
    else this.cursors.delete(cacheKey);
    this.cursors.set(cacheKey, cursor);
    this.pruneExpired(now);
  }

  invalidate(sessionKey: string, accountId: string): void {
    this.drop(this.key(sessionKey, accountId));
  }

  invalidateAccount(accountId: string): void {
    const suffix = `::${accountId}`;
    for (const k of this.cursors.keys()) {
      if (k.endsWith(suffix)) this.drop(k);
    }
  }

  isActiveConversation(conversationId: string): boolean {
    for (const cursor of this.cursors.values()) {
      if (cursor.conversationId === conversationId) return true;
    }
    return false;
  }

  get size(): number {
    return this.cursors.size;
  }
}
