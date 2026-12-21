import http2 from 'node:http2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { GatewayClient, type GatewayAttempt } from '../src/client.ts';
import { configuration } from '../src/options.ts';
import { GatewayError } from '../src/queue.ts';
import * as robin from '../src/robin-grpc.ts';
import type { GeminiChunk, GeminiRequest } from '../src/shim.ts';

const entry: LLMProviderEntry = {
  kind: 'gemini-gateway',
  baseUrl: 'https://gateway.test',
  spec: { model: 'gemini-4-neon', thinking: true },
  options: { protocol: 'robin', strictModelRouting: true },
};
const request: GeminiRequest = {
  model: 'gemini-4-neon',
  contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
  tools: [{ functionDeclarations: [{ name: 'reply', parameters: { type: 'object' } }] }],
};
const neonHigh = { resolvedModeCategory: 3, modelVersion: 'Used 4 Neon High model' };
const legacyLabel = { modelVersion: 'Used Legacy model' };

// Exercise real client output, parser and configuration. Only the upstream RPC is simulated.
function upstream(
  frames: Partial<robin.DecodedProcessQueryFrame>[],
  summary: robin.RobinGrpcStreamSummary = { sawCompleted: true, sawGrpcStatusOk: true, endedByIdleTimeout: false },
) {
  return vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
    options.onStatus?.(200, 'test-request');
    for (const frame of frames) yield { completed: false, ...frame };
    options.onStreamSummary?.(summary);
  });
}

function client(accountIds?: string[]) {
  return new GatewayClient({
    ...configuration(entry),
    generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
    auth: {
      accessToken: async () => 'test',
      selectAccounts: () => accountIds ?? [],
      accessTokenFor: async () => 'test',
    },
  });
}

async function collect(stream: AsyncIterable<GeminiChunk>, out: GeminiChunk[]) {
  for await (const chunk of stream) out.push(chunk);
}

afterEach(() => vi.restoreAllMocks());

describe('official Robin output gate',()=>{
  const gateway=(options={})=>new GatewayClient({...configuration(entry),strictModelRouting:false,
    generationEndpoint:robin.ROBIN_GRPC_PROCESS_QUERY,verifyRobinOutput:true,...options});
  const evidence={...neonHigh,resolvedThinkingLevel:2};
  const tool='<tool_call>{"name":"reply","args":{"message":"hello"}}</tool_call>';
  it.each([
    ['gemini-auto', 'Used Helium model', 1, true],
    ['gemini-auto', 'Used auto model selection', 6, true],
    ['gemini-3.5-flash-lite', 'Used auto model selection', 6, false],
    ['gemini-helium', 'Used Helium model', 1, false],
  ] as const)('delivers one verified tool for %s / %s when reasoning is adjusted',async(model,modelVersion,resolvedModeCategory,strict)=>{
    const read=upstream([{text:tool,modelVersion,resolvedModeCategory,resolvedThinkingLevel:1,completed:true}]);
    const out:GeminiChunk[]=[];
    await collect(gateway({strictModelRouting:strict}).stream({...request,model}),out);
    expect(out.flatMap(c=>c.candidates?.[0]?.content?.parts??[]).filter(p=>p.functionCall)).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it.each([{resolvedThinkingLevel:1},{fallback:1},{downgradeReason:2},{resolvedModeCategory:1}])(
    'strict mode blocks contradictory mode 6 evidence %j even with prior consent',async change=>{
      upstream([{text:tool,modelVersion:'Used auto model selection',resolvedModeCategory:6,resolvedThinkingLevel:2,completed:true,...change}]);
      const out:GeminiChunk[]=[];
      await expect(collect(gateway({strictModelRouting:true,robinQuotaAutoFallback:true,acceptRoutedOutput:true})
        .stream({...request,model:'gemini-flash-lite'}),out)).rejects.toThrow();
      expect(out).toEqual([]);
    });
  it.each(['pet_say','end_turn'])('waits past the old idle cutoff for final Helium confirmation of %s (#17)',async name=>{
    let requests=0;
    let completed=false;
    await withHttp2Server((stream,_,schedule)=>{
      requests++;
      stream.resume();
      stream.on('end',()=>{
        stream.respond({':status':200,'content-type':'application/grpc'});
        const route={resolvedModeCategory:1,resolvedThinkingLevel:1};
        stream.write(encodeRobinFrame({...route,attribution:'Used Legacy model',
          text:`<tool_call>{"name":"${name}","args":{}}</tool_call>`}));
        schedule(()=>stream.write(encodeRobinFrame({...route,attribution:'Used Helium model'})),2800);
        schedule(()=>{
          completed=true;
          stream.end(encodeRobinFrame({completed:true}));
        },3000);
      });
    },async baseUrl=>{
      const client=gateway({baseUrl,robinSessionMode:'compatible',auth:{accessToken:async()=>'mock'}});
      const calls=[];
      try {
        for await(const c of client.stream({...request,model:'gemini-helium',
          generationConfig:{thinkingConfig:{includeThoughts:true,thinkingLevel:'low'}},
          tools:[{functionDeclarations:[{name,parameters:{type:'object'}}]}]})){
          for(const part of c.candidates?.[0]?.content?.parts??[])if(part.functionCall){
            expect(completed).toBe(true);
            calls.push(part.functionCall.name);
          }
        }
      }finally{client.stop();}
      expect(calls).toEqual([name]);
      expect(requests).toBe(1);
    });
  },10000);
  it.each([
    [true,false,/idle timeout before upstream completion/],
    [false,false,/without completion confirmation/],
    [false,true,/completed with a Legacy label/],
  ] as const)('distinguishes Legacy at idle=%s completed=%s without delivering tools',async(idle,done,reason)=>{
    const read=upstream([{...legacyLabel,text:tool,completed:done,resolvedModeCategory:3,resolvedThinkingLevel:2}],
      {sawCompleted:done,sawGrpcStatusOk:done,endedByIdleTimeout:idle});
    const out:GeminiChunk[]=[];
    await expect(collect(gateway().stream(request),out)).rejects.toThrow(reason);
    expect(read).toHaveBeenCalledTimes(1);
    expect(out).toEqual([]);
  });
  it('honors separate idle overrides including zero and preserves strict waiting',async()=>{
    const read=upstream([{...evidence,text:tool,completed:true}]);
    for(const opts of [{},{acceptRoutedOutput:true},{robinToolIdleTimeoutMs:0,robinEndTurnIdleTimeoutMs:4200},{strictModelRouting:true}]){
      await collect(gateway(opts).stream(request),[]);
    }
    expect(read.mock.calls.map(([o])=>[o.toolIdleTimeoutMs,o.endTurnIdleTimeoutMs])).toEqual([[15000,15000],[15000,15000],[0,4200],[0,0]]);
  });
  it('releases held text on a metadata-only frame and stops on a late reversal',async()=>{
    const read=upstream([{text:'Visible body'},legacyLabel,evidence,{resolvedThinkingLevel:1}]);
    const stream=gateway().stream(request);
    expect((await stream.next()).value?.candidates?.[0]?.content?.parts).toEqual([{text:'Visible body'}]);
    await expect(collect(stream,[])).rejects.toThrow(/Partial output/);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it.each([legacyLabel,{resolvedModeCategory:3},neonHigh,{...evidence,modelVersion:'private text'},
    {...evidence,resolvedThinkingLevel:4}])('withholds unverifiable text and calls %j',async route=>{
    upstream([{text:'Reply'+tool,...route}]);
    const out:GeminiChunk[]=[];
    await expect(collect(gateway().stream(request),out)).rejects.toThrow();
    expect(out).toEqual([]);
  });
  it('permits explicit native Auto text without allowing a rerouted tool',async()=>{
    upstream([{text:'Visible body'+tool,modelVersion:'Used auto model selection',resolvedModeCategory:3}]);
    const out:GeminiChunk[]=[];
    await collect(gateway({robinSessionMode:'native'}).stream(request),out);
    expect(JSON.stringify(out)).toContain('Visible body');
    expect(JSON.stringify(out)).not.toContain('functionCall');
  });
  it('releases a split call exactly once after confirmation',async()=>{
    upstream([{text:tool.slice(0,24)}, {...evidence,text:tool}]);
    const out:GeminiChunk[]=[];
    await collect(gateway().stream(request),out);
    expect(out.flatMap(c=>c.candidates?.[0]?.content?.parts??[]).filter(p=>p.functionCall)).toHaveLength(1);
  });
  it('releases prose before a held tool, then cancels without dispatching or retrying it',async()=>{
    const read=upstream([{text:'Verified prose'+tool},evidence,{completed:true}]);
    const abort=new AbortController();
    const stream=gateway().stream(request,{signal:abort.signal});
    const first=await stream.next();
    expect(first.value?.candidates?.[0]?.content?.parts).toEqual([{text:'Verified prose'}]);
    abort.abort();
    const out:GeminiChunk[]=[];
    await expect(collect(stream,out)).rejects.toThrow();
    expect(out).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('does not retry an ambiguous post-dispatch connection loss',async()=>{
    const read=vi.spyOn(robin,'streamRobinGrpc').mockImplementation(async function*(opts){
      opts.onDispatch?.();
      throw new GatewayError(502,'generation',{detail:'connection lost'});
    });
    const auth={selectAccounts:()=>['a','b'],accessToken:async()=>'test',accessTokenFor:async()=>'test'};
    await expect(collect(gateway({auth}).stream(request),[])).rejects.toThrow(/502/);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it.each([
    [false,null,false],[true,403,false],[true,429,false],[true,null,true],[true,200,true],
  ] as const)('classifies missing identity with dispatch=%s and HTTP=%s',async(sent,status,possible)=>{
    const finish=vi.fn();
    const robinCleanup={lease:()=>({observe:vi.fn(),finish})};
    const auth={selectAccounts:()=>['a'],accessToken:async()=>'test',accessTokenFor:async()=>'test'};
    vi.spyOn(robin,'streamRobinGrpc').mockImplementation(async function*(opts){
      if(sent) opts.onDispatch?.();
      if(status) opts.onStatus?.(status,null);
      throw new GatewayError(403,'generation',{detail:'synthetic'});
    });
    await expect(collect(gateway({auth,robinSessionMode:'fast',robinCleanup}).stream(request),[])).rejects.toThrow();
    expect(finish).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith(possible,false);
  });
});

describe('strict Robin model routing', () => {
  it('requires an actual boolean in the gateway configuration', () => {
    for (const key of ['strictModelRouting', 'acceptRoutedOutput', 'robinIdleShadow'] as const) {
      expect(() => configuration({ ...entry, options: { ...entry.options, [key]: 'true' } }))
        .toThrow(new RegExp(key));
      expect(() => configuration({ ...entry, options: { ...entry.options, [key]: 1 } }))
        .toThrow(new RegExp(key));
      expect(configuration({ ...entry, options: { ...entry.options, [key]: true } })[key]).toBe(true);
      expect(configuration({ ...entry, options: { ...entry.options, [key]: false } })[key]).toBe(false);
    }
  });

  it('parses and validates all non-negative numeric Robin timeout options in configuration', () => {
    const numericKeys = [
      'robinFirstProgressTimeoutMs',
      'robinCompletedGraceMs',
      'robinTextIdleTimeoutMs',
      'robinOpenToolIdleTimeoutMs',
      'robinToolIdleTimeoutMs',
      'robinEndTurnIdleTimeoutMs',
      'robinTransientRetryDelayMs',
    ] as const;

    const defaults = configuration(entry);
    for (const key of numericKeys) {
      expect(defaults[key]).toBeUndefined();
      expect(configuration({ ...entry, options: { ...entry.options, [key]: 0 } })[key]).toBe(0);
      expect(configuration({ ...entry, options: { ...entry.options, [key]: 2_500 } })[key]).toBe(2_500);
      for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, '100']) {
        expect(() => configuration({ ...entry, options: { ...entry.options, [key]: bad } }))
          .toThrow(/non-negative number/i);
      }
    }
  });

  it('disables all local idle cutoffs under pure strictModelRouting even if custom idle options are set', async () => {
    const transport = upstream([{ text: 'Hello', ...neonHigh, completed: true }]);
    const strictClient = new GatewayClient({
      ...configuration({
        ...entry,
        options: {
          ...entry.options,
          robinTextIdleTimeoutMs: 500,
          robinOpenToolIdleTimeoutMs: 500,
          robinToolIdleTimeoutMs: 500,
          robinEndTurnIdleTimeoutMs: 500,
        },
      }),
      generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
      auth: { accessToken: async () => 'test' },
    });
    await collect(strictClient.stream(request), []);
    expect(transport.mock.calls[0][0]).toMatchObject({
      textIdleTimeoutMs: 0,
      openToolIdleTimeoutMs: 0,
      toolIdleTimeoutMs: 0,
      endTurnIdleTimeoutMs: 0,
    });
  });

  it.each([
    ['resolved mode with name', [{ resolvedModeCategory: 3, modelVersion:'Used Neon model' }]],
    ['explicit Neon attribution', [{ modelVersion: 'Used 4 Neon model' }]],
    ['Neon High as observed in production', [{ modelVersion: 'Used 4 Neon High model', resolvedModeCategory: 3, resolvedThinkingLevel: 2 }]],
    ['Neon Medium as observed in production', [{ modelVersion: 'Used 4 Neon Medium model', resolvedModeCategory: 3, resolvedThinkingLevel: 4 }]],
    ['same-mode thinking clamp', [{ downgradeReason: 8 }, { modelVersion:'Used Neon model', resolvedModeCategory: 3, resolvedThinkingLevel: 1 }]],
  ] as const)('returns the complete response once with %s', async (_label, signals) => {
    upstream([{ text: 'Hello' }, ...signals, { text: 'Hello world', completed: true }]);
    const chunks: GeminiChunk[] = [];
    await collect(client().stream(request), chunks);
    const parts = chunks.flatMap(chunk => chunk.candidates?.[0]?.content?.parts ?? []);
    expect(parts.map(part => part.text ?? '').join('')).toBe('Hello world');
    expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe('STOP');
  });

  it.each([
    ['together', [legacyLabel, { text: 'Reply', ...neonHigh, completed: true }]],
    ['in separate frames', [legacyLabel, { text: 'Reply', resolvedModeCategory: 3 }, { modelVersion: 'Used 4 Neon High model', completed: true }]],
    ['after Legacy reports mode 3', [{ ...legacyLabel, resolvedModeCategory: 3 }, { text: 'Reply', ...neonHigh, completed: true }]],
    ['after repeated Legacy between Neon frames', [neonHigh, { text: 'Reply', ...legacyLabel, resolvedModeCategory: 3 },
      legacyLabel, { ...neonHigh, completed: true }]],
  ] as const)('accepts provisional Legacy when terminal Neon identity and mode arrive %s', async (_label, frames) => {
    const transport = upstream([...frames]);
    const chunks: GeminiChunk[] = [];
    const attempts: GatewayAttempt[] = [];
    await collect(client(['first', 'second']).stream(request, { onAttempt: attempt => attempts.push(attempt) }), chunks);
    const parts = chunks.flatMap(chunk => chunk.candidates?.[0]?.content?.parts ?? []);
    expect(parts).toEqual([{ text: 'Reply' }]);
    // Cortico initializes response.model from the first metadata chunk once.
    expect(chunks[0]?.modelVersion).toBe('Used 4 Neon High model');
    expect(Boolean(attempts[0]?.robinRouting?.legacyAfterOtherLabel)).toBe(_label === 'after repeated Legacy between Neon frames');
    expect(chunks.some(chunk => chunk.modelVersion === 'Used Legacy model')).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([expect.objectContaining({
      completed: true,
      robinRouting: expect.objectContaining({
        resolvedModeCategory: 3, attribution: 'Used 4 Neon High model', verification: 'confirmed', provisionalLegacyLabel: true,
      }),
    })]);
  });

  it.each([
    ['mode without attribution', [{ resolvedModeCategory: 3 }]],
    ['fallback on the last candidate', [{ resolvedModeCategory: 3, fallback: 1 }]],
    ['late conflicting mode', [{ resolvedModeCategory: 3 }, { resolvedModeCategory: 6 }]],
    ['conflicting mode overwritten by a later frame', [{ resolvedModeCategory: 6 }, { resolvedModeCategory: 3 }]],
    ['late conflicting attribution', [{ resolvedModeCategory: 3 }, { modelVersion: 'Used 3.1 Pro model' }]],
    ['observed Hydrogen downgrade', [{ resolvedModeCategory: 1, downgradeReason: 5, modelVersion: 'Used 4 Hydrogen High model' }]],
    ['observed auto downgrade', [{ resolvedModeCategory: 6, downgradeReason: 6, modelVersion: 'Used auto model selection' }]],
    ['Auto without fallback or downgrade reason', [{ resolvedModeCategory: 6, resolvedThinkingLevel: 1, modelVersion: 'Used auto model selection' }]],
    ['observed legacy downgrade', [{ resolvedModeCategory: 6, downgradeReason: 6, modelVersion: 'Used Legacy model' }]],
    ['explicit legacy attribution despite a matching mode', [{ ...legacyLabel, resolvedModeCategory: 3 }]],
    ['only Legacy attribution through completion', [legacyLabel]],
    ['last label switches from Neon to Legacy in mode 3', [neonHigh, legacyLabel]],
    ['a provisional Legacy header then hard mode 6 followed by Neon', [legacyLabel, { resolvedModeCategory: 6 }, neonHigh]],
    ['fallback accompanying temporary Legacy', [neonHigh, { ...legacyLabel, fallback: 1 }, { ...neonHigh, fallback: 0 }]],
    ['explicit downgrade accompanying temporary Legacy', [neonHigh, { ...legacyLabel, downgradeReason: 5 }, { ...neonHigh, downgradeReason: 0 }]],
    ['explicit other model between temporary Legacy and terminal Neon', [legacyLabel, { modelVersion: 'Used 4 Hydrogen High model' }, legacyLabel, neonHigh]],
    ['missing route', []],
    ['unrecognized attribution alone', [{ modelVersion: 'unspecified backend' }]],
  ] as const)('publishes zero chunks for %s', async (_label, signals) => {
    upstream([
      { text: 'Reply', thought: 'Checking', responseId: 'r1' },
      { text: 'Reply<tool_call>{"name":"reply","args":{}}</tool_call>' },
      ...signals,
      { completed: true },
    ]);
    const chunks: GeminiChunk[] = [];
    await expect(collect(client().stream(request), chunks)).rejects.toThrow();
    expect(chunks).toEqual([]);
  });

  it('keeps isolated Legacy unconfirmed when the stream ends before upstream completion', async () => {
    upstream([{ text: 'Reply', ...neonHigh }, { ...legacyLabel, resolvedModeCategory: 3 }],
      { sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: true });
    const attempts: GatewayAttempt[] = [];
    const chunks: GeminiChunk[] = [];
    await expect(collect(client().stream(request, { onAttempt: attempt => attempts.push(attempt) }), chunks))
      .rejects.toMatchObject({ status: 504 });
    expect(chunks).toEqual([]);
    expect(attempts).toEqual([expect.objectContaining({
      robinRouting: expect.objectContaining({ verification: 'unconfirmed', provisionalLegacyLabel: true }),
    })]);
  });

  it('checks late routing after a spurious transcript following a tool call', async () => {
    const tool = '<tool_call>{"name":"reply","args":{}}</tool_call>';
    upstream([
      { text: tool, resolvedModeCategory: 3 },
      { text: tool + '\n[User 0002]\nAnother turn' },
      { resolvedModeCategory: 6, completed: true },
    ]);
    const chunks: GeminiChunk[] = [];
    await expect(collect(client().stream(request), chunks)).rejects.toThrow();
    expect(chunks).toEqual([]);
  });

  it('does not publish a tool call on early mode evidence when the transport closes on its own idle timer', async () => {
    upstream(
      [{ resolvedModeCategory: 3, text: '<tool_call>{"name":"reply","args":{}}</tool_call>' }],
      { sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: true },
    );
    const chunks: GeminiChunk[] = [];
    const attempts: GatewayAttempt[] = [];
    await expect(collect(client().stream(request, { onAttempt: attempt => attempts.push(attempt) }), chunks)).rejects.toThrow();
    expect(chunks).toEqual([]);
    expect(attempts).toMatchObject([{ completed: false, robinRouting: { verification: 'unconfirmed' } }]);
  });

  it('waits for a late upstream completion after a closed tool call on a real HTTP/2 stream', async () => {
    const server = http2.createServer();
    const call = '<tool_call>{"name":"reply","args":{"message":"OK"}}</tool_call>';
    const makeFrame = (fields: Buffer[]) =>
      robin.frameGrpcMessage(robin.lengthDelimited(1003, robin.lengthDelimited(1, Buffer.concat(fields))));
    let completedByServer = false;
    server.on('stream', stream => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        const model = robin.lengthDelimited(2, robin.stringField(1, call));
        stream.write(makeFrame([robin.lengthDelimited(1, model), robin.varintField(41, 3)]));
        setTimeout(() => {
          if (stream.closed || stream.destroyed) return;
          completedByServer = true;
          stream.end(makeFrame([robin.varintField(9, 1), robin.stringField(30, 'Used 4 Neon High model')]));
        }, 120);
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const gateway = new GatewayClient({
        baseUrl: `http://127.0.0.1:${port}`,
        protocol: 'robin',
        strictModelRouting: true,
        generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
        robinToolIdleTimeoutMs: 15,
        auth: { accessToken: async () => 'test' },
      });
      const chunks: GeminiChunk[] = [];
      for await (const chunk of gateway.stream(request)) {
        expect(completedByServer).toBe(true);
        chunks.push(chunk);
      }
      const parts = chunks.flatMap(chunk => chunk.candidates?.[0]?.content?.parts ?? []);
      expect(parts).toEqual([{ functionCall: { name: 'reply', args: { message: 'OK' } } }]);
      expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe('STOP');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('does not guess the default Pro route for an unknown fixed model', async () => {
    const transport = upstream([{ text: 'Hello', modelVersion: 'Used 4 Neon model', resolvedModeCategory: 3, completed: true }]);
    const chunks: GeminiChunk[] = [];
    await expect(collect(client().stream({ ...request, model: 'gemini-unlisted-test' }), chunks)).rejects.toThrow();
    expect(chunks).toEqual([]);
    expect(transport).not.toHaveBeenCalled();
  });
});

function encodeRobinFrame(opts: {
  resolvedThinkingLevel?: number;
  text?: string;
  thought?: string;
  responseId?: string;
  completed?: boolean;
  attribution?: string;
  resolvedModeCategory?: number;
}): Buffer {
  const modelParts: Buffer[] = [];
  if (opts.responseId) modelParts.push(robin.stringField(1, opts.responseId));
  if (opts.text !== undefined) modelParts.push(robin.lengthDelimited(2, robin.stringField(1, opts.text)));
  if (opts.thought !== undefined) modelParts.push(robin.lengthDelimited(12, robin.stringField(1, opts.thought)));
  const clientParts: Buffer[] = [robin.lengthDelimited(1, Buffer.concat(modelParts))];
  if (opts.completed !== undefined) clientParts.push(robin.varintField(9, opts.completed ? 1 : 0));
  if (opts.attribution) clientParts.push(robin.stringField(30, opts.attribution));
  if (opts.resolvedModeCategory !== undefined) clientParts.push(robin.varintField(41, opts.resolvedModeCategory));
  if (opts.resolvedThinkingLevel !== undefined) clientParts.push(robin.varintField(42, opts.resolvedThinkingLevel));
  return robin.frameGrpcMessage(robin.lengthDelimited(1003, lengthDelimitedBody(clientParts)));
}

function lengthDelimitedBody(parts: Buffer[]): Buffer {
  return robin.lengthDelimited(1, Buffer.concat(parts));
}

async function withHttp2Server(
  onStream: (
    stream: http2.ServerHttp2Stream,
    headers: http2.IncomingHttpHeaders,
    schedule: (fn: () => void, ms: number) => void,
  ) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const sessions: http2.ServerHttp2Session[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  const schedule = (fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms);
    timers.push(t);
  };
  const server = http2.createServer();
  server.on('session', session => sessions.push(session));
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    onStream(stream, headers, schedule);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    await run(`http://127.0.0.1:${port}`);
  } finally {
    for (const t of timers) clearTimeout(t);
    for (const s of sessions) {
      try { s.destroy(); } catch { /* ignore */ }
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('accepting routed Robin output', () => {
  const incomplete = { sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: false };
  const hydrogen = { resolvedModeCategory: 1, modelVersion: 'Used 4 Hydrogen High model', downgradeReason: 5 };
  function acceptingClient(extraOptions: Record<string, unknown> = {}) {
    return new GatewayClient({
      ...configuration({ ...entry, options: { ...entry.options, acceptRoutedOutput: true, ...extraOptions } }),
      generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
      auth: { accessToken: async () => 'test', selectAccounts: () => ['first', 'backup'], accessTokenFor: async () => 'test' },
    });
  }

  it('accepts a rerouted reply from its original account', async () => {
    const answer = 'Here is the result.';
    const transport = upstream([hydrogen, { text: answer, completed: true }]);
    const attempts: GatewayAttempt[] = [];
    const chunks: GeminiChunk[] = [];
    await collect(acceptingClient().stream(request, { onAttempt: a => attempts.push(a) }), chunks);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([{ text: answer }]);
    expect(attempts[0].robinRouting).toMatchObject({ verification: 'different', upstreamCompletion: true, resolvedModeCategory: 1 });
  });

  it('retains ordinary text and sealed tools across EOF without accepting a partial tool', async () => {
    upstream([{ text: 'Hello' }, { text: 'Hello<tool_call>{"name":"reply","args":{}}</tool_call><tool_call>{"name":"unfinished' }], incomplete);
    const attempts: GatewayAttempt[] = [];
    const chunks: GeminiChunk[] = [];
    await collect(acceptingClient().stream(request, { onAttempt: a => attempts.push(a) }), chunks);
    expect(chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([
      { text: 'Hello' }, { functionCall: { name: 'reply', args: {} } },
    ]);
    expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe('ROBIN_INCOMPLETE_STREAM');
    expect(attempts).toHaveLength(1);
    expect(attempts[0].robinRouting).toMatchObject({
      verification: 'unconfirmed', upstreamCompletion: false, streamEnd: 'eof', firstWireTextMs: expect.any(Number), lastWireTextMs: expect.any(Number),
    });
  });

  it.each([
    { raw: 'I am<tool_call>{"name":"unfinished', expected: 'I am' },
    { raw: 'I am<tool_c', expected: 'I am' },
    { raw: 'Comparison 1 <', expected: 'Comparison 1 <' },
    { raw: 'Prefix <t', expected: 'Prefix <t' },
  ])('retains held text or ordinary angle-bracket prose on EOF for $raw', async ({ raw, expected }) => {
    upstream([{ text: raw }], incomplete);
    const chunks: GeminiChunk[] = [];
    await collect(acceptingClient().stream(request), chunks);
    expect(chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join('')).toBe(expected);
    expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe('ROBIN_INCOMPLETE_STREAM');
  });

  it.each([
    { source: 'upstream' as const, streamEnd: 'upstream_deadline' },
    { source: 'local' as const, streamEnd: 'deadline' },
  ])('keeps a $source deadline incomplete even after a provisional completion frame', async ({ source, streamEnd }) => {
    upstream([{ ...neonHigh, text: 'Reply', completed: true }], { ...incomplete, sawCompleted: true, endedByDeadline: source });
    const attempts: GatewayAttempt[] = [];
    const chunks: GeminiChunk[] = [];
    await collect(acceptingClient().stream(request, { onAttempt: a => attempts.push(a) }), chunks);
    expect(attempts[0].robinRouting).toMatchObject({ streamEnd, upstreamCompletion: false });
    expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe('ROBIN_INCOMPLETE_STREAM');
  });

  it('keeps an eager text delta but never releases a tool when the attempt subsequently fails', async () => {
    const transport = vi.spyOn(robin, 'streamRobinGrpc').mockImplementation(async function* (options) {
      options.onStatus?.(200, 'failed');
      yield { ...neonHigh, text: 'Hello', completed: false };
      yield { text: 'Hello<tool_call>{"name":"reply","args":{}}</tool_call>', completed: false };
      throw new GatewayError(502, 'generation', { detail: 'truncated gRPC frame' });
    });
    const chunks: GeminiChunk[] = [];
    await expect(collect(acceptingClient().stream(request), chunks)).rejects.toThrow(/truncated/);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([{ text: 'Hello' }]);
  });

  it('applies converged tiered idle defaults with or without strictModelRouting, honors explicit overrides, and keeps observed Neon unconfirmed on EOF', async () => {
    const transport = upstream([{ ...neonHigh, text: 'Here is a partial sentence' }], incomplete);
    const attempts: GatewayAttempt[] = [];
    await collect(acceptingClient().stream(request, { onAttempt: a => attempts.push(a) }), []);
    expect(transport.mock.calls[0][0]).toMatchObject({
      endTurnIdleTimeoutMs: 3_000,
      toolIdleTimeoutMs: 15_000,
      openToolIdleTimeoutMs: 45_000,
      textIdleTimeoutMs: 0,
      keepPartialOnDeadline: true,
    });
    expect(attempts[0].robinRouting).toMatchObject({ attribution: neonHigh.modelVersion, verification: 'unconfirmed', streamEnd: 'eof' });

    // Without strictModelRouting, acceptRoutedOutput applies the same tiered defaults.
    await collect(acceptingClient({ strictModelRouting: false }).stream(request), []);
    expect(transport.mock.calls[1][0]).toMatchObject({
      endTurnIdleTimeoutMs: 3_000,
      toolIdleTimeoutMs: 15_000,
      openToolIdleTimeoutMs: 45_000,
      textIdleTimeoutMs: 0,
      keepPartialOnDeadline: true,
    });

    // Explicit configuration overrides take precedence over tiered defaults when acceptRoutedOutput is enabled.
    await collect(acceptingClient({
      robinEndTurnIdleTimeoutMs: 500,
      robinToolIdleTimeoutMs: 2_000,
      robinOpenToolIdleTimeoutMs: 8_000,
      robinTextIdleTimeoutMs: 12_000,
    }).stream(request), []);
    expect(transport.mock.calls[2][0]).toMatchObject({
      endTurnIdleTimeoutMs: 500,
      toolIdleTimeoutMs: 2_000,
      openToolIdleTimeoutMs: 8_000,
      textIdleTimeoutMs: 12_000,
      keepPartialOnDeadline: true,
    });
  });

  it.each(['local', 'upstream'] as const)('retains decoded frames at the %s deadline', async source => {
    await withHttp2Server((stream) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: source === 'upstream' });
        stream.write(encodeRobinFrame({ text: 'Already received' }));
        if (source === 'upstream') {
          stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '4' }));
          stream.end();
        }
      });
    }, async (baseUrl) => {
      let summary: robin.RobinGrpcStreamSummary | undefined;
      const frames = [];
      for await (const f of robin.streamRobinGrpc({
        baseUrl, headers: new Headers(), model: 'gemini-4-neon', userText: 'Hello',
        keepPartialOnDeadline: true, timeoutMs: 80, textIdleTimeoutMs: 0,
        onStreamSummary: value => { summary = value; },
      })) frames.push(f);
      expect(frames.map(f => f.text)).toEqual(['Already received']);
      expect(summary).toMatchObject({ sawCompleted: false, sawGrpcStatusOk: false, endedByDeadline: source });
    });
  });

  it('closes cleanly on endTurnIdleTimeoutMs over HTTP/2 when end_turn arrives without completed=1 or END_STREAM', async () => {
    await withHttp2Server((stream) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        stream.write(encodeRobinFrame({
          text: '<tool_call>{"name":"end_turn","args":{"message":"All done"}}</tool_call>',
          resolvedModeCategory: 3,
        }));
      });
    }, async (baseUrl) => {
      const gateway = new GatewayClient({
        ...configuration({
          ...entry,
          baseUrl,
          options: {
            ...entry.options,
            acceptRoutedOutput: true,
            robinEndTurnIdleTimeoutMs: 40,
            robinToolIdleTimeoutMs: 5_000,
          },
        }),
        generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
        auth: { accessToken: async () => 'test' },
      });
      const startedAt = Date.now();
      const attempts: GatewayAttempt[] = [];
      const chunks: GeminiChunk[] = [];
      await collect(gateway.stream({
        ...request,
        tools: [{ functionDeclarations: [{ name: 'end_turn', parameters: { type: 'object' } }] }],
      }, { onAttempt: a => attempts.push(a) }), chunks);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([
        { functionCall: { name: 'end_turn', args: { message: 'All done' } } },
      ]);
      expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe('ROBIN_INCOMPLETE_STREAM');
      expect(attempts).toHaveLength(1);
      expect(attempts[0].robinRouting).toMatchObject({
        streamEnd: 'idle',
        upstreamCompletion: false,
        verification: 'unconfirmed',
      });
    });
  });

  it('resets toolIdleTimeoutMs on consecutive multi-tool thinking and body progress over HTTP/2 before closing cleanly on idle', async () => {
    const tool1 = '<tool_call>{"name":"reply","args":{"step":1}}</tool_call>';
    const tool2Open = `${tool1}<tool_call>{"name":"end_turn",`;
    const tool2Closed = `${tool1}<tool_call>{"name":"end_turn","args":{"done":true}}</tool_call>`;

    await withHttp2Server((stream, _headers, schedule) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        stream.write(encodeRobinFrame({ text: tool1, thought: 'plan 1', resolvedModeCategory: 3 }));
        // Thought update at 40ms resets toolIdleTimeoutMs (75ms) past 85ms.
        schedule(() => {
          if (!stream.closed && !stream.destroyed) {
            stream.write(encodeRobinFrame({ text: tool1, thought: 'plan 1 -> plan 2' }));
          }
        }, 40);
        // Open tool 2 starts at 85ms (> 75ms from start) and switches to openToolIdleTimeoutMs (250ms).
        schedule(() => {
          if (!stream.closed && !stream.destroyed) {
            stream.write(encodeRobinFrame({ text: tool2Open, thought: 'plan 1 -> plan 2' }));
          }
        }, 85);
        // Tool 2 closes at 115ms without completed=1 or END_STREAM, then closes on endTurnIdleTimeoutMs (35ms).
        schedule(() => {
          if (!stream.closed && !stream.destroyed) {
            stream.write(encodeRobinFrame({ text: tool2Closed, thought: 'plan 1 -> plan 2' }));
          }
        }, 115);
      });
    }, async (baseUrl) => {
      const gateway = new GatewayClient({
        ...configuration({
          ...entry,
          baseUrl,
          options: {
            ...entry.options,
            acceptRoutedOutput: true,
            robinToolIdleTimeoutMs: 75,
            robinEndTurnIdleTimeoutMs: 35,
            robinOpenToolIdleTimeoutMs: 250,
          },
        }),
        generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
        auth: { accessToken: async () => 'test' },
      });
      const attempts: GatewayAttempt[] = [];
      const chunks: GeminiChunk[] = [];
      await collect(gateway.stream({
        ...request,
        tools: [{
          functionDeclarations: [
            { name: 'reply', parameters: { type: 'object' } },
            { name: 'end_turn', parameters: { type: 'object' } },
          ],
        }],
      }, { onAttempt: a => attempts.push(a) }), chunks);
      const nonThoughtParts = chunks
        .flatMap(c => c.candidates?.[0]?.content?.parts ?? [])
        .filter(p => !p.thought);
      expect(nonThoughtParts).toEqual([
        { functionCall: { name: 'reply', args: { step: 1 } } },
        { functionCall: { name: 'end_turn', args: { done: true } } },
      ]);
      expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe('ROBIN_INCOMPLETE_STREAM');
      expect(attempts[0].robinRouting).toMatchObject({
        streamEnd: 'idle',
        upstreamCompletion: false,
        verification: 'unconfirmed',
      });
    });
  });

  it('closes stalled unclosed <tool_call> on openToolIdleTimeoutMs over HTTP/2 without executing partial markup across 504, backup failover, and retained text', async () => {
    let mode: 'single-no-text' | 'failover-no-text' | 'prefix-text' = 'single-no-text';
    await withHttp2Server((stream, headers) => {
      const token = String(headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        if (mode === 'failover-no-text' && token === 'B') {
          stream.end(encodeRobinFrame({
            text: '<tool_call>{"name":"reply","args":{"from":"B"}}</tool_call>',
            attribution: 'Used 4 Neon High model',
            resolvedModeCategory: 3,
            completed: true,
          }));
          return;
        }
        const prefix = mode === 'prefix-text' ? 'Visible prefix' : '';
        stream.write(encodeRobinFrame({
          text: `${prefix}<tool_call>{"name":"unfinished`,
          resolvedModeCategory: 3,
        }));
      });
    }, async (baseUrl) => {
      const makeGateway = (accounts: string[]) => new GatewayClient({
        ...configuration({
          ...entry,
          baseUrl,
          options: {
            ...entry.options,
            acceptRoutedOutput: true,
            robinOpenToolIdleTimeoutMs: 40,
            robinTransientRetryDelayMs: 0,
          },
        }),
        generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
        auth: {
          accessToken: async () => accounts[0],
          selectAccounts: () => accounts,
          accessTokenFor: async id => id,
        },
      });

      // 1. Single account without prior visible text -> throws 504 and never emits partial tool markup.
      mode = 'single-no-text';
      const singleChunks: GeminiChunk[] = [];
      await expect(collect(makeGateway(['A']).stream(request), singleChunks)).rejects.toMatchObject({
        status: 504,
        message: expect.stringContaining('mid-<tool_call>'),
      });
      expect(singleChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([]);

      // 2. Multi-account without prior visible text -> fails over to backup B and delivers only B's sealed tool call.
      mode = 'failover-no-text';
      const failoverChunks: GeminiChunk[] = [];
      await collect(makeGateway(['A', 'B']).stream(request), failoverChunks);
      expect(failoverChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([
        { functionCall: { name: 'reply', args: { from: 'B' } } },
      ]);

      // 3. Prior visible text before stalled unclosed <tool_call> -> retains prior visible text as ROBIN_INCOMPLETE_STREAM.
      mode = 'prefix-text';
      const attempts: GatewayAttempt[] = [];
      const prefixChunks: GeminiChunk[] = [];
      await collect(makeGateway(['A', 'B']).stream(request, { onAttempt: a => attempts.push(a) }), prefixChunks);
      expect(prefixChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([
        { text: 'Visible prefix' },
      ]);
      expect(prefixChunks.at(-1)?.candidates?.[0]?.finishReason).toBe('ROBIN_INCOMPLETE_STREAM');
      expect(attempts).toHaveLength(1);
      expect(attempts[0].robinRouting).toMatchObject({
        streamEnd: 'idle',
        upstreamCompletion: false,
      });
    });
  });

  it('does not cut plain text early during a pause when textIdleTimeoutMs defaults to 0 over HTTP/2', async () => {
    let mode: 'delayed-tool' | 'plain-eof' = 'delayed-tool';
    await withHttp2Server((stream, _headers, schedule) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        if (mode === 'delayed-tool') {
          stream.write(encodeRobinFrame({ text: 'Checking first.', resolvedModeCategory: 3 }));
          // Pause 90ms (> 35ms tool/endTurn idle timers), proving plain text is not cut early.
          schedule(() => {
            if (!stream.closed && !stream.destroyed) {
              stream.write(encodeRobinFrame({
                text: 'Checking first.<tool_call>{"name":"end_turn","args":{"ok":true}}</tool_call>',
                resolvedModeCategory: 3,
              }));
            }
          }, 90);
          return;
        }
        stream.write(encodeRobinFrame({ text: 'Plain start', resolvedModeCategory: 3 }));
        schedule(() => {
          if (!stream.closed && !stream.destroyed) {
            stream.end(encodeRobinFrame({ text: 'Plain start and finish', resolvedModeCategory: 3 }));
          }
        }, 90);
      });
    }, async (baseUrl) => {
      const gateway = new GatewayClient({
        ...configuration({
          ...entry,
          baseUrl,
          options: {
            ...entry.options,
            acceptRoutedOutput: true,
            robinEndTurnIdleTimeoutMs: 35,
            robinToolIdleTimeoutMs: 35,
            robinOpenToolIdleTimeoutMs: 35,
          },
        }),
        generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
        auth: { accessToken: async () => 'test' },
      });

      const delayedAttempts: GatewayAttempt[] = [];
      const delayedChunks: GeminiChunk[] = [];
      await collect(gateway.stream({
        ...request,
        tools: [{ functionDeclarations: [{ name: 'end_turn', parameters: { type: 'object' } }] }],
      }, { onAttempt: a => delayedAttempts.push(a) }), delayedChunks);
      expect(delayedChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? [])).toEqual([
        { text: 'Checking first.' },
        { functionCall: { name: 'end_turn', args: { ok: true } } },
      ]);
      expect(delayedChunks.at(-1)?.candidates?.[0]?.finishReason).toBe('ROBIN_INCOMPLETE_STREAM');
      expect(delayedAttempts[0].robinRouting).toMatchObject({
        streamEnd: 'idle',
        upstreamCompletion: false,
        verification: 'unconfirmed',
      });

      mode = 'plain-eof';
      const eofAttempts: GatewayAttempt[] = [];
      const eofChunks: GeminiChunk[] = [];
      await collect(gateway.stream(request, { onAttempt: a => eofAttempts.push(a) }), eofChunks);
      expect(eofChunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join('')).toBe('Plain start and finish');
      expect(eofChunks.at(-1)?.candidates?.[0]?.finishReason).toBe('ROBIN_INCOMPLETE_STREAM');
      expect(eofAttempts[0].robinRouting).toMatchObject({
        streamEnd: 'eof',
        upstreamCompletion: false,
        verification: 'unconfirmed',
      });
    });
  });
});

describe('notifying before delivery and rescheduling afterwards', () => {
  function notifying(when: string[]) {
    return new GatewayClient({
      ...configuration(entry), acceptRoutedOutput: true, generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
      auth: { accessToken: async () => 'test', selectAccounts: () => ['A', 'B'], accessTokenFor: async () => 'test' },
      onRobinRouteChange: (obs, id) => when.push('notice ' + id + ' ' + obs.resolvedModeCategory),
      onAcceptedRobinOutput: (_model, id, changed) => when.push('delivered ' + id + ' ' + changed),
    });
  }

  it('notifies once during the stream and defers the scheduling change until after the complete buffered call is returned', async () => {
    const changed = { resolvedModeCategory: 1, modelVersion: 'Used 4 Hydrogen High model' };
    const when: string[] = [];
    const transport = upstream([legacyLabel, neonHigh, changed, changed, { ...neonHigh, text: '<tool_call>{"name":"reply","args":{}}</tool_call>', completed: true }]);
    const attempts: GatewayAttempt[] = [];
    for await (const c of notifying(when).stream(request, { onAttempt: a => attempts.push(a) })) {
      if (c.candidates?.[0]?.content?.parts.some(p => p.functionCall)) when.push('received ' + c.modelVersion);
    }
    expect(when).toEqual(['notice A 1', 'received Used 4 Neon High model', 'delivered A true']);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(attempts[0].robinRouting).toMatchObject({
      verification: 'confirmed',
      attribution: neonHigh.modelVersion,
      detectedChange: { resolvedModeCategory: 1, attribution: changed.modelVersion },
    });
  });

  it('accepts Hydrogen routed to Carbon once and records the reported model', async () => {
    const carbon = { resolvedModeCategory: 8, modelVersion: 'Used 4 Carbon High model' };
    const transport = upstream([{ ...carbon, text: 'Hello' }, { ...carbon, text: 'Hello world', completed: true }]);
    const when: string[] = [];
    const chunks: GeminiChunk[] = [];
    const attempts: GatewayAttempt[] = [];
    await collect(notifying(when).stream({ ...request, model: 'gemini-4-hydrogen' }, { onAttempt: a => attempts.push(a) }), chunks);
    expect(when).toEqual(['notice A 8', 'delivered A true']);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(chunks.flatMap(c => c.candidates?.[0]?.content?.parts.map(p => p.text) ?? []).join('')).toBe('Hello world');
    expect(attempts[0].robinRouting).toMatchObject({
      verification: 'different', attribution: carbon.modelVersion, upstreamCompletion: true,
    });
  });

  it('keeps transient Legacy and thinking-only clamps out of change notifications and account preferences', async () => {
    upstream([legacyLabel, { downgradeReason: 8 }, neonHigh, legacyLabel, { ...neonHigh, text: 'Reply', completed: true }]);
    const when: string[] = [];
    await collect(notifying(when).stream(request), []);
    expect(when).toEqual(['delivered A false']);
  });
});
