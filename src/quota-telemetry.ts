import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { AccountQuotaSnapshot, QuotaWindow } from './quota.ts';
import type { RobinAttemptRouting } from './robin-stream-helpers.ts';

export const ROBIN_QUOTA_TELEMETRY_FILE = 'robin-quota-telemetry.jsonl';
export const DEFAULT_TELEMETRY_SETTLE_DELAY_MS = 5_000;
export const DEFAULT_TELEMETRY_MIN_PROBE_INTERVAL_MS = 5_000;
export const DEFAULT_TELEMETRY_MAX_LINES = 10_000;
export const DEFAULT_TELEMETRY_KEEP_LINES = 6_000;
const MAX_PENDING_TURNS_PER_ACCOUNT = 100;
const WINDOW_RESET_TIME_DRIFT_MS = 60_000;
const WINDOW_DROP_RESET_THRESHOLD_PCT = 0.001;

export interface QuotaTelemetrySourceSnapshot {
  fetchedAt?: string;
  plan?: string;
  userTier?: string;
  windows?: readonly QuotaWindow[];
  accounts?: readonly AccountQuotaSnapshot[];
}

export interface RobinTurnTelemetryInput {
  accountId?: string;
  model: string;
  elapsedMs: number;
  completed: boolean;
  aborted: boolean;
  robinRouting: RobinAttemptRouting;
}

export interface QuotaWindowPoint {
  fiveHourUsedPct: number | null;
  weeklyUsedPct: number | null;
  fiveHourResetsAt?: string;
  weeklyResetsAt?: string;
  plan?: string;
  userTier?: string;
}

export interface RobinQuotaTelemetryBaselineRecord extends QuotaWindowPoint {
  kind: 'baseline' | 'sync';
  ts: string;
  accountTag: string;
  deltaFiveHourPct?: number | null;
  deltaWeeklyPct?: number | null;
  windowReset?: boolean;
  fiveHourReset?: boolean;
  weeklyReset?: boolean;
}

export interface RobinQuotaTelemetrySampleRecord extends QuotaWindowPoint {
  kind: 'sample';
  ts: string;
  accountTag: string;
  model: string;
  deltaFiveHourPct: number | null;
  deltaWeeklyPct: number | null;
  windowReset?: boolean;
  fiveHourReset?: boolean;
  weeklyReset?: boolean;
  hasBaseline: boolean;
  turns: number;
  coldTurns: number;
  continuedTurns: number;
  fallbackColdTurns: number;
  otherTurns: number;
  completedTurns: number;
  failedTurns: number;
  abortedTurns: number;
  sumRequestTextBytes: number;
  sumFullContextBytes: number;
  savedContextBytes: number;
  avgElapsedMs: number;
  avgFirstWireTextMs?: number;
  avgLastWireTextMs?: number;
  sessionReuse?: string;
  sessionReason?: string;
  continuationDepth?: number;
  resolvedModeCategory?: number;
  outcome?: 'completed' | 'failed' | 'aborted';
  requestTextBytes?: number;
  fullContextBytes?: number;
  elapsedMs?: number;
  firstWireTextMs?: number;
  lastWireTextMs?: number;
}

export type RobinQuotaTelemetryRecord =
  | RobinQuotaTelemetryBaselineRecord
  | RobinQuotaTelemetrySampleRecord;

export interface RobinQuotaTelemetryOptions {
  stateDir: string;
  isEnabled: () => boolean;
  fetchQuota: (
    accountId: string | undefined,
    signal: AbortSignal,
  ) => Promise<QuotaTelemetrySourceSnapshot | undefined>;
  settleDelayMs?: number;
  minProbeIntervalMs?: number;
  maxLines?: number;
  keepLines?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}

export interface RobinQuotaTelemetryRuntimeHandlers {
  isEnabled: () => boolean;
  fetchQuota: (
    accountId: string | undefined,
    signal: AbortSignal,
  ) => Promise<QuotaTelemetrySourceSnapshot | undefined>;
  onError?: (error: unknown) => void;
}

interface AccountTelemetryState {
  accountId: string | undefined;
  accountTag: string;
  baseline?: QuotaWindowPoint;
  pendingTurns: RobinTurnTelemetryInput[];
  lastProbeAt: number;
  consecutiveFailures: number;
  inFlight: boolean;
  timer?: ReturnType<typeof setTimeout>;
  abortController?: AbortController;
}

function round4(value: number): number {
  const rounded = Math.round(value * 10_000) / 10_000;
  return rounded === 0 ? 0 : rounded;
}

function normalizeAccountKey(accountId?: string): string {
  return accountId && accountId !== '__default__' ? accountId : '__default__';
}

export function anonymizeAccountTag(accountId?: string): string {
  if (!accountId || accountId === '__default__') return 'default';
  return createHash('sha256').update(accountId).digest('hex').slice(0, 8);
}

function nonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

function windowValue(window: QuotaWindow | undefined): number | null {
  if (!window) return null;
  if (typeof window.exactUsedPercent === 'number' && Number.isFinite(window.exactUsedPercent)) {
    return round4(window.exactUsedPercent);
  }
  if (typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent)) {
    return round4(window.usedPercent);
  }
  return null;
}

export function extractQuotaWindowPoint(
  snapshot: QuotaTelemetrySourceSnapshot | undefined,
  accountId?: string,
): QuotaWindowPoint | undefined {
  if (!snapshot) return undefined;
  let windows = snapshot.windows;
  let plan = snapshot.plan;
  let userTier = snapshot.userTier;
  if (snapshot.accounts?.length) {
    const key = accountId && accountId !== '__default__' ? accountId : undefined;
    const matched = key
      ? snapshot.accounts.find(a => a.accountId === key)
      : snapshot.accounts[0];
    if (matched?.windows?.length) windows = matched.windows;
    if (matched?.plan) plan = matched.plan;
    if (matched?.userTier) userTier = matched.userTier;
  }
  if (!windows?.length) return undefined;

  const fiveHour = windows.find(w => w.id === 'fiveHour' || w.poolType === 'GXU_FIVE_HOURLY');
  const weekly = windows.find(w => w.id === 'weekly' || w.poolType === 'GXU_WEEKLY');
  const fiveHourUsedPct = windowValue(fiveHour);
  const weeklyUsedPct = windowValue(weekly);
  if (fiveHourUsedPct === null && weeklyUsedPct === null) return undefined;

  return {
    fiveHourUsedPct,
    weeklyUsedPct,
    ...(fiveHour?.resetsAt ? { fiveHourResetsAt: fiveHour.resetsAt } : {}),
    ...(weekly?.resetsAt ? { weeklyResetsAt: weekly.resetsAt } : {}),
    ...(typeof plan === 'string' && plan.trim() ? { plan: plan.trim() } : {}),
    ...(typeof userTier === 'string' && userTier.trim() ? { userTier: userTier.trim() } : {}),
  };
}

function detectWindowReset(
  prevPct: number | null,
  currPct: number | null,
  prevResetsAt?: string,
  currResetsAt?: string,
): boolean {
  if (prevPct === null || currPct === null) return false;
  if (currPct < prevPct - WINDOW_DROP_RESET_THRESHOLD_PCT) return true;
  if (prevResetsAt && currResetsAt) {
    const prevMs = Date.parse(prevResetsAt);
    const currMs = Date.parse(currResetsAt);
    if (
      Number.isFinite(prevMs)
      && Number.isFinite(currMs)
      && Math.abs(currMs - prevMs) > WINDOW_RESET_TIME_DRIFT_MS
    ) {
      return true;
    }
  }
  return false;
}

function computeDeltas(
  prev: QuotaWindowPoint | undefined,
  curr: QuotaWindowPoint,
): {
  deltaFiveHourPct: number | null;
  deltaWeeklyPct: number | null;
  fiveHourReset: boolean;
  weeklyReset: boolean;
  windowReset: boolean;
} {
  if (!prev) {
    return {
      deltaFiveHourPct: null,
      deltaWeeklyPct: null,
      fiveHourReset: false,
      weeklyReset: false,
      windowReset: false,
    };
  }
  const fiveHourReset = detectWindowReset(
    prev.fiveHourUsedPct,
    curr.fiveHourUsedPct,
    prev.fiveHourResetsAt,
    curr.fiveHourResetsAt,
  );
  const weeklyReset = detectWindowReset(
    prev.weeklyUsedPct,
    curr.weeklyUsedPct,
    prev.weeklyResetsAt,
    curr.weeklyResetsAt,
  );
  const deltaFiveHourPct = !fiveHourReset && prev.fiveHourUsedPct !== null && curr.fiveHourUsedPct !== null
    ? round4(curr.fiveHourUsedPct - prev.fiveHourUsedPct)
    : null;
  const deltaWeeklyPct = !weeklyReset && prev.weeklyUsedPct !== null && curr.weeklyUsedPct !== null
    ? round4(curr.weeklyUsedPct - prev.weeklyUsedPct)
    : null;
  return {
    deltaFiveHourPct,
    deltaWeeklyPct,
    fiveHourReset,
    weeklyReset,
    windowReset: fiveHourReset || weeklyReset,
  };
}

function sameQuotaPoint(a: QuotaWindowPoint, b: QuotaWindowPoint): boolean {
  return (
    a.fiveHourUsedPct === b.fiveHourUsedPct
    && a.weeklyUsedPct === b.weeklyUsedPct
    && a.fiveHourResetsAt === b.fiveHourResetsAt
    && a.weeklyResetsAt === b.weeklyResetsAt
  );
}

function summarizeTurnBatch(
  batch: readonly RobinTurnTelemetryInput[],
): Omit<
  RobinQuotaTelemetrySampleRecord,
  | 'kind'
  | 'ts'
  | 'accountTag'
  | 'fiveHourUsedPct'
  | 'weeklyUsedPct'
  | 'deltaFiveHourPct'
  | 'deltaWeeklyPct'
  | 'fiveHourResetsAt'
  | 'weeklyResetsAt'
  | 'plan'
  | 'userTier'
  | 'windowReset'
  | 'fiveHourReset'
  | 'weeklyReset'
  | 'hasBaseline'
> {
  const last = batch[batch.length - 1];
  let coldTurns = 0;
  let continuedTurns = 0;
  let fallbackColdTurns = 0;
  let otherTurns = 0;
  let completedTurns = 0;
  let failedTurns = 0;
  let abortedTurns = 0;
  let sumRequestTextBytes = 0;
  let sumFullContextBytes = 0;
  let savedContextBytes = 0;
  let elapsedSum = 0;
  let firstWireSum = 0;
  let firstWireCount = 0;
  let lastWireSum = 0;
  let lastWireCount = 0;

  for (const item of batch) {
    const reuse = item.robinRouting.sessionReuse;
    if (reuse === 'cold') coldTurns += 1;
    else if (reuse === 'continued') continuedTurns += 1;
    else if (reuse === 'fallback-cold') fallbackColdTurns += 1;
    else otherTurns += 1;

    if (item.completed) completedTurns += 1;
    else if (item.aborted) abortedTurns += 1;
    else failedTurns += 1;

    const reqBytes = nonNegInt(item.robinRouting.requestTextBytes);
    const fullBytes = nonNegInt(item.robinRouting.fullContextBytes);
    if (reqBytes !== undefined) sumRequestTextBytes += reqBytes;
    if (fullBytes !== undefined) sumFullContextBytes += fullBytes;
    if (reqBytes !== undefined && fullBytes !== undefined) {
      savedContextBytes += Math.max(0, fullBytes - reqBytes);
    }

    elapsedSum += nonNegInt(item.elapsedMs) ?? 0;
    const firstMs = nonNegInt(item.robinRouting.firstWireTextMs);
    if (firstMs !== undefined) {
      firstWireSum += firstMs;
      firstWireCount += 1;
    }
    const lastMs = nonNegInt(item.robinRouting.lastWireTextMs);
    if (lastMs !== undefined) {
      lastWireSum += lastMs;
      lastWireCount += 1;
    }
  }

  const turns = batch.length;
  const model = last.robinRouting.requestedModel || last.model;
  const singleExtras = turns === 1
    ? (() => {
      const outcome: 'completed' | 'failed' | 'aborted' = last.completed
        ? 'completed'
        : last.aborted
          ? 'aborted'
          : 'failed';
      const reqBytes = nonNegInt(last.robinRouting.requestTextBytes);
      const fullBytes = nonNegInt(last.robinRouting.fullContextBytes);
      const depth = nonNegInt(last.robinRouting.continuationDepth);
      const firstMs = nonNegInt(last.robinRouting.firstWireTextMs);
      const lastMs = nonNegInt(last.robinRouting.lastWireTextMs);
      return {
        sessionReuse: last.robinRouting.sessionReuse ?? 'none',
        ...(last.robinRouting.sessionReason ? { sessionReason: last.robinRouting.sessionReason } : {}),
        ...(depth !== undefined ? { continuationDepth: depth } : {}),
        ...(typeof last.robinRouting.resolvedModeCategory === 'number'
          ? { resolvedModeCategory: last.robinRouting.resolvedModeCategory }
          : {}),
        outcome,
        ...(reqBytes !== undefined ? { requestTextBytes: reqBytes } : {}),
        ...(fullBytes !== undefined ? { fullContextBytes: fullBytes } : {}),
        elapsedMs: nonNegInt(last.elapsedMs) ?? 0,
        ...(firstMs !== undefined ? { firstWireTextMs: firstMs } : {}),
        ...(lastMs !== undefined ? { lastWireTextMs: lastMs } : {}),
      };
    })()
    : {};

  return {
    model,
    turns,
    coldTurns,
    continuedTurns,
    fallbackColdTurns,
    otherTurns,
    completedTurns,
    failedTurns,
    abortedTurns,
    sumRequestTextBytes,
    sumFullContextBytes,
    savedContextBytes,
    avgElapsedMs: Math.round(elapsedSum / turns),
    ...(firstWireCount > 0 ? { avgFirstWireTextMs: Math.round(firstWireSum / firstWireCount) } : {}),
    ...(lastWireCount > 0 ? { avgLastWireTextMs: Math.round(lastWireSum / lastWireCount) } : {}),
    ...singleExtras,
  };
}

export class RobinQuotaTelemetry {
  readonly filePath: string;
  private readonly settleDelayMs: number;
  private readonly minProbeIntervalMs: number;
  private readonly maxLines: number;
  private readonly keepLines: number;
  private readonly now: () => number;
  private readonly accounts = new Map<string, AccountTelemetryState>();
  private readonly hydratedBaselineByTag = new Map<string, QuotaWindowPoint>();
  private hydratedFromDisk = false;
  private lineCount: number | undefined;
  private disposed = false;
  private runtime: RobinQuotaTelemetryRuntimeHandlers;

  constructor(options: RobinQuotaTelemetryOptions) {
    this.runtime = {
      isEnabled: options.isEnabled,
      fetchQuota: options.fetchQuota,
      onError: options.onError,
    };
    this.filePath = join(options.stateDir, ROBIN_QUOTA_TELEMETRY_FILE);
    this.settleDelayMs = Math.max(0, options.settleDelayMs ?? DEFAULT_TELEMETRY_SETTLE_DELAY_MS);
    this.minProbeIntervalMs = Math.max(0, options.minProbeIntervalMs ?? DEFAULT_TELEMETRY_MIN_PROBE_INTERVAL_MS);
    this.maxLines = Math.max(10, options.maxLines ?? DEFAULT_TELEMETRY_MAX_LINES);
    this.keepLines = Math.max(1, Math.min(this.maxLines - 1, options.keepLines ?? DEFAULT_TELEMETRY_KEEP_LINES));
    this.now = options.now ?? (() => Date.now());
  }

  updateRuntime(handlers: RobinQuotaTelemetryRuntimeHandlers): void {
    if (this.disposed) return;
    this.runtime = handlers;
  }

  recordExternalSnapshot(accountId: string | undefined, snapshot: QuotaTelemetrySourceSnapshot): void {
    if (this.disposed || !this.runtime.isEnabled()) return;
    const key = normalizeAccountKey(accountId);
    const point = extractQuotaWindowPoint(snapshot, key === '__default__' ? undefined : key);
    if (!point) return;

    const acct = this.ensureAccount(accountId);
    // Avoid attributing a concurrent/pre-turn passive refresh to already pending turns.
    if (acct.pendingTurns.length > 0 || acct.inFlight) return;

    const prev = acct.baseline;
    if (!prev) {
      acct.baseline = point;
      this.appendRecord({
        kind: 'baseline',
        ts: new Date(this.now()).toISOString(),
        accountTag: acct.accountTag,
        ...point,
      });
      return;
    }

    if (sameQuotaPoint(prev, point)) {
      return;
    }

    const deltas = computeDeltas(prev, point);
    acct.baseline = point;
    this.appendRecord({
      kind: 'sync',
      ts: new Date(this.now()).toISOString(),
      accountTag: acct.accountTag,
      ...point,
      deltaFiveHourPct: deltas.deltaFiveHourPct,
      deltaWeeklyPct: deltas.deltaWeeklyPct,
      ...(deltas.windowReset ? { windowReset: true } : {}),
      ...(deltas.fiveHourReset ? { fiveHourReset: true } : {}),
      ...(deltas.weeklyReset ? { weeklyReset: true } : {}),
    });
  }

  recordTurn(turn: RobinTurnTelemetryInput): void {
    if (this.disposed || !this.runtime.isEnabled()) return;
    const acct = this.ensureAccount(turn.accountId);
    acct.consecutiveFailures = 0;
    if (acct.pendingTurns.length >= MAX_PENDING_TURNS_PER_ACCOUNT) {
      acct.pendingTurns.shift();
    }
    acct.pendingTurns.push(turn);
    if (!acct.inFlight) {
      this.scheduleFlush(acct, this.settleDelayMs);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const acct of this.accounts.values()) {
      if (acct.timer) {
        clearTimeout(acct.timer);
        acct.timer = undefined;
      }
      acct.abortController?.abort();
      acct.abortController = undefined;
      acct.pendingTurns.length = 0;
    }
    this.accounts.clear();
  }

  private hydrateBaselinesFromDisk(): void {
    if (this.hydratedFromDisk) return;
    this.hydratedFromDisk = true;
    if (!existsSync(this.filePath)) return;
    try {
      const text = readFileSync(this.filePath, 'utf8');
      const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
      this.lineCount = lines.length;
      for (const line of lines) {
        let parsed: RobinQuotaTelemetryRecord;
        try {
          parsed = JSON.parse(line) as RobinQuotaTelemetryRecord;
        } catch {
          continue;
        }
        if (!parsed || typeof parsed.accountTag !== 'string') continue;
        const fiveHourUsedPct = typeof parsed.fiveHourUsedPct === 'number' && Number.isFinite(parsed.fiveHourUsedPct)
          ? round4(parsed.fiveHourUsedPct)
          : null;
        const weeklyUsedPct = typeof parsed.weeklyUsedPct === 'number' && Number.isFinite(parsed.weeklyUsedPct)
          ? round4(parsed.weeklyUsedPct)
          : null;
        if (fiveHourUsedPct === null && weeklyUsedPct === null) continue;
        this.hydratedBaselineByTag.set(parsed.accountTag, {
          fiveHourUsedPct,
          weeklyUsedPct,
          ...(typeof parsed.fiveHourResetsAt === 'string' && parsed.fiveHourResetsAt ? { fiveHourResetsAt: parsed.fiveHourResetsAt } : {}),
          ...(typeof parsed.weeklyResetsAt === 'string' && parsed.weeklyResetsAt ? { weeklyResetsAt: parsed.weeklyResetsAt } : {}),
          ...(typeof parsed.plan === 'string' && parsed.plan.trim() ? { plan: parsed.plan.trim() } : {}),
          ...(typeof parsed.userTier === 'string' && parsed.userTier.trim() ? { userTier: parsed.userTier.trim() } : {}),
        });
      }
    } catch {}
  }

  private ensureAccount(accountId: string | undefined): AccountTelemetryState {
    this.hydrateBaselinesFromDisk();
    const key = normalizeAccountKey(accountId);
    let acct = this.accounts.get(key);
    if (!acct) {
      const accountTag = anonymizeAccountTag(key);
      acct = {
        accountId: key === '__default__' ? undefined : key,
        accountTag,
        baseline: this.hydratedBaselineByTag.get(accountTag),
        pendingTurns: [],
        lastProbeAt: 0,
        consecutiveFailures: 0,
        inFlight: false,
      };
      this.accounts.set(key, acct);
    }
    return acct;
  }

  private scheduleFlush(acct: AccountTelemetryState, requestedDelayMs: number): void {
    if (this.disposed || !this.runtime.isEnabled()) return;
    if (acct.timer) {
      clearTimeout(acct.timer);
      acct.timer = undefined;
    }
    const elapsedSinceLast = acct.lastProbeAt > 0 ? Math.max(0, this.now() - acct.lastProbeAt) : this.minProbeIntervalMs;
    const intervalRemaining = Math.max(0, this.minProbeIntervalMs - elapsedSinceLast);
    const delayMs = Math.max(requestedDelayMs, intervalRemaining);
    acct.timer = setTimeout(() => {
      acct.timer = undefined;
      void this.flushAccount(acct);
    }, delayMs);
    acct.timer.unref?.();
  }

  private async flushAccount(acct: AccountTelemetryState): Promise<void> {
    if (this.disposed || !this.runtime.isEnabled()) {
      acct.pendingTurns.length = 0;
      return;
    }
    if (acct.inFlight || acct.pendingTurns.length === 0) return;

    const batch = acct.pendingTurns.splice(0, acct.pendingTurns.length);
    acct.inFlight = true;
    const controller = new AbortController();
    acct.abortController = controller;

    let retryAfterFailure = false;
    try {
      const snapshot = await this.runtime.fetchQuota(acct.accountId, controller.signal);
      if (this.disposed || controller.signal.aborted || !this.runtime.isEnabled()) return;

      const point = extractQuotaWindowPoint(snapshot, acct.accountId);
      if (!point) {
        retryAfterFailure = this.requeueFailedBatch(acct, batch);
        return;
      }

      acct.consecutiveFailures = 0;
      acct.lastProbeAt = this.now();
      const prev = acct.baseline;
      const deltas = computeDeltas(prev, point);
      acct.baseline = point;

      this.appendRecord({
        kind: 'sample',
        ts: new Date(this.now()).toISOString(),
        accountTag: acct.accountTag,
        ...point,
        deltaFiveHourPct: deltas.deltaFiveHourPct,
        deltaWeeklyPct: deltas.deltaWeeklyPct,
        ...(deltas.windowReset ? { windowReset: true } : {}),
        ...(deltas.fiveHourReset ? { fiveHourReset: true } : {}),
        ...(deltas.weeklyReset ? { weeklyReset: true } : {}),
        hasBaseline: Boolean(prev),
        ...summarizeTurnBatch(batch),
      });
    } catch (error) {
      if (!this.disposed && !controller.signal.aborted) {
        retryAfterFailure = this.requeueFailedBatch(acct, batch);
        this.runtime.onError?.(error);
      }
    } finally {
      acct.inFlight = false;
      if (acct.abortController === controller) acct.abortController = undefined;
      if (!this.disposed && this.runtime.isEnabled() && acct.pendingTurns.length > 0) {
        if (!acct.lastProbeAt) {
          // Ensure minProbeIntervalMs backoff if fetch failed without updating lastProbeAt.
          acct.lastProbeAt = this.now();
        }
        if (retryAfterFailure) {
          this.scheduleFlush(acct, this.minProbeIntervalMs);
        } else if (!acct.timer) {
          // New turns arrived while fetch was in flight (with fresh failure counter).
          this.scheduleFlush(acct, this.settleDelayMs);
        }
      }
    }
  }

  private requeueFailedBatch(acct: AccountTelemetryState, batch: RobinTurnTelemetryInput[]): boolean {
    acct.consecutiveFailures += 1;
    const combined = [...batch, ...acct.pendingTurns];
    acct.pendingTurns = combined.slice(-MAX_PENDING_TURNS_PER_ACCOUNT);
    acct.lastProbeAt = this.now();
    // Retry at most once automatically; after 2 consecutive failures wait for the next live turn.
    return acct.consecutiveFailures <= 1;
  }

  private appendRecord(record: RobinQuotaTelemetryRecord): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      if (this.lineCount === undefined) {
        this.lineCount = this.countLinesSync();
      }
      appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
      this.lineCount += 1;
      if (this.lineCount >= this.maxLines) {
        this.trimFileSync();
      }
    } catch (error) {
      this.runtime.onError?.(error);
    }
  }

  private countLinesSync(): number {
    if (!existsSync(this.filePath)) return 0;
    const text = readFileSync(this.filePath, 'utf8');
    let count = 0;
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) count += 1;
    }
    return count;
  }

  private trimFileSync(): void {
    if (!existsSync(this.filePath)) {
      this.lineCount = 0;
      return;
    }
    const lines = readFileSync(this.filePath, 'utf8')
      .split(/\r?\n/)
      .filter(line => line.trim().length > 0);
    const kept = lines.slice(-this.keepLines);
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(tmp, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8');
      renameSync(tmp, this.filePath);
      this.lineCount = kept.length;
    } catch (error) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {}
      throw error;
    }
  }
}
