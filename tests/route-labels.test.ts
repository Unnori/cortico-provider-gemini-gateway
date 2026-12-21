import { expect, it } from 'vitest';
import { checkStrictRobinRoute } from '../src/robin-models.ts';

const flash = {
  requestedModel:'gemini-flash-lite', requestedModeCategory:6,
  resolvedModeCategory:6, attribution:'Used auto model selection',
};
it('requires both mode IDs and an exact label for the mode 6 exception',()=>{
  expect(checkStrictRobinRoute(flash)).toBe('confirmed');
  for (const change of [
    {requestedModeCategory:undefined}, {resolvedModeCategory:undefined}, {resolvedModeCategory:1},
    {attribution:'Used Legacy model'}, {attribution:'Used auto model selection (other)'},
    {fallback:1}, {downgradeReason:8}, {requestedModel:'gemini-helium'},
  ]) expect(checkStrictRobinRoute({...flash,...change})).not.toBe('confirmed');
});
it('checks explicit attribution under Auto against the mode actually returned',()=>{
  const auto={requestedModel:'gemini-auto',resolvedModeCategory:1,attribution:'Used Helium model'};
  expect(checkStrictRobinRoute(auto)).toBe('confirmed');
  for (const change of [{resolvedModeCategory:6},{fallback:1},{downgradeReason:2},{attribution:'Used unrelated model'}]) {
    expect(checkStrictRobinRoute({...auto,...change})).not.toBe('confirmed');
  }
});
