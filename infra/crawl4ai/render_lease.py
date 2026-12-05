"""Lifecycle of an engine single-page call. All resources belong to its ASGI worker."""
import asyncio
from contextvars import ContextVar
import logging
import time
from uuid import UUID

from fastapi import HTTPException

active = ContextVar("engine_render", default=None)
log = logging.getLogger("crawl4ai.render")


class RenderLease:
    def __init__(self, call_id):
        self.call_id = call_id
        self.contexts = []
        self.pages = []

    def event(self, state):
        log.info("engine_render id=%s state=%s mono_ns=%d", self.call_id, state, time.monotonic_ns())

    async def get_page(self, manager, config):
        # The upstream factory retains the configured pinning proxy and TLS settings.
        # Finish allocating an owned context even if cancellation arrives inside Playwright.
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
        self.event("page_open")
        await manager._apply_stealth_to_page(page)
        return page, context

    async def close(self):
        for context in self.contexts:
            await context.close()  # closes even a page still being allocated
        if any(not page.is_closed() for page in self.pages):
            raise RuntimeError("engine render page still open")
        if self.pages:
            self.event("page_closed")


async def _disconnect(request):
    while (await request.receive())["type"] != "http.disconnect":
        pass


async def run_render(request, semaphore, execute, **kwargs):
    call_id = request.headers.get("x-engine-render-id")
    if call_id is None:
        return await execute(**kwargs)
    try:
        if str(UUID(call_id, version=4)) != call_id:
            raise ValueError()
        milliseconds = int(request.headers["x-engine-render-budget-ms"])
        if not 1 <= milliseconds <= 75000:
            raise ValueError()
    except (KeyError, ValueError):
        raise HTTPException(400, "Invalid engine render lease") from None
    lease = RenderLease(call_id)

    async def work():
        lease.event("waiting")
        await semaphore.acquire()
        lease.event("acquired")
        token = active.set(lease)
        try:
            return await execute(**kwargs)
        finally:
            active.reset(token)
            # Cleanup is owned by this task. Cancellation of the HTTP handler must
            # never interrupt it or make the semaphore available prematurely.
            async def release():
                while True:
                    try:
                        await lease.close()
                        break
                    except Exception:
                        lease.event("cleanup_retry")
                        await asyncio.sleep(0.25)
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
