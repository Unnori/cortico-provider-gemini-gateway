import type { WebUi } from 'cortico/web/shared/client-panel.ts';
import type { QuotaBarMode } from '../quota.ts';
import type {
  QuotaHistoryBucket,
  QuotaHistoryBucketSegment,
  QuotaHistoryPeriod,
  QuotaHistoryPoint,
  QuotaHistoryResetMarker,
  QuotaHistoryResponse,
  QuotaHistorySeries,
  QuotaHistoryTierBreakdown,
} from '../quota-history.ts';
import { svgIcon } from './icons.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAIN_CHART_W = 600;
const MAIN_CHART_H = 224;
const MAIN_PAD_L = 46;
const MAIN_PAD_R = 16;
const MAIN_PAD_T = 40;
const MAIN_PAD_B = 30;
const MAIN_PLOT_W = MAIN_CHART_W - MAIN_PAD_L - MAIN_PAD_R;
const MIN_ZOOM_SPAN_5H_MS = 5 * 60_000;
const MIN_ZOOM_SPAN_WEEKLY_MS = 30 * 60_000;
const WHEEL_ZOOM_IN_FACTOR = 0.72;
let clipSeq = 0;

export type QuotaChartYScaleMode = 'auto' | 'full';
export type QuotaSubChartMetric = 'turns' | 'pct';

export interface QuotaChartController {
  readonly element: HTMLDetailsElement;
  setBarMode: (mode: QuotaBarMode) => void;
  setLoading: (busy: boolean) => void;
  render: (data: QuotaHistoryResponse) => void;
  renderError: (message: string) => void;
}

export interface QuotaChartOptions {
  ui: WebUi;
  signal: AbortSignal;
  language: 'zh' | 'zh-Hant' | 'en';
  initialBarMode: QuotaBarMode;
  storageKey?: string;
  defaultOpen?: boolean;
  onPeriodChange: (period: QuotaHistoryPeriod) => void;
  onNavigate: (delta: -1 | 1) => void;
  onRefresh: () => void;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatPct(value: number, maxDecimals = 2): string {
  if (!Number.isFinite(value)) return '0%';
  const factor = 10 ** maxDecimals;
  const rounded = Math.round(value * factor) / factor;
  if (Math.abs(rounded) < 0.01 && value !== 0) {
    return `${(Math.round(value * 10_000) / 10_000).toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}%`;
  }
  return `${Number(rounded.toFixed(maxDecimals))}%`;
}

function formatAxisPct(value: number, span: number): string {
  const decimals = span < 1.5 ? 2 : span < 8 ? 1 : 0;
  return `${Number(value.toFixed(decimals))}%`;
}

function formatDeltaPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${formatPct(value, 3)}`;
}

function formatDateTimeShort(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatDateShort(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
}

function formatTimeShort(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatWindowRange(startMs: number, endMs: number, period: QuotaHistoryPeriod): string {
  const s = new Date(startMs);
  const e = new Date(endMs);
  if (period === 'weekly') {
    return `${formatDateShort(startMs)} – ${formatDateShort(endMs)}`;
  }
  const sameDay = s.getFullYear() === e.getFullYear()
    && s.getMonth() === e.getMonth()
    && s.getDate() === e.getDate();
  if (sameDay) {
    return `${formatDateShort(startMs)} ${formatTimeShort(startMs)} – ${formatTimeShort(endMs)}`;
  }
  return `${formatDateTimeShort(startMs)} – ${formatDateTimeShort(endMs)}`;
}

function formatAxisTick(ts: number, period: QuotaHistoryPeriod, viewSpanMs: number): string {
  if (period === 'weekly' && viewSpanMs > 36 * 3_600_000) {
    return formatDateShort(ts);
  }
  if (viewSpanMs > 18 * 3_600_000) {
    return formatDateTimeShort(ts);
  }
  return formatTimeShort(ts);
}

function seriesColorVar(colorIndex: number): string {
  return `var(--ggw-series-${((colorIndex % 8) + 8) % 8})`;
}

function readPersistedOpen(storageKey: string | undefined, fallback: boolean): boolean {
  if (!storageKey) return fallback;
  try {
    const store = typeof window !== 'undefined' ? window.localStorage : undefined;
    if (!store) return fallback;
    const raw = store.getItem(`ggw:qh-open:${storageKey}`);
    if (raw === '1') return true;
    if (raw === '0') return false;
  } catch {}
  return fallback;
}

function writePersistedOpen(storageKey: string | undefined, open: boolean): void {
  if (!storageKey) return;
  try {
    const store = typeof window !== 'undefined' ? window.localStorage : undefined;
    store?.setItem(`ggw:qh-open:${storageKey}`, open ? '1' : '0');
  } catch {}
}

function computeYDomain(
  series: readonly QuotaHistorySeries[],
  showRemaining: boolean,
  yMode: QuotaChartYScaleMode,
  viewStartMs: number,
  viewEndMs: number,
): { yMin: number; yMax: number } {
  if (yMode === 'full') return { yMin: 0, yMax: 100 };

  const inView: number[] = [];
  const allVals: number[] = [];
  for (const s of series) {
    for (const pt of s.points) {
      const val = Math.min(Math.max(showRemaining ? pt.remainingPct : pt.usedPct, 0), 100);
      allVals.push(val);
      if (pt.ts >= viewStartMs && pt.ts <= viewEndMs) {
        inView.push(val);
      }
    }
  }
  const source = inView.length > 0 ? inView : allVals;
  if (!source.length) return { yMin: 0, yMax: 100 };

  const rawMin = Math.min(...source);
  const rawMax = Math.max(...source);
  const rawSpan = rawMax - rawMin;
  const pad = rawSpan < 0.2
    ? 0.25
    : rawSpan < 2
      ? Math.max(rawSpan * 0.28, 0.35)
      : Math.max(rawSpan * 0.2, 1.2);

  let yMin = Math.max(0, rawMin - pad);
  let yMax = Math.min(100, rawMax + pad);
  if (yMax - yMin < 0.5) {
    if (yMax >= 99.8) yMin = Math.max(0, yMax - 0.5);
    else if (yMin <= 0.2) yMax = Math.min(100, yMin + 0.5);
    else {
      const mid = (yMin + yMax) / 2;
      yMin = Math.max(0, mid - 0.25);
      yMax = Math.min(100, mid + 0.25);
    }
  }

  const span = yMax - yMin;
  const step = span < 1.5 ? 0.1 : span < 6 ? 0.5 : span < 20 ? 1 : 5;
  yMin = Math.max(0, Math.floor(yMin / step) * step);
  yMax = Math.min(100, Math.ceil(yMax / step) * step);
  if (yMax <= yMin) {
    yMin = 0;
    yMax = 100;
  }
  return { yMin, yMax };
}

function computeDataBounds(
  series: readonly QuotaHistorySeries[],
  windowStartMs: number,
  windowEndMs: number,
  minSpanMs: number,
): { startMs: number; endMs: number } | undefined {
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const s of series) {
    for (const pt of s.points) {
      if (pt.ts < minTs) minTs = pt.ts;
      if (pt.ts > maxTs) maxTs = pt.ts;
    }
  }
  if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) return undefined;
  const rawSpan = Math.max(0, maxTs - minTs);
  const pad = Math.max(rawSpan * 0.2, minSpanMs / 2);
  let startMs = Math.max(windowStartMs, minTs - pad);
  let endMs = Math.min(windowEndMs, maxTs + pad);
  if (endMs - startMs < minSpanMs) {
    const center = (startMs + endMs) / 2;
    startMs = Math.max(windowStartMs, center - minSpanMs / 2);
    endMs = Math.min(windowEndMs, startMs + minSpanMs);
    startMs = Math.max(windowStartMs, endMs - minSpanMs);
  }
  return { startMs, endMs };
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs?: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const el = doc.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
  }
  return el;
}

export function createQuotaHistoryView(options: QuotaChartOptions): QuotaChartController {
  const { ui, signal, language, storageKey } = options;
  const en = language === 'en';
  const zhHant = language === 'zh-Hant';
  const pick = (zh: string, hant: string, english: string) => (en ? english : zhHant ? hant : zh);
  const doc = document;

  let barMode: QuotaBarMode = options.initialBarMode;
  let yScaleMode: QuotaChartYScaleMode = 'auto';
  let subMetricOverride: QuotaSubChartMetric | null = null;
  let lastAccountScope = '';
  let lastData: QuotaHistoryResponse | undefined;
  let lastWindowKey = '';
  let viewStartMs: number | undefined;
  let viewEndMs: number | undefined;
  let busy = false;
  let needsBodyPaint = false;
  const hiddenTags = new Set<string>();
  let renderAbort: AbortController | undefined;
  let chartRenderAbort: AbortController | undefined;
  let dragState: { pointerId: number; startX: number; baseStart: number; baseEnd: number; plotPx: number } | undefined;

  signal.addEventListener('abort', () => {
    renderAbort?.abort();
    chartRenderAbort?.abort();
  }, { once: true });

  const card = ui.h('details', 'ggw-qh-card');
  card.hidden = true;
  card.open = readPersistedOpen(storageKey, options.defaultOpen === true);

  // Collapsible summary row: sleek 1-line header + concise live preview when collapsed.
  const summary = ui.h('summary', 'ggw-qh-summary');
  const summaryLead = ui.h('span', 'ggw-qh-title-wrap');
  const caretIcon = svgIcon(doc, 'nori-caret-right', 13, 'ggw-qh-caret');
  const titleIcon = svgIcon(doc, 'nori-trend', 16, 'ggw-qh-icon');
  const titleText = ui.h('span', 'ggw-qh-title', pick('额度变化曲线', '額度變化曲線', 'Quota Trajectory'));
  summaryLead.append(caretIcon, titleIcon, titleText);
  const summaryMeta = ui.h('span', 'ggw-qh-summary-meta');
  summary.append(summaryLead, summaryMeta);

  const body = ui.h('div', 'ggw-qh-body');

  // Toolbar row inside collapsible body: [5h | Weekly] on left, [Auto | 0-100%] + [Fit] + [1x] on right.
  const toolbar = ui.h('div', 'ggw-qh-toolbar');

  const periodSeg = ui.h('div', 'ggw-seg');
  periodSeg.setAttribute('role', 'radiogroup');
  periodSeg.setAttribute('aria-label', pick('统计周期', '統計週期', 'Quota window period'));

  const makePeriodBtn = (period: QuotaHistoryPeriod, iconId: 'nori-countdown' | 'nori-calendar', label: string) => {
    const btn = ui.h('button', 'ggw-seg-btn ggw-qh-seg-btn');
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('data-period', period);
    btn.append(svgIcon(doc, iconId, 14, 'ggw-qh-btn-icon'), ui.h('span', '', label));
    btn.addEventListener('click', () => {
      if (busy || lastData?.period === period) return;
      options.onPeriodChange(period);
    }, { signal });
    return btn;
  };

  const fiveHourBtn = makePeriodBtn('fiveHour', 'nori-countdown', pick('5 小时', '5 小時', '5-hour'));
  const weeklyBtn = makePeriodBtn('weekly', 'nori-calendar', pick('周', '週', 'Weekly'));
  periodSeg.append(fiveHourBtn, weeklyBtn);

  const rightTools = ui.h('div', 'ggw-qh-tools-right');
  const yScaleSeg = ui.h('div', 'ggw-seg');
  yScaleSeg.setAttribute('role', 'radiogroup');
  yScaleSeg.setAttribute('aria-label', pick('纵轴缩放模式', '縱軸縮放模式', 'Y-axis scale mode'));

  const makeYModeBtn = (mode: QuotaChartYScaleMode, label: string) => {
    const btn = ui.h('button', 'ggw-seg-btn ggw-qh-seg-btn');
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('data-yscale', mode);
    btn.textContent = label;
    btn.addEventListener('click', () => {
      if (yScaleMode === mode) return;
      yScaleMode = mode;
      if (lastData) paint(lastData);
    }, { signal });
    return btn;
  };

  const yAutoBtn = makeYModeBtn('auto', pick('自适应', '自適應', 'Auto'));
  const yFullBtn = makeYModeBtn('full', '0–100%');
  yScaleSeg.append(yAutoBtn, yFullBtn);

  const focusBtn = ui.h('button', 'ggw-qh-text-btn', pick('聚焦数据', '聚焦資料', 'Fit data'));
  focusBtn.type = 'button';
  focusBtn.hidden = true;
  focusBtn.title = pick('缩放时间轴到实际采样区间', '縮放時間軸至實際採樣區間', 'Zoom time axis to active data range');
  focusBtn.addEventListener('click', () => {
    if (!lastData) return;
    const visible = lastData.series.filter(s => !hiddenTags.has(s.accountTag));
    const minSpan = lastData.period === 'weekly' ? MIN_ZOOM_SPAN_WEEKLY_MS : MIN_ZOOM_SPAN_5H_MS;
    const bounds = computeDataBounds(visible, lastData.windowStartMs, lastData.windowEndMs, minSpan);
    if (!bounds) return;
    viewStartMs = bounds.startMs;
    viewEndMs = bounds.endMs;
    paint(lastData);
  }, { signal });

  const resetZoomBtn = ui.h('button', 'ggw-qh-text-btn', pick('1x 还原', '1x 還原', '1x Reset'));
  resetZoomBtn.type = 'button';
  resetZoomBtn.hidden = true;
  resetZoomBtn.title = pick('还原至完整周期视图', '還原至完整週期檢視', 'Reset zoom to full cycle');
  resetZoomBtn.addEventListener('click', () => {
    if (!lastData) return;
    viewStartMs = lastData.windowStartMs;
    viewEndMs = lastData.windowEndMs;
    paint(lastData);
  }, { signal });

  rightTools.append(yScaleSeg, focusBtn, resetZoomBtn);
  toolbar.append(periodSeg, rightTools);

  // Navigation bar: [<] [range + window counter] [>] [refresh]
  const nav = ui.h('div', 'ggw-qh-nav');
  const prevBtn = ui.h('button', 'ggw-qh-icon-btn');
  prevBtn.type = 'button';
  prevBtn.setAttribute('aria-label', pick('上一周期', '上一週期', 'Previous window'));
  prevBtn.title = pick('查看上一周期', '檢視上一週期', 'View previous window');
  prevBtn.append(svgIcon(doc, 'nori-caret-left', 14));
  prevBtn.addEventListener('click', () => {
    if (!busy && lastData?.hasOlder) options.onNavigate(1);
  }, { signal });

  const rangeBox = ui.h('div', 'ggw-qh-range');
  const rangeText = ui.h('span', 'ggw-qh-range-text');
  const rangeBadge = ui.h('span', 'ggw-tag');
  rangeBox.append(rangeText, rangeBadge);

  const nextBtn = ui.h('button', 'ggw-qh-icon-btn');
  nextBtn.type = 'button';
  nextBtn.setAttribute('aria-label', pick('下一周期', '下一週期', 'Next window'));
  nextBtn.title = pick('查看下一周期', '檢視下一週期', 'View newer window');
  nextBtn.append(svgIcon(doc, 'nori-caret-right', 14));
  nextBtn.addEventListener('click', () => {
    if (!busy && lastData?.hasNewer) options.onNavigate(-1);
  }, { signal });

  const refreshBtn = ui.h('button', 'ggw-qh-icon-btn');
  refreshBtn.type = 'button';
  refreshBtn.setAttribute('aria-label', pick('刷新曲线', '重新整理曲線', 'Refresh chart'));
  refreshBtn.title = pick('刷新本地额度曲线', '重新整理本機額度曲線', 'Refresh local quota history');
  refreshBtn.append(svgIcon(doc, 'nori-petal-refresh', 14));
  refreshBtn.addEventListener('click', () => {
    if (!busy) options.onRefresh();
  }, { signal });

  const navRight = ui.h('div', 'ggw-qh-nav-actions');
  navRight.append(nextBtn, refreshBtn);
  nav.append(prevBtn, rangeBox, navRight);

  const legend = ui.h('div', 'ggw-qh-legend');
  const chartHost = ui.h('div', 'ggw-qh-chart-wrap');
  const inspector = ui.h('div', 'ggw-qh-inspector');

  const subBar = ui.h('div', 'ggw-qh-sub-bar');
  const subHint = ui.h('span', 'ggw-qh-sub-hint');
  const subMetricSeg = ui.h('div', 'ggw-seg');
  subMetricSeg.setAttribute('role', 'radiogroup');
  subMetricSeg.setAttribute('aria-label', pick('时段分布口径', '時段分佈口徑', 'Distribution metric'));
  const makeSubMetricBtn = (metric: QuotaSubChartMetric, label: string) => {
    const btn = ui.h('button', 'ggw-seg-btn ggw-qh-seg-btn');
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('data-submetric', metric);
    btn.textContent = label;
    btn.addEventListener('click', () => {
      if (!lastData) return;
      subMetricOverride = metric;
      paint(lastData);
    }, { signal });
    return btn;
  };
  const subTurnsBtn = makeSubMetricBtn('turns', pick('轮数', '輪數', 'Turns'));
  const subPctBtn = makeSubMetricBtn('pct', pick('额度 %', '額度 %', 'Quota %'));
  subMetricSeg.append(subTurnsBtn, subPctBtn);
  subBar.append(subHint, subMetricSeg);

  const subChartsHost = ui.h('div', 'ggw-qh-subgrid');
  const emptyNote = ui.h('p', 'ggw-desc ggw-qh-empty');
  emptyNote.hidden = true;

  body.append(toolbar, nav, legend, chartHost, inspector, subBar, subChartsHost, emptyNote);
  card.append(summary, body);

  card.addEventListener('toggle', () => {
    writePersistedOpen(storageKey, card.open);
    if (card.open && needsBodyPaint && lastData) {
      needsBodyPaint = false;
      paint(lastData);
    }
  }, { signal });

  // Persistent chartHost gestures: stay intact across SVG re-renders so pointer capture and dragging never break!
  chartHost.addEventListener('wheel', (rawEv) => {
    if (!lastData || !lastData.series.length || !card.open) return;
    const ev = rawEv as WheelEvent;
    if (typeof ev.deltaY !== 'number' || ev.deltaY === 0) return;
    ev.preventDefault?.();
    const rect = typeof chartHost.getBoundingClientRect === 'function'
      ? chartHost.getBoundingClientRect()
      : { left: 0, width: MAIN_CHART_W };
    const width = rect.width > 0 ? rect.width : MAIN_CHART_W;
    const svgX = ((ev.clientX ?? (rect.left + width / 2)) - rect.left) * (MAIN_CHART_W / width);
    const cursorRatio = (svgX - MAIN_PAD_L) / MAIN_PLOT_W;
    applyWheelZoom(lastData, ev.deltaY, cursorRatio);
  }, { signal, passive: false });

  chartHost.addEventListener('dblclick', () => {
    if (!lastData || !currentViewport(lastData).isZoomed) return;
    viewStartMs = lastData.windowStartMs;
    viewEndMs = lastData.windowEndMs;
    paintMainChartViewport(lastData);
  }, { signal });

  chartHost.addEventListener('pointerdown', (rawEv) => {
    if (!lastData || !lastData.series.length || !card.open) return;
    const ev = rawEv as PointerEvent;
    const vp = currentViewport(lastData);
    if (!vp.isZoomed || (ev.button !== undefined && ev.button !== 0)) return;
    ev.preventDefault?.();
    const rect = typeof chartHost.getBoundingClientRect === 'function'
      ? chartHost.getBoundingClientRect()
      : { width: MAIN_CHART_W };
    const width = rect.width > 0 ? rect.width : MAIN_CHART_W;
    const plotPx = width * (MAIN_PLOT_W / MAIN_CHART_W);
    if (plotPx <= 0) return;
    dragState = {
      pointerId: ev.pointerId ?? 1,
      startX: ev.clientX,
      baseStart: vp.startMs,
      baseEnd: vp.endMs,
      plotPx,
    };
    chartHost.classList.add('is-panning');
    try { chartHost.setPointerCapture?.(dragState.pointerId); } catch {}
  }, { signal });

  chartHost.addEventListener('pointermove', (rawEv) => {
    if (!dragState || !lastData) return;
    const ev = rawEv as PointerEvent;
    if (ev.pointerId !== undefined && ev.pointerId !== dragState.pointerId) return;
    if (ev.pointerType === 'mouse' && typeof ev.buttons === 'number' && (ev.buttons & 1) === 0) {
      endDrag();
      return;
    }
    const dx = ev.clientX - dragState.startX;
    const span = dragState.baseEnd - dragState.baseStart;
    const shiftMs = -(dx / dragState.plotPx) * span;
    let nextStart = dragState.baseStart + shiftMs;
    let nextEnd = dragState.baseEnd + shiftMs;
    if (nextStart < lastData.windowStartMs) {
      nextStart = lastData.windowStartMs;
      nextEnd = Math.min(lastData.windowEndMs, nextStart + span);
    }
    if (nextEnd > lastData.windowEndMs) {
      nextEnd = lastData.windowEndMs;
      nextStart = Math.max(lastData.windowStartMs, nextEnd - span);
    }
    if (nextStart === viewStartMs && nextEnd === viewEndMs) return;
    viewStartMs = nextStart;
    viewEndMs = nextEnd;
    paintMainChartViewport(lastData);
  }, { signal });

  const endDrag = () => {
    if (!dragState) return;
    const pid = dragState.pointerId;
    dragState = undefined;
    chartHost.classList.remove('is-panning');
    try { chartHost.releasePointerCapture?.(pid); } catch {}
    if (lastData) updateControls(lastData);
  };
  chartHost.addEventListener('pointerup', endDrag, { signal });
  chartHost.addEventListener('pointercancel', endDrag, { signal });
  chartHost.addEventListener('lostpointercapture', endDrag, { signal });
  chartHost.addEventListener('dragstart', (ev) => { ev.preventDefault?.(); }, { signal });

  function currentViewport(data: QuotaHistoryResponse): { startMs: number; endMs: number; isZoomed: boolean } {
    const fullStart = data.windowStartMs;
    const fullEnd = Math.max(fullStart + 1, data.windowEndMs);
    const fullSpan = fullEnd - fullStart;
    const startMs = viewStartMs !== undefined ? Math.min(Math.max(viewStartMs, fullStart), fullEnd - 1) : fullStart;
    const endMs = viewEndMs !== undefined ? Math.min(Math.max(viewEndMs, startMs + 1), fullEnd) : fullEnd;
    const isZoomed = (endMs - startMs) < fullSpan * 0.995;
    return { startMs, endMs, isZoomed };
  }

  function updateControls(data?: QuotaHistoryResponse) {
    const activePeriod: QuotaHistoryPeriod = data?.period ?? 'fiveHour';
    fiveHourBtn.classList.toggle('is-active', activePeriod === 'fiveHour');
    fiveHourBtn.setAttribute('aria-checked', activePeriod === 'fiveHour' ? 'true' : 'false');
    weeklyBtn.classList.toggle('is-active', activePeriod === 'weekly');
    weeklyBtn.setAttribute('aria-checked', activePeriod === 'weekly' ? 'true' : 'false');

    yAutoBtn.classList.toggle('is-active', yScaleMode === 'auto');
    yAutoBtn.setAttribute('aria-checked', yScaleMode === 'auto' ? 'true' : 'false');
    yFullBtn.classList.toggle('is-active', yScaleMode === 'full');
    yFullBtn.setAttribute('aria-checked', yScaleMode === 'full' ? 'true' : 'false');

    fiveHourBtn.disabled = busy;
    weeklyBtn.disabled = busy;
    prevBtn.disabled = busy || !data?.hasOlder;
    nextBtn.disabled = busy || !data?.hasNewer;
    refreshBtn.disabled = busy;

    if (data && data.series.length > 0) {
      const vp = currentViewport(data);
      resetZoomBtn.hidden = !vp.isZoomed;
      const visible = data.series.filter(s => !hiddenTags.has(s.accountTag));
      const minSpan = data.period === 'weekly' ? MIN_ZOOM_SPAN_WEEKLY_MS : MIN_ZOOM_SPAN_5H_MS;
      const bounds = computeDataBounds(visible, data.windowStartMs, data.windowEndMs, minSpan);
      const fullSpan = Math.max(1, data.windowEndMs - data.windowStartMs);
      const tightBounds = bounds ? (bounds.endMs - bounds.startMs) < fullSpan * 0.72 : false;
      const alreadyFocused = Boolean(
        bounds
        && Math.abs(vp.startMs - bounds.startMs) < fullSpan * 0.04
        && Math.abs(vp.endMs - bounds.endMs) < fullSpan * 0.04,
      );
      focusBtn.hidden = !tightBounds || alreadyFocused;
    } else {
      resetZoomBtn.hidden = true;
      focusBtn.hidden = true;
    }
  }

  interface VisibleChartContext {
    visibleSeries: QuotaHistorySeries[];
    multiVisible: boolean;
    mixedTiers: boolean;
    tierBreakdown: QuotaHistoryTierBreakdown[];
    totalConsumedPct: number;
    totalTurns: number;
    continuedTurns: number;
    coldTurns: number;
    fallbackColdTurns: number;
    periodBuckets: QuotaHistoryBucket[];
    hourlyBuckets: QuotaHistoryBucket[];
    peakPeriodPct?: { label: string; deltaPct: number; turns: number };
    peakHourPct?: { hour: number; label: string; deltaPct: number; turns: number };
    peakPeriodTurns?: { label: string; deltaPct: number; turns: number };
    peakHourTurns?: { hour: number; label: string; deltaPct: number; turns: number };
    metric: QuotaSubChartMetric;
  }

  function filterBucketsByVisible(buckets: readonly QuotaHistoryBucket[]): QuotaHistoryBucket[] {
    if (hiddenTags.size === 0) return buckets as QuotaHistoryBucket[];
    const filtered: QuotaHistoryBucket[] = buckets.map(b => {
      if (!b.segments) return { ...b };
      const segs = b.segments.filter(s => !hiddenTags.has(s.accountTag));
      let deltaPct = 0;
      let turns = 0;
      for (const s of segs) {
        deltaPct += s.deltaPct;
        turns += s.turns;
      }
      return {
        label: b.label,
        ...(b.startMs !== undefined ? { startMs: b.startMs } : {}),
        ...(b.endMs !== undefined ? { endMs: b.endMs } : {}),
        deltaPct: Math.round(deltaPct * 10_000) / 10_000,
        turns,
        ...(segs.length > 0 ? { segments: segs } : {}),
      };
    });
    let pctPeakIdx = -1;
    let pctPeakVal = 0;
    let turnsPeakIdx = -1;
    let turnsPeakVal = 0;
    let turnsTieDelta = -1;
    for (let i = 0; i < filtered.length; i += 1) {
      const b = filtered[i];
      if (b.deltaPct > pctPeakVal) {
        pctPeakVal = b.deltaPct;
        pctPeakIdx = i;
      }
      if (b.turns > turnsPeakVal || (b.turns > 0 && b.turns === turnsPeakVal && b.deltaPct > turnsTieDelta)) {
        turnsPeakVal = b.turns;
        turnsTieDelta = b.deltaPct;
        turnsPeakIdx = i;
      }
    }
    if (pctPeakIdx >= 0 && pctPeakVal > 0) filtered[pctPeakIdx].isPeak = true;
    if (turnsPeakIdx >= 0 && turnsPeakVal > 0) filtered[turnsPeakIdx].isTurnsPeak = true;
    return filtered;
  }

  function computeVisibleContext(data: QuotaHistoryResponse): VisibleChartContext {
    const visibleSeries = data.series.filter(s => !hiddenTags.has(s.accountTag));
    const multiVisible = visibleSeries.length > 1;
    const usePrecomputed = hiddenTags.size === 0;

    let tierBreakdown: QuotaHistoryTierBreakdown[] = [];
    let mixedTiers = false;
    if (usePrecomputed && data.summary.tierBreakdown !== undefined) {
      tierBreakdown = data.summary.tierBreakdown;
      mixedTiers = Boolean(data.summary.mixedTiers);
    } else {
      const hasKnown = visibleSeries.some(s => Boolean(s.plan?.trim()));
      if (hasKnown) {
        const unknownLabel = pick('其他套餐', '其他方案', 'Other');
        const map = new Map<string, QuotaHistoryTierBreakdown>();
        for (const s of visibleSeries) {
          const tier = s.plan?.trim() || unknownLabel;
          let g = map.get(tier);
          if (!g) {
            g = { tier, accountCount: 0, consumedPct: 0, turns: 0 };
            map.set(tier, g);
          }
          g.accountCount += 1;
          g.consumedPct = Math.round((g.consumedPct + s.windowConsumedPct) * 10_000) / 10_000;
          g.turns += s.sampleTurns;
        }
        tierBreakdown = [...map.values()];
        mixedTiers = tierBreakdown.length > 1;
      }
    }

    const totalConsumedPct = usePrecomputed
      ? data.summary.totalConsumedPct
      : Math.round(visibleSeries.reduce((acc, s) => acc + s.windowConsumedPct, 0) * 10_000) / 10_000;
    const totalTurns = usePrecomputed
      ? data.summary.totalTurns
      : visibleSeries.reduce((acc, s) => acc + s.sampleTurns, 0);
    const continuedTurns = usePrecomputed
      ? data.summary.continuedTurns
      : visibleSeries.reduce((acc, s) => acc + s.continuedTurns, 0);
    const coldTurns = usePrecomputed
      ? data.summary.coldTurns
      : visibleSeries.reduce((acc, s) => acc + s.coldTurns, 0);
    const fallbackColdTurns = usePrecomputed
      ? data.summary.fallbackColdTurns
      : visibleSeries.reduce((acc, s) => acc + s.fallbackColdTurns, 0);

    const periodBuckets = filterBucketsByVisible(data.periodBuckets);
    const hourlyBuckets = filterBucketsByVisible(data.hourlyBuckets);
    const pPct = periodBuckets.find(b => b.isPeak);
    const hPctIdx = hourlyBuckets.findIndex(b => b.isPeak);
    const pTurns = periodBuckets.find(b => b.isTurnsPeak);
    const hTurnsIdx = hourlyBuckets.findIndex(b => b.isTurnsPeak);

    const metric: QuotaSubChartMetric = subMetricOverride !== null
      ? subMetricOverride
      : (mixedTiers && totalTurns > 0 ? 'turns' : 'pct');

    return {
      visibleSeries,
      multiVisible,
      mixedTiers,
      tierBreakdown,
      totalConsumedPct,
      totalTurns,
      continuedTurns,
      coldTurns,
      fallbackColdTurns,
      periodBuckets,
      hourlyBuckets,
      ...(pPct ? { peakPeriodPct: { label: pPct.label, deltaPct: pPct.deltaPct, turns: pPct.turns } } : {}),
      ...(hPctIdx >= 0 ? {
        peakHourPct: {
          hour: hPctIdx,
          label: `${pad2(hPctIdx)}:00`,
          deltaPct: hourlyBuckets[hPctIdx].deltaPct,
          turns: hourlyBuckets[hPctIdx].turns,
        },
      } : {}),
      ...(pTurns ? { peakPeriodTurns: { label: pTurns.label, deltaPct: pTurns.deltaPct, turns: pTurns.turns } } : {}),
      ...(hTurnsIdx >= 0 ? {
        peakHourTurns: {
          hour: hTurnsIdx,
          label: `${pad2(hTurnsIdx)}:00`,
          deltaPct: hourlyBuckets[hTurnsIdx].deltaPct,
          turns: hourlyBuckets[hTurnsIdx].turns,
        },
      } : {}),
      metric,
    };
  }

  function formatTierSplit(breakdown: readonly QuotaHistoryTierBreakdown[], sep = ' · '): string {
    return breakdown
      .slice(0, 3)
      .map(t => `${t.tier} -${formatPct(t.consumedPct, 1)}`)
      .join(sep);
  }

  function updateSummaryMeta(data: QuotaHistoryResponse) {
    if (!data.series.length) {
      summaryMeta.textContent = !data.enabled && !data.hasAnyData
        ? pick('未开启本地快照', '未開啟本機快照', 'Telemetry off')
        : pick('暂无采样', '暫無採樣', 'No samples');
      return;
    }
    const periodLabel = data.period === 'weekly' ? pick('周', '週', '7d') : '5h';
    if (data.summary.mixedTiers && data.summary.tierBreakdown?.length) {
      const bits: string[] = [periodLabel];
      if (data.summary.totalTurns > 0) {
        bits.push(pick(`${data.summary.totalTurns} 轮`, `${data.summary.totalTurns} 輪`, `${data.summary.totalTurns}t`));
      }
      bits.push(formatTierSplit(data.summary.tierBreakdown, ' / '));
      summaryMeta.textContent = bits.join(' · ');
      return;
    }
    const consumed = formatPct(data.summary.totalConsumedPct);
    const bits: string[] = [
      `${periodLabel} · ${pick(`净耗 ${consumed}`, `淨耗 ${consumed}`, `-${consumed}`)}`,
    ];
    if (data.summary.totalTurns > 0) {
      bits.push(pick(`${data.summary.totalTurns} 轮`, `${data.summary.totalTurns} 輪`, `${data.summary.totalTurns}t`));
    }
    summaryMeta.textContent = bits.join(' · ');
  }

  function defaultSummaryText(data: QuotaHistoryResponse): string {
    const vis = computeVisibleContext(data);
    const parts: string[] = [];

    if (vis.mixedTiers && vis.tierBreakdown.length > 0) {
      if (vis.totalTurns > 0) {
        const reuseBits: string[] = [];
        if (vis.continuedTurns > 0) {
          reuseBits.push(pick(`续接 ${vis.continuedTurns}`, `續接 ${vis.continuedTurns}`, `${vis.continuedTurns} cont.`));
        }
        if (vis.coldTurns > 0) {
          reuseBits.push(pick(`冷启 ${vis.coldTurns}`, `冷啟 ${vis.coldTurns}`, `${vis.coldTurns} cold`));
        }
        if (vis.fallbackColdTurns > 0) {
          reuseBits.push(pick(`回退 ${vis.fallbackColdTurns}`, `回退 ${vis.fallbackColdTurns}`, `${vis.fallbackColdTurns} fallback`));
        }
        const turnsLabel = pick(`${vis.totalTurns} 轮`, `${vis.totalTurns} 輪`, `${vis.totalTurns} turns`);
        parts.push(reuseBits.length ? `${turnsLabel}（${reuseBits.join(' / ')}）` : turnsLabel);
      }
      parts.push(formatTierSplit(vis.tierBreakdown, ' · '));
      if (vis.metric === 'turns') {
        if (data.period === 'weekly' && vis.peakHourTurns) {
          parts.push(pick(
            `高峰时段 ${vis.peakHourTurns.label}（${vis.peakHourTurns.turns} 轮）`,
            `高峰時段 ${vis.peakHourTurns.label}（${vis.peakHourTurns.turns} 輪）`,
            `Peak hour ${vis.peakHourTurns.label} (${vis.peakHourTurns.turns} turns)`,
          ));
        } else if (vis.peakPeriodTurns) {
          parts.push(pick(
            `峰值 ${vis.peakPeriodTurns.label}（${vis.peakPeriodTurns.turns} 轮）`,
            `峰值 ${vis.peakPeriodTurns.label}（${vis.peakPeriodTurns.turns} 輪）`,
            `Peak ${vis.peakPeriodTurns.label} (${vis.peakPeriodTurns.turns} turns)`,
          ));
        }
      } else {
        parts.push(pick('混档 % 仅供参考', '混檔 % 僅供參考', 'Mixed-tier % reference only'));
      }
    } else {
      const consumed = formatPct(vis.totalConsumedPct);
      parts.push(pick(`窗口净耗 ${consumed}`, `視窗淨耗 ${consumed}`, `Window delta ${consumed}`));
      if (vis.totalTurns > 0) {
        const reuseBits: string[] = [];
        if (vis.continuedTurns > 0) {
          reuseBits.push(pick(`续接 ${vis.continuedTurns}`, `續接 ${vis.continuedTurns}`, `${vis.continuedTurns} cont.`));
        }
        if (vis.coldTurns > 0) {
          reuseBits.push(pick(`冷启 ${vis.coldTurns}`, `冷啟 ${vis.coldTurns}`, `${vis.coldTurns} cold`));
        }
        if (vis.fallbackColdTurns > 0) {
          reuseBits.push(pick(`回退 ${vis.fallbackColdTurns}`, `回退 ${vis.fallbackColdTurns}`, `${vis.fallbackColdTurns} fallback`));
        }
        const turnsLabel = pick(`${vis.totalTurns} 轮`, `${vis.totalTurns} 輪`, `${vis.totalTurns} turns`);
        parts.push(reuseBits.length ? `${turnsLabel}（${reuseBits.join(' / ')}）` : turnsLabel);
      }
      if (vis.metric === 'turns') {
        if (data.period === 'weekly' && vis.peakHourTurns) {
          parts.push(pick(
            `高峰时段 ${vis.peakHourTurns.label}（${vis.peakHourTurns.turns} 轮）`,
            `高峰時段 ${vis.peakHourTurns.label}（${vis.peakHourTurns.turns} 輪）`,
            `Peak hour ${vis.peakHourTurns.label} (${vis.peakHourTurns.turns} turns)`,
          ));
        } else if (vis.peakPeriodTurns) {
          parts.push(pick(
            `峰值 ${vis.peakPeriodTurns.label}（${vis.peakPeriodTurns.turns} 轮）`,
            `峰值 ${vis.peakPeriodTurns.label}（${vis.peakPeriodTurns.turns} 輪）`,
            `Peak ${vis.peakPeriodTurns.label} (${vis.peakPeriodTurns.turns} turns)`,
          ));
        }
      } else if (data.period === 'weekly' && vis.peakHourPct) {
        parts.push(pick(
          `高峰时段 ${vis.peakHourPct.label}（+${formatPct(vis.peakHourPct.deltaPct)}）`,
          `高峰時段 ${vis.peakHourPct.label}（+${formatPct(vis.peakHourPct.deltaPct)}）`,
          `Peak hour ${vis.peakHourPct.label} (+${formatPct(vis.peakHourPct.deltaPct)})`,
        ));
      } else if (vis.peakPeriodPct) {
        parts.push(pick(
          `峰值 ${vis.peakPeriodPct.label}（+${formatPct(vis.peakPeriodPct.deltaPct)}）`,
          `峰值 ${vis.peakPeriodPct.label}（+${formatPct(vis.peakPeriodPct.deltaPct)}）`,
          `Peak ${vis.peakPeriodPct.label} (+${formatPct(vis.peakPeriodPct.deltaPct)})`,
        ));
      }
    }

    if (data.summary.resetCount > 0) {
      parts.push(pick(
        `捕获重置 ${data.summary.resetCount} 次`,
        `捕獲重置 ${data.summary.resetCount} 次`,
        `${data.summary.resetCount} reset(s)`,
      ));
    }
    return parts.join(' · ');
  }

  function formatPointDetail(series: QuotaHistorySeries, point: QuotaHistoryPoint): string {
    const showRemaining = barMode !== 'used';
    const mainVal = showRemaining
      ? pick(`剩余 ${formatPct(point.remainingPct)}`, `剩餘 ${formatPct(point.remainingPct)}`, `${formatPct(point.remainingPct)} left`)
      : pick(`已用 ${formatPct(point.usedPct)}`, `已用 ${formatPct(point.usedPct)}`, `${formatPct(point.usedPct)} used`);
    const accountLabel = series.plan ? `${series.label} [${series.plan}]` : series.label;
    const bits: string[] = [formatDateTimeShort(point.ts), accountLabel, mainVal];
    if (point.reset) {
      bits.push(pick('窗口已重置', '視窗已重置', 'Window reset'));
    } else if (point.deltaPct !== null) {
      bits.push(pick(`变化 ${formatDeltaPct(point.deltaPct)}`, `變化 ${formatDeltaPct(point.deltaPct)}`, `delta ${formatDeltaPct(point.deltaPct)}`));
    }
    if (point.sessionReuse && point.sessionReuse !== 'none') {
      const reuseName = point.sessionReuse === 'continued'
        ? pick('同会话续接', '同工作階段續接', 'continued')
        : point.sessionReuse === 'cold'
          ? pick('冷启动', '冷啟動', 'cold')
          : pick('回退冷启', '回退冷啟', 'fallback-cold');
      bits.push(reuseName);
    } else if (point.turns && point.turns > 1) {
      bits.push(pick(`${point.turns} 轮合并`, `${point.turns} 輪合併`, `${point.turns} turns`));
    }
    if (point.model) bits.push(point.model);
    return bits.join(' · ');
  }

  function formatResetDetail(marker: QuotaHistoryResetMarker): string {
    const kindLabel = marker.source === 'observed'
      ? pick('实际捕获重置', '實際捕獲重置', 'Observed reset')
      : pick('预计重置时间', '預計重置時間', 'Scheduled reset');
    return `${formatDateTimeShort(marker.ts)} · ${marker.accountLabel} · ${kindLabel}`;
  }

  function applyWheelZoom(data: QuotaHistoryResponse, deltaY: number, cursorRatio: number) {
    const fullStart = data.windowStartMs;
    const fullEnd = Math.max(fullStart + 1, data.windowEndMs);
    const fullSpan = fullEnd - fullStart;
    const minSpan = Math.min(
      fullSpan,
      data.period === 'weekly' ? MIN_ZOOM_SPAN_WEEKLY_MS : MIN_ZOOM_SPAN_5H_MS,
    );
    const vp = currentViewport(data);
    const curSpan = vp.endMs - vp.startMs;
    const factor = deltaY < 0 ? WHEEL_ZOOM_IN_FACTOR : 1 / WHEEL_ZOOM_IN_FACTOR;
    const nextSpan = Math.min(Math.max(curSpan * factor, minSpan), fullSpan);
    if (Math.abs(nextSpan - curSpan) < 1) return;

    const r = Math.min(Math.max(cursorRatio, 0), 1);
    const anchorTs = vp.startMs + r * curSpan;
    let nextStart = anchorTs - r * nextSpan;
    let nextEnd = nextStart + nextSpan;
    if (nextStart < fullStart) {
      nextStart = fullStart;
      nextEnd = Math.min(fullEnd, nextStart + nextSpan);
    }
    if (nextEnd > fullEnd) {
      nextEnd = fullEnd;
      nextStart = Math.max(fullStart, nextEnd - nextSpan);
    }
    viewStartMs = nextStart;
    viewEndMs = nextEnd;
    paintMainChartViewport(data);
  }

  function updateRangeHeader(data: QuotaHistoryResponse) {
    const vp = currentViewport(data);
    rangeText.textContent = vp.isZoomed
      ? formatWindowRange(vp.startMs, vp.endMs, data.period)
      : formatWindowRange(data.windowStartMs, data.windowEndMs, data.period);
    rangeBadge.textContent = vp.isZoomed
      ? pick('已缩放', '已縮放', 'Zoomed')
      : data.windowIndex === 0
        ? pick(`最新窗口 · 1/${data.totalWindows}`, `最新視窗 · 1/${data.totalWindows}`, `Latest · 1/${data.totalWindows}`)
        : pick(
          `前 ${data.windowIndex} 周期 · ${data.windowIndex + 1}/${data.totalWindows}`,
          `前 ${data.windowIndex} 週期 · ${data.windowIndex + 1}/${data.totalWindows}`,
          `-${data.windowIndex} · ${data.windowIndex + 1}/${data.totalWindows}`,
        );
  }

  function paintMainChartViewport(data: QuotaHistoryResponse) {
    chartRenderAbort?.abort();
    chartRenderAbort = new AbortController();
    const chartSignal = chartRenderAbort.signal;
    const vp = currentViewport(data);
    chartHost.classList.toggle('is-zoomed', vp.isZoomed);
    updateRangeHeader(data);
    updateControls(data);
    chartHost.replaceChildren(renderMainChart(data, chartSignal));
  }

  function renderMainChart(data: QuotaHistoryResponse, localSignal: AbortSignal): SVGSVGElement {
    const W = MAIN_CHART_W;
    const H = MAIN_CHART_H;
    const padL = MAIN_PAD_L;
    const padR = MAIN_PAD_R;
    const padT = MAIN_PAD_T;
    const padB = MAIN_PAD_B;
    const plotW = MAIN_PLOT_W;
    const plotH = H - padT - padB;
    const vp = currentViewport(data);
    const viewSpanMs = Math.max(1, vp.endMs - vp.startMs);
    const showRemaining = barMode !== 'used';
    const visibleSeries = data.series.filter(s => !hiddenTags.has(s.accountTag));
    const visibleTagSet = new Set(visibleSeries.map(s => s.accountTag));
    const { yMin, yMax } = computeYDomain(visibleSeries, showRemaining, yScaleMode, vp.startMs, vp.endMs);
    const ySpan = Math.max(0.0001, yMax - yMin);

    const xOf = (ts: number) => padL + ((ts - vp.startMs) / viewSpanMs) * plotW;
    const yOf = (pt: QuotaHistoryPoint) => {
      const pct = Math.min(Math.max(showRemaining ? pt.remainingPct : pt.usedPct, 0), 100);
      return padT + (1 - (pct - yMin) / ySpan) * plotH;
    };

    const clipSeqId = ++clipSeq;
    const clipId = `ggw-qh-clip-${clipSeqId}`;
    const svg = svgEl(doc, 'svg', {
      viewBox: `0 0 ${W} ${H}`,
      class: vp.isZoomed ? 'ggw-qh-svg is-zoomed' : 'ggw-qh-svg',
      role: 'img',
      'aria-label': pick('额度变化折线图', '額度變化折線圖', 'Quota trajectory line chart'),
    });

    const defs = svgEl(doc, 'defs');
    const clipPath = svgEl(doc, 'clipPath', { id: clipId });
    clipPath.append(svgEl(doc, 'rect', {
      x: padL - 6,
      y: padT - 8,
      width: plotW + 12,
      height: plotH + 16,
    }));
    defs.append(clipPath);

    const singleVisible = visibleSeries.length === 1;
    const gradIds = new Map<string, string>();
    for (let sIdx = 0; sIdx < visibleSeries.length; sIdx += 1) {
      const s = visibleSeries[sIdx];
      const gradId = `ggw-qh-grad-${clipSeqId}-${sIdx}`;
      gradIds.set(s.accountTag, gradId);
      const color = seriesColorVar(s.colorIndex);
      const grad = svgEl(doc, 'linearGradient', {
        id: gradId,
        x1: '0',
        y1: String(padT),
        x2: '0',
        y2: String(padT + plotH),
        gradientUnits: 'userSpaceOnUse',
      });
      grad.append(
        svgEl(doc, 'stop', {
          offset: '0%',
          'stop-color': color,
          'stop-opacity': singleVisible ? '0.18' : '0.09',
        }),
        svgEl(doc, 'stop', {
          offset: '75%',
          'stop-color': color,
          'stop-opacity': singleVisible ? '0.03' : '0.015',
        }),
        svgEl(doc, 'stop', {
          offset: '100%',
          'stop-color': color,
          'stop-opacity': '0',
        }),
      );
      defs.append(grad);
    }
    svg.append(defs);

    // Clear Y-axis unit caption at top-left + subtle zoom hint at top-right.
    const unitCaption = svgEl(doc, 'text', {
      x: padL,
      y: 12,
      'text-anchor': 'start',
      class: 'ggw-qh-unit-caption',
    });
    const yRangeHint = yScaleMode === 'auto'
      ? ` · ${formatAxisPct(yMin, ySpan)}–${formatAxisPct(yMax, ySpan)}`
      : '';
    unitCaption.textContent = (showRemaining
      ? pick('剩余额度 % · 向下消耗', '剩餘額度 % · 向下消耗', 'Remaining % · drops on use')
      : pick('已用额度 % · 向上累计', '已用額度 % · 向上累計', 'Used % · rises on use')) + yRangeHint;
    svg.append(unitCaption);

    const zoomHint = svgEl(doc, 'text', {
      x: W - padR,
      y: 12,
      'text-anchor': 'end',
      class: 'ggw-qh-zoom-hint',
    });
    zoomHint.textContent = vp.isZoomed
      ? pick('滚轮缩放 · 拖拽平移 · 双击还原', '滾輪縮放 · 拖曳平移 · 雙擊還原', 'Wheel zoom · drag pan · dbl-click reset')
      : pick('滚轮缩放局部', '滾輪縮放局部', 'Wheel to zoom');
    svg.append(zoomHint);

    // Horizontal grid & adaptive Y-axis labels (yMin, yMid, yMax + 25%/75% minor guides)
    for (const ratio of [0, 0.25, 0.5, 0.75, 1]) {
      const y = padT + (1 - ratio) * plotH;
      const isMajor = ratio === 0 || ratio === 0.5 || ratio === 1;
      svg.append(svgEl(doc, 'line', {
        x1: padL,
        x2: W - padR,
        y1: y.toFixed(1),
        y2: y.toFixed(1),
        class: ratio === 0 ? 'ggw-qh-grid is-base' : isMajor ? 'ggw-qh-grid' : 'ggw-qh-grid-minor',
      }));
      if (isMajor) {
        const val = yMin + ratio * ySpan;
        const label = svgEl(doc, 'text', {
          x: padL - 8,
          y: (y + 3.5).toFixed(1),
          'text-anchor': 'end',
          class: 'ggw-qh-axis',
        });
        label.textContent = formatAxisPct(val, ySpan);
        svg.append(label);
      }
    }

    // X axis time ticks (5 evenly spaced anchors with crisp baseline ticks and generous bottom margin)
    const tickCount = 5;
    const baseLineY = padT + plotH;
    for (let i = 0; i < tickCount; i += 1) {
      const ratio = i / (tickCount - 1);
      const ts = vp.startMs + ratio * viewSpanMs;
      const x = padL + ratio * plotW;
      svg.append(svgEl(doc, 'line', {
        x1: x.toFixed(1),
        x2: x.toFixed(1),
        y1: baseLineY.toFixed(1),
        y2: (baseLineY + 4).toFixed(1),
        class: 'ggw-qh-xtick',
      }));
      const textAnchor = i === 0 ? 'start' : i === tickCount - 1 ? 'end' : 'middle';
      const label = svgEl(doc, 'text', {
        x: x.toFixed(1),
        y: H - 10,
        'text-anchor': textAnchor,
        class: 'ggw-qh-axis',
      });
      label.textContent = formatAxisTick(ts, data.period, viewSpanMs);
      svg.append(label);
    }

    // Dedicated annotation band at y = 29 (well below top caption y = 12 and well above top grid padT = 40).
    const annotationY = padT - 11;

    // Subtle "Now" vertical reference hairline when current time falls inside current viewport.
    let nowX: number | undefined;
    if (data.nowMs > vp.startMs + viewSpanMs * 0.01 && data.nowMs < vp.endMs - viewSpanMs * 0.01) {
      nowX = xOf(data.nowMs);
      svg.append(svgEl(doc, 'line', {
        x1: nowX.toFixed(1),
        x2: nowX.toFixed(1),
        y1: padT,
        y2: baseLineY,
        class: 'ggw-qh-now-line',
      }));
      const nowLabel = svgEl(doc, 'text', {
        x: nowX.toFixed(1),
        y: annotationY.toFixed(1),
        'text-anchor': nowX > W - padR - 30 ? 'end' : nowX < padL + 30 ? 'start' : 'middle',
        class: 'ggw-qh-now-label',
      });
      nowLabel.textContent = pick('现在', '現在', 'Now');
      svg.append(nowLabel);
    }

    // Vertical reset markers inside viewport (crisp hairline + tiny diamond anchor, never colliding with top caption)
    const multiAccount = data.series.length > 1;
    let lastLabelX = -100;
    for (const marker of data.resetMarkers) {
      if (!visibleTagSet.has(marker.accountTag)) continue;
      if (marker.ts < vp.startMs || marker.ts > vp.endMs) continue;
      const x = xOf(marker.ts);
      const strokeColor = multiAccount
        ? seriesColorVar(marker.colorIndex)
        : (marker.source === 'observed' ? 'var(--accent)' : 'var(--ink-dim)');
      const g = svgEl(doc, 'g', { class: 'ggw-qh-reset-group' });
      const line = svgEl(doc, 'line', {
        x1: x.toFixed(1),
        x2: x.toFixed(1),
        y1: padT,
        y2: baseLineY,
        stroke: strokeColor,
        class: marker.source === 'observed' ? 'ggw-qh-reset-line is-observed' : 'ggw-qh-reset-line',
      });
      g.append(line);

      const dSize = marker.source === 'observed' ? 3.2 : 2.5;
      const diamond = svgEl(doc, 'polygon', {
        points: [
          `${x.toFixed(1)},${(padT - dSize).toFixed(1)}`,
          `${(x + dSize).toFixed(1)},${padT.toFixed(1)}`,
          `${x.toFixed(1)},${(padT + dSize).toFixed(1)}`,
          `${(x - dSize).toFixed(1)},${padT.toFixed(1)}`,
        ].join(' '),
        fill: strokeColor,
        class: 'ggw-qh-reset-tick',
      });
      g.append(diamond);

      const nearNow = nowX !== undefined && Math.abs(x - nowX) < 38;
      const closeToPrev = x - lastLabelX < 46;
      if (!nearNow && !closeToPrev) {
        const anchor = x > W - padR - 42 ? 'end' : x < padL + 42 ? 'start' : 'middle';
        const tagText = svgEl(doc, 'text', {
          x: x.toFixed(1),
          y: annotationY.toFixed(1),
          'text-anchor': anchor,
          fill: strokeColor,
          class: 'ggw-qh-reset-label',
        });
        tagText.textContent = marker.source === 'observed'
          ? pick('重置', '重置', 'Reset')
          : `${formatTimeShort(marker.ts)} ${pick('重置', '重置', 'reset')}`;
        g.append(tagText);
        lastLabelX = x;
      }

      const hit = svgEl(doc, 'rect', {
        x: (x - 5).toFixed(1),
        y: padT - 8,
        width: 10,
        height: plotH + 8,
        fill: 'transparent',
        class: 'ggw-qh-hit',
      });
      const detail = formatResetDetail(marker);
      const titleNode = svgEl(doc, 'title');
      titleNode.textContent = detail;
      hit.append(titleNode);
      hit.addEventListener('mouseenter', () => {
        inspector.textContent = detail;
        inspector.classList.add('is-hovering');
      }, { signal: localSignal });
      hit.addEventListener('mouseleave', () => {
        inspector.textContent = defaultSummaryText(data);
        inspector.classList.remove('is-hovering');
      }, { signal: localSignal });
      g.append(hit);
      svg.append(g);
    }

    // Clipped plot group for gradient washes, crisp lines, terminal beacons, and hover crosshair.
    const plotGroup = svgEl(doc, 'g', { 'clip-path': `url(#${clipId})` });
    const crosshair = svgEl(doc, 'line', {
      x1: padL,
      x2: padL,
      y1: padT,
      y2: baseLineY,
      class: 'ggw-qh-crosshair',
    });
    const hoverHalo = svgEl(doc, 'circle', {
      cx: padL,
      cy: padT,
      r: 7,
      class: 'ggw-qh-hover-halo',
    });
    plotGroup.append(crosshair, hoverHalo);

    for (const s of visibleSeries) {
      if (!s.points.length) continue;
      const color = seriesColorVar(s.colorIndex);
      const gradId = gradIds.get(s.accountTag);
      const coords = s.points.map(pt => ({ x: xOf(pt.ts), y: yOf(pt), pt }));

      // Soft vertical gradient wash under every continuous (non-reset) run.
      if (coords.length >= 2 && gradId) {
        let runStart = 0;
        const emitAreaRun = (startIdx: number, endIdx: number) => {
          if (endIdx - startIdx < 1) return;
          const run = coords.slice(startIdx, endIdx + 1);
          const d = [
            `M ${run[0].x.toFixed(1)} ${baseLineY.toFixed(1)}`,
            ...run.map(c => `L ${c.x.toFixed(1)} ${c.y.toFixed(1)}`),
            `L ${run[run.length - 1].x.toFixed(1)} ${baseLineY.toFixed(1)}`,
            'Z',
          ].join(' ');
          plotGroup.append(svgEl(doc, 'path', {
            d,
            fill: `url(#${gradId})`,
            class: 'ggw-qh-area',
          }));
        };
        for (let i = 1; i < coords.length; i += 1) {
          if (coords[i].pt.reset) {
            emitAreaRun(runStart, i - 1);
            runStart = i;
          }
        }
        emitAreaRun(runStart, coords.length - 1);
      }

      for (let i = 1; i < coords.length; i += 1) {
        const prev = coords[i - 1];
        const curr = coords[i];
        if (curr.pt.ts < vp.startMs && prev.pt.ts < vp.startMs) continue;
        if (curr.pt.ts > vp.endMs && prev.pt.ts > vp.endMs) continue;
        plotGroup.append(svgEl(doc, 'line', {
          x1: prev.x.toFixed(1),
          y1: prev.y.toFixed(1),
          x2: curr.x.toFixed(1),
          y2: curr.y.toFixed(1),
          stroke: color,
          class: curr.pt.reset ? 'ggw-qh-line-reset-jump' : 'ggw-qh-line',
        }));
      }

      // Render solid dots kept hidden at rest (eliminating beaded hollow rings);
      // only the rightmost terminal point per series shows as a crisp live beacon,
      // while any point smoothly surfaces with crosshair + halo on hover/focus.
      const inViewCoords = coords.filter(c => c.pt.ts >= vp.startMs && c.pt.ts <= vp.endMs);
      const latestCoord = inViewCoords[inViewCoords.length - 1];
      if (latestCoord) {
        plotGroup.append(svgEl(doc, 'circle', {
          cx: latestCoord.x.toFixed(1),
          cy: latestCoord.y.toFixed(1),
          r: 6,
          fill: color,
          class: 'ggw-qh-latest-halo',
        }));
      }
      for (const c of inViewCoords) {
        const isLatest = c === latestCoord;
        const classes = ['ggw-qh-node'];
        if (c.pt.reset) classes.push('is-reset');
        if (isLatest) classes.push('is-latest');
        const dot = svgEl(doc, 'circle', {
          cx: c.x.toFixed(1),
          cy: c.y.toFixed(1),
          r: isLatest ? 2.9 : 3.2,
          fill: color,
          class: classes.join(' '),
        });
        plotGroup.append(dot);

        const hit = svgEl(doc, 'circle', {
          cx: c.x.toFixed(1),
          cy: c.y.toFixed(1),
          r: 8,
          fill: 'transparent',
          tabindex: 0,
          class: 'ggw-qh-hit',
        });
        const detail = formatPointDetail(s, c.pt);
        const titleNode = svgEl(doc, 'title');
        titleNode.textContent = detail;
        hit.append(titleNode);
        const restRadius = isLatest ? '2.9' : '3.2';
        const show = () => {
          dot.classList.add('is-active');
          dot.setAttribute('r', '4');
          crosshair.setAttribute('x1', c.x.toFixed(1));
          crosshair.setAttribute('x2', c.x.toFixed(1));
          crosshair.classList.add('is-visible');
          hoverHalo.setAttribute('cx', c.x.toFixed(1));
          hoverHalo.setAttribute('cy', c.y.toFixed(1));
          hoverHalo.setAttribute('fill', color);
          hoverHalo.classList.add('is-visible');
          inspector.textContent = detail;
          inspector.classList.add('is-hovering');
        };
        const hide = () => {
          dot.classList.remove('is-active');
          dot.setAttribute('r', restRadius);
          crosshair.classList.remove('is-visible');
          hoverHalo.classList.remove('is-visible');
          inspector.textContent = defaultSummaryText(data);
          inspector.classList.remove('is-hovering');
        };
        hit.addEventListener('mouseenter', show, { signal: localSignal });
        hit.addEventListener('focus', show, { signal: localSignal });
        hit.addEventListener('mouseleave', hide, { signal: localSignal });
        hit.addEventListener('blur', hide, { signal: localSignal });
        plotGroup.append(hit);
      }
    }
    svg.append(plotGroup);
    return svg;
  }

  function formatBucketDetail(
    title: string,
    bucket: QuotaHistoryBucket,
    metric: QuotaSubChartMetric,
    stacked: boolean,
    mixedTiers: boolean,
    activeSegs: readonly QuotaHistoryBucketSegment[],
  ): string {
    if (stacked && activeSegs.length > 0) {
      const pieces = activeSegs.map(seg => {
        const tag = seg.plan ? `${seg.accountLabel}[${seg.plan}]` : seg.accountLabel;
        if (metric === 'turns') {
          const pctNote = seg.deltaPct > 0 ? `(-${formatPct(seg.deltaPct, 1)})` : '';
          return `${tag} ${pick(`${seg.turns}轮`, `${seg.turns}輪`, `${seg.turns}t`)}${pctNote}`;
        }
        const turnsNote = seg.turns > 0 ? `(${pick(`${seg.turns}轮`, `${seg.turns}輪`, `${seg.turns}t`)})` : '';
        return `${tag} +${formatPct(seg.deltaPct, 1)}${turnsNote}`;
      }).join(' · ');
      if (metric === 'turns') {
        return `${title} · ${bucket.label} · ${pick(`共 ${bucket.turns} 轮`, `共 ${bucket.turns} 輪`, `${bucket.turns} turns`)}（${pieces}）`;
      }
      if (mixedTiers) {
        return `${title} · ${bucket.label} · ${pieces}`;
      }
      return `${title} · ${bucket.label} · ${pick(`共 +${formatPct(bucket.deltaPct)}`, `共 +${formatPct(bucket.deltaPct)}`, `+${formatPct(bucket.deltaPct)}`)}（${pieces}）`;
    }
    if (metric === 'turns') {
      const pctSuffix = bucket.deltaPct > 0 ? ` · +${formatPct(bucket.deltaPct)}` : '';
      return `${title} · ${bucket.label} · ${pick(`${bucket.turns} 轮`, `${bucket.turns} 輪`, `${bucket.turns} turns`)}${pctSuffix}`;
    }
    return `${title} · ${bucket.label} · +${formatPct(bucket.deltaPct)}${bucket.turns > 0 ? ` · ${pick(`${bucket.turns} 轮`, `${bucket.turns} 輪`, `${bucket.turns} turns`)}` : ''}`;
  }

  function renderBucketMiniChart(opts: {
    title: string;
    meta: string;
    buckets: readonly QuotaHistoryBucket[];
    metric: QuotaSubChartMetric;
    stacked: boolean;
    mixedTiers: boolean;
    labelStep: number;
    wide: boolean;
    boundaryTicks?: readonly string[];
    showBarValues?: boolean;
    data: QuotaHistoryResponse;
    localSignal: AbortSignal;
  }): HTMLElement {
    const wrap = ui.h('div', 'ggw-qh-sub');
    const subHead = ui.h('div', 'ggw-qh-sub-head');
    subHead.append(
      ui.h('span', 'ggw-qh-sub-title', opts.title),
      ui.h('span', 'ggw-qh-sub-meta', opts.meta),
    );
    wrap.append(subHead);

    const W = opts.wide ? 600 : 320;
    const H = opts.wide ? 96 : 92;
    const padL = opts.wide ? 12 : 16;
    const padR = opts.wide ? 12 : 16;
    const padT = opts.showBarValues ? 18 : 10;
    const padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const count = Math.max(1, opts.buckets.length);
    const valOf = (b: QuotaHistoryBucket) => (opts.metric === 'turns' ? b.turns : b.deltaPct);
    const maxVal = Math.max(...opts.buckets.map(valOf), 0.0001);
    const slotW = plotW / count;
    const gap = Math.min(4, slotW * 0.28);
    const maxBarW = opts.wide ? 28 : 20;
    const barW = Math.max(3, Math.min(maxBarW, slotW - gap));

    const svg = svgEl(doc, 'svg', {
      viewBox: `0 0 ${W} ${H}`,
      class: 'ggw-qh-mini-svg',
      role: 'img',
      'aria-label': opts.title,
    });
    svg.append(svgEl(doc, 'line', {
      x1: padL,
      x2: W - padR,
      y1: (padT + plotH).toFixed(1),
      y2: (padT + plotH).toFixed(1),
      class: 'ggw-qh-grid',
    }));

    let lastLabelX = -100;
    const minLabelGap = opts.wide ? 48 : 36;

    for (let i = 0; i < opts.buckets.length; i += 1) {
      const b = opts.buckets[i];
      const cx = padL + (i + 0.5) * slotW;
      const x = cx - barW / 2;
      const totalVal = valOf(b);
      const isPeak = opts.metric === 'turns' ? Boolean(b.isTurnsPeak) : Boolean(b.isPeak);
      const activeSegs = opts.stacked && b.segments?.length
        ? b.segments.filter(s => (opts.metric === 'turns' ? s.turns : s.deltaPct) > 0)
        : [];
      const detail = formatBucketDetail(opts.title, b, opts.metric, opts.stacked, opts.mixedTiers, activeSegs);

      let barTopY = padT + plotH - 1.5;
      if (totalVal <= 0) {
        const stub = svgEl(doc, 'rect', {
          x: x.toFixed(1),
          y: barTopY.toFixed(1),
          width: barW.toFixed(1),
          height: '1.5',
          rx: Math.min(3, barW / 2).toFixed(1),
          class: 'ggw-qh-bar is-zero',
        });
        const titleNode = svgEl(doc, 'title');
        titleNode.textContent = detail;
        stub.append(titleNode);
        stub.addEventListener('mouseenter', () => {
          inspector.textContent = detail;
          inspector.classList.add('is-hovering');
        }, { signal: opts.localSignal });
        stub.addEventListener('mouseleave', () => {
          inspector.textContent = defaultSummaryText(opts.data);
          inspector.classList.remove('is-hovering');
        }, { signal: opts.localSignal });
        svg.append(stub);
      } else if (activeSegs.length > 0) {
        const totalH = Math.max(4, (totalVal / maxVal) * plotH);
        barTopY = padT + plotH - totalH;
        const g = svgEl(doc, 'g', {
          class: isPeak ? 'ggw-qh-bar-stack is-peak' : 'ggw-qh-bar-stack',
        });
        let cursorY = padT + plotH;
        for (let sIdx = 0; sIdx < activeSegs.length; sIdx += 1) {
          const seg = activeSegs[sIdx];
          const segVal = opts.metric === 'turns' ? seg.turns : seg.deltaPct;
          const isTop = sIdx === activeSegs.length - 1;
          const rawH = (segVal / totalVal) * totalH;
          const segH = isTop ? Math.max(1, cursorY - barTopY) : Math.max(1, rawH);
          const segY = isTop ? barTopY : cursorY - segH;
          g.append(svgEl(doc, 'rect', {
            x: x.toFixed(1),
            y: segY.toFixed(1),
            width: barW.toFixed(1),
            height: segH.toFixed(1),
            ...(isTop ? { rx: Math.min(2.5, barW / 2).toFixed(1) } : {}),
            fill: seriesColorVar(seg.colorIndex),
            'data-account': seg.accountTag,
            class: 'ggw-qh-bar-seg',
          }));
          cursorY = segY;
        }
        const hit = svgEl(doc, 'rect', {
          x: (x - 1).toFixed(1),
          y: padT.toFixed(1),
          width: (barW + 2).toFixed(1),
          height: plotH.toFixed(1),
          fill: 'transparent',
          class: 'ggw-qh-hit',
        });
        const titleNode = svgEl(doc, 'title');
        titleNode.textContent = detail;
        hit.append(titleNode);
        hit.addEventListener('mouseenter', () => {
          inspector.textContent = detail;
          inspector.classList.add('is-hovering');
        }, { signal: opts.localSignal });
        hit.addEventListener('mouseleave', () => {
          inspector.textContent = defaultSummaryText(opts.data);
          inspector.classList.remove('is-hovering');
        }, { signal: opts.localSignal });
        g.append(hit);
        svg.append(g);
      } else {
        const h = Math.max(4, (totalVal / maxVal) * plotH);
        barTopY = padT + plotH - h;
        const rect = svgEl(doc, 'rect', {
          x: x.toFixed(1),
          y: barTopY.toFixed(1),
          width: barW.toFixed(1),
          height: h.toFixed(1),
          rx: Math.min(3, barW / 2).toFixed(1),
          class: isPeak ? 'ggw-qh-bar is-peak' : 'ggw-qh-bar',
        });
        const titleNode = svgEl(doc, 'title');
        titleNode.textContent = detail;
        rect.append(titleNode);
        rect.addEventListener('mouseenter', () => {
          inspector.textContent = detail;
          inspector.classList.add('is-hovering');
        }, { signal: opts.localSignal });
        rect.addEventListener('mouseleave', () => {
          inspector.textContent = defaultSummaryText(opts.data);
          inspector.classList.remove('is-hovering');
        }, { signal: opts.localSignal });
        svg.append(rect);
      }

      const showTopValue = opts.showBarValues
        && totalVal > 0
        && !(opts.metric === 'pct' && opts.mixedTiers);
      if (showTopValue) {
        const valText = svgEl(doc, 'text', {
          x: cx.toFixed(1),
          y: (barTopY - 4).toFixed(1),
          'text-anchor': 'middle',
          class: isPeak ? 'ggw-qh-bar-val is-peak' : 'ggw-qh-bar-val',
        });
        valText.textContent = opts.metric === 'turns'
          ? pick(`${b.turns}轮`, `${b.turns}輪`, `${b.turns}t`)
          : `+${formatPct(b.deltaPct, 1)}`;
        svg.append(valText);
      }

      if (!opts.boundaryTicks) {
        const wantsLabel = i % opts.labelStep === 0 || i === opts.buckets.length - 1;
        if (wantsLabel && cx - lastLabelX >= minLabelGap) {
          const lbl = svgEl(doc, 'text', {
            x: cx.toFixed(1),
            y: H - 6,
            'text-anchor': 'middle',
            class: 'ggw-qh-mini-axis',
          });
          lbl.textContent = b.label;
          svg.append(lbl);
          lastLabelX = cx;
        }
      }
    }

    if (opts.boundaryTicks && opts.boundaryTicks.length >= 2) {
      const tickN = opts.boundaryTicks.length;
      for (let i = 0; i < tickN; i += 1) {
        const ratio = i / (tickN - 1);
        const x = padL + ratio * plotW;
        const lbl = svgEl(doc, 'text', {
          x: x.toFixed(1),
          y: H - 6,
          'text-anchor': i === 0 ? 'start' : i === tickN - 1 ? 'end' : 'middle',
          class: 'ggw-qh-mini-axis',
        });
        lbl.textContent = opts.boundaryTicks[i];
        svg.append(lbl);
      }
    }

    wrap.append(svg);
    return wrap;
  }

  function paint(data: QuotaHistoryResponse) {
    renderAbort?.abort();
    renderAbort = new AbortController();
    const localSignal = renderAbort.signal;

    if (data.accountId !== lastAccountScope) {
      lastAccountScope = data.accountId;
      subMetricOverride = null;
    }

    const windowKey = `${data.period}:${data.accountId}:${data.windowStartMs}:${data.windowEndMs}`;
    if (windowKey !== lastWindowKey) {
      endDrag();
      lastWindowKey = windowKey;
      viewStartMs = data.windowStartMs;
      viewEndMs = data.windowEndMs;
    }

    lastData = data;
    card.hidden = false;
    updateSummaryMeta(data);

    // Defer building the SVG subtree while collapsed so idle pages stay lightweight.
    if (!card.open) {
      needsBodyPaint = true;
      updateControls(data);
      return;
    }
    needsBodyPaint = false;
    updateControls(data);

    const activeTags = new Set(data.series.map(s => s.accountTag));
    for (const tag of [...hiddenTags]) {
      if (!activeTags.has(tag)) hiddenTags.delete(tag);
    }

    if (!data.series.length) {
      nav.hidden = !data.hasAnyData;
      legend.hidden = true;
      chartHost.hidden = true;
      inspector.hidden = true;
      subBar.hidden = true;
      subChartsHost.hidden = true;
      emptyNote.hidden = false;
      emptyNote.classList.remove('bad');
      if (!data.enabled && !data.hasAnyData) {
        emptyNote.textContent = pick(
          '在下方「模型输入与计价」开启「本地额度快照对照」后，此处将自动记录并绘制 5 小时 / 周额度变化曲线与高峰时段。',
          '在下方「模型輸入與計價」開啟「本機額度快照對照」後，此處將自動記錄並繪製 5 小時／週額度變化曲線與高峰時段。',
          'Enable "Local quota delta telemetry" under Model Settings to record and plot 5-hour / weekly quota curves and peak usage hours.',
        );
      } else if (data.hasAnyData) {
        emptyNote.textContent = pick(
          '当前筛选账号暂无该周期的本地快照记录；可切换回「全部账号」或等待下一轮对话自动采样。',
          '目前篩選帳號暫無該週期的本機快照紀錄；可切換回「全部帳號」或等待下一輪對話自動採樣。',
          'No local snapshots yet for the selected account in this window; switch back to All accounts or run a turn.',
        );
      } else {
        emptyNote.textContent = pick(
          '已开启本地额度快照对照；点击上方「查询额度」或进行一次对话后将开始生成曲线。',
          '已開啟本機額度快照對照；點擊上方「查詢額度」或進行一次對話後將開始產生曲線。',
          'Local quota telemetry is enabled; query quota or run a turn to begin plotting.',
        );
      }
      return;
    }

    nav.hidden = false;
    legend.hidden = false;
    chartHost.hidden = false;
    inspector.hidden = false;
    subBar.hidden = false;
    subChartsHost.hidden = false;
    emptyNote.hidden = true;

    updateRangeHeader(data);

    // Legend: clickable chips showing account name, plan badge, current level & window delta.
    legend.replaceChildren();
    const canToggle = data.series.length > 1;
    const showRemaining = barMode !== 'used';
    for (const s of data.series) {
      const chip = ui.h('button', hiddenTags.has(s.accountTag) ? 'ggw-qh-leg-item is-muted' : 'ggw-qh-leg-item');
      chip.type = 'button';
      chip.disabled = !canToggle;
      const swatch = ui.h('span', 'ggw-qh-swatch');
      swatch.style.background = seriesColorVar(s.colorIndex);
      const nameSpan = ui.h('span', 'ggw-qh-leg-name', s.label);
      const levelText = showRemaining
        ? pick(`剩 ${formatPct(s.latestRemainingPct, 1)}`, `剩 ${formatPct(s.latestRemainingPct, 1)}`, `${formatPct(s.latestRemainingPct, 1)}`)
        : pick(`用 ${formatPct(s.latestUsedPct, 1)}`, `用 ${formatPct(s.latestUsedPct, 1)}`, `${formatPct(s.latestUsedPct, 1)}`);
      const changeText = s.windowConsumedPct > 0
        ? (showRemaining ? ` (-${formatPct(s.windowConsumedPct, 1)})` : ` (+${formatPct(s.windowConsumedPct, 1)})`)
        : '';
      const deltaSpan = ui.h('span', 'ggw-qh-leg-delta', `${levelText}${changeText}`);
      chip.append(swatch, nameSpan);
      if (s.plan) {
        const planCls = /ultra|neon/i.test(s.plan) ? 'ggw-qh-plan is-ultra' : 'ggw-qh-plan';
        chip.append(ui.h('span', planCls, s.plan));
      }
      chip.append(deltaSpan);
      if (canToggle) {
        chip.title = hiddenTags.has(s.accountTag)
          ? pick('点击显示该账号曲线', '點擊顯示該帳號曲線', 'Click to show this account curve')
          : pick('点击隐藏该账号曲线', '點擊隱藏該帳號曲線', 'Click to hide this account curve');
        chip.addEventListener('click', () => {
          if (hiddenTags.has(s.accountTag)) {
            hiddenTags.delete(s.accountTag);
          } else if (data.series.length - hiddenTags.size > 1) {
            hiddenTags.add(s.accountTag);
          }
          paint(data);
        }, { signal: localSignal });
      }
      legend.append(chip);
    }
    if (data.resetMarkers.length > 0) {
      const resetCue = ui.h('span', 'ggw-qh-leg-reset');
      resetCue.append(ui.h('span', 'ggw-qh-reset-swatch'), ui.h('span', '', pick('重置点', '重置點', 'Reset')));
      legend.append(resetCue);
    }

    paintMainChartViewport(data);

    const vis = computeVisibleContext(data);
    inspector.textContent = defaultSummaryText(data);

    subTurnsBtn.classList.toggle('is-active', vis.metric === 'turns');
    subTurnsBtn.setAttribute('aria-checked', vis.metric === 'turns' ? 'true' : 'false');
    subPctBtn.classList.toggle('is-active', vis.metric === 'pct');
    subPctBtn.setAttribute('aria-checked', vis.metric === 'pct' ? 'true' : 'false');
    subHint.classList.toggle('is-warn', vis.mixedTiers && vis.metric === 'pct');
    subHint.textContent = vis.mixedTiers
      ? (vis.metric === 'turns'
        ? pick('混档自动按轮数统计 · 跨套餐等权', '混檔自動按輪數統計 · 跨方案等權', 'Mixed tiers · equal-weight turns')
        : pick('各账号分色堆叠 · 不同套餐 % 口径不同', '各帳號分色堆疊 · 不同方案 % 口徑不同', 'Stacked by account · tier % scales differ'))
      : vis.multiVisible
        ? (vis.metric === 'turns'
          ? pick('各账号分色堆叠 · 按调用轮数', '各帳號分色堆疊 · 按呼叫輪數', 'Stacked by account · turns')
          : pick('各账号分色堆叠 · 按额度消耗 %', '各帳號分色堆疊 · 按額度消耗 %', 'Stacked by account · quota %'))
        : pick('时段分布口径', '時段分佈口徑', 'Breakdown metric');

    // Sub-charts: 5h -> 30-min bars; weekly -> Daily + 24h bars (stacked by account when multi-account).
    subChartsHost.replaceChildren();
    subChartsHost.classList.toggle('is-two', data.period === 'weekly');
    const mixedPctMeta = pick('混档分色 · 悬停看明细', '混檔分色 · 懸停看明細', 'Mixed tiers · hover for details');

    if (data.period === 'fiveHour') {
      const peakMeta = vis.metric === 'turns'
        ? (vis.peakPeriodTurns
          ? pick(
            `峰值 ${vis.peakPeriodTurns.label} · ${vis.peakPeriodTurns.turns} 轮`,
            `峰值 ${vis.peakPeriodTurns.label} · ${vis.peakPeriodTurns.turns} 輪`,
            `Peak ${vis.peakPeriodTurns.label} · ${vis.peakPeriodTurns.turns} turns`,
          )
          : pick('暂无调用轮数', '暫無呼叫輪數', 'No turns yet'))
        : vis.mixedTiers
          ? mixedPctMeta
          : (vis.peakPeriodPct
            ? pick(
              `峰值 ${vis.peakPeriodPct.label} · +${formatPct(vis.peakPeriodPct.deltaPct)}`,
              `峰值 ${vis.peakPeriodPct.label} · +${formatPct(vis.peakPeriodPct.deltaPct)}`,
              `Peak ${vis.peakPeriodPct.label} · +${formatPct(vis.peakPeriodPct.deltaPct)}`,
            )
            : pick('暂无增量消耗', '暫無增量消耗', 'No delta yet'));
      const span = Math.max(1, data.windowEndMs - data.windowStartMs);
      const boundaryTicks = Array.from({ length: 6 }, (_, idx) =>
        formatTimeShort(data.windowStartMs + (idx / 5) * span),
      );
      subChartsHost.append(renderBucketMiniChart({
        title: vis.metric === 'turns'
          ? pick('30 分钟调用活跃', '30 分鐘呼叫活躍', '30-min Turn Activity')
          : pick('30 分钟分段消耗', '30 分鐘分段消耗', '30-min Slot Consumption'),
        meta: peakMeta,
        buckets: vis.periodBuckets,
        metric: vis.metric,
        stacked: vis.multiVisible,
        mixedTiers: vis.mixedTiers,
        labelStep: 2,
        wide: true,
        boundaryTicks,
        showBarValues: true,
        data,
        localSignal,
      }));
    } else {
      const dayPeakMeta = vis.metric === 'turns'
        ? (vis.peakPeriodTurns
          ? pick(
            `最高 ${vis.peakPeriodTurns.label} · ${vis.peakPeriodTurns.turns} 轮`,
            `最高 ${vis.peakPeriodTurns.label} · ${vis.peakPeriodTurns.turns} 輪`,
            `Top ${vis.peakPeriodTurns.label} · ${vis.peakPeriodTurns.turns} turns`,
          )
          : pick('暂无调用轮数', '暫無呼叫輪數', 'No daily turns'))
        : vis.mixedTiers
          ? mixedPctMeta
          : (vis.peakPeriodPct
            ? pick(
              `最高 ${vis.peakPeriodPct.label} · +${formatPct(vis.peakPeriodPct.deltaPct)}`,
              `最高 ${vis.peakPeriodPct.label} · +${formatPct(vis.peakPeriodPct.deltaPct)}`,
              `Top ${vis.peakPeriodPct.label} · +${formatPct(vis.peakPeriodPct.deltaPct)}`,
            )
            : pick('暂无日消耗', '暫無日消耗', 'No daily delta'));
      subChartsHost.append(renderBucketMiniChart({
        title: vis.metric === 'turns'
          ? pick('每日调用轮数', '每日呼叫輪數', 'Daily Turns')
          : pick('每日消耗变化', '每日消耗變化', 'Daily Consumption'),
        meta: dayPeakMeta,
        buckets: vis.periodBuckets,
        metric: vis.metric,
        stacked: vis.multiVisible,
        mixedTiers: vis.mixedTiers,
        labelStep: 1,
        wide: false,
        showBarValues: true,
        data,
        localSignal,
      }));

      const hourPeakMeta = vis.metric === 'turns'
        ? (vis.peakHourTurns
          ? pick(
            `高峰 ${vis.peakHourTurns.label} · ${vis.peakHourTurns.turns} 轮`,
            `高峰 ${vis.peakHourTurns.label} · ${vis.peakHourTurns.turns} 輪`,
            `Peak ${vis.peakHourTurns.label} · ${vis.peakHourTurns.turns} turns`,
          )
          : pick('暂无时段分布', '暫無時段分佈', 'No hourly data'))
        : vis.mixedTiers
          ? mixedPctMeta
          : (vis.peakHourPct
            ? pick(
              `高峰 ${vis.peakHourPct.label} · +${formatPct(vis.peakHourPct.deltaPct)}`,
              `高峰 ${vis.peakHourPct.label} · +${formatPct(vis.peakHourPct.deltaPct)}`,
              `Peak ${vis.peakHourPct.label} · +${formatPct(vis.peakHourPct.deltaPct)}`,
            )
            : pick('暂无时段分布', '暫無時段分佈', 'No hourly data'));
      subChartsHost.append(renderBucketMiniChart({
        title: pick('24 小时活跃分布', '24 小時活躍分佈', '24h Peak Hours'),
        meta: hourPeakMeta,
        buckets: vis.hourlyBuckets,
        metric: vis.metric,
        stacked: vis.multiVisible,
        mixedTiers: vis.mixedTiers,
        labelStep: 4,
        wide: false,
        data,
        localSignal,
      }));
    }
  }

  return {
    element: card,
    setBarMode(mode) {
      if (barMode === mode) return;
      barMode = mode;
      if (lastData) paint(lastData);
    },
    setLoading(nextBusy) {
      busy = nextBusy;
      updateControls(lastData);
    },
    render(data) {
      paint(data);
    },
    renderError(message) {
      card.hidden = false;
      summaryMeta.textContent = pick('加载失败', '載入失敗', 'Error');
      nav.hidden = true;
      legend.hidden = true;
      chartHost.hidden = true;
      inspector.hidden = true;
      subBar.hidden = true;
      subChartsHost.hidden = true;
      emptyNote.hidden = false;
      emptyNote.classList.add('bad');
      emptyNote.textContent = message;
    },
  };
}
