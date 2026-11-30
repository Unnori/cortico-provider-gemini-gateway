import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayError } from '../src/queue.ts';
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
    ctrl.markAccountCooldown('B', 300000, 'HTTP 429');
    expect(await order()).toEqual(['A']);
    ctrl.markAccountCooldown('A', 300000, 'HTTP 403');
    await expect(order()).rejects.toThrow(/No available Robin account/);
  });

  it('retains the next-request preference after a long idle interval', async () => {
    const ctrl = setup(['A', 'B']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status(3, true));
    await ctrl.queryUserStatus(accepting, host, undefined, true, 'A');
    ctrl.rememberAcceptedRoute(neon, 'A', true);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600000);
    for (const id of ['A', 'B']) await ctrl.queryUserStatus(accepting, host, undefined, true, id);
    ctrl.rememberAcceptedRoute(neon, 'A', false);
    expect(await ctrl.pickStrictRobinAccounts(accepting, host, 'failover', neon)).toEqual(['B', 'A']);
    ctrl.rememberAcceptedRoute(neon, 'B', false, true);
    expect(await ctrl.pickStrictRobinAccounts(accepting, host, 'failover', neon)).toEqual(['A', 'B']);
  });

  it('keeps the previous usable account when a catalog lists no entitled choice, using only the standard fixed model mapping', async () => {
    const ctrl = setup(['A', 'B']);
    vi.spyOn(robin, 'queryRobinUserStatus').mockResolvedValue(status(19, false));
    for (const id of ['A', 'B']) await ctrl.queryUserStatus(accepting, host, undefined, true, id);
    ctrl.rememberAcceptedRoute(neon, 'B', true);
    expect(await ctrl.pickStrictRobinAccounts(accepting, host, 'failover', neon)).toEqual(['B']);
    expect(ctrl.resolveDiscoveredModeCategory(neon, 'B', true, true)).toBeUndefined();
    expect(() => ctrl.resolveDiscoveredModeCategory(neon, 'B', true)).toThrow(/unavailable/);
    await expect(ctrl.pickStrictRobinAccounts(accepting, host, 'failover', 'gemini-new-dynamic')).rejects.toThrow(/No suitable/);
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
