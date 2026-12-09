import { existsSync, readFileSync } from 'node:fs';
import type { Language } from 'cortico/core/language.ts';
import { robinPlanName, type AccountQuotaOption } from './quota.ts';
import {
  anonymizeAccountTag,
  type RobinQuotaTelemetryRecord,
} from './quota-telemetry.ts';

export type QuotaHistoryPeriod = 'fiveHour' | 'weekly';

export const FIVE_HOUR_WINDOW_MS = 5 * 3_600_000;
export const WEEKLY_WINDOW_MS = 7 * 24 * 3_600_000;
const RESET_CLUSTER_TOLERANCE_MS = 60_000;
const SCHEDULED_DEDUPE_MS = 5 * 60_000;
const DUPLICATE_POINT_WINDOW_MS = 5_000;
const NEARBY_FIVE_HOUR_RESET_LOOKAHEAD_MS = 90 * 60_000;
const SERIES_COLOR_SLOTS = 8;

export interface QuotaHistoryPoint {
  ts: number;
  usedPct: number;
  remainingPct: number;
  deltaPct: number | null;
  kind: 'baseline' | 'sync' | 'sample';
  reset?: boolean;
  turns?: number;
  sessionReuse?: string;
  coldTurns?: number;
  continuedTurns?: number;
  fallbackColdTurns?: number;
  savedContextBytes?: number;
  model?: string;
}

export interface QuotaHistoryResetMarker {
  ts: number;
  accountTag: string;
  accountLabel: string;
  colorIndex: number;
  source: 'observed' | 'scheduled';
  windowKind: QuotaHistoryPeriod;
}

export interface QuotaHistorySeries {
  accountTag: string;
  accountId?: string;
  label: string;
  plan?: string;
  userTier?: string;
  colorIndex: number;
  isPrimary?: boolean;
  points: QuotaHistoryPoint[];
  resetsAt?: number;
  latestUsedPct: number;
  latestRemainingPct: number;
  windowConsumedPct: number;
  sampleTurns: number;
  continuedTurns: number;
  coldTurns: number;
  fallbackColdTurns: number;
}

export interface QuotaHistoryBucketSegment {
  accountTag: string;
  accountLabel: string;
  plan?: string;
  colorIndex: number;
  deltaPct: number;
  turns: number;
}

export interface QuotaHistoryBucket {
  label: string;
  startMs?: number;
  endMs?: number;
  deltaPct: number;
  turns: number;
  isPeak?: boolean;
  isTurnsPeak?: boolean;
  segments?: QuotaHistoryBucketSegment[];
}

export interface QuotaHistoryTierBreakdown {
  tier: string;
  accountCount: number;
  consumedPct: number;
  turns: number;
}

export interface QuotaHistoryResponse {
  enabled: boolean;
  period: QuotaHistoryPeriod;
  accountId: string;
  windowIndex: number;
  totalWindows: number;
  windowStartMs: number;
  windowEndMs: number;
  nowMs: number;
  hasOlder: boolean;
  hasNewer: boolean;
  hasAnyData: boolean;
  totalRecords: number;
  series: QuotaHistorySeries[];
  resetMarkers: QuotaHistoryResetMarker[];
  periodBuckets: QuotaHistoryBucket[];
  hourlyBuckets: QuotaHistoryBucket[];
  peakPeriodBucket?: { label: string; deltaPct: number; turns: number };
  peakHourBucket?: { hour: number; label: string; deltaPct: number; turns: number };
  peakPeriodTurnsBucket?: { label: string; deltaPct: number; turns: number };
  peakHourTurnsBucket?: { hour: number; label: string; deltaPct: number; turns: number };
  summary: {
    totalConsumedPct: number;
    totalTurns: number;
    continuedTurns: number;
    coldTurns: number;
    fallbackColdTurns: number;
    resetCount: number;
    mixedTiers?: boolean;
    tierBreakdown?: QuotaHistoryTierBreakdown[];
  };
}

export interface QueryQuotaHistoryOptions {
  filePath: string;
  enabled: boolean;
  period: QuotaHistoryPeriod;
  accountId?: string;
  windowIndex?: number;
  tzOffsetMinutes?: number;
  accounts: readonly AccountQuotaOption[];
  language?: Language;
  now?: number;
}

interface NormalizedRecord {
  ts: number;
  accountTag: string;
  kind: 'baseline' | 'sync' | 'sample';
  usedPct: number;
  deltaPct: number | null;
  resetsAtMs?: number;
  plan?: string;
  userTier?: string;
  isReset: boolean;
  turns: number;
  sessionReuse?: string;
  coldTurns: number;
  continuedTurns: number;
  fallbackColdTurns: number;
  savedContextBytes?: number;
  model?: string;
}

interface AccountMeta {
  accountId?: string;
  label: string;
  plan?: string;
  userTier?: string;
  isPrimary: boolean;
  colorIndex: number;
}

interface WindowBucketRange {
  startMs: number;
  endMs: number;
  records: NormalizedRecord[];
}

function round4(value: number): number {
  const rounded = Math.round(value * 10_000) / 10_000;
  return rounded === 0 ? 0 : rounded;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function normalizeTzOffset(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && Math.abs(raw) <= 840) {
    return Math.trunc(raw);
  }
  return new Date().getTimezoneOffset();
}

function toLocalDate(utcMs: number, tzOffsetMinutes: number): Date {
  return new Date(utcMs - tzOffsetMinutes * 60_000);
}

function formatLocalHourMinute(utcMs: number, tzOffsetMinutes: number): string {
  const d = toLocalDate(utcMs, tzOffsetMinutes);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function localDayKey(utcMs: number, tzOffsetMinutes: number): { key: string; label: string; startUtcMs: number; endUtcMs: number } {
  const d = toLocalDate(utcMs, tzOffsetMinutes);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  const startLocalUtc = Date.UTC(year, month, day, 0, 0, 0, 0);
  const startUtcMs = startLocalUtc + tzOffsetMinutes * 60_000;
  const endUtcMs = startUtcMs + 24 * 3_600_000;
  return {
    key: `${year}-${pad2(month + 1)}-${pad2(day)}`,
    label: `${pad2(month + 1)}/${pad2(day)}`,
    startUtcMs,
    endUtcMs,
  };
}

function readNormalizedRecords(filePath: string, period: QuotaHistoryPeriod): NormalizedRecord[] {
  if (!existsSync(filePath)) return [];
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const records: NormalizedRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: RobinQuotaTelemetryRecord;
    try {
      parsed = JSON.parse(trimmed) as RobinQuotaTelemetryRecord;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.ts !== 'string' || typeof parsed.accountTag !== 'string') {
      continue;
    }
    const ts = Date.parse(parsed.ts);
    if (!Number.isFinite(ts)) continue;
    const usedRaw = period === 'fiveHour' ? parsed.fiveHourUsedPct : parsed.weeklyUsedPct;
    if (typeof usedRaw !== 'number' || !Number.isFinite(usedRaw)) continue;
    const usedPct = clamp(round4(usedRaw), 0, 100);
    const deltaRaw = period === 'fiveHour' ? parsed.deltaFiveHourPct : parsed.deltaWeeklyPct;
    const deltaPct = typeof deltaRaw === 'number' && Number.isFinite(deltaRaw) ? round4(deltaRaw) : null;
    const resetIso = period === 'fiveHour' ? parsed.fiveHourResetsAt : parsed.weeklyResetsAt;
    const parsedReset = typeof resetIso === 'string' && resetIso ? Date.parse(resetIso) : NaN;
    const resetsAtMs = Number.isFinite(parsedReset) ? parsedReset : undefined;
    const explicitReset = period === 'fiveHour' ? Boolean(parsed.fiveHourReset) : Boolean(parsed.weeklyReset);
    const isReset = explicitReset || (Boolean(parsed.windowReset) && deltaPct === null);
    const plan = typeof parsed.plan === 'string' && parsed.plan.trim() ? parsed.plan.trim() : undefined;
    const userTier = typeof parsed.userTier === 'string' && parsed.userTier.trim() ? parsed.userTier.trim() : undefined;

    if (parsed.kind === 'sample') {
      records.push({
        ts,
        accountTag: parsed.accountTag,
        kind: 'sample',
        usedPct,
        deltaPct,
        ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
        ...(plan ? { plan } : {}),
        ...(userTier ? { userTier } : {}),
        isReset,
        turns: typeof parsed.turns === 'number' && Number.isFinite(parsed.turns) ? Math.max(0, Math.trunc(parsed.turns)) : 1,
        ...(typeof parsed.sessionReuse === 'string' ? { sessionReuse: parsed.sessionReuse } : {}),
        coldTurns: typeof parsed.coldTurns === 'number' ? Math.max(0, Math.trunc(parsed.coldTurns)) : 0,
        continuedTurns: typeof parsed.continuedTurns === 'number' ? Math.max(0, Math.trunc(parsed.continuedTurns)) : 0,
        fallbackColdTurns: typeof parsed.fallbackColdTurns === 'number' ? Math.max(0, Math.trunc(parsed.fallbackColdTurns)) : 0,
        ...(typeof parsed.savedContextBytes === 'number' ? { savedContextBytes: Math.max(0, Math.trunc(parsed.savedContextBytes)) } : {}),
        ...(typeof parsed.model === 'string' && parsed.model ? { model: parsed.model } : {}),
      });
    } else if (parsed.kind === 'baseline' || parsed.kind === 'sync') {
      records.push({
        ts,
        accountTag: parsed.accountTag,
        kind: parsed.kind,
        usedPct,
        deltaPct,
        ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
        ...(plan ? { plan } : {}),
        ...(userTier ? { userTier } : {}),
        isReset,
        turns: 0,
        coldTurns: 0,
        continuedTurns: 0,
        fallbackColdTurns: 0,
      });
    }
  }
  records.sort((a, b) => a.ts - b.ts);
  return cleanAndRecomputeDeltas(records);
}

function kindPriority(kind: NormalizedRecord['kind']): number {
  return kind === 'sample' ? 3 : kind === 'sync' ? 2 : 1;
}

function sameResetCycle(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return Math.abs(a - b) <= RESET_CLUSTER_TOLERANCE_MS;
}

function cleanAndRecomputeDeltas(sortedRecords: readonly NormalizedRecord[]): NormalizedRecord[] {
  const byTag = new Map<string, NormalizedRecord[]>();
  for (const rec of sortedRecords) {
    let list = byTag.get(rec.accountTag);
    if (!list) {
      list = [];
      byTag.set(rec.accountTag, list);
    }
    const prev = list[list.length - 1];
    if (
      prev
      && prev.usedPct === rec.usedPct
      && sameResetCycle(prev.resetsAtMs, rec.resetsAtMs)
      && Math.abs(rec.ts - prev.ts) <= DUPLICATE_POINT_WINDOW_MS
    ) {
      // Collapse burst duplicates (e.g. concurrent sync + sample or legacy duplicated listeners), keeping the richest record.
      if (kindPriority(rec.kind) > kindPriority(prev.kind)) {
        list[list.length - 1] = {
          ...rec,
          ...(rec.plan ?? prev.plan ? { plan: rec.plan ?? prev.plan } : {}),
          ...(rec.userTier ?? prev.userTier ? { userTier: rec.userTier ?? prev.userTier } : {}),
          isReset: rec.isReset || prev.isReset,
        };
      } else if (rec.kind === 'sample' && prev.kind === 'sample') {
        list.push(rec);
      } else if ((rec.plan && !prev.plan) || (rec.userTier && !prev.userTier)) {
        list[list.length - 1] = {
          ...prev,
          ...(prev.plan ?? rec.plan ? { plan: prev.plan ?? rec.plan } : {}),
          ...(prev.userTier ?? rec.userTier ? { userTier: prev.userTier ?? rec.userTier } : {}),
        };
      }
      continue;
    }
    list.push(rec);
  }

  const cleaned: NormalizedRecord[] = [];
  for (const list of byTag.values()) {
    let prev: NormalizedRecord | undefined;
    for (const rec of list) {
      if (!prev) {
        cleaned.push(rec);
        prev = rec;
        continue;
      }
      const sameCycle = sameResetCycle(prev.resetsAtMs, rec.resetsAtMs);
      const dropped = rec.usedPct < prev.usedPct - 0.001;
      const explicitOrInCycleReset = rec.isReset || (sameCycle && dropped);
      const crossCycleBoundary = !sameCycle && prev.resetsAtMs !== undefined && rec.resetsAtMs !== undefined;
      const keepSampleDeltaAcrossCycle = crossCycleBoundary
        && !rec.isReset
        && rec.kind === 'sample'
        && rec.deltaPct !== null
        && rec.deltaPct >= 0
        && rec.deltaPct <= rec.usedPct + 0.001;
      const nextRec: NormalizedRecord = explicitOrInCycleReset || (crossCycleBoundary && !keepSampleDeltaAcrossCycle)
        ? {
            ...rec,
            isReset: true,
            deltaPct: null,
          }
        : sameCycle
          ? {
              ...rec,
              isReset: false,
              deltaPct: round4(rec.usedPct - prev.usedPct),
            }
          : rec;
      cleaned.push(nextRec);
      prev = nextRec;
    }
  }

  cleaned.sort((a, b) => a.ts - b.ts);
  return cleaned;
}

function normalizeTierLabel(plan?: string, userTier?: string): string | undefined {
  const rawPlan = plan?.trim();
  const rawTier = userTier?.trim();
  if (rawTier && /ultra[_\s-]*20|\b20x\b/i.test(rawTier)) return 'Ultra 20';
  if (rawPlan) return rawPlan;
  if (rawTier) return robinPlanName(rawTier);
  return undefined;
}

function tierSortRank(tier: string): number {
  const upper = tier.toUpperCase();
  if (upper.includes('ULTRA') && upper.includes('20')) return 60;
  if (upper.includes('ULTRA') || upper.includes('NEON')) return 50;
  if (upper.includes('EXPANDED')) return 40;
  if (upper.includes('PRO')) return 30;
  if (upper.includes('PLUS') || upper.includes('LITE')) return 20;
  if (upper.includes('FREE') || upper.includes('BASIC')) return 10;
  return 0;
}

function buildAccountMetaMap(
  accounts: readonly AccountQuotaOption[],
  records: readonly NormalizedRecord[],
  language?: Language,
): Map<string, AccountMeta> {
  const en = language !== 'zh' && language !== 'zh-Hant';
  const zhHant = language === 'zh-Hant';
  const map = new Map<string, AccountMeta>();
  const recordedTierByTag = new Map<string, { plan?: string; userTier?: string }>();
  for (const rec of records) {
    if (!rec.plan && !rec.userTier) continue;
    const prev = recordedTierByTag.get(rec.accountTag);
    recordedTierByTag.set(rec.accountTag, {
      plan: rec.plan ?? prev?.plan,
      userTier: rec.userTier ?? prev?.userTier,
    });
  }

  let nextIdx = 0;

  for (const [idx, acct] of accounts.entries()) {
    const tag = anonymizeAccountTag(acct.id);
    const label = acct.email?.trim()
      || (en ? `Account ${idx + 1}` : zhHant ? `帳號 ${idx + 1}` : `账号 ${idx + 1}`);
    const recorded = recordedTierByTag.get(tag);
    const userTier = acct.userTier?.trim() || recorded?.userTier;
    const plan = normalizeTierLabel(acct.plan?.trim() || recorded?.plan, userTier);
    map.set(tag, {
      accountId: acct.id,
      label,
      ...(plan ? { plan } : {}),
      ...(userTier ? { userTier } : {}),
      isPrimary: Boolean(acct.isPrimary),
      colorIndex: nextIdx % SERIES_COLOR_SLOTS,
    });
    nextIdx += 1;
  }

  for (const rec of records) {
    if (map.has(rec.accountTag)) continue;
    const recorded = recordedTierByTag.get(rec.accountTag);
    const userTier = recorded?.userTier;
    const plan = normalizeTierLabel(recorded?.plan, userTier);
    if (rec.accountTag === 'default') {
      map.set(rec.accountTag, {
        label: en ? 'Gateway' : zhHant ? '目前閘道' : '当前网关',
        ...(plan ? { plan } : {}),
        ...(userTier ? { userTier } : {}),
        isPrimary: accounts.length === 0,
        colorIndex: accounts.length === 0 ? 0 : nextIdx % SERIES_COLOR_SLOTS,
      });
      nextIdx += 1;
    } else {
      map.set(rec.accountTag, {
        label: `#${rec.accountTag}`,
        ...(plan ? { plan } : {}),
        ...(userTier ? { userTier } : {}),
        isPrimary: false,
        colorIndex: nextIdx % SERIES_COLOR_SLOTS,
      });
      nextIdx += 1;
    }
  }

  return map;
}

function clusterSingleAccountWindows(
  records: readonly NormalizedRecord[],
  periodMs: number,
): WindowBucketRange[] {
  const clusters: WindowBucketRange[] = [];

  for (const rec of records) {
    if (rec.resetsAtMs !== undefined) {
      let matched = clusters.find(c => Math.abs(c.endMs - rec.resetsAtMs!) <= RESET_CLUSTER_TOLERANCE_MS);
      if (!matched) {
        matched = {
          startMs: rec.resetsAtMs - periodMs,
          endMs: rec.resetsAtMs,
          records: [],
        };
        clusters.push(matched);
      }
      matched.records.push(rec);
      continue;
    }
    let matched = clusters.find(c => rec.ts >= c.startMs - RESET_CLUSTER_TOLERANCE_MS && rec.ts <= c.endMs + RESET_CLUSTER_TOLERANCE_MS);
    if (!matched) {
      const alignedEnd = Math.ceil((rec.ts + 1) / periodMs) * periodMs;
      matched = {
        startMs: alignedEnd - periodMs,
        endMs: alignedEnd,
        records: [],
      };
      clusters.push(matched);
    }
    matched.records.push(rec);
  }

  clusters.sort((a, b) => b.endMs - a.endMs);
  return clusters;
}

function clusterMultiAccountWindows(
  records: readonly NormalizedRecord[],
  periodMs: number,
  primaryTag: string | undefined,
): WindowBucketRange[] {
  if (!records.length) return [];
  const maxTs = records[records.length - 1].ts;

  // In 5h overlay mode, include all accounts' nearby upcoming resets (within 90m of newest sample) so they appear on-chart.
  let anchorEndMs: number | undefined;
  if (periodMs === FIVE_HOUR_WINDOW_MS) {
    const latestResetByTag = new Map<string, number>();
    for (const rec of records) {
      if (rec.resetsAtMs !== undefined) latestResetByTag.set(rec.accountTag, rec.resetsAtMs);
    }
    for (const resetMs of latestResetByTag.values()) {
      if (resetMs >= maxTs && resetMs <= maxTs + NEARBY_FIVE_HOUR_RESET_LOOKAHEAD_MS) {
        anchorEndMs = anchorEndMs === undefined ? resetMs : Math.max(anchorEndMs, resetMs);
      }
    }
  }
  // Fallback: prefer primary account's latest resetsAt (when aligned with the newest samples), else any latest resetsAt.
  if (anchorEndMs === undefined) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      if (primaryTag && rec.accountTag !== primaryTag) continue;
      if (rec.resetsAtMs !== undefined && rec.resetsAtMs >= maxTs - periodMs && rec.resetsAtMs <= maxTs + periodMs) {
        anchorEndMs = rec.resetsAtMs;
        break;
      }
    }
  }
  if (anchorEndMs === undefined) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      if (rec.resetsAtMs !== undefined && rec.resetsAtMs >= maxTs - periodMs && rec.resetsAtMs <= maxTs + periodMs) {
        anchorEndMs = rec.resetsAtMs;
        break;
      }
    }
  }
  if (anchorEndMs === undefined || anchorEndMs < maxTs) {
    // Round up slightly so the newest point stays cleanly inside slot 0.
    const step = periodMs === FIVE_HOUR_WINDOW_MS ? 15 * 60_000 : 3_600_000;
    anchorEndMs = Math.ceil((maxTs + 1) / step) * step;
  }

  const slotMap = new Map<number, WindowBucketRange>();
  for (const rec of records) {
    const diff = Math.max(0, anchorEndMs - rec.ts);
    // Keep exact start boundary (diff === k * periodMs) in the newer window only for diff === 0.
    const slot = diff === 0 ? 0 : Math.floor((diff - 1) / periodMs);
    let bucket = slotMap.get(slot);
    if (!bucket) {
      const endMs = anchorEndMs - slot * periodMs;
      bucket = {
        startMs: endMs - periodMs,
        endMs,
        records: [],
      };
      slotMap.set(slot, bucket);
    }
    bucket.records.push(rec);
  }

  return [...slotMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, range]) => range);
}

interface MutableBucket extends QuotaHistoryBucket {
  segMap: Map<string, QuotaHistoryBucketSegment>;
}

function accumulateBucket(
  bucket: MutableBucket,
  rec: NormalizedRecord,
  positiveDelta: number,
  accountMeta: ReadonlyMap<string, AccountMeta>,
): void {
  bucket.deltaPct = round4(bucket.deltaPct + positiveDelta);
  bucket.turns += rec.turns;
  let seg = bucket.segMap.get(rec.accountTag);
  if (!seg) {
    const meta = accountMeta.get(rec.accountTag);
    seg = {
      accountTag: rec.accountTag,
      accountLabel: meta?.label ?? (rec.accountTag === 'default' ? 'Gateway' : `#${rec.accountTag}`),
      ...(meta?.plan ? { plan: meta.plan } : {}),
      colorIndex: meta?.colorIndex ?? 0,
      deltaPct: 0,
      turns: 0,
    };
    bucket.segMap.set(rec.accountTag, seg);
  }
  seg.deltaPct = round4(seg.deltaPct + positiveDelta);
  seg.turns += rec.turns;
}

function finalizeBuckets(
  mutableBuckets: readonly MutableBucket[],
  tagRank: ReadonlyMap<string, number>,
): QuotaHistoryBucket[] {
  const buckets: QuotaHistoryBucket[] = mutableBuckets.map(({ segMap, ...base }) => {
    const segments = [...segMap.values()]
      .filter(s => s.deltaPct > 0 || s.turns > 0)
      .sort((a, b) => (tagRank.get(a.accountTag) ?? 999) - (tagRank.get(b.accountTag) ?? 999));
    return segments.length > 0 ? { ...base, segments } : base;
  });
  markPeakBuckets(buckets);
  return buckets;
}

function buildFiveHourBuckets(
  windowStartMs: number,
  windowEndMs: number,
  records: readonly NormalizedRecord[],
  tzOffsetMinutes: number,
  accountMeta: ReadonlyMap<string, AccountMeta>,
  tagRank: ReadonlyMap<string, number>,
): QuotaHistoryBucket[] {
  const bucketCount = 10;
  const span = Math.max(1, windowEndMs - windowStartMs);
  const stepMs = span / bucketCount;
  const buckets: MutableBucket[] = [];
  for (let i = 0; i < bucketCount; i += 1) {
    const startMs = Math.round(windowStartMs + i * stepMs);
    const endMs = Math.round(windowStartMs + (i + 1) * stepMs);
    buckets.push({
      label: formatLocalHourMinute(startMs, tzOffsetMinutes),
      startMs,
      endMs,
      deltaPct: 0,
      turns: 0,
      segMap: new Map(),
    });
  }

  for (const rec of records) {
    const positiveDelta = rec.deltaPct !== null && rec.deltaPct > 0 ? rec.deltaPct : 0;
    if (positiveDelta <= 0 && rec.turns <= 0) continue;
    const rawIdx = Math.floor(((rec.ts - windowStartMs) / span) * bucketCount);
    const idx = clamp(rawIdx, 0, bucketCount - 1);
    accumulateBucket(buckets[idx], rec, positiveDelta, accountMeta);
  }

  return finalizeBuckets(buckets, tagRank);
}

function buildWeeklyDailyBuckets(
  windowStartMs: number,
  windowEndMs: number,
  records: readonly NormalizedRecord[],
  tzOffsetMinutes: number,
  accountMeta: ReadonlyMap<string, AccountMeta>,
  tagRank: ReadonlyMap<string, number>,
): QuotaHistoryBucket[] {
  const buckets: MutableBucket[] = [];
  const byKey = new Map<string, MutableBucket>();

  let cursor = localDayKey(windowStartMs, tzOffsetMinutes);
  const lastKey = localDayKey(Math.max(windowStartMs, windowEndMs - 1), tzOffsetMinutes).key;
  for (let guard = 0; guard < 10; guard += 1) {
    const bucket: MutableBucket = {
      label: cursor.label,
      startMs: cursor.startUtcMs,
      endMs: cursor.endUtcMs,
      deltaPct: 0,
      turns: 0,
      segMap: new Map(),
    };
    buckets.push(bucket);
    byKey.set(cursor.key, bucket);
    if (cursor.key === lastKey) break;
    cursor = localDayKey(cursor.endUtcMs + 60_000, tzOffsetMinutes);
  }

  for (const rec of records) {
    const positiveDelta = rec.deltaPct !== null && rec.deltaPct > 0 ? rec.deltaPct : 0;
    if (positiveDelta <= 0 && rec.turns <= 0) continue;
    const day = localDayKey(rec.ts, tzOffsetMinutes);
    const target = byKey.get(day.key);
    if (target) {
      accumulateBucket(target, rec, positiveDelta, accountMeta);
    }
  }

  return finalizeBuckets(buckets, tagRank);
}

function buildHourlyBuckets(
  records: readonly NormalizedRecord[],
  tzOffsetMinutes: number,
  accountMeta: ReadonlyMap<string, AccountMeta>,
  tagRank: ReadonlyMap<string, number>,
): QuotaHistoryBucket[] {
  const buckets: MutableBucket[] = Array.from({ length: 24 }, (_, hour) => ({
    label: pad2(hour),
    deltaPct: 0,
    turns: 0,
    segMap: new Map(),
  }));

  for (const rec of records) {
    const positiveDelta = rec.deltaPct !== null && rec.deltaPct > 0 ? rec.deltaPct : 0;
    if (positiveDelta <= 0 && rec.turns <= 0) continue;
    const hour = toLocalDate(rec.ts, tzOffsetMinutes).getUTCHours();
    const bucket = buckets[hour];
    if (bucket) {
      accumulateBucket(bucket, rec, positiveDelta, accountMeta);
    }
  }

  return finalizeBuckets(buckets, tagRank);
}

function markPeakBuckets(buckets: QuotaHistoryBucket[]): void {
  let pctPeakIdx = -1;
  let pctPeakVal = 0;
  let turnsPeakIdx = -1;
  let turnsPeakVal = 0;
  let turnsPeakTieDelta = -1;
  for (let i = 0; i < buckets.length; i += 1) {
    const b = buckets[i];
    if (b.deltaPct > pctPeakVal) {
      pctPeakVal = b.deltaPct;
      pctPeakIdx = i;
    }
    if (b.turns > turnsPeakVal || (b.turns > 0 && b.turns === turnsPeakVal && b.deltaPct > turnsPeakTieDelta)) {
      turnsPeakVal = b.turns;
      turnsPeakTieDelta = b.deltaPct;
      turnsPeakIdx = i;
    }
  }
  if (pctPeakIdx >= 0 && pctPeakVal > 0) {
    buckets[pctPeakIdx].isPeak = true;
  }
  if (turnsPeakIdx >= 0 && turnsPeakVal > 0) {
    buckets[turnsPeakIdx].isTurnsPeak = true;
  }
}

function buildTierBreakdown(
  series: readonly QuotaHistorySeries[],
  language?: Language,
): { mixedTiers: boolean; tierBreakdown: QuotaHistoryTierBreakdown[] } {
  const hasKnownTier = series.some(s => Boolean(normalizeTierLabel(s.plan, s.userTier)));
  if (!hasKnownTier) {
    return { mixedTiers: false, tierBreakdown: [] };
  }
  const en = language !== 'zh' && language !== 'zh-Hant';
  const zhHant = language === 'zh-Hant';
  const unknownLabel = en ? 'Other' : zhHant ? '其他方案' : '其他套餐';
  const map = new Map<string, QuotaHistoryTierBreakdown>();
  for (const s of series) {
    const tier = normalizeTierLabel(s.plan, s.userTier) ?? unknownLabel;
    let group = map.get(tier);
    if (!group) {
      group = { tier, accountCount: 0, consumedPct: 0, turns: 0 };
      map.set(tier, group);
    }
    group.accountCount += 1;
    group.consumedPct = round4(group.consumedPct + s.windowConsumedPct);
    group.turns += s.sampleTurns;
  }
  const tierBreakdown = [...map.values()].sort((a, b) => {
    const rankDiff = tierSortRank(b.tier) - tierSortRank(a.tier);
    if (rankDiff !== 0) return rankDiff;
    return b.turns - a.turns || b.consumedPct - a.consumedPct;
  });
  return {
    mixedTiers: tierBreakdown.length > 1,
    tierBreakdown,
  };
}

export function queryQuotaHistory(options: QueryQuotaHistoryOptions): QuotaHistoryResponse {
  const period: QuotaHistoryPeriod = options.period === 'weekly' ? 'weekly' : 'fiveHour';
  const periodMs = period === 'weekly' ? WEEKLY_WINDOW_MS : FIVE_HOUR_WINDOW_MS;
  const accountId = options.accountId && options.accountId !== 'all' ? options.accountId : 'all';
  const tzOffsetMinutes = normalizeTzOffset(options.tzOffsetMinutes);
  const now = options.now ?? Date.now();
  const allRecords = readNormalizedRecords(options.filePath, period);
  const accountMeta = buildAccountMetaMap(options.accounts, allRecords, options.language);

  const singleTargetTag = accountId !== 'all' ? anonymizeAccountTag(accountId) : undefined;
  const filtered = singleTargetTag
    ? allRecords.filter(r => r.accountTag === singleTargetTag)
    : allRecords;

  const emptyRank = new Map<string, number>();
  const emptyHourly = buildHourlyBuckets([], tzOffsetMinutes, accountMeta, emptyRank);
  if (!filtered.length) {
    const endMs = now;
    return {
      enabled: options.enabled,
      period,
      accountId,
      windowIndex: 0,
      totalWindows: 0,
      windowStartMs: endMs - periodMs,
      windowEndMs: endMs,
      nowMs: now,
      hasOlder: false,
      hasNewer: false,
      hasAnyData: allRecords.length > 0,
      totalRecords: allRecords.length,
      series: [],
      resetMarkers: [],
      periodBuckets: [],
      hourlyBuckets: emptyHourly,
      summary: {
        totalConsumedPct: 0,
        totalTurns: 0,
        continuedTurns: 0,
        coldTurns: 0,
        fallbackColdTurns: 0,
        resetCount: 0,
        mixedTiers: false,
        tierBreakdown: [],
      },
    };
  }

  const primaryOpt = options.accounts.find(a => a.isPrimary) ?? options.accounts[0];
  const primaryTag = primaryOpt ? anonymizeAccountTag(primaryOpt.id) : undefined;
  const windows = singleTargetTag
    ? clusterSingleAccountWindows(filtered, periodMs)
    : clusterMultiAccountWindows(filtered, periodMs, primaryTag);

  const requestedIndex = typeof options.windowIndex === 'number' && Number.isFinite(options.windowIndex)
    ? Math.trunc(options.windowIndex)
    : 0;
  const windowIndex = clamp(requestedIndex, 0, Math.max(0, windows.length - 1));
  const selected = windows[windowIndex];
  const { startMs: windowStartMs, endMs: windowEndMs, records: windowRecords } = selected;

  const byTag = new Map<string, NormalizedRecord[]>();
  for (const rec of windowRecords) {
    let list = byTag.get(rec.accountTag);
    if (!list) {
      list = [];
      byTag.set(rec.accountTag, list);
    }
    list.push(rec);
  }

  const series: QuotaHistorySeries[] = [];
  const resetMarkers: QuotaHistoryResetMarker[] = [];
  let totalConsumedPct = 0;
  let totalTurns = 0;
  let continuedTurns = 0;
  let coldTurns = 0;
  let fallbackColdTurns = 0;

  const orderedTags = [...byTag.keys()].sort((a, b) => {
    const ma = accountMeta.get(a);
    const mb = accountMeta.get(b);
    if (ma?.isPrimary !== mb?.isPrimary) return ma?.isPrimary ? -1 : 1;
    return (ma?.colorIndex ?? 99) - (mb?.colorIndex ?? 99);
  });
  const tagRank = new Map<string, number>(orderedTags.map((tag, idx) => [tag, idx]));

  for (const tag of orderedTags) {
    const list = byTag.get(tag)!;
    const meta = accountMeta.get(tag) ?? {
      label: tag === 'default' ? 'Gateway' : `#${tag}`,
      isPrimary: false,
      colorIndex: series.length % SERIES_COLOR_SLOTS,
    };

    let accountConsumed = 0;
    let accountTurns = 0;
    let accountContinued = 0;
    let accountCold = 0;
    let accountFallbackCold = 0;
    let latestResetsAt: number | undefined;
    const observedResetTimes: number[] = [];

    const points: QuotaHistoryPoint[] = list.map(rec => {
      if (rec.deltaPct !== null && rec.deltaPct > 0) {
        accountConsumed = round4(accountConsumed + rec.deltaPct);
      }
      accountTurns += rec.turns;
      accountContinued += rec.continuedTurns;
      accountCold += rec.coldTurns;
      accountFallbackCold += rec.fallbackColdTurns;
      if (rec.resetsAtMs !== undefined) latestResetsAt = rec.resetsAtMs;
      if (rec.isReset) {
        const clampedTs = clamp(rec.ts, windowStartMs, windowEndMs);
        observedResetTimes.push(clampedTs);
        resetMarkers.push({
          ts: clampedTs,
          accountTag: tag,
          accountLabel: meta.label,
          colorIndex: meta.colorIndex,
          source: 'observed',
          windowKind: period,
        });
      }
      return {
        ts: rec.ts,
        usedPct: rec.usedPct,
        remainingPct: round4(100 - rec.usedPct),
        deltaPct: rec.deltaPct,
        kind: rec.kind,
        ...(rec.isReset ? { reset: true } : {}),
        ...(rec.turns > 0 ? { turns: rec.turns } : {}),
        ...(rec.sessionReuse ? { sessionReuse: rec.sessionReuse } : {}),
        ...(rec.coldTurns > 0 ? { coldTurns: rec.coldTurns } : {}),
        ...(rec.continuedTurns > 0 ? { continuedTurns: rec.continuedTurns } : {}),
        ...(rec.fallbackColdTurns > 0 ? { fallbackColdTurns: rec.fallbackColdTurns } : {}),
        ...(rec.savedContextBytes !== undefined ? { savedContextBytes: rec.savedContextBytes } : {}),
        ...(rec.model ? { model: rec.model } : {}),
      };
    });

    if (
      latestResetsAt !== undefined
      && latestResetsAt >= windowStartMs - RESET_CLUSTER_TOLERANCE_MS
      && latestResetsAt <= windowEndMs + RESET_CLUSTER_TOLERANCE_MS
    ) {
      const clampedReset = clamp(latestResetsAt, windowStartMs, windowEndMs);
      const nearObserved = observedResetTimes.some(t => Math.abs(t - clampedReset) <= SCHEDULED_DEDUPE_MS);
      if (!nearObserved) {
        resetMarkers.push({
          ts: clampedReset,
          accountTag: tag,
          accountLabel: meta.label,
          colorIndex: meta.colorIndex,
          source: 'scheduled',
          windowKind: period,
        });
      }
    }

    const lastPoint = points[points.length - 1];
    series.push({
      accountTag: tag,
      ...(meta.accountId ? { accountId: meta.accountId } : {}),
      label: meta.label,
      ...(meta.plan ? { plan: meta.plan } : {}),
      ...(meta.userTier ? { userTier: meta.userTier } : {}),
      colorIndex: meta.colorIndex,
      ...(meta.isPrimary ? { isPrimary: true } : {}),
      points,
      ...(latestResetsAt !== undefined ? { resetsAt: latestResetsAt } : {}),
      latestUsedPct: lastPoint.usedPct,
      latestRemainingPct: lastPoint.remainingPct,
      windowConsumedPct: accountConsumed,
      sampleTurns: accountTurns,
      continuedTurns: accountContinued,
      coldTurns: accountCold,
      fallbackColdTurns: accountFallbackCold,
    });

    totalConsumedPct = round4(totalConsumedPct + accountConsumed);
    totalTurns += accountTurns;
    continuedTurns += accountContinued;
    coldTurns += accountCold;
    fallbackColdTurns += accountFallbackCold;
  }

  resetMarkers.sort((a, b) => a.ts - b.ts);

  const periodBuckets = period === 'fiveHour'
    ? buildFiveHourBuckets(windowStartMs, windowEndMs, windowRecords, tzOffsetMinutes, accountMeta, tagRank)
    : buildWeeklyDailyBuckets(windowStartMs, windowEndMs, windowRecords, tzOffsetMinutes, accountMeta, tagRank);
  const hourlyBuckets = buildHourlyBuckets(windowRecords, tzOffsetMinutes, accountMeta, tagRank);

  const peakPeriod = periodBuckets.find(b => b.isPeak);
  const peakHourIdx = hourlyBuckets.findIndex(b => b.isPeak);
  const peakPeriodTurns = periodBuckets.find(b => b.isTurnsPeak);
  const peakHourTurnsIdx = hourlyBuckets.findIndex(b => b.isTurnsPeak);
  const { mixedTiers, tierBreakdown } = buildTierBreakdown(series, options.language);

  return {
    enabled: options.enabled,
    period,
    accountId,
    windowIndex,
    totalWindows: windows.length,
    windowStartMs,
    windowEndMs,
    nowMs: now,
    hasOlder: windowIndex < windows.length - 1,
    hasNewer: windowIndex > 0,
    hasAnyData: allRecords.length > 0,
    totalRecords: allRecords.length,
    series,
    resetMarkers,
    periodBuckets,
    hourlyBuckets,
    ...(peakPeriod ? { peakPeriodBucket: { label: peakPeriod.label, deltaPct: peakPeriod.deltaPct, turns: peakPeriod.turns } } : {}),
    ...(peakHourIdx >= 0 ? {
      peakHourBucket: {
        hour: peakHourIdx,
        label: `${pad2(peakHourIdx)}:00`,
        deltaPct: hourlyBuckets[peakHourIdx].deltaPct,
        turns: hourlyBuckets[peakHourIdx].turns,
      },
    } : {}),
    ...(peakPeriodTurns ? { peakPeriodTurnsBucket: { label: peakPeriodTurns.label, deltaPct: peakPeriodTurns.deltaPct, turns: peakPeriodTurns.turns } } : {}),
    ...(peakHourTurnsIdx >= 0 ? {
      peakHourTurnsBucket: {
        hour: peakHourTurnsIdx,
        label: `${pad2(peakHourTurnsIdx)}:00`,
        deltaPct: hourlyBuckets[peakHourTurnsIdx].deltaPct,
        turns: hourlyBuckets[peakHourTurnsIdx].turns,
      },
    } : {}),
    summary: {
      totalConsumedPct,
      totalTurns,
      continuedTurns,
      coldTurns,
      fallbackColdTurns,
      resetCount: resetMarkers.filter(m => m.source === 'observed').length,
      mixedTiers,
      tierBreakdown,
    },
  };
}
