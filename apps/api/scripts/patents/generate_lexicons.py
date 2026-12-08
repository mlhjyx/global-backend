#!/usr/bin/env python3
"""
Deterministic generator for patent normalization lexicons from open-licensed datasets:
  1. GLEIF ISO 20275 Entity Legal Forms (ELF) Code List v1.6 (2026-02-19, CC0 1.0)
  2. Research Organization Registry (ROR) Data Dump v2.16 (2026-11-19, CC0 1.0)
  3. Wikidata Given Names SPARQL Snapshot (Q12308941 / Q11879590 / Q3409032, sitelinks >= 2, CC0 1.0)
     filtered objectively using SCOWL/wamerican lowercase English wordlist + ROR v2.16 places & single-word companies
  4. Unicode Character Database Unihan_Readings.txt v18.0.0 (Unicode License v3)

Usage:
  python3 apps/api/scripts/patents/generate_lexicons.py \\
    --external-dir /path/to/external-data \\
    [--dict-file /usr/share/dict/american-english] \\
    [--repo-root /path/to/backend]

Outputs (relative to --repo-root):
  - apps/api/src/patents/patent-legal-forms-elf.ts
  - apps/api/src/patents/data/ror-non-company-norms.txt.gz
  - apps/api/src/patents/patent-given-names.ts
  - apps/api/src/patents/data/unihan-cjk-readings.txt.gz
"""
import argparse
import csv
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import unicodedata
import zipfile

DEFAULT_ELF_FILENAME = "2026-02-19-elf-code-list-v1.6.csv"
DEFAULT_ROR_FILENAME = "v2.16-2026-11-19-ror-data.zip"
DEFAULT_WIKIDATA_GIVEN_FILENAME = "wikidata-given-names-20261208.json"
DEFAULT_UNIHAN_FILENAME = "Unihan-latest-20261208.zip"
DEFAULT_DICT_PATH = "/usr/share/dict/american-english"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def expand_multi_lang_chars(text: str) -> str:
    s = unicodedata.normalize("NFKC", text).lower()
    s = s.replace("ß", "ss").replace("ẞ", "ss")
    s = s.replace("ä", "ae").replace("ö", "oe").replace("ü", "ue")
    s = s.replace("æ", "ae").replace("œ", "oe").replace("ø", "oe").replace("å", "aa")
    s = s.replace("ð", "d").replace("þ", "th").replace("ł", "l").replace("đ", "d").replace("ı", "i")
    nfd = unicodedata.normalize("NFD", s)
    stripped = "".join(
        ch for ch in nfd
        if ch in ("\u3099", "\u309a") or unicodedata.category(ch)[0] != "M"
    )
    return unicodedata.normalize("NFC", stripped)


def fold_ascii_simple(text: str) -> str:
    s = unicodedata.normalize("NFKC", text).lower()
    s = s.replace("ß", "ss").replace("ẞ", "ss")
    s = s.replace("æ", "ae").replace("œ", "oe").replace("ø", "o").replace("å", "a")
    s = s.replace("ł", "l").replace("đ", "d").replace("ı", "i")
    nfd = unicodedata.normalize("NFD", s)
    stripped = "".join(
        ch for ch in nfd
        if ch in ("\u3099", "\u309a") or unicodedata.category(ch)[0] != "M"
    )
    s = unicodedata.normalize("NFC", stripped)
    s = re.sub(r"([bcdfghjklmnpqrstvwxyz])ae", r"\1a", s)
    s = re.sub(r"([bcdfghjklmnpqrstvwxyz])oe", r"\1o", s)
    s = re.sub(r"([bcdfghjklmnpqrstvwxyz])ue", r"\1u", s)
    return s


def clean_punct_to_spaces(text: str) -> str:
    s = re.sub(
        r"\b(l|d|c|j|n|s|t|qu|dell|all|nell|sull|dall)['’`](?=[^\W\d_])",
        r"\1 ",
        text,
        flags=re.IGNORECASE | re.UNICODE,
    )
    s = re.sub(r"['’`]", "", s)
    s = s.replace("&", " & ")
    out = []
    for ch in s:
        if ch == "&" or ch.isalnum():
            out.append(ch)
        else:
            out.append(" ")
    return " ".join("".join(out).split())


def norm_expanded(text: str) -> str:
    return clean_punct_to_spaces(expand_multi_lang_chars(text))


def norm_ascii(text: str) -> str:
    return clean_punct_to_spaces(fold_ascii_simple(text))


def canonicalize_code(raw_code: str, fallback_phrase: str, kind: str = "commercial") -> str:
    c = raw_code.strip().lower()
    p = fallback_phrase
    if kind == "non_commercial":
        if "nicht eingetragener verein" in p:
            return "n.e.v."
        if "eingetragener verein" in p:
            return "e.v."
    mapping = {
        "gmbh": "gmbh",
        "ggmbh": "ggmbh",
        "gug": "gug",
        "ag": "ag",
        "kg": "kg",
        "kgaa": "kgaa",
        "ohg": "ohg",
        "ug": "ug",
        "ug (haftungsbeschränkt)": "ug (haftungsbeschraenkt)",
        "partg": "partg",
        "partg mbb": "partg mbb",
        "e.v.": "e.v.",
        "n.e.v.": "n.e.v.",
        "e.k.": "e.k.",
        "e. k.": "e.k.",
        "eg": "eg",
        "gbr": "gbr",
        "se": "se",
        "sce": "sce",
        "sagl": "sagl",
        "s.a.": "s.a.",
        "sa": "s.a.",
        "s.a.s.": "s.a.s.",
        "sas": "s.a.s.",
        "s.a.s.u.": "s.a.s.u.",
        "sasu": "s.a.s.u.",
        "s.a.r.l.": "s.a r.l.",
        "s.à r.l.": "s.a r.l.",
        "s.à.r.l.": "s.a r.l.",
        "sarl": "s.a r.l.",
        "e.u.r.l.": "e.u.r.l.",
        "eurl": "e.u.r.l.",
        "s.n.c.": "s.n.c.",
        "snc": "s.n.c.",
        "s.p.a.": "s.p.a.",
        "spa": "s.p.a.",
        "s.r.l.": "s.r.l.",
        "srl": "s.r.l.",
        "s.r.l.s.": "s.r.l.s.",
        "srls": "s.r.l.s.",
        "s.c.a r.l.": "s.c.a r.l.",
        "s.l.": "s.l.",
        "sl": "s.l.",
        "s.l.u.": "s.l.u.",
        "slu": "s.l.u.",
        "s.a.u.": "s.a.u.",
        "sau": "s.a.u.",
        "s.l.l.": "s.l.l.",
        "s.coop": "s.coop.",
        "s.coop.": "s.coop.",
        "s.a. de c.v.": "s.a. de c.v.",
        "s.a.p.i. de c.v.": "s.a.p.i. de c.v.",
        "s.a. p.i. de c.v.": "s.a.p.i. de c.v.",
        "s.a.b. de c.v.": "s.a.b. de c.v.",
        "s. de r.l. de c.v.": "s. de r.l. de c.v.",
        "s. de r. l. de c. v.": "s. de r.l. de c.v.",
        "s. de r.l.": "s. de r.l.",
        "b.v.": "b.v.",
        "bv": "b.v.",
        "n.v.": "n.v.",
        "nv": "n.v.",
        "v.o.f.": "v.o.f.",
        "c.v.": "c.v.",
        "cv": "c.v.",
        "bvba": "b.v.b.a.",
        "b.v.b.a.": "b.v.b.a.",
        "sprl": "s.p.r.l.",
        "s.p.r.l.": "s.p.r.l.",
        "sp. z o.o.": "sp. z o.o.",
        "sp. k.": "sp. k.",
        "sp. j.": "sp. j.",
        "s.r.o.": "s.r.o.",
        "k.s.": "k.s.",
        "a.s.": "a.s.",
        "d.o.o.": "d.o.o.",
        "doo": "d.o.o.",
        "д.о.о.": "d.o.o.",
        "доо": "d.o.o.",
        "j.d.o.o": "d.o.o.",
        "kft": "kft",
        "kft.": "kft",
        "zrt": "zrt",
        "zrt.": "zrt",
        "nyrt": "nyrt",
        "nyrt.": "nyrt",
        "ab": "ab",
        "ab (publ)": "ab (publ)",
        "aps": "aps",
        "a/s": "a/s",
        "oy": "oy",
        "oyj": "oyj",
        "asa": "asa",
        "ehf": "ehf",
        "ehf.": "ehf",
        "ou": "ou",
        "oü": "ou",
        "sia": "sia",
        "uab": "uab",
        "plc": "plc",
        "ltd": "ltd.",
        "ltd.": "ltd.",
        "inc": "inc.",
        "inc.": "inc.",
        "corp": "corp.",
        "corp.": "corp.",
        "llc": "llc",
        "pllc": "pllc",
        "llp": "llp",
        "lp": "lp",
        "dac": "dac",
        "clg": "clg",
        "ulc": "ulc",
        "pulc": "ulc",
        "ltda": "ltda",
        "ltda.": "ltda",
        "pty. ltd.": "pty. ltd.",
        "pvt. ltd.": "pvt. ltd.",
        "pte. ltd.": "pte. ltd.",
        "sdn. bhd.": "sdn. bhd.",
        "bhd": "bhd",
        "co.": "co.",
        "co., ltd.": "co., ltd.",
        "ooo": "ooo",
        "ооо": "ooo",
        "ao": "ao",
        "ао": "ao",
        "zao": "zao",
        "зао": "zao",
        "oao": "oao",
        "оао": "oao",
        "pao": "pao",
        "пао": "pao",
        "тов": "tov",
        "kabushiki kaisha": "kabushiki kaisha",
        "godo kaisha": "godo kaisha",
        "yugen kaisha": "yugen kaisha",
        "chusik hoesa": "chusik hoesa",
        "yuhan hoesa": "yuhan hoesa",
        "k.k.": "k.k.",
    }
    if c in mapping:
        return mapping[c]
    if "gesellschaft mit beschr" in p:
        return "ggmbh" if "gemeinnuetzig" in p or "gemeinnutzig" in p else "gmbh"
    if "kommanditgesellschaft auf aktien" in p:
        return "kgaa"
    if "kommanditgesellschaft" in p:
        return "kg"
    if "aktiengesellschaft" in p:
        return "ag"
    if "offene handelsgesellschaft" in p:
        return "ohg"
    if "partnerschaftsgesellschaft mit beschr" in p:
        return "partg mbb"
    if "partnerschaftsgesellschaft" in p:
        return "partg"
    if "unternehmergesellschaft" in p:
        return "ug (haftungsbeschraenkt)"
    if "societa a garanzia limitata" in p:
        return "sagl"
    if "societe a responsabilite limitee" in p:
        return "s.a r.l."
    if "societe par actions simplifiee unipersonnelle" in p:
        return "s.a.s.u."
    if "societe par actions simplifiee" in p:
        return "s.a.s."
    if "societe anonyme" in p:
        return "s.a."
    if "societa per azioni" in p:
        return "s.p.a."
    if "societa a responsabilita limitata semplificata" in p:
        return "s.r.l.s."
    if "societa a responsabilita limitata" in p:
        return "s.r.l."
    if "sociedad limitada unipersonal" in p:
        return "s.l.u."
    if "sociedad anonima de capital variable" in p:
        return "s.a. de c.v."
    if "sociedad de responsabilidad limitada" in p:
        return "s. de r.l."
    if "sociedad limitada" in p:
        return "s.l."
    if "sociedad anonima" in p:
        return "s.a."
    if "besloten vennootschap" in p:
        return "b.v."
    if "naamloze vennootschap" in p:
        return "n.v."
    if "vennootschap onder firma" in p:
        return "v.o.f."
    if "spolka z ograniczona" in p:
        return "sp. z o.o."
    if "spolka akcyjna" in p:
        return "s.a."
    if "spolecnost s rucenim omezenym" in p or "spolocnost s rucenim obmedzenym" in p:
        return "s.r.o."
    if "komanditni spolecnost" in p:
        return "k.s."
    if "drustvo s ogranicenom" in p or "druzba z omejeno" in p or "друштво са ограниченом" in p:
        return "d.o.o."
    if "designated activity company" in p:
        return "dac"
    if "limited by guarantee" in p:
        return "clg"
    if "unlimited company" in p:
        return "ulc"
    if "public limited company" in p:
        return "plc"
    if "private limited company" in p:
        return "ltd."
    if "limited liability partnership" in p:
        return "llp"
    if "professional limited liability company" in p:
        return "pllc"
    if "limited liability company" in p:
        return "llc"
    if "limited partnership" in p:
        return "lp"
    if "benefit corporation" in p:
        return "corp."
    if "aktiebolag" in p:
        return "ab"
    if "anpartsselskab" in p:
        return "aps"
    if "kommanditselskab" in p:
        return "k/s"
    if "aktieselskab" in p or "aksjeselskap" in p:
        return "a/s"
    if "osakeyhtio" in p:
        return "oy"
    if "общество с ограниченной ответственностью" in p:
        return "ooo"
    if "акционерное общество" in p:
        return "ao"
    if "товариство з обмеженою відповідальністю" in p:
        return "tov"
    if "شركة مساهمة" in p:
        return "s.a."
    if "شركة ذات مسؤولية محدودة" in p or "شركه ذات مسؤولية محدودة" in p:
        return "llc"
    if c and len(c) <= 24:
        return c
    return kind


COMMERCIAL_FULLNAME_MARKER_RE = re.compile(
    r"(?:"
    r"\b(?:gesellschaft\s+mit\s+beschr[a-z]*|kommanditgesellschaft|aktiengesellschaft|offene\s+handelsgesellschaft|"
    r"partnerschaftsgesellschaft|unternehmergesellschaft|eingetragener\s+kaufmann|eingetragene\s+genossenschaft|"
    r"societe\s+(?:anonyme|a\s+responsabilite|par\s+actions|en\s+nom\s+collectif|en\s+commandite|cooperative)|"
    r"societa\s+(?:per\s+azioni|a\s+responsabilita|a\s+garanzia\s+limitata|in\s+accomandita|in\s+nome\s+collettivo|cooperativa)|"
    r"sociedad\s+(?:anonima|limitada|de\s+responsabilidad|cooperativa|en\s+comandita|colectiva|por\s+acciones)|"
    r"sociedade\s+(?:anonima|por\s+quotas|em\s+comandita|limitada|unipessoal)|"
    r"besloten\s+vennootschap|naamloze\s+vennootschap|vennootschap\s+onder\s+firma|commanditaire\s+vennootschap|"
    r"spolka\s+(?:z\s+ograniczona|akcyjna|komandytowa|jawna|partnerska|cywilna)|"
    r"spolecnost\s+s\s+rucenim\s+omezenym|akciova\s+spolecnost|komanditni\s+spolecnost|verejna\s+obchodni\s+spolecnost|"
    r"spolocnost\s+s\s+rucenim\s+obmedzenym|"
    r"drustvo\s+s\s+ogranicenom\s+odgovornoscu|druzba\s+z\s+omejeno\s+odgovornostjo|delniska\s+druzba|dionicko\s+drustvo|"
    r"korlatolt\s+felelossegu\s+tarsasag|reszvenytarsasag|beteti\s+tarsasag|"
    r"aktiebolag(?:et)?|handelsbolag|kommanditbolag|aktieselskab|anpartsselskab|kommanditselskab|"
    r"aksjeselskap|allmennaksjeselskap|osakeyhtio|julkinen\s+osakeyhtio|kommandiittiyhtio|"
    r"anonim\s+sirketi|limited\s+sirketi|sabiedriba\s+ar\s+ierobezotu\s+atbildibu|uzdaroji\s+akcine\s+bendrove|osauhing|aktsiaselts|"
    r"designated\s+activity\s+company|company\s+limited\s+by\s+guarantee|private\s+company\s+limited|"
    r"public\s+limited\s+company|private\s+limited\s+company|private\s+unlimited\s+company|public\s+unlimited\s+company|"
    r"unlimited\s+company|limited\s+liability\s+company|limited\s+liability\s+partnership|limited\s+partnership|"
    r"professional\s+limited\s+liability\s+company|benefit\s+corporation|public\s+benefit\s+corporation|"
    r"proprietary\s+limited|sendirian\s+berhad|societas\s+europaea|societas\s+cooperativa\s+europaea)\b"
    r"|общество\s+с\s+ограниченной\s+ответственностью|акционерное\s+общество|"
    r"товариство\s+з\s+обмеженою\s+відповідальністю|друштво\s+са\s+ограниченом\s+одговорношћу|"
    r"شركة\s+مساهمة|شرك[ةه]\s+ذات\s+مسؤولية\s+محدودة"
    r")",
    re.UNICODE,
)

NONPROFIT_FULLNAME_MARKER_RE = re.compile(
    r"(?:\bgemeinnuetzige\s+(?:gesellschaft\s+mit\s+beschr[a-z]*|gmbh|ug|unternehmergesellschaft|ag)\b)",
    re.UNICODE,
)
NON_COMMERCIAL_FULLNAME_MARKER_RE = re.compile(
    r"(?:\beingetragener\s+verein\b)",
    re.UNICODE,
)


def build_elf_module(elf_csv: Path, out_elf_ts: Path) -> set[str]:
    elf_sha = sha256_file(elf_csv)
    with elf_csv.open(encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))

    suffix_entries: dict[str, tuple[str, str]] = {}
    prefix_entries: dict[str, tuple[str, str]] = {}

    def add_suffix(phrase: str, code: str, kind: str = "commercial", override: bool = False):
        p = " ".join(phrase.strip().split())
        if not p:
            return
        if override or p not in suffix_entries:
            suffix_entries[p] = (code, kind)
        # Only fold umlaut expansions (ae/oe/ue -> a/o/u) for phrases >= 6 chars so short acronyms never collide
        if len(p) >= 6:
            p_asc = norm_ascii(p)
            if p_asc and p_asc != p and (override or p_asc not in suffix_entries):
                suffix_entries[p_asc] = (code, kind)

    def add_prefix(phrase: str, code: str, kind: str = "commercial"):
        p = " ".join(phrase.strip().split())
        if not p:
            return
        if p not in prefix_entries:
            prefix_entries[p] = (code, kind)
        # Do NOT fold short acronyms (e.g. French `gaec` must NEVER fold to `gac`)
        if len(p) >= 6:
            p_asc = norm_ascii(p)
            if p_asc and p_asc != p and p_asc not in prefix_entries:
                prefix_entries[p_asc] = (code, kind)

    # 1. Auto-extract all active multi-word full legal forms from GLEIF ISO 20275 ELF v1.6
    elf_extracted_count = 0
    for r in rows:
        if r["ELF Status ACTV/INAC"] != "ACTV":
            continue
        local_name = (r.get("Entity Legal Form name Local name") or "").strip()
        trans_name = (r.get("Entity Legal Form name Transliterated name (per ISO 01-140-10)") or "").strip()
        abbr_local = (r.get("Abbreviations Local language") or "").strip()
        abbr_trans = (r.get("Abbreviations transliterated") or "").strip()

        first_abbr = ""
        for col_val in (abbr_local, abbr_trans):
            if col_val:
                parts = [p.strip() for p in re.split(r"[;/]", col_val) if p.strip()]
                if parts:
                    first_abbr = parts[0]
                    break

        for name_val in (local_name, trans_name):
            if not name_val:
                continue
            clean_raw = re.sub(r"\s*\([^)]*\)\s*", " ", name_val).strip()
            norm = norm_expanded(clean_raw)
            if not norm or "/" in clean_raw or " or " in f" {norm} ":
                continue
            toks = norm.split()
            if len(toks) > 7 or len(norm) < 4:
                continue
            if re.search(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]", norm):
                continue

            if NONPROFIT_FULLNAME_MARKER_RE.search(norm):
                code = canonicalize_code(first_abbr, norm, "nonprofit_public")
                add_suffix(norm, code, "nonprofit_public")
                elf_extracted_count += 1
            elif NON_COMMERCIAL_FULLNAME_MARKER_RE.search(norm):
                code = canonicalize_code(first_abbr, norm, "non_commercial")
                add_suffix(norm, code, "non_commercial")
                elf_extracted_count += 1
            elif COMMERCIAL_FULLNAME_MARKER_RE.search(norm):
                if "gemeinnuetzig" in norm or "gemeinnutzig" in norm:
                    continue
                code = canonicalize_code(first_abbr, norm, "commercial")
                add_suffix(norm, code, "commercial")
                elf_extracted_count += 1

    # 2. Vetted ISO 20275 abbreviations, compound forms & patent-office variants
    VETTED_SUFFIXES = [
        # German / Austrian / Swiss (incl. nonprofit gGmbH / gUG / e.V.)
        ("gesellschaft mit beschraenkter haftung & co kommanditgesellschaft", "gmbh & co. kg", "commercial"),
        ("gesellschaft mit beschraenkter haftung und co kommanditgesellschaft", "gmbh & co. kg", "commercial"),
        ("gesellschaft mit beschraenkter haftung u co kommanditgesellschaft", "gmbh & co. kg", "commercial"),
        ("ges mit beschraenkter haftung", "gmbh", "commercial"),
        ("ges m b h", "gmbh", "commercial"),
        ("g m b h", "gmbh", "commercial"),
        ("gemeinnuetzige gesellschaft mit beschraenkter haftung", "ggmbh", "nonprofit_public"),
        ("gemeinnuetzige gmbh", "ggmbh", "nonprofit_public"),
        ("gem gmbh", "ggmbh", "nonprofit_public"),
        ("ggmbh", "ggmbh", "nonprofit_public"),
        ("g gmbh", "ggmbh", "nonprofit_public"),
        ("gemeinnuetzige unternehmergesellschaft haftungsbeschraenkt", "gug", "nonprofit_public"),
        ("gemeinnuetzige ug haftungsbeschraenkt", "gug", "nonprofit_public"),
        ("gemeinnuetzige ug", "gug", "nonprofit_public"),
        ("gug haftungsbeschraenkt", "gug", "nonprofit_public"),
        ("gug", "gug", "nonprofit_public"),
        ("gmbh & co kgaa", "gmbh & co. kgaa", "commercial"),
        ("gmbh und co kgaa", "gmbh & co. kgaa", "commercial"),
        ("gmbh u co kgaa", "gmbh & co. kgaa", "commercial"),
        ("gmbh co kgaa", "gmbh & co. kgaa", "commercial"),
        ("gmbh & co ohg", "gmbh & co. ohg", "commercial"),
        ("gmbh und co ohg", "gmbh & co. ohg", "commercial"),
        ("gmbh u co ohg", "gmbh & co. ohg", "commercial"),
        ("gmbh & co kg", "gmbh & co. kg", "commercial"),
        ("gmbh und co kg", "gmbh & co. kg", "commercial"),
        ("gmbh u co kg", "gmbh & co. kg", "commercial"),
        ("gmbh co kg", "gmbh & co. kg", "commercial"),
        ("se & co kgaa", "se & co. kgaa", "commercial"),
        ("se und co kgaa", "se & co. kgaa", "commercial"),
        ("se u co kgaa", "se & co. kgaa", "commercial"),
        ("se & co kg", "se & co. kg", "commercial"),
        ("se und co kg", "se & co. kg", "commercial"),
        ("se u co kg", "se & co. kg", "commercial"),
        ("ag & co kgaa", "ag & co. kgaa", "commercial"),
        ("ag und co kgaa", "ag & co. kgaa", "commercial"),
        ("ag u co kgaa", "ag & co. kgaa", "commercial"),
        ("ag & co kg", "ag & co. kg", "commercial"),
        ("ag und co kg", "ag & co. kg", "commercial"),
        ("ag u co kg", "ag & co. kg", "commercial"),
        ("ag & co ohg", "ag & co. ohg", "commercial"),
        ("ag und co ohg", "ag & co. ohg", "commercial"),
        ("ag u co ohg", "ag & co. ohg", "commercial"),
        ("ug haftungsbeschraenkt & co kg", "gmbh & co. kg", "commercial"),
        ("ug & co kg", "gmbh & co. kg", "commercial"),
        ("unternehmergesellschaft haftungsbeschraenkt", "ug (haftungsbeschraenkt)", "commercial"),
        ("ug haftungsbeschraenkt", "ug (haftungsbeschraenkt)", "commercial"),
        ("ug", "ug", "commercial"),
        ("partg mbb", "partg mbb", "commercial"),
        ("part g mbb", "partg mbb", "commercial"),
        ("partg mb b", "partg mbb", "commercial"),
        ("partg", "partg", "commercial"),
        ("e k", "e.k.", "commercial"),
        ("e kfm", "e.k.", "commercial"),
        ("e kfr", "e.k.", "commercial"),
        ("e g", "eg", "commercial"),
        ("e v", "e.v.", "non_commercial"),
        ("gmbh", "gmbh", "commercial"),
        ("kgaa", "kgaa", "commercial"),
        ("ohg", "ohg", "commercial"),
        ("mbh", "mbh", "commercial"),
        ("ag", "ag", "commercial"),
        ("kg", "kg", "commercial"),
        ("se", "se", "commercial"),
        ("sce", "sce", "commercial"),
        ("sagl", "sagl", "commercial"),
        ("s a g l", "sagl", "commercial"),
        # Mexico & Spain & LatAm
        ("s a p i de c v", "s.a.p.i. de c.v.", "commercial"),
        ("sapi de cv", "s.a.p.i. de c.v.", "commercial"),
        ("sapi de c v", "s.a.p.i. de c.v.", "commercial"),
        ("s a b de c v", "s.a.b. de c.v.", "commercial"),
        ("sab de cv", "s.a.b. de c.v.", "commercial"),
        ("sab de c v", "s.a.b. de c.v.", "commercial"),
        ("s a de c v", "s.a. de c.v.", "commercial"),
        ("sa de cv", "s.a. de c.v.", "commercial"),
        ("sa de c v", "s.a. de c.v.", "commercial"),
        ("s a de cv", "s.a. de c.v.", "commercial"),
        ("s de r l de c v", "s. de r.l. de c.v.", "commercial"),
        ("s de rl de cv", "s. de r.l. de c.v.", "commercial"),
        ("s de rl de c v", "s. de r.l. de c.v.", "commercial"),
        ("s de r l de cv", "s. de r.l. de c.v.", "commercial"),
        ("s de r l", "s. de r.l.", "commercial"),
        ("s de rl", "s. de r.l.", "commercial"),
        ("sociedad anonima unipersonal", "s.a.u.", "commercial"),
        ("sociedad anonima unipersonale", "s.a.u.", "commercial"),
        ("sociedad limitada unipersonal", "s.l.u.", "commercial"),
        ("s l u", "s.l.u.", "commercial"),
        ("s lu", "s.l.u.", "commercial"),
        ("sl u", "s.l.u.", "commercial"),
        ("slu", "s.l.u.", "commercial"),
        ("s a u", "s.a.u.", "commercial"),
        ("sau", "s.a.u.", "commercial"),
        ("s l l", "s.l.l.", "commercial"),
        ("sll", "s.l.l.", "commercial"),
        ("s l n e", "s.l.", "commercial"),
        ("slne", "s.l.", "commercial"),
        ("s coop", "s.coop.", "commercial"),
        ("scoop", "s.coop.", "commercial"),
        ("s l", "s.l.", "commercial"),
        ("sl", "s.l.", "commercial"),
        ("ltda", "ltda", "commercial"),
        ("eireli", "ltda", "commercial"),
        # France / Luxembourg / Belgium (incl. Belgian bilingual SA/NV and LU Ltd. S.a r.l.)
        ("ltd s a r l", "s.a r.l.", "commercial"),
        ("ltd sarl", "s.a r.l.", "commercial"),
        ("limited s a r l", "s.a r.l.", "commercial"),
        ("limited sarl", "s.a r.l.", "commercial"),
        ("s a n v", "n.v.", "commercial"),
        ("sa nv", "n.v.", "commercial"),
        ("s a nv", "n.v.", "commercial"),
        ("sa n v", "n.v.", "commercial"),
        ("n v s a", "n.v.", "commercial"),
        ("nv sa", "n.v.", "commercial"),
        ("s a s u", "s.a.s.u.", "commercial"),
        ("sasu", "s.a.s.u.", "commercial"),
        ("s a r l", "s.a r.l.", "commercial"),
        ("s ar l", "s.a r.l.", "commercial"),
        ("s a rl", "s.a r.l.", "commercial"),
        ("sa r l", "s.a r.l.", "commercial"),
        ("sarl", "s.a r.l.", "commercial"),
        ("s a s", "s.a.s.", "commercial"),
        ("sas", "s.a.s.", "commercial"),
        ("e u r l", "e.u.r.l.", "commercial"),
        ("eurl", "e.u.r.l.", "commercial"),
        ("s n c", "s.n.c.", "commercial"),
        ("snc", "s.n.c.", "commercial"),
        ("s p r l", "s.p.r.l.", "commercial"),
        ("sprl", "s.p.r.l.", "commercial"),
        ("b v b a", "b.v.b.a.", "commercial"),
        ("bvba", "b.v.b.a.", "commercial"),
        ("s c a r l", "s.c.a r.l.", "commercial"),
        ("scarl", "s.c.a r.l.", "commercial"),
        ("s a", "s.a.", "commercial"),
        ("sa", "s.a.", "commercial"),
        # Italy
        ("societa a responsabilita limitata unipersonale", "s.r.l.", "commercial"),
        ("societa per azioni unipersonale", "s.p.a.", "commercial"),
        ("societa cooperativa a r l", "s.c.a r.l.", "commercial"),
        ("soc coop a r l", "s.coop.", "commercial"),
        ("soc coop", "s.coop.", "commercial"),
        ("soc cooperativa", "s.coop.", "commercial"),
        ("s r l s", "s.r.l.s.", "commercial"),
        ("srls", "s.r.l.s.", "commercial"),
        ("s r l unipersonale", "s.r.l.", "commercial"),
        ("s p a unipersonale", "s.p.a.", "commercial"),
        ("s r l", "s.r.l.", "commercial"),
        ("srl", "s.r.l.", "commercial"),
        ("s p a", "s.p.a.", "commercial"),
        ("spa", "s.p.a.", "commercial"),
        ("s a p a", "s.a.p.a.", "commercial"),
        ("sapa", "s.a.p.a.", "commercial"),
        # Netherlands
        ("b v", "b.v.", "commercial"),
        ("bv", "b.v.", "commercial"),
        ("n v", "n.v.", "commercial"),
        ("nv", "n.v.", "commercial"),
        ("v o f", "v.o.f.", "commercial"),
        ("vof", "v.o.f.", "commercial"),
        ("c v", "c.v.", "commercial"),
        # Poland / CEE / Balkans
        ("spolka z ograniczona odpowiedzialnoscia sp k", "sp. z o.o.", "commercial"),
        ("sp z o o sp k", "sp. z o.o.", "commercial"),
        ("sp z o o", "sp. z o.o.", "commercial"),
        ("sp zoo", "sp. z o.o.", "commercial"),
        ("sp k", "sp. k.", "commercial"),
        ("sp j", "sp. j.", "commercial"),
        ("spol s r o", "s.r.o.", "commercial"),
        ("s r o", "s.r.o.", "commercial"),
        ("sro", "s.r.o.", "commercial"),
        ("k s", "k.s.", "commercial"),
        ("v o s", "v.o.s.", "commercial"),
        ("d o o", "d.o.o.", "commercial"),
        ("doo", "d.o.o.", "commercial"),
        ("j d o o", "d.o.o.", "commercial"),
        ("jdoo", "d.o.o.", "commercial"),
        ("kft", "kft", "commercial"),
        ("zrt", "zrt", "commercial"),
        ("nyrt", "nyrt", "commercial"),
        ("eood", "eood", "commercial"),
        ("ood", "ood", "commercial"),
        ("ehf", "ehf", "commercial"),
        ("sia", "sia", "commercial"),
        ("uab", "uab", "commercial"),
        ("besloten vennootschap met beperkte aansprakelijkheid", "b.v.", "commercial"),
        ("company limited by guarantee", "clg", "commercial"),
        ("aktiebolaget", "ab", "commercial"),
        ("aktiebolag", "ab", "commercial"),
        ("kommanditselskab", "k/s", "commercial"),
        # UK / US / IE / CA / AU / SG / MY / IN
        ("co limited by guarantee", "clg", "commercial"),
        ("limited by guarantee", "clg", "commercial"),
        ("company limited", "co., ltd.", "commercial"),
        ("co ltd", "co., ltd.", "commercial"),
        ("co lid", "co., ltd.", "commercial"),
        ("co limited", "co., ltd.", "commercial"),
        ("pty ltd", "pty. ltd.", "commercial"),
        ("pty limited", "pty. ltd.", "commercial"),
        ("pvt ltd", "pvt. ltd.", "commercial"),
        ("pvt limited", "pvt. ltd.", "commercial"),
        ("pte ltd", "pte. ltd.", "commercial"),
        ("pte limited", "pte. ltd.", "commercial"),
        ("sdn bhd", "sdn. bhd.", "commercial"),
        ("bhd", "bhd", "commercial"),
        ("p l l c", "pllc", "commercial"),
        ("pllc", "pllc", "commercial"),
        ("l l c", "llc", "commercial"),
        ("l lc", "llc", "commercial"),
        ("ll c", "llc", "commercial"),
        ("llc", "llc", "commercial"),
        ("l l p", "llp", "commercial"),
        ("llp", "llp", "commercial"),
        ("l p", "lp", "commercial"),
        ("p l c", "plc", "commercial"),
        ("plc", "plc", "commercial"),
        ("d a c", "dac", "commercial"),
        ("dac", "dac", "commercial"),
        ("c l g", "clg", "commercial"),
        ("clg", "clg", "commercial"),
        ("u l c", "ulc", "commercial"),
        ("ulc", "ulc", "commercial"),
        ("pulc", "ulc", "commercial"),
        ("incorporated", "inc.", "commercial"),
        ("corporation", "corp.", "commercial"),
        ("limited", "ltd.", "commercial"),
        ("company", "co.", "commercial"),
        ("inc", "inc.", "commercial"),
        ("corp", "corp.", "commercial"),
        ("ltd", "ltd.", "commercial"),
        ("co", "co.", "commercial"),
        # Nordic
        ("ab publ", "ab (publ)", "commercial"),
        ("publ ab", "ab (publ)", "commercial"),
        ("publ", "ab (publ)", "commercial"),
        ("ab", "ab", "commercial"),
        ("aps", "aps", "commercial"),
        ("a s", "a/s", "commercial"),
        ("oyj", "oyj", "commercial"),
        ("oy", "oy", "commercial"),
        ("asa", "asa", "commercial"),
        # Romanized JP / KR
        ("kabushiki kaisha", "kabushiki kaisha", "commercial"),
        ("kabushikigaisha", "kabushiki kaisha", "commercial"),
        ("godo kaisha", "godo kaisha", "commercial"),
        ("godokaisha", "godo kaisha", "commercial"),
        ("yugen kaisha", "yugen kaisha", "commercial"),
        ("yugengaisha", "yugen kaisha", "commercial"),
        ("chusik hoesa", "chusik hoesa", "commercial"),
        ("jusikhoesa", "chusik hoesa", "commercial"),
        ("k k", "k.k.", "commercial"),
        ("kk", "k.k.", "commercial"),
        # Turkish
        ("ltd sti", "ltd.", "commercial"),
        ("a s", "a/s", "commercial"),
        # 3. Cross-script transliterations: Korean (KIPO)
        ("게엠베하 운트 코 카게아아", "gmbh & co. kgaa", "commercial"),
        ("게엠베하 앤드 코 카게아아", "gmbh & co. kgaa", "commercial"),
        ("게엠베하 운트 코 카게", "gmbh & co. kg", "commercial"),
        ("게엠베하 앤드 코 카게", "gmbh & co. kg", "commercial"),
        ("게엠베하 운트 코 오하게", "gmbh & co. ohg", "commercial"),
        ("아게 운트 코 카게아아", "ag & co. kgaa", "commercial"),
        ("아게 앤드 코 카게아아", "ag & co. kgaa", "commercial"),
        ("아게 운트 코 카게", "ag & co. kg", "commercial"),
        ("아게 앤드 코 카게", "ag & co. kg", "commercial"),
        ("에스이 운트 코 카게아아", "se & co. kgaa", "commercial"),
        ("에스이 운트 코 카게", "se & co. kg", "commercial"),
        ("씨오 엘티디", "co., ltd.", "commercial"),
        ("코 엘티디", "co., ltd.", "commercial"),
        ("컴퍼니 리미티드", "co., ltd.", "commercial"),
        ("컴파니 리미티드", "co., ltd.", "commercial"),
        ("컴패니 리미티드", "co., ltd.", "commercial"),
        ("컴퍼니 엘티디", "co., ltd.", "commercial"),
        ("컴파니 엘티디", "co., ltd.", "commercial"),
        ("컴패니 엘티디", "co., ltd.", "commercial"),
        ("피티와이 엘티디", "pty. ltd.", "commercial"),
        ("피티와이 리미티드", "pty. ltd.", "commercial"),
        ("피티이 엘티디", "pte. ltd.", "commercial"),
        ("피티이 리미티드", "pte. ltd.", "commercial"),
        ("피브이티 엘티디", "pvt. ltd.", "commercial"),
        ("피브이티 리미티드", "pvt. ltd.", "commercial"),
        ("인코포레이티드", "inc.", "commercial"),
        ("인코퍼레이티드", "inc.", "commercial"),
        ("인코포레이팃", "inc.", "commercial"),
        ("인코포레이트", "inc.", "commercial"),
        ("아이엔씨", "inc.", "commercial"),
        ("게엠베하", "gmbh", "commercial"),
        ("게게엠베하", "ggmbh", "nonprofit_public"),
        ("코포레이션", "corp.", "commercial"),
        ("코퍼레이션", "corp.", "commercial"),
        ("코프", "corp.", "commercial"),
        ("리미티드", "ltd.", "commercial"),
        ("엘티디", "ltd.", "commercial"),
        ("엘엘씨", "llc", "commercial"),
        ("엘엘피", "llp", "commercial"),
        ("피엘씨", "plc", "commercial"),
        ("유엘씨", "ulc", "commercial"),
        ("씨엘지", "clg", "commercial"),
        ("디에이씨", "dac", "commercial"),
        ("에스에이알엘", "s.a r.l.", "commercial"),
        ("에스에이에스유", "s.a.s.u.", "commercial"),
        ("에스에이에스", "s.a.s.", "commercial"),
        ("에스피에이", "s.p.a.", "commercial"),
        ("에스알엘", "s.r.l.", "commercial"),
        ("에스엘유", "s.l.u.", "commercial"),
        ("에스엘", "s.l.", "commercial"),
        ("에스에이", "s.a.", "commercial"),
        ("에스알오", "s.r.o.", "commercial"),
        ("비브이", "b.v.", "commercial"),
        ("엔브이", "n.v.", "commercial"),
        ("아게", "ag", "commercial"),
        ("카게아아", "kgaa", "commercial"),
        ("카게", "kg", "commercial"),
        ("오하게", "ohg", "commercial"),
        ("에이비", "ab", "commercial"),
        ("에이피에스", "aps", "commercial"),
        ("오와이제이", "oyj", "commercial"),
        ("오와이", "oy", "commercial"),
        ("사글", "sagl", "commercial"),
        ("에 베", "e.v.", "non_commercial"),
        ("에베", "e.v.", "non_commercial"),
        ("가부시키가이샤", "kabushiki kaisha", "commercial"),
        ("가부시키카이샤", "kabushiki kaisha", "commercial"),
        ("유겐가이샤", "yugen kaisha", "commercial"),
        ("고도가이샤", "godo kaisha", "commercial"),
        ("주식회사", "chusik hoesa", "commercial"),
        ("유한회사", "yuhan hoesa", "commercial"),
        ("유한책임회사", "yuhan hoesa", "commercial"),
        ("합자회사", "chusik hoesa", "commercial"),
        ("합명회사", "chusik hoesa", "commercial"),
        # 4. Cross-script transliterations: Japanese Katakana (JPO)
        ("ゲーエムベーハー ウント コー カーゲーアーアー", "gmbh & co. kgaa", "commercial"),
        ("ゲーエムベーハー ウント コ カーゲーアーアー", "gmbh & co. kgaa", "commercial"),
        ("ゲーエムベーハー ウント コー カーゲー", "gmbh & co. kg", "commercial"),
        ("ゲーエムベーハー ウント コ カーゲー", "gmbh & co. kg", "commercial"),
        ("アーゲー ウント コー カーゲーアーアー", "ag & co. kgaa", "commercial"),
        ("アーゲー ウント コー カーゲー", "ag & co. kg", "commercial"),
        ("ゲゼルシャフト ミット ベシュレンクテル ハフツング", "gmbh", "commercial"),
        ("カンパニー リミテッド", "co., ltd.", "commercial"),
        ("コーポレーション", "corp.", "commercial"),
        ("インコーポレイテッド", "inc.", "commercial"),
        ("インコーポレーテッド", "inc.", "commercial"),
        ("インコーポレイテツド", "inc.", "commercial"),
        ("インコーポレーテツド", "inc.", "commercial"),
        ("リミテッド", "ltd.", "commercial"),
        ("リミテツド", "ltd.", "commercial"),
        ("インク", "inc.", "commercial"),
        ("ゲーエムベーハー", "gmbh", "commercial"),
        ("エルエルシー", "llc", "commercial"),
        ("エルエルピー", "llp", "commercial"),
        ("ピーエルシー", "plc", "commercial"),
        ("ユーエルシー", "ulc", "commercial"),
        ("ディーエーシー", "dac", "commercial"),
        ("エス アー エール エル", "s.a r.l.", "commercial"),
        ("エスアーエールエル", "s.a r.l.", "commercial"),
        ("エス アー エス", "s.a.s.", "commercial"),
        ("エスアーエス", "s.a.s.", "commercial"),
        ("エス ペー アー", "s.p.a.", "commercial"),
        ("エスペーアー", "s.p.a.", "commercial"),
        ("エスピーエー", "s.p.a.", "commercial"),
        ("エス エール エル", "s.r.l.", "commercial"),
        ("エスアールエル", "s.r.l.", "commercial"),
        ("エス アー", "s.a.", "commercial"),
        ("エスアー", "s.a.", "commercial"),
        ("ビー ブイ", "b.v.", "commercial"),
        ("ビー ヴイ", "b.v.", "commercial"),
        ("ビーブイ", "b.v.", "commercial"),
        ("ビーヴイ", "b.v.", "commercial"),
        ("ベー ヴェー", "b.v.", "commercial"),
        ("ベーヴェー", "b.v.", "commercial"),
        ("エヌ ブイ", "n.v.", "commercial"),
        ("エヌ ヴイ", "n.v.", "commercial"),
        ("エヌブイ", "n.v.", "commercial"),
        ("エヌヴイ", "n.v.", "commercial"),
        ("アー ベー", "ab", "commercial"),
        ("アーベー", "ab", "commercial"),
        ("エービー", "ab", "commercial"),
        ("アー ゲー", "ag", "commercial"),
        ("アーゲー", "ag", "commercial"),
        ("エーゲー", "ag", "commercial"),
        ("カーゲーアーアー", "kgaa", "commercial"),
        ("カーゲー", "kg", "commercial"),
        ("アー エス", "a/s", "commercial"),
        ("アーエス", "a/s", "commercial"),
        ("オー ワイ", "oy", "commercial"),
        ("オーワイ", "oy", "commercial"),
        ("エー ファウ", "e.v.", "non_commercial"),
        ("エーファウ", "e.v.", "non_commercial"),
        # 5. Cross-script transliterations & native forms: Cyrillic (RU/BY/UA/RS/BG)
        ("гмбх и ко кгаа", "gmbh & co. kgaa", "commercial"),
        ("гмбх унд ко кгаа", "gmbh & co. kgaa", "commercial"),
        ("гмбх и ко кг", "gmbh & co. kg", "commercial"),
        ("гмбх унд ко кг", "gmbh & co. kg", "commercial"),
        ("компани лимитед", "co., ltd.", "commercial"),
        ("ко лтд", "co., ltd.", "commercial"),
        ("инкорпорейтед", "inc.", "commercial"),
        ("инкорпорейтид", "inc.", "commercial"),
        ("инк", "inc.", "commercial"),
        ("корпорейшн", "corp.", "commercial"),
        ("корпорейшен", "corp.", "commercial"),
        ("корп", "corp.", "commercial"),
        ("лимитед", "ltd.", "commercial"),
        ("лтд", "ltd.", "commercial"),
        ("гмбх", "gmbh", "commercial"),
        ("кгаа", "kgaa", "commercial"),
        ("ллс", "llc", "commercial"),
        ("ллц", "llc", "commercial"),
        ("ллп", "llp", "commercial"),
        ("плс", "plc", "commercial"),
        ("плц", "plc", "commercial"),
        ("юлс", "ulc", "commercial"),
        ("юлц", "ulc", "commercial"),
        ("с а р л", "s.a r.l.", "commercial"),
        ("сарл", "s.a r.l.", "commercial"),
        ("с а с у", "s.a.s.u.", "commercial"),
        ("сасу", "s.a.s.u.", "commercial"),
        ("с а с", "s.a.s.", "commercial"),
        ("сас", "s.a.s.", "commercial"),
        ("с п а", "s.p.a.", "commercial"),
        ("спа", "s.p.a.", "commercial"),
        ("с р л", "s.r.l.", "commercial"),
        ("срл", "s.r.l.", "commercial"),
        ("с а", "s.a.", "commercial"),
        ("б в", "b.v.", "commercial"),
        ("н в", "n.v.", "commercial"),
        ("аг", "ag", "commercial"),
        ("аб", "ab", "commercial"),
        ("ойй", "oyj", "commercial"),
        ("ой", "oy", "commercial"),
        ("апс", "aps", "commercial"),
        ("кабусики кайся", "kabushiki kaisha", "commercial"),
        ("кабушики кайша", "kabushiki kaisha", "commercial"),
        ("к к", "k.k.", "commercial"),
        ("ооо", "ooo", "commercial"),
        ("оао", "oao", "commercial"),
        ("зао", "zao", "commercial"),
        ("пао", "pao", "commercial"),
        ("нао", "ao", "commercial"),
        ("ао", "ao", "commercial"),
        ("тов", "tov", "commercial"),
        ("прат", "ao", "commercial"),
        ("пат", "ao", "commercial"),
        ("д о о", "d.o.o.", "commercial"),
        ("доо", "d.o.o.", "commercial"),
        ("еоод", "eood", "commercial"),
        ("оод", "ood", "commercial"),
        # 6. Cross-script transliterations & native forms: Arabic (SA/AE/EG/GCC)
        ("شركة ذات مسؤولية محدودة", "llc", "commercial"),
        ("شركه ذات مسؤوليه محدوده", "llc", "commercial"),
        ("شركه ذات مسؤولية محدودة", "llc", "commercial"),
        ("شركة مساهمة عامة", "s.a.", "commercial"),
        ("شركة مساهمة خاصة", "s.a.", "commercial"),
        ("شركة مساهمة مقفلة", "s.a.", "commercial"),
        ("شركة مساهمة", "s.a.", "commercial"),
        ("ذ م م", "llc", "commercial"),
        ("ش م م", "llc", "commercial"),
        ("ش م ع", "s.a.", "commercial"),
        ("ش م خ", "s.a.", "commercial"),
        ("المحدودة", "ltd.", "commercial"),
        ("المحدوده", "ltd.", "commercial"),
        ("إنكوربوريتد", "inc.", "commercial"),
        ("انكوربوريتد", "inc.", "commercial"),
        ("إنك", "inc.", "commercial"),
        ("انك", "inc.", "commercial"),
        ("كوربوريشن", "corp.", "commercial"),
        ("كوربورشن", "corp.", "commercial"),
        ("كورب", "corp.", "commercial"),
        ("ليميتد", "ltd.", "commercial"),
        ("ليمتد", "ltd.", "commercial"),
        ("إل تي دي", "ltd.", "commercial"),
        ("ال تي دي", "ltd.", "commercial"),
        ("إل إل سي", "llc", "commercial"),
        ("ال ال سي", "llc", "commercial"),
        ("بي إل سي", "plc", "commercial"),
        ("بي ال سي", "plc", "commercial"),
        ("جي إم بي إتش", "gmbh", "commercial"),
        ("جي ام بي اتش", "gmbh", "commercial"),
        ("إيه جي", "ag", "commercial"),
        ("ايه جي", "ag", "commercial"),
        ("إس إيه آر إل", "s.a r.l.", "commercial"),
        ("اس ايه ار ال", "s.a r.l.", "commercial"),
        ("إس إيه إس", "s.a.s.", "commercial"),
        ("اس ايه اس", "s.a.s.", "commercial"),
        ("إس إيه", "s.a.", "commercial"),
        ("اس ايه", "s.a.", "commercial"),
        ("بي في", "b.v.", "commercial"),
        ("إن في", "n.v.", "commercial"),
        ("ان في", "n.v.", "commercial"),
    ]
    for phrase, code, kind in VETTED_SUFFIXES:
        add_suffix(phrase, code, kind, override=True)

    VETTED_PREFIXES = [
        ("aktiebolaget", "ab", "commercial"),
        ("ab", "ab", "commercial"),
        ("oy", "oy", "commercial"),
        ("oyj", "oyj", "commercial"),
        ("sasu", "s.a.s.u.", "commercial"),
        ("sas", "s.a.s.", "commercial"),
        ("sarl", "s.a r.l.", "commercial"),
        ("eurl", "e.u.r.l.", "commercial"),
        ("selarl", "s.a r.l.", "commercial"),
        ("selas", "s.a.s.", "commercial"),
        ("selasu", "s.a.s.u.", "commercial"),
        ("selafa", "s.a.", "commercial"),
        ("earl", "s.a r.l.", "commercial"),
        ("gaec", "commercial", "commercial"),
        ("kabushiki kaisha", "kabushiki kaisha", "commercial"),
        ("kabushikigaisha", "kabushiki kaisha", "commercial"),
        ("godo kaisha", "godo kaisha", "commercial"),
        ("yugen kaisha", "yugen kaisha", "commercial"),
        ("chusik hoesa", "chusik hoesa", "commercial"),
        ("jusikhoesa", "chusik hoesa", "commercial"),
        ("가부시키가이샤", "kabushiki kaisha", "commercial"),
        ("가부시키카이샤", "kabushiki kaisha", "commercial"),
        ("유겐가이샤", "yugen kaisha", "commercial"),
        ("고도가이샤", "godo kaisha", "commercial"),
        ("주식회사", "chusik hoesa", "commercial"),
        ("유한회사", "yuhan hoesa", "commercial"),
        ("유한책임회사", "yuhan hoesa", "commercial"),
        ("ооо", "ooo", "commercial"),
        ("оао", "oao", "commercial"),
        ("зао", "zao", "commercial"),
        ("пао", "pao", "commercial"),
        ("ао", "ao", "commercial"),
        ("тов", "tov", "commercial"),
    ]
    for phrase, code, kind in VETTED_PREFIXES:
        add_prefix(phrase, code, kind)

    assert "gac" not in prefix_entries, "M1 guard: `gac` must never be emitted as a prefix"

    cjk_suffix_entries = [
        ("股份有限公司", "co., ltd.", "commercial"),
        ("有限責任公司", "co., ltd.", "commercial"),
        ("有限责任公司", "co., ltd.", "commercial"),
        ("特定非営利活動法人", "npo", "nonprofit_public"),
        ("公益社団法人", "public_assoc", "nonprofit_public"),
        ("公益財団法人", "public_found", "nonprofit_public"),
        ("一般社団法人", "general_assoc", "non_commercial"),
        ("一般財団法人", "general_found", "non_commercial"),
        ("社会福祉法人", "social_welfare", "nonprofit_public"),
        ("公益社團法人", "public_assoc", "nonprofit_public"),
        ("財團法人", "foundation_jp_tw", "non_commercial"),
        ("财团法人", "foundation_jp_tw", "non_commercial"),
        ("社團法人", "assoc_tw", "non_commercial"),
        ("社团法人", "assoc_tw", "non_commercial"),
        ("企業有限公司", "co., ltd.", "commercial"),
        ("企业有限公司", "co., ltd.", "commercial"),
        ("株式会社", "kabushiki kaisha", "commercial"),
        ("株式會社", "kabushiki kaisha", "commercial"),
        ("有限会社", "yugen kaisha", "commercial"),
        ("有限會社", "yugen kaisha", "commercial"),
        ("合同会社", "godo kaisha", "commercial"),
        ("合資会社", "goshi kaisha", "commercial"),
        ("合名会社", "gomei kaisha", "commercial"),
        ("相互会社", "mutual_co", "commercial"),
        ("医療法人", "medical_corp", "non_commercial"),
        ("有限公司", "co., ltd.", "commercial"),
        ("兩合公司", "co., ltd.", "commercial"),
        ("两合公司", "co., ltd.", "commercial"),
        ("無限公司", "co., ltd.", "commercial"),
        ("无限公司", "co., ltd.", "commercial"),
        ("股份公司", "co., ltd.", "commercial"),
        ("주식회사", "chusik hoesa", "commercial"),
        ("유한책임회사", "yuhan hoesa", "commercial"),
        ("유한회사", "yuhan hoesa", "commercial"),
        ("합자회사", "chusik hoesa", "commercial"),
        ("합명회사", "chusik hoesa", "commercial"),
        ("公司", "co.", "commercial"),
    ]
    cjk_prefix_entries = [
        ("特定非営利活動法人", "npo", "nonprofit_public"),
        ("公益社団法人", "public_assoc", "nonprofit_public"),
        ("公益財団法人", "public_found", "nonprofit_public"),
        ("一般社団法人", "general_assoc", "non_commercial"),
        ("一般財団法人", "general_found", "non_commercial"),
        ("社会福祉法人", "social_welfare", "nonprofit_public"),
        ("公益社團法人", "public_assoc", "nonprofit_public"),
        ("財團法人", "foundation_jp_tw", "non_commercial"),
        ("财团法人", "foundation_jp_tw", "non_commercial"),
        ("社團法人", "assoc_tw", "non_commercial"),
        ("社团法人", "assoc_tw", "non_commercial"),
        ("医療法人", "medical_corp", "non_commercial"),
        ("株式会社", "kabushiki kaisha", "commercial"),
        ("株式會社", "kabushiki kaisha", "commercial"),
        ("有限会社", "yugen kaisha", "commercial"),
        ("有限會社", "yugen kaisha", "commercial"),
        ("合同会社", "godo kaisha", "commercial"),
        ("合資会社", "goshi kaisha", "commercial"),
        ("合名会社", "gomei kaisha", "commercial"),
        ("주식회사", "chusik hoesa", "commercial"),
        ("유한책임회사", "yuhan hoesa", "commercial"),
        ("유한회사", "yuhan hoesa", "commercial"),
    ]

    all_entries = (
        list(suffix_entries.values())
        + list(prefix_entries.values())
        + [(c, k) for _, c, k in cjk_suffix_entries + cjk_prefix_entries]
    )
    commercial_codes = sorted({c for c, k in all_entries if k == "commercial"})
    nonprofit_codes = sorted({c for c, k in all_entries if k == "nonprofit_public"})
    non_commercial_codes = sorted({c for c, k in all_entries if k == "non_commercial"})

    # S7 invariant: commercial, nonprofit_public, and non_commercial code sets must be pairwise disjoint
    assert not (set(commercial_codes) & set(non_commercial_codes)), (
        f"S7 overlap commercial vs non_commercial: {set(commercial_codes) & set(non_commercial_codes)}"
    )
    assert not (set(commercial_codes) & set(nonprofit_codes)), (
        f"S7 overlap commercial vs nonprofit_public: {set(commercial_codes) & set(nonprofit_codes)}"
    )

    max_suffix_toks = max(len(p.split()) for p in suffix_entries)
    max_prefix_toks = max(len(p.split()) for p in prefix_entries)

    ts_lines = [
        "/**",
        " * Generated legal-form normalization tables derived from:",
        " *   - Source: GLEIF ISO 20275 Entity Legal Forms (ELF) Code List v1.6 (2026-02-19)",
        f" *   - Source SHA-256: {elf_sha}",
        " *   - License: CC0 1.0 Universal (Public Domain Dedication)",
        " *   - Supplemented with systematic cross-script foreign legal-form transliterations",
        " *     (Korean KIPO, Japanese Katakana JPO, Cyrillic, Arabic, Traditional/Simplified CJK).",
        " *   - Regenerate: python3 apps/api/scripts/patents/generate_lexicons.py --external-dir <dir>",
        " *",
        " * Lookup is O(1) via token-suffix / token-prefix hash maps (zero linear regex scan).",
        " */",
        "",
        "export type LegalFormCategory = 'commercial' | 'nonprofit_public' | 'non_commercial';",
        "",
        "export interface LegalFormEntry {",
        "  readonly code: string;",
        "  readonly category: LegalFormCategory;",
        "}",
        "",
        f"export const MAX_LEGAL_SUFFIX_TOKENS = {max_suffix_toks};",
        f"export const MAX_LEGAL_PREFIX_TOKENS = {max_prefix_toks};",
        "",
        "export const LEGAL_SUFFIX_MAP: ReadonlyMap<string, LegalFormEntry> = new Map<string, LegalFormEntry>([",
    ]
    for phrase in sorted(suffix_entries.keys()):
        code, kind = suffix_entries[phrase]
        ts_lines.append(
            f"  [{json.dumps(phrase, ensure_ascii=False)}, {{ code: {json.dumps(code, ensure_ascii=False)}, category: {json.dumps(kind)} }}],"
        )
    ts_lines.append("]);")
    ts_lines.append("")
    ts_lines.append(
        "export const LEGAL_PREFIX_MAP: ReadonlyMap<string, LegalFormEntry> = new Map<string, LegalFormEntry>(["
    )
    for phrase in sorted(prefix_entries.keys()):
        code, kind = prefix_entries[phrase]
        ts_lines.append(
            f"  [{json.dumps(phrase, ensure_ascii=False)}, {{ code: {json.dumps(code, ensure_ascii=False)}, category: {json.dumps(kind)} }}],"
        )
    ts_lines.append("]);")
    ts_lines.append("")
    ts_lines.append("export const CJK_LEGAL_SUFFIX_LIST: ReadonlyArray<readonly [string, LegalFormEntry]> = [")
    for phrase, code, kind in cjk_suffix_entries:
        ts_lines.append(
            f"  [{json.dumps(phrase, ensure_ascii=False)}, {{ code: {json.dumps(code, ensure_ascii=False)}, category: {json.dumps(kind)} }}],"
        )
    ts_lines.append("];")
    ts_lines.append("")
    ts_lines.append("export const CJK_LEGAL_PREFIX_LIST: ReadonlyArray<readonly [string, LegalFormEntry]> = [")
    for phrase, code, kind in cjk_prefix_entries:
        ts_lines.append(
            f"  [{json.dumps(phrase, ensure_ascii=False)}, {{ code: {json.dumps(code, ensure_ascii=False)}, category: {json.dumps(kind)} }}],"
        )
    ts_lines.append("];")
    ts_lines.append("")
    ts_lines.append("export const ELF_COMMERCIAL_LEGAL_CODES = new Set<string>([")
    for c in commercial_codes:
        ts_lines.append(f"  {json.dumps(c, ensure_ascii=False)},")
    ts_lines.append("]);")
    ts_lines.append("")
    ts_lines.append("export const ELF_NONPROFIT_PUBLIC_LEGAL_CODES = new Set<string>([")
    for c in nonprofit_codes:
        ts_lines.append(f"  {json.dumps(c, ensure_ascii=False)},")
    ts_lines.append("]);")
    ts_lines.append("")

    out_elf_ts.parent.mkdir(parents=True, exist_ok=True)
    out_elf_ts.write_text("\n".join(ts_lines), encoding="utf-8")

    print(f"Wrote {out_elf_ts}")
    print(f"  ELF auto-extracted phrases: {elf_extracted_count}")
    print(f"  Total suffix map entries: {len(suffix_entries)} (max tokens={max_suffix_toks})")
    print(f"  Total prefix map entries: {len(prefix_entries)} (max tokens={max_prefix_toks})")
    print(
        f"  Commercial codes: {len(commercial_codes)}, Nonprofit-public codes: {len(nonprofit_codes)}, Non-commercial codes: {len(non_commercial_codes)}"
    )

    single_legal_tokens = {
        p for p in list(suffix_entries.keys()) + list(prefix_entries.keys())
        if " " not in p and p.isascii()
    }
    return single_legal_tokens


def build_ror_index(ror_zip: Path, out_ror_gz: Path) -> tuple[set[str], set[str], str]:
    ror_sha = sha256_file(ror_zip)
    ALLOWED_TYPES = {"education", "healthcare", "government", "facility", "nonprofit", "archive"}
    with zipfile.ZipFile(ror_zip) as zf:
        json_names = [n for n in zf.namelist() if n.endswith(".json") and "schema" not in n.lower()]
        assert json_names, f"No ROR JSON payload found inside {ror_zip}"
        with zf.open(json_names[0]) as jf:
            ror = json.load(jf)

    company_norms: set[str] = set()
    non_company_norms: set[str] = set()
    ror_place_counts: dict[str, int] = {}
    ror_single_company_tokens: set[str] = set()

    def ror_clean_variants(val: str) -> list[str]:
        base = norm_ascii(val)
        if not base:
            return []
        variants = {base}
        if base.startswith("the ") and len(base) > 8:
            variants.add(base[4:].strip())
        for pat in (
            r"\s+gemeinnutzige\s+gmbh$",
            r"\s+gemeinnutzige\s+gesellschaft\s+mit\s+beschrankter\s+haftung$",
            r"\s+ggmbh$",
            r"\s+e\s+v$",
        ):
            for v in list(variants):
                s = re.sub(pat, "", v).strip()
                if len(s) >= 6:
                    variants.add(s)
        return list(variants)

    for o in ror:
        for loc in o.get("locations", []):
            gd = loc.get("geonames_details") or {}
            for key in ("name", "country_name", "country_subdivision_name"):
                raw_loc = (gd.get(key) or "").strip()
                if raw_loc and " " not in raw_loc:
                    tok = fold_ascii_simple(raw_loc)
                    if re.match(r"^[a-z]{3,}$", tok):
                        ror_place_counts[tok] = ror_place_counts.get(tok, 0) + 1

        ot = set(o.get("types", []))
        if "company" in ot:
            for n in o.get("names", []):
                val = (n.get("value") or "").strip()
                for v in ror_clean_variants(val):
                    company_norms.add(v)
                clean = re.sub(r"\s*\([^)]*\)\s*", " ", val).strip()
                clean = re.sub(
                    r"\b(inc|ltd|limited|corp|corporation|llc|gmbh|ag|sa|sas|sarl|bv|nv|plc|co|se|ab|spa|srl|kk)\.?\b",
                    "",
                    clean,
                    flags=re.I,
                ).strip(" ,.-")
                if clean and " " not in clean:
                    tok = fold_ascii_simple(clean)
                    if re.match(r"^[a-z]{3,}$", tok):
                        ror_single_company_tokens.add(tok)
            continue
        if not (ot & ALLOWED_TYPES):
            continue
        for n in o.get("names", []):
            if "acronym" in (n.get("types") or []):
                continue
            val = n.get("value", "")
            for v in ror_clean_variants(val):
                toks = v.split()
                is_cjk = bool(re.search(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]", v))
                if (len(toks) >= 2 and len(v) >= 8) or (is_cjk and len(v) >= 4):
                    non_company_norms.add(v)

    non_company_norms -= company_norms
    GENERIC_ROR_EXCLUDE = {
        "national bank", "central bank", "state bank", "first bank",
        "general hospital", "medical center", "research center", "research centre",
        "research institute", "technology institute", "science center",
    }
    non_company_norms -= GENERIC_ROR_EXCLUDE

    out_ror_gz.parent.mkdir(parents=True, exist_ok=True)
    payload = ("\n".join(sorted(non_company_norms)) + "\n").encode("utf-8")
    with out_ror_gz.open("wb") as raw_f:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw_f, compresslevel=9, mtime=0) as gz_f:
            gz_f.write(payload)

    out_size = out_ror_gz.stat().st_size
    out_sha = sha256_file(out_ror_gz)
    print(f"Wrote {out_ror_gz}")
    print(f"  ROR source SHA-256: {ror_sha}")
    print(f"  ROR entries: {len(non_company_norms)}, gzipped={out_size / 1e6:.2f} MB, out SHA-256={out_sha}")

    common_places = {k for k, cnt in ror_place_counts.items() if cnt >= 5}
    return common_places, ror_single_company_tokens, ror_sha


def build_given_names_module(
    wikidata_json: Path,
    dict_file: Path,
    ror_common_places: set[str],
    ror_single_companies: set[str],
    single_legal_tokens: set[str],
    ror_sha: str,
    out_given_ts: Path,
):
    wd_sha = sha256_file(wikidata_json)
    dict_sha = sha256_file(dict_file)

    dict_lower: set[str] = set()
    with dict_file.open(encoding="utf-8", errors="ignore") as f:
        for line in f:
            w = line.strip()
            if w and w.islower() and w.isascii() and w.isalpha():
                dict_lower.add(w)

    with wikidata_json.open(encoding="utf-8") as f:
        wd_rows = json.load(f)["results"]["bindings"]

    names_links: dict[str, int] = {}
    for row in wd_rows:
        lbl = row["label"]["value"].strip()
        links = int(row["sitelinks"]["value"])
        if links < 2:
            continue
        lbl = re.sub(r"\s*\([^)]*\)\s*$", "", lbl).strip()
        if " " in lbl:
            continue
        for form in (expand_multi_lang_chars(lbl), fold_ascii_simple(lbl)):
            if re.match(r"^[a-z]{4,}$", form):
                if links > names_links.get(form, 0):
                    names_links[form] = links

    objective_excludes = dict_lower | ror_common_places | ror_single_companies | single_legal_tokens
    unambiguous = sorted(n for n in names_links if n not in objective_excludes)
    secondary = sorted(n for n in names_links if n in objective_excludes)

    def format_chunks(words: list[str], per_line: int = 10) -> list[str]:
        out = []
        for i in range(0, len(words), per_line):
            chunk = ", ".join(json.dumps(w) for w in words[i : i + per_line])
            out.append(f"  {chunk},")
        return out

    ts_lines = [
        "/**",
        " * Generated international given-name vocabulary derived strictly from open-licensed datasets",
        " * (zero hand-coded company/brand exclusions).",
        " *",
        " * Provenance & Licenses:",
        " *   - Primary Source: Wikidata SPARQL snapshot (2026-12-08) of items with P31 in",
        " *     {Q12308941 (male given name), Q11879590 (female given name), Q3409032 (unisex given name)}",
        " *     and sitelinks >= 2.",
        f" *   - Wikidata Snapshot SHA-256: {wd_sha}",
        " *   - Wikidata License: CC0 1.0 Universal (Public Domain Dedication)",
        " *   - Ambiguity Filter 1: ROR Data Dump v2.16 (2026-11-19, CC0 1.0) single-word companies &",
        " *     geographic places appearing in >= 5 institutions.",
        f" *   - ROR Archive SHA-256: {ror_sha}",
        " *   - Ambiguity Filter 2: SCOWL / Debian wamerican lowercase English common words",
        f" *     (Source SHA-256: {dict_sha}, License: Public Domain / MIT-like SCOWL).",
        " *   - Ambiguity Filter 3: GLEIF ELF single-token legal forms (CC0 1.0).",
        " *   - Regenerate: python3 apps/api/scripts/patents/generate_lexicons.py --external-dir <dir>",
        " *",
        " * Two-tier design:",
        f" *   - UNAMBIGUOUS_GIVEN_NAMES ({len(unambiguous)} entries): length >= 4, passes all objective filters;",
        " *     the ONLY set allowed to trigger intrinsic person-name heuristics (Layers 5–7).",
        f" *   - WIKIDATA_SECONDARY_GIVEN_NAMES ({len(secondary)} entries): Wikidata given names excluded from",
        " *     triggering alone because they also appear in dictionary/place/company sets; used ONLY to",
        " *     validate secondary/middle given names alongside an already-confirmed person signal.",
        " */",
        "",
        "export const UNAMBIGUOUS_GIVEN_NAMES: ReadonlySet<string> = new Set<string>([",
        *format_chunks(unambiguous),
        "]);",
        "",
        "export const WIKIDATA_SECONDARY_GIVEN_NAMES: ReadonlySet<string> = new Set<string>([",
        *format_chunks(secondary),
        "]);",
        "",
        "// Unambiguous CJK corporate / institutional / industrial compounds and organizational suffixes.",
        "// Deliberately avoids single characters common in Japanese/Chinese surnames.",
        "export const CJK_NON_PERSON_ENTITY_RE =",
        "  /(?:公司|集团|集團|科技|技术|技術|电子|電子|电气|電氣|机械|機械|工业|工業|实业|實業|控股|投资|投資|贸易|貿易|商事|商会|商會|企业|企業|制造|製造|工程|开发|開發|发展|發展|研究|设计|設計|中心|实验室|實驗室|大学|大學|学院|學院|医院|醫院|学校|學校|协会|協會|学会|學會|联盟|聯盟|基金|银行|銀行|证券|證券|保险|保險|航空|铁路|鐵路|电力|電力|能源|医药|醫藥|制药|製藥|生物|医疗|醫療|材料|化工|化学|化學|塑料|汽车|汽車|重工|精机|精機|光学|光學|网络|網絡|软件|軟件|信息|資訊|智能|半导体|半導體|通信|电信|電信|移动|移動|物流|传媒|傳媒|出版|建筑|建築|环保|環保|农业|農業|矿业|礦業|食品|饮料|飲料|纺织|紡織|服装|服裝|包装|包裝|自动化|自動化|仪器|儀器|设备|設備|系统|系統|制品|製品|零件|部件|配件|建材|家具|家电|家電|照明|显示|顯示|电池|電池|光伏|风电|風電|水务|水務|热电|熱電|钢铁|鋼鐵|金属|金屬|陶瓷|玻璃|橡胶|橡膠|造纸|造紙|印刷|模具|机床|機床|泵业|泵業|阀门|閥門|轴承|軸承|电机|電機|电缆|電纜|传感器|傳感器|机器人|機器人|製作所|技研|総研|総業|商社|薬品|産業|建設|運輸|放送|新聞|証券|法人|機構|机构|組織|组织|団体|團體|政府|官庁|省庁|役所|[厅庁局署院所廠厂館馆會会社店]|行$)/u;",
        "",
    ]

    out_given_ts.parent.mkdir(parents=True, exist_ok=True)
    out_given_ts.write_text("\n".join(ts_lines), encoding="utf-8")
    print(f"Wrote {out_given_ts}")
    print(f"  Wikidata SHA-256: {wd_sha}")
    print(f"  Unambiguous given names: {len(unambiguous)}, secondary given names: {len(secondary)}")


KANA_TO_HEPBURN = {
    "あ": "a", "い": "i", "う": "u", "え": "e", "お": "o",
    "か": "ka", "き": "ki", "く": "ku", "け": "ke", "こ": "ko",
    "さ": "sa", "し": "shi", "す": "su", "せ": "se", "そ": "so",
    "た": "ta", "ち": "chi", "つ": "tsu", "て": "te", "と": "to",
    "な": "na", "に": "ni", "ぬ": "nu", "ね": "ne", "の": "no",
    "は": "ha", "ひ": "hi", "ふ": "fu", "へ": "he", "ほ": "ho",
    "ま": "ma", "み": "mi", "む": "mu", "め": "me", "も": "mo",
    "や": "ya", "ゆ": "yu", "よ": "yo",
    "ら": "ra", "り": "ri", "る": "ru", "れ": "re", "ろ": "ro",
    "わ": "wa", "ゐ": "wi", "ゑ": "we", "を": "wo", "ん": "n",
    "が": "ga", "ぎ": "gi", "ぐ": "gu", "げ": "ge", "ご": "go",
    "ざ": "za", "じ": "ji", "ず": "zu", "ぜ": "ze", "ぞ": "zo",
    "だ": "da", "ぢ": "ji", "づ": "zu", "で": "de", "ど": "do",
    "ば": "ba", "び": "bi", "ぶ": "bu", "べ": "be", "ぼ": "bo",
    "ぱ": "pa", "ぴ": "pi", "ぷ": "pu", "ぺ": "pe", "ぽ": "po",
    "きゃ": "kya", "きゅ": "kyu", "きょ": "kyo",
    "しゃ": "sha", "しゅ": "shu", "しょ": "sho",
    "ちゃ": "cha", "ちゅ": "chu", "ちょ": "cho",
    "にゃ": "nya", "にゅ": "nyu", "にょ": "nyo",
    "ひゃ": "hya", "ひゅ": "hyu", "ひょ": "hyo",
    "みゃ": "mya", "みゅ": "myu", "みょ": "myo",
    "りゃ": "rya", "りゅ": "ryu", "りょ": "ryo",
    "ぎゃ": "gya", "ぎゅ": "gyu", "ぎょ": "gyo",
    "じゃ": "ja", "じゅ": "ju", "じょ": "jo",
    "びゃ": "bya", "びゅ": "byu", "びょ": "byo",
    "ぴゃ": "pya", "ぴゅ": "pyu", "ぴょ": "pyo",
}


def strip_pinyin_tones(s: str) -> str:
    s = s.replace("ü", "u").replace("Ü", "u").replace("v", "u")
    nfd = unicodedata.normalize("NFD", s.lower())
    return re.sub(r"[^a-z]", "", "".join(c for c in nfd if unicodedata.category(c) != "Mn"))


def normalize_romaji(s: str) -> str:
    s = re.sub(r"[^a-z]", "", s.lower().strip())
    return s.replace("ou", "o").replace("oo", "o").replace("uu", "u")


def kana_to_romaji(k: str) -> str:
    h = "".join(chr(ord(c) - 0x60) if 0x30A1 <= ord(c) <= 0x30F6 else c for c in k)
    out = []
    i = 0
    while i < len(h):
        if h[i] == "っ" and i + 1 < len(h):
            nxt = KANA_TO_HEPBURN.get(h[i + 1 : i + 3]) or KANA_TO_HEPBURN.get(h[i + 1], "")
            if nxt:
                out.append(nxt[0])
            i += 1
            continue
        if i + 2 <= len(h) and h[i : i + 2] in KANA_TO_HEPBURN:
            out.append(KANA_TO_HEPBURN[h[i : i + 2]])
            i += 2
        elif h[i] in KANA_TO_HEPBURN:
            out.append(KANA_TO_HEPBURN[h[i]])
            i += 1
        else:
            i += 1
    return normalize_romaji("".join(out))


def build_unihan_cjk_readings(unihan_zip: Path, out_cjk_gz: Path):
    unihan_sha = sha256_file(unihan_zip)
    readings: dict[str, set[str]] = {}
    with zipfile.ZipFile(unihan_zip) as zf:
        with zf.open("Unihan_Readings.txt") as rf:
            for raw in rf:
                line = raw.decode("utf-8", "ignore").strip()
                if not line or line.startswith("#"):
                    continue
                parts = line.split("\t")
                if len(parts) < 3:
                    continue
                cp_str, field, val = parts[0], parts[1], parts[2]
                cp = int(cp_str[2:], 16)
                if not (0x4E00 <= cp <= 0x9FFF):
                    continue
                ch = chr(cp)
                if field == "kMandarin":
                    for tok in val.split():
                        r = strip_pinyin_tones(tok)
                        if r:
                            readings.setdefault(ch, set()).add(r)
                elif field == "kHanyuPinyin":
                    for seg in val.split():
                        if ":" in seg:
                            for p in seg.split(":", 1)[1].split(","):
                                r = strip_pinyin_tones(p)
                                if r:
                                    readings.setdefault(ch, set()).add(r)
                elif field in ("kJapaneseOn", "kJapaneseKun"):
                    for tok in val.split():
                        r = normalize_romaji(tok)
                        if r and len(r) <= 8:
                            readings.setdefault(ch, set()).add(r)
                elif field == "kJapanese":
                    for tok in val.split():
                        r = kana_to_romaji(tok)
                        if r and len(r) <= 8:
                            readings.setdefault(ch, set()).add(r)

    lines = [f"{ch}\t{','.join(sorted(rs))}" for ch, rs in sorted(readings.items())]
    payload = ("\n".join(lines) + "\n").encode("utf-8")
    out_cjk_gz.parent.mkdir(parents=True, exist_ok=True)
    with out_cjk_gz.open("wb") as raw_f:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw_f, compresslevel=9, mtime=0) as gz_f:
            gz_f.write(payload)

    out_size = out_cjk_gz.stat().st_size
    out_sha = sha256_file(out_cjk_gz)
    print(f"Wrote {out_cjk_gz}")
    print(f"  Unihan source SHA-256: {unihan_sha}")
    print(f"  BMP Hanzi entries: {len(lines)}, gzipped={out_size / 1024:.1f} KB, out SHA-256={out_sha}")


def parse_args() -> argparse.Namespace:
    default_repo_root = Path(__file__).resolve().parents[4]
    parser = argparse.ArgumentParser(
        description="Generate deterministic patent normalization lexicons from CC0 / Unicode open data."
    )
    parser.add_argument(
        "--external-dir",
        type=Path,
        default=Path(os.environ.get("PATENT_EXTERNAL_DATA_DIR", ".")),
        help="Directory containing ELF CSV, ROR zip, Wikidata given-names JSON, and Unihan zip.",
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=default_repo_root,
        help="Backend repository root (defaults to auto-detected repo root).",
    )
    parser.add_argument(
        "--dict-file",
        type=Path,
        default=Path(DEFAULT_DICT_PATH),
        help="Lowercase English dictionary wordlist for objective given-name ambiguity filtering.",
    )
    parser.add_argument("--elf-csv", type=Path, default=None)
    parser.add_argument("--ror-zip", type=Path, default=None)
    parser.add_argument("--wikidata-given-json", type=Path, default=None)
    parser.add_argument("--unihan-zip", type=Path, default=None)
    return parser.parse_args()


def main():
    args = parse_args()
    ext = args.external_dir
    patents_src = args.repo_root / "apps/api/src/patents"

    elf_csv = args.elf_csv or (ext / DEFAULT_ELF_FILENAME)
    ror_zip = args.ror_zip or (ext / DEFAULT_ROR_FILENAME)
    wd_json = args.wikidata_given_json or (ext / DEFAULT_WIKIDATA_GIVEN_FILENAME)
    unihan_zip = args.unihan_zip or (ext / DEFAULT_UNIHAN_FILENAME)

    single_legal_tokens = build_elf_module(elf_csv, patents_src / "patent-legal-forms-elf.ts")
    ror_places, ror_single_companies, ror_sha = build_ror_index(
        ror_zip, patents_src / "data/ror-non-company-norms.txt.gz"
    )
    build_given_names_module(
        wd_json,
        args.dict_file,
        ror_places,
        ror_single_companies,
        single_legal_tokens,
        ror_sha,
        patents_src / "patent-given-names.ts",
    )
    build_unihan_cjk_readings(unihan_zip, patents_src / "data/unihan-cjk-readings.txt.gz")


if __name__ == "__main__":
    main()
