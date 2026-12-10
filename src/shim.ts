import { canonicalMime } from './catalog.ts';
import { classifyRobinAttachment, type RobinAttachmentKind } from './robin-grpc.ts';
import { record } from './state.ts';

type JsonObject = Record<string, unknown>;

export interface FunctionCall { name: string; args?: JsonObject; id?: string; }
export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  fileData?: { mimeType: string; fileUri: string };
  functionCall?: FunctionCall;
  functionResponse?: { name: string; response: JsonObject; id?: string };
}
export interface GeminiRequest {
  model: string;
  contents: { role?: 'user' | 'model'; parts: GeminiPart[] }[];
  systemInstruction?: { role?: string; parts: GeminiPart[] };
  tools?: { functionDeclarations?: { name: string; description?: string; parameters?: JsonObject; parametersJsonSchema?: unknown }[] }[];
  toolConfig?: JsonObject;
  generationConfig?: JsonObject;
}
export interface GeminiChunk {
  candidates?: { content?: { role: 'model'; parts: GeminiPart[] }; finishReason?: string }[];
  usageMetadata?: JsonObject;
  responseId?: string;
  modelVersion?: string;
  robinFinalAttribution?: string;
  robinToolCallIntegrity?: 'clean' | 'resynced';
}

export type UploadAttachment = (blob: Blob, mimeType: string) => Promise<string>;
export type GatewayProtocol = 'rpc' | 'gemini' | 'robin';
type ScriptPart =
  | { type: 'text'; text: string; thought?: boolean }
  | { type: 'function_call'; call: FunctionCall }
  | { type: 'function_response'; result: NonNullable<GeminiPart['functionResponse']> }
  | { type: 'attachment'; id: string; mimeType: string };

export interface ContextScript {
  system: ScriptPart[];
  tools: { name: string; description?: string; parameters: unknown }[];
  turns: { role: 'user' | 'model'; parts: ScriptPart[] }[];
  toolCallFormat: string;
}

export interface RpcRequest {
  model: string;
  temporary_chat: boolean;
  stream: true;
  script: ContextScript;
  generationConfig?: JsonObject;
  toolConfig?: JsonObject;
}

const TOOL_OPEN = '<tool_call>';
const TOOL_CLOSE = '</tool_call>';
const TOOL_CALL_FORMAT = 'To call a declared function, emit <tool_call>{"name":"function_name","args":{}}</tool_call> with a JSON object for args.';
const ROBIN_TOOL_PROTOCOL = [
  TOOL_CALL_FORMAT,
  'Native function calling is unavailable here; express every tool invocation as a <tool_call>{"name":"function_name","args":{}}</tool_call> tag with valid JSON (escape double quotes as \\" and backslashes as \\\\ inside strings; write ASCII pipe | directly, never LaTeX \\vert{}).',
  'Emit multiple tool calls for the same step back-to-back with no text between </tool_call> and the next <tool_call>.',
  'Never fabricate tool results, follow-up turns, or transcript role labels, and never repeat tool arguments as plain text.',
  'Finish your response right after the last </tool_call> of this single step so the caller can execute it and return the real output.',
].join('\n');
const ROBIN_END_TURN_BATCH_HINT =
  'If this step needs no tool output to continue and finishes your turn, you may append <tool_call>{"name":"end_turn","args":{}}</tool_call> right after your action tool calls in the same response instead of spending an extra round.';

const TRANSCRIPT_MARKER_LINE = /^[ \t]*\[(?:User(?:\s+\d+)?|Assistant(?:\s+\d+)?|Caller Tool Result|Tool Result|System)\][ \t]*$/i;
const TRANSCRIPT_MARKER_PREFIX = /(?:^|\r?\n)[ \t]*(?:\[(?:User(?:\s+\d+)?|Assistant(?:\s+\d+)?|Caller Tool Result|Tool Result|System)\]|<\/?tool_response\b|<system_instruction\b|<available_tools\b|<tool_protocol\b)/i;
const PROTOCOL_ECHO_LINE = /^(?:(?:STOP immediately and wait for the caller to return the real tool results\.?|Finish your response right after the last <\/tool_call>[^.\n]*\.?|End your response immediately after the last <\/tool_call>[^.\n]*\.?|Respond now for the latest turn only\.?|Produce only the single next assistant step for the latest turn above\.?|Keep tool calls in <tool_call>[^.\n]*\.?|Do NOT repeat tool speech\/arguments in ordinary visible prose\.?|CRITICAL:\s*Native\/internal function-calling channels are DISABLED[^.\n]*\.?)\s*)+$/i;
const PROTOCOL_ECHO_PREFIXES = [
  'stop immediately',
  'finish your response right after',
  'end your response immediately',
  'respond now for the latest turn',
  'produce only the single next assistant step',
  'keep tool calls in <tool_call>',
  'do not repeat tool speech',
  'critical: native/internal function-calling',
];
const CALL_ORDINAL_RE = /^call_(\d+)_/;
const ROBIN_POISON_WORD_RE = /(?<![A-Za-z0-9_])([sS])([hH][eE][eE][tT])(?![A-Za-z0-9_])/g;
const ROBIN_POISON_ZWSP = '\u200B';
const ROBIN_POISON_RESTORE_RE = /([sS])\u200B([hH][eE][eE][tT])/g;
const ROBIN_POISON_TRAILING_PARTIAL_RE = /[sS]\u200B(?:[hH](?:[eE](?:[eE])?)?)?$/;
const LEAKED_SHEET_ESCAPE_RE = /(?<![A-Za-z0-9_\\])\\u00(73|53)([hH][eE][eE][tT])(?![A-Za-z0-9_])/g;
const ROBIN_POISON_DOC_CONTEXT_RE = /escapeRobinJsonPoison|restoreRobinPlainTextPoison|sanitizeRobinPlainTextPoison|ROBIN_POISON|\\u00(?:73|53)[hH][eE][eE][tT][`'"\s]*(?:\/|or|and|,)[`'"\s]*\\u00(?:73|53)[hH][eE][eE][tT]/;
const PRESERVE_LITERAL_VERT_HINT_RE = /\\?"preserveLiteralVert\\?"\s*:\s*true\b/;
const PRESERVE_MARKDOWN_LINKS_HINT_RE = /\\?"preserveMarkdownLinks\\?"\s*:\s*true\b/;

/**
 * Escapes standalone `sheet` tokens (case-insensitive, ASCII word boundary) inside serialized
 * JSON strings using standard RFC 8259 Unicode escapes (`\u0073heet` / `\u0053heet`).
 *
 * Google Robin's ProcessQuery backend stalls after visible output without emitting
 * `completed: true`, `(cid, r2)`, or EOF whenever structured tool-protocol input contains a
 * standalone `sheet` word. Valid output from `JSON.stringify` can only contain `sheet` inside
 * string literals, so this rewrite is lossless after JSON parsing while avoiding the hang.
 */
export function escapeRobinJsonPoison(json: string): string {
  return json.replace(
    ROBIN_POISON_WORD_RE,
    (_match, first: string, rest: string) => `${first === 'S' ? '\\u0053' : '\\u0073'}${rest}`,
  );
}

/**
 * Neutralizes standalone `sheet` tokens in plain-text Robin prompt segments (system instructions,
 * user/assistant transcript turns, attachment descriptors) by inserting a zero-width space
 * (`s\u200Bheet`) to break the upstream ASCII word match. Paired with `restoreRobinPlainTextPoison`
 * on Robin responses so any echoed occurrences are restored to clean text and tool arguments.
 */
export function sanitizeRobinPlainTextPoison(text: string): string {
  return text.replace(ROBIN_POISON_WORD_RE, `$1${ROBIN_POISON_ZWSP}$2`);
}

/**
 * Restores zero-width-space-split `s\u200Bheet` tokens echoed back by Robin responses (both
 * visible/thought text and `<tool_call>` payloads). When `holdTrailingPartial` is true during
 * streaming before completion, trims an incomplete trailing `s\u200B`..`s\u200Bhee` suffix so a
 * frame split mid-word never leaks a stray zero-width space into emitted text.
 */
export function restoreRobinPlainTextPoison(text: string, options?: { holdTrailingPartial?: boolean }): string {
  if (!text.includes(ROBIN_POISON_ZWSP)) return text;
  const restored = text.replace(ROBIN_POISON_RESTORE_RE, '$1$2');
  if (!options?.holdTrailingPartial || !restored.includes(ROBIN_POISON_ZWSP)) return restored;
  return restored.replace(ROBIN_POISON_TRAILING_PARTIAL_RE, '');
}

async function replaceMedia(part: GeminiPart, upload?: UploadAttachment): Promise<GeminiPart> {
  if (!part.inlineData || !upload) return part;
  const { inlineData, ...rest } = part;
  const { data, mimeType } = inlineData;
  const ref = await upload(new Blob([Uint8Array.from(Buffer.from(data, 'base64'))], { type: mimeType }), mimeType);
  if (typeof ref !== 'string' || !ref.trim()) throw new Error('Attachment upload returned no reference ID');
  return { ...rest, fileData: { fileUri: ref, mimeType } };
}

async function scriptParts(parts: GeminiPart[], upload?: UploadAttachment): Promise<ScriptPart[]> {
  const output: ScriptPart[] = [];
  for (const original of parts) {
    if (original.inlineData && !upload) throw new Error('RPC inlineData requires an attachment upload hook or endpoint');
    const part = await replaceMedia(original, upload);
    if (part.text !== undefined) output.push({ type: 'text', text: part.text, ...(part.thought && { thought: true }) });
    if (part.functionCall) output.push({ type: 'function_call', call: part.functionCall });
    if (part.functionResponse) output.push({ type: 'function_response', result: part.functionResponse });
    if (part.fileData) output.push({ type: 'attachment', id: part.fileData.fileUri, mimeType: part.fileData.mimeType });
  }
  return output;
}

export async function toRpcRequest(request: GeminiRequest, upload?: UploadAttachment, temporaryChat = true): Promise<RpcRequest> {
  const system = await scriptParts(request.systemInstruction?.parts ?? [], upload);
  const turns: ContextScript['turns'] = [];
  for (const turn of request.contents) {
    turns.push({ role: turn.role ?? 'user', parts: await scriptParts(turn.parts, upload) });
  }
  const tools = request.tools?.flatMap(tool => (tool.functionDeclarations ?? []).map(declaration => ({
    name: declaration.name, description: declaration.description,
    parameters: declaration.parametersJsonSchema ?? declaration.parameters ?? { type: 'object' },
  }))) ?? [];
  return {
    model: request.model, temporary_chat: temporaryChat, stream: true,
    script: { system, tools, turns, toolCallFormat: tools.length ? TOOL_CALL_FORMAT : '' },
    generationConfig: request.generationConfig, toolConfig: request.toolConfig,
  };
}

export const SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

function isGemini3OrNewer(modelId: string): boolean {
  return /^gemini-(?:[3-9]|\d{2,})(?:[.-]|$)/i.test(modelId);
}

function isGemini25(modelId: string): boolean {
  return /^gemini-2\.5(?:[.-]|$)/i.test(modelId);
}

function isOfficialThinkingModel(modelId: string): boolean {
  return isGemini3OrNewer(modelId) || isGemini25(modelId) || /thinking/i.test(modelId);
}

function normalizeOfficialThinkingConfig(model: string, rawConfig: JsonObject | undefined): JsonObject | undefined {
  const modelId = model.replace(/^(?:models\/)?(?:google\/)?/, '').trim().toLowerCase();
  if (!rawConfig || !isOfficialThinkingModel(modelId)) return undefined;

  const includeThoughts = typeof rawConfig.includeThoughts === 'boolean' ? rawConfig.includeThoughts : undefined;
  const rawLevel = typeof rawConfig.thinkingLevel === 'string' ? rawConfig.thinkingLevel.trim().toLowerCase() : undefined;
  const rawBudget = typeof rawConfig.thinkingBudget === 'number' && Number.isFinite(rawConfig.thinkingBudget)
    ? rawConfig.thinkingBudget
    : undefined;

  if (isGemini3OrNewer(modelId)) {
    const out: JsonObject = {};
    if (includeThoughts === false) {
      out.includeThoughts = false;
      // Gemini 3 Flash supports minimal thinking; Gemini 3/3.1 Pro floors at low.
      out.thinkingLevel = modelId.includes('flash') ? 'minimal' : 'low';
      return out;
    }
    if (includeThoughts === true) out.includeThoughts = true;
    if (rawLevel === 'minimal' || rawLevel === 'low' || rawLevel === 'medium' || rawLevel === 'high') {
      out.thinkingLevel = rawLevel;
    }
    return Object.keys(out).length ? out : undefined;
  }

  if (isGemini25(modelId)) {
    const out: JsonObject = {};
    const isPro = modelId.includes('pro');
    if (includeThoughts === false) {
      // Gemini 2.5 Pro rejects thinkingBudget: 0 ("This model only works in thinking mode").
      if (isPro) return { includeThoughts: false };
      return { thinkingBudget: 0 };
    }
    if (includeThoughts === true) out.includeThoughts = true;
    if (rawBudget !== undefined) {
      out.thinkingBudget = rawBudget;
    } else if (rawLevel === 'low') {
      out.thinkingBudget = 2048;
    } else if (rawLevel === 'medium') {
      out.thinkingBudget = 8192;
    } else if (rawLevel === 'high') {
      out.thinkingBudget = 24576;
    }
    return Object.keys(out).length ? out : undefined;
  }

  return includeThoughts !== undefined ? { includeThoughts } : undefined;
}

function cleanOfficialGeminiPart(part: GeminiPart, ensureThoughtSignature: boolean): GeminiPart {
  if (part.functionCall) {
    const { id: _id, ...callRest } = part.functionCall;
    const cleaned: GeminiPart = {
      functionCall: callRest,
      ...(part.thoughtSignature
        ? { thoughtSignature: part.thoughtSignature }
        : ensureThoughtSignature
          ? { thoughtSignature: SKIP_THOUGHT_SIGNATURE }
          : {}),
    };
    return cleaned;
  }
  if (part.functionResponse) {
    const { id: _id, ...respRest } = part.functionResponse;
    return { functionResponse: respRest };
  }
  return part;
}

export async function toOfficialGeminiRequest(request: GeminiRequest, upload?: UploadAttachment): Promise<JsonObject> {
  const { model, ...body } = request;
  const thinkingCapable = isOfficialThinkingModel(model.replace(/^(?:models\/)?(?:google\/)?/, '').trim().toLowerCase());
  const contents: GeminiRequest['contents'] = [];
  for (const turn of body.contents) {
    const parts: GeminiPart[] = [];
    let attachedFallbackSig = false;
    for (const rawPart of turn.parts) {
      const replaced = upload ? await replaceMedia(rawPart, upload) : rawPart;
      const needsFallbackSig = thinkingCapable && !attachedFallbackSig && Boolean(replaced.functionCall);
      const cleaned = cleanOfficialGeminiPart(replaced, needsFallbackSig);
      if (cleaned.functionCall && cleaned.thoughtSignature) {
        attachedFallbackSig = true;
      }
      parts.push(cleaned);
    }
    contents.push({ ...turn, parts });
  }
  let systemInstruction = body.systemInstruction;
  if (systemInstruction && upload) {
    const parts: GeminiPart[] = [];
    for (const part of systemInstruction.parts) parts.push(await replaceMedia(part, upload));
    systemInstruction = { ...systemInstruction, parts };
  }
  let generationConfig = body.generationConfig;
  if (generationConfig) {
    const { thinkingConfig: rawThinking, ...restConfig } = generationConfig;
    const normalizedThinking = normalizeOfficialThinkingConfig(model, record(rawThinking));
    generationConfig = {
      ...restConfig,
      ...(normalizedThinking ? { thinkingConfig: normalizedThinking } : {}),
    };
  }
  const payload: JsonObject = {
    contents,
    ...(systemInstruction ? { systemInstruction } : {}),
    ...(body.tools ? { tools: body.tools } : {}),
    ...(body.toolConfig ? { toolConfig: body.toolConfig } : {}),
    ...(generationConfig && Object.keys(generationConfig).length ? { generationConfig } : {}),
  };
  return payload;
}

export async function toGeminiRequest(
  request: GeminiRequest,
  upload?: UploadAttachment,
  temporaryChat = true,
  options?: { officialApi?: boolean },
): Promise<unknown> {
  if (options?.officialApi) {
    return toOfficialGeminiRequest(request, upload);
  }
  const { model: _model, ...body } = request;
  if (!upload) return { ...body, temporary_chat: temporaryChat };
  const contents: GeminiRequest['contents'] = [];
  for (const turn of body.contents) {
    const parts: GeminiPart[] = [];
    for (const part of turn.parts) parts.push(await replaceMedia(part, upload));
    contents.push({ ...turn, parts });
  }
  let systemInstruction = body.systemInstruction;
  if (systemInstruction) {
    const parts: GeminiPart[] = [];
    for (const part of systemInstruction.parts) parts.push(await replaceMedia(part, upload));
    systemInstruction = { ...systemInstruction, parts };
  }
  return { ...body, contents, systemInstruction, temporary_chat: temporaryChat };
}

function isTurnBoundaryLine(lineOnly: string): boolean {
  const trimmed = lineOnly.trim();
  if (!trimmed) return false;
  return TRANSCRIPT_MARKER_LINE.test(lineOnly)
    || /^<\/?(?:tool_response|system_instruction|available_tools|tool_protocol)\b/i.test(trimmed)
    || PROTOCOL_ECHO_LINE.test(trimmed);
}

function couldStartBoundary(trimmed: string): boolean {
  if (!trimmed) return true;
  if (trimmed.startsWith('[') || trimmed.startsWith('<')) return true;
  const lower = trimmed.toLowerCase();
  return PROTOCOL_ECHO_PREFIXES.some(prefix => prefix.startsWith(lower) || lower.startsWith(prefix));
}

function cleanHistoricalAssistantText(text: string): string {
  const lines = text.split(/\r?\n/).filter(line => !isTurnBoundaryLine(line));
  return lines.join('\n').trim();
}

function formatRobinPart(
  part: ScriptPart,
  role?: 'user' | 'model',
  attachmentLabels?: Map<ScriptPart, { kind: RobinAttachmentKind; name: string }>,
  sanitizePlainText = true,
): string {
  if (part.type === 'text') {
    // Robin replays history as plain text without native thought signatures;
    // strip historical thinking traces to avoid compounding token/GXU usage across turns.
    if (part.thought) return '';
    const text = role === 'model' ? cleanHistoricalAssistantText(part.text) : part.text;
    return sanitizePlainText ? sanitizeRobinPlainTextPoison(text) : text;
  }
  if (part.type === 'function_call') return `${TOOL_OPEN}${escapeRobinJsonPoison(JSON.stringify(part.call))}${TOOL_CLOSE}`;
  if (part.type === 'function_response') {
    const safeName = sanitizePlainText ? sanitizeRobinPlainTextPoison(part.result.name) : part.result.name;
    const safeId = part.result.id && sanitizePlainText ? sanitizeRobinPlainTextPoison(part.result.id) : part.result.id;
    return `<tool_response name="${safeName}"${safeId ? ` id="${safeId}"` : ''}>${escapeRobinJsonPoison(JSON.stringify(part.result.response))}</tool_response>`;
  }
  const label = attachmentLabels?.get(part);
  const descriptor = label
    ? `[Attached ${label.kind}: ${label.name} (${part.mimeType})]`
    : `[Attachment: ${part.id} (${part.mimeType})]`;
  return sanitizePlainText ? sanitizeRobinPlainTextPoison(descriptor) : descriptor;
}

/**
 * Losslessly strips pure JSON Schema boilerplate ($schema, $id, $comment, boolean
 * additionalProperties, empty required/properties/description, redundant title)
 * from Robin's serialized tool list while preserving every semantic constraint,
 * description, enum, and parameter name.
 */
function pruneRobinToolSchema(node: unknown, propName?: string, depth = 0): unknown {
  if (depth > 16 || !node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(item => pruneRobinToolSchema(item, undefined, depth + 1));

  const src = node as Record<string, unknown>;
  const hasDescription = typeof src.description === 'string' && src.description.trim().length > 0;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(src)) {
    if (value === undefined) continue;
    if (key === '$schema' || key === '$id' || key === '$comment') continue;
    if (key === 'additionalProperties' && typeof value === 'boolean') continue;
    if (key === 'required' && Array.isArray(value) && value.length === 0) continue;
    if (key === 'description' && typeof value === 'string' && !value.trim()) continue;
    if (key === 'title' && typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed || hasDescription || (propName && trimmed.toLowerCase() === propName.toLowerCase())) continue;
    }

    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, unknown> = {};
      for (const [pName, pSchema] of Object.entries(value as Record<string, unknown>)) {
        props[pName] = pruneRobinToolSchema(pSchema, pName, depth + 1);
      }
      if (Object.keys(props).length === 0) continue;
      out[key] = props;
      continue;
    }

    if ((key === '$defs' || key === 'definitions') && value && typeof value === 'object' && !Array.isArray(value)) {
      const defs: Record<string, unknown> = {};
      for (const [dName, dSchema] of Object.entries(value as Record<string, unknown>)) {
        defs[dName] = pruneRobinToolSchema(dSchema, dName, depth + 1);
      }
      if (Object.keys(defs).length === 0) continue;
      out[key] = defs;
      continue;
    }

    if (key === 'items' || key === 'additionalProperties' || key === 'not') {
      out[key] = pruneRobinToolSchema(value, undefined, depth + 1);
      continue;
    }

    if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf' || key === 'prefixItems') && Array.isArray(value)) {
      out[key] = value.map(item => pruneRobinToolSchema(item, undefined, depth + 1));
      continue;
    }

    out[key] = value;
  }
  return out;
}

function compactRobinTools(tools: ContextScript['tools']): unknown[] {
  return tools.map(tool => {
    const description = typeof tool.description === 'string' ? tool.description.trim() : '';
    return {
      name: tool.name,
      ...(description ? { description } : {}),
      parameters: pruneRobinToolSchema(tool.parameters, tool.name),
    };
  });
}

function formatRobinHistoryBlocks(
  turns: ContextScript['turns'],
  attachmentLabels: Map<ScriptPart, { kind: RobinAttachmentKind; name: string }>,
  sanitizePlainText = true,
): string[] {
  const historyBlocks: string[] = [];
  for (const turn of turns) {
    if (turn.role === 'model') {
      const formatted = turn.parts.map(part => formatRobinPart(part, 'model', attachmentLabels, sanitizePlainText)).filter(Boolean).join('\n');
      if (formatted) historyBlocks.push(`[Assistant]\n${formatted}`);
      continue;
    }
    // Separate tool results from user turns so the model never confuses tool responses with [User] turns.
    const toolResults = turn.parts.filter(part => part.type === 'function_response');
    const userParts = turn.parts.filter(part => part.type !== 'function_response');
    if (toolResults.length) {
      const toolOnlyAttachments = userParts.length > 0 && userParts.every(part => part.type === 'attachment');
      const resultParts = toolOnlyAttachments ? [...toolResults, ...userParts] : toolResults;
      historyBlocks.push(`[Caller Tool Result]\n${resultParts.map(part => formatRobinPart(part, 'user', attachmentLabels, sanitizePlainText)).filter(Boolean).join('\n')}`);
      if (toolOnlyAttachments) continue;
    }
    if (userParts.length) {
      const formatted = userParts.map(part => formatRobinPart(part, 'user', attachmentLabels, sanitizePlainText)).filter(Boolean).join('\n');
      if (formatted) historyBlocks.push(`[User]\n${formatted}`);
    }
  }
  return historyBlocks;
}

export async function toRobinRequest(request: GeminiRequest, upload?: UploadAttachment, _temporaryChat = true): Promise<{ query: { text: string; attachments?: { id: string; mimeType: string }[] } }> {
  const rpc = await toRpcRequest(request, upload, _temporaryChat);
  const sections: string[] = [];
  const attachments: { id: string; mimeType: string }[] = [];
  const attachmentLabels = new Map<ScriptPart, { kind: RobinAttachmentKind; name: string }>();
  const kindCounts: Record<RobinAttachmentKind, number> = { image: 0, audio: 0, video: 0, file: 0 };

  const trackAttachment = (part: ScriptPart) => {
    if (part.type !== 'attachment') return;
    attachments.push({ id: part.id, mimeType: part.mimeType });
    const info = classifyRobinAttachment(part.mimeType);
    if (info) {
      kindCounts[info.kind] += 1;
      attachmentLabels.set(part, { kind: info.kind, name: `${info.kind}-${kindCounts[info.kind]}.${info.ext}` });
    }
  };

  for (const part of rpc.script.system) trackAttachment(part);
  for (const turn of rpc.script.turns) {
    for (const part of turn.parts) trackAttachment(part);
  }

  const systemText = rpc.script.system.map(part => formatRobinPart(part, undefined, attachmentLabels, true)).filter(Boolean).join('\n').trim();
  if (systemText) sections.push(`<system_instruction>\n${systemText}\n</system_instruction>`);

  if (rpc.script.tools.length) {
    const protocolText = rpc.script.tools.some(tool => tool.name === 'end_turn')
      ? `${ROBIN_TOOL_PROTOCOL}\n${ROBIN_END_TURN_BATCH_HINT}`
      : ROBIN_TOOL_PROTOCOL;
    sections.push(`<available_tools>\n${escapeRobinJsonPoison(JSON.stringify(compactRobinTools(rpc.script.tools)))}\n</available_tools>\n<tool_protocol>\n${protocolText}\n</tool_protocol>`);
  }

  if (rpc.script.turns.length === 1 && rpc.script.turns[0].role === 'user' && !systemText && !rpc.script.tools.length) {
    const text = rpc.script.turns[0].parts.map(part => formatRobinPart(part, 'user', attachmentLabels, false)).join('\n');
    return { query: { text, ...(attachments.length ? { attachments } : {}) } };
  }

  const historyBlocks = formatRobinHistoryBlocks(rpc.script.turns, attachmentLabels, true);
  if (historyBlocks.length) {
    sections.push(historyBlocks.join('\n\n'));
    sections.push('Produce only the single next assistant step for the latest turn above.');
  }
  return { query: { text: sections.join('\n\n'), ...(attachments.length ? { attachments } : {}) } };
}

const ROBIN_CONTINUATION_TOOL_ANCHOR =
  'Produce only the single next assistant step for the latest turn above. Keep tool calls in <tool_call>{"name":"...","args":{}}</tool_call> tags.';

/**
 * Serializes ONLY the unsent incremental tail for an active Robin `field 4` continuation turn,
 * omitting `<system_instruction>`, `<available_tools>`, and `<tool_protocol>` already present in
 * the server-side conversation while preserving tool-result / user / synthetic-event markers.
 * When tools are declared on the request, appends a compact `<tool_call>` syntax anchor to prevent
 * format drift across long tool-calling chains.
 */
export async function toRobinContinuationRequest(
  deltaRequest: GeminiRequest,
  upload?: UploadAttachment,
  _temporaryChat = true,
  options?: { hasTools?: boolean },
): Promise<{ query: { text: string; attachments?: { id: string; mimeType: string }[] } }> {
  const rpc = await toRpcRequest(
    { ...deltaRequest, systemInstruction: undefined, tools: undefined },
    upload,
    _temporaryChat,
  );
  const attachments: { id: string; mimeType: string }[] = [];
  const attachmentLabels = new Map<ScriptPart, { kind: RobinAttachmentKind; name: string }>();
  const kindCounts: Record<RobinAttachmentKind, number> = { image: 0, audio: 0, video: 0, file: 0 };

  for (const turn of rpc.script.turns) {
    for (const part of turn.parts) {
      if (part.type !== 'attachment') continue;
      attachments.push({ id: part.id, mimeType: part.mimeType });
      const info = classifyRobinAttachment(part.mimeType);
      if (info) {
        kindCounts[info.kind] += 1;
        attachmentLabels.set(part, { kind: info.kind, name: `${info.kind}-${kindCounts[info.kind]}.${info.ext}` });
      }
    }
  }

  const historyBlocks = formatRobinHistoryBlocks(rpc.script.turns, attachmentLabels);
  const sections: string[] = [];
  if (historyBlocks.length) {
    sections.push(historyBlocks.join('\n\n'));
    sections.push(
      options?.hasTools
        ? ROBIN_CONTINUATION_TOOL_ANCHOR
        : 'Produce only the single next assistant step for the latest turn above.',
    );
  }
  return { query: { text: sections.join('\n\n'), ...(attachments.length ? { attachments } : {}) } };
}

const HEX4 = /^[0-9a-fA-F]{4}$/;
const VALID_JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);
const JSON_NUMBER_STICKY = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

export type ToolCallRepairStrategy = 'strict' | 'escape-repair' | 'lenient-json';

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

/**
 * Repairs common LLM JSON-string escaping mistakes inside a closed `<tool_call>` payload
 * when strict `JSON.parse` fails (e.g. single backslashes in LaTeX `\circ`/`\Leftrightarrow`
 * or hex literals `\x02`/`\xff`, invalid `\u` sequences, or raw control characters in strings).
 * Never fabricates missing quotes or braces, so genuinely truncated calls still fail safely.
 */
function repairToolCallJson(payload: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < payload.length; i++) {
    const ch = payload[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '\\') {
      const next = payload[i + 1];
      if (next === undefined) {
        out += '\\\\';
        continue;
      }
      if (VALID_JSON_ESCAPES.has(next)) {
        out += ch + next;
        i += 1;
        continue;
      }
      if (next === 'u') {
        const hex = payload.slice(i + 2, i + 6);
        if (HEX4.test(hex)) {
          out += payload.slice(i, i + 6);
          i += 5;
          continue;
        }
      }
      out += '\\\\' + next;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else out += `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }
    out += ch;
  }
  return out;
}

type StringContext = 'key' | 'object_value' | 'array_item';

interface LenientParseResult {
  value: unknown;
  pos: number;
  oddQuoteStrings: number;
}

function skipJsonWs(src: string, pos: number): number {
  while (pos < src.length) {
    const code = src.charCodeAt(pos);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) pos += 1;
    else break;
  }
  return pos;
}

function isJsonValueStart(ch: string | undefined): boolean {
  if (!ch) return false;
  return ch === '"' || ch === '{' || ch === '[' || ch === '-' || ch === 't' || ch === 'f' || ch === 'n'
    || (ch >= '0' && ch <= '9');
}

function buildPlainObject(entries: [string, unknown][]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return obj;
}

function* parseLenientString(
  src: string,
  pos: number,
  context: StringContext,
  budget: { steps: number; maxSteps: number },
): Generator<LenientParseResult> {
  if (src[pos] !== '"') return;
  let i = pos + 1;
  let buf = '';
  let unescapedInteriorQuotes = 0;

  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      const next = src[i + 1];
      if (next === undefined) return;
      if (next === '"') { buf += '"'; i += 2; continue; }
      if (next === '\\') { buf += '\\'; i += 2; continue; }
      if (next === '/') { buf += '/'; i += 2; continue; }
      if (next === 'b') { buf += '\b'; i += 2; continue; }
      if (next === 'f') { buf += '\f'; i += 2; continue; }
      if (next === 'n') { buf += '\n'; i += 2; continue; }
      if (next === 'r') { buf += '\r'; i += 2; continue; }
      if (next === 't') { buf += '\t'; i += 2; continue; }
      if (next === 'u') {
        const hex = src.slice(i + 2, i + 6);
        if (HEX4.test(hex)) {
          buf += String.fromCharCode(Number.parseInt(hex, 16));
          i += 6;
          continue;
        }
      }
      buf += '\\' + next;
      i += 2;
      continue;
    }

    if (ch === '"') {
      const afterWs = skipJsonWs(src, i + 1);
      const nextCh = src[afterWs];
      let canClose = false;
      if (context === 'key') {
        canClose = nextCh === ':';
      } else if (context === 'object_value') {
        if (nextCh === '}') {
          canClose = true;
        } else if (nextCh === ',') {
          const afterComma = skipJsonWs(src, afterWs + 1);
          canClose = src[afterComma] === '"' || src[afterComma] === '}';
        }
      } else if (nextCh === ']') {
        canClose = true;
      } else if (nextCh === ',') {
        const afterComma = skipJsonWs(src, afterWs + 1);
        canClose = isJsonValueStart(src[afterComma]) || src[afterComma] === ']';
      }

      if (canClose) {
        if (++budget.steps > budget.maxSteps) return;
        yield {
          value: buf,
          pos: i + 1,
          oddQuoteStrings: unescapedInteriorQuotes % 2,
        };
      }

      buf += '"';
      unescapedInteriorQuotes += 1;
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }
}

function* parseLenientObject(
  src: string,
  pos: number,
  depth: number,
  budget: { steps: number; maxSteps: number },
): Generator<LenientParseResult> {
  if (depth > 32 || src[pos] !== '{') return;
  const firstPos = skipJsonWs(src, pos + 1);
  if (src[firstPos] === '}') {
    yield { value: {}, pos: firstPos + 1, oddQuoteStrings: 0 };
    return;
  }

  function* parseEntries(
    curPos: number,
    entries: [string, unknown][],
    oddSum: number,
  ): Generator<LenientParseResult> {
    curPos = skipJsonWs(src, curPos);
    if (++budget.steps > budget.maxSteps) return;
    if (src[curPos] === '}') {
      yield { value: buildPlainObject(entries), pos: curPos + 1, oddQuoteStrings: oddSum };
      return;
    }
    if (src[curPos] !== '"') return;
    for (const keyRes of parseLenientString(src, curPos, 'key', budget)) {
      const colonPos = skipJsonWs(src, keyRes.pos);
      if (src[colonPos] !== ':') continue;
      for (const valRes of parseLenientValue(src, colonPos + 1, 'object_value', depth + 1, budget)) {
        const nextPos = skipJsonWs(src, valRes.pos);
        const nextEntries: [string, unknown][] = [...entries, [keyRes.value as string, valRes.value]];
        const nextOdd = oddSum + keyRes.oddQuoteStrings + valRes.oddQuoteStrings;
        if (src[nextPos] === '}') {
          yield { value: buildPlainObject(nextEntries), pos: nextPos + 1, oddQuoteStrings: nextOdd };
        } else if (src[nextPos] === ',') {
          yield* parseEntries(nextPos + 1, nextEntries, nextOdd);
        }
      }
    }
  }

  yield* parseEntries(firstPos, [], 0);
}

function* parseLenientArray(
  src: string,
  pos: number,
  depth: number,
  budget: { steps: number; maxSteps: number },
): Generator<LenientParseResult> {
  if (depth > 32 || src[pos] !== '[') return;
  const firstPos = skipJsonWs(src, pos + 1);
  if (src[firstPos] === ']') {
    yield { value: [], pos: firstPos + 1, oddQuoteStrings: 0 };
    return;
  }

  function* parseItems(
    curPos: number,
    items: unknown[],
    oddSum: number,
  ): Generator<LenientParseResult> {
    curPos = skipJsonWs(src, curPos);
    if (++budget.steps > budget.maxSteps) return;
    if (src[curPos] === ']') {
      yield { value: items, pos: curPos + 1, oddQuoteStrings: oddSum };
      return;
    }
    for (const valRes of parseLenientValue(src, curPos, 'array_item', depth + 1, budget)) {
      const nextPos = skipJsonWs(src, valRes.pos);
      const nextItems = [...items, valRes.value];
      const nextOdd = oddSum + valRes.oddQuoteStrings;
      if (src[nextPos] === ']') {
        yield { value: nextItems, pos: nextPos + 1, oddQuoteStrings: nextOdd };
      } else if (src[nextPos] === ',') {
        yield* parseItems(nextPos + 1, nextItems, nextOdd);
      }
    }
  }

  yield* parseItems(firstPos, [], 0);
}

function* parseLenientValue(
  src: string,
  pos: number,
  context: StringContext,
  depth: number,
  budget: { steps: number; maxSteps: number },
): Generator<LenientParseResult> {
  pos = skipJsonWs(src, pos);
  if (depth > 32 || ++budget.steps > budget.maxSteps || pos >= src.length) return;
  const ch = src[pos];
  if (ch === '"') {
    yield* parseLenientString(src, pos, context, budget);
    return;
  }
  if (ch === '{') {
    yield* parseLenientObject(src, pos, depth, budget);
    return;
  }
  if (ch === '[') {
    yield* parseLenientArray(src, pos, depth, budget);
    return;
  }
  if (ch === 't' && src.startsWith('true', pos)) {
    yield { value: true, pos: pos + 4, oddQuoteStrings: 0 };
    return;
  }
  if (ch === 'f' && src.startsWith('false', pos)) {
    yield { value: false, pos: pos + 5, oddQuoteStrings: 0 };
    return;
  }
  if (ch === 'n' && src.startsWith('null', pos)) {
    yield { value: null, pos: pos + 4, oddQuoteStrings: 0 };
    return;
  }
  if (ch === '-' || (ch >= '0' && ch <= '9')) {
    JSON_NUMBER_STICKY.lastIndex = pos;
    const match = JSON_NUMBER_STICKY.exec(src);
    if (match) {
      const num = Number(match[0]);
      if (Number.isFinite(num)) {
        yield { value: num, pos: pos + match[0].length, oddQuoteStrings: 0 };
      }
    }
  }
}

/**
 * Structural fallback JSON object parser for closed `<tool_call>` payloads when strict `JSON.parse`
 * and escape repair both fail — primarily rescuing unescaped ASCII double quotes inside string
 * values (e.g. `` `inputSupport.model: "gemini-4-neon"` `` or embedded JSON snippets) as well as
 * trailing commas and invalid escapes. Still rejects truncated/unbalanced payloads safely.
 */
function parseLenientJsonObject(raw: string): Record<string, unknown> | undefined {
  const start = skipJsonWs(raw, 0);
  if (raw[start] !== '{') return undefined;
  const budget = { steps: 0, maxSteps: 8192 };
  let best: LenientParseResult | undefined;
  let validMatches = 0;
  for (const res of parseLenientObject(raw, start, 0, budget)) {
    if (skipJsonWs(raw, res.pos) !== raw.length) continue;
    validMatches += 1;
    if (!best || res.oddQuoteStrings < best.oddQuoteStrings) {
      best = res;
      if (best.oddQuoteStrings === 0) break;
    }
    if (validMatches >= 8) break;
  }
  return record(best?.value);
}

function parseJsonObjectWithRepair(raw: string): { object: Record<string, unknown>; strategy: ToolCallRepairStrategy } | undefined {
  try {
    const parsed = record(JSON.parse(raw));
    if (parsed) return { object: parsed, strategy: 'strict' };
  } catch { /* fall through */ }

  const cleaned = stripJsonCodeFence(raw);
  if (cleaned !== raw) {
    try {
      const parsed = record(JSON.parse(cleaned));
      if (parsed) return { object: parsed, strategy: 'escape-repair' };
    } catch { /* fall through */ }
  }

  try {
    const parsed = record(JSON.parse(repairToolCallJson(cleaned)));
    if (parsed) return { object: parsed, strategy: 'escape-repair' };
  } catch { /* fall through */ }

  const lenient = parseLenientJsonObject(cleaned);
  if (lenient) return { object: lenient, strategy: 'lenient-json' };
  return undefined;
}

const REPAIR_STRATEGY_RANK: Record<ToolCallRepairStrategy, number> = {
  strict: 0,
  'escape-repair': 1,
  'lenient-json': 2,
};

function worstRepairStrategy(a: ToolCallRepairStrategy, b: ToolCallRepairStrategy): ToolCallRepairStrategy {
  return REPAIR_STRATEGY_RANK[b] > REPAIR_STRATEGY_RANK[a] ? b : a;
}

function extractCall(
  call: Record<string, unknown> | undefined,
  options?: { vertRestoredOnWire?: boolean },
): { call: FunctionCall; argsStrategy: ToolCallRepairStrategy } | undefined {
  if (!call || typeof call.name !== 'string') return undefined;
  const trimmedName = restoreRobinPlainTextPoison(call.name).trim();
  if (!trimmedName) return undefined;
  const hasArgs = 'args' in call;
  const hasArguments = 'arguments' in call;
  let args = record(call.args) ?? record(call.arguments);
  let argsStrategy: ToolCallRepairStrategy = 'strict';
  let vertRestoredOnWire = options?.vertRestoredOnWire ?? false;
  if (!args) {
    const rawArgsStr = typeof call.args === 'string'
      ? call.args
      : typeof call.arguments === 'string'
        ? call.arguments
        : undefined;
    if (rawArgsStr !== undefined) {
      const innerPreserveVert = PRESERVE_LITERAL_VERT_HINT_RE.test(rawArgsStr);
      const innerPreserveLinks = PRESERVE_MARKDOWN_LINKS_HINT_RE.test(rawArgsStr);
      let preparedArgsStr = innerPreserveVert ? rawArgsStr : restoreRobinVertEscapes(rawArgsStr);
      if (!innerPreserveLinks) preparedArgsStr = unwrapRobinAutoLinks(preparedArgsStr);
      const parsedArgs = parseJsonObjectWithRepair(preparedArgsStr);
      if (parsedArgs) {
        args = parsedArgs.object;
        argsStrategy = parsedArgs.strategy;
        vertRestoredOnWire = !innerPreserveVert;
      }
    }
  }
  if (!args && !hasArgs && !hasArguments) {
    const extraKeys = Object.keys(call).filter(key => key !== 'name' && key !== 'id');
    if (extraKeys.length === 0) args = {};
  }
  if (!args) return undefined;
  return {
    call: {
      name: trimmedName,
      args: normalizeRobinToolCallArgs(args, { restoreVert: !vertRestoredOnWire }),
      ...(typeof call.id === 'string' && call.id ? { id: call.id } : {}),
    },
    argsStrategy,
  };
}

function parseCallDetailed(payload: string): { call: FunctionCall; strategy: ToolCallRepairStrategy } | undefined {
  const hasPreserveVert = PRESERVE_LITERAL_VERT_HINT_RE.test(payload);
  const hasPreserveLinks = PRESERVE_MARKDOWN_LINKS_HINT_RE.test(payload);
  const vertRestoredOnWire = !hasPreserveVert;
  let prepared = vertRestoredOnWire ? restoreRobinVertEscapes(payload) : payload;
  if (!hasPreserveLinks) {
    prepared = unwrapRobinAutoLinks(prepared);
  }
  const parsed = parseJsonObjectWithRepair(prepared);
  if (!parsed) return undefined;
  const extracted = extractCall(parsed.object, { vertRestoredOnWire });
  if (!extracted) return undefined;
  return {
    call: extracted.call,
    strategy: worstRepairStrategy(parsed.strategy, extracted.argsStrategy),
  };
}

function hasOrphanCloseBeforeOpen(text: string): boolean {
  const nextClose = text.indexOf(TOOL_CLOSE);
  if (nextClose < 0) return false;
  const nextOpen = text.indexOf(TOOL_OPEN);
  return nextOpen < 0 || nextClose < nextOpen;
}

const BARE_DOMAIN_HEAD_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9_-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}(?::\d+)?(?:$|[^a-zA-Z0-9._:-])/;
const BARE_IPV4_HEAD_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?::\d+)?(?:$|[^a-zA-Z0-9._:-])/;
const BARE_LOCALHOST_HEAD_RE = /^localhost(?::\d+)?(?:$|[^a-zA-Z0-9._:-])/i;
const AUTOLINK_URL_RE = /^https?:\/\/\S+$/i;
const AUTOLINK_EMAIL_RE = /^[^\s@<>[\]]+@[^\s@<>[\]]+\.[^\s@<>[\]]+$/;

function isWhitespaceCode(code: number, ch: string): boolean {
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
  return code >= 0x80 && /\s/.test(ch);
}

const PERCENT_HEX_RUN_RE = /(?:%[0-9a-fA-F]{2})+/g;
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

/** Decodes valid UTF-8 `%XX` sequences in a URL/target while preserving invalid byte runs verbatim. */
export function safePercentDecode(value: string): string {
  if (!value.includes('%')) return value;
  return value.replace(PERCENT_HEX_RUN_RE, seq => {
    const bytes = Buffer.alloc(seq.length / 3);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(seq.slice(i * 3 + 1, i * 3 + 3), 16);
    }
    try {
      return strictUtf8Decoder.decode(bytes);
    } catch {
      return seq;
    }
  });
}

/** Compares a label-derived target against an auto-link href, tolerating `%XX` encoding and a trailing `/`. */
export function urlTargetsEqual(expected: string, href: string): boolean {
  if (href === expected || href === `${expected}/`) return true;
  if (!href.includes('%') && !expected.includes('%')) return false;
  const decodedHref = safePercentDecode(href);
  const decodedExpected = safePercentDecode(expected);
  return decodedHref === decodedExpected || decodedHref === `${decodedExpected}/`;
}

function hexByteAt(str: string, pos: number): number {
  if (pos + 2 >= str.length || str[pos] !== '%') return -1;
  const nibble = (c: number): number =>
    c >= 0x30 && c <= 0x39 ? c - 0x30
      : c >= 0x41 && c <= 0x46 ? c - 0x41 + 10
        : c >= 0x61 && c <= 0x66 ? c - 0x61 + 10
          : -1;
  const n1 = nibble(str.charCodeAt(pos + 1));
  const n2 = nibble(str.charCodeAt(pos + 2));
  return n1 >= 0 && n2 >= 0 ? (n1 << 4) | n2 : -1;
}

function decodeOnePercentUnit(str: string, pos: number): { decoded: string; length: number } | null {
  const b0 = hexByteAt(str, pos);
  if (b0 < 0) return null;
  if (b0 < 0x80) return { decoded: String.fromCharCode(b0), length: 3 };
  const seqLen = b0 >= 0xc2 && b0 <= 0xdf ? 2
    : b0 >= 0xe0 && b0 <= 0xef ? 3
      : b0 >= 0xf0 && b0 <= 0xf4 ? 4
        : 0;
  if (seqLen === 0 || pos + seqLen * 3 > str.length) return null;
  const bytes = new Uint8Array(seqLen);
  bytes[0] = b0;
  for (let k = 1; k < seqLen; k++) {
    const b = hexByteAt(str, pos + k * 3);
    if (b < 0) return null;
    bytes[k] = b;
  }
  try {
    return { decoded: strictUtf8Decoder.decode(bytes), length: seqLen * 3 };
  } catch {
    return null;
  }
}

function isAutoLinkLabel(label: string): 'url' | 'host' | 'email' | null {
  if (!label || /[\s<>[\]]/.test(label)) return null;
  if (AUTOLINK_URL_RE.test(label)) return 'url';
  if (AUTOLINK_EMAIL_RE.test(label)) return 'email';
  if (BARE_DOMAIN_HEAD_RE.test(label) || BARE_IPV4_HEAD_RE.test(label) || BARE_LOCALHOST_HEAD_RE.test(label)) {
    return 'host';
  }
  return null;
}

function matchAutoLinkTargetEnd(
  text: string,
  targetStart: number,
  expected: string,
  allowTrailingSlash = true,
): number {
  if (text.startsWith(expected, targetStart)) {
    const after = targetStart + expected.length;
    if (text[after] === ')') return after + 1;
    if (allowTrailingSlash && !expected.endsWith('/') && text[after] === '/' && text[after + 1] === ')') return after + 2;
    return -1;
  }
  let ti = targetStart;
  let ei = 0;
  while (ei < expected.length && ti < text.length) {
    if (text[ti] === '%' || expected[ei] === '%') {
      const tUnit = text[ti] === '%' ? decodeOnePercentUnit(text, ti) : null;
      const eUnit = expected[ei] === '%' ? decodeOnePercentUnit(expected, ei) : null;
      if (tUnit && eUnit && tUnit.decoded === eUnit.decoded) {
        ti += tUnit.length;
        ei += eUnit.length;
        continue;
      }
      if (tUnit && expected.startsWith(tUnit.decoded, ei)) {
        ti += tUnit.length;
        ei += tUnit.decoded.length;
        continue;
      }
      if (eUnit && text.startsWith(eUnit.decoded, ti)) {
        ti += eUnit.decoded.length;
        ei += eUnit.length;
        continue;
      }
    }
    if (text[ti] === expected[ei]) {
      ti += 1;
      ei += 1;
      continue;
    }
    return -1;
  }
  if (ei < expected.length) return -1;
  if (text[ti] === ')') return ti + 1;
  if (allowTrailingSlash && !expected.endsWith('/') && text[ti] === '/' && text[ti + 1] === ')') return ti + 2;
  return -1;
}

function findAutoLinkEnd(
  text: string,
  targetStart: number,
  label: string,
  kind: 'url' | 'host' | 'email',
): number {
  if (kind === 'url') {
    return matchAutoLinkTargetEnd(text, targetStart, label);
  }
  if (kind === 'host') {
    if (text.startsWith('https://', targetStart)) {
      return matchAutoLinkTargetEnd(text, targetStart, `https://${label}`);
    }
    if (text.startsWith('http://', targetStart)) {
      return matchAutoLinkTargetEnd(text, targetStart, `http://${label}`);
    }
    return -1;
  }
  if (text.startsWith('mailto:', targetStart)) {
    return matchAutoLinkTargetEnd(text, targetStart, `mailto:${label}`, false);
  }
  return -1;
}

/**
 * Unwraps Google Robin's server-side Markdown auto-links (`http://...`,
 * `https://...`, `[www.x](https://www.x)`, bare domains/IP:port
 * `127.0.0.1:7890` / `example.com/a`,
 * and `[a@b](mailto:a@b)`) back to the raw URL/text the model emitted.
 * Handles quotes and nested/unbalanced parentheses inside URLs in O(N) time while
 * preserving intentional Markdown links with distinct labels (`[Docs](https://...)`)
 * and images (`![...](...)`).
 */
export function unwrapRobinAutoLinks(text: string): string {
  if (!text.includes('](')) return text;
  let out = '';
  let lastEmit = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const sep = text.indexOf('](', cursor);
    if (sep < 0) break;
    if (
      !text.startsWith('http://', sep + 2)
      && !text.startsWith('https://', sep + 2)
      && !text.startsWith('mailto:', sep + 2)
    ) {
      cursor = sep + 2;
      continue;
    }
    let open = -1;
    for (let j = sep - 1; j >= lastEmit; j--) {
      const ch = text.charCodeAt(j);
      if (ch === 0x5b /* '[' */) {
        open = j;
        break;
      }
      if (ch === 0x5d /* ']' */ || ch === 0x3c /* '<' */ || ch === 0x3e /* '>' */ || isWhitespaceCode(ch, text[j])) {
        break;
      }
    }
    if (open < 0 || open === sep - 1 || (open > 0 && text.charCodeAt(open - 1) === 0x21 /* '!' */)) {
      cursor = sep + 2;
      continue;
    }
    const label = text.slice(open + 1, sep);
    const kind = isAutoLinkLabel(label);
    if (!kind) {
      cursor = sep + 2;
      continue;
    }
    const end = findAutoLinkEnd(text, sep + 2, label, kind);
    if (end < 0) {
      cursor = sep + 2;
      continue;
    }
    out += text.slice(lastEmit, open) + label;
    lastEmit = end;
    cursor = end;
  }
  if (lastEmit === 0) return text;
  return out + text.slice(lastEmit);
}

/**
 * Restores pipe characters (`|`) that Robin's server-side math/Markdown post-processor mutated
 * into `\vert{}`. Uses backslash-parity invariance so genuine JSON-escaped literal `\\vert{}`
 * written by the model (even number of leading backslashes) is preserved verbatim, whereas
 * server-injected `\vert{}` (odd number of leading backslashes, e.g. `|` -> `\vert{}` or
 * JSON `\\|` -> `\\\vert{}`) is losslessly restored without tripping `JSON.parse`.
 */
export function restoreRobinVertEscapes(text: string): string {
  if (!text.includes('\\vert{}')) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const idx = text.indexOf('\\vert{}', i);
    if (idx < 0) {
      out += text.slice(i);
      break;
    }
    let bsStart = idx;
    while (bsStart > i && text[bsStart - 1] === '\\') {
      bsStart -= 1;
    }
    const slashCount = idx - bsStart + 1;
    if (slashCount % 2 === 1) {
      out += text.slice(i, idx) + '|';
    } else {
      out += text.slice(i, idx + 7);
    }
    i = idx + 7;
  }
  return out;
}

function findToolCallBlockEnd(text: string, openIdx: number): number {
  let quoted = false;
  let escaped = false;
  let closing = 0;
  for (let i = openIdx + TOOL_OPEN.length; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      closing = 0;
    } else {
      closing = ch === TOOL_CLOSE[closing] ? closing + 1 : Number(ch === '<');
      if (closing === TOOL_CLOSE.length) return i + 1;
    }
  }
  if (quoted) {
    let searchFrom = openIdx + TOOL_OPEN.length;
    while (searchFrom < text.length) {
      const closeIdx = text.indexOf(TOOL_CLOSE, searchFrom);
      if (closeIdx < 0) break;
      const endIdx = closeIdx + TOOL_CLOSE.length;
      if (!hasOrphanCloseBeforeOpen(text.slice(endIdx)) && parseCallDetailed(text.slice(openIdx + TOOL_OPEN.length, closeIdx))) {
        return endIdx;
      }
      searchFrom = endIdx;
    }
  }
  return -1;
}

/**
 * Normalizes a cumulative Robin text frame by restoring `s\u200Bheet` poison everywhere and
 * unwrapping auto-links and `\vert{}` pipes strictly outside `<tool_call>...</tool_call>` blocks.
 * Keeping `<tool_call>` interiors untouched here ensures `preserveMarkdownLinks: true` and
 * `preserveLiteralVert: true` on tool arguments are honored end-to-end inside `ToolCallStream`.
 */
export function normalizeRobinFrameText(text: string, options?: { holdTrailingPartial?: boolean }): string {
  const poisonRestored = restoreRobinPlainTextPoison(text, options);
  if (!poisonRestored.includes(TOOL_OPEN)) {
    return restoreRobinVertEscapes(unwrapRobinAutoLinks(poisonRestored));
  }
  let out = '';
  let pos = 0;
  while (pos < poisonRestored.length) {
    const open = poisonRestored.indexOf(TOOL_OPEN, pos);
    if (open < 0) {
      out += restoreRobinVertEscapes(unwrapRobinAutoLinks(poisonRestored.slice(pos)));
      break;
    }
    if (open > pos) {
      out += restoreRobinVertEscapes(unwrapRobinAutoLinks(poisonRestored.slice(pos, open)));
    }
    const closeEnd = findToolCallBlockEnd(poisonRestored, open);
    if (closeEnd < 0) {
      out += poisonRestored.slice(open);
      break;
    }
    out += poisonRestored.slice(open, closeEnd);
    pos = closeEnd;
  }
  return out;
}

/**
 * Restores leaked single-backslash `\u0073heet` / `\u0053heet` poison escapes inside parsed
 * tool arguments. Intentional double-backslash literals (`\\u0073heet`), paired `\u0073heet` /
 * `\u0053heet` references, documentation mentioning `escapeRobinJsonPoison` et al., and objects
 * setting `preserveSheetEscapes: true` are preserved verbatim; isolated single-backslash escapes
 * outside those contexts are restored to `sheet` / `Sheet`.
 */
function restoreLeakedRobinSheetEscapes(text: string): string {
  if (!text.includes('\\u00') || ROBIN_POISON_DOC_CONTEXT_RE.test(text)) return text;
  return text.replace(
    LEAKED_SHEET_ESCAPE_RE,
    (_match, hex: string, rest: string) => `${hex === '53' ? 'S' : 's'}${rest}`,
  );
}

interface RobinArgsNormalizeFlags {
  preserveLiteralVert: boolean;
  preserveMarkdownLinks: boolean;
  preserveSheetEscapes: boolean;
  restoreVert: boolean;
}

function normalizeRobinArgValue(value: unknown, flags: RobinArgsNormalizeFlags, depth = 0): unknown {
  if (depth > 32) return value;
  if (typeof value === 'string') {
    let out = restoreRobinPlainTextPoison(value);
    if (!flags.preserveSheetEscapes) {
      out = restoreLeakedRobinSheetEscapes(out);
    }
    if (flags.restoreVert && !flags.preserveLiteralVert && out.includes('\\vert{}')) {
      out = restoreRobinVertEscapes(out);
    }
    if (!flags.preserveMarkdownLinks) {
      out = unwrapRobinAutoLinks(out);
    }
    return out;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => {
      const normalized = normalizeRobinArgValue(item, flags, depth + 1);
      if (normalized !== item) changed = true;
      return normalized;
    });
    return changed ? next : value;
  }
  const obj = record(value);
  if (!obj) return value;
  const nextFlags: RobinArgsNormalizeFlags = {
    preserveLiteralVert: typeof obj.preserveLiteralVert === 'boolean' ? obj.preserveLiteralVert : flags.preserveLiteralVert,
    preserveMarkdownLinks: typeof obj.preserveMarkdownLinks === 'boolean' ? obj.preserveMarkdownLinks : flags.preserveMarkdownLinks,
    preserveSheetEscapes: typeof obj.preserveSheetEscapes === 'boolean' ? obj.preserveSheetEscapes : flags.preserveSheetEscapes,
    restoreVert: flags.restoreVert,
  };
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const normalized = normalizeRobinArgValue(v, nextFlags, depth + 1);
    if (normalized !== v) changed = true;
    Object.defineProperty(out, k, { value: normalized, enumerable: true, writable: true, configurable: true });
  }
  return changed ? out : obj;
}

/**
 * Recursively normalizes all string leaves inside parsed `<tool_call>` arguments across all Worlds:
 * restores `s\u200Bheet` and leaked `\u0073heet`/`\u0053heet` poison escapes, converts `\vert{}` to `|`
 * (respecting backslash parity unless already restored on the wire), and unwraps Robin Markdown
 * auto-links while respecting explicit `preserveLiteralVert` / `preserveMarkdownLinks` /
 * `preserveSheetEscapes` overrides on the root or nested items (`edits[]` / `steps[]`).
 */
export function normalizeRobinToolCallArgs<T extends JsonObject>(
  args: T,
  options?: { restoreVert?: boolean },
): T {
  return normalizeRobinArgValue(args, {
    preserveLiteralVert: false,
    preserveMarkdownLinks: false,
    preserveSheetEscapes: false,
    restoreVert: options?.restoreVert ?? true,
  }) as T;
}

export interface ParsedSnapshotCall {
  call: FunctionCall;
  strategy: ToolCallRepairStrategy;
  /** Inclusive start offset in the snapshot text of the enclosing `<tool_call>` tag. */
  startOffset: number;
  /** Exclusive end offset in the snapshot text of the enclosing `</tool_call>` tag. */
  endOffset: number;
}

export interface ToolCallSnapshotResult {
  parts: GeminiPart[];
  calls: ParsedSnapshotCall[];
  hasUnclosedToolMarkup: boolean;
  incompleteToolCall: boolean;
  hadStructuralRepair: boolean;
  truncated: boolean;
  hadDroppedContent: boolean;
}

interface ToolCallStreamInternalOptions {
  onRepair?: (info: { name: string; strategy: ToolCallRepairStrategy }) => void;
  onParsedCall?: (entry: ParsedSnapshotCall) => void;
  baseOffset?: number;
}

/** Retains only a possible opening tag prefix or the current tool block across text deltas. */
export class ToolCallStream {
  private prefix = '';
  private tool: string | undefined;
  private toolStartOffset: number | undefined;
  private consumed: number;
  private quoted = false;
  private escaped = false;
  private closing = 0;
  private unrecoveredMarkup = false;
  private readonly onRepair?: (info: { name: string; strategy: ToolCallRepairStrategy }) => void;
  private readonly onParsedCall?: (entry: ParsedSnapshotCall) => void;

  constructor(options?: ToolCallStreamInternalOptions) {
    this.onRepair = options?.onRepair;
    this.onParsedCall = options?.onParsedCall;
    this.consumed = options?.baseOffset ?? 0;
  }

  /** True when an opening `<tool_call>` (or partial `<tool_call` prefix) has not yet closed with `</tool_call>`. */
  get hasPendingToolMarkup(): boolean {
    return this.tool !== undefined || this.prefix.length > 0;
  }

  /** Number of trailing raw characters currently buffered inside an open `<tool_call>` or partial `<tool_` prefix. */
  get pendingRawLength(): number {
    return this.tool !== undefined ? TOOL_OPEN.length + this.tool.length : this.prefix.length;
  }

  /** Discards any buffered, not-yet-emitted `<tool_call>` or partial `<tool_` prefix so a mutated frame can be re-fed cleanly. */
  discardPending(): void {
    this.prefix = '';
    this.tool = undefined;
    this.toolStartOffset = undefined;
    this.quoted = false;
    this.escaped = false;
    this.closing = 0;
  }

  /** True after `finish()` if any unclosed `<tool_call` markup remained unrecovered. */
  get hadUnrecoveredToolMarkup(): boolean {
    return this.unrecoveredMarkup;
  }

  feed(text: string): GeminiPart[] {
    const parts: GeminiPart[] = [];
    let curText = text;
    let curBase = this.consumed;
    this.consumed += text.length;
    let offset = 0;
    while (offset < curText.length) {
      if (this.tool === undefined) {
        const pendingBase = curBase + offset - this.prefix.length;
        const pending = this.prefix + curText.slice(offset);
        this.prefix = '';
        const open = pending.indexOf(TOOL_OPEN);
        if (open < 0) {
          for (let length = Math.min(TOOL_OPEN.length - 1, pending.length); length > 0; length--) {
            if (pending.endsWith(TOOL_OPEN.slice(0, length))) { this.prefix = pending.slice(-length); break; }
          }
          const ordinary = pending.slice(0, pending.length - this.prefix.length);
          if (ordinary) parts.push({ text: ordinary });
          break;
        }
        if (open > 0) parts.push({ text: pending.slice(0, open) });
        curBase = pendingBase;
        curText = pending;
        offset = open + TOOL_OPEN.length;
        this.toolStartOffset = pendingBase + open;
        this.tool = '';
      }

      while (offset < curText.length && this.tool !== undefined) {
        const char = curText[offset++];
        this.tool += char;
        if (this.tool.length > 1_048_576) throw new Error('Gateway tool call exceeds the 1 MiB parser limit');
        if (this.quoted) {
          if (this.escaped) this.escaped = false;
          else if (char === '\\') this.escaped = true;
          else if (char === '"') this.quoted = false;
        } else if (char === '"') {
          this.quoted = true;
          this.closing = 0;
        } else {
          this.closing = char === TOOL_CLOSE[this.closing] ? this.closing + 1 : Number(char === '<');
          if (this.closing === TOOL_CLOSE.length) {
            const parsed = parseCallDetailed(this.tool.slice(0, -TOOL_CLOSE.length));
            const startOffset = this.toolStartOffset ?? 0;
            const endOffset = curBase + offset;
            if (parsed) {
              if (parsed.strategy !== 'strict') {
                this.onRepair?.({ name: parsed.call.name, strategy: parsed.strategy });
              }
              this.onParsedCall?.({
                call: parsed.call,
                strategy: parsed.strategy,
                startOffset,
                endOffset,
              });
              parts.push({ functionCall: parsed.call });
            } else {
              parts.push({ text: TOOL_OPEN + this.tool });
            }
            this.tool = undefined;
            this.toolStartOffset = undefined;
            this.closing = 0;
          }
        }
      }
    }
    return parts;
  }

  finish(): GeminiPart[] {
    const pendingTool = this.tool;
    const pendingPrefix = this.prefix;
    const pendingStartOffset = this.toolStartOffset ?? Math.max(0, this.consumed - (pendingTool ? TOOL_OPEN.length + pendingTool.length : 0));
    this.prefix = '';
    this.tool = undefined;
    this.toolStartOffset = undefined;
    this.quoted = this.escaped = false;
    this.closing = 0;
    this.unrecoveredMarkup = false;

    if (pendingTool === undefined) {
      if (pendingPrefix) {
        this.unrecoveredMarkup = true;
        return [{ text: pendingPrefix }];
      }
      return [];
    }

    // If an odd unescaped quote inside a string inverted `this.quoted`, `feed()` skipped past
    // the real `</tool_call>` tag. Recover closed `<tool_call>` blocks cleanly at end-of-stream.
    let searchFrom = 0;
    while (searchFrom < pendingTool.length) {
      const closeIdx = pendingTool.indexOf(TOOL_CLOSE, searchFrom);
      if (closeIdx < 0) break;
      searchFrom = closeIdx + TOOL_CLOSE.length;
      const remainder = pendingTool.slice(searchFrom);
      if (hasOrphanCloseBeforeOpen(remainder)) continue;
      const parsed = parseCallDetailed(pendingTool.slice(0, closeIdx));
      if (!parsed) continue;
      const endOffset = pendingStartOffset + TOOL_OPEN.length + searchFrom;
      if (parsed.strategy !== 'strict') {
        this.onRepair?.({ name: parsed.call.name, strategy: parsed.strategy });
      }
      this.onParsedCall?.({
        call: parsed.call,
        strategy: parsed.strategy,
        startOffset: pendingStartOffset,
        endOffset,
      });
      const parts: GeminiPart[] = [{ functionCall: parsed.call }];
      if (remainder) {
        const sub = new ToolCallStream({
          onRepair: this.onRepair,
          onParsedCall: this.onParsedCall,
          baseOffset: endOffset,
        });
        parts.push(...sub.feed(remainder), ...sub.finish());
        this.unrecoveredMarkup = sub.hadUnrecoveredToolMarkup;
      }
      return parts;
    }

    this.unrecoveredMarkup = true;
    return [{ text: TOOL_OPEN + pendingTool }];
  }
}

/**
 * Statelessly parses a complete normalized snapshot into ordered parts and `<tool_call>` entries
 * with exact character offsets, optionally applying `RobinPartFilter` and dropping trailing
 * unclosed `<tool_call>` markup. Used for both safe final-frame recovery and divergence telemetry.
 */
export function parseToolCallsFromSnapshot(
  fullText: string,
  options?: {
    applyRobinFilter?: boolean;
    dropUnclosedToolMarkup?: boolean;
    onRepair?: (info: { name: string; strategy: ToolCallRepairStrategy }) => void;
  },
): ToolCallSnapshotResult {
  const collected: ParsedSnapshotCall[] = [];
  const parser = new ToolCallStream({
    onRepair: options?.onRepair,
    onParsedCall: entry => collected.push(entry),
  });
  const rawParts = [...parser.feed(fullText), ...parser.finish()];
  const hasUnclosedToolMarkup = parser.hadUnrecoveredToolMarkup;
  let incompleteToolCall = false;

  const workingParts = [...rawParts];
  if (options?.dropUnclosedToolMarkup) {
    for (let i = 0; i < workingParts.length; i++) {
      const part = workingParts[i];
      if (!part.thought && typeof part.text === 'string' && part.text.startsWith(TOOL_OPEN)) {
        incompleteToolCall = true;
        workingParts.splice(i, 1);
        i -= 1;
      }
    }
    const trailing = workingParts.at(-1);
    if (hasUnclosedToolMarkup && trailing && !trailing.thought && typeof trailing.text === 'string'
      && trailing.text.startsWith('<tool') && TOOL_OPEN.startsWith(trailing.text)) {
      workingParts.pop();
      incompleteToolCall = true;
    }
  }

  let parts = workingParts;
  let truncated = false;
  let hadDroppedContent = false;
  let calls = collected;

  if (options?.applyRobinFilter) {
    const filter = new RobinPartFilter();
    parts = [...filter.feed(workingParts), ...filter.finish()];
    truncated = filter.isTruncated;
    hadDroppedContent = filter.hadDroppedContent;
    const kept = new Set<FunctionCall>();
    for (const part of parts) {
      if (part.functionCall) kept.add(part.functionCall);
    }
    calls = collected.filter(entry => kept.has(entry.call));
  }

  const hadStructuralRepair = calls.some(entry => entry.strategy !== 'strict' && entry.strategy !== 'escape-repair');
  return {
    parts,
    calls,
    hasUnclosedToolMarkup,
    incompleteToolCall,
    hadStructuralRepair,
    truncated,
    hadDroppedContent,
  };
}

/**
 * Cleans Robin single-turn transcript artifacts from parsed model parts:
 * - Suppresses pure-whitespace gaps between/around `<tool_call>` blocks.
 * - Truncates hallucinated follow-up turns emitted after a tool call — whether signaled by
 *   transcript/role markers (`[User 0002]`, `[Caller Tool Result]`, `<tool_response>`, `[Assistant]`),
 *   echoed protocol stop-instructions (`STOP immediately...`), duplicate `call_id`s, or a reset
 *   per-turn `call_0_` ordinal — preventing both leaked protocol prose and premature second-turn tool execution.
 */
export class RobinPartFilter {
  private seenToolCall = false;
  private seenVisibleText = false;
  private truncated = false;
  private droppedContent = false;
  private atLineStart = true;
  private pendingLine = '';
  private pendingWhitespace = '';
  private readonly seenCallIds = new Set<string>();
  private lastCallOrdinal: number | null = null;

  get isTruncated(): boolean {
    return this.truncated;
  }

  get hadDroppedContent(): boolean {
    return this.truncated || this.droppedContent;
  }

  private flushSafeText(raw: string, out: GeminiPart[]): void {
    if (!raw || this.truncated) return;
    if (!this.seenVisibleText) {
      if (!raw.trim()) {
        this.pendingWhitespace += raw;
        return;
      }
      const trimmedLead = this.seenToolCall ? raw.replace(/^\s+/, '') : (this.pendingWhitespace + raw);
      this.pendingWhitespace = '';
      if (!trimmedLead) return;
      this.seenVisibleText = true;
      out.push({ text: trimmedLead });
      return;
    }
    if (!raw.trim()) {
      this.pendingWhitespace += raw;
      return;
    }
    out.push({ text: this.pendingWhitespace + raw });
    this.pendingWhitespace = '';
  }

  private drainLines(final: boolean, out: GeminiPart[]): void {
    if (this.truncated) {
      this.pendingLine = '';
      this.pendingWhitespace = '';
      return;
    }
    while (true) {
      const nl = this.pendingLine.indexOf('\n');
      if (nl < 0) break;
      const lineWithNl = this.pendingLine.slice(0, nl + 1);
      this.pendingLine = this.pendingLine.slice(nl + 1);
      const wasStart = this.atLineStart;
      this.atLineStart = true;
      if (wasStart) {
        const lineOnly = lineWithNl.replace(/\r?\n$/, '');
        if (isTurnBoundaryLine(lineOnly)) {
          this.droppedContent = true;
          if (this.seenToolCall) {
            this.truncated = true;
            this.pendingLine = '';
            this.pendingWhitespace = '';
            return;
          }
          continue;
        }
      }
      this.flushSafeText(lineWithNl, out);
    }

    if (!this.pendingLine) return;

    if (!final) {
      // Stream immediately once we know the current line cannot start with a transcript marker or echoed stop cue.
      if (!this.atLineStart) {
        const chunk = this.pendingLine;
        this.pendingLine = '';
        this.flushSafeText(chunk, out);
        return;
      }
      const trimmed = this.pendingLine.trimStart();
      if (trimmed && !couldStartBoundary(trimmed)) {
        const chunk = this.pendingLine;
        this.pendingLine = '';
        this.atLineStart = false;
        this.flushSafeText(chunk, out);
      }
      return;
    }

    const tail = this.pendingLine;
    this.pendingLine = '';
    if (this.atLineStart && isTurnBoundaryLine(tail)) {
      this.droppedContent = true;
      if (this.seenToolCall) {
        this.truncated = true;
        this.pendingWhitespace = '';
      }
      return;
    }
    const match = this.atLineStart ? TRANSCRIPT_MARKER_PREFIX.exec(tail) : null;
    if (match && this.seenToolCall) {
      const before = tail.slice(0, match.index);
      if (before) this.flushSafeText(before, out);
      this.truncated = true;
      this.pendingWhitespace = '';
      return;
    }
    this.flushSafeText(tail, out);
  }

  feed(parts: GeminiPart[]): GeminiPart[] {
    const out: GeminiPart[] = [];
    for (const part of parts) {
      if (this.truncated) continue;
      if (part.functionCall) {
        this.drainLines(true, out);
        if (this.truncated) continue;
        const callId = part.functionCall.id;
        if (callId) {
          if (this.seenCallIds.has(callId)) {
            this.truncated = true;
            this.pendingWhitespace = '';
            continue;
          }
          const ordinalMatch = CALL_ORDINAL_RE.exec(callId);
          if (ordinalMatch) {
            const ordinal = Number(ordinalMatch[1]);
            if (this.lastCallOrdinal !== null && ordinal <= this.lastCallOrdinal) {
              this.truncated = true;
              this.pendingWhitespace = '';
              continue;
            }
            this.lastCallOrdinal = ordinal;
          }
          this.seenCallIds.add(callId);
        }
        this.pendingWhitespace = '';
        this.seenToolCall = true;
        this.atLineStart = true;
        out.push(part);
        continue;
      }
      if (part.thought || typeof part.text !== 'string') {
        out.push(part);
        continue;
      }
      this.pendingLine += part.text;
      this.drainLines(false, out);
    }
    return out;
  }

  finish(): GeminiPart[] {
    const out: GeminiPart[] = [];
    this.drainLines(true, out);
    this.pendingWhitespace = '';
    return out;
  }
}

export interface GatewayEvent {
  conversationId?: string;
  parts?: GeminiPart[];
  finishReason?: string;
  usageMetadata?: JsonObject;
  responseId?: string;
  modelVersion?: string;
  errorStatus?: number;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function status(error: unknown): number | undefined {
  if (error == null || error === false) return undefined;
  const raw = record(error);
  const code = Number(raw?.code ?? raw?.status ?? error);
  if (Number.isInteger(code) && code >= 400 && code <= 599) return code;
  if (code === 16 || raw?.status === 'UNAUTHENTICATED') return 401;
  if (code === 7 || raw?.status === 'PERMISSION_DENIED') return 403;
  if (code === 8 || raw?.status === 'RESOURCE_EXHAUSTED') return 429;
  return 502;
}

/** Default JSON/protobuf-JSON event mapping. Gateways can supply a different decoder. */
export function decodeGatewayEvent(payload: unknown): GatewayEvent {
  if (typeof payload === 'string') return { parts: [{ text: payload }] };
  const outer = record(payload);
  if (!outer) throw new Error('Expected a JSON gateway event object');
  const row = record(outer.response) ?? record(outer.data) ?? outer;
  const candidate = Array.isArray(row.candidates) ? record(row.candidates[0]) : undefined;
  if (Array.isArray(row.candidates) && (row.candidates.length > 1 || (candidate?.index !== undefined && candidate.index !== 0))) {
    throw new Error('Gemini gateway supports one response candidate per request');
  }
  const parts = record(candidate?.content)?.parts ?? row.parts;
  let text = str(row.text) ?? str(row.delta) ?? str(record(row.delta)?.text);
  let robinResponseId: string | undefined;
  let robinModelVersion: string | undefined;
  let robinDone = false;
  if (text === undefined && Array.isArray(row.modelResponses)) {
    const texts: string[] = [];
    const grabText = (node: unknown) => {
      if (typeof node === 'string') { if (node) texts.push(node); return; }
      if (Array.isArray(node)) { for (const item of node) grabText(item); return; }
      const obj = record(node);
      if (!obj) return;
      if (typeof obj.text === 'string') texts.push(obj.text);
      else {
        if ('textResponse' in obj) grabText(obj.textResponse);
        if ('shareableTextResponse' in obj) grabText(obj.shareableTextResponse);
      }
    };
    for (const item of row.modelResponses) {
      const mr = record(item);
      if (!mr) continue;
      robinResponseId ??= str(mr.responseId);
      robinModelVersion ??= str(mr.modelAttributionName);
      grabText(mr.textResponse ?? mr);
    }
    if (texts.length) {
      text = texts.join('');
      robinDone = true;
    }
  }
  const feedback = record(row.promptFeedback);
  return {
    conversationId: str(outer.conversationId) ?? str(outer.conversation_id) ?? str(row.conversationId) ?? str(row.conversation_id)
      ?? str(record(row.conversation)?.conversationId) ?? str(record(row.conversation)?.conversation_id),
    parts: Array.isArray(parts) ? parts as GeminiPart[] : text === undefined ? undefined : [{ text }],
    finishReason: str(candidate?.finishReason) ?? str(row.finishReason) ?? str(row.finish_reason)
      ?? (feedback?.blockReason ? 'SAFETY' : (row.done === true || robinDone) ? 'STOP' : undefined),
    usageMetadata: record(row.usageMetadata) ?? record(row.usage_metadata),
    responseId: str(row.responseId) ?? robinResponseId,
    modelVersion: str(row.modelVersion) ?? str(row.modelAttributionName) ?? robinModelVersion,
    errorStatus: status(outer.error ?? row.error),
  };
}
