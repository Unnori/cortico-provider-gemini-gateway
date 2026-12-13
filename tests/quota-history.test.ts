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
import {
  FIVE_HOUR_WINDOW_MS,
  queryQuotaHistory,
  WEEKLY_WINDOW_MS,
  type QuotaHistoryResponse,
} from '../src/quota-history.ts';
import {
  anonymizeAccountTag,
  ROBIN_QUOTA_TELEMETRY_FILE,
  type RobinQuotaTelemetryRecord,
} from '../src/quota-telemetry.ts';

const TEST_OAUTH_CFG: DesktopOAuthConfig = {
  clientId: 'history-test-client',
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

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, records: readonly (RobinQuotaTelemetryRecord | string)[]): void {
  const lines = records.map(r => (typeof r === 'string' ? r : JSON.stringify(r)));
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

// Minimal fake DOM + SVG element tree for testing src/webui/quota-chart.ts under Node vitest.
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

class FakeNode {
  readonly tagName: string;
  readonly classList = new FakeClassList();
  readonly children: FakeNode[] = [];
  readonly attrs = new Map<string, string>();
  readonly style: Record<string, string> = {};
  hidden = false;
  open = false;
  disabled = false;
  type = '';
  title = '';
  capturedPointerId: number | null = null;
  private _text = '';
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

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

  append(...nodes: Array<FakeNode | string>): void {
    for (const n of nodes) {
      if (typeof n === 'string') this._text += n;
      else this.children.push(n);
    }
  }
  appendChild(node: FakeNode): FakeNode {
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes: Array<FakeNode | string>): void {
    this.children.length = 0;
    this._text = '';
    this.append(...nodes);
  }

  addEventListener(type: string, fn: (ev: unknown) => void, opts?: { signal?: AbortSignal; once?: boolean }): void {
    if (opts?.signal?.aborted) return;
    let list = this.listeners.get(type);
    if (!list) {
      list = [];
      this.listeners.set(type, list);
    }
    const wrapped = (ev: unknown) => {
      if (opts?.once) {
        const idx = list!.indexOf(wrapped);
        if (idx >= 0) list!.splice(idx, 1);
      }
      fn(ev);
    };
    list.push(wrapped);
    opts?.signal?.addEventListener('abort', () => {
      const idx = list!.indexOf(wrapped);
      if (idx >= 0) list!.splice(idx, 1);
    }, { once: true });
  }

  dispatch(type: string, extra?: Record<string, unknown>): void {
    if (this.disabled && type === 'click') return;
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn({ type, target: this, preventDefault: () => {}, ...extra });
    }
  }

  setPointerCapture(pointerId: number): void {
    this.capturedPointerId = pointerId;
  }

  releasePointerCapture(pointerId: number): void {
    if (this.capturedPointerId === pointerId) this.capturedPointerId = null;
  }

  getBoundingClientRect(): { left: number; width: number } {
    return { left: 0, width: 600 };
  }

  findAll(predicate: (el: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.children) {
        if (predicate(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  findOne(predicate: (el: FakeNode) => boolean): FakeNode | undefined {
    return this.findAll(predicate)[0];
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Robin quota history aggregation, multi-account overlay, and SVG chart UI', () => {
  it('pages single-account 5-hour cycles by resetsAt, captures observed/scheduled resets, and marks 30-min peaks', () => {
    const dir = makeTempDir('ggw-qh-single-5h-');
    const filePath = join(dir, ROBIN_QUOTA_TELEMETRY_FILE);
    const tagA = anonymizeAccountTag('acct_A');

    // Cycle 1: 10:00Z..15:00Z; Cycle 2: 15:00Z..20:00Z
    writeJsonl(filePath, [
      '{"corrupted_json_line":',
      {
        kind: 'baseline',
        ts: '2026-12-08T10:10:00.000Z',
        accountTag: tagA,
        fiveHourUsedPct: 0,
        weeklyUsedPct: 10,
        fiveHourResetsAt: '2026-12-08T15:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
      },
      {
        kind: 'sample',
        ts: '2026-12-08T11:15:00.000Z',
        accountTag: tagA,
        model: 'gemini-4-neon',
        fiveHourUsedPct: 12.5,
        weeklyUsedPct: 10.5,
        deltaFiveHourPct: 12.5,
        deltaWeeklyPct: 0.5,
        fiveHourResetsAt: '2026-12-08T15:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
        hasBaseline: true,
        turns: 1,
        coldTurns: 1,
        continuedTurns: 0,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 1,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 40_000,
        sumFullContextBytes: 40_000,
        savedContextBytes: 0,
        avgElapsedMs: 3000,
        sessionReuse: 'cold',
      },
      {
        kind: 'sample',
        ts: '2026-12-08T13:10:00.000Z',
        accountTag: tagA,
        model: 'gemini-4-neon',
        fiveHourUsedPct: 40,
        weeklyUsedPct: 11.2,
        deltaFiveHourPct: 27.5,
        deltaWeeklyPct: 0.7,
        fiveHourResetsAt: '2026-12-08T15:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
        hasBaseline: true,
        turns: 2,
        coldTurns: 0,
        continuedTurns: 2,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 2,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 1200,
        sumFullContextBytes: 90_000,
        savedContextBytes: 88_800,
        avgElapsedMs: 1800,
      },
      // Cycle 2 starts after 5h reset at 15:00Z
      {
        kind: 'sample',
        ts: '2026-12-08T15:20:00.000Z',
        accountTag: tagA,
        model: 'gemini-4-neon',
        fiveHourUsedPct: 4.25,
        weeklyUsedPct: 11.35,
        deltaFiveHourPct: null,
        deltaWeeklyPct: 0.15,
        windowReset: true,
        fiveHourReset: true,
        fiveHourResetsAt: '2026-12-08T20:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
        hasBaseline: true,
        turns: 1,
        coldTurns: 1,
        continuedTurns: 0,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 1,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 12_000,
        sumFullContextBytes: 12_000,
        savedContextBytes: 0,
        avgElapsedMs: 2500,
        sessionReuse: 'cold',
      },
      {
        kind: 'sample',
        ts: '2026-12-08T16:40:00.000Z',
        accountTag: tagA,
        model: 'gemini-4-neon',
        fiveHourUsedPct: 9.75,
        weeklyUsedPct: 11.55,
        deltaFiveHourPct: 5.5,
        deltaWeeklyPct: 0.2,
        fiveHourResetsAt: '2026-12-08T20:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
        hasBaseline: true,
        turns: 1,
        coldTurns: 0,
        continuedTurns: 1,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 1,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 400,
        sumFullContextBytes: 14_000,
        savedContextBytes: 13_600,
        avgElapsedMs: 1400,
        sessionReuse: 'continued',
      },
    ]);

    const accounts = [{ id: 'acct_A', email: 'a***@example.com', isPrimary: true }];

    // Latest window (index 0): Cycle 2 (15:00Z..20:00Z)
    const latest = queryQuotaHistory({
      filePath,
      enabled: true,
      period: 'fiveHour',
      accountId: 'acct_A',
      windowIndex: 0,
      tzOffsetMinutes: -480,
      accounts,
      language: 'zh',
    });
    expect(latest.totalWindows).toBe(2);
    expect(latest.windowIndex).toBe(0);
    expect(latest.hasOlder).toBe(true);
    expect(latest.hasNewer).toBe(false);
    expect(latest.windowEndMs - latest.windowStartMs).toBe(FIVE_HOUR_WINDOW_MS);
    expect(latest.windowEndMs).toBe(Date.parse('2026-12-08T20:00:00.000Z'));
    expect(latest.series).toHaveLength(1);
    expect(latest.series[0].label).toBe('a***@example.com');
    expect(latest.series[0].points).toHaveLength(2);
    expect(latest.series[0].points[0].reset).toBe(true);
    expect(latest.series[0].points[1].remainingPct).toBe(90.25);
    expect(latest.resetMarkers.map(m => m.source)).toEqual(['observed', 'scheduled']);
    expect(latest.summary.resetCount).toBe(1);
    expect(latest.summary.totalConsumedPct).toBe(5.5);

    // Previous window (index 1): Cycle 1 (10:00Z..15:00Z)
    const prev = queryQuotaHistory({
      filePath,
      enabled: true,
      period: 'fiveHour',
      accountId: 'acct_A',
      windowIndex: 1,
      tzOffsetMinutes: -480,
      accounts,
      language: 'zh',
    });
    expect(prev.windowIndex).toBe(1);
    expect(prev.hasOlder).toBe(false);
    expect(prev.hasNewer).toBe(true);
    expect(prev.windowEndMs).toBe(Date.parse('2026-12-08T15:00:00.000Z'));
    expect(prev.series[0].points).toHaveLength(3);
    expect(prev.summary.totalConsumedPct).toBe(40);
    expect(prev.periodBuckets).toHaveLength(10);
    // 13:10Z in UTC+8 is 21:10 -> falls in 21:00..21:30 bucket (index 6 of 18:00..23:00)
    expect(prev.peakPeriodBucket).toEqual({ label: '21:00', deltaPct: 27.5, turns: 2 });
  });

  it('overlays multiple accounts in All mode with independent reset markers and computes weekly daily + 24h peaks', () => {
    const dir = makeTempDir('ggw-qh-multi-weekly-');
    const filePath = join(dir, ROBIN_QUOTA_TELEMETRY_FILE);
    const tagA = anonymizeAccountTag('acct_A');
    const tagB = anonymizeAccountTag('acct_B');

    // Week 1 (ends Dec 08 00:00Z) and Week 2 (ends Dec 15 00:00Z).
    // Use UTC+8 (-480): 14:20Z -> 22:20 local; 06:15Z -> 14:15 local.
    writeJsonl(filePath, [
      // Week 1 sample on Account A
      {
        kind: 'sample',
        ts: '2026-12-05T14:10:00.000Z',
        accountTag: tagA,
        model: 'gemini-4-neon',
        fiveHourUsedPct: 20,
        weeklyUsedPct: 35,
        deltaFiveHourPct: 20,
        deltaWeeklyPct: 4.5,
        fiveHourResetsAt: '2026-12-05T18:00:00.000Z',
        weeklyResetsAt: '2026-12-08T00:00:00.000Z',
        hasBaseline: true,
        turns: 1,
        coldTurns: 1,
        continuedTurns: 0,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 1,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 1000,
        sumFullContextBytes: 1000,
        savedContextBytes: 0,
        avgElapsedMs: 1000,
      },
      // Week 2 samples across Account A (primary, resets Dec 15 00:00Z) & Account B (resets mid-week Dec 11 12:00Z)
      {
        kind: 'sample',
        ts: '2026-12-09T06:15:00.000Z', // UTC+8: 12/09 14:15
        accountTag: tagA,
        model: 'gemini-4-neon',
        fiveHourUsedPct: 15,
        weeklyUsedPct: 5,
        deltaFiveHourPct: 15,
        deltaWeeklyPct: 1.2,
        fiveHourResetsAt: '2026-12-09T10:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
        hasBaseline: true,
        turns: 1,
        coldTurns: 1,
        continuedTurns: 0,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 1,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 2000,
        sumFullContextBytes: 2000,
        savedContextBytes: 0,
        avgElapsedMs: 1000,
      },
      {
        kind: 'sample',
        ts: '2026-12-10T14:20:00.000Z', // UTC+8: 12/10 22:20
        accountTag: tagA,
        model: 'gemini-4-neon',
        fiveHourUsedPct: 30,
        weeklyUsedPct: 12.5,
        deltaFiveHourPct: 15,
        deltaWeeklyPct: 7.5,
        fiveHourResetsAt: '2026-12-10T18:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
        hasBaseline: true,
        turns: 3,
        coldTurns: 1,
        continuedTurns: 2,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 3,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 3000,
        sumFullContextBytes: 12_000,
        savedContextBytes: 9000,
        avgElapsedMs: 1000,
      },
      {
        kind: 'sample',
        ts: '2026-12-10T14:45:00.000Z', // UTC+8: 12/10 22:45
        accountTag: tagB,
        model: 'gemini-4-neon',
        fiveHourUsedPct: 22,
        weeklyUsedPct: 8.2,
        deltaFiveHourPct: 22,
        deltaWeeklyPct: 3.8,
        fiveHourResetsAt: '2026-12-10T16:30:00.000Z',
        weeklyResetsAt: '2026-12-11T12:00:00.000Z',
        hasBaseline: true,
        turns: 2,
        coldTurns: 0,
        continuedTurns: 2,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 2,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 1000,
        sumFullContextBytes: 8000,
        savedContextBytes: 7000,
        avgElapsedMs: 900,
      },
      {
        kind: 'sample',
        ts: '2026-12-11T12:15:00.000Z', // Account B weekly reset observed mid-window
        accountTag: tagB,
        model: 'gemini-4-neon',
        fiveHourUsedPct: 5,
        weeklyUsedPct: 0.4,
        deltaFiveHourPct: 5,
        deltaWeeklyPct: null,
        windowReset: true,
        weeklyReset: true,
        fiveHourResetsAt: '2026-12-11T16:30:00.000Z',
        weeklyResetsAt: '2026-12-18T12:00:00.000Z',
        hasBaseline: true,
        turns: 1,
        coldTurns: 1,
        continuedTurns: 0,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 1,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 1500,
        sumFullContextBytes: 1500,
        savedContextBytes: 0,
        avgElapsedMs: 1100,
      },
    ]);

    const accounts = [
      { id: 'acct_A', email: 'a***@example.com', isPrimary: true },
      { id: 'acct_B', email: 'b***@example.com', isPrimary: false },
    ];

    const weekLatest = queryQuotaHistory({
      filePath,
      enabled: true,
      period: 'weekly',
      accountId: 'all',
      windowIndex: 0,
      tzOffsetMinutes: -480,
      accounts,
      language: 'zh',
    });

    expect(weekLatest.totalWindows).toBe(2);
    expect(weekLatest.windowEndMs - weekLatest.windowStartMs).toBe(WEEKLY_WINDOW_MS);
    expect(weekLatest.hasOlder).toBe(true);
    expect(weekLatest.series).toHaveLength(2);
    expect(weekLatest.series[0]).toMatchObject({ label: 'a***@example.com', colorIndex: 0, isPrimary: true, windowConsumedPct: 8.7 });
    expect(weekLatest.series[1]).toMatchObject({ label: 'b***@example.com', colorIndex: 1, windowConsumedPct: 3.8 });
    // Both Account B's observed mid-week reset and Account A's scheduled end-of-week reset are marked.
    expect(weekLatest.resetMarkers.some(m => m.accountTag === tagB && m.source === 'observed')).toBe(true);
    expect(weekLatest.resetMarkers.some(m => m.accountTag === tagA && m.source === 'scheduled')).toBe(true);
    // Daily peak = 12/10 (7.5 + 3.8 = 11.3%); 24h peak = 22:00 UTC+8 (11.3%)
    expect(weekLatest.peakPeriodBucket).toEqual({ label: '12/10', deltaPct: 11.3, turns: 5 });
    expect(weekLatest.peakHourBucket).toEqual({ hour: 22, label: '22:00', deltaPct: 11.3, turns: 5 });
    expect(weekLatest.hourlyBuckets).toHaveLength(24);
    expect(weekLatest.hourlyBuckets[22].isPeak).toBe(true);

    // Paging to previous week (index 1) returns Week 1 cleanly.
    const weekPrev = queryQuotaHistory({
      filePath,
      enabled: true,
      period: 'weekly',
      accountId: 'all',
      windowIndex: 1,
      tzOffsetMinutes: -480,
      accounts,
      language: 'zh',
    });
    expect(weekPrev.hasOlder).toBe(false);
    expect(weekPrev.hasNewer).toBe(true);
    expect(weekPrev.series).toHaveLength(1);
    expect(weekPrev.summary.totalConsumedPct).toBe(4.5);
  });

  it('exposes quota-history RPC on quota panel and respects email masking state', async () => {
    const root = makeTempDir('ggw-qh-rpc-');
    const stateDir = join(root, 'robin-main');
    new GatewayControl(stateDir).saveOAuthConfig(JSON.stringify(TEST_OAUTH_CFG));
    writeFileSync(join(stateDir, OAUTH_ACCOUNTS_FILE), JSON.stringify({
      version: 2,
      profile: profileHash(TEST_OAUTH_CFG),
      primaryId: 'acct_A',
      accounts: [{
        id: 'acct_A',
        email: 'alice.real@example.com',
        accessToken: 'tok-a',
        refreshToken: 'ref-a',
        expiresAt: Date.now() + 3_600_000,
      }],
    }));
    writeJsonl(join(stateDir, ROBIN_QUOTA_TELEMETRY_FILE), [{
      kind: 'baseline',
      ts: '2026-12-08T12:00:00.000Z',
      accountTag: anonymizeAccountTag('acct_A'),
      fiveHourUsedPct: 12.34,
      weeklyUsedPct: 4.56,
      fiveHourResetsAt: '2026-12-08T17:00:00.000Z',
      weeklyResetsAt: '2026-12-15T00:00:00.000Z',
    }]);

    const entry: LLMProviderEntry = {
      kind: provider.id,
      baseUrl: 'https://robinfrontend-pa.googleapis.com',
      spec: { model: 'gemini-4-neon', thinking: true },
      options: { protocol: 'robin', authMode: 'oauth', robinQuotaTelemetry: true },
    };

    const inst = provider.create('robin-main', entry, {
      stateDir,
      secret: () => '',
      readBlob: () => null,
      keepThinking: () => false,
      currentEntry: () => entry,
      log: nullLogger(),
    });

    const ui = provider.webUi!({
      language: 'zh',
      editing: true,
      entries: () => [{ name: 'robin-main', entry }],
      instance: () => inst,
      save: () => {},
    });

    const quotaDecl = ui.panels?.find(p => p.id === 'quota');
    expect(quotaDecl?.getMethods).toContain('quota-history');

    // Masked by default -> must not leak raw email.
    const maskedRes = await ui.invoke!('quota', 'quota-history', [{
      name: 'robin-main',
      period: 'fiveHour',
      accountId: 'all',
      windowIndex: 0,
      tzOffsetMinutes: -480,
    }]) as QuotaHistoryResponse;
    expect(maskedRes.enabled).toBe(true);
    expect(maskedRes.series[0]?.label).not.toContain('alice.real');
    expect(maskedRes.series[0]?.label).toContain('***');

    // Unmask via set-mask -> quota-history immediately reflects revealed label.
    await ui.invoke!('quota', 'set-mask', [{ name: 'robin-main', masked: false }]);
    const unmaskedRes = await ui.invoke!('quota', 'quota-history', [{
      name: 'robin-main',
      period: 'fiveHour',
      accountId: 'all',
      windowIndex: 0,
      tzOffsetMinutes: -480,
    }]) as QuotaHistoryResponse;
    expect(unmaskedRes.series[0]?.label).toBe('alice.real@example.com');

    await inst.stop?.();
  });

  it('renders multi-account overlay SVG curves, reset markers, period toggles, legend filters, and weekly dual bars', async () => {
    const fakeDoc = {
      createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
      createElement: (tag: string) => new FakeNode(tag),
    };
    vi.stubGlobal('document', fakeDoc);

    const chartUrl = new URL('../src/webui/quota-chart.ts', import.meta.url).href;
    const { createQuotaHistoryView } = await import(chartUrl) as {
      createQuotaHistoryView: (opts: unknown) => {
        element: FakeNode;
        setBarMode: (m: 'remaining' | 'used') => void;
        setLoading: (b: boolean) => void;
        render: (d: QuotaHistoryResponse) => void;
      };
    };

    const ui = {
      h: (tag: string, cls?: string, text?: string) => {
        const el = new FakeNode(tag, cls ?? '');
        if (text !== undefined) el.textContent = text;
        return el;
      },
    };
    const controller = new AbortController();
    const onPeriodChange = vi.fn();
    const onNavigate = vi.fn();
    const onRefresh = vi.fn();

    const view = createQuotaHistoryView({
      ui,
      signal: controller.signal,
      language: 'zh',
      initialBarMode: 'remaining',
      defaultOpen: true,
      onPeriodChange,
      onNavigate,
      onRefresh,
    });

    const sampleData: QuotaHistoryResponse = {
      enabled: true,
      period: 'weekly',
      accountId: 'all',
      windowIndex: 0,
      totalWindows: 2,
      windowStartMs: Date.parse('2026-12-08T00:00:00.000Z'),
      windowEndMs: Date.parse('2026-12-15T00:00:00.000Z'),
      nowMs: Date.parse('2026-12-12T00:00:00.000Z'),
      hasOlder: true,
      hasNewer: false,
      hasAnyData: true,
      totalRecords: 4,
      series: [
        {
          accountTag: 'aaaaaaaa',
          label: 'a***@example.com',
          colorIndex: 0,
          isPrimary: true,
          latestUsedPct: 12.5,
          latestRemainingPct: 87.5,
          windowConsumedPct: 8.7,
          sampleTurns: 4,
          continuedTurns: 2,
          coldTurns: 2,
          fallbackColdTurns: 0,
          points: [
            { ts: Date.parse('2026-12-09T06:00:00.000Z'), usedPct: 5, remainingPct: 95, deltaPct: 1.2, kind: 'sample', turns: 1 },
            { ts: Date.parse('2026-12-10T14:00:00.000Z'), usedPct: 12.5, remainingPct: 87.5, deltaPct: 7.5, kind: 'sample', turns: 3 },
          ],
        },
        {
          accountTag: 'bbbbbbbb',
          label: 'b***@example.com',
          colorIndex: 1,
          latestUsedPct: 0.4,
          latestRemainingPct: 99.6,
          windowConsumedPct: 3.8,
          sampleTurns: 2,
          continuedTurns: 2,
          coldTurns: 0,
          fallbackColdTurns: 0,
          points: [
            { ts: Date.parse('2026-12-10T14:30:00.000Z'), usedPct: 8.2, remainingPct: 91.8, deltaPct: 3.8, kind: 'sample', turns: 2 },
            { ts: Date.parse('2026-12-11T12:15:00.000Z'), usedPct: 0.4, remainingPct: 99.6, deltaPct: null, kind: 'sample', reset: true, turns: 1 },
          ],
        },
      ],
      resetMarkers: [
        { ts: Date.parse('2026-12-11T12:15:00.000Z'), accountTag: 'bbbbbbbb', accountLabel: 'b***@example.com', colorIndex: 1, source: 'observed', windowKind: 'weekly' },
        { ts: Date.parse('2026-12-15T00:00:00.000Z'), accountTag: 'aaaaaaaa', accountLabel: 'a***@example.com', colorIndex: 0, source: 'scheduled', windowKind: 'weekly' },
      ],
      periodBuckets: [
        { label: '12/09', deltaPct: 1.2, turns: 1 },
        { label: '12/10', deltaPct: 11.3, turns: 5, isPeak: true },
      ],
      hourlyBuckets: Array.from({ length: 24 }, (_, h) => ({
        label: String(h).padStart(2, '0'),
        deltaPct: h === 22 ? 11.3 : 0,
        turns: h === 22 ? 5 : 0,
        ...(h === 22 ? { isPeak: true } : {}),
      })),
      peakPeriodBucket: { label: '12/10', deltaPct: 11.3, turns: 5 },
      peakHourBucket: { hour: 22, label: '22:00', deltaPct: 11.3, turns: 5 },
      summary: {
        totalConsumedPct: 12.5,
        totalTurns: 6,
        continuedTurns: 4,
        coldTurns: 2,
        fallbackColdTurns: 0,
        resetCount: 1,
      },
    };

    view.render(sampleData);

    // Renders both accounts' curves (solid + reset dashed jump), reset lines, and dual weekly bar charts.
    const normalLines = view.element.findAll(el => el.tagName === 'line' && el.classList.contains('ggw-qh-line'));
    const resetJumpLines = view.element.findAll(el => el.tagName === 'line' && el.classList.contains('ggw-qh-line-reset-jump'));
    const resetMarkers = view.element.findAll(el => el.tagName === 'line' && el.classList.contains('ggw-qh-reset-line'));
    const miniSvgs = view.element.findAll(el => el.tagName === 'svg' && el.classList.contains('ggw-qh-mini-svg'));
    expect(normalLines).toHaveLength(1);
    expect(normalLines[0].getAttribute('stroke')).toBe('var(--ggw-series-0)');
    expect(resetJumpLines).toHaveLength(1);
    expect(resetJumpLines[0].getAttribute('stroke')).toBe('var(--ggw-series-1)');
    expect(resetMarkers).toHaveLength(2);
    expect(miniSvgs).toHaveLength(2);

    // Legend chip toggles second account curve off cleanly.
    const legBtns = view.element.findAll(el => el.tagName === 'button' && el.classList.contains('ggw-qh-leg-item'));
    expect(legBtns).toHaveLength(2);
    legBtns[1].dispatch('click');
    expect(view.element.findAll(el => el.tagName === 'line' && el.classList.contains('ggw-qh-line-reset-jump'))).toHaveLength(0);
    expect(view.element.findAll(el => el.tagName === 'line' && el.classList.contains('ggw-qh-reset-line'))).toHaveLength(1);

    // Flipping barMode between remaining & used updates rendered node Y coordinate immediately.
    const yFullBtn = view.element.findOne(el => el.tagName === 'button' && el.getAttribute('data-yscale') === 'full');
    yFullBtn?.dispatch('click');
    const yRemaining = view.element.findOne(el => el.tagName === 'circle' && el.classList.contains('ggw-qh-node'))?.getAttribute('cy');
    view.setBarMode('used');
    const yUsed = view.element.findOne(el => el.tagName === 'circle' && el.classList.contains('ggw-qh-node'))?.getAttribute('cy');
    expect(yRemaining).not.toBe(yUsed);

    // Period switch & left/right pager buttons dispatch expected callbacks.
    const fiveHourBtn = view.element.findOne(el => el.tagName === 'button' && el.getAttribute('data-period') === 'fiveHour');
    fiveHourBtn?.dispatch('click');
    expect(onPeriodChange).toHaveBeenCalledWith('fiveHour');

    const prevBtn = view.element.findOne(el => el.tagName === 'button' && el.getAttribute('aria-label') === '上一周期');
    const nextBtn = view.element.findOne(el => el.tagName === 'button' && el.getAttribute('aria-label') === '下一周期');
    expect(prevBtn?.disabled).toBe(false);
    expect(nextBtn?.disabled).toBe(true);
    prevBtn?.dispatch('click');
    nextBtn?.dispatch('click');
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith(1);

    // Cleanly aborts listeners on dispose.
    controller.abort();
  });

  it('deduplicates burst sync/baseline duplicates, recomputes true deltas, and renders crisp 5h wide bar chart without overlapping ticks', async () => {
    const dir = makeTempDir('ggw-qh-dedupe-');
    const filePath = join(dir, ROBIN_QUOTA_TELEMETRY_FILE);
    const tagY = anonymizeAccountTag('acct_Y');
    const tagH = anonymizeAccountTag('acct_H');

    // Reproduces the legacy 72x duplicated sync burst + same-value sample 2.4s later + nearby resets (02:28 & 02:33 UTC+8).
    const burstRecords: RobinQuotaTelemetryRecord[] = [];
    for (let i = 0; i < 6; i += 1) {
      burstRecords.push({
        kind: 'baseline',
        ts: `2026-12-08T17:14:30.80${i}Z`,
        accountTag: tagY,
        fiveHourUsedPct: 0,
        weeklyUsedPct: 16.7272,
        fiveHourResetsAt: '2026-12-08T18:33:37.000Z',
        weeklyResetsAt: '2026-12-09T08:33:37.000Z',
      });
    }
    for (let i = 0; i < 30; i += 1) {
      burstRecords.push({
        kind: 'sync',
        ts: `2026-12-08T17:48:05.${String(500 + i).padStart(3, '0')}Z`,
        accountTag: tagY,
        fiveHourUsedPct: 4,
        weeklyUsedPct: 16.9262,
        deltaFiveHourPct: 4,
        deltaWeeklyPct: 0.199,
        fiveHourResetsAt: '2026-12-08T18:33:37.000Z',
        weeklyResetsAt: '2026-12-09T08:33:37.000Z',
      });
    }
    burstRecords.push({
      kind: 'sample',
      ts: '2026-12-08T17:48:08.061Z',
      accountTag: tagY,
      model: 'gemini-4-neon',
      fiveHourUsedPct: 4,
      weeklyUsedPct: 16.9262,
      deltaFiveHourPct: 4,
      deltaWeeklyPct: 0.199,
      fiveHourResetsAt: '2026-12-08T18:33:37.000Z',
      weeklyResetsAt: '2026-12-09T08:33:37.000Z',
      hasBaseline: true,
      turns: 1,
      coldTurns: 1,
      continuedTurns: 0,
      fallbackColdTurns: 0,
      otherTurns: 0,
      completedTurns: 1,
      failedTurns: 0,
      abortedTurns: 0,
      sumRequestTextBytes: 1000,
      sumFullContextBytes: 1000,
      savedContextBytes: 0,
      avgElapsedMs: 1000,
      sessionReuse: 'cold',
    });
    burstRecords.push({
      kind: 'baseline',
      ts: '2026-12-08T17:14:30.801Z',
      accountTag: tagH,
      fiveHourUsedPct: 16,
      weeklyUsedPct: 10.87,
      fiveHourResetsAt: '2026-12-08T18:28:01.000Z',
      weeklyResetsAt: '2026-12-12T13:28:01.000Z',
    });
    burstRecords.push({
      kind: 'sample',
      ts: '2026-12-08T17:49:35.130Z',
      accountTag: tagH,
      model: 'gemini-4-neon',
      fiveHourUsedPct: 20,
      weeklyUsedPct: 11.0955,
      deltaFiveHourPct: 4,
      deltaWeeklyPct: 0.2255,
      fiveHourResetsAt: '2026-12-08T18:28:01.000Z',
      weeklyResetsAt: '2026-12-12T13:28:01.000Z',
      hasBaseline: true,
      turns: 1,
      coldTurns: 0,
      continuedTurns: 1,
      fallbackColdTurns: 0,
      otherTurns: 0,
      completedTurns: 1,
      failedTurns: 0,
      abortedTurns: 0,
      sumRequestTextBytes: 500,
      sumFullContextBytes: 40_000,
      savedContextBytes: 39_500,
      avgElapsedMs: 900,
      sessionReuse: 'continued',
    });
    writeJsonl(filePath, burstRecords);

    const history = queryQuotaHistory({
      filePath,
      enabled: true,
      period: 'fiveHour',
      accountId: 'all',
      windowIndex: 0,
      tzOffsetMinutes: -480,
      now: Date.parse('2026-12-08T17:50:00.000Z'),
      accounts: [
        { id: 'acct_H', email: 'h***3@gmail.com', isPrimary: true },
        { id: 'acct_Y', email: 'y***3@gmail.com', isPrimary: false },
      ],
      language: 'zh',
    });

    // Collapsed 30x duplicated sync + sample cleanly into true +4% per account (+8% total, NEVER +120% / +288%).
    const sH = history.series.find(s => s.accountTag === tagH)!;
    const sY = history.series.find(s => s.accountTag === tagY)!;
    expect(sH.windowConsumedPct).toBe(4);
    expect(sH.latestRemainingPct).toBe(80);
    expect(sY.windowConsumedPct).toBe(4);
    expect(sY.latestRemainingPct).toBe(96);
    expect(history.summary.totalConsumedPct).toBe(8);
    // Both nearby upcoming resets (18:28Z and 18:33Z) are included inside the 5h window!
    expect(history.resetMarkers).toHaveLength(2);

    // Render 5h view and assert wide 600x96 mini SVG, 6 evenly spaced non-overlapping boundary ticks, "现在" line, and legend level.
    const fakeDoc = {
      createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
      createElement: (tag: string) => new FakeNode(tag),
    };
    vi.stubGlobal('document', fakeDoc);
    const chartUrl = new URL('../src/webui/quota-chart.ts', import.meta.url).href;
    const { createQuotaHistoryView } = await import(chartUrl) as {
      createQuotaHistoryView: (opts: unknown) => {
        element: FakeNode;
        render: (d: QuotaHistoryResponse) => void;
      };
    };
    const controller = new AbortController();
    const view = createQuotaHistoryView({
      ui: {
        h: (tag: string, cls?: string, text?: string) => {
          const el = new FakeNode(tag, cls ?? '');
          if (text !== undefined) el.textContent = text;
          return el;
        },
      },
      signal: controller.signal,
      language: 'zh',
      initialBarMode: 'remaining',
      onPeriodChange: () => {},
      onNavigate: () => {},
      onRefresh: () => {},
    });
    view.render(history);

    // Defaults collapsed (<details open=false>) with concise summary preview and deferred SVG body!
    expect(view.element.tagName).toBe('details');
    expect(view.element.open).toBe(false);
    expect(view.element.findOne(el => el.classList.contains('ggw-qh-summary-meta'))?.textContent).toContain('净耗 8%');
    expect(view.element.findOne(el => el.tagName === 'svg' && el.classList.contains('ggw-qh-svg'))).toBeUndefined();

    // Expanding <details> paints full adaptive-Y SVG + wide 5h bar chart cleanly.
    view.element.open = true;
    view.element.dispatch('toggle');

    const mainSvg = view.element.findOne(el => el.tagName === 'svg' && el.classList.contains('ggw-qh-svg'))!;
    // Adaptive Y-axis zooms tightly around 80%..100% instead of squishing at 0%..100%!
    const yLabels = mainSvg
      .findAll(el => el.tagName === 'text' && el.classList.contains('ggw-qh-axis') && el.getAttribute('text-anchor') === 'end')
      .map(el => el.textContent);
    expect(yLabels[0]).not.toBe('0%');

    // Editorial telemetry chart assertions: per-series gradient area wash, solid terminal-only anchor dots (no resting hollow rings),
    // interactive crosshair + hover halo on hover, and generous bottom padding so X-axis ticks are never clipped.
    const viewBoxParts = (mainSvg.getAttribute('viewBox') ?? '').split(/\s+/).map(Number);
    const svgHeight = viewBoxParts[3];
    const xTickLabels = mainSvg.findAll(
      el => el.tagName === 'text' && el.classList.contains('ggw-qh-axis') && Number(el.getAttribute('y')) > svgHeight - 25,
    );
    expect(xTickLabels).toHaveLength(5);
    expect(xTickLabels.every(el => Number(el.getAttribute('y')) <= svgHeight - 10)).toBe(true);
    expect(mainSvg.findAll(el => el.tagName === 'lineargradient').length).toBe(2);
    expect(mainSvg.findAll(el => el.tagName === 'path' && el.classList.contains('ggw-qh-area')).length).toBeGreaterThanOrEqual(2);
    const allNodes = mainSvg.findAll(el => el.tagName === 'circle' && el.classList.contains('ggw-qh-node'));
    const latestNodes = allNodes.filter(el => el.classList.contains('is-latest'));
    expect(latestNodes).toHaveLength(2);
    expect(allNodes.every(el => Boolean(el.getAttribute('fill')))).toBe(true);
    const crosshair = mainSvg.findOne(el => el.tagName === 'line' && el.classList.contains('ggw-qh-crosshair'))!;
    const hoverHalo = mainSvg.findOne(el => el.tagName === 'circle' && el.classList.contains('ggw-qh-hover-halo'))!;
    const pointHit = mainSvg.findOne(el => el.tagName === 'circle' && el.classList.contains('ggw-qh-hit'))!;
    const inspectorBar = view.element.findOne(el => el.classList.contains('ggw-qh-inspector'))!;
    expect(crosshair.classList.contains('is-visible')).toBe(false);
    pointHit.dispatch('mouseenter');
    expect(crosshair.classList.contains('is-visible')).toBe(true);
    expect(hoverHalo.classList.contains('is-visible')).toBe(true);
    expect(inspectorBar.classList.contains('is-hovering')).toBe(true);
    pointHit.dispatch('mouseleave');
    expect(crosshair.classList.contains('is-visible')).toBe(false);
    expect(hoverHalo.classList.contains('is-visible')).toBe(false);
    expect(inspectorBar.classList.contains('is-hovering')).toBe(false);

    // Wheel zoom zooms X viewport cleanly, continuous multi-step drag-pan survives SVG re-renders, and double-click resets back to 1x.
    const chartWrap = view.element.findOne(el => el.classList.contains('ggw-qh-chart-wrap'))!;
    chartWrap.dispatch('wheel', { deltaY: -120, clientX: 480 });
    chartWrap.dispatch('wheel', { deltaY: -120, clientX: 480 });
    expect(chartWrap.classList.contains('is-zoomed')).toBe(true);
    const zoomedSvg = view.element.findOne(el => el.tagName === 'svg' && el.classList.contains('ggw-qh-svg'))!;
    expect(zoomedSvg.classList.contains('is-zoomed')).toBe(true);
    const rangeEl = view.element.findOne(el => el.classList.contains('ggw-qh-range'))!;
    expect(rangeEl.textContent).toContain('已缩放');

    const rangeBefore = view.element.findOne(el => el.classList.contains('ggw-qh-range-text'))!.textContent;
    chartWrap.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 400 });
    expect(chartWrap.classList.contains('is-panning')).toBe(true);
    expect(chartWrap.capturedPointerId).toBe(7);

    // First pointermove triggers SVG replacement inside chartWrap; pointer capture & drag state MUST survive!
    chartWrap.dispatch('pointermove', { pointerId: 7, clientX: 460 });
    expect(chartWrap.classList.contains('is-panning')).toBe(true);
    expect(chartWrap.capturedPointerId).toBe(7);
    const rangeMid = view.element.findOne(el => el.classList.contains('ggw-qh-range-text'))!.textContent;
    expect(rangeMid).not.toBe(rangeBefore);

    // Second pointermove continues panning smoothly without needing another click.
    chartWrap.dispatch('pointermove', { pointerId: 7, clientX: 540 });
    expect(chartWrap.classList.contains('is-panning')).toBe(true);
    const rangeAfter = view.element.findOne(el => el.classList.contains('ggw-qh-range-text'))!.textContent;
    expect(rangeAfter).not.toBe(rangeMid);

    chartWrap.dispatch('pointerup', { pointerId: 7 });
    expect(chartWrap.classList.contains('is-panning')).toBe(false);
    expect(chartWrap.capturedPointerId).toBeNull();

    chartWrap.dispatch('dblclick');
    expect(chartWrap.classList.contains('is-zoomed')).toBe(false);
    const resetSvg = view.element.findOne(el => el.tagName === 'svg' && el.classList.contains('ggw-qh-svg'))!;
    expect(resetSvg.classList.contains('is-zoomed')).toBe(false);

    const miniSvg = view.element.findOne(el => el.tagName === 'svg' && el.classList.contains('ggw-qh-mini-svg'))!;
    expect(miniSvg.getAttribute('viewBox')).toBe('0 0 600 96');
    const miniTicks = miniSvg.findAll(el => el.tagName === 'text' && el.classList.contains('ggw-qh-mini-axis'));
    expect(miniTicks).toHaveLength(6);
    expect(view.element.findOne(el => el.tagName === 'line' && el.classList.contains('ggw-qh-now-line'))).toBeTruthy();
    const legendText = view.element.findOne(el => el.classList.contains('ggw-qh-legend'))?.textContent ?? '';
    expect(legendText).toContain('剩 80% (-4%)');
    expect(legendText).toContain('剩 96% (-4%)');
    controller.abort();
  });

  it('handles mixed-tier (Pro + Ultra) accounts with tier breakdown, equal-weight turns peak, stacked bars, and legend filtering', async () => {
    const dir = makeTempDir('ggw-qh-mixed-tier-');
    const filePath = join(dir, ROBIN_QUOTA_TELEMETRY_FILE);
    const tagPro1 = anonymizeAccountTag('acct_pro_1');
    const tagPro2 = anonymizeAccountTag('acct_pro_2');
    const tagUltra = anonymizeAccountTag('acct_ultra_1');

    // Reproduces mixed-tier distortion:
    // - At 14:00 UTC+8 (06:15Z): Ultra runs 20 heavy turns and only drops +1.0% weekly!
    // - At 22:00 UTC+8 (14:20Z): Pro1 runs 4 turns (+3.0%) and Pro2 runs 2 turns (+1.5%) -> total +4.5% for only 6 turns.
    writeJsonl(filePath, [
      {
        kind: 'baseline',
        ts: '2026-12-09T01:00:00.000Z',
        accountTag: tagUltra,
        plan: 'Ultra',
        userTier: 'TIER_NEON',
        fiveHourUsedPct: 0,
        weeklyUsedPct: 10,
        fiveHourResetsAt: '2026-12-09T10:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
      },
      {
        kind: 'sample',
        ts: '2026-12-09T06:15:00.000Z', // 14:15 UTC+8
        accountTag: tagUltra,
        plan: 'Ultra',
        userTier: 'TIER_NEON',
        model: 'gemini-4-neon',
        fiveHourUsedPct: 10,
        weeklyUsedPct: 11,
        deltaFiveHourPct: 10,
        deltaWeeklyPct: 1,
        fiveHourResetsAt: '2026-12-09T10:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
        hasBaseline: true,
        turns: 20,
        coldTurns: 4,
        continuedTurns: 16,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 20,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 10_000,
        sumFullContextBytes: 120_000,
        savedContextBytes: 110_000,
        avgElapsedMs: 900,
      },
      {
        kind: 'baseline',
        ts: '2026-12-09T01:00:00.000Z',
        accountTag: tagPro1,
        plan: 'Pro',
        userTier: 'TIER1',
        fiveHourUsedPct: 0,
        weeklyUsedPct: 20,
        fiveHourResetsAt: '2026-12-09T18:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
      },
      {
        kind: 'sample',
        ts: '2026-12-09T14:20:00.000Z', // 22:20 UTC+8
        accountTag: tagPro1,
        plan: 'Pro',
        userTier: 'TIER1',
        model: 'gemini-4-neon',
        fiveHourUsedPct: 12,
        weeklyUsedPct: 23,
        deltaFiveHourPct: 12,
        deltaWeeklyPct: 3,
        fiveHourResetsAt: '2026-12-09T18:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
        hasBaseline: true,
        turns: 4,
        coldTurns: 2,
        continuedTurns: 2,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 4,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 4000,
        sumFullContextBytes: 16_000,
        savedContextBytes: 12_000,
        avgElapsedMs: 1100,
      },
      {
        kind: 'baseline',
        ts: '2026-12-09T01:00:00.000Z',
        accountTag: tagPro2,
        fiveHourUsedPct: 0,
        weeklyUsedPct: 5,
        fiveHourResetsAt: '2026-12-09T18:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
      },
      {
        kind: 'sample',
        ts: '2026-12-09T14:35:00.000Z', // 22:35 UTC+8
        accountTag: tagPro2,
        model: 'gemini-4-neon',
        fiveHourUsedPct: 6,
        weeklyUsedPct: 6.5,
        deltaFiveHourPct: 6,
        deltaWeeklyPct: 1.5,
        fiveHourResetsAt: '2026-12-09T18:00:00.000Z',
        weeklyResetsAt: '2026-12-15T00:00:00.000Z',
        hasBaseline: true,
        turns: 2,
        coldTurns: 1,
        continuedTurns: 1,
        fallbackColdTurns: 0,
        otherTurns: 0,
        completedTurns: 2,
        failedTurns: 0,
        abortedTurns: 0,
        sumRequestTextBytes: 2000,
        sumFullContextBytes: 6000,
        savedContextBytes: 4000,
        avgElapsedMs: 1000,
      },
    ]);

    const history = queryQuotaHistory({
      filePath,
      enabled: true,
      period: 'weekly',
      accountId: 'all',
      windowIndex: 0,
      tzOffsetMinutes: -480,
      now: Date.parse('2026-12-09T15:00:00.000Z'),
      accounts: [
        { id: 'acct_pro_1', email: 'p***1@gmail.com', isPrimary: true, plan: 'Pro', userTier: 'TIER1' },
        { id: 'acct_pro_2', email: 'p***2@gmail.com', isPrimary: false, plan: 'Pro', userTier: 'TIER1' },
        // Ultra has no live option plan here — verifies fallback from JSONL recorded plan/userTier!
        { id: 'acct_ultra_1', email: 'u***1@gmail.com', isPrimary: false },
      ],
      language: 'zh',
    });

    expect(history.summary.mixedTiers).toBe(true);
    expect(history.summary.tierBreakdown).toEqual([
      { tier: 'Ultra', accountCount: 1, consumedPct: 1, turns: 20 },
      { tier: 'Pro', accountCount: 2, consumedPct: 4.5, turns: 6 },
    ]);
    // Raw % peak is 22:00 (+4.5% across 6 turns), while equal-weight turns peak accurately flags 14:00 (20 Ultra turns)!
    expect(history.peakHourBucket).toEqual({ hour: 22, label: '22:00', deltaPct: 4.5, turns: 6 });
    expect(history.peakHourTurnsBucket).toEqual({ hour: 14, label: '14:00', deltaPct: 1, turns: 20 });
    expect(history.hourlyBuckets[22].segments).toHaveLength(2);
    expect(history.hourlyBuckets[14].segments).toEqual([
      expect.objectContaining({ accountTag: tagUltra, plan: 'Ultra', turns: 20, deltaPct: 1 }),
    ]);

    // Render UI and verify plan badges, auto-default Turns metric, stacked bars, Quota % toggle, and legend filtering!
    const fakeDoc = {
      createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
      createElement: (tag: string) => new FakeNode(tag),
    };
    vi.stubGlobal('document', fakeDoc);
    const chartUrl = new URL('../src/webui/quota-chart.ts', import.meta.url).href;
    const { createQuotaHistoryView } = await import(chartUrl) as {
      createQuotaHistoryView: (opts: unknown) => {
        element: FakeNode;
        render: (d: QuotaHistoryResponse) => void;
      };
    };
    const controller = new AbortController();
    const view = createQuotaHistoryView({
      ui: {
        h: (tag: string, cls?: string, text?: string) => {
          const el = new FakeNode(tag, cls ?? '');
          if (text !== undefined) el.textContent = text;
          return el;
        },
      },
      signal: controller.signal,
      language: 'zh',
      initialBarMode: 'remaining',
      onPeriodChange: () => {},
      onNavigate: () => {},
      onRefresh: () => {},
    });
    view.render(history);

    // Collapsed summary avoids misleading mixed-tier raw % sum ("净耗 5.5%") and shows turns + tier split!
    const summaryText = view.element.findOne(el => el.classList.contains('ggw-qh-summary-meta'))!.textContent;
    expect(summaryText).toContain('26 轮');
    expect(summaryText).toContain('Ultra -1%');
    expect(summaryText).toContain('Pro -4.5%');
    expect(summaryText).not.toContain('净耗');

    // Expand card -> auto-defaults sub-charts to equal-weight Turns mode!
    view.element.open = true;
    view.element.dispatch('toggle');

    const planBadges = view.element.findAll(el => el.classList.contains('ggw-qh-plan')).map(el => el.textContent);
    expect(planBadges).toEqual(['Pro', 'Pro', 'Ultra']);
    const turnsBtn = view.element.findOne(el => el.getAttribute('data-submetric') === 'turns')!;
    const pctBtn = view.element.findOne(el => el.getAttribute('data-submetric') === 'pct')!;
    expect(turnsBtn.classList.contains('is-active')).toBe(true);
    expect(pctBtn.classList.contains('is-active')).toBe(false);

    const inspectorEl = view.element.findOne(el => el.classList.contains('ggw-qh-inspector'))!;
    expect(inspectorEl.textContent).toContain('26 轮');
    expect(inspectorEl.textContent).toContain('Ultra -1% · Pro -4.5%');
    expect(inspectorEl.textContent).toContain('高峰时段 14:00（20 轮）');

    // Renders per-account colored stacked bar segments across daily & hourly sub-charts.
    const stackedSegs = view.element.findAll(el => el.classList.contains('ggw-qh-bar-seg'));
    expect(stackedSegs.length).toBeGreaterThanOrEqual(6);

    // Switching to Quota % shows mixed-tier warning, keeps stacked bars, and hides misleading top sum label!
    pctBtn.dispatch('click');
    expect(pctBtn.classList.contains('is-active')).toBe(true);
    const subHint = view.element.findOne(el => el.classList.contains('ggw-qh-sub-hint'))!;
    expect(subHint.classList.contains('is-warn')).toBe(true);
    expect(subHint.textContent).toContain('不同套餐 % 口径不同');
    expect(view.element.findAll(el => el.classList.contains('ggw-qh-bar-val'))).toHaveLength(0);

    // Hovering a stacked bar in mixed-tier Quota % mode shows per-account breakdown without a misleading mixed sum.
    const stackedHit = view.element.findOne(el => el.classList.contains('ggw-qh-bar-stack'))!
      .findOne(el => el.classList.contains('ggw-qh-hit'))!;
    stackedHit.dispatch('mouseenter');
    expect(inspectorEl.textContent).toContain('[Pro]');
    expect(inspectorEl.textContent).toContain('[Ultra]');
    expect(inspectorEl.textContent).not.toContain('共 +5.5%');
    stackedHit.dispatch('mouseleave');

    // Hiding the Ultra chip in legend dynamically leaves homogeneous Pro accounts -> restores pure Pro sum (4.5%)!
    const legBtns = view.element.findAll(el => el.classList.contains('ggw-qh-leg-item'));
    legBtns[2].dispatch('click');
    expect(inspectorEl.textContent).toContain('窗口净耗 4.5%');
    expect(inspectorEl.textContent).not.toContain('混档');
    controller.abort();
  });
});
