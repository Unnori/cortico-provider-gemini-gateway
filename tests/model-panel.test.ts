import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelSettings } from '../src/webui/model-settings.ts';
import { broadcastPanelSync } from '../src/webui/panel-sync.ts';

type ListenerEntry = {
  fn: (ev: Event) => void;
  once: boolean;
};

class FakeClassList {
  private readonly tokens = new Set<string>();

  add(...names: string[]): void {
    for (const name of names) {
      for (const token of name.split(/\s+/)) {
        if (token) this.tokens.add(token);
      }
    }
  }

  remove(...names: string[]): void {
    for (const name of names) {
      this.tokens.delete(name);
    }
  }

  toggle(name: string, force?: boolean): boolean {
    if (force === true) {
      this.tokens.add(name);
      return true;
    }
    if (force === false) {
      this.tokens.delete(name);
      return false;
    }
    if (this.tokens.has(name)) {
      this.tokens.delete(name);
      return false;
    }
    this.tokens.add(name);
    return true;
  }

  contains(name: string): boolean {
    return this.tokens.has(name);
  }

  toString(): string {
    return [...this.tokens].join(' ');
  }
}

class FakeElement {
  get ownerDocument(): { createElementNS(ns:string,tag:string):FakeElement } {
    return {createElementNS:(_,tag)=>new FakeElement(tag)};
  }
  appendChild(node:FakeElement) {this.append(node);return node;}
  prepend(node:FakeElement) {node.parent=this;this.children.unshift(node);}
  get valueAsNumber(){return Number(this.value);}
  readonly tagName: string;
  readonly classList = new FakeClassList();
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style = { cssText: '', margin: '', setProperty:vi.fn() };
  parent: FakeElement | null = null;
  textContent = '';
  hidden = false;
  open = false;
  title = '';
  type = '';
  checked = false;
  disabled = false;
  value = '';
  min = '';
  max = '';
  step = '';
  rows = 0;
  private readonly listeners = new Map<string, ListenerEntry[]>();

  constructor(tag: string, cls?: string | null, text?: string) {
    this.tagName = tag.toLowerCase();
    if (cls) this.className = cls;
    if (text !== undefined) this.textContent = text;
  }

  get className(): string {
    return this.classList.toString();
  }

  set className(value: string) {
    for (const token of this.className.split(/\s+/)) {
      if (token) this.classList.remove(token);
    }
    this.classList.add(value);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  checkValidity(): boolean {
    return true;
  }

  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) {
      if (typeof node === 'string') {
        this.textContent += node;
      } else {
        if (node.parent) {
          const idx = node.parent.children.indexOf(node);
          if (idx >= 0) node.parent.children.splice(idx, 1);
        }
        node.parent = this;
        this.children.push(node);
      }
    }
  }

  before(...nodes: Array<FakeElement | string>): void {
    const parent = this.parent;
    if (!parent) return;
    for (const node of nodes) {
      if (typeof node === 'string') continue;
      if (node.parent) {
        const oldIdx = node.parent.children.indexOf(node);
        if (oldIdx >= 0) node.parent.children.splice(oldIdx, 1);
      }
      const targetIdx = parent.children.indexOf(this);
      if (targetIdx < 0) continue;
      node.parent = parent;
      parent.children.splice(targetIdx, 0, node);
    }
  }

  replaceChildren(...nodes: Array<FakeElement | string>): void {
    for (const child of this.children) {
      child.parent = null;
    }
    this.children.length = 0;
    this.append(...nodes);
  }

  addEventListener(type: string, fn: (ev: Event) => void, opts?: { signal?: AbortSignal; once?: boolean }): void {
    if (opts?.signal?.aborted) return;
    const list = this.listeners.get(type) ?? [];
    const entry: ListenerEntry = { fn, once: Boolean(opts?.once) };
    list.push(entry);
    this.listeners.set(type, list);
    opts?.signal?.addEventListener('abort', () => {
      const cur = this.listeners.get(type);
      if (!cur) return;
      const idx = cur.indexOf(entry);
      if (idx >= 0) cur.splice(idx, 1);
    }, { once: true });
  }

  dispatchEvent(ev: Event): boolean {
    const list = [...(this.listeners.get(ev.type) ?? [])];
    for (const entry of list) {
      if (entry.once) {
        const cur = this.listeners.get(ev.type);
        const idx = cur?.indexOf(entry) ?? -1;
        if (cur && idx >= 0) cur.splice(idx, 1);
      }
      entry.fn(ev);
    }
    return true;
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (matchesSimpleSelector(cur, selector)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const branches = selector.split(',').map(s => s.trim()).filter(Boolean);
    const out: FakeElement[] = [];
    for (const branch of branches) {
      for (const hit of querySelectorSingle(this, branch)) {
        if (!out.includes(hit)) out.push(hit);
      }
    }
    return out;
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  let rest = selector.trim();
  if (!rest) return false;

  const attrMatches: Array<[string, string]> = [];
  rest = rest.replace(/\[([^=\]]+)="([^"]*)"\]/g, (_m, k: string, v: string) => {
    attrMatches.push([k.trim(), v]);
    return '';
  });

  const parts = rest.split('.');
  const tag = parts[0]?.trim().toLowerCase();
  if (tag && el.tagName !== tag) return false;
  for (let i = 1; i < parts.length; i++) {
    const cls = parts[i]?.trim();
    if (cls && !el.classList.contains(cls)) return false;
  }
  for (const [k, v] of attrMatches) {
    const actual = k === 'type' ? (el.type || el.getAttribute('type') || '') : (el.getAttribute(k) ?? '');
    if (actual !== v) return false;
  }
  return true;
}

function collectDescendants(el: FakeElement, acc: FakeElement[] = []): FakeElement[] {
  for (const child of el.children) {
    acc.push(child);
    collectDescendants(child, acc);
  }
  return acc;
}

function querySelectorSingle(scope: FakeElement, selector: string): FakeElement[] {
  const tokens: Array<{ combinator: '>' | ' '; simple: string }> = [];
  const rawParts = selector.split(/\s+/);
  let start = 0;
  let nextComb: '>' | ' ' = ' ';
  if (rawParts[0] === ':scope') {
    start = 1;
    if (rawParts[1] === '>') {
      nextComb = '>';
      start = 2;
    }
  }
  for (let i = start; i < rawParts.length; i++) {
    const part = rawParts[i];
    if (part === '>') {
      nextComb = '>';
      continue;
    }
    tokens.push({ combinator: nextComb, simple: part });
    nextComb = ' ';
  }

  let current: FakeElement[] = [scope];
  for (const token of tokens) {
    const next: FakeElement[] = [];
    for (const parent of current) {
      const candidates = token.combinator === '>' ? parent.children : collectDescendants(parent);
      for (const candidate of candidates) {
        if (matchesSimpleSelector(candidate, token.simple) && !next.includes(candidate)) {
          next.push(candidate);
        }
      }
    }
    current = next;
  }
  return current;
}

function createMockUi() {
  return {
    h(tag: string, cls?: string | null, text?: string) {
      return new FakeElement(tag, cls, text);
    },
    rowbar() {
      return new FakeElement('div', 'rowbar');
    },
    button(label: string, opts?: { size?: string; variant?: string; onClick?: () => void }) {
      const btn = new FakeElement('button', undefined, label);
      if (opts?.onClick) btn.addEventListener('click', () => opts.onClick!());
      return btn;
    },
    field(label: string, control: FakeElement) {
      const wrap = new FakeElement('div', 'field');
      wrap.setAttribute('data-label', label);
      wrap.append(new FakeElement('span', 'field-label', label), control);
      return wrap;
    },
    input(opts?: { type?: string; value?: string }) {
      const el = new FakeElement('input');
      el.type = opts?.type ?? 'text';
      el.value = opts?.value ?? '';
      return el;
    },
    textarea(opts?: { rows?: number; cls?: string }) {
      const el = new FakeElement('textarea', opts?.cls);
      el.rows = opts?.rows ?? 4;
      return el;
    },
    msgline(text?: string) {
      return new FakeElement('p', 'msgline', text);
    },
    section(text: string) {
      return new FakeElement('div', 'section-title', text);
    },
  };
}

function makeSettings(overrides: Partial<ModelSettings> = {}): ModelSettings {
  return {
    model: 'gemini-robin-fast',
    input: ['text/plain', 'image/png', 'audio/wav', 'video/mp4', 'application/pdf'],
    inputs: [
      { kind: 'image', declared: true, available: true, enabled: true },
      { kind: 'audio', declared: true, available: true, enabled: true },
      { kind: 'video', declared: true, available: true, enabled: true },
      { kind: 'file', declared: true, available: true, enabled: true },
    ],
    protocol: 'robin',
    attachmentsEnabled: true,
    hasUploadEndpoint: false,
    catalogSource: 'baseline',
    configuredContextWindow: null,
    automatic: true,
    mirrorSubscriptionSpend: false,
    estimateRobinTokens: true,
    robinStatefulSession: false,
    robinQuotaTelemetry: false,
    definitions: [{
      models: ['gemini-robin-fast'],
      currency: 'USD',
      basis: 'equivalent',
      source: 'models.dev',
      rules: [{ meter: 'uncachedInput', perMillion: 1.5 }],
    }],
    overrides: [],
    ...overrides,
  };
}

interface MountFixture {
  flow: FakeElement;
  root: FakeElement;
  hostModelInput: FakeElement;
  hostImageSwitch: FakeElement;
  controller: AbortController;
  intervals: Array<() => void>;
  intervalMs: number[];
  hostChanges: boolean[];
  dispose: () => void;
}

async function mountPanel(
  invoke: (method: string, args?: unknown[]) => Promise<unknown>,
  opts: {
    initialHostImageChecked?: boolean;
    initialHostModel?: string;
    language?: 'zh' | 'en' | 'zh-Hant';
    instanceName?: string;
    waitInitialRefresh?: boolean;
  } = {},
): Promise<MountFixture> {
  // Dynamically load model-panel.ts so root tsconfig (without DOM lib) stays clean while Vite transforms TS.
  const panelUrl = new URL('../src/webui/model-panel.ts', import.meta.url).href;
  const { modelSettingsPanel } = await import(panelUrl) as {
    modelSettingsPanel: { mount: (ctx: unknown) => Promise<void> };
  };

  const flow = new FakeElement('div', 'connection-flow');
  const stepModel = new FakeElement('div', 'connection-step');
  const secModel = new FakeElement('div', 'connection-section');
  const bodyModel = new FakeElement('div', 'foldbody');

  const modelField = new FakeElement('div', 'connection-field');
  const hostModelInput = new FakeElement('input');
  hostModelInput.type = 'text';
  hostModelInput.value = opts.initialHostModel ?? 'gemini-robin-fast';
  modelField.append(hostModelInput);

  const imageToggleWrap = new FakeElement('div', 'connection-toggle');
  const hostImageSwitch = new FakeElement('input', 'connection-switch');
  hostImageSwitch.type = 'checkbox';
  hostImageSwitch.setAttribute('role', 'switch');
  hostImageSwitch.checked = opts.initialHostImageChecked ?? false;
  imageToggleWrap.append(hostImageSwitch);

  bodyModel.append(modelField, imageToggleWrap);
  secModel.append(bodyModel);
  stepModel.append(secModel);

  const stepPanel = new FakeElement('div', 'connection-step');
  const secPanel = new FakeElement('div', 'connection-section');
  const bodyPanel = new FakeElement('div', 'foldbody');
  const root = new FakeElement('div');
  bodyPanel.append(root);
  secPanel.append(bodyPanel);
  stepPanel.append(secPanel);
  flow.append(stepModel, stepPanel);

  const hostChanges: boolean[] = [];
  hostImageSwitch.addEventListener('change', () => {
    hostChanges.push(hostImageSwitch.checked);
  });

  const controller = new AbortController();
  const intervals: Array<() => void> = [];
  const intervalMs: number[] = [];
  const ctx = {
    pageId: 'providers',
    panelId: 'model-settings',
    language: opts.language ?? 'zh',
    root,
    signal: controller.signal,
    scope: { instance: opts.instanceName ?? 'gemini-main' },
    ui: createMockUi(),
    invoke,
    guardLeave: () => {},
    interval: (fn: () => void, ms: number) => {
      intervals.push(fn);
      intervalMs.push(ms);
      return { dispose: () => {} };
    },
  };

  await modelSettingsPanel.mount(ctx);
  if (opts.waitInitialRefresh !== false) {
    await Promise.resolve();
    await Promise.resolve();
  }

  return {
    flow,
    root,
    hostModelInput,
    hostImageSwitch,
    controller,
    intervals,
    intervalMs,
    hostChanges,
    dispose: () => controller.abort(),
  };
}

function findPanelToggle(root: FakeElement, ariaLabel: string): FakeElement {
  const switches = root.querySelector('.ggw-input-switches');
  const inputs = switches?.querySelectorAll('input.connection-switch') ?? [];
  const match = inputs.find(input => input.getAttribute('aria-label') === ariaLabel);
  if (!match) {
    throw new Error(`Missing panel switch for ${ariaLabel}`);
  }
  return match;
}

describe('model-panel host switch sync, manual model updates, and tier notices', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
    vi.useRealTimers();
  });

  it('shows cancelled requests without a deletion error or duplicate unknown count',async()=>{
    const cleanup={pending:0,failed:0,blocked:false,uncertain:2,cancelledUnknown:2,lastUncertain:12345};
    const session={available:true,mode:'fast' as const,minutes:10,diagnostics:{cleanup}};
    const fx=await mountPanel(vi.fn(async()=>makeSettings({session})),{});
    cleanups.push(fx.dispose);
    const line=fx.root.querySelector('.ggw-cleanup')!;
    expect(line.dataset.state).toBe('info');
    expect(line.textContent).toContain('2 次请求在收到会话标识前取消');
    expect(line.textContent).not.toMatch(/删除失败|未能确认|清理正常/);
  });

  it('dismisses an unverified session notice but keeps the failed deletion visible',async()=>{
    const cleanup={pending:1,failed:1,blocked:false,uncertain:1,lastUncertain:12345};
    const session={available:true,mode:'fast' as const,minutes:10,diagnostics:{cleanup}};
    const invoke=vi.fn(async(method:string)=>method==='pricing-state'?makeSettings({session}):
      {...session,diagnostics:{cleanup:{...cleanup,uncertain:0}}});
    const fx=await mountPanel(invoke,{});
    cleanups.push(fx.dispose);
    const line=fx.root.querySelector('.ggw-cleanup')!;
    const ack=fx.root.querySelectorAll('button').find(b=>b.textContent==='已知悉')!;
    expect(line.textContent).toContain('未能确认');
    ack.dispatchEvent(new Event('click'));
    await vi.waitFor(()=>expect(ack.hidden).toBe(true));
    expect(invoke).toHaveBeenCalledWith('cleanup-ack',[{name:'gemini-main',lastUncertain:12345}]);
    expect(line.textContent).toContain('删除失败');
    expect(line.textContent).not.toContain('未能确认');
  });

  it('syncs hidden host switch on mount without feedback invoke and tracks manual model changes even when rateDirty', async () => {
    let serverModel = 'gemini-robin-fast';
    const invoke = vi.fn(async (method: string) => {
      if (method === 'pricing-state') {
        return makeSettings({ model: serverModel });
      }
      throw new Error(`Unexpected invoke: ${method}`);
    });

    const fx = await mountPanel(invoke, { initialHostImageChecked: false });
    cleanups.push(fx.dispose);

    expect(fx.hostImageSwitch.checked).toBe(true);
    expect(fx.hostChanges).toEqual([true]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0][0]).toBe('pricing-state');

    // Simulate user editing a numeric rate input (sets rateDirty = true), then typing a model name manually.
    const rateInput = fx.root.querySelector('.ggw-pricing input[type="number"]');
    expect(rateInput).toBeTruthy();
    rateInput!.value = '99';
    rateInput!.dispatchEvent(new Event('input'));

    serverModel = 'gemini-2.5-pro';
    fx.hostModelInput.value = 'gemini-2.5-pro';
    fx.hostModelInput.dispatchEvent(new Event('change'));
    await Promise.resolve();
    await Promise.resolve();

    expect(fx.root.querySelector('.ggw-model-label')?.textContent).toContain('gemini-2.5-pro');
    // Unsaved pricing field edit stays preserved while model label & switches update!
    expect(fx.root.querySelector('.ggw-pricing input[type="number"]')?.value).toBe('99');
  });

  it('synchronizes bidirectional toggles between model-settings Image switch and host hidden switch', async () => {
    let imageEnabled = true;
    const invoke = vi.fn(async (method: string, args?: unknown[]) => {
      if (method === 'input-save') {
        const req = (args?.[0] ?? {}) as { kind?: string; enabled?: boolean };
        if (req.kind === 'image') imageEnabled = Boolean(req.enabled);
      }
      return makeSettings({
        inputs: [
          { kind: 'image', declared: true, available: true, enabled: imageEnabled },
          { kind: 'audio', declared: true, available: true, enabled: true },
          { kind: 'video', declared: true, available: true, enabled: true },
          { kind: 'file', declared: true, available: true, enabled: true },
        ],
      });
    });

    const fx = await mountPanel(invoke, { initialHostImageChecked: true });
    cleanups.push(fx.dispose);

    // 1. Toggle OFF in model-settings -> host switch flips immediately and input-save persists.
    const panelImage = findPanelToggle(fx.root, '接受图片');
    panelImage.checked = false;
    panelImage.dispatchEvent(new Event('change'));
    expect(fx.hostImageSwitch.checked).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(imageEnabled).toBe(false);
    expect(fx.hostImageSwitch.checked).toBe(false);
    expect(findPanelToggle(fx.root, '接受图片').checked).toBe(false);

    // 2. Toggle ON directly on host switch -> input-save persists and model-settings switch updates.
    fx.hostImageSwitch.checked = true;
    fx.hostImageSwitch.dispatchEvent(new Event('change'));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(imageEnabled).toBe(true);
    expect(fx.hostImageSwitch.checked).toBe(true);
    expect(findPanelToggle(fx.root, '接受图片').checked).toBe(true);
  });

  it('serializes rapid toggles, prevents stale refresh clobber, and recovers cleanly after an error', async () => {
    let imageEnabled = true;
    let audioEnabled = true;
    const deferredSaves: Array<{ resolve: (val: ModelSettings) => void; reject: (err: Error) => void; args: Record<string, unknown> }> = [];

    const currentSnapshot = () => makeSettings({
      inputs: [
        { kind: 'image', declared: true, available: true, enabled: imageEnabled },
        { kind: 'audio', declared: true, available: true, enabled: audioEnabled },
        { kind: 'video', declared: true, available: true, enabled: true },
        { kind: 'file', declared: true, available: true, enabled: true },
      ],
    });

    const invoke = vi.fn((method: string, args?: unknown[]) => {
      if (method === 'pricing-state') {
        return Promise.resolve(currentSnapshot());
      }
      if (method === 'input-save') {
        return new Promise<ModelSettings>((resolve, reject) => {
          deferredSaves.push({ resolve, reject, args: ((args?.[0] ?? {}) as Record<string, unknown>) });
        });
      }
      return Promise.reject(new Error(`Unexpected method: ${method}`));
    });

    const fx = await mountPanel(invoke, { initialHostImageChecked: true });
    cleanups.push(fx.dispose);

    const imgToggle = findPanelToggle(fx.root, '接受图片');
    const audioToggle = findPanelToggle(fx.root, '接受音频');

    // Rapid clicks on Image (seq=1) and Audio (seq=2) before either finishes.
    imgToggle.checked = false;
    imgToggle.dispatchEvent(new Event('change'));
    audioToggle.checked = false;
    audioToggle.dispatchEvent(new Event('change'));

    // Only the first queued mutation is sent so far.
    await Promise.resolve();
    expect(deferredSaves).toHaveLength(1);
    expect(deferredSaves[0].args.kind).toBe('image');
    expect(fx.hostImageSwitch.checked).toBe(false);

    // Background polling refresh during mutation must NOT run or overwrite state.
    fx.intervals[0]();
    await Promise.resolve();
    expect(invoke.mock.calls.filter(c => c[0] === 'pricing-state')).toHaveLength(1);

    // Resolve Image=false -> Audio=false now dispatches.
    imageEnabled = false;
    deferredSaves[0].resolve(currentSnapshot());
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(deferredSaves).toHaveLength(2);
    expect(deferredSaves[1].args.kind).toBe('audio');

    // Reject Audio mutation -> error shows, Image stays false, Audio reverts to true and is interactive!
    deferredSaves[1].reject(new Error('save failed'));
    await new Promise(resolve => setTimeout(resolve, 10));

    const newImg = findPanelToggle(fx.root, '接受图片');
    const newAudio = findPanelToggle(fx.root, '接受音频');
    expect(newImg.checked).toBe(false);
    expect(fx.hostImageSwitch.checked).toBe(false);
    expect(newAudio.checked).toBe(true);
    expect(newAudio.disabled).toBe(false);
    expect(fx.root.querySelector('.msgline.bad')?.textContent).toContain('save failed');

    // Subsequent click works immediately (nothing stuck in saving=true).
    newAudio.checked = false;
    newAudio.dispatchEvent(new Event('change'));
    await Promise.resolve();
    expect(deferredSaves).toHaveLength(3);
    audioEnabled = false;
    deferredSaves[2].resolve(currentSnapshot());
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(findPanelToggle(fx.root, '接受音频').checked).toBe(false);
  });

  it('displays Free (32K) and Plus (128K) context window warnings and reacts to panel-sync updates', async () => {
    let settings = makeSettings({
      configuredContextWindow: null,
      robinRoute: {
        plan: 'Free',
        userTier: 'TIER_BASIC',
        contextHint: {
          tier: 'free',
          planLabel: 'Free',
          recommendedTokens: 32_768,
          limitLabel: '32K',
        },
      },
    });

    const invoke = vi.fn(async () => settings);
    const fx = await mountPanel(invoke, { initialHostImageChecked: true, instanceName: 'tier-inst' });
    cleanups.push(fx.dispose);

    const notice = fx.root.querySelector('.ggw-tier-notice')!;
    expect(notice.hidden).toBe(false);
    expect(notice.classList.contains('warn')).toBe(true);
    expect(notice.textContent).toContain('32K');
    expect(notice.textContent).toContain('32768');

    // Configured too high -> still warning showing configured size.
    settings = makeSettings({
      configuredContextWindow: 1_000_000,
      robinRoute: settings.robinRoute,
    });
    broadcastPanelSync({ kind: 'gateway', instanceName: 'tier-inst', protocol: 'robin', isOfficialGemini: false, authMode: 'oauth', authEnabled: true });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(notice.classList.contains('warn')).toBe(true);
    expect(notice.textContent).toContain('1000000');

    // Adjusted to 32768 -> turns ok.
    settings = makeSettings({
      configuredContextWindow: 32_768,
      robinRoute: settings.robinRoute,
    });
    broadcastPanelSync({ kind: 'quota', instanceName: 'tier-inst', source: 'quota' });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(notice.classList.contains('ok')).toBe(true);
    expect(notice.classList.contains('warn')).toBe(false);

    // Switch to Plus account with 200K configured -> warns 128K (131072).
    settings = makeSettings({
      configuredContextWindow: 200_000,
      robinRoute: {
        plan: 'Plus',
        userTier: 'TIER_PLUS',
        contextHint: {
          tier: 'plus',
          planLabel: 'Plus',
          recommendedTokens: 131_072,
          limitLabel: '128K',
        },
      },
    });
    broadcastPanelSync({ kind: 'quota', instanceName: 'tier-inst', source: 'auth' });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(notice.classList.contains('warn')).toBe(true);
    expect(notice.textContent).toContain('128K');
    expect(notice.textContent).toContain('131072');
  });

  it('visually clears host image switch on unavailable models without emitting a false draft opt-out', async () => {
    let settings = makeSettings();
    const invoke = vi.fn(async () => settings);
    const fx = await mountPanel(invoke, { initialHostImageChecked: false, instanceName: 'tts-inst' });
    cleanups.push(fx.dispose);

    expect(fx.hostImageSwitch.checked).toBe(true);
    expect(fx.hostChanges).toEqual([true]);

    // User temporarily types a TTS-only model whose image input is undeclared/unavailable.
    settings = makeSettings({
      model: 'gemini-2.5-pro-preview-tts',
      inputs: [
        { kind: 'image', declared: false, available: false, enabled: false },
        { kind: 'audio', declared: false, available: false, enabled: false },
        { kind: 'video', declared: false, available: false, enabled: false },
        { kind: 'file', declared: false, available: false, enabled: false },
      ],
    });
    fx.hostModelInput.value = 'gemini-2.5-pro-preview-tts';
    fx.hostModelInput.dispatchEvent(new Event('change'));
    await new Promise(resolve => setTimeout(resolve, 10));

    // Checkbox visually updates to false, without dispatching a change event that would set entry.multimodal = false.
    expect(fx.hostImageSwitch.checked).toBe(false);
    expect(fx.hostChanges).toEqual([true]);
  });

  it('displays objective routing mismatch wording without false-warning on 3.5 Flash-Lite auto attribution', async () => {
    let settings = makeSettings({
      model: 'gemini-3.5-flash-lite',
      robinRoute: {
        plan: 'Pro',
        userTier: 'TIER1',
        requestedModeCategory: 6,
        requestedThinkingLevel: 2,
        officialEntitled: true,
        officialLabel: '3.5 Flash-Lite (mode 6)',
        lastAttribution: 'Used auto model selection',
        lastResolvedModeCategory: 6,
        lastResolvedThinkingLevel: 2,
        routeMismatch: false,
        downgraded: false,
      },
    });
    const invoke = vi.fn(async () => settings);
    const fx = await mountPanel(invoke, { initialHostImageChecked: true, initialHostModel: 'gemini-3.5-flash-lite' });
    cleanups.push(fx.dispose);

    const routeNote = fx.root.querySelector('.ggw-route-note')!;
    expect(routeNote.textContent).toContain('账号已下发：3.5 Flash-Lite (mode 6)');
    expect(routeNote.textContent).toContain('Used auto model selection');
    expect(routeNote.textContent).not.toContain('实际路由与所选不符');
    expect(routeNote.textContent).not.toContain('降级');

    settings = makeSettings({
      model: 'gemini-4-neon',
      robinRoute: {
        plan: 'Free',
        userTier: 'TIER_BASIC',
        requestedModeCategory: 3,
        requestedThinkingLevel: 2,
        officialEntitled: false,
        lastAttribution: 'Used 3.1 Pro model',
        lastResolvedModeCategory: 3,
        lastResolvedThinkingLevel: 1,
        routeMismatch: true,
        routeMismatchDetail: 'mode 3 -> Used 3.1 Pro model',
        downgraded: true,
      },
    });
    fx.hostModelInput.value = 'gemini-4-neon';
    fx.hostModelInput.dispatchEvent(new Event('change'));
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(routeNote.textContent).toContain('未在当前账号下发列表中（实际路由取决于后端账号策略）');
    expect(routeNote.textContent).toContain('实际路由与所选不符');
    expect(routeNote.textContent).not.toContain('降级');
    expect(routeNote.title).toContain('路由差异明细：mode 3 -> Used 3.1 Pro model');
  });

  it('explains legacy migration without offering an unlisted model', async () => {
    let settings = makeSettings({
      model: 'gemini-3.5-flash-lite',
      robinRoute: {
        plan: 'Free',
        userTier: 'TIER_BASIC',
        requestedModeCategory: 6,
        requestedThinkingLevel: 2,
        officialEntitled: true,
        officialLabel: '3.5 Flash-Lite (mode 6)',
        officialModeCategories: [6],
        contextHint: {
          tier: 'free',
          planLabel: 'Free',
          recommendedTokens: 32_768,
          limitLabel: '32K',
        },
      },
    });
    const invoke = vi.fn(async () => settings);
    const fx = await mountPanel(invoke, { initialHostImageChecked: true, initialHostModel: 'gemini-3.5-flash-lite' });
    cleanups.push(fx.dispose);
    const bar = fx.root.querySelector('.ggw-manual-route')!;
    expect(bar.hidden).toBe(true);
    expect(bar.querySelector('button')).toBeFalsy();
    settings = {...settings, model:'gemini-4-hydrogen'};
    fx.hostModelInput.value=settings.model;
    fx.hostModelInput.dispatchEvent(new Event('change'));
    await vi.waitFor(()=>expect(bar.hidden).toBe(false));
    expect(bar.hidden).toBe(false);
    expect(bar.querySelector('.ggw-manual-route-text')!.textContent).toContain('Helium');
  });

  it('renders historical media policy controls for Official API / Web2API and read-only note for Robin', async () => {
    let settings = makeSettings({
      model: 'gemini-2.5-pro',
      protocol: 'gemini',
      isOfficialGemini: true,
      historyMedia: 'auto',
      effectiveHistoryMedia: 'all',
      mirrorSubscriptionSpend: null,
      estimateRobinTokens: null,
    });
    const invoke = vi.fn(async (method: string, args?: unknown[]) => {
      if (method === 'history-media-save') {
        const mode = String(((args?.[0] ?? {}) as Record<string, unknown>).mode ?? 'auto') as 'auto' | 'latest' | 'all';
        settings = makeSettings({
          ...settings,
          historyMedia: mode,
          effectiveHistoryMedia: mode === 'auto' ? 'all' : mode,
        });
      }
      return settings;
    });

    const fx = await mountPanel(invoke, { initialHostImageChecked: true, initialHostModel: 'gemini-2.5-pro' });
    cleanups.push(fx.dispose);

    const box = fx.root.querySelector('.ggw-history-media')!;
    expect(box.hidden).toBe(false);
    expect(box.querySelector('input[type="range"]')).toBeNull();
    expect(box.querySelector('.ggw-tag')!.textContent).toContain('保留历史');
    expect(box.querySelector('button[data-history-media="auto"]')!.getAttribute('aria-checked')).toBe('true');

    const latestBtn = box.querySelector('button[data-history-media="latest"]')!;
    latestBtn.dispatchEvent(new Event('click'));
    await new Promise(resolve => setTimeout(resolve, 15));

    expect(invoke).toHaveBeenCalledWith('history-media-save', [{ name: 'gemini-main', mode: 'latest' }]);
    expect(box.querySelector('.ggw-tag')!.textContent).toContain('仅发本轮');
    expect(box.querySelector('button[data-history-media="latest"]')!.getAttribute('aria-checked')).toBe('true');

    // Robin shows quiet read-only note without segmented buttons
    settings = makeSettings({ protocol: 'robin', historyMedia: 'auto', effectiveHistoryMedia: 'latest' });
    fx.intervals[0]();
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(box.hidden).toBe(false);
    expect(box.classList.contains('is-note')).toBe(true);
    expect(box.querySelectorAll('button')).toHaveLength(0);

    // Hides completely when all media inputs are disabled
    settings = makeSettings({
      protocol: 'gemini',
      attachmentsEnabled: false,
      inputs: settings.inputs.map(item => ({ ...item, enabled: false })),
    });
    fx.intervals[0]();
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(box.hidden).toBe(true);
  });

  it('previews the Robin file count, commits once on change and restores the saved count on failure', async () => {
    let limit = 4;
    let configuredContextWindow = 32_768;
    const invoke = vi.fn(async (method: string, args?: unknown[]) => {
      if (method === 'robin-attachment-limit-save') {
        const next = (args?.[0] as { limit: number }).limit;
        if (next === 2) throw new Error('save failed');
        limit = next;
      }
      return makeSettings({ configuredContextWindow, robinAttachmentLimit: { value: limit, max: 10, totalMiB: 20 } });
    });
    const fx = await mountPanel(invoke);
    cleanups.push(fx.dispose);
    const box = fx.root.querySelector('.ggw-history-media')!;
    const slider = box.querySelector('input[type="range"]')!;
    const count = box.querySelector('.ggw-attachment-count')!;
    expect([slider.min, slider.max, slider.step, slider.value]).toEqual(['1', '10', '1', '4']);
    expect(box.querySelector('.tdesc')?.textContent).toContain('20 MiB');
    invoke.mockClear();
    for (const n of ['5', '8', '10']) {
      slider.value = n;
      slider.dispatchEvent(new Event('input'));
      expect(count.textContent).toBe(`${n} 件`);
      expect(slider.getAttribute('aria-valuetext')).toBe(`${n} 件`);
    }
    expect(invoke).not.toHaveBeenCalled();
    configuredContextWindow *= 2;
    fx.intervals[0]();
    await Promise.resolve();
    expect(slider.value).toBe('10');
    invoke.mockClear();
    slider.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(limit).toBe(10));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('robin-attachment-limit-save', [{ name: 'gemini-main', limit: 10 }]);
    expect(box.querySelector('input[type="range"]')).toBe(slider);
    slider.value = '2';
    slider.dispatchEvent(new Event('input'));
    slider.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(slider.value).toBe('10'));
    expect(count.textContent).toBe('10 件');
  });

  it('keeps quota consent dormant in strict mode and distinguishes Auto from a named attribution', async () => {
    let strict = false;
    const fx = await mountPanel(async (method:string,args?:unknown[])=>{
      if (method==='robin-routing-save') strict = (args![0] as {enabled:boolean}).enabled;
      return makeSettings({routing:{strict, quotaAuto:true,receipt:{
        preference:'gemini-helium',effective:'gemini-auto',reason:'free',attribution:'Used auto model selection',
        requestedLevel:2,resolvedLevel:1,verification:'confirmed',completed:true,delivered:true,
      }}});
    });
    cleanups.push(fx.dispose);
    const switches = () => fx.root.querySelectorAll('.ggw-option-list input.connection-switch');
    const [lock, consent] = switches();
    expect(fx.root.querySelector('.ggw-last-route')!.textContent).toContain('具体模型未披露');
    expect(consent.checked).toBe(true);
    lock.checked=true;
    lock.dispatchEvent(new Event('change'));
    await vi.waitFor(()=>expect(switches()[0].checked && !switches()[0].disabled).toBe(true));
    expect(switches()[1].checked).toBe(true);
    expect(switches()[1].disabled).toBe(true);
  });

  it('renders grouped Robin switches with uniform controls and dispatches robin-session-save and quota-telemetry-save cleanly', async () => {
    let stateful = false;
    let telemetry = false;
    let estimate = true;
    let mirror = false;
    const invoke = vi.fn(async (method: string, args?: unknown[]) => {
      const req = (args?.[0] ?? {}) as { enabled?: boolean };
      if (method === 'robin-session-save') stateful = Boolean(req.enabled);
      if (method === 'quota-telemetry-save') telemetry = Boolean(req.enabled);
      if (method === 'pricing-estimate') estimate = Boolean(req.enabled);
      if (method === 'pricing-mirror') mirror = Boolean(req.enabled);
      return makeSettings({
        robinStatefulSession: stateful,
        robinQuotaTelemetry: telemetry,
        estimateRobinTokens: estimate,
        mirrorSubscriptionSpend: mirror,
      });
    });

    const fx = await mountPanel(invoke, { initialHostImageChecked: true });
    cleanups.push(fx.dispose);

    const list = fx.root.querySelector('.ggw-option-list');
    expect(list).toBeTruthy();
    const rows = list!.querySelectorAll('.ggw-option-row');
    expect(rows).toHaveLength(4);

    const switches = list!.querySelectorAll('input.connection-switch');
    expect(switches).toHaveLength(4);
    expect(switches[0].checked).toBe(false);
    expect(switches[1].checked).toBe(false);
    expect(switches[2].checked).toBe(true);
    expect(switches[3].checked).toBe(false);

    // Zero Unicode emoji in Robin option hints
    expect(list!.querySelectorAll('.ggw-option-desc').every(el => !el.textContent.includes('⚠'))).toBe(true);

    // Toggle stateful continuation ON -> invokes robin-session-save
    switches[0].checked = true;
    switches[0].dispatchEvent(new Event('change'));
    await new Promise(resolve => setTimeout(resolve, 15));

    expect(invoke).toHaveBeenCalledWith('robin-session-save', [{
      name: 'gemini-main',
      model: 'gemini-robin-fast',
      enabled: true,
    }]);
    expect(fx.root.querySelectorAll('.ggw-option-list input.connection-switch')[0].checked).toBe(true);

    // Toggle Local quota delta telemetry ON -> invokes quota-telemetry-save
    const nextSwitches = fx.root.querySelectorAll('.ggw-option-list input.connection-switch');
    nextSwitches[1].checked = true;
    nextSwitches[1].dispatchEvent(new Event('change'));
    await new Promise(resolve => setTimeout(resolve, 15));

    expect(invoke).toHaveBeenCalledWith('quota-telemetry-save', [{
      name: 'gemini-main',
      model: 'gemini-robin-fast',
      enabled: true,
    }]);
    expect(fx.root.querySelectorAll('.ggw-option-list input.connection-switch')[1].checked).toBe(true);
  });

  it('returns from mount() immediately without blocking on initial pricing-state and uses low-frequency 30s fallback polling', async () => {
    let resolveInitial!: (settings: ModelSettings) => void;
    const invoke = vi.fn((_method: string) => new Promise<ModelSettings>(resolve => {
      resolveInitial = resolve;
    }));

    const fx = await mountPanel(invoke, { initialHostImageChecked: true, waitInitialRefresh: false });
    cleanups.push(fx.dispose);

    // mount() resolved while initial pricing-state RPC is still in flight.
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0][0]).toBe('pricing-state');
    expect(fx.intervalMs).toEqual([30_000]);

    resolveInitial(makeSettings({ model: 'gemini-4-neon' }));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(fx.root.querySelector('.ggw-model-label')?.textContent).toContain('gemini-4-neon');
  });

  it('hoists host Fetch Models bar above Model input and folds optional numeric generation parameters into a collapsed drawer', async () => {
    const panelUrl = new URL('../src/webui/model-panel.ts', import.meta.url).href;
    const { modelSettingsPanel } = await import(panelUrl) as {
      modelSettingsPanel: { mount: (ctx: unknown) => Promise<void> };
    };

    const flow = new FakeElement('div', 'connection-flow');
    const stepModel = new FakeElement('div', 'connection-step');
    const secModel = new FakeElement('div', 'connection-section');
    const bodyModel = new FakeElement('div', 'foldbody');

    const modelField = new FakeElement('div', 'connection-field');
    const hostModelInput = new FakeElement('input');
    hostModelInput.type = 'text';
    hostModelInput.value = 'gemini-4-neon';
    modelField.append(hostModelInput);

    const fetchRow = new FakeElement('div', 'rowbar connection-test');
    fetchRow.append(new FakeElement('button', undefined, '获取模型列表'));

    const reasoningField = new FakeElement('div', 'connection-field');
    reasoningField.append(new FakeElement('select'));

    const makeNumField = (initialValue: string) => {
      const wrap = new FakeElement('div', 'connection-field');
      const input = new FakeElement('input');
      input.type = 'number';
      input.value = initialValue;
      wrap.append(input);
      return { wrap, input };
    };
    const tempField = makeNumField('');
    const maxTokensField = makeNumField('');
    const outputNote = new FakeElement('div', 'msgline');
    const contextField = makeNumField('1048576');
    const windowNote = new FakeElement('div', 'msgline');

    const imageToggleWrap = new FakeElement('div', 'connection-toggle');
    const hostImageSwitch = new FakeElement('input', 'connection-switch');
    hostImageSwitch.type = 'checkbox';
    imageToggleWrap.append(hostImageSwitch);

    bodyModel.append(
      modelField,
      fetchRow,
      reasoningField,
      tempField.wrap,
      maxTokensField.wrap,
      outputNote,
      contextField.wrap,
      windowNote,
      imageToggleWrap,
    );
    secModel.append(bodyModel);
    stepModel.append(secModel);

    const stepCustom = new FakeElement('div', 'connection-step');
    const root = new FakeElement('div');
    stepCustom.append(root);
    flow.append(stepModel, stepCustom);

    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    const invoke = vi.fn(async () => makeSettings({ model: 'gemini-4-neon', configuredContextWindow: 1048576 }));

    await modelSettingsPanel.mount({
      root,
      ui: createMockUi(),
      language: 'zh',
      scope: { instance: 'gemini-main' },
      signal: controller.signal,
      invoke,
      interval: () => {},
      guardLeave: () => {},
    });
    await new Promise(resolve => setTimeout(resolve, 10));

    // 1. Fetch Models row is moved ahead of the Model input row.
    expect(bodyModel.children[0]).toBe(fetchRow);
    expect(bodyModel.children[1]).toBe(modelField);
    expect(bodyModel.children[2]).toBe(reasoningField);

    // 2. Optional numeric fields + sibling msgline notes are folded inside a collapsed drawer.
    const advWrap = bodyModel.querySelector('.ggw-host-advanced');
    expect(advWrap).toBeTruthy();
    const advFold = advWrap!.querySelector('details.ggw-fold')!;
    expect(advFold).toBeTruthy();
    expect(advFold.open).toBe(false);
    expect(advFold.querySelectorAll('input[type="number"]')).toHaveLength(3);
    expect(advFold.querySelectorAll('.msgline')).toHaveLength(2);
    // Numeric fields are no longer direct children of bodyModel.
    expect(bodyModel.children.includes(tempField.wrap)).toBe(false);
    expect(bodyModel.children.includes(contextField.wrap)).toBe(false);

    // 3. Live "已自定义" badge tracks whether any numeric field has a value.
    const advTail = advFold.querySelector('.ggw-fold-tail')!;
    expect(advTail.querySelector('.ggw-tag')?.textContent).toBe('已自定义');
    contextField.input.value = '';
    contextField.input.dispatchEvent(new Event('change'));
    expect(advTail.children).toHaveLength(0);
    tempField.input.value = '0.7';
    tempField.input.dispatchEvent(new Event('input'));
    expect(advTail.querySelector('.ggw-tag')?.textContent).toBe('已自定义');
  });

  it('marks and syncs v0.2.29+ host Yes/No <select> image dropdown without touching reasoning <select>', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync(new URL('../src/webui/style.css', import.meta.url), 'utf8');
    expect(css).toContain('.connection-flow:has(.ggw-input-switches > .connection-toggle)');
    expect(css).toContain('[data-ggw-host-image="1"]');
    expect(css).toContain('option[value="true"]:first-child + option[value="false"]:last-child');

    const panelUrl = new URL('../src/webui/model-panel.ts', import.meta.url).href;
    const { modelSettingsPanel } = await import(panelUrl) as {
      modelSettingsPanel: { mount: (ctx: unknown) => Promise<void> };
    };

    const flow = new FakeElement('div', 'connection-flow');
    const stepModel = new FakeElement('div', 'connection-step');
    const secModel = new FakeElement('div', 'connection-section');
    const bodyModel = new FakeElement('div', 'foldbody');

    const modelField = new FakeElement('div', 'connection-field connection-model-row');
    const modelLabel = new FakeElement('label', 'fieldrow');
    const hostModelInput = new FakeElement('input', 'field');
    hostModelInput.type = 'text';
    hostModelInput.value = 'gemini-4-neon';
    modelLabel.append(new FakeElement('span', 'fieldlabel', '模型'), hostModelInput);
    modelField.append(modelLabel);

    const makeSelectRow = (label: string, options: Array<[string, string]>, initial: string) => {
      const row = new FakeElement('label', 'fieldrow');
      const select = new FakeElement('select', 'field');
      for (const [val, text] of options) {
        const opt = new FakeElement('option', null, text);
        opt.value = val;
        select.append(opt);
      }
      select.value = initial;
      row.append(new FakeElement('span', 'fieldlabel', label), select);
      return { row, select };
    };

    const reasoning = makeSelectRow('推理强度', [['medium', '思考 · 标准'], ['high', '思考 · 深入']], 'medium');
    const hostImage = makeSelectRow('接受图片', [['true', '是'], ['false', '否']], 'false');
    const selectChanges: string[] = [];
    hostImage.select.addEventListener('change', () => {
      selectChanges.push(hostImage.select.value);
    });

    bodyModel.append(modelField, reasoning.row, hostImage.row);
    secModel.append(bodyModel);
    stepModel.append(secModel);

    const stepPanel = new FakeElement('div', 'connection-step');
    const secPanel = new FakeElement('div', 'connection-section');
    const bodyPanel = new FakeElement('div', 'foldbody');
    const root = new FakeElement('div');
    bodyPanel.append(root);
    secPanel.append(bodyPanel);
    stepPanel.append(secPanel);
    flow.append(stepModel, stepPanel);

    let imageEnabled = true;
    let currentSettings = () => makeSettings({
      model: hostModelInput.value,
      inputs: [
        { kind: 'image', declared: true, available: true, enabled: imageEnabled },
        { kind: 'audio', declared: true, available: true, enabled: true },
        { kind: 'video', declared: true, available: true, enabled: true },
        { kind: 'file', declared: true, available: true, enabled: true },
      ],
    });
    const invoke = vi.fn(async (method: string, args?: unknown[]) => {
      if (method === 'input-save') {
        const req = (args?.[0] ?? {}) as { kind?: string; enabled?: boolean };
        if (req.kind === 'image') imageEnabled = Boolean(req.enabled);
      }
      return currentSettings();
    });

    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    await modelSettingsPanel.mount({
      root,
      ui: createMockUi(),
      language: 'zh',
      scope: { instance: 'gemini-main' },
      signal: controller.signal,
      invoke,
      interval: () => ({ dispose: () => {} }),
      guardLeave: () => {},
    });
    await new Promise(resolve => setTimeout(resolve, 10));

    // Only the boolean image row is tagged; reasoning select is untouched.
    expect(hostImage.row.dataset.ggwHostImage).toBe('1');
    expect(reasoning.row.dataset.ggwHostImage).toBeUndefined();
    expect(hostImage.select.value).toBe('true');
    expect(selectChanges).toEqual(['true']);

    // Panel Image toggle OFF -> host <select> flips to "false" and persists via input-save.
    const panelImage = findPanelToggle(root, '接受图片');
    panelImage.checked = false;
    panelImage.dispatchEvent(new Event('change'));
    expect(hostImage.select.value).toBe('false');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(imageEnabled).toBe(false);
    expect(selectChanges).toEqual(['true', 'false']);

    // Host <select> changed to "true" -> persists via input-save and flips panel switch ON.
    hostImage.select.value = 'true';
    hostImage.select.dispatchEvent(new Event('change'));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(imageEnabled).toBe(true);
    expect(findPanelToggle(root, '接受图片').checked).toBe(true);

    // Unavailable TTS model sets select visually to "false" without emitting a draft opt-out change event.
    const changesBeforeTts = selectChanges.length;
    currentSettings = () => makeSettings({
      model: 'gemini-2.5-pro-preview-tts',
      inputs: [
        { kind: 'image', declared: false, available: false, enabled: false },
        { kind: 'audio', declared: false, available: false, enabled: false },
        { kind: 'video', declared: false, available: false, enabled: false },
        { kind: 'file', declared: false, available: false, enabled: false },
      ],
    });
    hostModelInput.value = 'gemini-2.5-pro-preview-tts';
    hostModelInput.dispatchEvent(new Event('change'));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(hostImage.select.value).toBe('false');
    expect(selectChanges).toHaveLength(changesBeforeTts);
  });
});
