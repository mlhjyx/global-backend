"""Build-time generator & validator for Crawl4AI's /app/public-web-ca-bundle.pem.

Trust anchor invariant (B1):
  - Root anchors come EXCLUSIVELY from `certifi.where()` (never Debian's system store).
  - Intermediates from CCADB are retained ONLY if CA:TRUE, non-self-signed, currently
    valid (not expired), and cryptographically chain in 1..3 hops to `certifi` roots.
  - Fails the image build loudly if the resulting bundle's self-signed root set does
    not exactly equal `certifi.where()`, or if any expired/self-signed intermediate slips in.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import re
import ssl
import sys
import warnings

import certifi
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.utils import CryptographyDeprecationWarning

PEM_BLOCK_RE = re.compile(
    r"-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----"
)
MAX_CHAIN_DEPTH = 3


def _sha256_der(cert: x509.Certificate) -> str:
    return hashlib.sha256(cert.public_bytes(serialization.Encoding.DER)).hexdigest()


def _load_pem_certs(pem_text: str) -> list[tuple[x509.Certificate, str]]:
    out: list[tuple[x509.Certificate, str]] = []
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", CryptographyDeprecationWarning)
        for match in PEM_BLOCK_RE.finditer(pem_text):
            block = match.group(0).strip() + "\n"
            cert = x509.load_pem_x509_certificate(block.encode("ascii"))
            out.append((cert, block))
    return out


def _is_self_signed(cert: x509.Certificate) -> bool:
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


def _is_ca(cert: x509.Certificate) -> bool:
    try:
        bc = cert.extensions.get_extension_for_class(x509.BasicConstraints).value
        return bool(bc.ca)
    except x509.ExtensionNotFound:
        return False


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(
            "usage: build_public_web_ca_bundle.py <intermediates.pem> <output-bundle.pem>"
        )
    intermediates_path, output_path = sys.argv[1], sys.argv[2]
    now = dt.datetime.now(dt.timezone.utc)

    certifi_path = certifi.where()
    certifi_entries = _load_pem_certs(open(certifi_path, encoding="utf-8").read())
    if not certifi_entries:
        raise RuntimeError(f"certifi bundle at {certifi_path} contained zero certificates")

    certifi_root_fps: set[str] = set()
    issuers_by_subject: dict[bytes, list[x509.Certificate]] = {}

    def add_issuer(cert: x509.Certificate) -> None:
        issuers_by_subject.setdefault(cert.subject.public_bytes(), []).append(cert)

    for cert, _pem in certifi_entries:
        fp = _sha256_der(cert)
        certifi_root_fps.add(fp)
        if cert.not_valid_after_utc > now:
            add_issuer(cert)

    raw_intermediates = _load_pem_certs(open(intermediates_path, encoding="utf-8").read())
    if not raw_intermediates:
        raise RuntimeError("CCADB intermediates PEM contained zero certificates")

    seen_fps: set[str] = set()
    candidates: list[tuple[x509.Certificate, str, str]] = []
    skipped_expired = 0

    for cert, pem in raw_intermediates:
        fp = _sha256_der(cert)
        if not _is_ca(cert):
            raise RuntimeError(f"Non-CA intermediate forbidden: {fp}")
        if _is_self_signed(cert):
            raise RuntimeError(f"Self-signed root forbidden in intermediates: {fp}")
        if fp in certifi_root_fps or fp in seen_fps:
            continue
        seen_fps.add(fp)
        if cert.not_valid_after_utc <= now or cert.not_valid_before_utc > now:
            skipped_expired += 1
            continue
        candidates.append((cert, pem, fp))

    verified: dict[str, tuple[x509.Certificate, str]] = {}
    for _depth in range(1, MAX_CHAIN_DEPTH + 1):
        newly_verified: list[x509.Certificate] = []
        for cert, pem, fp in candidates:
            if fp in verified:
                continue
            for issuer in issuers_by_subject.get(cert.issuer.public_bytes(), ()):
                if issuer.not_valid_after_utc <= now:
                    continue
                try:
                    cert.verify_directly_issued_by(issuer)
                    verified[fp] = (cert, pem)
                    newly_verified.append(cert)
                    break
                except Exception:
                    continue
        for cert in newly_verified:
            add_issuer(cert)
        if not newly_verified:
            break

    skipped_unchained = len(candidates) - len(verified)
    if not verified:
        raise RuntimeError("Zero CCADB intermediates chained to certifi roots")

    sorted_verified = [verified[fp] for fp in sorted(verified.keys())]

    with open(output_path, "w", encoding="utf-8") as fh:
        for _cert, pem in certifi_entries:
            fh.write(pem)
        for _cert, pem in sorted_verified:
            fh.write(pem)

    # Hard build-time verification on the written output bundle.
    written_entries = _load_pem_certs(open(output_path, encoding="utf-8").read())
    written_self_signed_fps: set[str] = set()
    written_intermediates: list[x509.Certificate] = []
    for cert, _pem in written_entries:
        fp = _sha256_der(cert)
        if _is_self_signed(cert):
            written_self_signed_fps.add(fp)
        else:
            if not _is_ca(cert):
                raise RuntimeError(f"Written bundle contains non-CA intermediate: {fp}")
            if cert.not_valid_after_utc <= now or cert.not_valid_before_utc > now:
                raise RuntimeError(f"Written bundle contains expired intermediate: {fp}")
            written_intermediates.append(cert)

    if written_self_signed_fps != certifi_root_fps:
        extra = sorted(written_self_signed_fps - certifi_root_fps)
        missing = sorted(certifi_root_fps - written_self_signed_fps)
        raise RuntimeError(
            f"Root anchor set mismatch against certifi: extra={len(extra)}, missing={len(missing)}"
        )

    if len(written_intermediates) != len(sorted_verified):
        raise RuntimeError(
            f"Written intermediate count mismatch: {len(written_intermediates)} != {len(sorted_verified)}"
        )

    ctx = ssl.create_default_context(cafile=output_path)
    if not (
        ctx.check_hostname
        and ctx.verify_mode == ssl.CERT_REQUIRED
        and not (ctx.verify_flags & getattr(ssl, "VERIFY_X509_PARTIAL_CHAIN", 0x80000))
    ):
        raise RuntimeError("Built SSLContext failed strict verification flag assertion")

    earliest = min(c.not_valid_after_utc for c in written_intermediates)
    print(
        json.dumps(
            {
                "status": "CRAWL4AI_CA_BUNDLE_BUILT",
                "certifiVersion": certifi.__version__,
                "certifiRoots": len(certifi_root_fps),
                "verifiedIntermediates": len(written_intermediates),
                "skippedExpired": skipped_expired,
                "skippedUnchained": skipped_unchained,
                "earliestIntermediateNotAfterUtc": earliest.isoformat(),
            }
        )
    )


if __name__ == "__main__":
    main()
