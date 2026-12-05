"""Install only at the reviewed anchors of the digest-pinned Crawl4AI server."""
from importlib.util import find_spec
from pathlib import Path


def replace(source, before, after):
    if source.count(before) != 1:
        raise SystemExit("Crawl4AI render lease anchor changed: " + before.splitlines()[0])
    return source.replace(before, after)


server = Path("/app/server.py")
s = replace(server.read_text(), "orig_arun = AsyncWebCrawler.arun\n\n\nasync def",
            "from render_lease import active, run_render\norig_arun = AsyncWebCrawler.arun\n\n\nasync def")
s = replace(s, "async def capped_arun(self, *a, **kw):\n    async with GLOBAL_SEM:",
            "async def capped_arun(self, *a, **kw):\n    if active.get() is not None:\n        return await orig_arun(self, *a, **kw)\n    async with GLOBAL_SEM:")
s = replace(s, """markdown = await handle_markdown_request(
        body.url, body.f, body.q, body.c, config, body.provider,
        body.temperature
    )""", """markdown = await run_render(request, GLOBAL_SEM, handle_markdown_request,
        url=body.url, filter_type=body.f, query=body.q, cache=body.c, config=config,
        provider=body.provider, temperature=body.temperature)""")
s = replace(s, "    results = await handle_crawl_request(\n        urls=crawl_request.urls,",
            """    if request.headers.get("x-engine-render-id") and (
        len(crawl_request.urls) != 1 or crawl_request.hooks or crawl_request.crawler_configs
        or crawler_config.deep_crawl_strategy is not None
    ):
        raise HTTPException(400, "Engine render requires one page")
    results = await run_render(request, GLOBAL_SEM, handle_crawl_request,
        urls=crawl_request.urls,""")
for path in ("md", "crawl"):
    marker = f'@app.post("/{path}")'
    s = replace(s, marker, f'@app.post("/engine/v2/{path}", include_in_schema=False)\n' + marker)
s = replace(s, "    if crawler_config.stream:\n        return await stream_process(crawl_request=crawl_request)", """    if request.url.path.startswith("/engine/") and (
        crawler_config.stream or crawl_request.hooks or crawl_request.crawler_configs or len(crawl_request.urls) != 1
        or set((crawl_request.crawler_config or {}).get("params", {})) - {
            "wait_until", "cache_mode", "page_timeout", "delay_before_return_html",
            "remove_consent_popups", "remove_overlay_elements"}
        or (crawl_request.browser_config or {}) != {"type": "BrowserConfig", "params": {"headless": True}}
    ):
        raise HTTPException(400, "Invalid single-page render configuration")
    if crawler_config.stream:
        return await stream_process(crawl_request=crawl_request)""")
server.write_text(s)
compile(s, str(server), "exec")

manager = Path(find_spec("crawl4ai").origin).with_name("browser_manager.py")
s = replace(manager.read_text(), "        self._cleanup_expired_sessions()\n\n        # If a session_id",
            """        from render_lease import active
        lease = active.get()
        if lease is not None:
            return await lease.get_page(self, crawlerRunConfig)
        self._cleanup_expired_sessions()

        # If a session_id""")
s = replace(s, "        context = await self.browser.new_context(**context_settings)", """        from render_lease import active
        if active.get() is not None:
            context_settings.update(service_workers="block", accept_downloads=False,
                java_script_enabled=True, proxy={"server": active.get().network.reject_proxy, "bypass": "<-loopback>"})
        context = await self.browser.new_context(**context_settings)""")
manager.write_text(s)
compile(s, str(manager), "exec")

# Upstream observability must not swallow task cancellation while updating metrics.
api = Path("/app/api.py")
s = api.read_text()
start = s.index("async def handle_crawl_request(")
end = s.index("async def _prepend_results", start)
handler = s[start:end]
if handler.count("except:") != 4:
    raise SystemExit("Crawl4AI monitor cleanup anchors changed")
s = s[:start] + handler.replace("except:", "except Exception:") + s[end:]
s = replace(s, "        enforce_egress(browser_cfg)\n        crawler = await get_crawler(browser_cfg)\n        result = await crawler.arun(\n            url=decoded_url,", """        from render_lease import active
        if active.get() is not None:
            browser_cfg.extra_args = [*browser_cfg.extra_args, "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]
            browser_cfg.text_mode = False
            browser_cfg.java_script_enabled = True
            cache_mode = CacheMode.BYPASS
        enforce_egress(browser_cfg)
        crawler = await get_crawler(browser_cfg)
        result = await crawler.arun(
            url=decoded_url,""")
# Change the non-streaming handler only; legacy streaming remains upstream.
a, b = s.index("async def handle_crawl_request("), s.index("async def _prepend_results")
s = s[:a] + replace(s[a:b], "        enforce_egress(browser_config)", """        from render_lease import active
        if active.get() is not None:
            browser_config.extra_args = [*browser_config.extra_args, "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]
            browser_config.text_mode = False
            browser_config.java_script_enabled = True
            crawler_config.cache_mode = CacheMode.BYPASS
        enforce_egress(browser_config)""") + s[b:]
api.write_text(s)
compile(s, str(api), "exec")

# A newly allocated browser belongs to the pool even if its first client disconnects
# during startup. Let acquisition finish, then return the reference exactly once.
pool = Path("/app/crawler_pool.py")
s = replace(pool.read_text(), "async def get_crawler(cfg: BrowserConfig) -> AsyncWebCrawler:", """async def get_crawler(cfg: BrowserConfig) -> AsyncWebCrawler:
    from render_lease import active
    if active.get() is None:
        return await _get_crawler(cfg)
    pending = asyncio.create_task(_get_crawler(cfg))
    try:
        crawler = await asyncio.shield(pending)
        active.get().crawler = crawler
        return crawler
    except asyncio.CancelledError:
        await release_crawler(await pending)
        raise


async def _get_crawler(cfg: BrowserConfig) -> AsyncWebCrawler:""")
s += """
def discard_engine_crawler(crawler):
    global PERMANENT
    if crawler is None:
        return
    if PERMANENT is crawler:
        PERMANENT = None
    for pool in (HOT_POOL, COLD_POOL):
        for key, item in list(pool.items()):
            if item is crawler:
                del pool[key]
    # The failed process is no longer reachable from the allocator.
    asyncio.create_task(crawler.close())
"""
pool.write_text(s)
compile(s, str(pool), "exec")
