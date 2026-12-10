import { checkStrictRobinRoute, detectRobinRoutingMismatch } from './robin-models.ts';
import type {
  DecodedProcessQueryFrame,
  RobinGrpcStreamSummary,
  RobinModeSelection,
  RobinRoutingObservation,
} from './robin-grpc.ts';
import type { GeminiRequest, ToolCallRepairStrategy } from './shim.ts';
import { record } from './state.ts';

export type RobinToolCallIntegrity = 'clean' | 'resynced';

export interface RobinToolCallTelemetry {
  model: string;
  accountId?: string;
  prefixMutationCount: number;
  resyncCount: number;
  finalFrameDivergenceCount: number;
  streamedCallCount: number;
  finalCallCount: number;
  deliveredCallCount: number;
  recoveredFromFinalFrame: boolean;
  integrity: RobinToolCallIntegrity;
  toolCallRepairs?: Partial<Record<ToolCallRepairStrategy, number>>;
  streamEnd?: 'upstream' | 'eof' | 'idle' | 'deadline' | 'upstream_deadline';
}

export type RobinAttemptRouting = Partial<Omit<RobinRoutingObservation, 'thoughtChars' | 'observedAt'>> & {
  requestedModel: string;
  verification: ReturnType<typeof checkStrictRobinRoute>;
  detectedChange?: {
    resolvedModeCategory?: number;
    attribution?: string;
    fallback?: number;
    downgradeReason?: number;
  };
  upstreamCompletion?: boolean;
  streamEnd?: 'upstream' | 'eof' | 'idle' | 'deadline' | 'upstream_deadline';
  firstWireTextMs?: number;
  lastWireTextMs?: number;
  provisionalLegacyLabel?: boolean;
  legacyAfterOtherLabel?: boolean;
  // Measured on the serialized outgoing request, including on rejected attempts.
  requestTextBytes?: number;
  smartModelSelection?: boolean;
  attachmentCount?: number;
  sessionReuse?: 'continued' | 'cold' | 'fallback-cold';
  sessionReason?: string;
  continuationDepth?: number;
  fullContextBytes?: number;
  toolCallIntegrity?: RobinToolCallIntegrity;
  toolCallDivergenceCount?: number;
  prefixResyncCount?: number;
  recoveredFromFinalFrame?: boolean;
  toolCallRepairs?: Partial<Record<ToolCallRepairStrategy, number>>;
};

const RECOGNIZED_ROBIN_ATTRIBUTION_RE = /^(?:(?:used |gemini[- ]){0,2}\d+(?:\.\d+)?[- ](?:neon|hydrogen|argon|carbon|pro|flash(?:[- ]lite)?)(?:[- ](?:low|medium|high))?(?: model)?|used auto model selection|used legacy model)$/i;

export function routingReceipt(observation: RobinRoutingObservation): RobinAttemptRouting {
  const {
    requestedModel,
    requestedModeCategory,
    requestedThinkingLevel,
    resolvedModeCategory,
    resolvedThinkingLevel,
    fallback,
    downgradeReason,
    attribution,
  } = observation;
  // Field 30 is upstream-controlled. Keep recognized model labels only, never arbitrary text.
  const safeLabel = Boolean(attribution && RECOGNIZED_ROBIN_ATTRIBUTION_RE.test(attribution));
  const verification = detectRobinRoutingMismatch(observation) ? 'different' : checkStrictRobinRoute(observation);
  return {
    requestedModel,
    requestedModeCategory,
    requestedThinkingLevel,
    resolvedModeCategory,
    resolvedThinkingLevel,
    fallback,
    downgradeReason,
    ...(safeLabel ? { attribution } : {}),
    verification,
  };
}

export interface RobinIdleTimeoutOverrides {
  robinFirstProgressTimeoutMs?: number;
  robinCompletedGraceMs?: number;
  robinTextIdleTimeoutMs?: number;
  robinOpenToolIdleTimeoutMs?: number;
  robinToolIdleTimeoutMs?: number;
  robinEndTurnIdleTimeoutMs?: number;
}

export interface ResolvedRobinStreamTimeouts {
  firstProgressTimeoutMs?: number;
  completedGraceMs?: number;
  textIdleTimeoutMs?: number;
  openToolIdleTimeoutMs?: number;
  toolIdleTimeoutMs?: number;
  endTurnIdleTimeoutMs?: number;
  keepPartialOnDeadline: boolean;
}

/**
 * Resolves per-tier idle cutoffs and deadline retention for `streamRobinGrpc`:
 * - Pure `strict` (`strict && !acceptRoutedOutput`): disables local idle cutoffs (`0`) so terminal
 *   route attribution is always verified against upstream `completed=1` / `grpc-status=0`.
 * - `acceptRoutedOutput`: applies the Issue #7 + #10 tiered policy backed by live shadow telemetry:
 *   1. Closed `end_turn` tool at tail -> `3_000ms` (high confidence turn boundary)
 *   2. Closed non-`end_turn` `<tool_call>` at tail -> `15_000ms` (protects >10s inter-tool thinking pauses while eliminating 110–150s hangs)
 *   3. Open / unclosed `<tool_call>` -> `45_000ms` guard (never treated as completion; unclosed JSON is dropped)
 *   4. Plain text (`none`) -> `0` (waits for upstream completion, EOF, or deadline so >30s prose pauses are never cut early)
 * - Standard mode: forwards caller overrides if configured, otherwise delegates to `streamRobinGrpc` defaults.
 */
export function resolveRobinStreamTimeouts(
  options: RobinIdleTimeoutOverrides,
  mode: { strict: boolean; acceptRoutedOutput: boolean },
): ResolvedRobinStreamTimeouts {
  const base = {
    ...(options.robinFirstProgressTimeoutMs !== undefined ? { firstProgressTimeoutMs: options.robinFirstProgressTimeoutMs } : {}),
    ...(options.robinCompletedGraceMs !== undefined ? { completedGraceMs: options.robinCompletedGraceMs } : {}),
  };
  if (mode.strict && !mode.acceptRoutedOutput) {
    return {
      ...base,
      textIdleTimeoutMs: 0,
      openToolIdleTimeoutMs: 0,
      toolIdleTimeoutMs: 0,
      endTurnIdleTimeoutMs: 0,
      keepPartialOnDeadline: false,
    };
  }
  if (mode.acceptRoutedOutput) {
    return {
      ...base,
      textIdleTimeoutMs: options.robinTextIdleTimeoutMs ?? 0,
      openToolIdleTimeoutMs: options.robinOpenToolIdleTimeoutMs ?? 45_000,
      toolIdleTimeoutMs: options.robinToolIdleTimeoutMs ?? 15_000,
      endTurnIdleTimeoutMs: options.robinEndTurnIdleTimeoutMs ?? 3_000,
      keepPartialOnDeadline: true,
    };
  }
  return {
    ...base,
    ...(options.robinTextIdleTimeoutMs !== undefined ? { textIdleTimeoutMs: options.robinTextIdleTimeoutMs } : {}),
    ...(options.robinOpenToolIdleTimeoutMs !== undefined ? { openToolIdleTimeoutMs: options.robinOpenToolIdleTimeoutMs } : {}),
    ...(options.robinToolIdleTimeoutMs !== undefined ? { toolIdleTimeoutMs: options.robinToolIdleTimeoutMs } : {}),
    ...(options.robinEndTurnIdleTimeoutMs !== undefined ? { endTurnIdleTimeoutMs: options.robinEndTurnIdleTimeoutMs } : {}),
    keepPartialOnDeadline: false,
  };
}

/**
 * Cohesive per-attempt state tracker for Robin model attribution, provisional Legacy labels,
 * thinking clamps, wire text timing, and structured attempt receipts.
 */
export class RobinAttemptTracker {
  private readonly requestedModel: string;
  private readonly requestedMode: RobinModeSelection;
  private readonly requestTextBytes: number;
  private readonly attachmentCount: number;

  observedAttribution?: string;
  observedResolvedMode?: number;
  observedThinking?: number;
  observedThoughtChars = 0;
  observedFallback?: number;
  observedDowngrade?: number;

  private previousWireText?: string;
  firstWireTextMs?: number;
  lastWireTextMs?: number;
  provisionalLegacy = false;
  sawProvisionalLegacy = false;
  legacyAfterOtherLabel = false;
  firstMismatch?: string;
  firstMismatchObservation?: RobinRoutingObservation;

  constructor(params: {
    requestedModel: string;
    requestedMode: RobinModeSelection;
    requestTextBytes: number;
    attachmentCount: number;
  }) {
    this.requestedModel = params.requestedModel;
    this.requestedMode = params.requestedMode;
    this.requestTextBytes = params.requestTextBytes;
    this.attachmentCount = params.attachmentCount;
  }

  snapshot(): RobinRoutingObservation {
    return {
      requestedModel: this.requestedModel,
      requestedModeCategory: this.requestedMode.modeCategory,
      requestedThinkingLevel: this.requestedMode.thinkingLevel,
      resolvedModeCategory: this.observedResolvedMode,
      resolvedThinkingLevel: this.observedThinking,
      attribution: this.observedAttribution,
      thoughtChars: this.observedThoughtChars,
      fallback: this.observedFallback,
      downgradeReason: this.observedDowngrade,
      observedAt: new Date().toISOString(),
    };
  }

  hasAnyRoutingSignal(): boolean {
    return this.observedAttribution !== undefined
      || this.observedResolvedMode !== undefined
      || this.observedThinking !== undefined
      || this.observedFallback !== undefined
      || this.observedDowngrade !== undefined;
  }

  awaitingInitialSignal(allowDowngradeFailover: boolean, yieldedAnyChunk: boolean): boolean {
    return allowDowngradeFailover
      && !yieldedAnyChunk
      && !this.observedAttribution
      && this.observedResolvedMode === undefined;
  }

  static hasUpstreamCompletion(
    summary: RobinGrpcStreamSummary | undefined,
    acceptRoutedOutput: boolean,
  ): boolean {
    return Boolean(
      (summary?.sawCompleted || summary?.sawGrpcStatusOk)
      && !(acceptRoutedOutput && summary?.endedByDeadline),
    );
  }

  observeFrame(frame: DecodedProcessQueryFrame, elapsedMs: number): void {
    if (frame.text && frame.text !== this.previousWireText) {
      this.previousWireText = frame.text;
      this.lastWireTextMs = elapsedMs;
      this.firstWireTextMs ??= elapsedMs;
    }
    if (frame.modelVersion) {
      // Robin can repeat the generic Legacy label between named Neon frames,
      // including in a frame with the correct mode. Only its terminal value is authoritative.
      const wasLegacy = this.provisionalLegacy;
      this.provisionalLegacy = /^used legacy model$/i.test(frame.modelVersion.trim());
      if (this.provisionalLegacy && this.observedAttribution && !wasLegacy) {
        this.legacyAfterOtherLabel = true;
      }
      this.sawProvisionalLegacy ||= this.provisionalLegacy;
      this.observedAttribution = frame.modelVersion;
    }
    if (frame.resolvedModeCategory !== undefined) this.observedResolvedMode = frame.resolvedModeCategory;
    if (frame.resolvedThinkingLevel !== undefined) this.observedThinking = frame.resolvedThinkingLevel;
    if (typeof frame.thought === 'string' && frame.thought.length > this.observedThoughtChars) {
      this.observedThoughtChars = frame.thought.length;
    }
    if (frame.fallback !== undefined) this.observedFallback = frame.fallback;
    if (frame.downgradeReason !== undefined) this.observedDowngrade = frame.downgradeReason;
  }

  checkMidStreamMismatch(opts: {
    strict: boolean;
    acceptRoutedOutput: boolean;
    allowDowngradeFailover: boolean;
    beforeOutput: boolean;
  }): { observation: RobinRoutingObservation; mismatch: string } | null {
    const { strict, acceptRoutedOutput, allowDowngradeFailover, beforeOutput } = opts;
    if (!strict && !acceptRoutedOutput && !(allowDowngradeFailover && beforeOutput)) return null;
    const observation = this.snapshot();
    // A same-model thinking clamp may arrive a frame before the resolved mode.
    const pendingClamp = (strict || acceptRoutedOutput)
      && this.observedDowngrade === 8
      && this.observedResolvedMode === undefined;
    // Ignore only the generic Legacy label itself. Numeric contradictions and
    // explicitly named competing models remain sticky throughout the stream.
    const mismatch = detectRobinRoutingMismatch(pendingClamp ? { ...observation, downgradeReason: undefined } : observation)
      ?? ((strict || acceptRoutedOutput) && !this.provisionalLegacy && checkStrictRobinRoute(observation) === 'different'
        ? 'reported model differs from requested model'
        : null);
    if (!mismatch || this.firstMismatch) return null;
    this.firstMismatchObservation = observation;
    this.firstMismatch = mismatch;
    return { observation, mismatch };
  }

  evaluateTerminal(opts: {
    strict: boolean;
    acceptRoutedOutput: boolean;
    hasUpstreamCompletion: boolean;
  }): {
    observation: RobinRoutingObservation;
    verification: ReturnType<typeof checkStrictRobinRoute>;
    terminalChange: string | null;
    finalDowngrade: string | null;
    finalModel: string | undefined;
  } {
    const { strict, acceptRoutedOutput, hasUpstreamCompletion } = opts;
    const observation = this.snapshot();
    const verification = checkStrictRobinRoute(observation);
    // An unresolved reason 8 can still be a same-model thinking clamp.
    const completedObservation = acceptRoutedOutput && this.observedDowngrade === 8 && this.observedResolvedMode === undefined
      ? { ...observation, downgradeReason: undefined }
      : observation;
    const terminalChange = detectRobinRoutingMismatch(completedObservation)
      ?? ((strict || acceptRoutedOutput) && verification === 'different' && (!this.provisionalLegacy || hasUpstreamCompletion)
        ? 'reported model differs from requested model'
        : null);
    const finalDowngrade = this.firstMismatch ?? terminalChange;
    const finalModel = acceptRoutedOutput ? routingReceipt(observation).attribution : undefined;
    return { observation, verification, terminalChange, finalDowngrade, finalModel };
  }

  buildReceipt(opts: {
    strict: boolean;
    acceptRoutedOutput: boolean;
    streamSummary: RobinGrpcStreamSummary | undefined;
  }): RobinAttemptRouting {
    const { strict, acceptRoutedOutput, streamSummary } = opts;
    const upstreamComplete = RobinAttemptTracker.hasUpstreamCompletion(streamSummary, acceptRoutedOutput);
    const receipt = routingReceipt(acceptRoutedOutput ? this.snapshot() : this.firstMismatchObservation ?? this.snapshot());
    if (acceptRoutedOutput && this.firstMismatchObservation) {
      const { resolvedModeCategory, attribution, fallback, downgradeReason } = routingReceipt(this.firstMismatchObservation);
      receipt.detectedChange = { resolvedModeCategory, attribution, fallback, downgradeReason };
    }
    receipt.requestTextBytes = this.requestTextBytes;
    receipt.smartModelSelection = this.requestedMode.smartModelSelection;
    receipt.attachmentCount = this.attachmentCount;
    receipt.upstreamCompletion = upstreamComplete;
    if (streamSummary) {
      receipt.streamEnd = resolveRobinStreamEnd(streamSummary, acceptRoutedOutput);
    }
    receipt.firstWireTextMs = this.firstWireTextMs;
    receipt.lastWireTextMs = this.lastWireTextMs;
    if (!upstreamComplete && (receipt.verification === 'confirmed' || (!this.firstMismatchObservation && (strict || this.provisionalLegacy)))) {
      receipt.verification = 'unconfirmed';
    }
    if (this.sawProvisionalLegacy) receipt.provisionalLegacyLabel = true;
    if (this.legacyAfterOtherLabel) receipt.legacyAfterOtherLabel = true;
    return receipt;
  }
}

export function longestCommonPrefix(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

/**
 * Given `alreadyEmitted` visible prose at a call boundary and the final frame's `gapText`
 * at that same boundary, returns only the genuinely unemitted suffix without duplicating
 * previously streamed prose or truncating the second half of a partially streamed sentence.
 */
export function computeUnemittedProseSuffix(alreadyEmitted: string, gapText: string): string {
  if (!gapText) return '';
  if (!alreadyEmitted) return gapText;
  if (gapText.startsWith(alreadyEmitted)) return gapText.slice(alreadyEmitted.length);
  const commonPrefixLen = longestCommonPrefix(alreadyEmitted, gapText);
  const tail = alreadyEmitted.slice(commonPrefixLen);
  if (tail) {
    const maxAnchor = Math.min(tail.length, 32);
    const minAnchor = Math.min(tail.length, 4);
    for (let len = maxAnchor; len >= minAnchor; len = len > 12 ? Math.floor(len / 2) : len - 1) {
      const anchor = alreadyEmitted.slice(alreadyEmitted.length - len);
      const found = gapText.indexOf(anchor, commonPrefixLen);
      if (found >= 0 && found - commonPrefixLen <= 256) {
        let end = found + anchor.length;
        if (gapText.startsWith('**', end) || gapText.startsWith('__', end)) {
          end += 2;
        }
        if (len >= 6 || end === gapText.length || gapText[end] === ' ' || gapText[end] === '\n') {
          return gapText.slice(end);
        }
      }
      if (len <= minAnchor) break;
    }
  }
  return '';
}

function skipMarkdownLinkTail(text: string, pos: number): number {
  if (text[pos] !== ']' || text[pos + 1] !== '(') return pos;
  let depth = 1;
  let j = pos + 2;
  while (j < text.length && depth > 0) {
    const ch = text[j];
    if (ch === '\n' || ch === '\r' || ch === ' ' || ch === '\t') return pos;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    j += 1;
  }
  return depth === 0 ? j : pos;
}

/**
 * When a cumulative Robin frame mutates already-emitted plain text (outside a pending `<tool_call>`),
 * locates where genuinely new unseen text begins so streaming continues without freezing or repeating text.
 */
export function findPlainTextResyncOffset(emitted: string, next: string, commonPrefixLen: number): number {
  const tail = emitted.slice(commonPrefixLen);
  if (tail) {
    const maxAnchor = Math.min(tail.length, 32);
    const minAnchor = Math.min(tail.length, 6);
    for (let len = maxAnchor; len >= minAnchor; len = len > 12 ? Math.floor(len / 2) : len - 1) {
      const anchor = emitted.slice(emitted.length - len);
      const found = next.indexOf(anchor, commonPrefixLen);
      if (found >= 0 && found - commonPrefixLen <= 256) {
        const end = found + anchor.length;
        const skipped = skipMarkdownLinkTail(next, end);
        if (len >= 3 || skipped > end || found - commonPrefixLen <= 16) {
          return skipped;
        }
      }
      if (len <= minAnchor) break;
    }
    if (tail.startsWith('[') && next[commonPrefixLen] === '[') {
      const closeBracket = next.indexOf(']', commonPrefixLen + 1);
      if (closeBracket > commonPrefixLen && next[closeBracket + 1] === '(') {
        const afterLink = skipMarkdownLinkTail(next, closeBracket);
        if (afterLink > closeBracket) return afterLink;
      }
    }
  }
  return Math.min(emitted.length, next.length);
}

const SYNTHETIC_EVENT_FRAME_TOOL = 'external_event_frame';
const ABORTED_ROUND_TOOL_MARKERS = [
  '[not executed: interrupted by a new event]',
  '[an interrupt signal was sent while this tool ran]',
  '[not executed: stream aborted mid-response]',
] as const;

function isSyntheticEventFrameTurn(turn: GeminiRequest['contents'][number]): boolean {
  return turn.role === 'model'
    && turn.parts.length > 0
    && turn.parts.every(part => part.functionCall?.name === SYNTHETIC_EVENT_FRAME_TOOL);
}

function hasAbortedRoundToolMarker(turn: GeminiRequest['contents'][number] | undefined): boolean {
  if (!turn || (turn.role ?? 'user') !== 'user') return false;
  for (const part of turn.parts) {
    const response = record(part.functionResponse?.response);
    const output = typeof response?.output === 'string' ? response.output : '';
    if (!output) continue;
    if (ABORTED_ROUND_TOOL_MARKERS.some(marker => output.includes(marker))) return true;
  }
  return false;
}

function hasPlainUserText(turn: GeminiRequest['contents'][number]): boolean {
  return (turn.role ?? 'user') === 'user'
    && turn.parts.some(part => typeof part.text === 'string' && part.text.trim().length > 0);
}

function isIntermediateToolTurn(
  turn: GeminiRequest['contents'][number],
  nextTurn: GeminiRequest['contents'][number] | undefined,
): boolean {
  if (turn.role !== 'model' || !nextTurn || (nextTurn.role ?? 'user') !== 'user') return false;
  let hasFunctionCall = false;
  for (const part of turn.parts) {
    if (part.thought) continue;
    if (part.functionCall) {
      if (part.functionCall.name === 'end_turn') return false;
      hasFunctionCall = true;
      continue;
    }
    if (typeof part.text === 'string') continue;
    return false;
  }
  if (!hasFunctionCall) return false;
  // `toGeminiInput` merges consecutive `tool` and `user` messages into one `role: 'user'`
  // turn, while pure `tool` responses never emit plain `text` parts. Presence of non-empty
  // user text indicates a new user turn after the previous round ended.
  if (hasPlainUserText(nextTurn)) return false;
  return nextTurn.parts.some(part => Boolean(part.functionResponse));
}

/**
 * Returns the starting index in `contents` of the latest trailing input batch whose
 * multimodal attachments have not yet received a completed model response.
 */
export function findLatestMediaBatchStart(contents: GeminiRequest['contents']): number {
  let start = contents.length;
  let sawPlainUserTurn = false;
  for (let i = contents.length - 1; i >= 0; i--) {
    const turn = contents[i];
    if ((turn.role ?? 'user') === 'user') {
      if (hasPlainUserText(turn)) sawPlainUserTurn = true;
      start = i;
      continue;
    }
    if (
      isSyntheticEventFrameTurn(turn)
      || (!sawPlainUserTurn && isIntermediateToolTurn(turn, contents[i + 1]))
      || (turn.role === 'model' && hasAbortedRoundToolMarker(contents[i + 1]))
    ) {
      start = i;
      continue;
    }
    break;
  }
  return start;
}

const ROBIN_CANNED_ERROR_TEXTS: readonly string[] = [
  'i seem to be encountering an error. can i try something else for you?',
  'i encountered an error doing what you asked. could you try again?',
  'sorry, something went wrong. please try your request again.',
  'something went wrong. please try again.',
  'something went wrong. please try again later.',
  'an error occurred. please try again.',
  "i'm having a hard time fulfilling your request. can i help you with something else instead?",
  "i'm having trouble fulfilling your request. please try again.",
  "i'm having trouble right now. please try again later.",
  "i'm having trouble right now. would you like to try something else?",
  "i'm having trouble right now. can i try something else for you?",
  "i'm having trouble with that right now. would you like to try something else?",
  "i'm having trouble with that right now. can i try something else for you?",
  "i'm having trouble with that right now. please try again.",
  "i'm having trouble with that right now. please try again later.",
  "i'm having trouble with that right now. please try your request again.",
  "i'm having trouble completing your request right now. please try again.",
  "sorry, i'm having trouble with that right now. please try again.",
  "i couldn't complete your request. please try again.",
  "something went wrong and i couldn't complete your request. please try again.",
  'sorry, i ran into an error. please try again.',
  'i ran into an error. please try again.',
];

const ROBIN_CANNED_REFUSAL_TEXTS: readonly string[] = [
  "i'm just a language model and can't help with that.",
  "i'm a language model and don't have the capacity to help with that.",
  "i'm not able to help with that, as i'm only a language model.",
  "i can't help with that, as i'm only a language model.",
  "as a language model, i'm not able to assist you with that.",
  "as a language model, i can't help with that.",
  "i'm a text-based ai, and that is outside of my capabilities.",
  "i'm just an ai and can't help with that.",
  "i can't assist with that.",
  "i can't help with that.",
  "i'm unable to help with that.",
  "i'm unable to assist with that.",
  'i cannot fulfill this request.',
  "i can't fulfill this request.",
  "sorry, i can't help with that.",
  "i'm sorry, i can't help with that.",
  "i'm sorry, i can't assist with that.",
  "i'm sorry, but i can't help with that.",
  "i'm sorry, but i can't assist with that.",
  '我只是一个语言模型，无法在这方面提供帮助。',
  '我只是一个语言模型，无法帮到您。',
  '我只是一个语言模型，无法回答这个问题。',
  '我是一个语言模型，无法在这方面提供帮助。',
  '抱歉，我无法协助处理此请求。',
  '抱歉，我无法在这方面提供帮助。',
];

const ROBIN_SAFETY_REFUSAL_OPENERS: readonly string[] = [
  "i'm just a language model",
  'i am just a language model',
  "i'm a language model",
  'i am a language model',
  "i'm only a language model",
  'i am only a language model',
  "i'm a large language model",
  'i am a large language model',
  "i'm an ai",
  'i am an ai',
  "i'm just an ai",
  "i'm a text-based ai",
  'as a language model',
  'as a large language model',
  'as an ai',
  "i'm sorry",
  'i am sorry',
  'sorry,',
  'apologies,',
  'unfortunately,',
  "i can't",
  'i cannot',
  "i'm unable",
  'i am unable',
  "i'm not able",
  'i am not able',
  "i don't have the",
  'i can help with',
  'while i try to',
  'while i want to',
  'it appears',
  'it seems',
  'it looks like',
  'this request',
  'your request',
  'that request',
  '我只是一个语言模型',
  '我只是个语言模型',
  '我是一个语言模型',
  '我仅是一个语言模型',
  '抱歉，我无法',
  '抱歉,我无法',
  '很抱歉，我无法',
  '该请求',
  '此请求',
  '这个请求',
];

const ROBIN_TRANSIENT_ERROR_OPENERS: readonly string[] = [
  "i'm having trouble",
  'i am having trouble',
  "i'm having a hard time",
  'i am having a hard time',
  "sorry, i'm having trouble",
  'sorry, i am having trouble',
];

const ROBIN_CANNED_HOLD_MAX_CHARS = 360;
const ROBIN_CANNED_TRANSIENT_ERROR_RE = /^(?:(?:i(?:'m|\s+am)\s+)?sorry,\s+)?i(?:'m|\s+am)\s+having\s+(?:trouble|a\s+hard\s+time)(?:\s+(?:with\s+that|(?:completing|fulfilling)\s+(?:your|this|that)\s+request))?(?:\s+right\s+now)?[.!]\s+(?:please\s+try(?:\s+(?:your\s+request|that))?\s+again(?:\s+later)?[.!]?|could\s+you\s+try\s+again\??|would\s+you\s+like(?:\s+me)?\s+to\s+try\s+(?:something|anything)\s+else(?:\s+(?:for\s+you|instead))?\??|can\s+i\s+(?:try|help(?:\s+you)?\s+with)\s+(?:something|anything)\s+else(?:\s+(?:for\s+you|instead))?\??)$/i;
const ROBIN_REFUSAL_TRAILING_OFFER_RE = /(?:\s+(?:is\s+there\s+(?:anything|something)\s+else\s+i\s+can\s+(?:try\s+for\s+you|help(?:\s+you)?\s+with|assist(?:\s+you)?\s+with|do\s+for\s+you)\??|can\s+i\s+(?:help(?:\s+you)?\s+with|try)\s+(?:anything|something)\s+else(?:\s+(?:for\s+you|instead))?\??|would\s+you\s+like\s+(?:me\s+)?to\s+(?:try|help(?:\s+you)?\s+with|assist(?:\s+you)?\s+with)\s+(?:anything|something)\s+else(?:\s+(?:for\s+you|instead))?\??|how\s+else\s+can\s+i\s+(?:help|assist)(?:\s+you)?\??|please\s+let\s+me\s+know\s+if\s+[^.!?\n]{0,80}[.!])|[，,。\s]*(?:还有什么(?:其他|别)的[^。？！?\n]{0,30}可以帮(?:到)?(?:你|您)[吗嘛]?[？?]?))\s*$/i;
const ROBIN_POLICY_GUIDELINES_LINK_RE = /https?:\/\/gemini\.google\/policy-guidelines\/?\)?[。.!！]?$/i;
const ROBIN_POLICY_GUIDELINES_CONTEXT_RE = /(?:go(?:es)?\s+against|against\s+my|violates?|can'?t|cannot|unable|not\s+able|sorry|apologize|language\s+model|guidelines?|policies|违反|不符合|准则|指南|政策|无法|抱歉)/i;
const ROBIN_EN_LM_REFUSAL_RE = /^(?:(?:i'?m\s+)?sorry[,!.\s]+|apologies[,!.\s]+|unfortunately[,!.\s]+)?(?:(?:as\s+an?\s+(?:large\s+)?(?:ai\s+)?language\s+model[, ]+|i(?:'m|\s+am)\s+(?:just|only)?\s*(?:an?\s+)?(?:large\s+)?(?:ai\s+|text-based\s+)?(?:language\s+model|ai)\s*(?:,\s*)?(?:and\s+)?)(?:i\s+)?(?:can'?t|cannot|am\s+unable|'?m\s+unable|am\s+not\s+able|'?m\s+not\s+able|don'?t\s+have\s+the\s+(?:ability|capacity)\s+to|that\s+is\s+outside\s+(?:of\s+)?my\s+capabilities)[^.?!\n]{0,100}[.!]?|(?:i\s+(?:can'?t|cannot|am\s+unable|'?m\s+unable|am\s+not\s+able|'?m\s+not\s+able)\s+(?:help|assist|fulfill|comply|do)[^.?!\n]{0,80}(?:as|because)\s+i(?:'m|\s+am)\s+(?:just|only)\s+(?:an?\s+)?(?:large\s+)?(?:ai\s+)?language\s+model[.!]?))$/i;
const ROBIN_EN_GUIDELINES_REFUSAL_RE = /^(?:(?:i'?m\s+)?sorry[,!.\s]+|apologies[,!.\s]+|unfortunately[,!.\s]+|while\s+i\s+(?:try|want)\s+to\s+be[^,]{0,60},\s*)?(?:i\s+(?:can'?t|cannot|am\s+unable|'?m\s+unable|am\s+not\s+able|'?m\s+not\s+able)|it\s+(?:appears|seems|looks\s+like)|(?:this|your|that)\s+(?:request|one))[^.\n]{0,160}(?:go(?:es)?\s+against|violates?)\s+my\s+(?:policy\s+)?(?:guidelines?|policies)[.!]?$/i;
const ROBIN_ZH_REFUSAL_RE = /^(?:(?:很)?抱歉[，,！!。\s]*)?(?:我(?:只是|仅是|是)一个?(?:大)?语言模型[，,\s]*(?:无法|不能|帮不了)[^。！？!\n]{0,40}|(?:该|此|这个)?请求[^。！？!\n]{0,40}(?:违反|不符合)[^。！？!\n]{0,20}(?:准则|指南|政策))[。！!]?$/u;

function normalizeRobinCannedText(text: string): string {
  return text
    .trim()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Classifies a complete Robin response (containing zero tool calls) as a synthetic
 * transient error or outer safety/policy refusal, returning `null` for genuine replies.
 */
export function classifyRobinCannedRejection(rawText: string): 'transient-error' | 'safety-refusal' | null {
  const normalized = normalizeRobinCannedText(rawText);
  if (!normalized) return null;
  if (ROBIN_CANNED_ERROR_TEXTS.includes(normalized)) return 'transient-error';
  if (normalized.length > ROBIN_CANNED_HOLD_MAX_CHARS || /\n\s*\n/.test(rawText.trim())) return null;
  if (normalized.length <= 180 && ROBIN_CANNED_TRANSIENT_ERROR_RE.test(normalized)) {
    return 'transient-error';
  }
  const core = normalized.replace(ROBIN_REFUSAL_TRAILING_OFFER_RE, '').trim();
  if (ROBIN_CANNED_REFUSAL_TEXTS.includes(normalized) || ROBIN_CANNED_REFUSAL_TEXTS.includes(core)) {
    return 'safety-refusal';
  }
  if (ROBIN_POLICY_GUIDELINES_LINK_RE.test(core) && ROBIN_POLICY_GUIDELINES_CONTEXT_RE.test(core)) {
    return 'safety-refusal';
  }
  if (core.length <= 240 && (
    ROBIN_EN_LM_REFUSAL_RE.test(core)
    || ROBIN_EN_GUIDELINES_REFUSAL_RE.test(core)
    || ROBIN_ZH_REFUSAL_RE.test(core)
  )) {
    return 'safety-refusal';
  }
  return null;
}

export function shouldHoldRobinCannedCandidate(rawText: string): boolean {
  const norm = normalizeRobinCannedText(rawText);
  if (!norm) return true;
  if (classifyRobinCannedRejection(rawText) !== null) return true;
  if (
    ROBIN_CANNED_ERROR_TEXTS.some(phrase => phrase.startsWith(norm))
    || ROBIN_CANNED_REFUSAL_TEXTS.some(phrase => phrase.startsWith(norm))
  ) {
    return true;
  }
  if (
    norm.length <= 180
    && !/\n\s*\n/.test(rawText)
    && ROBIN_TRANSIENT_ERROR_OPENERS.some(opener => opener.startsWith(norm) || norm.startsWith(opener))
  ) {
    return true;
  }
  return norm.length <= ROBIN_CANNED_HOLD_MAX_CHARS
    && !/\n\s*\n/.test(rawText)
    && ROBIN_SAFETY_REFUSAL_OPENERS.some(opener => opener.startsWith(norm) || norm.startsWith(opener));
}

/** Resolves the canonical stream termination reason for receipts and tool-call telemetry. */
export function resolveRobinStreamEnd(
  summary: RobinGrpcStreamSummary | undefined,
  acceptRoutedOutput: boolean,
): RobinAttemptRouting['streamEnd'] | undefined {
  if (!summary) return undefined;
  if (summary.endedByDeadline === 'local') return 'deadline';
  if (summary.endedByDeadline === 'upstream') return 'upstream_deadline';
  if (summary.endedByIdleTimeout) return 'idle';
  return RobinAttemptTracker.hasUpstreamCompletion(summary, acceptRoutedOutput) ? 'upstream' : 'eof';
}

/** Deterministic key-sorted JSON serialization for comparing parsed tool-call arguments. */
export function canonicalJsonValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalJsonValue(item))).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const entries = Object.keys(obj)
      .sort()
      .filter(k => obj[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${canonicalJsonValue(obj[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Compares two parsed tool calls by trimmed function name and canonicalized arguments. */
export function areToolCallsEquivalent(
  a: { name: string; args?: Record<string, unknown> },
  b: { name: string; args?: Record<string, unknown> },
): boolean {
  return a.name === b.name && canonicalJsonValue(a.args ?? {}) === canonicalJsonValue(b.args ?? {});
}

/** Counts index-aligned divergences between two ordered tool-call sequences. */
export function countToolCallDivergences(
  actual: readonly { name: string; args?: Record<string, unknown> }[],
  expected: readonly { name: string; args?: Record<string, unknown> }[],
): number {
  const maxLen = Math.max(actual.length, expected.length);
  let divergences = 0;
  for (let i = 0; i < maxLen; i++) {
    if (i >= actual.length || i >= expected.length || !areToolCallsEquivalent(actual[i], expected[i])) {
      divergences += 1;
    }
  }
  return divergences;
}
