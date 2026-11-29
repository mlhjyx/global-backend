import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CALIBRATED_GATEWAY_MODEL_RATES,
  centsFromTokens,
  microusdFromTokens,
  parseModelTokenCostOverrides,
  resolveModelTokenCostRate,
} from './model-token-cost';

describe('model token cost (calibrated gateway pricing & overrides)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('prices unrecognized/default tokens at microusd precision without the 1-cent floor overcharge', () => {
    expect(microusdFromTokens({})).toBeNull();
    expect(microusdFromTokens({ inputTokens: 0, outputTokens: 0 })).toBeNull();
    expect(microusdFromTokens({ inputTokens: 7, outputTokens: 3 })).toBe(10);
    expect(microusdFromTokens({ inputTokens: 600, outputTokens: 400 })).toBe(1_000);
    expect(microusdFromTokens({ inputTokens: 600_000, outputTokens: 400_000 })).toBe(1_000_000);
  });

  it('prices tokens at the shared upper-bound rate with a one-cent floor', () => {
    expect(centsFromTokens({})).toBeNull();
    expect(centsFromTokens({ inputTokens: 0, outputTokens: 0 })).toBeNull();
    expect(centsFromTokens({ inputTokens: 7, outputTokens: 3 })).toBe(1);
    expect(centsFromTokens({ inputTokens: 600_000, outputTokens: 400_000 })).toBe(100);
  });

  it('reads LLM_CENTS_PER_MTOK and falls back on invalid values', () => {
    vi.stubEnv('LLM_CENTS_PER_MTOK', '50');
    expect(centsFromTokens({ inputTokens: 1_000_000 })).toBe(50);
    vi.stubEnv('LLM_CENTS_PER_MTOK', 'banana');
    expect(centsFromTokens({ inputTokens: 1_000_000 })).toBe(100);
    vi.stubEnv('LLM_CENTS_PER_MTOK', '0');
    expect(centsFromTokens({ inputTokens: 1_000_000 })).toBe(100);
  });

  it('Wave 3 Issue #7: calibrates real production gateway models to discounted new-api/4router rates instead of 25x flat $1/M', () => {
    expect(CALIBRATED_GATEWAY_MODEL_RATES['gpt-6-luna']).toMatchObject({
      inputUsdPerMtok: 0.04,
      outputUsdPerMtok: 0.12,
      cachedInputUsdPerMtok: 0.01,
    });

    // Run 5 scale: 400k input + 8k output on gpt-6-luna -> ~$0.01696 (not $0.408!)
    const run5EstimateMicrousd = microusdFromTokens(
      { inputTokens: 400_000, outputTokens: 8_000 },
      { model: 'gpt-6-luna' },
    );
    expect(run5EstimateMicrousd).toBe(16_960);

    // Provider-prefixed alias resolves to basename cleanly
    expect(
      microusdFromTokens(
        { inputTokens: 1_000_000, outputTokens: 0 },
        { model: 'openai/text-embedding-3-large' },
      ),
    ).toBe(20_000);

    // Prompt-cached input tokens receive calibrated cached discount
    expect(
      microusdFromTokens(
        { inputTokens: 100_000, cachedInputTokens: 80_000, outputTokens: 10_000 },
        { model: 'gpt-6-luna' },
      ),
    ).toBe(20_000 * 0.04 + 80_000 * 0.01 + 10_000 * 0.12);
  });

  it('validates MODEL_TOKEN_COST_OVERRIDES_JSON strictly, supports scalar/object/wildcard/zero rates, and ignores malformed entries', () => {
    const parsed = parseModelTokenCostOverrides(
      JSON.stringify({
        'gpt-6-luna': { inputUsdPerMtok: 0.03, outputUsdPerMtok: 0.09, cachedInputUsdPerMtok: 0.005 },
        'local-free-model': 0,
        'shorthand-model': { input: 0.1, output: 0.3 },
        'negative-bad': -1,
        'nan-bad': { input: 'nope', output: 0.2 },
        'huge-bad': 99_999,
      }),
    );

    expect(parsed.get('gpt-6-luna')).toEqual({
      inputUsdPerMtok: 0.03,
      outputUsdPerMtok: 0.09,
      cachedInputUsdPerMtok: 0.005,
    });
    expect(parsed.get('local-free-model')).toEqual({
      inputUsdPerMtok: 0,
      outputUsdPerMtok: 0,
      cachedInputUsdPerMtok: 0,
    });
    expect(parsed.get('shorthand-model')).toEqual({
      inputUsdPerMtok: 0.1,
      outputUsdPerMtok: 0.3,
      cachedInputUsdPerMtok: 0.025,
    });
    expect(parsed.has('negative-bad')).toBe(false);
    expect(parsed.has('nan-bad')).toBe(false);
    expect(parsed.has('huge-bad')).toBe(false);

    // Malformed JSON falls back cleanly without throwing
    expect(parseModelTokenCostOverrides('{broken-json').size).toBe(0);
    expect(parseModelTokenCostOverrides('[1,2,3]').size).toBe(0);

    // Live env override takes top precedence over calibrated defaults and LLM_CENTS_PER_MTOK
    vi.stubEnv('LLM_CENTS_PER_MTOK', '100');
    vi.stubEnv(
      'MODEL_TOKEN_COST_OVERRIDES_JSON',
      JSON.stringify({
        'gpt-6-luna': { inputUsdPerMtok: 0.02, outputUsdPerMtok: 0.06 },
        'free-embed': 0,
        '*': 0.25,
      }),
    );

    expect(microusdFromTokens({ inputTokens: 1_000_000, outputTokens: 0 }, { model: 'gpt-6-luna' })).toBe(20_000);
    expect(microusdFromTokens({ inputTokens: 500_000, outputTokens: 0 }, { model: 'free-embed' })).toBe(0);
    expect(centsFromTokens({ inputTokens: 500_000, outputTokens: 0 }, { model: 'free-embed' })).toBe(0);
    expect(microusdFromTokens({ inputTokens: 1_000_000 }, { model: 'unknown-new-model' })).toBe(250_000);
  });

  it('supports LLM_GATEWAY_COST_MULTIPLIER scaling for built-in rates while falling back on invalid values', () => {
    vi.stubEnv('LLM_GATEWAY_COST_MULTIPLIER', '0.5');
    expect(resolveModelTokenCostRate('gpt-6-luna')).toEqual({
      inputUsdPerMtok: 0.02,
      outputUsdPerMtok: 0.06,
      cachedInputUsdPerMtok: 0.005,
    });

    vi.stubEnv('LLM_GATEWAY_COST_MULTIPLIER', '-2');
    expect(resolveModelTokenCostRate('gpt-6-luna')).toEqual(
      CALIBRATED_GATEWAY_MODEL_RATES['gpt-6-luna'],
    );
  });
});
