import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCrawlHtmlRunConfigParams,
  CRAWL4AI_MD_FILTER_MODE,
  CRAWL4AI_RENDER_DEGRADED_EMPTY_HTML,
  CRAWL4AI_REQUEST_TIMEOUT_MS,
  crawlHtml,
  crawlUrl,
  isCrawl4aiHtmlBody,
  isCrawl4aiRenderEmptyHtml,
  isCrawlTimeoutError,
  MAX_CRAWL4AI_RENDER_ARTIFACT_BYTES,
  pageTimeoutMs,
  renderCacheMode,
  renderDelaySeconds,
  spaRenderDelaySeconds,
} from "./web-crawler";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Crawl4AI adapter 的 API 侧入口闸", () => {
  it.each([
    "http://127.0.0.1:3000/admin",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/internal",
    "file:///etc/passwd",
  ])("crawlUrl 在请求本地 crawler 前拒绝 %s", async (url) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(crawlUrl(url)).rejects.toMatchObject({
      name: "EgressBlockedError",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("crawlHtml 同样在本地 crawler 前拒绝 metadata", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      crawlHtml("http://169.254.169.254/latest/meta-data/"),
    ).rejects.toMatchObject({
      name: "EgressBlockedError",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["crawlUrl", crawlUrl],
    ["crawlHtml", crawlHtml],
  ] as const)(
    "%s 在公网目标解析后、Crawl4AI dispatch 前重新授权",
    async (_name, crawl) => {
      const fetchMock = vi.fn();
      const authorizeExternalAction = vi
        .fn<() => Promise<void>>()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("suppression_action_gate"));
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        crawl(
          "https://company.example/path",
          authorizeExternalAction,
          vi.fn(async (raw: string) => ({
            url: new URL(raw),
            ip: "203.0.113.10",
            family: 4 as const,
            addresses: [{ address: "203.0.113.10", family: 4 as const }],
          })),
        ),
      ).rejects.toThrow(/suppression_action_gate/);

      expect(authorizeExternalAction).toHaveBeenCalledTimes(2);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe("Crawl4AI read timeout", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The discovery lease budgets a website profile on this timeout (discovery-run-lease.ts).
  it.each([
    ["crawlUrl", crawlUrl],
    ["crawlHtml", crawlHtml],
  ] as const)("%s aborts its Crawl4AI request after CRAWL4AI_REQUEST_TIMEOUT_MS", async (_name, crawl) => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ markdown: "ok", results: [{ html: "ok" }] }), { status: 200 })),
    );

    await crawl(
      "https://company.example/",
      undefined,
      vi.fn(async (raw: string) => ({
        url: new URL(raw),
        ip: "203.0.113.10",
        family: 4 as const,
        addresses: [{ address: "203.0.113.10", family: 4 as const }],
      })),
    );

    expect(timeout).toHaveBeenCalledWith(CRAWL4AI_REQUEST_TIMEOUT_MS);
  });
});

describe("Crawl4AI artifact-result boundaries", () => {
  it.each([crawlUrl, crawlHtml])('keeps authorization and resolution before around, and body completion inside around', async crawl => {
    const events: string[] = [];
    const response = new Response(JSON.stringify({ markdown: 'ok', results: [{ html: 'ok' }] }), { status: 200 });
    vi.stubGlobal('fetch', vi.fn(async () => { events.push('fetch'); return response; }));
    await crawl('https://company.example/', async () => { events.push('auth'); }, async raw => {
      events.push('dns'); return { url: new URL(raw), ip: '203.0.113.10', family: 4, addresses: [{ address: '203.0.113.10', family: 4 }] };
    }, async () => { events.push('counter'); }, async <T>(execute: () => Promise<T>): Promise<T> => {
      events.push('around'); const result = await execute(); expect(response.bodyUsed).toBe(true); events.push('complete'); return result;
    });
    expect(events).toEqual(['auth', 'dns', 'auth', 'counter', 'around', 'fetch', 'complete']);
  });
  it("bounds and fences a successful markdown response and explicitly requests raw filter mode so footers are preserved", async () => {
    const beforePhysicalWire = vi.fn(async () => undefined);
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ markdown: "bounded markdown\nP.IVA 04553650989", success: true }),
      { status: 200 },
    ));
    vi.stubGlobal("fetch", fetchMock);

    await expect(crawlUrl(
      "https://company.example/",
      undefined,
      vi.fn(async (raw: string) => ({
        url: new URL(raw),
        ip: "203.0.113.10",
        family: 4 as const,
        addresses: [{ address: "203.0.113.10", family: 4 as const }],
      })),
      beforePhysicalWire,
    )).resolves.toEqual({
      url: "https://company.example/",
      text: "bounded markdown\nP.IVA 04553650989",
    });
    expect(beforePhysicalWire).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    const [requestUrl, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(requestUrl).toMatch(/\/md$/);
    expect(JSON.parse(String(requestInit.body))).toEqual({
      url: "https://company.example/",
      f: CRAWL4AI_MD_FILTER_MODE,
    });
    expect(CRAWL4AI_MD_FILTER_MODE).toBe("raw");
  });

  it("rejects an oversized raw markdown response before JSON parsing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", {
        status: 200,
        headers: { "content-length": "5000001" },
      })),
    );

    await expect(crawlUrl(
      "https://company.example/",
      undefined,
      vi.fn(async (raw: string) => ({
        url: new URL(raw),
        ip: "203.0.113.10",
        family: 4 as const,
        addresses: [{ address: "203.0.113.10", family: 4 as const }],
      })),
    )).rejects.toThrow("CRAWL4AI_RESPONSE_TOO_LARGE");
  });

  it("fences the physical Crawl4AI request exactly once", async () => {
    const beforePhysicalWire = vi.fn(async () => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({
        results: [{ html: "<main>ok</main>", response_headers: {} }],
      }), { status: 200 })),
    );

    await crawlHtml(
      "https://company.example/",
      undefined,
      vi.fn(async (raw: string) => ({
        url: new URL(raw),
        ip: "203.0.113.10",
        family: 4 as const,
        addresses: [{ address: "203.0.113.10", family: 4 as const }],
      })),
      beforePhysicalWire,
    );

    expect(beforePhysicalWire).toHaveBeenCalledOnce();
  });

  it("rejects an oversized raw Crawl4AI response before parsing JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(
        JSON.stringify({ results: [{ html: "ok" }] }),
        { status: 200, headers: { "content-length": "5000001" } },
      )),
    );

    await expect(crawlHtml(
      "https://company.example/",
      undefined,
      vi.fn(async (raw: string) => ({
        url: new URL(raw),
        ip: "203.0.113.10",
        family: 4 as const,
        addresses: [{ address: "203.0.113.10", family: 4 as const }],
      })),
    )).rejects.toThrow("CRAWL4AI_RESPONSE_TOO_LARGE");
  });

  it("rejects multiple Crawl4AI results instead of silently selecting one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({
        results: [{ html: "first" }, { html: "second" }],
      }), { status: 200 })),
    );

    await expect(crawlHtml(
      "https://company.example/",
      undefined,
      vi.fn(async (raw: string) => ({
        url: new URL(raw),
        ip: "203.0.113.10",
        family: 4 as const,
        addresses: [{ address: "203.0.113.10", family: 4 as const }],
      })),
    )).rejects.toThrow("CRAWL4AI_RESPONSE_ITEM_BOUND_EXCEEDED");
  });

  it("rejects rendered HTML over the approved artifact byte cap instead of truncating it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              results: [
                { html: "x".repeat(MAX_CRAWL4AI_RENDER_ARTIFACT_BYTES + 1) },
              ],
            }),
            { status: 200 },
          ),
      ),
    );

    await expect(
      crawlHtml(
        "https://company.example/",
        undefined,
        vi.fn(async (raw: string) => ({
          url: new URL(raw),
          ip: "203.0.113.10",
          family: 4 as const,
          addresses: [{ address: "203.0.113.10", family: 4 as const }],
        })),
      ),
    ).rejects.toThrow("CRAWL4AI_RENDER_RESULT_TOO_LARGE");
  });
});

describe("Crawl4AI render request parameters are env-configurable", () => {
  it("defaults to a 0.5s settle delay and an enabled cache", () => {
    expect(renderDelaySeconds({})).toBe(0.5);
    expect(renderCacheMode({})).toBe("ENABLED");
  });

  it("reads overrides and falls back on invalid values", () => {
    expect(renderDelaySeconds({ CRAWLER_RENDER_DELAY_MS: "0" })).toBe(0);
    expect(renderDelaySeconds({ CRAWLER_RENDER_DELAY_MS: "1500" })).toBe(1.5);
    expect(renderDelaySeconds({ CRAWLER_RENDER_DELAY_MS: "abc" })).toBe(0.5);
    expect(renderCacheMode({ CRAWLER_CACHE_MODE: "bypass" })).toBe("BYPASS");
    expect(renderCacheMode({ CRAWLER_CACHE_MODE: "nope" })).toBe("ENABLED");
  });

  it("reads the page navigation timeout with a safe default and clamps", () => {
    expect(pageTimeoutMs({})).toBe(25_000);
    expect(pageTimeoutMs({ CRAWLER_PAGE_TIMEOUT_MS: "60000" })).toBe(60_000);
    expect(pageTimeoutMs({ CRAWLER_PAGE_TIMEOUT_MS: "1000" })).toBe(5_000);
    // The ceiling stays below the /crawl client abort: a larger page_timeout can
    // never succeed because the request is aborted first and the page is counted
    // as a failure.
    expect(pageTimeoutMs({ CRAWLER_PAGE_TIMEOUT_MS: "999999" })).toBe(
      CRAWL4AI_REQUEST_TIMEOUT_MS - 5_000,
    );
    expect(pageTimeoutMs({ CRAWLER_PAGE_TIMEOUT_MS: "120000" })).toBe(
      CRAWL4AI_REQUEST_TIMEOUT_MS - 5_000,
    );
    expect(pageTimeoutMs({ CRAWLER_PAGE_TIMEOUT_MS: "abc" })).toBe(25_000);
    expect(pageTimeoutMs({ CRAWLER_PAGE_TIMEOUT_MS: "-5" })).toBe(25_000);
  });

  it("classifies crawl timeout errors and empty degraded HTML placeholders cleanly", () => {
    expect(isCrawl4aiHtmlBody(CRAWL4AI_RENDER_DEGRADED_EMPTY_HTML)).toBe(true);
    expect(isCrawl4aiHtmlBody("")).toBe(false);
    expect(isCrawl4aiHtmlBody("Access Denied")).toBe(false);
    expect(isCrawl4aiRenderEmptyHtml(CRAWL4AI_RENDER_DEGRADED_EMPTY_HTML)).toBe(true);
    expect(isCrawl4aiRenderEmptyHtml("")).toBe(true);
    expect(isCrawl4aiRenderEmptyHtml("<html><body><form/></body></html>")).toBe(false);
    expect(isCrawlTimeoutError(new DOMException("aborted", "TimeoutError"))).toBe(true);
    expect(isCrawlTimeoutError(new DOMException("aborted", "AbortError"))).toBe(true);
    expect(isCrawlTimeoutError(Object.assign(new Error("fetch failed"), { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } }))).toBe(true);
    expect(isCrawlTimeoutError(new Error("crawler 500"))).toBe(false);
  });

  it("builds SPA-safe Crawl4AI CrawlerRunConfig params with networkidle + overlay/consent removal and never sends untrusted magic", async () => {
    expect(spaRenderDelaySeconds({})).toBe(1.5);
    expect(spaRenderDelaySeconds({ CRAWLER_SPA_RENDER_DELAY_MS: "2200" })).toBe(2.2);

    const standard = buildCrawlHtmlRunConfigParams(undefined, {});
    expect(standard).toEqual({
      cache_mode: "ENABLED",
      delay_before_return_html: 0.5,
      page_timeout: 25_000,
    });
    expect("magic" in standard).toBe(false);

    const spa = buildCrawlHtmlRunConfigParams({ spaMode: true }, {});
    expect(spa).toEqual({
      cache_mode: "ENABLED",
      delay_before_return_html: 1.5,
      page_timeout: 25_000,
      wait_until: "networkidle",
      remove_overlay_elements: true,
      remove_consent_popups: true,
    });
    expect("magic" in spa).toBe(false);

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ results: [{ html: "<main>SPA body</main>" }] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await crawlHtml(
      "https://solarclarity.example/",
      undefined,
      vi.fn(async (raw: string) => ({
        url: new URL(raw),
        ip: "203.0.113.10",
        family: 4 as const,
        addresses: [{ address: "203.0.113.10", family: 4 as const }],
      })),
      undefined,
      undefined,
      undefined,
      undefined,
      { spaMode: true },
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    const [, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = JSON.parse(String(requestInit.body)) as {
      crawler_config: { type: string; params: Record<string, unknown> };
    };
    expect(parsed.crawler_config.type).toBe("CrawlerRunConfig");
    expect(parsed.crawler_config.params).toMatchObject({
      wait_until: "networkidle",
      remove_overlay_elements: true,
      remove_consent_popups: true,
    });
    expect(parsed.crawler_config.params.magic).toBeUndefined();
  });
});
