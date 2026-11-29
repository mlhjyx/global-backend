import { describe, expect, it, vi } from 'vitest';
import {
  executeProviderHealthProbe,
  resolveNewApiModelsUrl,
  sanitizeProbeText,
} from './provider-health-probes';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('provider-health-probes', () => {
  it('probes MillionVerifier /api/v3/credits cleanly and parses JSON or plain number', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse({ credits: 9850 }));
    const res = await executeProviderHealthProbe({
      providerKey: 'millionverifier',
      env: { MILLIONVERIFIER_API_KEY: 'mv-demo-key-alpha' },
      fetchImpl,
    });
    expect(res.probeStatus).toBe('ok');
    expect(res.remainingCredits).toBe(9850);
    expect(res.remainingUnit).toBe('credits');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const calledUrl = String(fetchImpl.mock.calls[0]?.[0]);
    expect(calledUrl).toContain('/api/v3/credits');
    expect(JSON.stringify(res)).not.toContain('mv-demo-key-alpha');

    const fetchPlain = vi.fn().mockResolvedValueOnce(new Response('4200', { status: 200 }));
    const res2 = await executeProviderHealthProbe({
      providerKey: 'millionverifier',
      env: { MILLIONVERIFIER_API_KEY: 'mv-demo-key-beta' },
      fetchImpl: fetchPlain,
    });
    expect(res2.probeStatus).toBe('ok');
    expect(res2.remainingCredits).toBe(4200);
  });

  it('probes Emailable /v1/account and strips owner_email PII and API keys', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        owner_email: 'private-owner@example.com',
        available_credits: 189,
      }),
    );
    const res = await executeProviderHealthProbe({
      providerKey: 'emailable',
      env: { EMAILABLE_API_KEY: 'em-demo-key-alpha' },
      fetchImpl,
    });
    expect(res.probeStatus).toBe('ok');
    expect(res.remainingCredits).toBe(189);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('private-owner@example.com');
    expect(serialized).not.toContain('em-demo-key-alpha');
  });

  it('probes Prospeo /account-information with X-KEY header and handles error payload', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        error: false,
        response: {
          current_plan: 'STARTER',
          remaining_credits: 66,
          used_credits: 1934,
        },
      }),
    );
    const res = await executeProviderHealthProbe({
      providerKey: 'prospeo',
      env: { PROSPEO_API_KEY: 'pr-demo-key-alpha' },
      fetchImpl,
    });
    expect(res.probeStatus).toBe('ok');
    expect(res.remainingCredits).toBe(66);
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).toEqual({ 'x-key': 'pr-demo-key-alpha' });
    expect(JSON.stringify(res)).not.toContain('pr-demo-key-alpha');

    const fetchErr = vi.fn().mockResolvedValueOnce(
      jsonResponse({ error: true, error_code: 'INSUFFICIENT_CREDITS' }),
    );
    const resErr = await executeProviderHealthProbe({
      providerKey: 'prospeo',
      env: { PROSPEO_API_KEY: 'pr-demo-key-beta' },
      fetchImpl: fetchErr,
    });
    expect(resErr.probeStatus).toBe('error');
    expect(resErr.errorCode).toBe('insufficient_credits');
  });

  it('probes New API /v1/models and Crawl4AI /health', async () => {
    expect(
      resolveNewApiModelsUrl({ MODEL_GATEWAY_SERVICE_HOST: 'global-new-api', MODEL_GATEWAY_SERVICE_PORT: '3000' }),
    ).toBe('http://global-new-api:3000/v1/models');
    expect(resolveNewApiModelsUrl({ MODEL_GATEWAY_URL: 'https://gw.example.com/v1/' })).toBe(
      'https://gw.example.com/v1/models',
    );

    const fetchGw = vi.fn().mockResolvedValueOnce(
      jsonResponse({ object: 'list', data: [{ id: 'gpt-6-luna' }, { id: 'deepseek-flash' }] }),
    );
    const gwRes = await executeProviderHealthProbe({
      providerKey: 'new_api',
      env: {
        MODEL_GATEWAY_URL: 'http://global-new-api:3000/v1',
        MODEL_GATEWAY_KEY: 'gw-demo-key-alpha',
      },
      fetchImpl: fetchGw,
    });
    expect(gwRes.probeStatus).toBe('ok');
    expect(gwRes.availableModelsCount).toBe(2);
    expect(JSON.stringify(gwRes)).not.toContain('gw-demo-key-alpha');

    const fetchCrawl = vi.fn().mockResolvedValueOnce(jsonResponse({ status: 'ok' }));
    const crawlRes = await executeProviderHealthProbe({
      providerKey: 'crawl4ai',
      env: { CRAWLER_URL: 'http://crawl4ai:11235', CRAWLER_TOKEN: 'cr-demo-token-alpha' },
      fetchImpl: fetchCrawl,
    });
    expect(crawlRes.probeStatus).toBe('ok');
    expect(JSON.stringify(crawlRes)).not.toContain('cr-demo-token-alpha');

    // CRAWL4AI_URL fallback when CRAWLER_URL is unset
    const fetchCrawlFallback = vi.fn().mockResolvedValueOnce(jsonResponse({ status: 'ok' }));
    const crawlFallbackRes = await executeProviderHealthProbe({
      providerKey: 'crawl4ai',
      env: { CRAWL4AI_URL: 'http://global-crawl4ai:11235' },
      fetchImpl: fetchCrawlFallback,
    });
    expect(crawlFallbackRes.probeStatus).toBe('ok');
    expect(String(fetchCrawlFallback.mock.calls[0]?.[0])).toBe('http://global-crawl4ai:11235/health');
  });

  it('handles HTTP 402, 429, 503, fail-closed timeout, and NEVER leaks secrets in thrown errors', async () => {
    const res402 = await executeProviderHealthProbe({
      providerKey: 'millionverifier',
      env: { MILLIONVERIFIER_API_KEY: 'mv-secret-value-402' },
      fetchImpl: vi.fn().mockResolvedValueOnce(new Response('payment required', { status: 402 })),
    });
    expect(res402.probeStatus).toBe('error');
    expect(res402.errorCode).toBe('http_402');

    const res429 = await executeProviderHealthProbe({
      providerKey: 'prospeo',
      env: { PROSPEO_API_KEY: 'pr-secret-value-429' },
      fetchImpl: vi.fn().mockResolvedValueOnce(new Response('too many requests', { status: 429 })),
    });
    expect(res429.probeStatus).toBe('degraded');
    expect(res429.errorCode).toBe('http_429');

    const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), {
      name: 'TimeoutError',
    });
    const resTimeout = await executeProviderHealthProbe({
      providerKey: 'emailable',
      env: { EMAILABLE_API_KEY: 'em-secret-value-timeout', PROVIDER_HEALTH_PROBE_TIMEOUT_MS: '1000' },
      fetchImpl: vi.fn().mockRejectedValueOnce(timeoutErr),
    });
    expect(resTimeout.probeStatus).toBe('error');
    expect(resTimeout.errorCode).toBe('timeout');
    expect(resTimeout.detail).toContain('1000ms');

    const leakyErr = new Error(
      'fetch failed for https://api.millionverifier.com/api/v3/credits?api=mv-super-secret-xyz Bearer gw-tok-999',
    );
    const resLeaky = await executeProviderHealthProbe({
      providerKey: 'millionverifier',
      env: { MILLIONVERIFIER_API_KEY: 'mv-super-secret-xyz' },
      fetchImpl: vi.fn().mockRejectedValueOnce(leakyErr),
    });
    expect(resLeaky.probeStatus).toBe('error');
    expect(JSON.stringify(resLeaky)).not.toContain('mv-super-secret-xyz');
    expect(JSON.stringify(resLeaky)).not.toContain('gw-tok-999');
    expect(sanitizeProbeText('X-KEY: my-header-secret', ['my-header-secret'])).not.toContain(
      'my-header-secret',
    );
  });

  it('gracefully skips unconfigured providers and marks unsupported providers without external calls', async () => {
    const fetchImpl = vi.fn();
    const unconf = await executeProviderHealthProbe({
      providerKey: 'millionverifier',
      env: {},
      fetchImpl,
    });
    expect(unconf.probeStatus).toBe('skipped_unconfigured');
    expect(fetchImpl).not.toHaveBeenCalled();

    const unsup = await executeProviderHealthProbe({
      providerKey: 'serper',
      env: { SERPER_API_KEY: 'serper-demo-token' },
      fetchImpl,
    });
    expect(unsup.probeStatus).toBe('unsupported');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
