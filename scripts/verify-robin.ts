import { registerHooks } from 'node:module';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';

const RESPONSE_HTTP_STUB = `
const LONE_SURROGATE = /[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]/g;
export function requestJson(body) {
  return JSON.stringify(body, (_key, value) => typeof value === 'string' ? value.replace(LONE_SURROGATE, '\\uFFFD') : value);
}
export class EventDecoder {
  #buffer = '';
  #scanned = 0;
  #data = [];
  feed(text) {
    this.#buffer += text;
    const events = [];
    let start = 0;
    for (;;) {
      const newline = this.#buffer.indexOf('\\n', Math.max(start, this.#scanned));
      if (newline < 0) break;
      const line = this.#buffer.slice(start, newline).replace(/\\r$/, '');
      start = newline + 1;
      if (line === '') {
        if (this.#data.length) events.push(this.#data.join('\\n'));
        this.#data = [];
      } else if (line.startsWith('data:')) {
        this.#data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    this.#buffer = this.#buffer.slice(start);
    this.#scanned = this.#buffer.length;
    return events;
  }
}
`;

const TOKENS_STUB = `
export function estimateTokens(text) {
  if (typeof text !== 'string' || !text) return 0;
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3.5);
}
`;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cortico/providers/transport/response-http.ts') {
      return { url: 'cortico-standalone://response-http', shortCircuit: true };
    }
    if (specifier === 'cortico/protocol/open-responses/tokens.ts') {
      return { url: 'cortico-standalone://tokens', shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === 'cortico-standalone://response-http') {
      return { format: 'module', source: RESPONSE_HTTP_STUB, shortCircuit: true };
    }
    if (url === 'cortico-standalone://tokens') {
      return { format: 'module', source: TOKENS_STUB, shortCircuit: true };
    }
    return next(url, context);
  },
});

const { GatewayClient } = await import('../src/client.ts');
const { GatewayControl, resolveOAuthDir } = await import('../src/control.ts');
const { createHttp2Connector, createProxyFetchFor } = await import('../src/http.ts');
const { configuration, resolveHeaders, ROBIN_DEFAULT_BASE_URL } = await import('../src/options.ts');
const {
  deleteRobinConversation,
  queryRobinGrpcUsageInfo,
  resolveRobinAttachmentMime,
  resolveRobinBlobFileType,
  ROBIN_CLIENT_VERSION,
  ROBIN_GRPC_PROCESS_QUERY,
} = await import('../src/robin-grpc.ts');
const { maskEmail } = await import('../src/redact.ts');

const MIME_PDF = 'application/pdf';
const MIME_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MIME_PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

function usageExit(code = 1): never {
  console.error([
    'Usage: node --experimental-strip-types scripts/verify-robin.ts <endpoint-dir> [options]',
    'Options:',
    '  --dry-run                Offline check of config, clientInstanceId persistence, and OOXML fixtures (no network)',
    '  --account <id|prefix>    Select account by id or email prefix (defaults to primary)',
    '  --model <model-id>       Override model (default: first entitled helium/auto model)',
    '  --mode <fast|compatible|native>  Robin session mode (default: fast, auto-deleted in finally)',
    '  --effort <off|low|medium|high>   Thinking effort (default: low)',
    '  --gzip                   Also test >16 KiB request gzip compression',
    '  --files                  Also test blind-canary PDF/DOCX/XLSX(+tools)/PPTX and plain ZIP rejection',
  ].join('\n'));
  process.exit(code);
}

interface CliArgs {
  dir: string;
  dryRun: boolean;
  account?: string;
  model?: string;
  mode: 'fast' | 'compatible' | 'native';
  effort: 'off' | 'low' | 'medium' | 'high';
  gzip: boolean;
  files: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let dir = '';
  let dryRun = false;
  let account: string | undefined;
  let model: string | undefined;
  let mode: CliArgs['mode'] = 'fast';
  let effort: CliArgs['effort'] = 'low';
  let gzip = false;
  let files = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') usageExit(0);
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (arg === '--gzip') { gzip = true; continue; }
    if (arg === '--files') { files = true; continue; }
    if (arg === '--account' && argv[i + 1]) { account = argv[++i]; continue; }
    if (arg === '--model' && argv[i + 1]) { model = argv[++i]; continue; }
    if (arg === '--mode' && argv[i + 1]) {
      const val = argv[++i];
      if (val !== 'fast' && val !== 'compatible' && val !== 'native') usageExit(1);
      mode = val;
      continue;
    }
    if (arg === '--effort' && argv[i + 1]) {
      const val = argv[++i];
      if (val !== 'off' && val !== 'low' && val !== 'medium' && val !== 'high') usageExit(1);
      effort = val;
      continue;
    }
    if (!arg.startsWith('-') && !dir) {
      dir = arg;
      continue;
    }
    usageExit(1);
  }
  if (!dir) usageExit(1);
  return { dir, dryRun, account, model, mode, effort, gzip, files };
}

function emit(payload: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function makePdf(token: string): Buffer {
  const stream = `BT /F1 12 Tf 40 700 Td (${token}) Tj ET`;
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
    `5 0 obj << /Length ${Buffer.byteLength(stream, 'ascii')} >> stream\n${stream}\nendstream endobj\n`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out, 'ascii'));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out, 'ascii');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'ascii');
}

function makeZip(files: readonly { name: string; body: string }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const data = Buffer.from(file.body, 'utf8');
    const sum = crc32(data) >>> 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt32LE(sum, 14);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(name.length, 26);
    locals.push(lfh, name, data);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt32LE(sum, 16);
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(name.length, 28);
    cdh.writeUInt32LE(offset, 42);
    centrals.push(cdh, name);

    offset += lfh.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function makeDocx(token: string): Buffer {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  return makeZip([
    {
      name: '[Content_Types].xml',
      body: `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    },
    {
      name: '_rels/.rels',
      body: `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    },
    {
      name: 'word/document.xml',
      body: `${xml}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${token}</w:t></w:r></w:p></w:body></w:document>`,
    },
  ]);
}

function makeXlsx(token: string): Buffer {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  return makeZip([
    {
      name: '[Content_Types].xml',
      body: `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    },
    {
      name: '_rels/.rels',
      body: `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      body: `${xml}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      body: `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      body: `${xml}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${token}</t></is></c></row></sheetData></worksheet>`,
    },
  ]);
}

function makePptx(token: string): Buffer {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  return makeZip([
    {
      name: '[Content_Types].xml',
      body: `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`,
    },
    {
      name: '_rels/.rels',
      body: `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    },
    {
      name: 'ppt/presentation.xml',
      body: `${xml}<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      body: `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
    },
    {
      name: 'ppt/slides/slide1.xml',
      body: `${xml}<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:p><a:r><a:t>${token}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    },
  ]);
}

function makePlainZip(): Buffer {
  return makeZip([{ name: 'note.txt', body: 'plain archive' }]);
}

function verifyLocalFixtures() {
  const checks = {
    pdfMime: resolveRobinAttachmentMime(makePdf('OK'), MIME_PDF) === MIME_PDF,
    docxMime: resolveRobinAttachmentMime(makeDocx('OK'), MIME_DOCX) === MIME_DOCX,
    xlsxMime: resolveRobinAttachmentMime(makeXlsx('OK'), MIME_XLSX) === MIME_XLSX,
    pptxMime: resolveRobinAttachmentMime(makePptx('OK'), MIME_PPTX) === MIME_PPTX,
    spoofRejected: resolveRobinAttachmentMime(makePlainZip(), MIME_DOCX) === null,
    pdfType: resolveRobinBlobFileType(MIME_PDF) === 11,
    docxType: resolveRobinBlobFileType(MIME_DOCX) === 1,
    xlsxType: resolveRobinBlobFileType(MIME_XLSX) === 11,
    pptxType: resolveRobinBlobFileType(MIME_PPTX) === 1,
  };
  emit({ phase: 'fixtures', ok: Object.values(checks).every(Boolean), ...checks });
  if (Object.values(checks).some(v => !v)) {
    throw new Error('Local fixture self-check failed');
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  verifyLocalFixtures();

  const entry = JSON.parse(readFileSync(join(args.dir, 'config.json'), 'utf8'));
  const cfg = configuration(entry);
  const baseUrl = (cfg.baseUrl || ROBIN_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const oauthDir = resolveOAuthDir(args.dir, entry);
  const ctrl = new GatewayControl(oauthDir);
  const auth = ctrl.auth;

  const accounts = auth.listAccounts({ revealEmail: true });
  if (!accounts.length) {
    throw new Error('No signed-in OAuth accounts found in endpoint directory');
  }
  const selected = args.account
    ? accounts.find(a =>
      a.id === args.account
      || (a.email && a.email.toLowerCase().startsWith(args.account!.toLowerCase())),
    )
    : accounts.find(a => a.isPrimary) ?? accounts[0];
  if (!selected) {
    throw new Error(`No account matched selector "${args.account}"`);
  }

  const id1 = auth.clientInstanceIdFor(selected.id);
  const id2 = auth.clientInstanceIdFor(selected.id);
  const instanceIdStable = Boolean(id1 && id1 === id2 && /^[a-f0-9-]{36}$/i.test(id1));

  emit({
    phase: 'account',
    accountId: selected.id,
    email: maskEmail(selected.email) ?? '(none)',
    termsStatus: selected.termsStatus,
    clientVersion: ROBIN_CLIENT_VERSION,
    instanceIdStable,
    hasProxy: Boolean(cfg.proxyUrl),
    mode: args.mode,
    dryRun: args.dryRun,
  });
  if (!instanceIdStable) {
    throw new Error('Per-account clientInstanceId is not stable');
  }
  if (args.dryRun) {
    emit({ phase: 'done', ok: true, dryRun: true });
    return;
  }

  const host = { secret: () => '' };
  const h2Connector = createHttp2Connector(cfg.proxyUrl);
  const fetchFn = createProxyFetchFor(cfg.proxyUrl);
  const tokenFor = (who: string) => auth.accessTokenFor(who, false);
  const makeTransport = async () => {
    const headers = resolveHeaders(entry, host, false);
    headers.set('Authorization', `Bearer ${await tokenFor(selected.id)}`);
    return { headers, baseUrl, connectHttp2: h2Connector, signal: AbortSignal.timeout(20_000) };
  };

  const usage = await queryRobinGrpcUsageInfo(await makeTransport());
  const status = await ctrl.queryUserStatus(entry, host, AbortSignal.timeout(20_000), true, selected.id);
  const entitled = status?.modes.filter(m => m.entitled !== false) ?? [];
  emit({
    phase: 'preflight',
    plan: usage.plan,
    userTier: usage.userTier,
    windows: usage.windows.map(w => ({ id: w.id, remainingPercent: w.remainingPercent })),
    entitledModes: entitled.map(m => ({ mode: m.modeCategory, id: m.modelId })),
  });

  const model = args.model
    ?? entitled.find(m => m.modeCategory === 1)?.modelId
    ?? 'gemini-auto';

  const observedCids = new Map<string, string>();
  let deleted = 0;
  let failed = 0;
  let uncertain = 0;
  let lastRouting: Record<string, unknown> | undefined;
  let useGzip = false;
  let failures = 0;

  // Lightweight in-memory cleanup lease compatible with Node --experimental-strip-types
  // (avoids importing src/robin-cleanup.ts which uses TS constructor parameter properties).
  const cleanup = {
    attach: () => () => true,
    owns: (who: string, cid: string) => observedCids.get(cid) === who,
    lease: (who: string) => {
      let cid: string | undefined;
      return {
        conflict: false,
        observe: (value: string) => {
          cid = value;
          if (!observedCids.has(value)) observedCids.set(value, who);
        },
        finish: (possiblyCreated = true) => {
          if (!cid && possiblyCreated) uncertain += 1;
        },
      };
    },
    retire: () => {},
    status: () => ({ pending: observedCids.size, failed, uncertain }),
    stop: async () => {
      for (const [cid, who] of [...observedCids.entries()]) {
        try {
          if (who !== selected.id) throw new Error('Cleanup account mismatch');
          await deleteRobinConversation(await makeTransport(), cid);
          observedCids.delete(cid);
          deleted += 1;
        } catch {
          failed += 1;
        }
      }
    },
  };

  const client = new GatewayClient({
    baseUrl,
    protocol: 'robin',
    generationEndpoint: cfg.generationEndpoint || ROBIN_GRPC_PROCESS_QUERY,
    fetch: fetchFn,
    connectHttp2: h2Connector,
    robinSessionMode: args.mode,
    temporaryChat: args.mode !== 'fast',
    get robinGzip() { return useGzip; },
    robinIdleMinutes: 5,
    robinPool: true,
    robinCleanup: cleanup as any,
    robinStatefulSession: true,
    verifyRobinOutput: true,
    robinMaxAttachments: 4,
    auth: {
      accessToken: () => tokenFor(selected.id),
      accessTokenFor: tokenFor,
      clientInstanceIdFor: who => ctrl.clientInstanceIdFor(who),
      onAccountPassiveQuota: (who, obs, modeCat) => ctrl.recordAccountPassiveQuota(who, obs, modeCat),
      selectAccounts: async () => [selected.id],
    },
    resolveHeaders: () => resolveHeaders(entry, host, false),
    onRobinAttemptSettled: info => {
      lastRouting = info.robinRouting as unknown as Record<string, unknown>;
    },
  });

  const runStream = async (
    name: string,
    parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }>,
    opts: { gzip?: boolean; withTools?: boolean; expectText?: (text: string) => boolean; expectAtt?: number } = {},
  ) => {
    lastRouting = undefined;
    useGzip = Boolean(opts.gzip);
    const t0 = Date.now();
    let text = '';
    let ok = false;
    let errorDetail: string | undefined;
    try {
      for await (const chunk of client.stream({
        model,
        contents: [{ role: 'user', parts }],
        ...(opts.withTools ? {
          tools: [{
            functionDeclarations: [{
              name: 'demo_number',
              description: 'Return demo number.',
              parametersJsonSchema: { type: 'object', properties: {}, additionalProperties: false },
            }],
          }],
        } : {}),
        generationConfig: {
          thinkingConfig: {
            includeThoughts: args.effort !== 'off',
            ...(args.effort !== 'off' ? { thinkingLevel: args.effort } : {}),
          },
        },
      }, { signal: AbortSignal.timeout(90_000) })) {
        for (const cand of chunk.candidates ?? []) {
          for (const part of cand.content?.parts ?? []) {
            if (!part.thought && typeof part.text === 'string') text += part.text;
          }
        }
      }
      const trimmed = text.trim();
      const textOk = opts.expectText ? opts.expectText(trimmed) : trimmed.length > 0;
      const attOk = opts.expectAtt === undefined || Number((lastRouting as Record<string, unknown> | undefined)?.attachmentCount ?? 0) === opts.expectAtt;
      ok = textOk && attOk;
    } catch (err) {
      errorDetail = String((err as Error)?.message ?? err).slice(0, 180);
    }
    const r: Record<string, unknown> = (lastRouting as Record<string, unknown> | undefined) ?? {};
    emit({
      case: name,
      ok,
      ms: Date.now() - t0,
      ...(errorDetail ? { error: errorDetail } : {}),
      attribution: r.attribution,
      reqMode: r.requestedModeCategory,
      actMode: r.resolvedModeCategory,
      reqLvl: r.requestedThinkingLevel,
      actLvl: r.resolvedThinkingLevel,
      verified: r.verification,
      att: r.attachmentCount,
      completion: r.upstreamCompletion,
      streamEnd: r.streamEnd,
      passiveRefillAt: r.passiveRefillAt,
      passiveBudgetCount: r.passiveBudgetCount,
    });
    if (!ok) failures += 1;
  };

  try {
    await runStream('wire:basic', [{ text: 'Reply with only the number 63.' }], {
      expectText: t => t.includes('63'),
    });

    if (args.gzip) {
      const filler = Array.from({ length: 420 }, (_, i) => `Record ${i}: sample desk lamp tea notebook.\n`).join('');
      await runStream('wire:gzip', [{ text: `${filler}Ignore the records above. Reply with only PONG.` }], {
        gzip: true,
        expectText: t => t.includes('PONG'),
      });
    }

    if (args.files) {
      const tPdf = `CANARY-PDF-${randomBytes(3).toString('hex').toUpperCase()}`;
      const tDocx = `CANARY-DOCX-${randomBytes(3).toString('hex').toUpperCase()}`;
      const tXlsx = `CANARY-XLSX-${randomBytes(3).toString('hex').toUpperCase()}`;
      const tPptx = `CANARY-PPTX-${randomBytes(3).toString('hex').toUpperCase()}`;
      const prompt = 'Return only the exact CANARY token found inside the attached file, or CANNOT_READ.';

      await runStream('file:pdf', [
        { text: prompt },
        { inlineData: { mimeType: MIME_PDF, data: makePdf(tPdf).toString('base64') } },
      ], { expectText: t => t.includes(tPdf), expectAtt: 1 });

      await runStream('file:docx', [
        { text: prompt },
        { inlineData: { mimeType: MIME_DOCX, data: makeDocx(tDocx).toString('base64') } },
      ], { expectText: t => t.includes(tDocx), expectAtt: 1 });

      await runStream('file:xlsx+tools', [
        { text: prompt },
        { inlineData: { mimeType: MIME_XLSX, data: makeXlsx(tXlsx).toString('base64') } },
      ], { withTools: true, expectText: t => t.includes(tXlsx), expectAtt: 1 });

      await runStream('file:pptx', [
        { text: prompt },
        { inlineData: { mimeType: MIME_PPTX, data: makePptx(tPptx).toString('base64') } },
      ], { expectText: t => t.includes(tPptx), expectAtt: 1 });

      await runStream('file:plain-zip-rejected', [
        { text: 'Reply with only PONG.' },
        { inlineData: { mimeType: MIME_DOCX, data: makePlainZip().toString('base64') } },
      ], { expectText: t => t.includes('PONG'), expectAtt: 0 });
    }
  } finally {
    client.stop();
    await cleanup.stop();
    const clean = cleanup.status();
    emit({ phase: 'cleanup', deleted, pending: clean.pending, uncertain: clean.uncertain, failed: clean.failed, failures });
    if (failures > 0 || clean.pending > 0 || clean.uncertain > 0) {
      process.exitCode = 1;
    }
  }
}

main().catch(err => {
  emit({ phase: 'fatal', error: String((err as Error)?.message ?? err) });
  process.exitCode = 1;
});
