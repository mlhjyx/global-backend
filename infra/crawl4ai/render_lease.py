"""Lifecycle of an engine single-page call. All resources belong to its ASGI worker."""
import asyncio
from contextvars import ContextVar
import logging
import os
import psutil
from render_network import RenderNetwork
import httpx
import time
from uuid import UUID

from fastapi import HTTPException

active = ContextVar("engine_render", default=None)
log = logging.getLogger("crawl4ai.render")


async def bounded(operation, seconds):
    # wait_for can wait forever for a broken driver to acknowledge cancellation.
    task = asyncio.create_task(operation)
    try:
        done, _ = await asyncio.wait({task}, timeout=seconds)
        if done:
            return task.result()
        raise asyncio.TimeoutError()
    finally:
        if not task.done():
            task.cancel()
            task.add_done_callback(lambda t: None if t.cancelled() else t.exception())


class RenderLease:
    def __init__(self, call_id, seed, policy):
        self.call_id = call_id
        self.network = RenderNetwork(seed, policy, self.event)
        self.browser_process = None
        self.session = None
        self.context_id = None
        self.crawler = None
        self.contexts = []
        self.pages = []

    def event(self, state):
        log.info("engine_render id=%s state=%s mono_ns=%d", self.call_id, state, time.monotonic_ns())

    async def get_page(self, manager, config):
        # The upstream factory retains the configured pinning proxy and TLS settings.
        # Finish allocating an owned context even if cancellation arrives inside Playwright.
        self.session = await manager.browser.new_browser_cdp_session()
        info = await self.session.send("SystemInfo.getProcessInfo")
        pid = next(row["id"] for row in info["processInfo"] if row["type"] == "browser")
        proc = psutil.Process(pid)
        if os.getpid() not in [p.pid for p in proc.parents()]:
            raise RuntimeError("Render browser is not a child of this worker")
        self.browser_process = proc
        creation = asyncio.create_task(manager.create_browser_context(config))
        try:
            context = await asyncio.shield(creation)
        except asyncio.CancelledError:
            self.contexts.append(await creation)
            raise
        self.contexts.append(context)
        await manager.setup_context(context, config)
        page = await context.new_page()
        self.pages.append(page)
        def observe_navigation(frame):
            if frame == page.main_frame and self.network.status and httpx.URL(frame.url).copy_with(fragment=None) != self.network.seed:
                self.network.denied = True
                self.event("navigation_blocked")
        page.on("framenavigated", observe_navigation)
        page_session = await context.new_cdp_session(page)
        self.context_id = (await page_session.send("Target.getTargetInfo"))["targetInfo"]["browserContextId"]
        await page_session.detach()
        await context.route("**/*", lambda route: self.network.route(route, page))
        await context.route_web_socket("**/*", lambda ws: ws.close())
        self.event("page_open")
        await manager._apply_stealth_to_page(page)
        return page, context

    async def close(self):
        for context in self.contexts:
            await context.close()
        if any(not page.is_closed() for page in self.pages):
            raise RuntimeError("Render page still open")

    async def reclaim(self):
        try:
            await bounded(self.close(), 1.25)
        except Exception:
            self.event("cleanup_forced_reset")
            try:
                if not self.session or not self.context_id:
                    raise RuntimeError("Context CDP handle unavailable")
                await bounded(self.session.send("Target.disposeBrowserContext",
                    {"browserContextId": self.context_id}), 0.75)
                self.event("context_disposed")
            except Exception:
                # Browser pipe/OOM failure. Retire only this worker-owned crawler.
                from crawler_pool import discard_engine_crawler
                discard_engine_crawler(self.crawler)
                if self.browser_process:
                    try:
                        for child in self.browser_process.children(recursive=True):
                            try:
                                child.kill()
                            except psutil.NoSuchProcess:
                                pass
                        self.browser_process.kill()
                        await asyncio.to_thread(self.browser_process.wait, 1)
                    except psutil.NoSuchProcess:
                        pass
                self.event("browser_reset")
        if self.pages:
            self.event("page_closed")
        if self.session:
            try:
                await bounded(self.session.detach(), 0.25)
            except Exception:
                pass


async def _disconnect(request):
    while (await request.receive())["type"] != "http.disconnect":
        pass


async def run_render(request, semaphore, execute, **kwargs):
    call_id = request.headers.get("x-engine-render-id")
    if call_id is None:
        if request.url.path.startswith("/engine/"):
            raise HTTPException(400, "Engine lease required")
        return await execute(**kwargs)
    try:
        if str(UUID(call_id, version=4)) != call_id:
            raise ValueError()
        milliseconds = int(request.headers["x-engine-render-budget-ms"])
        if not 1 <= milliseconds <= 75000:
            raise ValueError()
    except (KeyError, ValueError):
        raise HTTPException(400, "Invalid engine render lease") from None
    if "url" in kwargs and (kwargs.get("filter_type") != "raw" or kwargs.get("provider") or kwargs.get("query")):
        raise HTTPException(400, "Engine markdown requires raw page text")
    seed = kwargs["url"] if "url" in kwargs else kwargs["urls"][0]
    lease = RenderLease(call_id, seed, request.headers.get("x-engine-render-robots"))

    async def work():
        lease.event("waiting")
        await semaphore.acquire()
        lease.event("acquired")
        token = active.set(lease)
        try:
            await lease.network.start()
            try:
                result = await execute(**kwargs)
            except Exception:
                if lease.network.status is not None or lease.network.denied:
                    lease.network.check()
                raise
            lease.network.check()
            return result
        finally:
            active.reset(token)
            # Cleanup is owned by this task. Cancellation of the HTTP handler must
            # never interrupt it or make the semaphore available prematurely.
            async def release():
                try:
                    try:
                        await lease.reclaim()
                    finally:
                        await bounded(lease.network.stop(), 1.0)
                finally:
                    semaphore.release()
                    lease.event("released")
            cleanup = asyncio.create_task(release())
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                await cleanup
                raise

    job = asyncio.create_task(work())
    disconnected = asyncio.create_task(_disconnect(request))
    try:
        done, _ = await asyncio.wait((job, disconnected), timeout=milliseconds / 1000,
                                     return_when=asyncio.FIRST_COMPLETED)
        if job in done:
            return job.result()
        lease.event("disconnected" if disconnected in done else "deadline")
        raise HTTPException(499 if disconnected in done else 504, "Render cancelled")
    finally:
        if not job.done():
            job.cancel()
        disconnected.cancel()
        await asyncio.gather(job, disconnected, return_exceptions=True)
        await bounded(lease.network.client.aclose(), 1.0)
