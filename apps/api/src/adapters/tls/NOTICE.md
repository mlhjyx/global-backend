# Public Intermediate CA Bundle Notice

- **Data Sources**:
  - CCADB Mozilla Public All Intermediate Certificates with PEM:
    - URL: `https://ccadb.my.salesforce-sites.com/mozilla/PublicAllIntermediateCertsWithPEMCSV`
    - SHA-256: `0e82a0de46cdd9acd9d541de2cf379a2e5fb88fae9f938c9cfeca9e83705429c`
  - CCADB Mozilla Revoked Intermediate Certificates with PEM:
    - URL: `https://ccadb.my.salesforce-sites.com/mozilla/PublicIntermediateCertsRevokedWithPEMCSV`
    - SHA-256: `d53d2943d3967a1bc2e4d8a437e98713fa15ee5fb42a3598e014653eb3602263`
  - CCADB Mozilla Included Root Certificates Report:
    - URL: `https://ccadb.my.salesforce-sites.com/mozilla/IncludedCACertificateReportPEMCSV`
    - SHA-256: `ad282e0f132d0cbbd9054edf1ecf993ac08c31def25d1780f9762d394ec25a21`
  - Mozilla OneCRL (Firefox Remote Settings):
    - URL: `https://firefox.settings.services.mozilla.com/v1/buckets/security-state/collections/onecrl/records`
    - SHA-256: `72e15b67d1bb08bde432e6b37cee9c7dd129e7b41f615a4c792dab28d4d574b3` (`944` records)
  - Snapshot UTC: `2026-12-09T03:15:00.000Z`
  - Runtime Node / OpenSSL at Build: `v22.23.4` / OpenSSL `3.5.9` (`116` built-in roots; `105` active Mozilla Websites roots without distrust-after constraints)
  - Source Archive Location: Archived offline outside Git (private release evidence archive crawl2-tls/sources/) with matching SHA-256 digests recorded in ccadb-intermediates.meta.json.
  - Verified Intermediate Certificates Included: `1679` (0 self-signed root CAs added)
- **License**: Community Data License Agreement – Permissive, Version 2.0 (`CDLA-Permissive-2.0`)
  - License text: `https://cdla.dev/permissive-2-0/`
  - The CCADB datasets are provided under CDLA-Permissive-2.0. This repository does not claim any
    endorsement by CCADB, Mozilla, or any participating Certificate Authority.
- **Security Posture**:
  - Built strictly offline during development/build using the pinned runtime Node image; runtime
    containers never fetch CCADB or OneCRL files.
  - Only non-revoked (checked against CCADB Revoked Intermediates CSV, Mozilla OneCRL, and Comments),
    TLS serverAuth-capable, non-expired (`validTo > buildTime + 30d`), non-self-signed CA
    intermediates (`cert.ca === true && !cert.checkIssued(cert)`) that verify cryptographically in
    1–3 hops to active, non-distrust-after Mozilla Websites roots present in Node's built-in trust
    store are included.
  - Both Node and Crawl4AI strip expired intermediates automatically at startup and during runtime
    refresh; Crawl4AI keeps `certifi.where()` as its exact root anchor set (asserted at image build).
  - Injected exclusively into public-web crawling TLS contexts (`public-http-pool.ts`,
    `guarded-http.ts`, and Crawl4AI `render_network.py`). Never configured via
    `NODE_EXTRA_CA_CERTS`, and never applied to PostgreSQL, Redis, or internal mTLS connections.
- **Update Procedure (Fixed Monthly Cadence)**:
  - Refresh monthly (every 30 days) inside the pinned runtime Node image, archiving the 4 source
    snapshots externally for bit-for-bit reproducibility:
    ```bash
    node scripts/update-ccadb-intermediates.mts \
      --input <archived-all-intermediates.csv> \
      --revoked-input <archived-revoked-intermediates.csv> \
      --included-roots-input <archived-included-roots.csv> \
      --onecrl-input <archived-onecrl-records.json> \
      --now <ISO-8601-UTC>
    node scripts/update-ccadb-intermediates.mts --verify
    ```
  - Commit the updated bundle, metadata, AIA allowlist, and Crawl4AI copy through normal PR review.
- **AIA Fallback Kill-Switch**:
  - Runtime bounded AIA fetching is enabled by default (`TLS_AIA_FETCH_ENABLED=true`).
  - To disable runtime AIA fetching and fall back strictly to the offline CCADB bundle:
    set `TLS_AIA_FETCH_ENABLED=false` in `.secrets/backend-runtime.env` and restart the `api`
    and `worker` services.
