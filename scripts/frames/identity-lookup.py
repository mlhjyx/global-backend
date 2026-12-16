"""Batch lookup for reviewed legal-entity snapshots. JSON Lines on stdin/stdout.

The whole batch is validated before anything is emitted: if any line fails, the
process exits non-zero with no result lines on stdout, and with --out the target
file is left untouched (results are written to a temp file and renamed).
"""
import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
import tempfile
import unicodedata
from contextlib import ExitStack, closing
from datetime import date
from pathlib import Path


def open_index(stack, entry):
    # The catalog is supplied by the operator, never by an individual query.
    path = Path(entry["directory"]).resolve(strict=True) / "companies.sqlite"
    date.fromisoformat(entry["snapshot"])
    if not (entry["checked"] == 200 and type(entry["correct"]) is int
            and 190 <= entry["correct"] <= 200 and entry["attribution"].strip()
            and entry["source"].startswith("https://")):
        raise ValueError("invalid review or attribution")
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != entry["indexSha256"]:
            raise ValueError("index digest mismatch")
    db = stack.enter_context(closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)))
    db.execute("PRAGMA query_only=ON")
    db.execute("PRAGMA trusted_schema=OFF")
    if db.execute("SELECT v FROM metadata WHERE k='input_sha256'").fetchall() != [(entry["sha256"],)]:
        raise ValueError("source digest mismatch")
    return db


def lookup(query, catalog, indexes):
    country = query.get("country")
    scheme = query.get("scheme")
    by_number = "regNumber" in query
    field = "regNumber" if by_number else "name"
    value = query.get(field)
    if (not isinstance(country, str) or not re.fullmatch("[A-Z]{2}", country)
            or not isinstance(value, str) or not value.strip()
            or set(query) - {"country", "scheme", field}
            or ((by_number or "scheme" in query) and scheme not in indexes)):
        raise ValueError("invalid query or unpublished scheme")
    if by_number:
        predicate, key = "reg_number=?", value.strip().upper()
    else:
        predicate = "name_key=?"
        key = " ".join(unicodedata.normalize("NFC", value).casefold().split())
    matches = []
    for name in ([scheme] if scheme else sorted(indexes)):
        rows = indexes[name].execute(
            "SELECT reg_number,legal_name,legal_form,city FROM company "
            "WHERE country=? AND scheme=? AND " + predicate + " ORDER BY reg_number",
            (country, name, key),
        )
        for number, legal, form, city in rows:
            matches.append(dict(country=country, scheme=name, regNumber=number,
                                name=legal, legalForm=form, city=city,
                                provenance={k: catalog[name][k] for k in
                                            ("source", "attribution", "snapshot", "sha256")}))
    status = "number_found" if by_number else "name_candidate"
    if len(matches) != 1:
        status = "ambiguous" if matches else "not_found"
    return dict(status=status, matches=matches)


def write_atomic(target, payload):
    """Replace `target` with `payload` in one rename; never leaves a partial file."""
    target = Path(target)
    fd, temp = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, target)
    except BaseException:
        Path(temp).unlink(missing_ok=True)
        raise


def main():
    parser = argparse.ArgumentParser(description="Batch lookup; all-or-nothing JSON Lines output.")
    parser.add_argument("catalog", help="operator-published catalog JSON (scheme -> index entry)")
    parser.add_argument("--out", help="write results atomically to this file instead of stdout")
    args = parser.parse_args()
    catalog = json.loads(Path(args.catalog).read_text(encoding="utf-8"))
    if not catalog:
        raise ValueError("empty catalog")
    results = []
    with ExitStack() as stack:
        indexes = {name: open_index(stack, entry) for name, entry in catalog.items()}
        for line, raw in enumerate(sys.stdin, 1):
            try:
                result = lookup(json.loads(raw), catalog, indexes)
            except (ValueError, TypeError, AttributeError):
                raise SystemExit(f"Invalid query or unpublished scheme at line {line}") from None
            results.append(json.dumps(result, ensure_ascii=False) + "\n")
    payload = "".join(results)
    if args.out:
        write_atomic(args.out, payload)
    else:
        sys.stdout.write(payload)


if __name__ == "__main__":
    main()
