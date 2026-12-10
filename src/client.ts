import type { RobinIdleSample } from './robin-idle-shadow.ts';
import { createHash } from 'node:crypto';
import { estimateTokens } from 'cortico/protocol/open-responses/tokens.ts';
import { requestJson } from 'cortico/providers/transport/response-http.ts';
import { canonicalMime } from './catalog.ts';
import { gatewayFrames } from './frames.ts';
import { createHttp2Connector, createProxyFetchFor, type Http2Connector } from './http.ts';
import {
  isOfficialGeminiBaseUrl,
  resolveEffectiveHistoryMedia,
  type EffectiveHistoryMediaMode,
  type HistoryMediaMode,
} from './options.ts';
import {
  OFFICIAL_INLINE_HISTORY_SOFT_LIMIT_BYTES,
  pruneHistoricalInlineMedia,
} from './media-history.ts';
import { GatewayError, inspectHttpError, isRobinTermsError, SerialQueue, sleepAbortable } from './queue.ts';
import {
  isRobinGrpcRoute,
  resolveRobinAttachmentMime,
  resolveRobinMode,
  ROBIN_GRPC_PROCESS_QUERY,
  ROBIN_MAX_ATTACHMENT_BYTES,
  ROBIN_MAX_ATTACHMENTS_PER_REQUEST,
  ROBIN_NATIVE_ATTACHMENT_MIMES,
  streamRobinGrpc,
  uploadRobinAttachments,
  type RobinContinuation,
  type RobinGrpcStreamSummary,
  type RobinRoutingObservation,
  type RobinUploadedAttachment,
} from './robin-grpc.ts';
import { knownRobinModel } from './robin-models.ts';
import {
  RobinSessionCache,
  type RobinSessionDescriptor,
  type RobinSessionPlan,
} from './robin-session-cache.ts';
import {
  areToolCallsEquivalent,
  classifyRobinCannedRejection,
  computeUnemittedProseSuffix,
  countToolCallDivergences,
  findLatestMediaBatchStart,
  findPlainTextResyncOffset,
  longestCommonPrefix,
  resolveRobinStreamEnd,
  resolveRobinStreamTimeouts,
  RobinAttemptTracker,
  shouldHoldRobinCannedCandidate,
  type RobinAttemptRouting,
  type RobinToolCallIntegrity,
  type RobinToolCallTelemetry,
} from './robin-stream-helpers.ts';
import {
  decodeGatewayEvent, normalizeRobinFrameText, parseToolCallsFromSnapshot,
  restoreRobinPlainTextPoison, RobinPartFilter, toGeminiRequest, toRobinContinuationRequest,
  toRobinRequest, toRpcRequest, ToolCallStream,
  type FunctionCall, type GatewayEvent, type GatewayProtocol, type GeminiChunk, type GeminiPart,
  type GeminiRequest, type ToolCallRepairStrategy, type ToolCallSnapshotResult, type UploadAttachment,
} from './shim.ts';
import { httpUrl, isTestFastCutArmed, record } from './state.ts';

export {
  classifyRobinCannedRejection,
  findLatestMediaBatchStart,
  resolveRobinStreamTimeouts,
  shouldHoldRobinCannedCandidate,
  type RobinAttemptRouting,
  type RobinToolCallIntegrity,
  type RobinToolCallTelemetry,
};

export interface GatewayAuthProvider {
  accessToken(force?: boolean): Promise<string>;
  enabled?: () => boolean;
  selectAccounts?: (model?: string, signal?: AbortSignal) => string[] | Promise<string[]>;
  isAccountCoolingDown?: (accountId: string) => boolean;
  isAccountStickyHealthy?: (accountId: string, model?: string) => boolean;
  accessTokenFor?: (accountId: string, force?: boolean) => Promise<string>;
  onAccountSuccess?: (accountId: string, preserveHardStatus?: boolean) => void;
  onAccountFailure?: (accountId: string, status: number | null, detail?: string) => void;
  onAccountDowngrade?: (accountId: string, detail: string) => void;
}

export interface GatewayClientOptions {
  baseUrl: string;
  protocol?: GatewayProtocol;
  generationEndpoint?: string;
  uploadEndpoint?: string;
  robinUploadOrigin?: string;
  deleteEndpoint?: string;
  conversationHeader?: string;
  headers?: ConstructorParameters<typeof Headers>[0];
  resolveHeaders?: () => Headers;
  auth?: GatewayAuthProvider;
  authHeader?: string;
  authPrefix?: string;
  temporaryChat?: boolean;
  historyMedia?: HistoryMediaMode;
  uploadAttachment?: UploadAttachment;
  deleteConversation?: (conversationId: string) => Promise<void>;
  encodeRequest?: (request: GeminiRequest, upload: UploadAttachment | undefined, temporaryChat: boolean) => Promise<unknown>;
  decodeEvent?: (payload: unknown) => GatewayEvent;
  resolveRobinModeCategory?: (model: string, accountId?: string) => number | undefined;
  strictModelRouting?: boolean;
  /** Deliver usable output on its observed route, including incomplete responses. */
  acceptRoutedOutput?: boolean;
  estimateRobinTokens?: boolean | (() => boolean);
  robinStatefulSession?: boolean | (() => boolean);
  robinSessionCache?: RobinSessionCache;
  onRobinRouteChange?: (observation: RobinRoutingObservation, accountId?: string) => void;
  onAcceptedRobinOutput?: (model: string, accountId: string, changed: boolean, confirmedMatch: boolean) => void;
  onRobinRouting?: (
    observation: RobinRoutingObservation,
    accountId?: string,
    accepting?: boolean,
    confirmedChange?: boolean,
  ) => void;
  onRobinTransientError?: (info: { accountId?: string; detail: string; action: 'failover' | 'retry' | 'fail' }) => void;
  onRobinAttemptSettled?: (info: {
    accountId?: string;
    model: string;
    elapsedMs: number;
    completed: boolean;
    aborted: boolean;
    robinRouting: RobinAttemptRouting;
  }) => void;
  onToolCallRepair?: (info: { name: string; strategy: ToolCallRepairStrategy }) => void;
  onRobinToolCallTelemetry?: (info: RobinToolCallTelemetry) => void;
  onCleanupError?: (error: unknown) => void;
  proxyUrl?: string;
  robinFirstProgressTimeoutMs?: number;
  robinIdleShadow?: boolean;
  onRobinIdleShadow?: (sample: RobinIdleSample) => void;
  robinCompletedGraceMs?: number;
  robinTextIdleTimeoutMs?: number;
  robinOpenToolIdleTimeoutMs?: number;
  robinToolIdleTimeoutMs?: number;
  robinEndTurnIdleTimeoutMs?: number;
  robinTransientRetryDelayMs?: number;
  fetch?: typeof fetch;
  connectHttp2?: Http2Connector;
}

export interface GatewayAttempt {
  startedAt: string;
  elapsedMs: number;
  status: number | null;
  requestId: string | null;
  completed: boolean;
  robinRouting?: RobinAttemptRouting;
}

export interface RobinSessionCommitHandle {
  commit: (assistantHash: string) => void;
  invalidate: () => void;
}

export interface GatewayStreamOptions {
  signal?: AbortSignal;
  onAttempt?: (attempt: GatewayAttempt) => void;
  session?: RobinSessionDescriptor;
  onSessionCandidate?: (handle: RobinSessionCommitHandle) => void;
}

function endpoint(base: string, route: string): URL {
  return httpUrl(new URL(route, base.replace(/\/+$/, '') + '/').href);
}

async function checkResponse(response: Response, operation: string): Promise<void> {
  if (response.ok) return;
  const info = await inspectHttpError(response);
  throw new GatewayError(info.status, operation, {
    ...(info.detail ? { detail: info.detail } : {}),
    body: info.body,
  });
}

const ROBIN_UPLOAD_CACHE_TTL_MS = 10 * 60_000;
const ROBIN_UPLOAD_CACHE_MAX = 32;
/**
 * Trailing `(conversationId, turnResponseId)` cursor metadata often arrives >1s after the first
 * `completed: true` frame on real Robin streams. Extend the post-completion grace window only while
 * stateful session continuation is active and those IDs have not yet arrived.
 */
const ROBIN_STATEFUL_CURSOR_GRACE_MS = 6_000;

/**
 * TEST-ONLY fast-cut hook, armed either by the WebUI advanced-connection toggle (process-local) or
 * by env `CORTICO_GEMINI_GATEWAY_TEST_FAST_CUT=1`. When active every Robin stream closes 50ms after
 * `completed: true` and the session-cursor grace is dropped, so a turn can end before Robin commits
 * it. It exists solely to reproduce an upstream billing/accounting discrepancy for a bug report; it
 * is intentionally absent from the persisted config schema, `describe.json` and the marketplace UI.
 */
const TEST_FAST_CUT_ENV = 'CORTICO_GEMINI_GATEWAY_TEST_FAST_CUT';
const TEST_FAST_CUT_GRACE_MS = 50;
let testFastCutAnnounced = false;

class RobinTransientError extends GatewayError {
  constructor(status: number, detail: string) {
    super(status, 'generation', { detail });
  }
}

class RobinDowngradeError extends GatewayError {
  readonly detail: string;

  constructor(detail: string) {
    super(409, 'generation', { detail: `Robin routing differed from requested model (${detail})` });
    this.detail = detail;
  }
}

class RobinContinuationFallbackError extends Error {
  readonly reason: 'cid-mismatch' | 'missing-cid';

  constructor(reason: 'cid-mismatch' | 'missing-cid', detail: string) {
    super(detail);
    this.name = 'RobinContinuationFallbackError';
    this.reason = reason;
  }
}

function findFirstToolMarkupOffset(text: string, fromIndex: number): number {
  const start = Math.max(0, fromIndex);
  const openIdx = text.indexOf('<tool_call>', start);
  const closeIdx = text.indexOf('</tool_call>', start);
  let earliest = Infinity;
  if (openIdx >= 0) earliest = Math.min(earliest, openIdx);
  if (closeIdx >= 0) earliest = Math.min(earliest, closeIdx);
  const openTag = '<tool_call>';
  for (let len = Math.min(openTag.length - 1, text.length - start); len > 0; len--) {
    if (text.endsWith(openTag.slice(0, len))) {
      earliest = Math.min(earliest, text.length - len);
      break;
    }
  }
  return earliest;
}

function hasTrailingOpenToolMarkup(text: string): boolean {
  const lastOpen = text.lastIndexOf('<tool_call>');
  const lastClose = text.lastIndexOf('</tool_call>');
  if (lastOpen >= 0 && lastOpen > lastClose) return true;
  const openTag = '<tool_call>';
  for (let len = Math.min(openTag.length - 1, text.length); len > 0; len--) {
    if (text.endsWith(openTag.slice(0, len))) return true;
  }
  return false;
}

export class GatewayClient {
  private readonly queue = new SerialQueue();
  private readonly request: typeof fetch;
  private readonly h2Connector: Http2Connector;
  private readonly protocol: GatewayProtocol;
  private readonly base: string;
  private readonly options: GatewayClientOptions;
  private readonly robinAttachmentCache = new Map<string, { blobId: string; mimeType: string; expiresAt: number }>();
  private readonly robinSessions: RobinSessionCache;

  constructor(options: GatewayClientOptions) {
    this.options = options;
    this.base = httpUrl(options.baseUrl).href;
    this.request = options.fetch ?? createProxyFetchFor(options.proxyUrl);
    this.h2Connector = options.connectHttp2 ?? createHttp2Connector(options.proxyUrl);
    this.protocol = options.protocol ?? 'rpc';
    this.robinSessions = options.robinSessionCache ?? new RobinSessionCache();
  }

  get gatewayProtocol(): GatewayProtocol {
    return this.protocol;
  }

  get effectiveHistoryMedia(): EffectiveHistoryMediaMode {
    return resolveEffectiveHistoryMedia(this.protocol, this.base, this.options.historyMedia);
  }

  isRobinStatefulSessionEnabled(): boolean {
    return typeof this.options.robinStatefulSession === 'function'
      ? Boolean(this.options.robinStatefulSession())
      : Boolean(this.options.robinStatefulSession);
  }

  get sessionCache(): RobinSessionCache {
    return this.robinSessions;
  }

  private async headers(force: boolean, accountId?: string): Promise<Headers> {
    const headers = this.options.resolveHeaders
      ? new Headers(this.options.resolveHeaders())
      : new Headers(this.options.headers);
    if (this.options.auth && (!this.options.auth.enabled || this.options.auth.enabled())) {
      const token = accountId && this.options.auth.accessTokenFor
        ? await this.options.auth.accessTokenFor(accountId, force)
        : await this.options.auth.accessToken(force);
      headers.set(this.options.authHeader ?? 'Authorization', `${this.options.authPrefix ?? 'Bearer '}${token}`);
    }
    return headers;
  }

  private upload(headers: Headers, signal: AbortSignal): UploadAttachment | undefined {
    if (this.options.uploadAttachment) return this.options.uploadAttachment;
    const route = this.options.uploadEndpoint;
    if (!route) return undefined;
    return async (blob, mimeType) => {
      const uploadHeaders = new Headers(headers);
      uploadHeaders.delete('Content-Type');
      const body = new FormData();
      body.set('file', blob, 'attachment');
      body.set('mimeType', mimeType);
      const response = await this.request(endpoint(this.base, route), {
        method: 'POST', headers: uploadHeaders, body, signal, redirect: 'error',
      });
      await checkResponse(response, 'attachment upload');
      const data = record(await response.json());
      const id = data?.id ?? data?.attachmentId ?? data?.attachment_id ?? data?.fileUri;
      if (typeof id !== 'string' || !id.trim()) throw new Error('Gateway attachment upload response requires an ID');
      return id;
    };
  }

  private async cleanup(conversations: Set<string>, headers: Headers): Promise<void> {
    for (const id of conversations) {
      try {
        if (this.options.deleteConversation) await this.options.deleteConversation(id);
        else if (this.options.deleteEndpoint) {
          if (id === '.' || id === '..') throw new Error('Invalid gateway conversation ID for a cleanup URL');
          if (this.options.deleteEndpoint.includes('{conversationId}')) {
            const url = endpoint(this.base, this.options.deleteEndpoint.replaceAll('{conversationId}', encodeURIComponent(id)));
            const response = await this.request(url, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(5_000) });
            await checkResponse(response, 'conversation cleanup');
            await response.body?.cancel();
          } else {
            const url = endpoint(this.base, this.options.deleteEndpoint);
            const postHeaders = new Headers(headers);
            postHeaders.set('Content-Type', 'application/json');
            const response = await this.request(url, {
              method: 'POST', headers: postHeaders, body: JSON.stringify({ conversationId: id }),
              redirect: 'error', signal: AbortSignal.timeout(5_000),
            });
            await checkResponse(response, 'conversation cleanup');
            await response.body?.cancel();
          }
        }
      } catch (error) {
        this.options.onCleanupError?.(error);
      }
    }
  }

  resolveGenerationRoute(): string {
    if (this.options.generationEndpoint) return this.options.generationEndpoint;
    if (this.protocol === 'gemini') return 'v1beta/models/{model}:streamGenerateContent?alt=sse';
    if (this.protocol === 'robin') {
      if (this.base.startsWith('https://') && (!this.options.fetch || Boolean(this.options.connectHttp2))) {
        return ROBIN_GRPC_PROCESS_QUERY;
      }
      return '$rpc/assistant.mobile.robin.RobinService/StreamGenerate';
    }
    return 'generate?$alt=json';
  }

  private pruneRobinAttachmentCache(now = Date.now()): void {
    for (const [key, entry] of this.robinAttachmentCache) {
      if (entry.expiresAt <= now) this.robinAttachmentCache.delete(key);
    }
    while (this.robinAttachmentCache.size > ROBIN_UPLOAD_CACHE_MAX) {
      const oldest = this.robinAttachmentCache.keys().next().value;
      if (oldest === undefined) break;
      this.robinAttachmentCache.delete(oldest);
    }
  }

  private clearRobinAttachmentCacheFor(accountId?: string): void {
    const prefix = `${accountId ?? 'default'}:`;
    for (const key of this.robinAttachmentCache.keys()) {
      if (key.startsWith(prefix)) this.robinAttachmentCache.delete(key);
    }
  }

  private async prepareRobinGrpcAttachments(
    input: GeminiRequest,
    headers: Headers,
    signal: AbortSignal,
    accountId?: string,
  ): Promise<{ request: GeminiRequest; uploader: UploadAttachment | undefined }> {
    const customUploader = this.upload(headers, signal);
    if (customUploader) return { request: input, uploader: customUploader };

    const accountPrefix = `${accountId ?? 'default'}:`;
    type InlineCandidate = {
      section: 'system' | 'turn';
      turnIndex: number;
      partIndex: number;
      bytes: Buffer;
      mimeType: string | null;
      cacheKey: string;
    };

    const candidates: InlineCandidate[] = [];
    const collect = (section: 'system' | 'turn', turnIndex: number, parts: readonly GeminiPart[]) => {
      for (let partIndex = 0; partIndex < parts.length; partIndex++) {
        const inline = parts[partIndex].inlineData;
        if (!inline) continue;
        const bytes = Buffer.from(inline.data, 'base64');
        const detected = bytes.length ? resolveRobinAttachmentMime(bytes, inline.mimeType) : null;
        const hash = detected ? createHash('sha256').update(detected).update(':').update(bytes).digest('hex') : '';
        candidates.push({
          section,
          turnIndex,
          partIndex,
          bytes,
          mimeType: detected,
          cacheKey: hash ? `${accountPrefix}${hash}` : '',
        });
      }
    };
    if (input.systemInstruction?.parts) collect('system', -1, input.systemInstruction.parts);
    input.contents.forEach((turn, turnIndex) => collect('turn', turnIndex, turn.parts));
    if (!candidates.length) return { request: input, uploader: undefined };

    const batchStartIndex = findLatestMediaBatchStart(input.contents);
    const keptKeys = new Set<string>();
    const keptList: InlineCandidate[] = [];
    let totalBytes = 0;
    for (let i = candidates.length - 1; i >= 0; i--) {
      const candidate = candidates[i];
      if (!candidate.mimeType) continue;
      if (candidate.section !== 'turn' || candidate.turnIndex < batchStartIndex) continue;
      if (keptList.length >= ROBIN_MAX_ATTACHMENTS_PER_REQUEST) continue;
      if (totalBytes + candidate.bytes.length > ROBIN_MAX_ATTACHMENT_BYTES) continue;
      totalBytes += candidate.bytes.length;
      keptList.push(candidate);
      keptKeys.add(`${candidate.section}:${candidate.turnIndex}:${candidate.partIndex}`);
    }
    keptList.reverse();

    const now = Date.now();
    this.pruneRobinAttachmentCache(now);
    const toUpload: { cacheKey: string; data: Buffer; mimeType: string }[] = [];
    const seenUploadKeys = new Set<string>();
    for (const candidate of keptList) {
      if (this.robinAttachmentCache.has(candidate.cacheKey) || seenUploadKeys.has(candidate.cacheKey)) continue;
      seenUploadKeys.add(candidate.cacheKey);
      toUpload.push({ cacheKey: candidate.cacheKey, data: candidate.bytes, mimeType: candidate.mimeType! });
    }
    if (toUpload.length) {
      const uploaded = await uploadRobinAttachments({
        attachments: toUpload.map(item => ({ data: item.data, mimeType: item.mimeType })),
        headers,
        origin: this.options.robinUploadOrigin,
        signal,
        connectHttp2: this.h2Connector,
      });
      const expiresAt = Date.now() + ROBIN_UPLOAD_CACHE_TTL_MS;
      for (let i = 0; i < toUpload.length; i++) {
        this.robinAttachmentCache.set(toUpload[i].cacheKey, {
          blobId: uploaded[i].blobId,
          mimeType: uploaded[i].mimeType,
          expiresAt,
        });
      }
      this.pruneRobinAttachmentCache();
    }

    const byKey = new Map<string, InlineCandidate>();
    for (const candidate of candidates) {
      byKey.set(`${candidate.section}:${candidate.turnIndex}:${candidate.partIndex}`, candidate);
    }
    const rewriteParts = (section: 'system' | 'turn', turnIndex: number, parts: readonly GeminiPart[]): GeminiPart[] =>
      parts.map((part, partIndex) => {
        if (!part.inlineData) return part;
        const key = `${section}:${turnIndex}:${partIndex}`;
        const candidate = byKey.get(key);
        if (!candidate || !keptKeys.has(key)) {
          if (candidate?.mimeType && (candidate.section !== 'turn' || candidate.turnIndex < batchStartIndex)) {
            return { text: candidate.mimeType.startsWith('image/') ? '[Earlier image omitted]' : '[Earlier attachment omitted]' };
          }
          const reason = !candidate?.mimeType
            ? `unsupported Robin attachment (${part.inlineData.mimeType})`
            : (candidate.mimeType.startsWith('image/') ? 'oversized or excess image omitted' : 'oversized or excess attachment omitted');
          return { text: `[Attachment omitted: ${reason}]` };
        }
        const cached = this.robinAttachmentCache.get(candidate.cacheKey)!;
        return { fileData: { fileUri: cached.blobId, mimeType: cached.mimeType } };
      });

    const rewritten: GeminiRequest = {
      ...input,
      ...(input.systemInstruction ? {
        systemInstruction: {
          ...input.systemInstruction,
          parts: rewriteParts('system', -1, input.systemInstruction.parts),
        },
      } : {}),
      contents: input.contents.map((turn, turnIndex) => ({
        ...turn,
        parts: rewriteParts('turn', turnIndex, turn.parts),
      })),
    };
    return { request: rewritten, uploader: undefined };
  }

  private estimateRobinUsageMetadata(
    promptText: string,
    attachments: readonly RobinUploadedAttachment[],
    emittedText: string,
    emittedThought: string,
    fullContextTokensOverride?: number,
  ): Record<string, unknown> | undefined {
    const shouldEstimate = typeof this.options.estimateRobinTokens === 'function'
      ? this.options.estimateRobinTokens()
      : Boolean(this.options.estimateRobinTokens);
    if (!shouldEstimate) return undefined;
    const attachmentTokens = attachments.reduce(
      (sum, att) => sum + (att.mimeType.startsWith('image/') ? 258 : 512),
      0,
    );
    const wirePromptTokens = estimateTokens(promptText) + attachmentTokens;
    const promptTokenCount = fullContextTokensOverride !== undefined
      ? Math.max(fullContextTokensOverride, wirePromptTokens)
      : wirePromptTokens;
    const candidatesTokenCount = emittedText ? estimateTokens(emittedText) : 0;
    const thoughtsTokenCount = emittedThought ? estimateTokens(emittedThought) : 0;
    return {
      promptTokenCount,
      candidatesTokenCount,
      ...(thoughtsTokenCount > 0 ? { thoughtsTokenCount } : {}),
      cachedContentTokenCount: 0,
      totalTokenCount: promptTokenCount + candidatesTokenCount + thoughtsTokenCount,
      estimated: true,
      source: 'robin-local-estimate',
    };
  }

  private async *streamGrpcAttempt(
    input: GeminiRequest,
    route: string,
    headers: Headers,
    signal: AbortSignal,
    conversations: Set<string>,
    onMeta: (meta: {
      status?: number | null;
      requestId?: string | null;
      observed?: boolean;
      completed?: boolean;
      downgraded?: string | null;
      readRouting?: () => RobinAttemptRouting;
      sessionOutcome?: {
        cid: string;
        r2: string;
        rc: string;
        resolvedMode?: number;
        previousDepth: number;
        previousImages: number;
        turnImages: number;
      } | null;
    }) => void,
    accountId?: string,
    allowDowngradeFailover = false,
    strict = false,
    acceptRoutedOutput = false,
    session?: { plan: RobinSessionPlan; fallbackFrom?: string },
  ): AsyncGenerator<GeminiChunk> {
    const startedAt = performance.now();
    const thinkingCfg = record(input.generationConfig?.thinkingConfig);
    const includeThoughts = typeof thinkingCfg?.includeThoughts === 'boolean' ? thinkingCfg.includeThoughts : true;
    const reasoningEffort = typeof thinkingCfg?.thinkingLevel === 'string' ? thinkingCfg.thinkingLevel : undefined;
    const overrideModeCategory = this.options.resolveRobinModeCategory?.(input.model, accountId);
    const requestedMode = resolveRobinMode(input.model, includeThoughts, reasoningEffort, overrideModeCategory);
    if ((strict || (acceptRoutedOutput && this.options.strictModelRouting))
        && (requestedMode.smartModelSelection || (overrideModeCategory === undefined && !knownRobinModel(input.model)))) {
      throw new GatewayError(400, 'generation', { detail: 'Strict Robin routing requires a known fixed model from the model catalog' });
    }
    const continuationPlan = session?.plan.mode === 'continue' ? session.plan : undefined;
    const hasDeclaredTools = Boolean(input.tools?.some(t => (t.functionDeclarations?.length ?? 0) > 0));
    const requestToEncode = continuationPlan ? continuationPlan.deltaInput : input;
    const prepared = await this.prepareRobinGrpcAttachments(requestToEncode, headers, signal, accountId);
    const prompt = continuationPlan
      ? await toRobinContinuationRequest(
        prepared.request,
        prepared.uploader,
        this.options.temporaryChat ?? true,
        { hasTools: hasDeclaredTools },
      )
      : await toRobinRequest(prepared.request, prepared.uploader, this.options.temporaryChat ?? true);
    signal.throwIfAborted();
    const attachments: RobinUploadedAttachment[] = (prompt.query.attachments ?? [])
      .map(att => ({ blobId: att.id, mimeType: canonicalMime(att.mimeType) }))
      .filter(att => ROBIN_NATIVE_ATTACHMENT_MIMES.has(att.mimeType))
      .slice(-ROBIN_MAX_ATTACHMENTS_PER_REQUEST);

    // Deterministic `escape-repair` (unescaped backslashes or raw control chars inside otherwise
    // valid JSON strings) preserves exact JSON structure and tool semantics, so it does not require
    // discarding the stateful session cursor. Structural `lenient-json` fallback still invalidates
    // the cursor (conservatively including any future non-escape strategy) so ambiguous recovery rotates cleanly to a cold replay.
    // When outer streaming buffers tool calls until final-frame reconciliation (`acceptRoutedOutput || strict`),
    // `onToolCallRepair` and `hadStructuralToolCallRepair` are evaluated solely from the authoritative final frame
    // so transiently broken intermediate frames never poison the stateful session cursor.
    const bufferToolsToFinalFrame = acceptRoutedOutput || strict;
    const callStrategyMap = new WeakMap<FunctionCall, ToolCallRepairStrategy>();
    let hadStructuralToolCallRepair = false;
    const parser = new ToolCallStream({
      onParsedCall: entry => {
        callStrategyMap.set(entry.call, entry.strategy);
      },
    });
    let filter = new RobinPartFilter();
    let incompleteToolCall = false;
    let incrementalIncompleteToolCall = false;
    const filterParts = (parts: GeminiPart[]): GeminiPart[] => {
      if (!acceptRoutedOutput) return filter.feed(parts);
      const output: GeminiPart[] = [];
      for (const part of parts) {
        if (filter.isTruncated) break;
        if (!part.thought && part.text?.startsWith('<tool_call>')) {
          incompleteToolCall = true;
          incrementalIncompleteToolCall = true;
        } else output.push(...filter.feed([part]));
      }
      return output;
    };

    let emittedText = '';
    let emittedThought = '';
    let lastRawText = '';
    let lastRawThought = '';
    let heldCannedText = '';
    let received = false;
    let emittedToolCallCount = 0;
    let emittedVisibleTextCount = 0;
    let emittedThoughtCount = 0;
    let proseAfterLastEmittedCall = '';
    let holdingPostToolParts = false;
    let yieldedAnyChunk = false;
    let truncatedEarly = false;
    let streamSummary: RobinGrpcStreamSummary | undefined;

    let prefixMutationCount = 0;
    let resyncCount = 0;
    let deferToolsToFinalFrame = false;
    let recoveredFromFinalFrame = false;
    let finalFrameDivergenceCount = 0;
    let toolCallIntegrity: RobinToolCallIntegrity = 'clean';
    let nonStrictToolCallRepairs: Partial<Record<ToolCallRepairStrategy, number>> | undefined;
    let finalTelemetry: RobinToolCallTelemetry | undefined;
    const streamedCalls: FunctionCall[] = [];
    const streamedCallStrategies: ToolCallRepairStrategy[] = [];
    const incrementalHeldCalls: FunctionCall[] = [];

    const collectOutputParts = (filtered: readonly GeminiPart[], isTail: boolean): GeminiPart[] => {
      const out: GeminiPart[] = [];
      for (const part of filtered) {
        if (part.functionCall) {
          if (heldCannedText) {
            out.push({ text: heldCannedText });
            emittedVisibleTextCount += 1;
            heldCannedText = '';
          }
          emittedToolCallCount += 1;
          out.push(part);
          continue;
        }
        if (!part.thought && typeof part.text === 'string' && part.text) {
          if (emittedToolCallCount === 0 && emittedVisibleTextCount === 0) {
            if (isTail) {
              heldCannedText += part.text;
              continue;
            }
            const candidate = heldCannedText + part.text;
            if (shouldHoldRobinCannedCandidate(candidate)) {
              heldCannedText = candidate;
              continue;
            }
            heldCannedText = '';
            emittedVisibleTextCount += 1;
            out.push({ text: candidate });
            continue;
          }
          emittedVisibleTextCount += 1;
          out.push(part);
          continue;
        }
        if (!isTail && part.thought && typeof part.text === 'string' && part.text) {
          emittedThoughtCount += 1;
        }
        out.push(part);
      }
      return out;
    };

    const tracker = new RobinAttemptTracker({
      requestedModel: input.model,
      requestedMode,
      requestTextBytes: Buffer.byteLength(prompt.query.text, 'utf8'),
      attachmentCount: attachments.length,
    });
    const hasUpstreamCompletion = () => RobinAttemptTracker.hasUpstreamCompletion(streamSummary, acceptRoutedOutput);
    onMeta({
      readRouting: () => {
        const receipt = tracker.buildReceipt({ strict, acceptRoutedOutput, streamSummary });
        if (session) {
          if (session.plan.mode === 'continue') {
            receipt.sessionReuse = 'continued';
            receipt.continuationDepth = session.plan.turnDepth;
            receipt.fullContextBytes = session.plan.fullContextBytes;
          } else {
            receipt.sessionReuse = session.fallbackFrom ? 'fallback-cold' : 'cold';
            receipt.sessionReason = session.fallbackFrom ?? session.plan.reason;
            receipt.fullContextBytes = session.plan.fullContextBytes;
          }
        }
        if (
          prefixMutationCount > 0
          || resyncCount > 0
          || finalFrameDivergenceCount > 0
          || recoveredFromFinalFrame
          || nonStrictToolCallRepairs
        ) {
          receipt.toolCallIntegrity = toolCallIntegrity;
          if (finalFrameDivergenceCount > 0) receipt.toolCallDivergenceCount = finalFrameDivergenceCount;
          if (resyncCount > 0) receipt.prefixResyncCount = resyncCount;
          if (recoveredFromFinalFrame) receipt.recoveredFromFinalFrame = true;
          if (nonStrictToolCallRepairs) receipt.toolCallRepairs = nonStrictToolCallRepairs;
        }
        return receipt;
      },
    });

    const streamTimeouts = resolveRobinStreamTimeouts(this.options, { strict, acceptRoutedOutput });
    const testFastCut = isTestFastCutArmed() || process.env[TEST_FAST_CUT_ENV] === '1';
    if (testFastCut) {
      streamTimeouts.completedGraceMs = TEST_FAST_CUT_GRACE_MS;
      if (!testFastCutAnnounced) {
        testFastCutAnnounced = true;
        console.warn(`[gemini-gateway] TEST fast-cut armed: completed grace forced to ${TEST_FAST_CUT_GRACE_MS}ms, session-cursor grace disabled (TEST ONLY, may drop the turn before Robin commits it)`);
      }
    }
    const expectedContinuationCid = session?.plan.mode === 'continue'
      ? session.plan.continuation.conversationId
      : undefined;
    let continuationVerified = expectedContinuationCid === undefined;
    const preVerifyBuffer: { chunk: GeminiChunk; hasParts: boolean }[] = [];
    let latestCid: string | undefined;
    let latestR2: string | undefined;
    let latestRc: string | undefined;

    for await (const frame of streamRobinGrpc({
      baseUrl: this.base,
      path: route,
      headers,
      userText: prompt.query.text,
      attachments,
      model: input.model,
      thinking: includeThoughts,
      reasoningEffort,
      overrideModeCategory,
      temporaryChat: this.options.temporaryChat ?? true,
      ...(session?.plan.mode === 'continue' ? { continuation: session.plan.continuation } : {}),
      signal,
      ...streamTimeouts,
      ...(session && streamTimeouts.completedGraceMs === undefined
        ? { sessionCursorGraceMs: ROBIN_STATEFUL_CURSOR_GRACE_MS }
        : {}),
      ...(testFastCut ? { sessionCursorGraceMs: 0 } : {}),
      connectHttp2: this.h2Connector,
      onStatus: (httpStatus, requestId) => onMeta({ status: httpStatus, requestId }),
      onStreamSummary: summary => { streamSummary = summary; },
      onIdleShadow: this.options.robinIdleShadow ? this.options.onRobinIdleShadow : undefined,
    })) {
      signal.throwIfAborted();
      if (frame.conversationId) {
        conversations.add(frame.conversationId);
        latestCid = frame.conversationId;
        if (!continuationVerified) {
          if (frame.conversationId !== expectedContinuationCid) {
            throw new RobinContinuationFallbackError(
              'cid-mismatch',
              `Robin continuation returned different conversationId (${frame.conversationId} !== ${expectedContinuationCid})`,
            );
          }
          continuationVerified = true;
          for (const buffered of preVerifyBuffer) {
            if (buffered.hasParts) onMeta({ observed: true });
            yieldedAnyChunk = true;
            yield buffered.chunk;
          }
          preVerifyBuffer.length = 0;
        }
      }
      if (frame.turnResponseId) latestR2 = frame.turnResponseId;
      if (frame.responseId) latestRc = frame.responseId;
      tracker.observeFrame(frame, Math.round(performance.now() - startedAt));

      const beforeOutput = !yieldedAnyChunk && !emittedToolCallCount && !emittedVisibleTextCount && !emittedThoughtCount;
      const midMismatch = tracker.checkMidStreamMismatch({
        strict,
        acceptRoutedOutput,
        allowDowngradeFailover,
        beforeOutput,
      });
      if (midMismatch) {
        if (acceptRoutedOutput) {
          this.options.onRobinRouteChange?.(midMismatch.observation, accountId);
        } else if (!strict) {
          this.options.onRobinRouting?.(midMismatch.observation, accountId);
          throw new RobinDowngradeError(midMismatch.mismatch);
        }
      }
      if (includeThoughts && typeof frame.thought === 'string' && frame.thought.length > 0) {
        lastRawThought = frame.thought;
      }
      if (typeof frame.text === 'string' && frame.text.length > 0) {
        lastRawText = frame.text;
      }
      if (truncatedEarly) continue; // Ignore simulated follow-up turns while reading late routing evidence.

      const rawParts: GeminiPart[] = [];
      if (includeThoughts && typeof frame.thought === 'string' && frame.thought.length > 0) {
        const normalizedThought = normalizeRobinFrameText(
          frame.thought,
          { holdTrailingPartial: !frame.completed },
        );
        if (normalizedThought.length > emittedThought.length) {
          const delta = normalizedThought.startsWith(emittedThought)
            ? normalizedThought.slice(emittedThought.length)
            : normalizedThought.slice(findPlainTextResyncOffset(
                emittedThought,
                normalizedThought,
                longestCommonPrefix(emittedThought, normalizedThought),
              ));
          emittedThought = normalizedThought;
          if (delta) rawParts.push({ text: delta, thought: true });
        }
      }
      if (typeof frame.text === 'string' && frame.text.length > 0) {
        const normalizedText = normalizeRobinFrameText(
          frame.text,
          { holdTrailingPartial: !frame.completed },
        );
        if (normalizedText !== emittedText) {
          if (deferToolsToFinalFrame) {
            if (!normalizedText.startsWith(emittedText)) {
              prefixMutationCount += 1;
            }
            emittedText = normalizedText;
          } else if (normalizedText.startsWith(emittedText)) {
            const delta = normalizedText.slice(emittedText.length);
            emittedText = normalizedText;
            if (delta) rawParts.push(...parser.feed(delta));
          } else if (emittedToolCallCount === 0 && emittedVisibleTextCount === 0 && heldCannedText.length > 0) {
            prefixMutationCount += 1;
            parser.discardPending();
            heldCannedText = '';
            filter = new RobinPartFilter();
            emittedText = normalizedText;
            if (normalizedText) rawParts.push(...parser.feed(normalizedText));
          } else {
            prefixMutationCount += 1;
            resyncCount += 1;
            const commonPrefixLen = longestCommonPrefix(emittedText, normalizedText);
            const committedOffset = emittedText.length - parser.pendingRawLength;
            if (commonPrefixLen >= committedOffset) {
              parser.discardPending();
              const resynced = normalizedText.slice(committedOffset);
              emittedText = normalizedText;
              if (resynced) rawParts.push(...parser.feed(resynced));
            } else if (parser.hasPendingToolMarkup) {
              // Prefix mutated before an already-open `<tool_call>` (`commonPrefixLen < committedOffset`):
              // never feed heuristic resync slices into active tool markup; resolve safely from final frame.
              parser.discardPending();
              deferToolsToFinalFrame = true;
              emittedText = normalizedText;
            } else if (normalizedText.length > emittedText.length) {
              const resyncOffset = findPlainTextResyncOffset(emittedText, normalizedText, commonPrefixLen);
              const between = normalizedText.slice(commonPrefixLen, resyncOffset);
              const firstToolInTail = findFirstToolMarkupOffset(normalizedText, resyncOffset);
              if (between.includes('<tool_call>') || between.includes('</tool_call>')) {
                deferToolsToFinalFrame = true;
                emittedText = normalizedText;
              } else if (firstToolInTail < Infinity) {
                const safeProse = normalizedText.slice(resyncOffset, firstToolInTail);
                if (safeProse) rawParts.push(...parser.feed(safeProse));
                deferToolsToFinalFrame = true;
                emittedText = normalizedText;
              } else {
                const delta = normalizedText.slice(resyncOffset);
                emittedText = normalizedText;
                if (delta) rawParts.push(...parser.feed(delta));
              }
            } else {
              if (findFirstToolMarkupOffset(normalizedText, commonPrefixLen) < Infinity) {
                deferToolsToFinalFrame = true;
              }
              emittedText = normalizedText;
            }
          }
        }
      }

      const filteredParts = filterParts(rawParts);
      let parts: GeminiPart[];
      if (bufferToolsToFinalFrame) {
        const eagerParts: GeminiPart[] = [];
        for (const part of filteredParts) {
          if (part.thought) {
            eagerParts.push(...collectOutputParts([part], false));
            continue;
          }
          if (!holdingPostToolParts && !part.functionCall && !incompleteToolCall) {
            eagerParts.push(...collectOutputParts([part], false));
            continue;
          }
          if (!holdingPostToolParts && part.functionCall && heldCannedText) {
            eagerParts.push({ text: heldCannedText });
            emittedVisibleTextCount += 1;
            proseAfterLastEmittedCall += heldCannedText;
            heldCannedText = '';
          }
          holdingPostToolParts = true;
          if (part.functionCall) incrementalHeldCalls.push(part.functionCall);
        }
        parts = eagerParts;
      } else {
        parts = collectOutputParts(filteredParts, false);
        for (const part of parts) {
          if (!part.functionCall) continue;
          streamedCalls.push(part.functionCall);
          const strategy = callStrategyMap.get(part.functionCall) ?? 'strict';
          streamedCallStrategies.push(strategy);
          if (strategy !== 'strict') {
            if (strategy !== 'escape-repair') hadStructuralToolCallRepair = true;
            this.options.onToolCallRepair?.({ name: part.functionCall.name, strategy });
          }
        }
      }
      for (const part of parts) {
        if (part.functionCall) {
          proseAfterLastEmittedCall = '';
        } else if (!part.thought && typeof part.text === 'string' && part.text) {
          proseAfterLastEmittedCall += part.text;
        }
      }
      const hasEmittedOutput = emittedToolCallCount > 0 || emittedVisibleTextCount > 0 || emittedThoughtCount > 0;
      const awaitingRoutingSignal = tracker.awaitingInitialSignal(allowDowngradeFailover, yieldedAnyChunk);
      const hasPendingToolMarkupNow = deferToolsToFinalFrame
        ? hasTrailingOpenToolMarkup(emittedText)
        : parser.hasPendingToolMarkup;
      received ||= Boolean(
        parts.length
        || heldCannedText.length > 0
        || holdingPostToolParts
        || frame.completed
        || emittedText.length > 0
        || lastRawText.length > 0,
      );
      if (
        parts.length
        || (
          !awaitingRoutingSignal
          && !heldCannedText
          && !holdingPostToolParts
          && (!hasPendingToolMarkupNow || hasEmittedOutput)
          && (frame.responseId || frame.modelVersion)
        )
      ) {
        const chunk: GeminiChunk = {
          ...(parts.length ? { candidates: [{ content: { role: 'model', parts } }] } : {}),
          responseId: frame.responseId,
          modelVersion: acceptRoutedOutput ? tracker.observedAttribution : frame.modelVersion,
        };
        if (!continuationVerified) {
          preVerifyBuffer.push({ chunk, hasParts: parts.length > 0 });
        } else {
          if (parts.length) onMeta({ observed: true });
          yieldedAnyChunk = true;
          yield chunk;
        }
      } else if (parts.length && continuationVerified) {
        onMeta({ observed: true });
      }
      if (filter.isTruncated) {
        truncatedEarly = true;
        if (!strict && !acceptRoutedOutput) break;
      }
    }

    let canDeliverIdleWithoutCid = false;
    if (!continuationVerified) {
      if (strict || !streamSummary?.endedByIdleTimeout || latestCid !== undefined) {
        throw new RobinContinuationFallbackError(
          'missing-cid',
          'Robin continuation stream ended without confirming conversationId',
        );
      }
      canDeliverIdleWithoutCid = true;
    }

    if (!received && !(acceptRoutedOutput && hasUpstreamCompletion())) {
      throw new GatewayError(502, 'generation', {
        detail: 'Gemini gateway stream ended without a complete response',
      });
    }
    const hadPriorOutput = emittedToolCallCount > 0 || emittedVisibleTextCount > 0 || emittedThoughtCount > 0;
    const heldTailParts: GeminiPart[] = [];
    if (includeThoughts && lastRawThought) {
      const finalThought = normalizeRobinFrameText(lastRawThought);
      if (finalThought.length > emittedThought.length && finalThought.startsWith(emittedThought)) {
        const delta = finalThought.slice(emittedThought.length);
        emittedThought = finalThought;
        if (delta) heldTailParts.push({ text: delta, thought: true });
      }
    }
    const countNonStrictRepairs = (
      strategies: readonly ToolCallRepairStrategy[],
    ): Partial<Record<ToolCallRepairStrategy, number>> | undefined => {
      let escapeCount = 0;
      let lenientCount = 0;
      for (const strategy of strategies) {
        if (strategy === 'escape-repair') escapeCount += 1;
        else if (strategy === 'lenient-json') lenientCount += 1;
      }
      if (escapeCount === 0 && lenientCount === 0) return undefined;
      return {
        ...(escapeCount > 0 ? { 'escape-repair': escapeCount } : {}),
        ...(lenientCount > 0 ? { 'lenient-json': lenientCount } : {}),
      };
    };

    let finalSnapshot: ToolCallSnapshotResult | undefined;
    let hadPendingToolMarkup = false;
    let tail: GeminiPart[] = [];
    if (lastRawText) {
      const finalText = normalizeRobinFrameText(lastRawText);
      const streamedCountBeforeEnd = streamedCalls.length;
      if (!bufferToolsToFinalFrame && !deferToolsToFinalFrame && !truncatedEarly && finalText.startsWith(emittedText)) {
        const delta = finalText.slice(emittedText.length);
        emittedText = finalText;
        if (delta) heldTailParts.push(...parser.feed(delta));
        const parserTail = [...heldTailParts, ...parser.finish()];
        hadPendingToolMarkup = parser.hadUnrecoveredToolMarkup;
        const trailingPart = parserTail.at(-1);
        if (acceptRoutedOutput && !filter.isTruncated && hadPendingToolMarkup && trailingPart?.text?.startsWith('<tool')
          && '<tool_call>'.startsWith(trailingPart.text)) {
          parserTail.pop();
          incompleteToolCall = true;
        }
        const filteredTail = [...filterParts(parserTail), ...filter.finish()];
        tail = collectOutputParts(filteredTail, true);
        for (const p of tail) {
          if (!p.functionCall) continue;
          streamedCalls.push(p.functionCall);
          const strategy = callStrategyMap.get(p.functionCall) ?? 'strict';
          streamedCallStrategies.push(strategy);
          if (strategy !== 'strict') {
            if (strategy !== 'escape-repair') hadStructuralToolCallRepair = true;
            this.options.onToolCallRepair?.({ name: p.functionCall.name, strategy });
          }
        }

        finalSnapshot = parseToolCallsFromSnapshot(finalText, {
          applyRobinFilter: true,
          dropUnclosedToolMarkup: acceptRoutedOutput,
        });
        finalFrameDivergenceCount = countToolCallDivergences(
          streamedCalls,
          finalSnapshot.calls.map(entry => entry.call),
        );
        toolCallIntegrity = finalFrameDivergenceCount > 0 ? 'resynced' : 'clean';
        nonStrictToolCallRepairs = countNonStrictRepairs(streamedCallStrategies);
        finalTelemetry = {
          model: input.model,
          ...(accountId ? { accountId } : {}),
          prefixMutationCount,
          resyncCount,
          finalFrameDivergenceCount,
          streamedCallCount: streamedCalls.length,
          finalCallCount: finalSnapshot.calls.length,
          deliveredCallCount: emittedToolCallCount,
          recoveredFromFinalFrame,
          integrity: toolCallIntegrity,
          ...(nonStrictToolCallRepairs ? { toolCallRepairs: nonStrictToolCallRepairs } : {}),
          streamEnd: resolveRobinStreamEnd(streamSummary, acceptRoutedOutput),
        };
      } else {
        if (!deferToolsToFinalFrame && !truncatedEarly && !finalText.startsWith(emittedText)) {
          prefixMutationCount += 1;
          resyncCount += 1;
        }
        parser.discardPending();
        emittedText = finalText;

        finalSnapshot = parseToolCallsFromSnapshot(finalText, {
          applyRobinFilter: true,
          dropUnclosedToolMarkup: acceptRoutedOutput,
        });
        hadPendingToolMarkup = finalSnapshot.hasUnclosedToolMarkup;
        if (finalSnapshot.incompleteToolCall) incompleteToolCall = true;

        for (let i = 0; i < streamedCountBeforeEnd; i++) {
          const target = finalSnapshot.calls[i];
          if (!target || !areToolCallsEquivalent(streamedCalls[i], target.call)) {
            finalFrameDivergenceCount += 1;
          }
        }
        toolCallIntegrity = finalFrameDivergenceCount > 0 ? 'resynced' : 'clean';

        const deliveredStrategies: ToolCallRepairStrategy[] = streamedCallStrategies.slice(0, streamedCountBeforeEnd);
        const unemittedParts: GeminiPart[] = [...heldTailParts];
        let seenCalls = 0;
        let emittedDeferredCall = false;
        let boundaryProse = '';
        let flushedBoundaryProse = false;
        const canEmitAllLeadingProse = streamedCountBeforeEnd === 0 && emittedVisibleTextCount === 0;
        if (canEmitAllLeadingProse && heldCannedText) {
          heldCannedText = '';
        }

        const flushBoundaryProse = () => {
          if (flushedBoundaryProse) return;
          flushedBoundaryProse = true;
          if (!boundaryProse) return;
          if (streamedCountBeforeEnd === 0 && canEmitAllLeadingProse) {
            unemittedParts.push({ text: boundaryProse });
            return;
          }
          const suffix = computeUnemittedProseSuffix(proseAfterLastEmittedCall, boundaryProse);
          if (suffix) unemittedParts.push({ text: suffix });
        };

        for (const part of finalSnapshot.parts) {
          if (part.functionCall) {
            if (seenCalls === streamedCountBeforeEnd) {
              flushBoundaryProse();
            }
            const callIdx = seenCalls++;
            if (callIdx < streamedCountBeforeEnd) continue;
            const callEntry = finalSnapshot.calls[callIdx];
            if (callEntry) {
              deliveredStrategies.push(callEntry.strategy);
              if (callEntry.strategy !== 'strict') {
                if (callEntry.strategy !== 'escape-repair') hadStructuralToolCallRepair = true;
                this.options.onToolCallRepair?.({ name: callEntry.call.name, strategy: callEntry.strategy });
              }
            }
            emittedDeferredCall = true;
            unemittedParts.push(part);
            continue;
          }
          if (part.thought || typeof part.text !== 'string') continue;
          if (seenCalls < streamedCountBeforeEnd) continue;
          if (seenCalls === streamedCountBeforeEnd) {
            boundaryProse += part.text;
            continue;
          }
          unemittedParts.push(part);
        }
        if (seenCalls === streamedCountBeforeEnd) {
          flushBoundaryProse();
        }

        const heldCallsDiverged = bufferToolsToFinalFrame
          && countToolCallDivergences(incrementalHeldCalls, finalSnapshot.calls.map(entry => entry.call)) > 0;
        const recoveredIncomplete = incrementalIncompleteToolCall
          && !finalSnapshot.incompleteToolCall
          && finalSnapshot.calls.length > 0;
        if (
          emittedDeferredCall
          && (
            !bufferToolsToFinalFrame
            || deferToolsToFinalFrame
            || prefixMutationCount > 0
            || resyncCount > 0
            || heldCallsDiverged
            || recoveredIncomplete
            || truncatedEarly
          )
        ) {
          recoveredFromFinalFrame = true;
        }
        tail = collectOutputParts(unemittedParts, true);
        nonStrictToolCallRepairs = countNonStrictRepairs(deliveredStrategies);
        finalTelemetry = {
          model: input.model,
          ...(accountId ? { accountId } : {}),
          prefixMutationCount,
          resyncCount,
          finalFrameDivergenceCount,
          streamedCallCount: streamedCountBeforeEnd,
          finalCallCount: finalSnapshot.calls.length,
          deliveredCallCount: emittedToolCallCount,
          recoveredFromFinalFrame,
          integrity: toolCallIntegrity,
          ...(nonStrictToolCallRepairs ? { toolCallRepairs: nonStrictToolCallRepairs } : {}),
          streamEnd: resolveRobinStreamEnd(streamSummary, acceptRoutedOutput),
        };
      }
    } else {
      const parserTail = [...heldTailParts, ...parser.finish()];
      hadPendingToolMarkup = parser.hadUnrecoveredToolMarkup;
      const trailingPart = parserTail.at(-1);
      if (acceptRoutedOutput && !filter.isTruncated && hadPendingToolMarkup && trailingPart?.text?.startsWith('<tool')
        && '<tool_call>'.startsWith(trailingPart.text)) {
        parserTail.pop();
        incompleteToolCall = true;
      }
      const filteredTail = [...filterParts(parserTail), ...filter.finish()];
      tail = collectOutputParts(filteredTail, true);
      for (const p of tail) {
        if (!p.functionCall) continue;
        streamedCalls.push(p.functionCall);
        const strategy = callStrategyMap.get(p.functionCall) ?? 'strict';
        streamedCallStrategies.push(strategy);
        if (strategy !== 'strict') {
          if (strategy !== 'escape-repair') hadStructuralToolCallRepair = true;
          this.options.onToolCallRepair?.({ name: p.functionCall.name, strategy });
        }
      }
    }
    if (heldCannedText) {
      if (emittedToolCallCount === 0 && emittedVisibleTextCount === 0) {
        const rejectionKind = classifyRobinCannedRejection(heldCannedText);
        if (rejectionKind === 'transient-error') {
          throw new RobinTransientError(
            503,
            `Robin upstream returned transient canned error ("${heldCannedText.trim()}")`,
          );
        }
        if (rejectionKind === 'safety-refusal') {
          throw new RobinTransientError(
            422,
            `Robin upstream blocked response by safety/policy filter ("${heldCannedText.trim()}")`,
          );
        }
      }
      tail.unshift({ text: heldCannedText });
      emittedVisibleTextCount += 1;
      heldCannedText = '';
    }
    if (canDeliverIdleWithoutCid) {
      if (
        hadPendingToolMarkup
        || incompleteToolCall
        || (emittedToolCallCount === 0 && emittedVisibleTextCount === 0)
      ) {
        throw new RobinContinuationFallbackError(
          'missing-cid',
          'Robin continuation stream ended without confirming conversationId',
        );
      }
      continuationVerified = true;
      for (const buffered of preVerifyBuffer) {
        if (buffered.hasParts) onMeta({ observed: true });
        yieldedAnyChunk = true;
        yield buffered.chunk;
      }
      preVerifyBuffer.length = 0;
      if (tail.length) onMeta({ observed: true });
    }

    const confirmedComplete = Boolean(
      truncatedEarly
      || streamSummary?.sawCompleted
      || streamSummary?.sawGrpcStatusOk,
    );
    if (!confirmedComplete && !hadPriorOutput && hadPendingToolMarkup && emittedToolCallCount === 0
      && (!acceptRoutedOutput || emittedVisibleTextCount === 0)) {
      throw new RobinTransientError(
        504,
        streamSummary?.endedByIdleTimeout
          ? `Robin gRPC stream stalled mid-<tool_call> (${emittedText.length} chars buffered without closing)`
          : `Robin gRPC stream ended mid-<tool_call> without completion (${emittedText.length} chars buffered)`,
      );
    }

    const upstreamComplete = hasUpstreamCompletion();
    const { observation, verification, terminalChange, finalDowngrade, finalModel } = tracker.evaluateTerminal({
      strict,
      acceptRoutedOutput,
      hasUpstreamCompletion: upstreamComplete,
    });
    if (tracker.hasAnyRoutingSignal()) {
      this.options.onRobinRouting?.(observation, accountId, acceptRoutedOutput, Boolean(terminalChange));
    }
    if ((!confirmedComplete || acceptRoutedOutput) && emittedVisibleTextCount === 0 && emittedToolCallCount === 0) {
      if (acceptRoutedOutput && upstreamComplete) {
        throw new RobinTransientError(502, 'Robin gRPC stream completed without visible text or a tool call');
      }
      throw new GatewayError(504, 'generation', {
        detail: streamSummary?.endedByIdleTimeout
          ? 'Robin gRPC stream stalled without completion'
          : 'Gemini gateway stream ended without completion confirmation',
      });
    }
    if (finalTelemetry) {
      this.options.onRobinToolCallTelemetry?.(finalTelemetry);
    }

    // Without upstream completion:
    // - In standard mode, preserve `STOP` when all `<tool_call>` blocks closed cleanly with valid JSON.
    // - In `acceptRoutedOutput`, mark `ROBIN_INCOMPLETE_STREAM` whenever an unclosed tool was dropped or
    //   upstream completion did not arrive; Cortico Core still executes complete `function_call` items
    //   immediately while recording plain-text truncation honestly as `incomplete`.
    const markIncomplete = !confirmedComplete && (hadPendingToolMarkup || emittedToolCallCount === 0);
    const finishReason = acceptRoutedOutput && (incompleteToolCall || !upstreamComplete)
      ? 'ROBIN_INCOMPLETE_STREAM'
      : markIncomplete ? 'MAX_TOKENS' : 'STOP';
    const fullContextTokensOverride = session?.plan.mode === 'continue'
      ? session.plan.fullContextEstTokens
      : undefined;
    const estimatedUsage = this.estimateRobinUsageMetadata(
      prompt.query.text,
      attachments,
      emittedText,
      emittedThought,
      fullContextTokensOverride,
    );

    if (strict) {
      if (finalDowngrade) throw new RobinDowngradeError(finalDowngrade);
      if (!upstreamComplete) {
        throw new GatewayError(504, 'generation', { detail: 'Robin stream ended before upstream completion confirmed the route' });
      }
      if (verification !== 'confirmed') {
        throw new GatewayError(409, 'generation', { detail: 'Robin response did not confirm the requested model' });
      }
    }
    if (acceptRoutedOutput && finalDowngrade && !tracker.firstMismatch) {
      this.options.onRobinRouteChange?.(observation, accountId);
    }
    const cleanForSession = Boolean(
      session
      && latestCid
      && latestR2
      && latestRc
      && finishReason === 'STOP'
      && !truncatedEarly
      && !filter.isTruncated
      && !filter.hadDroppedContent
      && !finalSnapshot?.truncated
      && !finalSnapshot?.hadDroppedContent
      && finalFrameDivergenceCount === 0
      && !hadStructuralToolCallRepair
      && !incompleteToolCall
      && !signal.aborted
      && !finalDowngrade
      && (!expectedContinuationCid || latestCid === expectedContinuationCid),
    );
    const turnImages = attachments.filter(att => att.mimeType.startsWith('image/')).length;
    onMeta({
      completed: true,
      ...(finalDowngrade ? { downgraded: finalDowngrade } : {}),
      ...(session ? {
        sessionOutcome: cleanForSession
          ? {
            cid: latestCid!,
            r2: latestR2!,
            rc: latestRc!,
            resolvedMode: tracker.observedResolvedMode,
            previousDepth: session.plan.mode === 'continue' ? session.plan.turnDepth - 1 : 0,
            previousImages: session.plan.mode === 'continue' ? session.plan.previousImages : 0,
            turnImages,
          }
          : null,
      } : {}),
    });
    yield {
      ...(finalModel ? { modelVersion: finalModel, robinFinalAttribution: finalModel } : {}),
      ...(finalTelemetry && (
        finalTelemetry.integrity === 'resynced'
        || finalTelemetry.recoveredFromFinalFrame
        || finalTelemetry.prefixMutationCount > 0
        || finalTelemetry.resyncCount > 0
        || finalTelemetry.toolCallRepairs
      )
        ? { robinToolCallIntegrity: finalTelemetry.integrity }
        : {}),
      candidates: [{ ...(tail.length ? { content: { role: 'model', parts: tail } } : {}), finishReason }],
      ...(estimatedUsage ? { usageMetadata: estimatedUsage } : {}),
    };
  }

  async *stream(input: GeminiRequest, options: GatewayStreamOptions = {}): AsyncGenerator<GeminiChunk> {
    const release = await this.queue.acquire(options.signal);
    try {
      const route = this.resolveGenerationRoute();
      const useRobinGrpc = this.protocol === 'robin' && isRobinGrpcRoute(route) && !this.options.encodeRequest && !this.options.decodeEvent;
      const acceptRoutedOutput = useRobinGrpc && this.options.acceptRoutedOutput === true;
      const strict = this.protocol === 'robin' && this.options.strictModelRouting === true && !acceptRoutedOutput;
      if (strict && !useRobinGrpc) {
        throw new GatewayError(400, 'generation', { detail: 'Strict Robin routing requires the native ProcessQuery endpoint' });
      }
      const isOfficialGemini = this.protocol === 'gemini' && isOfficialGeminiBaseUrl(this.base);
      const url = endpoint(this.base, route.replaceAll('{model}', encodeURIComponent(input.model)));
      const encode = this.options.encodeRequest ?? (
        this.protocol === 'gemini'
          ? (req, up, temp) => toGeminiRequest(req, up, temp, { officialApi: isOfficialGemini })
          : this.protocol === 'robin'
            ? toRobinRequest
            : toRpcRequest
      );
      const decode = this.options.decodeEvent ?? decodeGatewayEvent;
      const deadline = AbortSignal.timeout(300_000);
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      const authActive = Boolean(this.options.auth && (!this.options.auth.enabled || this.options.auth.enabled()));
      const selectedIds = authActive && this.options.auth?.selectAccounts
        ? await this.options.auth.selectAccounts(input.model, signal)
        : [];
      const accountCandidates: (string | undefined)[] = selectedIds.length > 0 ? [...selectedIds] : [undefined];
      const sessionDescriptor = options.session;
      const statefulEnabled = useRobinGrpc
        && this.isRobinStatefulSessionEnabled()
        && Boolean(sessionDescriptor && !sessionDescriptor.diagnostic);
      const thinkingCfg = record(input.generationConfig?.thinkingConfig);
      const sessionThinkingLevel = resolveRobinMode(
        input.model,
        typeof thinkingCfg?.includeThoughts === 'boolean' ? thinkingCfg.includeThoughts : true,
        typeof thinkingCfg?.thinkingLevel === 'string' ? thinkingCfg.thinkingLevel : undefined,
      ).thinkingLevel;
      if (statefulEnabled && sessionDescriptor && accountCandidates.length > 1) {
        const isStickyHealthy = this.options.auth?.isAccountStickyHealthy
          ? (id: string) => this.options.auth!.isAccountStickyHealthy!(id, input.model)
          : (id: string) => !this.options.auth?.isAccountCoolingDown?.(id);
        const stickyId = this.robinSessions.findStickyAccount(
          sessionDescriptor,
          input.model,
          sessionThinkingLevel,
          accountCandidates,
          isStickyHealthy,
        );
        if (stickyId && accountCandidates[0] !== stickyId) {
          const idx = accountCandidates.indexOf(stickyId);
          if (idx > 0) {
            accountCandidates.splice(idx, 1);
            accountCandidates.unshift(stickyId);
          }
        }
      }

      let transientFailovers = 0;
      let timeoutFailovers = 0;
      let transportFailovers = 0;
      let downgradeFailovers = 0;
      let singleAccountTransientRetries = 0;
      let singleAccountTransportRetries = 0;

      for (let accountIndex = 0; accountIndex < accountCandidates.length; accountIndex++) {
        const accountId = accountCandidates[accountIndex];
        const hasNextAccount = accountIndex + 1 < accountCandidates.length;
        const hasHealthyBackup = accountCandidates
          .slice(accountIndex + 1)
          .some(id => id !== undefined && !this.options.auth?.isAccountCoolingDown?.(id));
        const allowDowngradeFailover = !acceptRoutedOutput
          && (this.options.auth?.isAccountCoolingDown ? hasHealthyBackup : hasNextAccount);
        const nextBackupIndex = (): number => {
          if (!acceptRoutedOutput) return hasNextAccount ? accountIndex + 1 : -1;
          return accountCandidates.findIndex((id, index) => index > accountIndex
            && id !== undefined
            && !accountCandidates.slice(0, accountIndex + 1).includes(id)
            && !this.options.auth?.isAccountCoolingDown?.(id));
        };

        let body: string | undefined;
        let failoverToNext = false;
        let forceRefresh = false;
        let refreshed401 = false;
        const sessionAccountKey = accountId ?? 'default';
        let forceColdForAccount = false;
        let fallbackFromReason: string | undefined;

        for (let attempt = 0; attempt < 4; attempt++) {
          signal.throwIfAborted();
          let headers: Headers;
          try {
            headers = await this.headers(forceRefresh, accountId);
          } catch (error) {
            if (accountId && !signal.aborted) {
              this.options.auth?.onAccountFailure?.(
                accountId,
                401,
                error instanceof Error ? error.message : String(error),
              );
              const backup = nextBackupIndex();
              if (backup !== -1) {
                accountIndex = backup - 1;
                failoverToNext = true;
                break;
              }
            }
            if (forceRefresh) throw new GatewayError(401, 'OAuth refresh', { cause: error });
            throw error;
          }
          signal.throwIfAborted();
          const conversations = new Set<string>();
          let observed = false;
          let started: number | undefined;
          let status: number | null = null;
          let requestId: string | null = null;
          let completed = false;
          let downgradedDetail: string | null = null;
          let readRouting: (() => RobinAttemptRouting) | undefined;
          let sessionOutcome: {
            cid: string;
            r2: string;
            rc: string;
            resolvedMode?: number;
            previousDepth: number;
            previousImages: number;
            turnImages: number;
          } | null | undefined;
          const sessionPlan = statefulEnabled && sessionDescriptor
            ? this.robinSessions.plan(
              sessionDescriptor,
              sessionAccountKey,
              input.model,
              sessionThinkingLevel,
              { forceCold: forceColdForAccount },
            )
            : undefined;
          try {
            if (useRobinGrpc) {
              started = Date.now();
              // Pure strict buffers the entire attempt; acceptRoutedOutput streams text/thoughts eagerly
              // while holding side-effecting tool calls until the attempt finishes so a later transport
              // error never replays an already-executed action.
              const pending: GeminiChunk[] = [];
              for await (const chunk of this.streamGrpcAttempt(input, route, headers, signal, conversations, meta => {
                if (meta.status !== undefined) status = meta.status;
                if (meta.requestId !== undefined) requestId = meta.requestId;
                if (meta.observed && !strict && !acceptRoutedOutput) observed = true;
                if (meta.completed) completed = true;
                if (meta.downgraded !== undefined) downgradedDetail = meta.downgraded;
                if (meta.readRouting) readRouting = meta.readRouting;
                if (meta.sessionOutcome !== undefined) sessionOutcome = meta.sessionOutcome;
              }, accountId, allowDowngradeFailover, strict, acceptRoutedOutput, sessionPlan ? {
                plan: sessionPlan,
                ...(fallbackFromReason ? { fallbackFrom: fallbackFromReason } : {}),
              } : undefined)) {
                const holdTool = acceptRoutedOutput && (pending.length > 0
                  || chunk.candidates?.some(candidate => candidate.content?.parts.some(part => part.functionCall)));
                if (strict || holdTool) pending.push(chunk);
                else if (!acceptRoutedOutput || chunk.candidates?.length) {
                  if (acceptRoutedOutput) observed = true;
                  yield chunk;
                }
              }
              if (pending.length) {
                // Cortico freezes response.model on its first event. Give every
                // buffered chunk the verified final identity, including the first.
                const verifiedModel = readRouting?.().attribution ?? input.model;
                for (const chunk of pending) {
                  signal.throwIfAborted();
                  observed = true;
                  yield { ...chunk, modelVersion: verifiedModel };
                }
              }
              if (statefulEnabled && sessionDescriptor) {
                if (sessionOutcome) {
                  const outcome = sessionOutcome;
                  conversations.delete(outcome.cid);
                  options.onSessionCandidate?.({
                    commit: assistantHash => {
                      this.robinSessions.commit({
                        sessionKey: sessionDescriptor.sessionKey,
                        accountId: sessionAccountKey,
                        continuation: {
                          conversationId: outcome.cid,
                          turnResponseId: outcome.r2,
                          choiceId: outcome.rc,
                        },
                        model: input.model,
                        thinkingLevel: sessionThinkingLevel,
                        resolvedModeCategory: outcome.resolvedMode,
                        systemHash: sessionDescriptor.systemHash,
                        toolsHash: sessionDescriptor.toolsHash,
                        dialogHashes: sessionDescriptor.dialogHashes,
                        expectedAssistantHash: assistantHash,
                        previousDepth: outcome.previousDepth,
                        previousImages: outcome.previousImages,
                        turnImages: outcome.turnImages,
                      });
                    },
                    invalidate: () => {
                      this.robinSessions.invalidate(sessionDescriptor.sessionKey, sessionAccountKey);
                    },
                  });
                } else {
                  this.robinSessions.invalidate(sessionDescriptor.sessionKey, sessionAccountKey);
                }
              }
              if (accountId) {
                if (acceptRoutedOutput) {
                  this.options.onAcceptedRobinOutput?.(
                    input.model,
                    accountId,
                    Boolean(downgradedDetail),
                    readRouting?.().verification === 'confirmed',
                  );
                  this.options.auth?.onAccountSuccess?.(accountId, true);
                } else if (downgradedDetail) {
                  this.options.auth?.onAccountDowngrade?.(accountId, downgradedDetail);
                } else {
                  this.options.auth?.onAccountSuccess?.(accountId);
                }
              }
              return;
            }

            if (body === undefined) {
              const upload = this.upload(headers, signal);
              const preparedInput = pruneHistoricalInlineMedia(input, {
                mode: this.effectiveHistoryMedia,
                maxInlineBytes: upload ? undefined : OFFICIAL_INLINE_HISTORY_SOFT_LIMIT_BYTES,
              });
              body = requestJson(await encode(preparedInput, upload, this.options.temporaryChat ?? true));
            }
            signal.throwIfAborted();
            headers.set('Content-Type', headers.get('Content-Type') ?? 'application/json');
            headers.set(
              'Accept',
              headers.get('Accept') ?? (this.protocol === 'robin' ? 'application/json' : 'text/event-stream, application/x-ndjson, application/json'),
            );
            started = Date.now();
            const response = await this.request(url, { method: 'POST', body, headers, signal, redirect: 'error' });
            status = response.status;
            requestId = response.headers.get('x-request-id');
            const headerId = response.headers.get(this.options.conversationHeader ?? 'x-conversation-id');
            if (headerId) conversations.add(headerId);
            await checkResponse(response, 'generation');
            const parser = new ToolCallStream(this.options.onToolCallRepair ? { onRepair: this.options.onToolCallRepair } : undefined);
            const robinFilter = this.protocol === 'robin' ? new RobinPartFilter() : undefined;
            let received = false;
            let finishReason: string | undefined;
            for await (const payload of gatewayFrames(response)) {
              signal.throwIfAborted();
              const event = decode(payload);
              if (event.conversationId) conversations.add(event.conversationId);
              if (event.errorStatus) throw new GatewayError(event.errorStatus, 'generation');
              const rawParts: GeminiPart[] = [];
              for (const part of event.parts ?? []) {
                if (!isOfficialGemini && typeof part.text === 'string' && !part.thought && !part.functionCall) {
                  const text = this.protocol === 'robin' ? restoreRobinPlainTextPoison(part.text) : part.text;
                  const parsed = parser.feed(text);
                  if (part.thoughtSignature && parsed.length) parsed[parsed.length - 1].thoughtSignature = part.thoughtSignature;
                  rawParts.push(...parsed);
                } else {
                  const normalizedPart = this.protocol === 'robin' && typeof part.text === 'string'
                    ? { ...part, text: restoreRobinPlainTextPoison(part.text) }
                    : part;
                  rawParts.push(...parser.finish(), normalizedPart);
                }
              }
              const parts = robinFilter ? robinFilter.feed(rawParts) : rawParts;
              finishReason = event.finishReason ?? finishReason;
              received ||= Boolean(parts.length || event.parts?.length || event.finishReason);
              if (parts.length || event.usageMetadata || event.responseId || event.modelVersion) {
                observed = true;
                yield {
                  ...(parts.length ? { candidates: [{ content: { role: 'model', parts } }] } : {}),
                  usageMetadata: event.usageMetadata, responseId: event.responseId, modelVersion: event.modelVersion,
                };
              }
              if (robinFilter?.isTruncated) break;
            }
            if (!received || (!finishReason && this.protocol === 'gemini')) throw new Error('Gemini gateway stream ended without a complete response');
            const parserTail = parser.finish();
            const parts = robinFilter ? [...robinFilter.feed(parserTail), ...robinFilter.finish()] : parserTail;
            completed = true;
            yield { candidates: [{ ...(parts.length ? { content: { role: 'model', parts } } : {}), finishReason: finishReason ?? 'STOP' }] };
            if (accountId) this.options.auth?.onAccountSuccess?.(accountId);
            return;
          } catch (error) {
            if (error instanceof GatewayError) status = error.status;
            if (error instanceof GatewayError && error.status === 401) {
              this.clearRobinAttachmentCacheFor(accountId);
            }
            if (!signal.aborted && error instanceof GatewayError && error.status === 401
                && !refreshed401 && authActive && !observed) {
              refreshed401 = true;
              forceRefresh = true;
              continue;
            }
            if (sessionPlan?.mode === 'continue' && sessionDescriptor && !observed && !signal.aborted && !forceColdForAccount) {
              const isNonColdFallbackStatus = (error instanceof RobinDowngradeError)
                || (error instanceof RobinTransientError && error.status === 422)
                || (error instanceof GatewayError && (
                  error.status === 401
                  || error.status === 403
                  || error.status === 429
                  || isRobinTermsError(error.message)
                ));
              if (!isNonColdFallbackStatus) {
                this.robinSessions.invalidate(sessionDescriptor.sessionKey, sessionAccountKey);
                forceColdForAccount = true;
                fallbackFromReason = error instanceof RobinContinuationFallbackError ? error.reason : 'continuation-error';
                forceRefresh = false;
                this.options.onRobinTransientError?.({
                  accountId,
                  detail: `Robin continuation fallback to cold start (${fallbackFromReason}): ${error instanceof Error ? error.message : String(error)}`,
                  action: 'retry',
                });
                continue;
              }
            }
            if (statefulEnabled && sessionDescriptor) {
              this.robinSessions.invalidate(sessionDescriptor.sessionKey, sessionAccountKey);
            }
            if (error instanceof RobinContinuationFallbackError) {
              throw new GatewayError(502, 'generation', { detail: error.message });
            }
            if (!signal.aborted && !observed && error instanceof RobinDowngradeError) {
              if (accountId) this.options.auth?.onAccountDowngrade?.(accountId, error.detail);
              const maxDowngradeFailovers = strict ? 1 : 2;
              const canFailoverDowngrade = allowDowngradeFailover && downgradeFailovers < maxDowngradeFailovers;
              this.options.onRobinTransientError?.({
                accountId,
                detail: error.message,
                action: canFailoverDowngrade ? 'failover' : 'fail',
              });
              if (canFailoverDowngrade) {
                downgradeFailovers += 1;
                failoverToNext = true;
                break;
              }
              throw error;
            }
            if (!signal.aborted && !observed && error instanceof RobinTransientError) {
              // Deterministic 422 safety/policy refusals are prompt-level rejections:
              // never failover to backup accounts or burn extra quota re-submitting the same prompt.
              if (error.status === 422) {
                this.options.onRobinTransientError?.({ accountId, detail: error.message, action: 'fail' });
                throw error;
              }
              const backup = nextBackupIndex();
              const isTimeoutTransient = error.status === 504;
              const canFailoverTransient = backup !== -1 && (
                isTimeoutTransient ? timeoutFailovers < 1 : transientFailovers < 2
              );
              if (canFailoverTransient) {
                accountIndex = backup - 1;
                if (isTimeoutTransient) timeoutFailovers += 1;
                else transientFailovers += 1;
                this.options.onRobinTransientError?.({ accountId, detail: error.message, action: 'failover' });
                failoverToNext = true;
                break;
              }
              if (!isTimeoutTransient && accountIndex === 0 && singleAccountTransientRetries + singleAccountTransportRetries < 1) {
                singleAccountTransientRetries += 1;
                this.options.onRobinTransientError?.({ accountId, detail: error.message, action: 'retry' });
                await sleepAbortable(this.options.robinTransientRetryDelayMs ?? 500, signal);
                forceRefresh = false;
                continue;
              }
              this.options.onRobinTransientError?.({ accountId, detail: error.message, action: 'fail' });
              throw error;
            }
            const isTermsError = error instanceof GatewayError && isRobinTermsError(error.message);
            const isPreOutput504 = error instanceof GatewayError && !observed && error.status === 504;
            const isPreOutput502 = error instanceof GatewayError && !observed && error.status === 502;
            const isFailoverStatus = error instanceof GatewayError
              && (
                error.status === 429
                || error.status === 403
                || error.status === 401
                || isTermsError
                || isPreOutput504
                || isPreOutput502
              );
            if (accountId && isFailoverStatus && !signal.aborted) {
              // Cap pre-output 504 and 502 failovers to at most one healthy backup per request;
              // recheck live cooldowns after the failed attempt.
              if (isPreOutput504 && timeoutFailovers > 0) throw error;
              if (isPreOutput502 && transportFailovers > 0) throw error;
              const transportOnly = acceptRoutedOutput
                && (isPreOutput502 || isPreOutput504)
                && !isTermsError
                && readRouting?.().streamEnd !== 'upstream_deadline';
              // A local transport failure carries no account verdict, keeping the sole account usable next turn.
              if (!transportOnly) this.options.auth?.onAccountFailure?.(accountId, error.status, error.message);
              const backup = nextBackupIndex();
              const eligible = acceptRoutedOutput
                || !(isPreOutput502 || isPreOutput504)
                || !this.options.auth?.isAccountCoolingDown
                || hasHealthyBackup;
              if (!observed && backup !== -1 && eligible) {
                if (isPreOutput504) timeoutFailovers += 1;
                if (isPreOutput502) transportFailovers += 1;
                accountIndex = backup - 1;
                failoverToNext = true;
                break;
              }
              if (
                isPreOutput502
                && !observed
                && transportOnly
                && backup === -1
                && accountIndex === 0
                && singleAccountTransientRetries + singleAccountTransportRetries < 1
              ) {
                singleAccountTransportRetries += 1;
                this.options.onRobinTransientError?.({ accountId, detail: error.message, action: 'retry' });
                await sleepAbortable(this.options.robinTransientRetryDelayMs ?? 500, signal);
                forceRefresh = false;
                continue;
              }
              if (isPreOutput504 || isPreOutput502) throw error;
            }
            throw error;
          } finally {
            for (const cid of [...conversations]) {
              if (this.robinSessions.isActiveConversation(cid)) conversations.delete(cid);
            }
            await this.cleanup(conversations, headers);
            if (started !== undefined) {
              const robinRouting = useRobinGrpc
                ? (readRouting?.() ?? { requestedModel: input.model, verification: 'unconfirmed' })
                : undefined;
              const elapsedMs = Date.now() - started;
              options.onAttempt?.({
                startedAt: new Date(started).toISOString(),
                elapsedMs,
                status,
                requestId,
                completed,
                ...(robinRouting ? { robinRouting } : {}),
              });
              if (useRobinGrpc && robinRouting) {
                try {
                  this.options.onRobinAttemptSettled?.({
                    accountId,
                    model: input.model,
                    elapsedMs,
                    completed,
                    aborted: signal.aborted,
                    robinRouting,
                  });
                } catch {}
              }
            }
          }
        }

        if (!failoverToNext) break;
      }
    } finally {
      release();
    }
  }
}
