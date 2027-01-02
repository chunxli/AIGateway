import { describe, expect, it } from 'vitest';
import { tokensOf } from '../src/usage-policy.ts';

const usage = { input: 11_315, output: 3_136, cachedInput: 0, cacheCreation: 11_312, reasoning: 844, cacheWrite30m: 11_312 };

describe('daily token counting', () => {
  it('does not add Responses cache counts, which are parts of input', () => {
    expect(tokensOf(usage, { protocol: 'responses' })).toBe(14_451);
    expect(tokensOf({ ...usage, cachedInput: 5_000, cacheCreation: 0 }, { protocol: 'responses' })).toBe(14_451);
    expect(tokensOf({ input: 100, output: 20, cachedInput: 40, cacheCreation: null, reasoning: null }, { protocol: 'images' })).toBe(120);
  });

  it('adds Messages cache reads and writes, which are reported apart from input', () => {
    expect(tokensOf({ input: 10, output: 5, cachedInput: 1_000, cacheCreation: 200, reasoning: null }, { protocol: 'messages' })).toBe(1_215);
  });

  it('treats missing counts as zero', () => {
    expect(tokensOf({ input: null, output: null, cachedInput: null, cacheCreation: null, reasoning: null }, { protocol: 'responses' })).toBe(0);
  });
});
