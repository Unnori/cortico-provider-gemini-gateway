import { randomUUID } from 'node:crypto';
import {
  GenerationError,
  priceUsage,
  standardUsage,
  unknownMeters,
  type GenerateOptions,
  type Generation,
  type ProviderAttempt,
  type TokenMeters,
} from 'cortico/core/generation.ts';
import {
  createResponse,
  type OutputItem,
  type Request,
  type Response,
  type StreamEvent,
} from 'cortico/protocol/open-responses/index.ts';
import { ResponseAccumulator, ResponseProtocolError } from 'cortico/protocol/open-responses/stream.ts';
import { BaseProvider, type ProviderHost } from 'cortico/providers/base.ts';
import { nativeChatInput, requestSpec, requestTools } from 'cortico/providers/transport/native-input.ts';
import type { NativeChatMessage } from 'cortico/providers/transport/native-types.ts';
import { chatMeters } from 'cortico/providers/transport/response-meters.ts';
import { canonicalMime, geminiModelId } from './catalog.ts';
import { GatewayClient, type GatewayAttempt, type RobinSessionCommitHandle } from './client.ts';
import { omittedMediaPlaceholder, pruneHistoricalInlineMedia } from './media-history.ts';
import type { EffectiveHistoryMediaMode } from './options.ts';
import { GatewayError } from './queue.ts';
import {
  estimateCanonicalContextMetrics,
  hashAssistantResponse,
  hashCanonicalMessage,
  hashSystemMessages,
  hashTools,
  type RobinSessionDescriptor,
} from './robin-session-cache.ts';
import {
  findLatestMediaBatchStart,
  type RobinToolCallIntegrity,
} from './robin-stream-helpers.ts';
import type { GeminiPart, GeminiRequest } from './shim.ts';
import { record } from './state.ts';

function inlineMedia(url: unknown): NonNullable<GeminiPart['inlineData']> {
  const match = typeof url === 'string' ? /^data:([^;,]+);base64,(.*)$/s.exec(url) : null;
  if (!match) throw new Error('Gemini media inputs require a base64 data URL with a MIME type');
  return { mimeType: canonicalMime(match[1]), data: match[2] };
}

const SAFE_TOOL_CALL_ID_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const ORDINAL_CALL_ID_RE = /^call_\d+_/;

/**
 * Ensures every emitted tool `call_id` is globally unique across the conversation history
 * and compatible with strict providers (DeepSeek / OpenAI <=40 chars / Claude `[a-zA-Z0-9_-]+`).
 * Always mints fresh IDs for text-parsed Robin/RPC tool calls so LLM-invented repeating IDs
 * like `call_0_end_turn` never poison history when hot-switching providers.
 */
function mintUniqueCallId(
  rawId: string | undefined,
  usedCallIds: Set<string>,
  alwaysMint: boolean,
): string {
  const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
  if (
    !alwaysMint
    && trimmed
    && SAFE_TOOL_CALL_ID_RE.test(trimmed)
    && !ORDINAL_CALL_ID_RE.test(trimmed)
    && !usedCallIds.has(trimmed)
  ) {
    usedCallIds.add(trimmed);
    return trimmed;
  }
  let generated: string;
  do {
    generated = `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  } while (usedCallIds.has(generated));
  usedCallIds.add(generated);
  return generated;
}

function toolConfig(choice: Request['tool_choice']): GeminiRequest['toolConfig'] {
  if (choice == null) return undefined;
  if (typeof choice !== 'string' && choice.type === 'function') {
    return { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [choice.name] } };
  }
  if (choice === 'none' || choice === 'auto' || choice === 'required') {
    return { functionCallingConfig: { mode: { none: 'NONE', auto: 'AUTO', required: 'ANY' }[choice] } };
  }
  throw new Error('Unsupported Gemini tool choice');
}

function buildGeminiRequestFromMessages(
  rawMessages: readonly NativeChatMessage[],
  request: Request,
  options: GenerateOptions,
  host: Pick<ProviderHost, 'readBlob' | 'keepThinking'>,
  accepts: (mime: string) => boolean,
  thoughtSignatures?: ReadonlyMap<string, string>,
  historyMedia: EffectiveHistoryMediaMode = 'all',
  deltaSlice?: { dialogMessages: readonly NativeChatMessage[]; startIndex: number },
): GeminiRequest {
  const spec = requestSpec(request, options);
  const system: GeminiPart[] = [];
  const contents: GeminiRequest['contents'] = [];
  const names = new Map<string, string>();
  const deferredBlobs: {
    turn: GeminiRequest['contents'][number];
    part: GeminiPart;
    handle: string;
    mimeType: string;
  }[] = [];

  let messagesToConvert: readonly NativeChatMessage[];
  if (deltaSlice) {
    // Seed tool-call ID -> function name mapping from the already-synced prefix so
    // `role: 'tool'` results inside the incremental tail resolve their function name.
    for (let i = 0; i < deltaSlice.startIndex; i++) {
      const prior = deltaSlice.dialogMessages[i];
      if (prior?.role !== 'assistant') continue;
      for (const call of prior.tool_calls ?? []) {
        names.set(call.id, call.function.name);
      }
    }
    messagesToConvert = deltaSlice.dialogMessages.slice(deltaSlice.startIndex);
  } else {
    messagesToConvert = rawMessages;
  }

  for (const message of messagesToConvert) {
    if (message.role === 'system') {
      if (!deltaSlice && message.content) system.push({ text: message.content });
      continue;
    }
    const parts: GeminiPart[] = [];
    if (message.role === 'assistant') {
      if (message.reasoning_content && (message.head || host.keepThinking())) parts.push({ text: message.reasoning_content, thought: true });
      if (message.content) parts.push({ text: message.content });
      for (const call of message.tool_calls ?? []) {
        const args = record(JSON.parse(call.function.arguments || '{}'));
        if (!args) throw new Error('Gemini function arguments must be a JSON object');
        names.set(call.id, call.function.name);
        const thoughtSignature = thoughtSignatures?.get(call.id);
        parts.push({
          functionCall: { name: call.function.name, id: call.id, args },
          ...(thoughtSignature ? { thoughtSignature } : {}),
        });
      }
    } else if (message.role === 'tool') {
      const id = message.tool_call_id;
      const name = id ? names.get(id) : undefined;
      if (!name) throw new Error('Gemini function output has no preceding function call');
      parts.push({ functionResponse: { name, id, response: { output: message.content } } });
    } else if (message.content && !message.parts) {
      parts.push({ text: message.content });
    }
    for (const part of message.parts ?? []) {
      if (part.type === 'text' && typeof part.text === 'string') {
        if (message.role !== 'tool' && part.text) parts.push({ text: part.text });
        continue;
      }
      const data = part.type === 'file' ? record(part.file)?.file_data : record(part.image_url)?.url;
      const media = inlineMedia(data);
      if (!accepts(media.mimeType)) throw new Error(`Gemini gateway model does not accept ${media.mimeType}`);
      parts.push({ inlineData: media });
    }
    const pendingForMessage: { part: GeminiPart; handle: string; mimeType: string }[] = [];
    for (const ref of message.blobs ?? []) {
      const mimeType = canonicalMime(ref.mime);
      if (!accepts(mimeType)) continue;
      if (historyMedia === 'latest') {
        const part: GeminiPart = { inlineData: { mimeType, data: '' } };
        parts.push(part);
        pendingForMessage.push({ part, handle: ref.handle, mimeType });
      } else {
        const data = host.readBlob(ref.handle);
        if (data) parts.push({ inlineData: { mimeType, data: data.toString('base64') } });
      }
    }
    if (!parts.length) continue;
    const role = message.role === 'assistant' ? 'model' : 'user';
    const last = contents.at(-1);
    let targetTurn: GeminiRequest['contents'][number];
    if (role === 'user' && last?.role === role) {
      last.parts.push(...parts);
      targetTurn = last;
    } else {
      targetTurn = { role, parts };
      contents.push(targetTurn);
    }
    for (const entry of pendingForMessage) {
      deferredBlobs.push({ turn: targetTurn, ...entry });
    }
  }
  if (historyMedia === 'latest' && deferredBlobs.length > 0) {
    const cutoff = findLatestMediaBatchStart(contents);
    const turnIndices = new Map(contents.map((turn, index) => [turn, index]));
    const droppedParts = new Set<GeminiPart>();
    for (const entry of deferredBlobs) {
      const turnIndex = turnIndices.get(entry.turn) ?? 0;
      if (turnIndex < cutoff) {
        delete entry.part.inlineData;
        entry.part.text = omittedMediaPlaceholder(entry.mimeType);
      } else {
        const data = host.readBlob(entry.handle);
        if (data) {
          entry.part.inlineData = { mimeType: entry.mimeType, data: data.toString('base64') };
        } else {
          droppedParts.add(entry.part);
        }
      }
    }
    if (droppedParts.size > 0) {
      for (let i = contents.length - 1; i >= 0; i--) {
        contents[i].parts = contents[i].parts.filter(part => !droppedParts.has(part));
        if (!contents[i].parts.length) contents.splice(i, 1);
      }
    }
  }
  const tools = deltaSlice ? undefined : requestTools(request);
  const generationConfig: NonNullable<GeminiRequest['generationConfig']> = {};
  if (spec.maxTokens !== undefined) generationConfig.maxOutputTokens = spec.maxTokens;
  if (spec.temperature !== undefined) generationConfig.temperature = spec.temperature;
  generationConfig.thinkingConfig = {
    includeThoughts: spec.thinking,
    ...(spec.reasoningEffort ? { thinkingLevel: spec.reasoningEffort } : {}),
  };
  if (request.top_p != null) generationConfig.topP = request.top_p;
  if (request.text?.format && request.text.format.type !== 'text') generationConfig.responseMimeType = 'application/json';
  if (request.text?.format?.type === 'json_schema') generationConfig.responseJsonSchema = request.text.format.schema;
  const result: GeminiRequest = {
    model: geminiModelId(spec.model), contents, ...(!deltaSlice && system.length && { systemInstruction: { parts: system } }),
    ...(tools?.length && { tools: [{ functionDeclarations: tools.map(tool => ({
      name: tool.name, description: tool.description, parametersJsonSchema: tool.parameters,
    })) }] }),
    toolConfig: deltaSlice ? undefined : toolConfig(request.tool_choice), generationConfig,
  };
  return historyMedia === 'latest' ? pruneHistoricalInlineMedia(result, { mode: 'latest' }) : result;
}

export function toGeminiInput(
  request: Request, options: GenerateOptions, host: Pick<ProviderHost, 'readBlob' | 'keepThinking'>,
  accepts: (mime: string) => boolean,
  thoughtSignatures?: ReadonlyMap<string, string>,
  historyMedia: EffectiveHistoryMediaMode = 'all',
): GeminiRequest {
  return buildGeminiRequestFromMessages(
    nativeChatInput(request, options),
    request,
    options,
    host,
    accepts,
    thoughtSignatures,
    historyMedia,
  );
}

function count(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function chatUsage(usage: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof usage.promptTokenCount !== 'number') return undefined;
  const input = count(usage.promptTokenCount) + count(usage.toolUsePromptTokenCount);
  const reasoning = count(usage.thoughtsTokenCount);
  const output = count(usage.candidatesTokenCount) + reasoning;
  return {
    prompt_tokens: input, completion_tokens: output, total_tokens: count(usage.totalTokenCount, input + output),
    prompt_tokens_details: { cached_tokens: count(usage.cachedContentTokenCount) },
    completion_tokens_details: { reasoning_tokens: reasoning },
  };
}

function chatFinish(reason: string): string {
  if (reason === 'STOP' || reason === 'FINISH_REASON_UNSPECIFIED') return 'stop';
  if (reason === 'MAX_TOKENS') return 'length';
  if (reason === 'ROBIN_INCOMPLETE_STREAM') return 'incomplete_stream';
  if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT'].includes(reason)) return 'content_filter';
  throw new Error(`Gemini gateway finished with ${reason}`);
}

type MutableOutput = {
  id: string;
  type: string;
  status?: string;
  content?: Array<{ type: string; text: string; annotations?: unknown[] }>;
  summary?: unknown[];
  call_id?: string;
  name?: string;
  arguments?: string;
  role?: string;
};

type ChunkMeta = { id?: string; model?: string; usage?: Record<string, unknown> };

/**
 * Open Responses stream assembly that eagerly closes each completed tool call
 * (and any preceding reasoning/text item) as soon as it arrives, unlocking Cortico's
 * native `EagerDispatch` so tools like `pet_say` / `console_send` run immediately
 * instead of waiting for HTTP/2 stream shutdown or idle timers.
 */
class GatewayResponseAssembly {
  private readonly response: Response;
  private readonly accumulator = new ResponseAccumulator();
  private sequence = 0;
  private started = false;
  private finishReason: string | null = null;
  private usage: TokenMeters = unknownMeters();
  private readonly output: MutableOutput[] = [];
  private readonly closed = new Set<number>();
  private openText: { kind: 'reasoning' | 'content'; index: number } | null = null;
  private lastTouched: number | null = null;

  constructor(request: Request) {
    this.response = createResponse(`resp_${randomUUID()}`, request);
  }

  private send(event: Record<string, unknown>, emit: (event: StreamEvent) => void): void {
    const complete = structuredClone({ ...event, sequence_number: this.sequence++ }) as StreamEvent;
    this.accumulator.accept(complete);
    emit(complete);
  }

  private ensureStarted(meta: ChunkMeta, emit: (event: StreamEvent) => void): void {
    if (meta.usage) this.usage = chatMeters(meta.usage);
    if (this.started) return;
    if (meta.id) this.response.id = meta.id;
    if (meta.model) this.response.model = meta.model;
    this.send({ type: 'response.created', response: this.response }, emit);
    this.started = true;
  }

  private closeOpenText(incomplete: boolean, emit: (event: StreamEvent) => void): void {
    if (!this.openText) return;
    const { index } = this.openText;
    this.openText = null;
    if (this.closed.has(index)) return;
    const item = this.output[index];
    const part = item.content![0];
    this.send({ type: 'response.content_part.done', output_index: index, item_id: item.id, content_index: 0, part }, emit);
    if (item.type !== 'reasoning') item.status = incomplete ? 'incomplete' : 'completed';
    this.send({ type: 'response.output_item.done', output_index: index, item }, emit);
    this.closed.add(index);
  }

  feedMeta(meta: ChunkMeta, emit: (event: StreamEvent) => void): void {
    this.ensureStarted(meta, emit);
  }

  feedText(kind: 'reasoning' | 'content', delta: string, meta: ChunkMeta, emit: (event: StreamEvent) => void): void {
    this.ensureStarted(meta, emit);
    if (!delta) return;
    if (this.openText && this.openText.kind !== kind) {
      this.closeOpenText(false, emit);
    }
    if (!this.openText) {
      const index = this.output.length;
      const item: MutableOutput = kind === 'reasoning'
        ? { type: 'reasoning', id: `rs_${randomUUID()}`, summary: [], content: [] }
        : { type: 'message', id: `msg_${randomUUID()}`, role: 'assistant', status: 'in_progress', content: [] };
      this.output.push(item);
      this.send({ type: 'response.output_item.added', output_index: index, item }, emit);
      const part = kind === 'reasoning'
        ? { type: 'reasoning_text', text: '' }
        : { type: 'output_text', text: '', annotations: [] };
      this.send({ type: 'response.content_part.added', output_index: index, item_id: item.id, content_index: 0, part }, emit);
      item.content = [part];
      this.openText = { kind, index };
    }
    const { index } = this.openText;
    const item = this.output[index];
    this.send({
      type: kind === 'reasoning' ? 'response.reasoning.delta' : 'response.output_text.delta',
      output_index: index,
      item_id: item.id,
      content_index: 0,
      delta,
      ...(kind === 'content' ? { logprobs: [] } : {}),
    }, emit);
    item.content![0].text += delta;
    this.lastTouched = index;
  }

  feedFunctionCall(
    call: { id: string; name: string; argumentsJson: string },
    meta: ChunkMeta,
    emit: (event: StreamEvent) => void,
  ): void {
    this.ensureStarted(meta, emit);
    this.closeOpenText(false, emit);
    const index = this.output.length;
    const item: MutableOutput = {
      type: 'function_call',
      id: `fc_${randomUUID()}`,
      call_id: call.id,
      name: call.name,
      arguments: '',
      status: 'in_progress',
    };
    this.output.push(item);
    this.send({ type: 'response.output_item.added', output_index: index, item }, emit);
    if (call.argumentsJson) {
      this.send({
        type: 'response.function_call_arguments.delta',
        output_index: index,
        item_id: item.id,
        delta: call.argumentsJson,
      }, emit);
      item.arguments = call.argumentsJson;
    }
    this.send({
      type: 'response.function_call_arguments.done',
      output_index: index,
      item_id: item.id,
      arguments: item.arguments,
    }, emit);
    item.status = 'completed';
    this.send({ type: 'response.output_item.done', output_index: index, item }, emit);
    this.closed.add(index);
    this.lastTouched = index;
  }

  setFinishReason(reason: string, meta: ChunkMeta, emit: (event: StreamEvent) => void, finalRobinModel?: string): void {
    this.ensureStarted(meta, emit);
    // Observed Robin attribution can settle after text starts; keep response ID stable
    // and publish the final observed attribution with the terminal event.
    if (finalRobinModel) this.response.model = finalRobinModel;
    this.finishReason = reason;
  }

  finish(emit: (event: StreamEvent) => void): Response {
    if (!this.finishReason) throw new ResponseProtocolError('Chat transport ended without finish_reason');
    const incomplete = this.finishReason === 'length' || this.finishReason === 'content_filter' || this.finishReason === 'incomplete_stream';
    this.closeOpenText(incomplete && this.openText?.index === this.lastTouched, emit);
    this.response.output = this.output as OutputItem[];
    this.response.usage = standardUsage(this.usage);
    this.response.status = incomplete ? 'incomplete' : 'completed';
    this.response.completed_at = Math.floor(Date.now() / 1000);
    this.response.incomplete_details = incomplete && this.finishReason !== 'incomplete_stream'
      ? { reason: this.finishReason === 'length' ? 'max_output_tokens' : 'content_filter' }
      : null;
    this.send({ type: `response.${this.response.status}`, response: this.response }, emit);
    return this.accumulator.finish();
  }

  snapshot(): Response | null {
    return this.accumulator.snapshot();
  }

  meters(): TokenMeters {
    return structuredClone(this.usage);
  }
}

export class CustomGeminiProvider extends BaseProvider {
  private readonly name: string;
  private readonly client: GatewayClient;
  private readonly host: ProviderHost;
  private readonly prepare: (model: string) => (mime: string) => boolean;
  private readonly thoughtSignatures = new Map<string, string>();

  constructor(
    name: string,
    client: GatewayClient,
    host: ProviderHost,
    prepare: (model: string) => (mime: string) => boolean,
  ) {
    super();
    this.name = name;
    this.client = client;
    this.host = host;
    this.prepare = prepare;
  }

  private rememberThoughtSignature(callId: string, signature: string): void {
    this.thoughtSignatures.delete(callId);
    this.thoughtSignatures.set(callId, signature);
    if (this.thoughtSignatures.size > 2_000) {
      const oldest = this.thoughtSignatures.keys().next().value;
      if (oldest !== undefined) this.thoughtSignatures.delete(oldest);
    }
  }

  get generationRoute(): string {
    return this.client.resolveGenerationRoute();
  }

  async respond(request: Request, options: GenerateOptions = {}): Promise<Generation> {
    const model = request.model ?? options.nativeSpec?.model ?? '';
    const origin = options.origin ?? { instance: this.name, module: 'gemini-gateway', model, compatibilityDomain: this.name };
    const assembly = new GatewayResponseAssembly({ ...request, model });
    const attempts: GatewayAttempt[] = [];
    const generationId = randomUUID();
    const outputLimit = (requestSpec(request, options).maxTokens ?? 65_536) * 12;
    let outputLength = 0;
    let nativeUsage: Record<string, unknown> | undefined;
    let robinToolCallIntegrity: RobinToolCallIntegrity | undefined;
    const emit = (event: StreamEvent) => {
      if ('delta' in event && typeof event.delta === 'string') {
        outputLength += event.delta.length;
        if (outputLength > outputLimit) throw new Error('Gemini gateway exceeded the output character limit');
      }
      if (!options.signal?.aborted) options.onEvent?.(event);
    };

    const attemptsFor = (response: Generation['response'] | null): ProviderAttempt[] => attempts.map((attempt, ordinal) => {
      const last = ordinal === attempts.length - 1;
      const meters = last ? assembly.meters() : unknownMeters();
      if (last && nativeUsage) meters.native = nativeUsage;
      if (attempt.robinRouting) {
        const mergedIntegrity: RobinToolCallIntegrity | undefined = last && robinToolCallIntegrity
          ? (robinToolCallIntegrity === 'resynced' || attempt.robinRouting.toolCallIntegrity === 'resynced'
            ? 'resynced'
            : (attempt.robinRouting.toolCallIntegrity ?? robinToolCallIntegrity))
          : attempt.robinRouting.toolCallIntegrity;
        const robinRouting = mergedIntegrity && mergedIntegrity !== attempt.robinRouting.toolCallIntegrity
          ? { ...attempt.robinRouting, toolCallIntegrity: mergedIntegrity }
          : attempt.robinRouting;
        meters.native = { ...meters.native, robinRouting };
      } else if (last && robinToolCallIntegrity) {
        meters.native = {
          ...meters.native,
          robinRouting: { requestedModel: model, verification: 'unconfirmed', toolCallIntegrity: robinToolCallIntegrity },
        };
      }
      return {
        id: randomUUID(), generationId, ordinal, origin, startedAt: attempt.startedAt, elapsedMs: attempt.elapsedMs,
        requestId: attempt.requestId, responseId: last ? response?.id ?? assembly.snapshot()?.id ?? null : null,
        outcome: last && options.signal?.aborted ? 'aborted' : attempt.completed && response?.status === 'completed' ? 'completed'
          : attempt.completed && response?.status === 'incomplete' ? 'incomplete' : 'failed',
        status: attempt.status, serviceTier: null, purpose: options.diagnostic ? 'diagnostic' : 'generation', meters,
        charges: priceUsage(meters, options.quote?.({ startedAt: attempt.startedAt, requestedServiceTier: null }) ?? []),
      };
    });
    let sessionCommitHandle: RobinSessionCommitHandle | undefined;
    try {
      const accepts = this.prepare(model);
      const historyMedia = this.client.effectiveHistoryMedia;
      const rawMessages = nativeChatInput(request, options);
      // Memoize blob reads within a single respond() call so building both the full fallback input
      // and an incremental delta slice never reads the active turn's attachment from disk twice.
      const blobReadCache = new Map<string, Buffer | null>();
      const cachedHost: Pick<ProviderHost, 'readBlob' | 'keepThinking'> = {
        keepThinking: () => this.host.keepThinking(),
        readBlob: handle => {
          if (blobReadCache.has(handle)) return blobReadCache.get(handle) ?? null;
          const loaded = this.host.readBlob(handle);
          blobReadCache.set(handle, loaded);
          return loaded;
        },
      };
      const input = buildGeminiRequestFromMessages(
        rawMessages,
        request,
        options,
        cachedHost,
        accepts,
        this.thoughtSignatures,
        historyMedia,
      );
      if (!/^gemini-[\w.:-]+$/.test(input.model)) throw new Error('Configure a Gemini model ID for this gateway');

      let sessionDescriptor: RobinSessionDescriptor | undefined;
      if (this.client.gatewayProtocol === 'robin' && this.client.isRobinStatefulSessionEnabled()) {
        const dialogMessages = rawMessages.filter(msg => msg.role !== 'system');
        const reqTools = requestTools(request);
        const { estTokens, estBytes } = estimateCanonicalContextMetrics(rawMessages, reqTools);
        const sessionKey = options.sessionId
          ? `sid:${options.sessionId}`
          : options.role
            ? `role:${options.role}`
            : 'default';
        sessionDescriptor = {
          sessionKey,
          diagnostic: options.diagnostic,
          systemHash: hashSystemMessages(rawMessages),
          toolsHash: hashTools(reqTools),
          dialogHashes: dialogMessages.map(hashCanonicalMessage),
          buildDeltaRequest: startIndex => buildGeminiRequestFromMessages(
            rawMessages,
            request,
            options,
            cachedHost,
            accepts,
            this.thoughtSignatures,
            historyMedia,
            { dialogMessages, startIndex },
          ),
          fullContextEstTokens: estTokens,
          fullContextBytes: estBytes,
        };
      }

      const usedCallIds = new Set<string>();
      for (const turn of input.contents) {
        for (const part of turn.parts) {
          if (part.functionCall?.id) usedCallIds.add(part.functionCall.id);
          if (part.functionResponse?.id) usedCallIds.add(part.functionResponse.id);
        }
      }
      const alwaysMintCallId = this.client.gatewayProtocol !== 'gemini';
      for await (const chunk of this.client.stream(input, {
        signal: options.signal,
        onAttempt: attempt => attempts.push(attempt),
        ...(sessionDescriptor ? {
          session: sessionDescriptor,
          onSessionCandidate: handle => { sessionCommitHandle = handle; },
        } : {}),
      })) {
        if (chunk.usageMetadata) nativeUsage = chunk.usageMetadata;
        if (chunk.robinToolCallIntegrity) {
          robinToolCallIntegrity = chunk.robinToolCallIntegrity === 'resynced' || robinToolCallIntegrity === 'resynced'
            ? 'resynced'
            : chunk.robinToolCallIntegrity;
        }
        const metadata: ChunkMeta = { id: chunk.responseId, model: chunk.modelVersion, usage: chunk.usageMetadata && chatUsage(chunk.usageMetadata) };
        const candidate = chunk.candidates?.[0];
        const parts = candidate?.content?.parts ?? [];
        for (const part of parts) {
          const call = part.functionCall;
          if (call) {
            if (!call.name || (call.args !== undefined && !record(call.args))) throw new Error('Invalid Gemini functionCall');
            const callId = mintUniqueCallId(call.id, usedCallIds, alwaysMintCallId);
            if (typeof part.thoughtSignature === 'string' && part.thoughtSignature) {
              this.rememberThoughtSignature(callId, part.thoughtSignature);
            }
            assembly.feedFunctionCall({
              id: callId,
              name: call.name,
              argumentsJson: JSON.stringify(call.args ?? {}),
            }, metadata, emit);
          } else if (typeof part.text === 'string' && part.text) {
            assembly.feedText(part.thought ? 'reasoning' : 'content', part.text, metadata, emit);
          }
        }
        if (candidate?.finishReason) {
          assembly.setFinishReason(chatFinish(candidate.finishReason), metadata, emit, chunk.robinFinalAttribution);
        } else if (!parts.length) {
          assembly.feedMeta(metadata, emit);
        }
      }
      options.signal?.throwIfAborted();
      const response = assembly.finish(emit);
      if (sessionCommitHandle) {
        const assistantHash = response.status === 'completed' ? hashAssistantResponse(response) : null;
        if (assistantHash) sessionCommitHandle.commit(assistantHash);
        else sessionCommitHandle.invalidate();
      }
      return { response, origin, attempts: attemptsFor(response) };
    } catch (error) {
      sessionCommitHandle?.invalidate();
      const message = error instanceof Error ? error.message : String(error);
      let status = error instanceof GatewayError
        ? error.status
        : /Complete desktop OAuth login/i.test(message)
          ? 401
          : /Configure a Gemini model ID|does not accept|Unsupported Gemini|Invalid Gemini|function output has no preceding/i.test(message)
            ? 400
            : 0;
      const snapshot = assembly.snapshot();
      // Prevent inner × outer retry amplification on Robin:
      // Cortico Core automatically resubmits `GenerationError` when `status === 0 || 429 || >= 500`.
      // Once GatewayClient already spent multiple Robin attempts, or a single Robin attempt already
      // timed out / generated wire text without a partial output to resume, demote the outer
      // GenerationError status to non-retryable 424 while keeping every attempt's real status in `attempts`.
      if (this.client.gatewayProtocol === 'robin' && status >= 500 && !options.signal?.aborted) {
        const generationAttempts = attempts.filter(attempt => attempt.status !== 401);
        const alreadyRetriedInternally = generationAttempts.length > 1;
        const singleAttemptAlreadySpent = generationAttempts.length === 1 && !snapshot && (
          status === 504
          || generationAttempts[0].robinRouting?.firstWireTextMs !== undefined
          || generationAttempts[0].robinRouting?.streamEnd === 'idle'
          || generationAttempts[0].robinRouting?.streamEnd === 'deadline'
          || generationAttempts[0].robinRouting?.streamEnd === 'upstream_deadline'
        );
        if (alreadyRetriedInternally || singleAttemptAlreadySpent) {
          status = 424;
        }
      }
      const body = error instanceof GatewayError ? error.body : '';
      throw new GenerationError(message, attemptsFor(null), snapshot, origin, status, body, { cause: error });
    }
  }
}
