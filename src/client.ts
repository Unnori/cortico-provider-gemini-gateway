import type { RobinIdleSample } from './robin-idle-shadow.ts';
import { createHash } from 'node:crypto';
import { RobinPool } from './robin-pool.ts';
import type { RobinCleanup } from './robin-cleanup.ts';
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
import {
  ConcurrencySemaphore,
  GatewayError,
  inspectHttpError,
  isRobinTermsError,
  KeyedSerialQueue,
  normalizeMaxConcurrency,
  sleepAbortable,
} from './queue.ts';
import {
  isRobinAttachmentLimit,
  isRobinGrpcRoute,
  resolveRobinAttachmentMime,
  resolveRobinMode,
  ROBIN_DEFAULT_ATTACHMENTS_PER_REQUEST,
  ROBIN_GRPC_PROCESS_QUERY,
  ROBIN_MAX_ATTACHMENT_BYTES,
  ROBIN_NATIVE_ATTACHMENT_MIMES,
  streamRobinGrpc,
  uploadRobinAttachments,
  type RobinContinuation,
  type RobinGrpcStreamSummary,
  type RobinPassiveQuotaObservation,
  type RobinRoutingObservation,
  type RobinUploadedAttachment,
} from './robin-grpc.ts';
import { canonicalRobinModelId, isRobinThinkingClampOnly, knownRobinModel } from './robin-models.ts';
import {
  RobinSessionCache,
  type RobinSessionDescriptor,
  type RobinSessionPlan,
} from './robin-session-cache.ts';
import {
  classifyRobinCannedRejection,
  findLatestMediaBatchStart,
  findPlainTextResyncOffset,
  longestCommonPrefix,
  resolveRobinGenerationTimeoutMs,
  resolveRobinStreamTimeouts,
  ROBIN_LONG_GRACE_TIMEOUT_MS,
  RobinAttemptTracker,
  routingReceipt,
  shouldHoldRobinCannedCandidate,
  type RobinAttemptRouting,
} from './robin-stream-helpers.ts';
import {
  decodeGatewayEvent, restoreRobinPlainTextPoison, RobinPartFilter, toGeminiRequest, toRobinContinuationRequest,
  toRobinRequest, toRpcRequest, ToolCallStream, unwrapRobinAutoLinks,
  type GatewayEvent, type GatewayProtocol, type GeminiChunk, type GeminiPart, type GeminiRequest,
  type ToolCallRepairStrategy, type UploadAttachment,
} from './shim.ts';
import { httpUrl, isLongGraceArmed, isTestFastCutArmed, record } from './state.ts';

export {
  classifyRobinCannedRejection,
  findLatestMediaBatchStart,
  resolveRobinStreamTimeouts,
  shouldHoldRobinCannedCandidate,
  type RobinAttemptRouting,
};

export interface RobinRoutePlan {
  /** Ordered accounts selected by the official account planner. */
  accounts: string[];
  /** The model the user asked for (the preference recorded on receipts). */
  requestedModel: string;
  /** The model actually sent on the wire (`gemini-auto` for a planned Auto fallback). */
  effectiveModel: string;
  /** Why the planner changed the wire model; absent for active Auto or named routes. */
  autoReason?: 'free' | 'quota';
}

export interface GatewayAuthProvider {
  accessToken(force?: boolean): Promise<string>;
  enabled?: () => boolean;
  selectAccounts?: (model?: string, signal?: AbortSignal) => string[] | Promise<string[]>;
  /** Official Robin account planning hook. Return `undefined` to use `selectAccounts`. */
  planRobinRoute?: (model?: string, signal?: AbortSignal) => RobinRoutePlan | undefined | Promise<RobinRoutePlan | undefined>;
  isAccountCoolingDown?: (accountId: string) => boolean;
  isAccountStickyHealthy?: (accountId: string, model?: string) => boolean;
  accessTokenFor?: (accountId: string, force?: boolean, failedToken?: string) => Promise<string>;
  clientInstanceIdFor?: (accountId: string) => string | undefined;
  onAccountPassiveQuota?: (accountId: string, quota: RobinPassiveQuotaObservation, modeCategory?: number) => void;
  onAccountSuccess?: (accountId: string, preserveHardStatus?: boolean, attemptStartedAt?: number) => void;
  onAccountFailure?: (accountId: string, status: number | null, detail?: string) => void;
  onAccountDowngrade?: (accountId: string, detail: string, modeCategory?: number) => void;
}

export interface GatewayClientOptions {
  robinCleanup?: RobinCleanup;
  verifyRobinOutput?: boolean;
  effectiveRobinModel?: (model: string, account: string) => string;
  robinSessionMode?: import('./options.ts').RobinSessionMode;
  robinIdleMinutes?: number;
  robinPool?: boolean;
  robinGzip?: boolean;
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
  /** Optional concurrency limit (1 = serial default; 2-3 allowed only for stateless temporary chats or Official Gemini REST). */
  maxConcurrency?: number;
  /** Shared by images, audio, video and files in a single Robin ProcessQuery. */
  robinMaxAttachments?: number;
  historyMedia?: HistoryMediaMode;
  uploadAttachment?: UploadAttachment;
  deleteConversation?: (conversationId: string) => Promise<void>;
  encodeRequest?: (request: GeminiRequest, upload: UploadAttachment | undefined, temporaryChat: boolean) => Promise<unknown>;
  decodeEvent?: (payload: unknown) => GatewayEvent;
  resolveRobinModeCategory?: (model: string, accountId?: string) => number | undefined;
  strictModelRouting?: boolean;
  /** Deliver usable output on its observed route, including incomplete responses. */
  acceptRoutedOutput?: boolean;
  /** Explicit opt-in for planning Auto once when every eligible account's quota is confirmed exhausted. */
  robinQuotaAutoFallback?: boolean;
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
    /** True once at least one chunk from this attempt was yielded to the caller. */
    delivered?: boolean;
    robinRouting: RobinAttemptRouting;
  }) => void;
  onToolCallRepair?: (info: { name: string; strategy: ToolCallRepairStrategy }) => void;
  onCleanupError?: (error: unknown) => void;
  proxyUrl?: string;
  robinTimeoutMs?: number;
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
  /** True when the caller (e.g. CustomGeminiProvider) already holds `acquireSessionLock(session.sessionKey)`. */
  sessionLockHeld?: boolean;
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
const ROBIN_STATEFUL_CURSOR_GRACE_MS = 15_000;

/**
 * TEST-ONLY fast-cut hook, armed either by the WebUI advanced-connection toggle (process-local) or
 * by env `CORTICO_GEMINI_GATEWAY_TEST_FAST_CUT=1`. When active every Robin stream closes 25ms after
 * `completed: true` (`CORTICO_GEMINI_GATEWAY_TEST_FAST_CUT_MS` overrides the value while armed) and
 * the session-cursor grace is dropped, so a turn can end before Robin commits it. It exists solely to reproduce an
 * upstream billing/accounting discrepancy for a bug report; it is intentionally absent from the
 * persisted config schema, `describe.json` and the marketplace UI.
 */
const TEST_FAST_CUT_ENV = 'CORTICO_GEMINI_GATEWAY_TEST_FAST_CUT';
export const TEST_FAST_CUT_GRACE_ENV = 'CORTICO_GEMINI_GATEWAY_TEST_FAST_CUT_MS';
export const TEST_FAST_CUT_GRACE_MS = 25;
const TEST_FAST_CUT_MAX_GRACE_MS = 60_000;
let testFastCutAnnounced = false;
let longGraceAnnounced = false;

/** Resolve the test-only fast-cut grace from env; unset/invalid values keep the 25ms default. */
export function resolveTestFastCutGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[TEST_FAST_CUT_GRACE_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return TEST_FAST_CUT_GRACE_MS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return TEST_FAST_CUT_GRACE_MS;
  return Math.min(parsed, TEST_FAST_CUT_MAX_GRACE_MS);
}

class RobinVerificationError extends GatewayError {
  constructor(detail: string) {
    super(409, 'generation', { detail: `${detail} Tool calls withheld.` });
  }
}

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

const ROBIN_LEVEL_BY_LABEL: Record<string, number> = { low: 1, medium: 4, high: 2 };

function verifiedRoute(r?: RobinAttemptRouting, opts?: { strict?: boolean }): boolean {
  if (r?.requestedModel==='gemini-auto') return r.verification==='confirmed' && !!r.attribution && !r.fallback && !r.downgradeReason;
  if (!r || r.verification !== 'confirmed' || !r.attribution
    || r.requestedModeCategory === undefined || r.resolvedModeCategory !== r.requestedModeCategory) return false;
  const strict = opts?.strict === true;
  const level = /\b(low|medium|high)(?: model)?$/i.exec(r.attribution)?.[1]?.toLowerCase();
  if (level && ROBIN_LEVEL_BY_LABEL[level] !== r.resolvedThinkingLevel) return false;
  if (r.requestedThinkingLevel === undefined || r.requestedThinkingLevel === r.resolvedThinkingLevel) return true;
  return !strict && !r.fallback && [0,1,2,4].includes(r.resolvedThinkingLevel ?? -1)
    && (!r.downgradeReason || isRobinThinkingClampOnly(r));
}

export class GatewayClient {
  private readonly queue = new ConcurrencySemaphore();
  private readonly sessionLocks = new KeyedSerialQueue();
  private readonly request: typeof fetch;
  private readonly h2Connector: Http2Connector;
  private readonly protocol: GatewayProtocol;
  private readonly base: string;
  private readonly options: GatewayClientOptions;
  private readonly robinAttachmentCache = new Map<string, { blobId: string; mimeType: string; expiresAt: number }>();
  private readonly robinSessions: RobinSessionCache;
  private readonly pool = new RobinPool();
  private lastMode?: string;
  stop() {
    this.pool.stop();
    this.robinSessions.forget();
  }

  constructor(options: GatewayClientOptions) {
    this.options = options;
    this.base = httpUrl(options.baseUrl).href;
    this.request = options.fetch ?? createProxyFetchFor(options.proxyUrl);
    this.h2Connector = options.connectHttp2 ?? createHttp2Connector(options.proxyUrl);
    this.protocol = options.protocol ?? 'rpc';
    this.robinSessions = options.robinSessionCache ?? new RobinSessionCache();
    this.robinSessions.onRetire = cid => options.robinCleanup?.retire(cid);
  }

  get gatewayProtocol(): GatewayProtocol {
    return this.protocol;
  }

  get effectiveHistoryMedia(): EffectiveHistoryMediaMode {
    return resolveEffectiveHistoryMedia(this.protocol, this.base, this.options.historyMedia);
  }

  isRobinStatefulSessionEnabled(): boolean {
    const enabled = typeof this.options.robinStatefulSession === 'function'
      ? this.options.robinStatefulSession()
      : this.options.robinStatefulSession;
    return this.protocol === 'robin' && enabled !== false;
  }

  get configuredMaxConcurrency(): number {
    return normalizeMaxConcurrency(this.options.maxConcurrency);
  }

  isTemporaryChatEnabled(): boolean {
    return this.options.temporaryChat ?? true;
  }

  resolveEffectiveConcurrency(): number {
    const configured = this.configuredMaxConcurrency;
    if (configured <= 1) return 1;
    // Official Gemini REST API is inherently stateless (presets set temporaryChat: false).
    if (this.protocol === 'gemini' && isOfficialGeminiBaseUrl(this.base)) {
      return configured;
    }
    // Strict anti-cross-talk gate: only stateless temporary chats may exceed concurrency 1.
    if (this.isTemporaryChatEnabled() && !this.isRobinStatefulSessionEnabled()) {
      return configured;
    }
    return 1;
  }

  acquireSessionLock(sessionKey: string, signal?: AbortSignal): Promise<() => void> {
    return this.sessionLocks.acquire(sessionKey, signal);
  }

  get sessionCache(): RobinSessionCache {
    return this.robinSessions;
  }

  private async headers(force: boolean, accountId?: string, failedToken?: string): Promise<{ headers: Headers; token?: string }> {
    const headers = this.options.resolveHeaders
      ? new Headers(this.options.resolveHeaders())
      : new Headers(this.options.headers);
    let token: string | undefined;
    if (this.options.auth && (!this.options.auth.enabled || this.options.auth.enabled())) {
      token = accountId && this.options.auth.accessTokenFor
        ? (force && failedToken
          ? await this.options.auth.accessTokenFor(accountId, force, failedToken)
          : await this.options.auth.accessTokenFor(accountId, force))
        : await this.options.auth.accessToken(force);
      headers.set(this.options.authHeader ?? 'Authorization', `${this.options.authPrefix ?? 'Bearer '}${token}`);
    }
    return { headers, token };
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
    const limit = this.options.robinMaxAttachments ?? ROBIN_DEFAULT_ATTACHMENTS_PER_REQUEST;
    if (!isRobinAttachmentLimit(limit)) throw new RangeError('Invalid Robin attachment limit');

    const accountPrefix = `${accountId ?? 'default'}:`;
    type AttachmentCandidate = {
      section: 'system' | 'turn';
      turnIndex: number;
      partIndex: number;
      bytes?: Buffer;
      mimeType: string | null;
      cacheKey: string;
    };

    // Select before uploads and prompt numbering so the labels match the actual wire attachments.
    const candidates: AttachmentCandidate[] = [];
    const collect = (section: 'system' | 'turn', turnIndex: number, parts: readonly GeminiPart[]) => {
      for (let partIndex = 0; partIndex < parts.length; partIndex++) {
        const { inlineData, fileData } = parts[partIndex];
        const media = inlineData ?? fileData;
        if (!media) continue;
        const bytes = inlineData && !customUploader ? Buffer.from(inlineData.data, 'base64') : undefined;
        const detected = bytes ? resolveRobinAttachmentMime(bytes, media.mimeType) : canonicalMime(media.mimeType);
        candidates.push({
          section,
          turnIndex,
          partIndex,
          bytes,
          mimeType: detected && ROBIN_NATIVE_ATTACHMENT_MIMES.has(detected) ? detected : null,
          cacheKey: '',
        });
      }
    };
    if (input.systemInstruction?.parts) collect('system', -1, input.systemInstruction.parts);
    input.contents.forEach((turn, turnIndex) => collect('turn', turnIndex, turn.parts));
    if (!candidates.length) return { request: input, uploader: undefined };

    const batchStartIndex = findLatestMediaBatchStart(input.contents);
    const keptKeys = new Set<string>();
    const keptList: AttachmentCandidate[] = [];
    let totalBytes = 0;
    for (let i = candidates.length - 1; i >= 0 && keptList.length < limit; i--) {
      const candidate = candidates[i];
      if (!candidate.mimeType) continue;
      if (candidate.section !== 'turn' || candidate.turnIndex < batchStartIndex) continue;
      const size = candidate.bytes?.length ?? 0;
      if (totalBytes + size > ROBIN_MAX_ATTACHMENT_BYTES) continue;
      totalBytes += size;
      keptList.push(candidate);
      keptKeys.add(`${candidate.section}:${candidate.turnIndex}:${candidate.partIndex}`);
    }
    keptList.reverse();

    const now = Date.now();
    this.pruneRobinAttachmentCache(now);
    // Keep every resolved blobId in a request-local map so concurrent cache eviction or 401 clears
    // on another stream can never cause a missing-entry crash when rewriting this request's parts.
    const resolvedBlobs = new Map<string, { blobId: string; mimeType: string }>();
    const toUpload: { cacheKey: string; data: Buffer; mimeType: string }[] = [];
    const seenUploadKeys = new Set<string>();
    for (const candidate of keptList) {
      if (!candidate.bytes || !candidate.mimeType) continue;
      const hash = createHash('sha256').update(candidate.mimeType).update(':').update(candidate.bytes).digest('hex');
      candidate.cacheKey = `${accountPrefix}${hash}`;
      if (resolvedBlobs.has(candidate.cacheKey) || seenUploadKeys.has(candidate.cacheKey)) continue;
      const cached = this.robinAttachmentCache.get(candidate.cacheKey);
      if (cached && cached.expiresAt > now) {
        resolvedBlobs.set(candidate.cacheKey, { blobId: cached.blobId, mimeType: cached.mimeType });
        continue;
      }
      seenUploadKeys.add(candidate.cacheKey);
      toUpload.push({ cacheKey: candidate.cacheKey, data: candidate.bytes, mimeType: candidate.mimeType });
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
        const entry = { blobId: uploaded[i].blobId, mimeType: uploaded[i].mimeType };
        resolvedBlobs.set(toUpload[i].cacheKey, entry);
        this.robinAttachmentCache.set(toUpload[i].cacheKey, { ...entry, expiresAt });
      }
      this.pruneRobinAttachmentCache();
    }

    const byKey = new Map<string, AttachmentCandidate>();
    for (const candidate of candidates) {
      byKey.set(`${candidate.section}:${candidate.turnIndex}:${candidate.partIndex}`, candidate);
    }
    const rewriteParts = (section: 'system' | 'turn', turnIndex: number, parts: readonly GeminiPart[]): GeminiPart[] =>
      parts.map((part, partIndex) => {
        const media = part.inlineData ?? part.fileData;
        if (!media) return part;
        const key = `${section}:${turnIndex}:${partIndex}`;
        const candidate = byKey.get(key);
        if (!candidate || !keptKeys.has(key)) {
          if (candidate?.mimeType && (candidate.section !== 'turn' || candidate.turnIndex < batchStartIndex)) {
            return { text: candidate.mimeType.startsWith('image/') ? '[Earlier image omitted]' : '[Earlier attachment omitted]' };
          }
          const reason = !candidate?.mimeType
            ? `unsupported Robin attachment (${media.mimeType})`
            : (candidate.mimeType.startsWith('image/') ? 'oversized or excess image omitted' : 'oversized or excess attachment omitted');
          return { text: `[Attachment omitted: ${reason}]` };
        }
        if (!candidate.bytes) return part;
        const resolved = resolvedBlobs.get(candidate.cacheKey);
        if (!resolved) {
          throw new GatewayError(502, 'attachment upload', { detail: 'Missing resolved Robin attachment blob ID' });
        }
        return { fileData: { fileUri: resolved.blobId, mimeType: resolved.mimeType } };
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
    return { request: rewritten, uploader: customUploader };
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
    temporaryChat = this.isTemporaryChatEnabled(),
    policy?: {
      native: boolean; gzip: boolean; guarded: boolean; connector: Http2Connector;
      dispatched: boolean; textOnly: boolean;
      observe?: (cid: string) => void; receipt?: RobinAttemptRouting;
      upstreamMs?: number; firstToolMs?: number; started: number;
    },
    routingContext?: { requestedPreference?: string; autoReason?: 'free' | 'quota'; protectedTarget?: boolean },
  ): AsyncGenerator<GeminiChunk> {
    const startedAt = performance.now();
    const thinkingCfg = record(input.generationConfig?.thinkingConfig);
    const includeThoughts = typeof thinkingCfg?.includeThoughts === 'boolean' ? thinkingCfg.includeThoughts : true;
    const reasoningEffort = typeof thinkingCfg?.thinkingLevel === 'string' ? thinkingCfg.thinkingLevel : undefined;
    const isAutoModel = canonicalRobinModelId(input.model) === 'gemini-auto';
    const requestedOverrideModeCategory = this.options.resolveRobinModeCategory?.(input.model, accountId);
    const overrideModeCategory = isAutoModel ? undefined : requestedOverrideModeCategory;
    const requestedMode = resolveRobinMode(input.model, includeThoughts, reasoningEffort, overrideModeCategory);
    if ((strict || (acceptRoutedOutput && this.options.strictModelRouting))
        && !isAutoModel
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
        temporaryChat,
        { hasTools: hasDeclaredTools },
      )
      : await toRobinRequest(prepared.request, prepared.uploader, temporaryChat);
    signal.throwIfAborted();
    const attachments: RobinUploadedAttachment[] = (prompt.query.attachments ?? [])
      .map(att => ({ blobId: att.id, mimeType: canonicalMime(att.mimeType) }));

    // Deterministic `escape-repair` (unescaped backslashes or raw control chars inside otherwise
    // valid JSON strings) preserves exact JSON structure and tool semantics, so it does not require
    // discarding the stateful session cursor. Structural `lenient-json` fallback still invalidates
    // the cursor (conservatively including any future non-escape strategy) so ambiguous recovery rotates cleanly to a cold replay.
    let hadStructuralToolCallRepair = false;
    const parser = new ToolCallStream({
      onRepair: info => {
        if (info.strategy !== 'escape-repair') hadStructuralToolCallRepair = true;
        this.options.onToolCallRepair?.(info);
      },
    });
    let filter = new RobinPartFilter();
    let incompleteToolCall = false;
    const filterParts = (parts: GeminiPart[]): GeminiPart[] => {
      if (!acceptRoutedOutput) return filter.feed(parts);
      const output: GeminiPart[] = [];
      for (const part of parts) {
        if (filter.isTruncated) break;
        if (!part.thought && part.text?.startsWith('<tool_call>')) incompleteToolCall = true;
        else output.push(...filter.feed([part]));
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
    let yieldedAnyChunk = false;
    let truncatedEarly = false;
    let streamSummary: RobinGrpcStreamSummary | undefined;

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
        if (routingContext?.requestedPreference) receipt.requestedPreference = routingContext.requestedPreference;
        if (routingContext?.autoReason) receipt.autoReason = routingContext.autoReason;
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
        return receipt;
      },
    });

    const streamTimeouts = resolveRobinStreamTimeouts(this.options, { strict, acceptRoutedOutput, guarded: policy?.guarded });
    if (isLongGraceArmed()) {
      streamTimeouts.timeoutMs = ROBIN_LONG_GRACE_TIMEOUT_MS;
      if (!longGraceAnnounced) {
        longGraceAnnounced = true;
        console.info(`[gemini-gateway] long-writing grace armed: Robin generation budget ${ROBIN_LONG_GRACE_TIMEOUT_MS}ms (process-local, resets on restart)`);
      }
    }
    const testFastCut = isTestFastCutArmed() || process.env[TEST_FAST_CUT_ENV] === '1';
    if (testFastCut) {
      const fastCutGraceMs = resolveTestFastCutGraceMs();
      streamTimeouts.completedGraceMs = fastCutGraceMs;
      if (!testFastCutAnnounced) {
        testFastCutAnnounced = true;
        console.warn(`[gemini-gateway] TEST fast-cut armed: completed grace forced to ${fastCutGraceMs}ms (env ${TEST_FAST_CUT_GRACE_ENV} optional), session-cursor grace disabled (TEST ONLY, may drop the turn before Robin commits it)`);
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

    const clientInstanceId = accountId ? this.options.auth?.clientInstanceIdFor?.(accountId) : undefined;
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
      temporaryChat,
      nativeTemporary: policy?.native,
      onDispatch:()=>{if(policy) policy.dispatched=true;},
      onConversationId: policy?.observe,
      gzip: policy?.gzip,
      ...(clientInstanceId ? { clientInstanceId } : {}),
      ...(session?.plan.mode === 'continue' ? { continuation: session.plan.continuation } : {}),
      signal,
      ...streamTimeouts,
      ...(session && streamTimeouts.completedGraceMs === undefined
        ? { sessionCursorGraceMs: ROBIN_STATEFUL_CURSOR_GRACE_MS }
        : {}),
      ...(testFastCut ? { sessionCursorGraceMs: 0 } : {}),
      connectHttp2: policy?.connector ?? this.h2Connector,
      onStatus: (httpStatus, requestId) => onMeta({ status: httpStatus, requestId }),
      onStreamSummary: summary => {
        streamSummary = summary;
        if (policy && summary.sawGrpcStatusOk) policy.upstreamMs ??= Date.now()-policy.started;
      },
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
              'Robin continuation returned a different conversation',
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
      if (frame.passiveQuota && accountId) {
        this.options.auth?.onAccountPassiveQuota?.(accountId, frame.passiveQuota, requestedMode.modeCategory);
      }
      tracker.observeFrame(frame, Math.round(performance.now() - startedAt));
      if (policy) {
        const ready=verifiedRoute(policy.receipt,{strict});
        policy.receipt=routingReceipt(tracker.snapshot());
        if (policy.guarded && !strict && !ready && verifiedRoute(policy.receipt,{strict}) && continuationVerified && yieldedAnyChunk) {
          yield {};
        }
        if (frame.completed) policy.upstreamMs ??= Date.now()-policy.started;
        const pendingClamp=policy.receipt.downgradeReason===8 && policy.receipt.resolvedModeCategory===undefined;
        if (policy.guarded && !pendingClamp && policy.receipt.verification==='different' && !/legacy/i.test(policy.receipt.attribution ?? '') && !acceptRoutedOutput && !policy.native) {
          throw new RobinDowngradeError('Upstream model differs from the requested route');
        }
      }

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
      if (truncatedEarly) continue; // Ignore simulated follow-up turns while reading late routing evidence.

      const rawParts: GeminiPart[] = [];
      if (includeThoughts && typeof frame.thought === 'string' && frame.thought.length > 0) {
        lastRawThought = frame.thought;
        const normalizedThought = restoreRobinPlainTextPoison(
          unwrapRobinAutoLinks(frame.thought),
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
        lastRawText = frame.text;
        const normalizedText = restoreRobinPlainTextPoison(
          unwrapRobinAutoLinks(frame.text),
          { holdTrailingPartial: !frame.completed },
        );
        if (normalizedText !== emittedText) {
          if (normalizedText.startsWith(emittedText)) {
            const delta = normalizedText.slice(emittedText.length);
            emittedText = normalizedText;
            if (delta) rawParts.push(...parser.feed(delta));
          } else if (emittedToolCallCount === 0 && emittedVisibleTextCount === 0 && heldCannedText.length > 0) {
            parser.discardPending();
            heldCannedText = '';
            filter = new RobinPartFilter();
            emittedText = normalizedText;
            if (normalizedText) rawParts.push(...parser.feed(normalizedText));
          } else {
            const commonPrefixLen = longestCommonPrefix(emittedText, normalizedText);
            const committedOffset = emittedText.length - parser.pendingRawLength;
            if (
              commonPrefixLen >= committedOffset
              && (normalizedText.length >= emittedText.length || normalizedText.includes('</tool_call>') || frame.completed)
            ) {
              parser.discardPending();
              const resynced = normalizedText.slice(committedOffset);
              emittedText = normalizedText;
              if (resynced) rawParts.push(...parser.feed(resynced));
            } else if (normalizedText.length > emittedText.length) {
              const resyncOffset = findPlainTextResyncOffset(emittedText, normalizedText, commonPrefixLen);
              const delta = normalizedText.slice(resyncOffset);
              emittedText = normalizedText;
              if (delta) rawParts.push(...parser.feed(delta));
            }
          }
        }
      }

      const parts = collectOutputParts(filterParts(rawParts), false);
      const hasEmittedOutput = emittedToolCallCount > 0 || emittedVisibleTextCount > 0 || emittedThoughtCount > 0;
      const awaitingRoutingSignal = tracker.awaitingInitialSignal(allowDowngradeFailover, yieldedAnyChunk);
      received ||= Boolean(parts.length || heldCannedText.length > 0 || frame.completed || emittedText.length > 0 || lastRawText.length > 0);
      if (parts.length || (!awaitingRoutingSignal && !heldCannedText && (!parser.hasPendingToolMarkup || hasEmittedOutput) && (frame.responseId || frame.modelVersion))) {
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
        if (!strict && !acceptRoutedOutput && !policy?.guarded) break;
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
      const finalThought = restoreRobinPlainTextPoison(unwrapRobinAutoLinks(lastRawThought));
      if (finalThought.length > emittedThought.length && finalThought.startsWith(emittedThought)) {
        const delta = finalThought.slice(emittedThought.length);
        emittedThought = finalThought;
        if (delta) heldTailParts.push({ text: delta, thought: true });
      }
    }
    if (lastRawText && !truncatedEarly) {
      const finalText = restoreRobinPlainTextPoison(unwrapRobinAutoLinks(lastRawText));
      if (finalText.length > emittedText.length && finalText.startsWith(emittedText)) {
        const delta = finalText.slice(emittedText.length);
        emittedText = finalText;
        if (delta) heldTailParts.push(...parser.feed(delta));
      }
    }
    const parserTail = [...heldTailParts, ...parser.finish()];
    const hadPendingToolMarkup = parser.hadUnrecoveredToolMarkup;
    const trailingPart = parserTail.at(-1);
    if (acceptRoutedOutput && !filter.isTruncated && hadPendingToolMarkup && trailingPart?.text?.startsWith('<tool')
      && '<tool_call>'.startsWith(trailingPart.text)) {
      parserTail.pop();
      incompleteToolCall = true;
    }
    const tail = collectOutputParts([...filterParts(parserTail), ...filter.finish()], true);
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

    if (policy?.guarded) {
      const receipt=routingReceipt(observation);
      const matched=verifiedRoute(receipt,{strict}) && !finalDowngrade;
      const auto=/^used auto model selection$/i.test(receipt.attribution ?? '');
      const known=auto || (receipt.attribution && !/legacy/i.test(receipt.attribution)
        && receipt.resolvedModeCategory!==undefined && receipt.resolvedThinkingLevel!==undefined);
      const allowedText=!strict && !routingContext?.protectedTarget && !routingContext?.autoReason
        && ((policy.native && auto) || (acceptRoutedOutput && known));
      policy.textOnly=!matched;
      if (!upstreamComplete || streamSummary?.endedByDeadline || incompleteToolCall || (hadPendingToolMarkup && emittedToolCallCount>0)
        || (!matched && (!allowedText || emittedVisibleTextCount===0))) {
        const detail = streamSummary?.endedByDeadline
          ? 'Robin deadline expired before verification. Check the connection and timeout settings.'
          : !upstreamComplete
            ? streamSummary?.endedByIdleTimeout
              ? 'Robin idle timeout before upstream completion. Check idle timeouts; the last model label may be provisional.'
              : 'Robin stream closed without completion confirmation. Check the connection.'
            : incompleteToolCall || (hadPendingToolMarkup && emittedToolCallCount>0)
              ? 'Robin returned incomplete tool arguments. Check the tool response.'
              : /^used legacy model$/i.test(receipt.attribution ?? '')
                ? 'Robin completed with a Legacy label. The requested model could not be confirmed. Check model availability.'
                : 'Robin route not verified. Check the model and reasoning level.';
        throw new RobinVerificationError(detail);
      }
    }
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
      && !hadStructuralToolCallRepair
      && !incompleteToolCall
      && !signal.aborted
      && !finalDowngrade
      && (!policy?.guarded || verifiedRoute(routingReceipt(observation),{strict}))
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
      candidates: [{ ...(tail.length ? { content: { role: 'model', parts: tail } } : {}), finishReason }],
      ...(estimatedUsage ? { usageMetadata: estimatedUsage } : {}),
    };
  }

  async *stream(input: GeminiRequest, options: GatewayStreamOptions = {}): AsyncGenerator<GeminiChunk> {
    const route = this.resolveGenerationRoute();
    const useRobinGrpc = this.protocol === 'robin' && isRobinGrpcRoute(route) && !this.options.encodeRequest && !this.options.decodeEvent;
    const mode=this.options.robinSessionMode;
    const guarded=useRobinGrpc && (this.options.verifyRobinOutput ?? mode!==undefined);
    const temporaryChat = mode ? mode!=='fast' : this.isTemporaryChatEnabled();
    const idle=this.options.robinIdleMinutes ?? 10;
    const gzip=this.options.robinGzip===true;
    const usePool=this.options.robinPool===true;
    const proxy=this.options.proxyUrl;
    const connector=this.options.connectHttp2 ?? (guarded ? createHttp2Connector(proxy) : this.h2Connector);
    const baseAcceptRoutedOutput = useRobinGrpc && this.options.acceptRoutedOutput === true && !(guarded && this.options.strictModelRouting);
    const baseStrict = this.protocol === 'robin' && this.options.strictModelRouting === true && !baseAcceptRoutedOutput;
    const planRoute = this.options.auth?.planRobinRoute;
    const sessionDescriptor = options.session;
    const statefulEnabled = useRobinGrpc
      && this.isRobinStatefulSessionEnabled()
      && Boolean(sessionDescriptor && !sessionDescriptor.diagnostic);
    const effectiveConcurrency = this.resolveEffectiveConcurrency();
    // Strict lock ordering: per-sessionKey serial lock -> global semaphore, avoiding deadlocks and slot starvation.
    const releaseSession = statefulEnabled && sessionDescriptor && !options.sessionLockHeld
      ? await this.sessionLocks.acquire(sessionDescriptor.sessionKey, options.signal)
      : undefined;
    let releaseQueue: (() => void) | undefined;
    try {
      releaseQueue = await this.queue.acquire(options.signal, effectiveConcurrency);
      if (this.lastMode!==mode) this.robinSessions.forget();
      this.lastMode=mode;
      if (baseStrict && !useRobinGrpc) {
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
      // Robin may spend several minutes thinking on very large contexts; keep the outer cleanup
      // deadline above the inner generation budget so it never preempts `streamRobinGrpc`.
      const generationTimeoutMs = this.protocol === 'robin'
        ? resolveRobinGenerationTimeoutMs(this.options, isLongGraceArmed())
        : 300_000;
      const deadline = AbortSignal.timeout(this.protocol === 'robin' ? generationTimeoutMs + 300_000 : generationTimeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      const authActive = Boolean(this.options.auth && (!this.options.auth.enabled || this.options.auth.enabled()));
      const routePlan = authActive && planRoute
        ? await planRoute(input.model, signal)
        : undefined;
      signal.throwIfAborted();
      let selectedIds: string[];
      if (routePlan) {
        if (!Array.isArray(routePlan.accounts) || routePlan.accounts.length === 0) {
          throw new GatewayError(409, 'model selection', { detail: 'No available Robin account for this request' });
        }
        selectedIds = [...routePlan.accounts];
      } else {
        selectedIds = authActive && this.options.auth?.selectAccounts
          ? await this.options.auth.selectAccounts(input.model, signal)
          : [];
      }
      const requestedModel = routePlan?.requestedModel ?? input.model;
      const plannedModel = routePlan?.effectiveModel ?? input.model;
      const plannedAuto = !!routePlan?.autoReason;
      if (plannedAuto && (!useRobinGrpc || baseStrict || plannedModel !== 'gemini-auto')) {
        throw new GatewayError(400, 'generation', { detail: 'Planned Robin Auto requires the native ProcessQuery endpoint' });
      }
      const protectedTarget = !!routePlan && canonicalRobinModelId(plannedModel) !== 'gemini-3.5-flash-lite';
      const acceptRoutedOutput = !protectedTarget && baseAcceptRoutedOutput;
      const strict = baseStrict;
      const accountCandidates: (string | undefined)[] = selectedIds.length > 0 ? [...selectedIds] : [undefined];
      const thinkingCfg = record(input.generationConfig?.thinkingConfig);
      const sessionThinkingLevel = resolveRobinMode(
        plannedModel,
        typeof thinkingCfg?.includeThoughts === 'boolean' ? thinkingCfg.includeThoughts : true,
        typeof thinkingCfg?.thinkingLevel === 'string' ? thinkingCfg.thinkingLevel : undefined,
      ).thinkingLevel;
      if (statefulEnabled && sessionDescriptor && accountCandidates.length > 1) {
        const isStickyHealthy = this.options.auth?.isAccountStickyHealthy
          ? (id: string) => this.options.auth!.isAccountStickyHealthy!(id, plannedModel)
          : (id: string) => !this.options.auth?.isAccountCoolingDown?.(id);
        const stickyId = this.robinSessions.findStickyAccount(
          sessionDescriptor,
          plannedModel,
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
      let reconnected=false;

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
        let failedTokenForRefresh: string | undefined;
        let refreshed401 = false;
        const sessionAccountKey = accountId ?? 'default';
        let forceColdForAccount = false;
        let fallbackFromReason: string | undefined;

        for (let attempt = 0; attempt < 4; attempt++) {
          signal.throwIfAborted();
          let headers: Headers;
          let attemptToken: string | undefined;
          try {
            const resolved = await this.headers(forceRefresh, accountId, failedTokenForRefresh);
            headers = resolved.headers;
            attemptToken = resolved.token;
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
          let delivered = false;
          let started: number | undefined;
          let status: number | null = null;
          let upstreamRejected = false;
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
          const effectiveModel = routePlan
            ? plannedModel
            : (accountId && guarded ? this.options.effectiveRobinModel?.(input.model,accountId) ?? input.model : input.model);
          if (sessionDescriptor && guarded) this.robinSessions.retireOthers(sessionDescriptor.sessionKey,sessionAccountKey);
          let sessionPlan = statefulEnabled && sessionDescriptor
            ? this.robinSessions.plan(
              sessionDescriptor,
              sessionAccountKey,
              effectiveModel,
              sessionThinkingLevel,
              { forceCold: forceColdForAccount },
            )
            : undefined;
          const cleanup=useRobinGrpc && mode==='fast' ? this.options.robinCleanup : undefined;
          if (useRobinGrpc && mode==='fast' && (!cleanup || !accountId)) throw new GatewayError(400,'generation',{detail:'Fast sessions require an official Robin OAuth account and cleanup storage'});
          if (cleanup && sessionPlan?.mode==='continue' && sessionDescriptor && !cleanup.owns(sessionAccountKey,sessionPlan.continuation.conversationId)) {
            this.robinSessions.invalidate(sessionDescriptor.sessionKey,sessionAccountKey);
            sessionPlan=this.robinSessions.plan(sessionDescriptor,sessionAccountKey,effectiveModel,sessionThinkingLevel,{forceCold:true});
          }
          const lease=cleanup?.lease(sessionAccountKey,idle,sessionPlan?.mode==='continue'?sessionPlan.continuation.conversationId:undefined);
          const callerCancelled = () => options.signal?.aborted === true
            && signal.reason === options.signal.reason && options.signal.reason?.name !== 'TimeoutError';
          const borrowed=useRobinGrpc && usePool ? this.pool.borrow(createHash('sha256').update(JSON.stringify([
            this.base,proxy,accountId,[...headers.entries()],
          ])).digest('hex'),connector) : undefined;
          const timings: Partial<RobinAttemptRouting>={};
          const policy = {
            native:mode==='native',gzip,guarded,observe:lease?.observe,started:Date.now(),
            dispatched:false,textOnly:false,
            receipt:undefined as RobinAttemptRouting | undefined,upstreamMs:undefined as number|undefined,
            connector: (async (origin,opts)=>{
              const start=Date.now();
              const connection=await (borrowed?.connector ?? connector)(origin,opts);
              timings.connectMs=Date.now()-start;
              timings.reusedConnection=borrowed?.reused() ?? false;
              return connection;
            }) as Http2Connector,
          };
          try {
            if (useRobinGrpc) {
              started = Date.now();
              // Early release applies to verified prose only. Hold calls through terminal checks.
              const pending: GeminiChunk[] = [];
              let firstHeldTool: number | undefined;
              for await (const chunk of this.streamGrpcAttempt({...input,model:effectiveModel}, route, headers, signal, conversations, meta => {
                if (meta.status !== undefined) {
                  status = meta.status;
                  upstreamRejected = status === 401 || status === 403 || status === 429;
                }
                if (meta.requestId !== undefined) requestId = meta.requestId;
                if (!guarded && meta.observed && !strict && !acceptRoutedOutput) observed = true;
                if (meta.completed) completed = true;
                if (meta.downgraded !== undefined) downgradedDetail = meta.downgraded;
                if (meta.readRouting) readRouting = meta.readRouting;
                if (meta.sessionOutcome !== undefined) sessionOutcome = meta.sessionOutcome;
              }, accountId, allowDowngradeFailover && !policy.native, strict, acceptRoutedOutput, sessionPlan ? {
                plan: sessionPlan,
                ...(fallbackFromReason ? { fallbackFrom: fallbackFromReason } : {}),
              } : undefined, temporaryChat, policy, {
                requestedPreference: requestedModel,
                protectedTarget,
                ...(plannedAuto && routePlan?.autoReason ? { autoReason: routePlan.autoReason } : {}),
              })) {
                if (guarded) {
                  if (chunk.candidates?.some(c=>c.content?.parts.some(p=>p.functionCall))) {
                    timings.firstToolMs ??= Date.now()-started;
                    const content=chunk.candidates[0]?.content;
                    const split=content?.parts.findIndex(p=>!!p.functionCall) ?? -1;
                    if (content && split>0 && firstHeldTool===undefined && !strict) {
                      pending.push({candidates:[{content:{role:'model',parts:content.parts.splice(0,split)}}]});
                    }
                    firstHeldTool ??= pending.length;
                  }
                  if (chunk.candidates?.length) pending.push(chunk);
                  if (!strict && !plannedAuto && verifiedRoute(policy.receipt)) {
                    const count=firstHeldTool ?? pending.length;
                    if (firstHeldTool!==undefined) firstHeldTool=0;
                    for (const ready of pending.splice(0,count)) {
                      signal.throwIfAborted();
                      observed=true;
                      if (ready.candidates?.some(c=>c.content?.parts.some(p=>p.text && !p.thought))) timings.firstBodyMs ??=Date.now()-started;
                      delivered=true;
                      yield {...ready,modelVersion:policy.receipt?.attribution ?? effectiveModel};
                    }
                  }
                  continue;
                }
                const holdTool = acceptRoutedOutput && (pending.length > 0
                  || chunk.candidates?.some(candidate => candidate.content?.parts.some(part => part.functionCall)));
                if (strict || holdTool) pending.push(chunk);
                else if (!acceptRoutedOutput || chunk.candidates?.length) {
                  if (acceptRoutedOutput) observed = true;
                  delivered = true;
                  yield chunk;
                }
              }
              if (pending.length) {
                // Cortico freezes response.model on its first event. Give every
                // buffered chunk the verified final identity, including the first.
                const verifiedModel = readRouting?.().attribution ?? input.model;
                for (const chunk of pending) {
                  signal.throwIfAborted();
                  if (policy.textOnly) {
                    for (const c of chunk.candidates ?? []) {
                      if (c.content) c.content.parts=c.content.parts.filter(p=>!p.functionCall);
                    }
                    if (!chunk.candidates?.some(c=>c.finishReason || c.content?.parts.length)) continue;
                  }
                  observed = true;
                  if (chunk.candidates?.some(c=>c.content?.parts.some(p=>p.text && !p.thought))) timings.firstBodyMs ??=Date.now()-started;
                  delivered = true;
                  yield { ...chunk, modelVersion: verifiedModel };
                }
              }
              signal.throwIfAborted();
              if (statefulEnabled && sessionDescriptor) {
                if (sessionOutcome) {
                  const outcome = sessionOutcome;
                  conversations.delete(outcome.cid);
                  options.onSessionCandidate?.({
                    commit: assistantHash => {
                      if (this.lastMode!==mode || signal.aborted || (cleanup && !cleanup.owns(sessionAccountKey,outcome.cid))) return;
                      this.robinSessions.commit({
                        sessionKey: sessionDescriptor.sessionKey,
                        accountId: sessionAccountKey,
                        continuation: {
                          conversationId: outcome.cid,
                          turnResponseId: outcome.r2,
                          choiceId: outcome.rc,
                        },
                        model: effectiveModel,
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
                      if (callerCancelled() && sessionPlan?.mode === 'continue') return;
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
                  this.options.auth?.onAccountSuccess?.(accountId, true, started);
                } else if (downgradedDetail) {
                  this.options.auth?.onAccountDowngrade?.(accountId, downgradedDetail, readRouting?.().requestedModeCategory);
                } else {
                  this.options.auth?.onAccountSuccess?.(accountId, false, started);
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
              body = requestJson(await encode(preparedInput, upload, temporaryChat));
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
                delivered = true;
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
            delivered = true;
            yield { candidates: [{ ...(parts.length ? { content: { role: 'model', parts } } : {}), finishReason: finishReason ?? 'STOP' }] };
            if (accountId) this.options.auth?.onAccountSuccess?.(accountId, false, started);
            return;
          } catch (error) {
            if (error instanceof GatewayError) status = error.status;
            if (guarded && observed && !signal.aborted) {
              const reason = error instanceof RobinVerificationError ? error.body : 'Robin route changed or stream failed.';
              throw new GatewayError(409,'generation',{detail:`Partial output already delivered. ${reason} No replay.`,cause:error});
            }
            if (guarded && error instanceof GatewayError && [502,504].includes(error.status)) {
              if (policy.dispatched || signal.aborted || reconnected) throw error;
              if (borrowed && error.status===502 && /HTTP\/2 stream open failed/.test(error.message)) {
                borrowed.discard();
                reconnected=true;
                continue;
              }
            }
            if (error instanceof GatewayError && error.status === 401) {
              this.clearRobinAttachmentCacheFor(accountId);
            }
            if (!signal.aborted && error instanceof GatewayError && error.status === 401
                && !refreshed401 && authActive && !observed) {
              refreshed401 = true;
              forceRefresh = true;
              failedTokenForRefresh = attemptToken;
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
            // Cancellation abandons only the speculative turn. Never restore a dropped cursor:
            // the next plan must still pass all history, identity, ownership and TTL checks.
            if (statefulEnabled && sessionDescriptor &&
                !(sessionPlan?.mode === 'continue' && callerCancelled() && error === signal.reason && !lease?.conflict)) {
              this.robinSessions.invalidate(sessionDescriptor.sessionKey, sessionAccountKey);
            }
            if (error instanceof RobinContinuationFallbackError) {
              throw new GatewayError(502, 'generation', { detail: error.message });
            }
            if (!signal.aborted && !observed && error instanceof RobinDowngradeError) {
              if (accountId) this.options.auth?.onAccountDowngrade?.(accountId, error.detail, readRouting?.().requestedModeCategory);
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
            borrowed?.release();
            // Only the upstream response counts here, not a locally mapped error status.
            lease?.finish(policy.dispatched && !upstreamRejected, callerCancelled());
            if (!lease) await this.cleanup(conversations, headers);
            if (started !== undefined) {
              const robinRouting = useRobinGrpc
                ? (readRouting?.() ?? {
                  requestedModel: plannedModel,
                  requestedPreference: requestedModel,
                  verification: 'unconfirmed',
                  ...(plannedAuto && routePlan?.autoReason ? { autoReason: routePlan.autoReason } : {}),
                } as RobinAttemptRouting)
                : undefined;
              const elapsedMs = Date.now() - started;
              if (robinRouting && guarded) {
                Object.assign(robinRouting,timings,{upstreamMs:policy.upstreamMs,
                  tailMs:policy.upstreamMs===undefined?undefined:Math.max(0,elapsedMs-policy.upstreamMs),
                  ...(effectiveModel!==input.model && !plannedAuto?{migratedFrom:input.model}:{})});
                if (robinRouting.verification==='confirmed' && !verifiedRoute(robinRouting,{strict})) {
                  robinRouting.verification=robinRouting.resolvedThinkingLevel!==undefined
                    && robinRouting.requestedThinkingLevel!==robinRouting.resolvedThinkingLevel?'different':'unconfirmed';
                }
              }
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
                    delivered,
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
      releaseQueue?.();
      releaseSession?.();
    }
  }
}
