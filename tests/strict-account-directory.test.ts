import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayControl } from '../src/control.ts';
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
    expect(ctrl.resolveDiscoveredModeCategory(neon, 'primary')).toBe(12);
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
