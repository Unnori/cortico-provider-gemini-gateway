import { describe, expect, it } from 'vitest';
import { RobinIdleShadow } from '../src/robin-idle-shadow.ts';

const lookup = '<tool_call>{"name":"lookup","args":{}}</tool_call>';
const done = '<tool_call>{"name":"end_turn","args":{}}</tool_call>';

describe('Robin idle shadow', () => {
  it('tracks independent first cuts and all later evidence without storing upstream payloads', () => {
    const shadow = new RobinIdleShadow(100);
    shadow.frame(200, { text: lookup, modelVersion: 'initial', completed: false });
    shadow.frame(2_000, { text: lookup, modelVersion: 'initial', completed: false });
    shadow.frame(12_000, { text: lookup + done, thought: 'checking', completed: false });
    shadow.frame(16_000, { modelVersion: 'corrected', completed: true });
    shadow.grpcOk(16_100);
    const sample = shadow.finish(16_151, 'eof');
    expect(sample).toEqual({ end: 'eof', elapsedMs: 16_051, censored: false, sawCompleted: true, sawGrpcOk: true, candidates: [
      { kind: 'tool', windowMs: 2_500, atMs: 2_600, late: ['body', 'toolClose', 'thought', 'route', 'completed', 'grpcOk'] },
      { kind: 'tool', windowMs: 10_000, atMs: 10_100, late: ['body', 'toolClose', 'thought', 'route', 'completed', 'grpcOk'] },
      { kind: 'end_turn', windowMs: 1_200, atMs: 13_100, late: ['route', 'completed', 'grpcOk'] },
      { kind: 'end_turn', windowMs: 3_000, atMs: 14_900, late: ['route', 'completed', 'grpcOk'] },
    ] });
    expect(JSON.stringify(sample)).not.toMatch(/checking|lookup|corrected|initial/);
  });

  it('postpones windows on equal-length body/thought rewrites or late route evidence', () => {
    const shadow = new RobinIdleShadow(0);
    shadow.frame(0, { text: 'abc', thought: 'x', completed: false });
    shadow.frame(11_000, { text: 'abd', completed: false });
    shadow.frame(20_000, { thought: 'z', completed: false });
    shadow.frame(30_000, { resolvedModeCategory: 3, completed: false });
    shadow.frame(30_010, { resolvedModeCategory: 3, completed: false });
    shadow.frame(43_000, { text: 'abz', thought: 'q', resolvedModeCategory: 8, completed: true });
    const sample = shadow.finish(90_000, 'completed_grace');
    expect(sample.candidates).toEqual([
      { kind: 'text', windowMs: 12_000, atMs: 42_000, late: ['body', 'thought', 'route', 'completed'] },
    ]);
    expect(sample.censored).toBe(true);
  });

  it('treats a tie as observed progress and never proposes a cut after completion', () => {
    const shadow = new RobinIdleShadow(0);
    shadow.frame(0, { text: done, completed: false });
    shadow.frame(1_200, { completed: true });
    shadow.grpcOk(40_000);
    expect(shadow.finish(40_001, 'eof').candidates).toEqual([]);

    const trailer = new RobinIdleShadow(0);
    trailer.frame(0, { text: 'text', completed: false });
    trailer.grpcOk(1_000);
    expect(trailer.finish(90_000, 'eof').candidates).toEqual([]);
  });

  it.each(['', 'text <too', lookup + '<tool_call>{', '<tool_call>bad</tool_call>'])(
    'never promotes empty, partial or malformed trailing tools to a clean-cut candidate', text => {
      const shadow = new RobinIdleShadow(0);
      shadow.frame(0, { text, thought: 'thinking', completed: false });
      expect(shadow.finish(100_000, 'deadline')).toMatchObject({ censored: true, candidates: [] });
    },
  );

  it('treats prose after a closed tool as text', () => {
    const shadow = new RobinIdleShadow(0);
    shadow.frame(200, { text: lookup + ' more', completed: false });
    expect(shadow.finish(35_000, 'idle').candidates.map(c => [c.kind, c.windowMs])).toEqual([
      ['text', 12_000], ['text', 20_000], ['text', 30_000],
    ]);
  });
});
