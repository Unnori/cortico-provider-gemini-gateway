import { ToolCallStream, unwrapRobinAutoLinks } from './shim.ts';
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

export function classifyRobinTail(text: string): Tail | 'open_tool' | undefined {
  if (!text.trim()) return;
  const start = text.lastIndexOf(open);
  const stop = text.lastIndexOf(close);
  if (start > stop) return 'open_tool';
  for (let i = 1; i < open.length; i++) {
    if (text.endsWith(open.slice(0, i))) return 'open_tool';
  }
  if (stop < 0 || text.slice(stop + close.length).trim()) return 'text';
  if (start < 0) return;
  // Run the delivery parser on this closed snapshot. The last opening marker
  // can also occur inside a quoted argument, so it is not a reliable boundary.
  try {
    const parser = new ToolCallStream();
    const parts = parser.feed(unwrapRobinAutoLinks(text.trimEnd()));
    const tool = parts.at(-1)?.functionCall;
    if (!parser.hasPendingToolMarkup && tool) return tool.name === 'end_turn' ? 'end_turn' : 'tool';
  } catch {
    // Parsing limits/errors belong to delivery. They do not authorize an idle cut.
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

  frame(now: number, frame: DecodedProcessQueryFrame, tailKind?: ReturnType<typeof classifyRobinTail> | null): void {
    this.advance(now);
    if (frame.text !== undefined && frame.text !== this.body) {
      this.body = frame.text;
      this.since = now;
      const tail = tailKind === undefined ? classifyRobinTail(this.body) : tailKind;
      this.kind = tail === 'open_tool' ? undefined : tail ?? undefined;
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
