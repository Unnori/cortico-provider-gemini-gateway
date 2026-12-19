import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayControl } from '../src/control.ts';
import provider from '../src/index.ts';
import { OAUTH_ACCOUNTS_FILE, type DesktopOAuthConfig } from '../src/oauth.ts';
import type { QuotaSnapshot } from '../src/quota.ts';

const TEST_OAUTH_CFG: DesktopOAuthConfig = {
  clientId: 'perf-test-client',
  scopes: ['https://www.googleapis.com/auth/userinfo.email'],
  authEndpoint: 'http://127.0.0.1/auth',
  tokenEndpoint: 'http://127.0.0.1/token',
  redirectPath: '',
};

function profileHash(cfg: DesktopOAuthConfig): string {
  return createHash('sha256').update(JSON.stringify([
    cfg.clientId, new URL(cfg.authEndpoint).href, new URL(cfg.tokenEndpoint).href, [...cfg.scopes].sort(),
  ])).digest('hex');
}

class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]): void {
    for (const raw of tokens) for (const t of raw.split(/\s+/)) if (t) this.set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const raw of tokens) for (const t of raw.split(/\s+/)) if (t) this.set.delete(t);
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === true) { this.set.add(token); return true; }
    if (force === false) { this.set.delete(token); return false; }
    if (this.set.has(token)) { this.set.delete(token); return false; }
    this.set.add(token); return true;
  }
  contains(token: string): boolean { return this.set.has(token); }
  toString(): string { return [...this.set].join(' '); }
}

class FakeEl {
  prepend(node:FakeEl){this.children.unshift(node);}
  readonly tagName: string;
  readonly classList = new FakeClassList();
  readonly children: FakeEl[] = [];
  readonly attrs = new Map<string, string>();
  readonly style: Record<string, string> = {};
  hidden = false;
  disabled = false;
  checked = false;
  value = '';
  type = '';
  title = '';
  placeholder = '';
  readOnly = false;
  rows = 0;
  private _text = '';

  constructor(tag: string, cls = '') {
    this.tagName = tag.toLowerCase();
    if (cls) this.classList.add(cls);
  }

  get className(): string { return this.classList.toString(); }
  set className(v: string) {
    for (const c of this.className.split(/\s+/).filter(Boolean)) this.classList.remove(c);
    this.classList.add(v);
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map(c => c.textContent).join('');
  }
  set textContent(v: string) {
    this.children.length = 0;
    this._text = v;
  }

  setAttribute(k: string, v: string): void {
    if (k === 'class') this.className = v;
    else this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    if (k === 'class') return this.className || null;
    return this.attrs.get(k) ?? null;
  }
  append(...nodes: Array<FakeEl | string>): void {
    for (const n of nodes) {
      if (typeof n === 'string') this._text += n;
      else this.children.push(n);
    }
  }
  appendChild(node: FakeEl): FakeEl {
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes: Array<FakeEl | string>): void {
    this.children.length = 0;
    this._text = '';
    this.append(...nodes);
  }
  addEventListener(): void {}
  closest(): FakeEl | null { return null; }
  querySelector(): FakeEl | null { return null; }
  findAll(predicate: (el: FakeEl) => boolean): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (node: FakeEl) => {
      for (const child of node.children) {
        if (predicate(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function createMockUi() {
  return {
    h: (tag: string, cls?: string, text?: string) => {
      const el = new FakeEl(tag, cls ?? '');
      if (text !== undefined) el.textContent = text;
      return el;
    },
    rowbar: () => new FakeEl('div', 'rowbar'),
    msgline: () => new FakeEl('div', 'msgline'),
    pill: (text: string, cls = '') => {
      const el = new FakeEl('span', `pill ${cls}`.trim());
      el.textContent = text;
      return el;
    },
    button: (label: string) => {
      const el = new FakeEl('button');
      el.textContent = label;
      return el;
    },
    copyButton: (_getText: () => string, opts?: { label?: string }) => {
      const el = new FakeEl('button');
      el.textContent = opts?.label ?? 'Copy';
      return el;
    },
    input: (opts?: { placeholder?: string; cls?: string }) => {
      const el = new FakeEl('input', opts?.cls ?? '');
      if (opts?.placeholder) el.placeholder = opts.placeholder;
      return el;
    },
    textarea: (opts?: { rows?: number; cls?: string }) => {
      const el = new FakeEl('textarea', opts?.cls ?? '');
      if (opts?.rows) el.rows = opts.rows;
      return el;
    },
    select: (opts?: { options?: Array<{ value: string; label: string }> }) => {
      const el = new FakeEl('select');
      for (const opt of opts?.options ?? []) {
        const o = new FakeEl('option');
        o.value = opt.value;
        o.textContent = opt.label;
        el.append(o);
      }
      return el;
    },
    checkbox: (label: string) => {
      const el = new FakeEl('label');
      const input = new FakeEl('input');
      input.type = 'checkbox';
      el.append(input, label);
      return Object.assign(el, {
        input,
        get checked() { return input.checked; },
        setChecked: (v: boolean) => { input.checked = v; },
      });
    },
    field: (label: string, control: FakeEl) => {
      const el = new FakeEl('label', 'field');
      el.append(label, control);
      return el;
    },
    section: (title: string) => {
      const el = new FakeEl('div', 'section');
      el.textContent = title;
      return el;
    },
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('WebUI non-blocking mount, converged polling, cached quota, and process ModelCatalog cache', () => {
  it('mounts quotaPanel without awaiting remote query, paints cached snapshot immediately, and updates when live query settles', async () => {
    const fakeDoc = {
      hidden: false,
      createElementNS: (_ns: string, tag: string) => new FakeEl(tag),
      createElement: (tag: string) => new FakeEl(tag),
      addEventListener: vi.fn(),
    };
    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', { addEventListener: vi.fn() });

    const clientUrl = new URL('../src/webui/client.ts', import.meta.url).href;
    const bundle = (await import(clientUrl)).default as {
      panels: Record<string, { mount: (ctx: unknown) => Promise<void> }>;
    };

    let resolveLiveQuery!: (snap: QuotaSnapshot) => void;
    const cachedSnap: QuotaSnapshot = {
      supported: true,
      plan: 'Pro',
      fetchedAt: '2026-12-09T01:00:00.000Z',
      windows: [
        { id: 'fiveHour', poolType: 'GXU_FIVE_HOURLY', usedPercent: 20, remainingPercent: 80, exactUsedPercent: 20 },
      ],
      quotaBarMode: 'remaining',
      emailsMasked: true,
      accountRouting: 'failover',
      totalAccounts: 1,
      accountOptions: [{ id: 'acct_A', email: 'a***@example.com', isPrimary: true }],
      accounts: [{
        accountId: 'acct_A',
        email: 'a***@example.com',
        isPrimary: true,
        plan: 'Pro',
        windows: [
          { id: 'fiveHour', poolType: 'GXU_FIVE_HOURLY', usedPercent: 20, remainingPercent: 80, exactUsedPercent: 20 },
        ],
        fetchedAt: '2026-12-09T01:00:00.000Z',
      }],
    };
    const liveSnap: QuotaSnapshot = {
      ...cachedSnap,
      fetchedAt: '2026-12-09T01:40:00.000Z',
      windows: [
        { id: 'fiveHour', poolType: 'GXU_FIVE_HOURLY', usedPercent: 35, remainingPercent: 65, exactUsedPercent: 35 },
      ],
      accounts: [{
        ...cachedSnap.accounts![0],
        windows: [
          { id: 'fiveHour', poolType: 'GXU_FIVE_HOURLY', usedPercent: 35, remainingPercent: 65, exactUsedPercent: 35 },
        ],
        fetchedAt: '2026-12-09T01:40:00.000Z',
      }],
    };

    let currentCachedSnap: QuotaSnapshot = cachedSnap;
    const invoke = vi.fn((method: string) => {
      if (method === 'routes-state') {
        return Promise.resolve({
          protocol: 'robin',
          isOfficialGemini: false,
          generationEndpoint: '',
          uploadEndpoint: '',
          deleteEndpoint: '',
          conversationHeader: '',
          quotaEndpoint: '',
        });
      }
      if (method === 'cached-quota') return Promise.resolve(currentCachedSnap);
      if (method === 'quota-history') {
        return Promise.resolve({
          enabled: false,
          period: 'fiveHour',
          accountId: 'all',
          windowIndex: 0,
          totalWindows: 0,
          windowStartMs: 0,
          windowEndMs: 1,
          nowMs: 1,
          hasOlder: false,
          hasNewer: false,
          hasAnyData: false,
          totalRecords: 0,
          series: [],
          resetMarkers: [],
          periodBuckets: [],
          hourlyBuckets: [],
          summary: { totalConsumedPct: 0, totalTurns: 0, continuedTurns: 0, coldTurns: 0, fallbackColdTurns: 0, resetCount: 0 },
        });
      }
      if (method === 'query') {
        return new Promise<QuotaSnapshot>(resolve => {
          resolveLiveQuery = resolve;
        });
      }
      return Promise.reject(new Error(`Unexpected method ${method}`));
    });

    const controller = new AbortController();
    const root = new FakeEl('div');
    const intervals: Array<{ fn: () => void; ms: number }> = [];

    // Must return immediately even though live 'query' is still pending!
    await bundle.panels.quota.mount({
      language: 'zh',
      root,
      signal: controller.signal,
      scope: { instance: 'robin-main' },
      ui: createMockUi(),
      invoke,
      interval: (fn: () => void, ms: number) => {
        intervals.push({ fn, ms });
        return { dispose: () => {} };
      },
    });

    await new Promise(resolve => setTimeout(resolve, 15));

    // Cached snapshot rendered immediately while live query is still unresolved!
    expect(invoke).toHaveBeenCalledWith('cached-quota', [{ name: 'robin-main', accountId: 'all' }]);
    expect(invoke).toHaveBeenCalledWith('query', [{ name: 'robin-main', accountId: 'all' }]);
    expect(root.textContent).toContain('剩余 80%');
    expect(root.textContent).toContain('已显示缓存');

    // Live query resolves -> cards update to 65% remaining and clear cached label.
    resolveLiveQuery(liveSnap);
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(root.textContent).toContain('剩余 65%');
    expect(root.textContent).not.toContain('已显示缓存');

    // 5s local cache sync picks up backend post-turn auto-refresh automatically without extra upstream 'query' RPC!
    const syncInterval = intervals.find(i => i.ms === 5_000);
    expect(syncInterval).toBeTruthy();
    const postTurnSnap: QuotaSnapshot = {
      ...liveSnap,
      fetchedAt: '2026-12-09T01:45:00.000Z',
      windows: [{ id: 'fiveHour', poolType: 'GXU_FIVE_HOURLY', usedPercent: 42, remainingPercent: 58, exactUsedPercent: 42 }],
      accounts: [{
        ...liveSnap.accounts![0],
        windows: [{ id: 'fiveHour', poolType: 'GXU_FIVE_HOURLY', usedPercent: 42, remainingPercent: 58, exactUsedPercent: 42 }],
        fetchedAt: '2026-12-09T01:45:00.000Z',
      }],
    };
    currentCachedSnap = postTurnSnap;
    syncInterval!.fn();
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(root.textContent).toContain('剩余 58%');
    expect(invoke.mock.calls.filter(c => c[0] === 'query')).toHaveLength(1);

    controller.abort();
  });

  it('mounts authPanel and gatewayPanel without blocking and polls auth status only while state.pending === true', async () => {
    const fakeDoc = {
      hidden: false,
      createElementNS: (_ns: string, tag: string) => new FakeEl(tag),
      createElement: (tag: string) => new FakeEl(tag),
      addEventListener: vi.fn(),
    };
    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', { addEventListener: vi.fn() });

    const clientUrl = new URL('../src/webui/client.ts', import.meta.url).href;
    const bundle = (await import(clientUrl)).default as {
      panels: Record<string, { mount: (ctx: unknown) => Promise<void> }>;
    };

    // 1. authPanel: zero-blocking mount + 2s interval skipped when pending === false, active when pending === true.
    let pendingState = false;
    let resolveFirstAuth!: (val: unknown) => void;
    const makeAuthStatus = (pending: boolean) => ({
      saved: true,
      protocol: 'robin',
      authMode: 'oauth',
      authEnabled: true,
      configured: true,
      signedIn: true,
      pending,
      accounts: [{ id: 'acct_A', email: 'a***@example.com', isPrimary: true }],
      emailsMasked: true,
      quotaBarMode: 'remaining',
      accountRouting: 'failover',
      oauthDir: '/tmp/oauth',
      apiKey: { configured: false, source: 'none' },
    });

    const authInvoke = vi.fn((method: string) => {
      if (method === 'status') {
        if (authInvoke.mock.calls.length === 1) {
          return new Promise(resolve => {
            resolveFirstAuth = resolve;
          });
        }
        return Promise.resolve(makeAuthStatus(pendingState));
      }
      return Promise.resolve('');
    });

    const authCtrl = new AbortController();
    const authIntervals: Array<{ fn: () => void; ms: number }> = [];
    await bundle.panels.auth.mount({
      language: 'zh',
      root: new FakeEl('div'),
      signal: authCtrl.signal,
      scope: { instance: 'robin-main' },
      ui: createMockUi(),
      invoke: authInvoke,
      refresh: vi.fn(async () => {}),
      interval: (fn: () => void, ms: number) => {
        authIntervals.push({ fn, ms });
        return { dispose: () => {} };
      },
    });

    // Returned immediately while first status RPC is still pending!
    expect(authInvoke).toHaveBeenCalledTimes(1);
    expect(authIntervals).toHaveLength(1);
    expect(authIntervals[0].ms).toBe(2000);

    resolveFirstAuth(makeAuthStatus(false));
    await new Promise(resolve => setTimeout(resolve, 10));

    // Idle state (pending === false): firing the 2s interval triggers ZERO extra status RPCs!
    authIntervals[0].fn();
    authIntervals[0].fn();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(authInvoke).toHaveBeenCalledTimes(1);

    // Pending OAuth callback (pending === true): interval polls status as expected!
    pendingState = true;
    // Simulate state.pending turning true via window focus/refresh transition.
    const authCtrl2 = new AbortController();
    const pendingIntervals: Array<{ fn: () => void; ms: number }> = [];
    const pendingInvoke = vi.fn(() => Promise.resolve(makeAuthStatus(true)));
    await bundle.panels.auth.mount({
      language: 'zh',
      root: new FakeEl('div'),
      signal: authCtrl2.signal,
      scope: { instance: 'robin-main' },
      ui: createMockUi(),
      invoke: pendingInvoke,
      refresh: vi.fn(async () => {}),
      interval: (fn: () => void, ms: number) => {
        pendingIntervals.push({ fn, ms });
        return { dispose: () => {} };
      },
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(pendingInvoke).toHaveBeenCalledTimes(1);
    pendingIntervals[0].fn();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(pendingInvoke).toHaveBeenCalledTimes(2);

    // 2. gatewayPanel: mount() returns immediately before 'state' resolves.
    let resolveGatewayState!: (val: unknown) => void;
    const gwInvoke = vi.fn(() => new Promise(resolve => { resolveGatewayState = resolve; }));
    const gwCtrl = new AbortController();
    await bundle.panels.gateway.mount({
      language: 'zh',
      root: new FakeEl('div'),
      signal: gwCtrl.signal,
      scope: { instance: 'robin-main' },
      ui: createMockUi(),
      invoke: gwInvoke,
    });
    expect(gwInvoke).toHaveBeenCalledTimes(1);
    resolveGatewayState({
      protocol: 'robin',
      isOfficialGemini: false,
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      authMode: 'oauth',
      authEnabled: true,
      temporaryChat: true,
      maxConcurrency: 1,
      robinStatefulSession: false,
      proxyUrl: '',
      testFastCut: false,
      longGrace: false,
    });
    await new Promise(resolve => setTimeout(resolve, 10));

    authCtrl.abort();
    authCtrl2.abort();
    gwCtrl.abort();
  });

  it('reuses process-level ModelCatalog cache across draft preview instances and serves cached-quota RPC without upstream network', async () => {
    const root = makeTempDir('ggw-perf-cache-');
    const stateDir = join(root, 'robin-main');
    new GatewayControl(stateDir).saveOAuthConfig(JSON.stringify(TEST_OAUTH_CFG));
    writeFileSync(join(stateDir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
      version: 2,
      profile: profileHash(TEST_OAUTH_CFG),
      primaryId: 'acct_A',
      accounts: [{
        id: 'acct_A',
        email: 'alice.cache@example.com',
        accessToken: 'tok-cache',
        refreshToken: 'ref-cache',
        expiresAt: Date.now() + 3_600_000,
      }],
    }));

    const fetchMock = vi.fn<typeof globalThis.fetch>(async input => {
      const url = String(input);
      if (url.includes('models.dev')) {
        return Response.json({
          google: {
            models: {
              'gemini-2.5-pro': {
                id: 'gemini-2.5-pro',
                name: 'Gemini 2.5 Pro',
                limit: { context: 1_048_576, output: 65_536 },
                modalities: { input: ['text', 'image', 'pdf'] },
                cost: { input: 1.25, output: 10 },
              },
            },
          },
        });
      }
      if (url.includes('GetUsageInfo')) {
        return Response.json({
          userTier: 'TIER_PRO',
          usage: [
            { budgetPoolType: 'GXU_FIVE_HOURLY', gxu: { pctUsed: 0.25, windowRefreshesAt: '2026-12-09T06:00:00Z' } },
          ],
        });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const entry: LLMProviderEntry = {
      kind: provider.id,
      baseUrl: 'http://127.0.0.1:9999',
      spec: { model: 'gemini-2.5-pro', thinking: true },
      options: {
        protocol: 'robin',
        authMode: 'oauth',
        quotaEndpoint: '/$rpc/assistant.mobile.robin.RobinService/GetUsageInfo?$alt=json',
      },
    };

    const makeDraft = () => provider.create('robin-main', entry, {
      stateDir,
      secret: () => '',
      readBlob: () => null,
      keepThinking: () => false,
      currentEntry: () => entry,
      log: nullLogger(),
    });

    // cached-quota RPC returns null before any quota fetch has run.
    const ui = provider.webUi!({
      language: 'zh',
      editing: true,
      entries: () => [{ name: 'robin-main', entry }],
      instance: () => makeDraft(),
      save: () => {},
    });
    const quotaDecl = ui.panels?.find(p => p.id === 'quota');
    expect(quotaDecl?.getMethods).toContain('cached-quota');

    const beforeCache = await ui.invoke!('quota', 'cached-quota', [{ name: 'robin-main' }]) as QuotaSnapshot | null;
    expect(beforeCache).toBeNull();

    // Draft instance #1 refreshes catalog (and Robin status/quota) from mocked endpoints.
    const inst1 = makeDraft();
    await (inst1.control as { refreshCatalog: () => Promise<void> }).refreshCatalog();
    const modelsDevCallsAfterFirst = fetchMock.mock.calls.filter(c => String(c[0]).includes('models.dev')).length;
    expect(modelsDevCallsAfterFirst).toBe(1);

    // Delete on-disk catalog file to prove draft instance #2 reuses the process-level in-memory ModelCatalog!
    const catalogFile = join(stateDir, 'model-catalog.json');
    if (existsSync(catalogFile)) rmSync(catalogFile, { force: true });
    const inst2 = makeDraft();
    const meta2 = (inst2.control as { metadata: (m: string) => { source: string } | undefined }).metadata('gemini-2.5-pro');
    expect(meta2?.source).toBe('models.dev');

    // cached-quota now serves the cached snapshot synchronously with 0 extra upstream GetUsageInfo calls.
    const usageCallsBeforeCache = fetchMock.mock.calls.filter(c => String(c[0]).includes('GetUsageInfo')).length;
    expect(usageCallsBeforeCache).toBe(1);

    const afterCache = await ui.invoke!('quota', 'cached-quota', [{ name: 'robin-main' }]) as QuotaSnapshot | null;
    expect(afterCache?.supported).toBe(true);
    expect(afterCache?.windows[0]?.remainingPercent).toBe(75);
    expect(afterCache?.accounts?.[0]?.email).toContain('***');
    expect(fetchMock.mock.calls.filter(c => String(c[0]).includes('GetUsageInfo')).length).toBe(usageCallsBeforeCache);

    // Repeated draft create() calls without stop() must NOT leak duplicate quota telemetry listeners.
    const telemetryEntry: LLMProviderEntry = {
      ...entry,
      options: { ...entry.options, robinQuotaTelemetry: true },
    };
    const makeTelemetryDraft = () => provider.create('robin-main', telemetryEntry, {
      stateDir,
      secret: () => '',
      readBlob: () => null,
      keepThinking: () => false,
      currentEntry: () => telemetryEntry,
      log: nullLogger(),
    });
    for (let i = 0; i < 8; i += 1) {
      makeTelemetryDraft();
    }
    const telemetryUi = provider.webUi!({
      language: 'zh',
      editing: true,
      entries: () => [{ name: 'robin-main', entry: telemetryEntry }],
      instance: () => makeTelemetryDraft(),
      save: () => {},
    });
    await telemetryUi.invoke!('quota', 'query', [{ name: 'robin-main' }]);
    const telemetryFile = join(stateDir, 'robin-quota-telemetry.jsonl');
    const writtenLines = existsSync(telemetryFile)
      ? (await import('node:fs')).readFileSync(telemetryFile, 'utf8').trim().split(/\r?\n/).filter(Boolean)
      : [];
    expect(writtenLines).toHaveLength(1);

    await inst1.stop?.();
    await inst2.stop?.();
  });
});
