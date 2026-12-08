"""Request-owned Chromium network policy. Only the pinning proxy can reach an origin."""
import asyncio
import base64
import datetime as dt
import json
import logging
import os
import re
import ssl
import threading
import warnings
from contextlib import suppress
from playwright.async_api import Error as BrowserError
from fnmatch import fnmatchcase

import httpx
from cryptography import x509
from cryptography.utils import CryptographyDeprecationWarning
from fastapi import HTTPException
from egress_broker import ALLOW_INTERNAL, ALLOW_INSECURE_TLS, get_egress_proxy

PUBLIC_WEB_CA_BUNDLE = "/app/public-web-ca-bundle.pem"
_PEM_CERT_BLOCK_RE = re.compile(
    r"-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----"
)
_SSL_CONTEXT_DAILY_REFRESH = dt.timedelta(days=1)
_SSL_CONTEXT_LOCK = threading.Lock()
_PUBLIC_WEB_SSL_NEXT_REFRESH_AT = dt.datetime.min.replace(tzinfo=dt.timezone.utc)


def _is_self_signed_cert(cert: x509.Certificate) -> bool:
    if cert.subject != cert.issuer:
        return False
    try:
        aki = cert.extensions.get_extension_for_class(x509.AuthorityKeyIdentifier).value
        ski = cert.extensions.get_extension_for_class(x509.SubjectKeyIdentifier).value
        if aki.key_identifier is not None and ski.digest is not None:
            return aki.key_identifier == ski.digest
    except x509.ExtensionNotFound:
        pass
    try:
        cert.verify_directly_issued_by(cert)
        return True
    except ValueError:
        # Legacy SHA-1 self-signed roots raise ValueError("Unsupported signature algorithm")
        # in cryptography>=43; subject == issuer with no conflicting AKI/SKI is self-signed.
        return True
    except Exception:
        return False


def _load_filtered_ca_bundle(
    cafile: str = PUBLIC_WEB_CA_BUNDLE,
    now: dt.datetime | None = None,
) -> tuple[str, dt.datetime]:
    """Loads the public-web CA bundle and drops any expired intermediate certificates.

    OpenSSL trusted-first validation can pick an expired bundled intermediate over a
    valid renewed twin sent by the server; filtering at startup and on scheduled refresh
    prevents stale intermediates from breaking valid sites.
    """
    current = now or dt.datetime.now(dt.timezone.utc)
    raw = open(cafile, encoding="utf-8").read()
    kept_blocks: list[str] = []
    earliest_intermediate_expiry: dt.datetime | None = None

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", CryptographyDeprecationWarning)
        for match in _PEM_CERT_BLOCK_RE.finditer(raw):
            block = match.group(0).strip() + "\n"
            cert = x509.load_pem_x509_certificate(block.encode("ascii"))
            if _is_self_signed_cert(cert):
                kept_blocks.append(block)
                continue
            if cert.not_valid_after_utc <= current or cert.not_valid_before_utc > current:
                continue
            kept_blocks.append(block)
            if (
                earliest_intermediate_expiry is None
                or cert.not_valid_after_utc < earliest_intermediate_expiry
            ):
                earliest_intermediate_expiry = cert.not_valid_after_utc

    if not kept_blocks:
        raise RuntimeError(f"Public-web CA bundle at {cafile} yielded zero usable certificates")

    next_refresh = current + _SSL_CONTEXT_DAILY_REFRESH
    if earliest_intermediate_expiry is not None and earliest_intermediate_expiry < next_refresh:
        next_refresh = earliest_intermediate_expiry
    return "".join(kept_blocks), next_refresh


def _build_public_web_ssl_context(
    cafile: str = PUBLIC_WEB_CA_BUNDLE,
    now: dt.datetime | None = None,
) -> ssl.SSLContext:
    cadata, _next_refresh = _load_filtered_ca_bundle(cafile=cafile, now=now)
    ctx = ssl.create_default_context(cadata=cadata)
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    ctx.verify_flags &= ~getattr(ssl, "VERIFY_X509_PARTIAL_CHAIN", 0x80000)
    return ctx


def _refresh_public_web_ssl_context(force: bool = False) -> ssl.SSLContext:
    global _PUBLIC_WEB_SSL_CONTEXT, _PUBLIC_WEB_SSL_NEXT_REFRESH_AT
    now = dt.datetime.now(dt.timezone.utc)
    if not force and now < _PUBLIC_WEB_SSL_NEXT_REFRESH_AT:
        return _PUBLIC_WEB_SSL_CONTEXT
    with _SSL_CONTEXT_LOCK:
        now = dt.datetime.now(dt.timezone.utc)
        if not force and now < _PUBLIC_WEB_SSL_NEXT_REFRESH_AT:
            return _PUBLIC_WEB_SSL_CONTEXT
        cadata, next_refresh = _load_filtered_ca_bundle(PUBLIC_WEB_CA_BUNDLE, now=now)
        ctx = ssl.create_default_context(cadata=cadata)
        ctx.check_hostname = True
        ctx.verify_mode = ssl.CERT_REQUIRED
        ctx.verify_flags &= ~getattr(ssl, "VERIFY_X509_PARTIAL_CHAIN", 0x80000)
        _PUBLIC_WEB_SSL_CONTEXT = ctx
        _PUBLIC_WEB_SSL_NEXT_REFRESH_AT = next_refresh
        return _PUBLIC_WEB_SSL_CONTEXT


_PUBLIC_WEB_SSL_CONTEXT = _refresh_public_web_ssl_context(force=True)


class _HideRenderRequestUrls(logging.Filter):
    def filter(self, record):
        from render_lease import active
        return active.get() is None


# httpx logs the full request URI (including the query) at INFO by default.
logging.getLogger("httpx").addFilter(_HideRenderRequestUrls())


def origin(url):
    return (url.scheme, url.host, url.port or (443 if url.scheme == "https" else 80))


def robots_allows(path, pattern):
    # fnmatch treats [] and ? specially. Only * and terminal $ are robots metacharacters.
    pattern = pattern.replace("[", "[[]").replace("?", "[?]")
    return not fnmatchcase(path, pattern[:-1] if pattern.endswith("$") else pattern + "*")


class RenderNetwork:
    def __init__(self, seed, policy, event):
        self.seed = httpx.URL(seed).copy_with(fragment=None)
        if self.seed.scheme not in ("http", "https") or not self.seed.host or self.seed.userinfo:
            raise HTTPException(403, "Invalid render seed")
        self.event = event
        self.patterns = None
        if policy and len(policy) <= 6000:
            try:
                rules = json.loads(base64.urlsafe_b64decode(policy + "==="))
                if isinstance(rules, list) and all(isinstance(x, str) for x in rules):
                    self.patterns = rules
            except (ValueError, TypeError):
                pass  # No usable receipt: seed only.
        proxy = get_egress_proxy()
        if not proxy or ALLOW_INTERNAL or ALLOW_INSECURE_TLS:
            raise HTTPException(503, "Render pinning proxy unavailable")
        self.client = httpx.AsyncClient(
            proxy=proxy,
            trust_env=False,
            follow_redirects=False,
            verify=_refresh_public_web_ssl_context(),
            limits=httpx.Limits(max_connections=1, max_keepalive_connections=0),
            timeout=8,
        )
        self.lock = asyncio.Lock()
        self.status = None
        self.seed_started = False
        self.denied = False
        self.remaining = 8_000_000
        self.requests = 0
        self.limit = max(1, min(32, int(os.environ.get("CRAWL4AI_ENGINE_MAX_RESOURCE_REQUESTS", "32"))))
        self.tasks = set()
        self.blocker = None
        self.reject_proxy = None

    async def start(self):
        def reject(_reader, writer):
            self.event("direct_wire_blocked")
            writer.close()
        self.blocker = await asyncio.start_server(reject, "127.0.0.1", 0)
        self.reject_proxy = "http://127.0.0.1:%d" % self.blocker.sockets[0].getsockname()[1]

    async def stop(self):
        for task in list(self.tasks):
            task.cancel()
        if self.tasks:
            await asyncio.gather(*list(self.tasks), return_exceptions=True)
        if self.blocker:
            self.blocker.close()
            await self.blocker.wait_closed()
        await self.client.aclose()

    async def read(self, url):
        # Each send creates a new proxy connection, forcing a fresh DNS check and pin.
        async with self.client.stream("GET", url, headers={
                "User-Agent": "GlobalBot/1.0", "Accept-Encoding": "identity", "Cookie": ""}) as response:
            headers = {k: v for k, v in response.headers.items() if k in {
                "content-type", "content-security-policy", "x-content-type-options",
                "cross-origin-resource-policy", "cache-control"}}
            body = bytearray()
            if 200 <= response.status_code < 300:
                if response.headers.get("content-encoding", "identity").lower() != "identity":
                    raise ValueError("encoded render resource")
                async for chunk in response.aiter_raw(65536):
                    if len(body) + len(chunk) > min(self.remaining, 3_000_000):
                        raise ValueError("render resource limit")
                    body.extend(chunk)
            self.remaining -= len(body)
            return response.status_code, headers, bytes(body)

    async def route(self, route, page):
        task = asyncio.create_task(self._serve(route, page))
        self.tasks.add(task)
        try:
            await task
        finally:
            self.tasks.discard(task)

    async def _serve(self, route, page):
        request = route.request
        main = False
        try:
            url = httpx.URL(request.url).copy_with(fragment=None)
            main = request.is_navigation_request() and request.frame == page.main_frame
            seed = main and not self.seed_started and url == self.seed
            asset = (not request.is_navigation_request() and request.frame == page.main_frame
                     and self.patterns is not None and request.resource_type in
                     {"script", "stylesheet", "xhr", "fetch"} and
                     all(robots_allows(url.raw_path.decode("ascii"), pat) for pat in self.patterns))
            if (not (seed or asset) or url.userinfo or origin(url) != origin(self.seed)
                    or request.method != "GET" or len(str(url)) > 2000):
                if main:
                    self.denied = True
                if origin(url) != origin(self.seed):
                    self.event("cross_origin_blocked")
                self.event("navigation_blocked" if main else "resource_blocked")
                return await route.abort()
            if seed:
                self.seed_started = True
            async with self.lock:
                if self.requests >= self.limit or not self.remaining:
                    return await route.abort()
                self.requests += 1
                self.event("wire_start")
                code, headers, body = await self.read(url)
                if main:
                    self.status = code
                    self.event("source_response")
                if not 200 <= code < 300:
                    return await route.abort()  # No browser-followed redirect or attributed error body.
                await route.fulfill(status=code, headers=headers, body=body)
        except (httpx.HTTPError, ValueError, RuntimeError, BrowserError):
            if main and self.status is None:
                self.status = 502
            with suppress(BrowserError):
                await route.abort()

    def check(self):
        if self.denied:
            raise HTTPException(403, "Render navigation denied")
        if self.status is None:
            raise HTTPException(502, "No admitted render response")
        if not 200 <= self.status < 300:
            raise HTTPException(self.status, "Origin refused or redirected")
