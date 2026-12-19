import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayClient } from '../src/client.ts';
import { GatewayControl } from '../src/control.ts';
import { configuration } from '../src/options.ts';
import { GatewayError } from '../src/queue.ts';
import * as robin from '../src/robin-grpc.ts';

const neon = 'gemini-4-neon';
const entry: LLMProviderEntry = {
  kind: 'gemini-gateway', baseUrl: 'https://gateway.test',
  spec: { model: neon, thinking: true }, options: { protocol: 'robin', authMode: 'oauth', strictModelRouting: true },
};
const host = { secret: () => '' };
const dirs: string[] = [];

function setup(accounts: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'robin-directory-'));
  dirs.push(dir);
  const ctrl = new GatewayControl(dir);
  vi.spyOn(ctrl.auth, 'listAccounts').mockReturnValue(accounts.map((id, i) => ({
    id, expiresAt: Date.now() + 3_600_000, isPrimary: i === 0, addedAt: new Date(i).toISOString(), termsStatus: 'accepted',
  })));
  vi.spyOn(ctrl.auth, 'primaryAccountId').mockReturnValue(accounts[0]);
  vi.spyOn(ctrl.auth, 'accessTokenFor').mockImplementation(async id => id);
  vi.spyOn(ctrl, 'authEnabled').mockReturnValue(true);
  return ctrl;
}

function status(mode: number, entitled: boolean, hasEntitlementPolicy = true): robin.RobinUserStatus {
  return {
    hasEntitlementPolicy, fetchedAt: new Date().toISOString(), thinkingOptions: [],
    modes: [{ title: 'Neon', modelName: '4 Neon', modelId: neon, modeCategory: mode, entitled }],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('strict account-local Robin mode selection', () => {
  it('limits four-account fanout, prefers an exact name, and migrates only if exact is gone',async()=>{
    const ids=['A','B','C','D'];
    const ctrl=setup(ids);
    let active=0,peak=0,exact=true;
    const read=vi.spyOn(robin,'queryRobinUserStatus').mockImplementation(async opts=>{
      peak=Math.max(++active,peak);
      await Promise.resolve();
      active--;
      const result=status(1,true);
      result.modes[0].modelId=exact && opts.headers.get('Authorization')==='Bearer D'?'gemini-4-hydrogen':'gemini-helium';
      return result;
    });
    await ctrl.refreshDirectories(entry,host,ids,true);
    expect(peak).toBe(3);
    expect(await ctrl.selectCatalogAccounts(entry,host,'gemini-4-hydrogen')).toEqual(['D']);
    expect(read).toHaveBeenCalledTimes(4);
    exact=false;
    await ctrl.refreshDirectories(entry,host,ids,true);
    expect(await ctrl.selectCatalogAccounts(entry,host,'gemini-4-hydrogen')).toHaveLength(4);
    await expect(ctrl.selectCatalogAccounts(entry,host,'gemini-unknown')).rejects.toThrow(/409/);
  });
  it('cancels a waiter without destroying another caller’s directory refresh',async()=>{
    const ctrl=setup(['A']);
    const reply=Promise.withResolvers<robin.RobinUserStatus>();
    const read=vi.spyOn(robin,'queryRobinUserStatus').mockReturnValue(reply.promise);
    const abort=new AbortController();
    const first=ctrl.queryUserStatus(entry,host,abort.signal,true,'A');
    const other=ctrl.queryUserStatus(entry,host,undefined,true,'A');
    abort.abort();
    await expect(first).rejects.toThrow();
    reply.resolve(status(3,true));
    expect((await other)?.modes[0].modeCategory).toBe(3);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('expires failed catalogs and excludes untrusted model and identity fields from diagnostics',async()=>{
    const ctrl=setup(['private-account']);
    const source=status(3,true);
    source.modes.push({...source.modes[0],modelId:'private-model',title:'private-title'});
    const read=vi.spyOn(robin,'queryRobinUserStatus').mockResolvedValueOnce(source).mockRejectedValue(Error('private-error'));
    await ctrl.queryUserStatus(entry,host,undefined,true,'private-account');
    expect(ctrl.strictCatalogMode(neon,'private-account')).toBe(3);
    await ctrl.refreshDirectories(entry,host,['private-account'],true);
    expect(ctrl.strictCatalogMode(neon,'private-account')).toBeUndefined();
    expect(ctrl.catalogDiagnostics()[0].state).toBe('failed');
    expect(JSON.stringify(ctrl.catalogDiagnostics())).not.toContain('private-');
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('labels a catalog-only wire response as lacking entitlement evidence', () => {
    const row = Buffer.concat([robin.stringField(3, '4 Neon'), robin.varintField(23, 3)]);
    const decoded = robin.decodeRobinUserStatus(robin.lengthDelimited(17, row));
    expect(decoded.hasEntitlementPolicy).toBe(false);
    expect(decoded.modes).toContainEqual(expect.objectContaining({ modelId: neon, modeCategory: 3 }));
  });

  it('prefers fresh permissions over display-only catalogs and excludes explicitly unavailable accounts', async () => {
    const ctrl = setup(['primary', 'allowed', 'denied']);
    const read = vi.spyOn(robin, 'queryRobinUserStatus')
      .mockResolvedValueOnce(status(18, true, false))
      .mockResolvedValueOnce(status(3, true))
      .mockResolvedValueOnce(status(3, false));
    for (const id of ['primary', 'allowed', 'denied']) await ctrl.queryUserStatus(entry, host, undefined, true, id);
    await expect(ctrl.pickStrictRobinAccounts(entry, host, 'failover', neon)).resolves.toEqual(['allowed']);
    expect(read).toHaveBeenCalledTimes(3);
    expect(ctrl.resolveDiscoveredModeCategory(neon, 'allowed', true)).toBe(3);
    expect(() => ctrl.resolveDiscoveredModeCategory(neon, 'denied', true)).toThrow(/unavailable/);
  });

  it('does not borrow another account\'s mode when the selected account has no catalog', async () => {
    const ctrl = setup(['primary', 'peer']);
    const read = vi.spyOn(robin, 'queryRobinUserStatus')
      .mockResolvedValueOnce(status(12, true, false))
      .mockRejectedValue(new Error('Directory temporarily offline'));
    await ctrl.queryUserStatus(entry, host, undefined, true, 'peer');
    await expect(ctrl.pickStrictRobinAccounts(entry, host, 'failover', neon)).resolves.toEqual(['primary']);
    expect(ctrl.resolveDiscoveredModeCategory(neon, 'primary', true)).toBeUndefined();
    expect(robin.resolveRobinMode(neon, true, 'high', ctrl.resolveDiscoveredModeCategory(neon, 'primary', true)))
      .toEqual({ modeCategory: 3, thinkingLevel: 2, smartModelSelection: false });
    expect(ctrl.resolveDiscoveredModeCategory(neon, 'primary')).toBeUndefined();
    await expect(ctrl.pickStrictRobinAccounts(entry, host, 'failover', 'gemini-no-such-model')).rejects.toThrow(/No suitable/);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('shares one cold-start directory check and preserves the explicit primary within a verified tier', async () => {
    const ctrl = setup(['primary', 'backup']);
    const reply = Promise.withResolvers<robin.RobinUserStatus>();
    const read = vi.spyOn(robin, 'queryRobinUserStatus').mockReturnValue(reply.promise);
    const first = ctrl.pickStrictRobinAccounts(entry, host, 'failover', neon);
    const second = ctrl.pickStrictRobinAccounts(entry, host, 'failover', neon);
    reply.resolve(status(3, true));
    expect(await Promise.all([first, second])).toEqual([['primary'], ['primary']]);
    expect(read).toHaveBeenCalledTimes(1);
    await ctrl.queryUserStatus(entry, host, undefined, true, 'backup');
    expect(await ctrl.pickStrictRobinAccounts(entry, host, 'failover', neon)).toEqual(['primary', 'backup']);
  });

  it('does not generate on a single expressly disallowed account, even for a built-in model', async () => {
    const ctrl = setup(['primary']);
    const read = vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status(3, false));
    await expect(ctrl.pickStrictRobinAccounts(entry, host, 'failover', neon)).rejects.toThrow(/No suitable/);
    await expect(ctrl.pickStrictRobinAccounts(entry, host, 'failover', neon)).rejects.toThrow(/No suitable/);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('checks a manually selected Hydrogen against the Free account entitlement directory', async () => {
    const ctrl = setup(['free']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue({
      ...status(6, true), policy: 'Free',
      modes: [{ title: 'Flash-Lite', modelName: '3.5 Flash-Lite', modelId: 'gemini-3.5-flash-lite',
        modeCategory: 6, entitled: true }],
    });
    await ctrl.queryUserStatus(entry, host, undefined, true, 'free');
    await expect(ctrl.pickStrictRobinAccounts(entry, host, 'failover', 'gemini-4-hydrogen'))
      .rejects.toMatchObject({ status: 400 });
    expect(ctrl.pickAccountOrder('failover', 'gemini-4-hydrogen')).toEqual(['free']);
  });

  it('refreshes expired permissions before treating a previous denial as current', async () => {
    const ctrl = setup(['primary']);
    const now = Date.now();
    const read = vi.spyOn(robin, 'queryRobinUserStatus')
      .mockResolvedValueOnce(status(3, false))
      .mockResolvedValueOnce(status(3, true));
    await ctrl.queryUserStatus(entry, host, undefined, true, 'primary');
    vi.spyOn(Date, 'now').mockReturnValue(now + 360_000);
    expect(await ctrl.pickStrictRobinAccounts(entry, host, 'failover', neon)).toEqual(['primary']);
    expect(ctrl.resolveDiscoveredModeCategory(neon, 'primary', true)).toBe(3);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('respects caller cancellation while a shared probe remains available to another caller', async () => {
    const ctrl = setup(['primary']);
    const reply = Promise.withResolvers<robin.RobinUserStatus>();
    const read = vi.spyOn(robin, 'queryRobinUserStatus').mockReturnValue(reply.promise);
    const controller = new AbortController();
    const first = ctrl.pickStrictRobinAccounts(entry, host, 'failover', neon, controller.signal);
    const other = ctrl.pickStrictRobinAccounts(entry, host, 'failover', neon);
    controller.abort(new Error('caller stopped'));
    await expect(first).rejects.toThrow('caller stopped');
    reply.resolve(status(3, true));
    await expect(other).resolves.toEqual(['primary']);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

const accepting = { ...entry, options: { ...entry.options, acceptRoutedOutput: true } };
describe('next-generation Robin account preferences', () => {
  it.each([
    { code: 502, detail: 'truncated frame', blocked: false },
    { code: 504, detail: 'local timeout', blocked: false },
    { code: 504, detail: 'upstream deadline', blocked: true },
    { code: 429, detail: 'rate limit', blocked: true },
    { code: 403, detail: 'denied', blocked: true },
    { code: 400, detail: 'accept our terms of service', blocked: true },
  ])('handles the next turn on a single account after $code $detail', async ({ code, detail, blocked }) => {
    const ctrl = setup(['A']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status(3, true));
    await ctrl.queryUserStatus(accepting, host, undefined, true, 'A');
    const failAttempt = async function* (options: robin.StreamRobinGrpcOptions) {
      if (detail === 'upstream deadline') options.onStreamSummary?.({
        sawCompleted: false, sawGrpcStatusOk: false, endedByIdleTimeout: false, endedByDeadline: 'upstream',
      });
      throw new GatewayError(code, 'generation', { detail });
    };
    const retriesTransport502 = code === 502 && !blocked;
    const rpc = vi.spyOn(robin, 'streamRobinGrpc').mockImplementationOnce(failAttempt);
    if (retriesTransport502) rpc.mockImplementationOnce(failAttempt);
    rpc.mockImplementation(async function* (options) {
      yield { text: 'Next turn', completed: true };
      options.onStreamSummary?.({ sawCompleted: true, sawGrpcStatusOk: true, endedByIdleTimeout: false });
    });
    const client = new GatewayClient({
      ...configuration(accepting), generationEndpoint: robin.ROBIN_GRPC_PROCESS_QUERY,
      robinTransientRetryDelayMs: 0,
      auth: {
        accessToken: async () => 'A', accessTokenFor: async id => id,
        selectAccounts: () => ctrl.pickStrictRobinAccounts(accepting, host, 'failover', neon),
        isAccountCoolingDown: id => ctrl.isAccountCoolingDown(id),
        onAccountFailure: (id, statusCode) => ctrl.markAccountCooldown(id, 90_000, 'HTTP ' + statusCode),
      },
    });
    const turn = async () => {
      const text: string[] = [];
      for await (const c of client.stream({ model: neon, contents: [{ role: 'user', parts: [{ text: 'ping' }] }] })) {
        for (const part of c.candidates?.[0]?.content?.parts ?? []) if (part.text) text.push(part.text);
      }
      return text.join('');
    };
    await expect(turn()).rejects.toMatchObject({ status: code });
    expect(ctrl.isAccountCoolingDown('A')).toBe(blocked);
    if (blocked) await expect(turn()).rejects.toMatchObject({ status: 503 });
    else await expect(turn()).resolves.toBe('Next turn');
    expect(rpc).toHaveBeenCalledTimes(blocked ? 1 : retriesTransport502 ? 3 : 2);
  });

  it('switches only after an accepted change, prefers the last usable account if both are demoted, and leaves hard limits in force', async () => {
    const ctrl = setup(['A', 'B']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status(3, true));
    for (const id of ['A', 'B']) await ctrl.queryUserStatus(accepting, host, undefined, true, id);
    const order = () => ctrl.pickStrictRobinAccounts(accepting, host, 'failover', neon);
    ctrl.recordRouting({ requestedModel: neon, requestedModeCategory: 3, requestedThinkingLevel: 2, resolvedModeCategory: 1,
      downgradeReason: 5, thoughtChars: 0, observedAt: new Date().toISOString() }, 'A', false);
    expect(await order()).toEqual(['A', 'B']);
    ctrl.rememberAcceptedRoute(neon, 'A', true);
    expect(await order()).toEqual(['B', 'A']);
    ctrl.rememberAcceptedRoute(neon, 'A', false);
    expect(await order()).toEqual(['B', 'A']);
    ctrl.rememberAcceptedRoute(neon, 'A', false, true);
    expect(await order()).toEqual(['A', 'B']);
    ctrl.rememberAcceptedRoute(neon, 'A', true);
    expect(ctrl.isAccountCoolingDown('A')).toBe(false);
    ctrl.rememberAcceptedRoute(neon, 'B', true);
    expect(await order()).toEqual(['B', 'A']);
    ctrl.markAccountCooldown('B', 300_000, 'HTTP 429');
    expect(await order()).toEqual(['A']);
    ctrl.markAccountCooldown('A', 300_000, 'HTTP 403');
    await expect(order()).rejects.toThrow(/No available Robin account/);
  });

  it('retains the next-request preference after a long idle interval', async () => {
    const ctrl = setup(['A', 'B']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status(3, true));
    await ctrl.queryUserStatus(accepting, host, undefined, true, 'A');
    ctrl.rememberAcceptedRoute(neon, 'A', true);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    for (const id of ['A', 'B']) await ctrl.queryUserStatus(accepting, host, undefined, true, id);
    ctrl.rememberAcceptedRoute(neon, 'A', false);
    expect(await ctrl.pickStrictRobinAccounts(accepting, host, 'failover', neon)).toEqual(['B', 'A']);
    ctrl.rememberAcceptedRoute(neon, 'B', false, true);
    expect(await ctrl.pickStrictRobinAccounts(accepting, host, 'failover', neon)).toEqual(['A', 'B']);
  });

  it('keeps the previous usable account when a catalog lists no entitled choice or lacks entitlement policy, using standard fixed wire mode', async () => {
    const ctrl = setup(['A', 'B']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status(19, false));
    for (const id of ['A', 'B']) await ctrl.queryUserStatus(accepting, host, undefined, true, id);
    ctrl.rememberAcceptedRoute(neon, 'B', true);
    expect(await ctrl.pickStrictRobinAccounts(accepting, host, 'failover', neon)).toEqual(['B']);
    expect(ctrl.resolveDiscoveredModeCategory(neon, 'B', true, true)).toBeUndefined();
    expect(() => ctrl.resolveDiscoveredModeCategory(neon, 'B', true)).toThrow(/unavailable/);
    await expect(ctrl.pickStrictRobinAccounts(accepting, host, 'failover', 'gemini-new-dynamic')).rejects.toThrow(/No suitable/);

    // Also verify catalog with hasEntitlementPolicy: false and no Neon entry falls back to standard fixed wire mode.
    const ctrlNoPolicy = setup(['A', 'B']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue({
      hasEntitlementPolicy: false,
      fetchedAt: new Date().toISOString(),
      thinkingOptions: [],
      modes: [{ title: 'Flash-Lite', modelName: '3.5 Flash-Lite', modelId: 'gemini-3.5-flash-lite', modeCategory: 6, entitled: true }],
    });
    for (const id of ['A', 'B']) await ctrlNoPolicy.queryUserStatus(accepting, host, undefined, true, id);
    ctrlNoPolicy.rememberAcceptedRoute(neon, 'A', true);
    expect(await ctrlNoPolicy.pickStrictRobinAccounts(accepting, host, 'failover', neon)).toEqual(['B']);
    expect(ctrlNoPolicy.resolveDiscoveredModeCategory(neon, 'B', true, true)).toBeUndefined();
    expect(robin.resolveRobinMode(neon, true, 'high', ctrlNoPolicy.resolveDiscoveredModeCategory(neon, 'B', true, true)))
      .toEqual({ modeCategory: 3, thinkingLevel: 2, smartModelSelection: false });
  });

  it('tries the next unknown account after one backup directory denied access', async () => {
    const ctrl = setup(['A', 'B', 'C']);
    vi.spyOn(ctrl, 'queryUserStatus').mockImplementation(async (_entry, _host, _signal, _force, id) => {
      if (id === 'B') throw new GatewayError(403, 'status');
      return status(3, true);
    });
    ctrl.rememberAcceptedRoute(neon, 'A', true);
    const pick = () => ctrl.pickStrictRobinAccounts(accepting, host, 'failover', neon);
    expect(await pick()).toEqual(['A']);
    expect(await pick()).toEqual(['C']);
  });

  it.each([401, 403, 429])('returns the usable primary when the alternate account directory answers %i', async code => {
    const ctrl = setup(['A', 'B']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValueOnce(status(3, true))
      .mockRejectedValue(new GatewayError(code, 'status'));
    await ctrl.queryUserStatus(accepting, host, undefined, true, 'A');
    ctrl.rememberAcceptedRoute(neon, 'A', true);
    expect(await ctrl.pickStrictRobinAccounts(accepting, host, 'failover', neon)).toEqual(['A']);
  });
});
