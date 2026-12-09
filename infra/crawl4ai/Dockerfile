# Dev wrapper over the vendored Crawl4AI image.
#
# WHY: the bundled image ships a supervisord-managed Redis (an internal
# cache/queue — NOT our global-redis on :6379) started with compiled defaults,
# so its working dir is /app. /app is owned by root and read-only (mode 555) for
# the appuser (uid 999) the process runs as, so Redis's default RDB snapshot
# fails every few seconds with:
#   Failed opening the temp RDB file temp-*.rdb (in server root dir /app) ...
#   Permission denied / Background saving error
# Pure log noise — Redis serves from memory and /health stays 200 — but it
# floods the container log.
#
# FIX: this Redis is a cache/queue; dev does not need persistence. Append
# `--save "" --appendonly no` to ONLY the redis line in supervisord.conf so RDB
# and AOF are both off and nothing tries to write to the read-only /app.
#
# We patch a single line (not bind-mount the whole file) so gunicorn's
# security-relevant bind/auth config keeps inheriting from upstream :latest.
#
# DEV ONLY: prod runs Crawl4AI with its own persistence/ops posture — do not
# reuse this wrapper there.
# Security boundary is reviewed against Crawl4AI 0.9.5 at this immutable digest
# (2026-11-08 upgrade, main plan §3.5b: fixes CVE-2026-119119 DoS, JS injection via
# css_selector/wait_for, blind SSRF in CacheValidator, caller-chosen HF model RCE,
# caller regex ReDoS, and TLS verification off; see docs/... changelog fragment).
# Do not return to :latest: upstream egress_broker.py is patched and verified below.
FROM unclecode/crawl4ai@sha256:0b05666882bfb67f45d559a5b827839c54127b74aedd723f8ab338a3571b5fc9

# Build stage runs as root; patch the root-owned, read-only supervisord.conf.
# The trailing grep fails the build loudly if upstream ever renames the redis
# line so the patch can't silently become a no-op.
USER root
RUN sed -i 's|command=/usr/bin/redis-server |command=/usr/bin/redis-server --save "" --appendonly no |' /app/supervisord.conf \
    && grep -q 'redis-server --save "" --appendonly no ' /app/supervisord.conf

# 0.9.5's Docker server ships the two bounded-execution limits the security
# upgrade relies on (main plan §3.5b): recycle a pooled browser context after
# 200 pages and cap one /crawl at 300s wall clock. Assert them at build time so
# a future base-image bump that renames or drops them fails loudly instead of
# silently losing the bound.
RUN grep -q 'wall_clock_s: 300' /app/config.yml \
    && grep -q 'max_pages_before_recycle: 200' /app/config.yml

# Restore the non-root runtime user the base image expects.
USER appuser

# Fix (2026-07-15): upstream unclecode/crawl4ai:latest 的 playwright 与内置 chromium 版本不匹配、
# 缺 chromium-headless-shell 二进制 → gunicorn worker 起不来、11235 不通、healthcheck unhealthy。
# 显式装匹配浏览器到 appuser 的 ms-playwright cache，一劳永逸。
RUN python -m playwright install chromium chromium-headless-shell

# Preserve upstream's fail-closed global-IP check + browser pinning proxy. Only replace
# an all-fake-IP mihomo answer (198.18/15, plus fdfe:dcba:9876::/64 when its IPv6 is on)
# with fixed DoH answers before that existing check.
USER root
COPY --chown=root:root fakeip_resolver.py patch_egress_broker.py /app/
RUN python /app/patch_egress_broker.py \
    && rm /app/patch_egress_broker.py \
    && chmod 0444 /app/fakeip_resolver.py /app/egress_broker.py
COPY --chown=root:root ccadb-intermediates.pem ccadb-intermediates.sha256 NOTICE.md build_public_web_ca_bundle.py /tmp/ccadb/
RUN cd /tmp/ccadb \
    && sha256sum -c ccadb-intermediates.sha256 \
    && python /tmp/ccadb/build_public_web_ca_bundle.py /tmp/ccadb/ccadb-intermediates.pem /app/public-web-ca-bundle.pem \
    && cp /tmp/ccadb/NOTICE.md /app/public-web-ca-bundle.NOTICE.md \
    && rm -rf /tmp/ccadb \
    && chmod 0444 /app/public-web-ca-bundle.pem /app/public-web-ca-bundle.NOTICE.md
COPY --chown=root:root render_lease.py render_network.py patch_render_lease.py /app/
RUN python /app/patch_render_lease.py && rm /app/patch_render_lease.py \
    && chmod 0444 /app/render_lease.py /app/render_network.py /app/server.py \
    && python -c "import certifi, hashlib, ssl, sys, warnings; from cryptography import x509; from cryptography.utils import CryptographyDeprecationWarning; sys.path.insert(0, '/app'); import render_network; ctx = render_network._PUBLIC_WEB_SSL_CONTEXT; assert ctx.check_hostname and ctx.verify_mode == ssl.CERT_REQUIRED and not (ctx.verify_flags & getattr(ssl, 'VERIFY_X509_PARTIAL_CHAIN', 0x80000)); cctx = ssl.create_default_context(cafile=certifi.where()); warnings.filterwarnings('ignore', category=CryptographyDeprecationWarning); anchors = lambda c: {hashlib.sha256(d).hexdigest() for d in c.get_ca_certs(binary_form=True) if render_network._is_self_signed_cert(x509.load_der_x509_certificate(d))}; got, want = anchors(ctx), anchors(cctx); assert got == want and len(got) > 0, f'anchor mismatch: {len(got)} vs {len(want)}'"
USER appuser
