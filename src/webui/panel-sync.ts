import type { AccountRoutingMode, AuthMode } from '../options.ts';
import type { QuotaBarMode } from '../quota.ts';
import type { GatewayProtocol } from '../shim.ts';

export type PanelSyncEvent =
  | { kind: 'mask'; instanceName: string; source: 'auth' | 'quota' }
  | { kind: 'quota-bar-mode'; instanceName: string; mode: QuotaBarMode }
  | { kind: 'routing'; instanceName: string; routing: AccountRoutingMode }
  | { kind: 'quota'; instanceName: string; source: 'auth' | 'quota' }
  | { kind: 'telemetry'; instanceName: string; enabled: boolean }
  | { kind: 'robin-session'; instanceName: string; enabled: boolean }
  | { kind: 'gateway'; instanceName: string; protocol: GatewayProtocol; isOfficialGemini: boolean; authMode: AuthMode; authEnabled: boolean };

const listeners = new Set<(ev: PanelSyncEvent) => void>();

export function broadcastPanelSync(ev: PanelSyncEvent): void {
  for (const listener of listeners) listener(ev);
}

export function subscribePanelSync(
  listener: (ev: PanelSyncEvent) => void,
  signal?: AbortSignal,
): () => void {
  listeners.add(listener);
  const unsubscribe = () => { listeners.delete(listener); };
  signal?.addEventListener('abort', unsubscribe, { once: true });
  return unsubscribe;
}
