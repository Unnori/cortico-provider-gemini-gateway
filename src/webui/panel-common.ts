import type { WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { AccountRoutingMode } from '../options.ts';
import { maskEmail } from '../redact.ts';

export const isZh = (ctx: WebUiPanelContext) => ctx.language === 'zh' || ctx.language === 'zh-Hant';

export function isPageHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true;
}

export function onWindowActivate(callback: () => void, signal: AbortSignal, minGapMs = 5_000): void {
  let lastRun = 0;
  const trigger = () => {
    if (signal.aborted || isPageHidden()) return;
    const now = Date.now();
    if (now - lastRun < minGapMs) return;
    lastRun = now;
    callback();
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', trigger, { signal });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', trigger, { signal });
  }
}

export function setPanelTitle(root: HTMLElement, title: string): void {
  if (root.classList.contains('ggw-accounts')) return;
  const heading = root.closest('details.connection-section')?.querySelector(':scope > summary h3');
  if (heading && heading.textContent !== title) {
    heading.textContent = title;
  }
}

export function isQuotaRouting(routing: AccountRoutingMode): routing is 'least-used' | 'least-used-5h' {
  return routing === 'least-used' || routing === 'least-used-5h';
}

export function sortByQuotaPriority<T>(
  items: readonly T[],
  info: (item: T) => { cooled: boolean; cooldownUntil?: number; fiveHourRemaining?: number; weeklyRemaining?: number },
  mode: 'least-used' | 'least-used-5h',
): T[] {
  return [...items].sort((a, b) => {
    const ia = info(a);
    const ib = info(b);
    if (ia.cooled !== ib.cooled) return ia.cooled ? 1 : -1;
    if (ia.cooled && ib.cooled) return (ia.cooldownUntil ?? 0) - (ib.cooldownUntil ?? 0);
    if (mode === 'least-used-5h') {
      const exhA = ia.weeklyRemaining !== undefined && ia.weeklyRemaining <= 5;
      const exhB = ib.weeklyRemaining !== undefined && ib.weeklyRemaining <= 5;
      if (exhA !== exhB) return exhA ? 1 : -1;
      const fiveA = ia.fiveHourRemaining ?? ia.weeklyRemaining ?? 50;
      const fiveB = ib.fiveHourRemaining ?? ib.weeklyRemaining ?? 50;
      if (fiveA !== fiveB) return fiveB - fiveA;
      const weekA = ia.weeklyRemaining ?? 50;
      const weekB = ib.weeklyRemaining ?? 50;
      return weekB - weekA;
    }
    const exhA = ia.fiveHourRemaining !== undefined && ia.fiveHourRemaining <= 5;
    const exhB = ib.fiveHourRemaining !== undefined && ib.fiveHourRemaining <= 5;
    if (exhA !== exhB) return exhA ? 1 : -1;
    const weekA = ia.weeklyRemaining ?? ia.fiveHourRemaining ?? 50;
    const weekB = ib.weeklyRemaining ?? ib.fiveHourRemaining ?? 50;
    if (weekA !== weekB) return weekB - weekA;
    const fiveA = ia.fiveHourRemaining ?? 50;
    const fiveB = ib.fiveHourRemaining ?? 50;
    return fiveB - fiveA;
  });
}

export function safeExternalUrl(raw: string): string {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Invalid authorization URL');
  }
  return url.href;
}

export function formatDuration(ms: number, zh: boolean): string {
  if (ms <= 0) return zh ? '即将重置' : 'resetting soon';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return zh ? `${mins} 分钟后重置` : `resets in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return zh ? `${hours} 小时 ${mins % 60} 分钟后重置` : `resets in ${hours}h ${mins % 60}m`;
  const days = Math.floor(hours / 24);
  return zh ? `${days} 天 ${hours % 24} 小时后重置` : `resets in ${days}d ${hours % 24}h`;
}

export function formatShortExpiry(expiresAt: number | undefined, zh: boolean): string {
  if (!expiresAt) return '—';
  const diff = expiresAt - Date.now();
  if (diff <= 0) return zh ? '令牌待自动续期' : 'Token auto-refreshes';
  const mins = Math.max(1, Math.round(diff / 60_000));
  return zh ? `令牌约 ${mins} 分钟后续期` : `Token ~${mins}m left`;
}

export function formatCooldownLeft(until: number | undefined, zh: boolean): string {
  if (!until) return '';
  const diff = until - Date.now();
  if (diff <= 0) return '';
  const mins = Math.max(1, Math.ceil(diff / 60_000));
  return zh ? `冷却 ${mins}m` : `cooldown ${mins}m`;
}

export function accountDisplayName(id: string, email: string | undefined, zh: boolean, masked = true): string {
  if (email) return masked ? (maskEmail(email) ?? email) : email;
  const suffix = id.replace(/^acct_/, '').slice(0, 6);
  return zh ? `Google 账号 (${suffix})` : `Account (${suffix})`;
}
