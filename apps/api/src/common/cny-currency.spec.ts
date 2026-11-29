import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CNY_PER_USD,
  formatCny,
  microusdToCny,
  resolveCnyPerUsd,
  roundCny,
  usdToCny,
} from './cny-currency';

describe('cny-currency', () => {
  it('resolves CNY_PER_USD with safe fallback to 7.3', () => {
    expect(resolveCnyPerUsd({})).toBe(DEFAULT_CNY_PER_USD);
    expect(resolveCnyPerUsd({ CNY_PER_USD: '7.2' })).toBe(7.2);
    expect(resolveCnyPerUsd({ CNY_PER_USD: ' 7.35 ' })).toBe(7.35);
    expect(resolveCnyPerUsd({ CNY_PER_USD: '0' })).toBe(DEFAULT_CNY_PER_USD);
    expect(resolveCnyPerUsd({ CNY_PER_USD: '-5' })).toBe(DEFAULT_CNY_PER_USD);
    expect(resolveCnyPerUsd({ CNY_PER_USD: 'abc' })).toBe(DEFAULT_CNY_PER_USD);
    expect(resolveCnyPerUsd({ CNY_PER_USD: '5000' })).toBe(DEFAULT_CNY_PER_USD);
  });

  it('converts microusd and usd to RMB accurately without negative zero', () => {
    expect(microusdToCny(1_000_000, 7.3)).toBe(7.3);
    expect(microusdToCny(1_780, 7.3)).toBe(0.013);
    expect(microusdToCny(250_000, 7.3)).toBe(1.825);
    expect(usdToCny(0.016946, 7.3)).toBe(0.1237);
    expect(roundCny(-0.000001, 4)).toBe(0);
    expect(Object.is(roundCny(-0.000001, 4), -0)).toBe(false);
  });

  it('formats RMB values with ¥ prefix and never USD $', () => {
    expect(formatCny(12.345, 2)).toBe('¥12.35');
    expect(formatCny(0.1237, 4)).toBe('¥0.1237');
    expect(formatCny(Number.NaN, 2)).toBe('¥0.00');
  });
});
