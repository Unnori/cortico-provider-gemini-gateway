import type { DecodedProcessQueryFrame } from './robin-grpc.ts';

const windows = {
  end_turn: [1_200, 3_000],
  tool: [2_500, 10_000, 15_000],
  text: [12_000, 20_000, 30_000],
} as const;
type Tail = keyof typeof windows;
type Late = 'body' | 'thought' | 'toolClose' | 'route' | 'completed' | 'grpcOk';
export type ShadowEnd = 'eof' | 'completed_grace' | 'idle' | 'first_progress' | 'deadline' | 'upstream_deadline' | 'abort' | 'error' | 'consumer';

interface Candidate {
  kind: Tail;
  windowMs: number;
  atMs: number;
  late: Late[];
}

export interface RobinIdleSample {
  end: ShadowEnd;
  elapsedMs: number;
  censored: boolean;
  sawCompleted: boolean;
  sawGrpcOk: boolean;
  candidates: Candidate[];
}

const open = '<tool_call>';
const close = '</tool_call>';
const routeKeys = ['modelVersion', 'resolvedModeCategory', 'resolvedThinkingLevel',
  'fallback', 'downgradeReason', 'modeVariantId', 'routingVariantId'] as const;

function classifyTail(text: string): Tail | undefined {
  if (!text.trim()) return;
  const start = text.lastIndexOf(open);
  const stop = text.lastIndexOf(close);
  if (start > stop) return;
  for (let i = 1; i < open.length; i++) {
    if (text.endsWith(open.slice(0, i))) return;
  }
  if (stop < 0 || text.slice(stop + close.length).trim()) return 'text';
  if (start < 0) return;
  try {
    const tool = JSON.parse(text.slice(start + open.length, stop));
    if (typeof tool?.name !== 'string' || !tool.name.trim()) return;
    return tool.name === 'end_turn' ? 'end_turn' : 'tool';
  } catch {
    return;
  }
}

// Reconstruct the first hypothetical cut for each (tail, window) while consuming the real stream.
// No timers, retained event history, or callbacks into transport/scheduling.
export class RobinIdleShadow {
  private body = '';
  private thought = '';
  private closeCount = 0;
  private readonly route = new Map<(typeof routeKeys)[number], string | number>();
  private kind?: Tail;
  private since: number;
  private sawCompleted = false;
  private sawGrpcOk = false;
  private readonly candidates: Candidate[] = [];

  private readonly start: number;

  constructor(start: number) {
    this.start = start;
    this.since = start;
  }

  private advance(now: number): void {
    if (!this.kind || this.sawCompleted || this.sawGrpcOk) return;
    for (const windowMs of windows[this.kind]) {
      const due = this.since + windowMs;
      // Prefer the observed frame / terminal over a hypothetical timer at exactly the same instant.
      if (due >= now || this.candidates.some(c => c.kind === this.kind && c.windowMs === windowMs)) continue;
      this.candidates.push({ kind: this.kind, windowMs, atMs: Math.round(due - this.start), late: [] });
    }
  }

  private mark(event: Late): void {
    for (const c of this.candidates) {
      if (!c.late.includes(event)) c.late.push(event);
    }
  }

  frame(now: number, frame: DecodedProcessQueryFrame): void {
    this.advance(now);
    if (frame.text !== undefined && frame.text !== this.body) {
      this.body = frame.text;
      this.since = now;
      this.kind = classifyTail(this.body);
      this.mark('body');
      const closes = this.body.match(/<\/tool_call>/g)?.length ?? 0;
      if (closes > this.closeCount) this.mark('toolClose');
      this.closeCount = closes;
    }
    if (frame.thought !== undefined && frame.thought !== this.thought) {
      this.thought = frame.thought;
      this.since = now;
      this.mark('thought');
    }
    for (const key of routeKeys) {
      const value = frame[key];
      if (value !== undefined && value !== this.route.get(key)) {
        this.route.set(key, value);
        this.since = now;
        this.mark('route');
      }
    }
    if (frame.completed && !this.sawCompleted) {
      this.sawCompleted = true;
      this.mark('completed');
    }
  }

  grpcOk(now: number): void {
    this.advance(now);
    this.sawGrpcOk = true;
    this.mark('grpcOk');
  }

  finish(now: number, end: ShadowEnd): RobinIdleSample {
    this.advance(now);
    return {
      end,
      elapsedMs: Math.round(now - this.start),
      censored: end !== 'eof',
      sawCompleted: this.sawCompleted,
      sawGrpcOk: this.sawGrpcOk,
      candidates: this.candidates,
    };
  }
}
