"""
WEB_TRIM -- pure text-trimming & structured-hint helpers for Chrome-fetched web pages.
Zero external APIs, zero third-party packages (stdlib only).
"""

import json
import os
import re

MAX_EXTRACT_CHARS = int(os.environ.get("WEB_EXTRACT_MAX_CHARS", "8000"))

EMAIL_RE = re.compile(
    r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"
)
PHONE_RE = re.compile(
    r"(?:\+?1[\s.-]?)?\(?[2-9]\d{2}\)?[\s.-]?\d{3}[\s.-]?\d{4}"
)
URL_RE = re.compile(r"https?://[^\s<>)\"']+")
COMPANY_SUFFIX_RE = re.compile(
    r"\b(?:LLC|L\.L\.C\.|Inc\.?|Corp\.?|Corporation|Co\.?|Company|Ltd\.?|"
    r"Group|Studio|Studios|Events?|Productions?|Catering|Rentals?|Designs?|"
    r"Planning|Entertainment|Photography|Photo Booth|Florals?|Venue|Bakery|"
    r"DJ|Media|Creative|Agency)\b",
    re.IGNORECASE,
)
NAMEISH_LINE_RE = re.compile(r"^[A-Z][A-Za-z0-9&'.,/+\- ]{2,80}$")

BOILERPLATE_PATTERNS = [
    re.compile(r"(?i)cookie\s*(policy|consent|preferences)"),
    re.compile(r"(?i)terms\s*(of\s*service|and\s*conditions)"),
    re.compile(r"(?i)privacy\s*policy"),
    re.compile(r"(?i)all\s*rights\s*reserved"),
    re.compile(r"(?i)skip\s*to\s*(main\s*)?content"),
    re.compile(r"(?i)subscribe\s*to\s*(our\s*)?newsletter"),
    re.compile(r"(?i)follow\s*us\s*on"),
    re.compile(r"(?i)^(book|contact|learn|read|view|see|sign|get|log)\s+(now|more|in|up|started|quote|tickets?)$"),
    re.compile(r"(?i)^(home|about|contact|login|search|menu|vendors?|categories|featured|top rated)$"),
]


def is_boilerplate(line: str) -> bool:
    return any(p.search(line) for p in BOILERPLATE_PATTERNS)


def score_sentence(sentence: str, query_terms: set[str]) -> int:
    s = sentence.lower()
    return sum(1 for t in query_terms if t and t in s)


MD_IMAGE_RE = re.compile(r"!\[[^\]]*\]\([^)]*\)")
MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
MD_HEADER_RE = re.compile(r"^#{1,6}\s+", re.MULTILINE)
EMPTY_LINK_RE = re.compile(r"\[\s*\]\([^)]*\)")
NAV_CHAIN_RE = re.compile(
    r"(?:[+|•›>*]\s*[A-Za-z][\w\s&/.\-']{1,40}\s*){3,}"
)
BULLET_SALAD_RE = re.compile(r"(?:[*\-]\s+[A-Za-z][^*\n]{0,80}\s*){4,}")
REPEAT_SEP_RE = re.compile(r"\s*[*+|•›>\-]{2,}\s*")


def clean_markdown_noise(text: str) -> str:
    text = MD_IMAGE_RE.sub("", text)
    text = EMPTY_LINK_RE.sub("", text)
    text = MD_LINK_RE.sub(r"\1", text)
    text = MD_HEADER_RE.sub("", text)
    text = NAV_CHAIN_RE.sub(" ", text)
    text = BULLET_SALAD_RE.sub(" ", text)
    text = REPEAT_SEP_RE.sub(" ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def split_sentences(text: str) -> list[str]:
    text = clean_markdown_noise(text)
    parts = re.split(r"(?<=[.!?])\s+", text)
    return [p.strip() for p in parts if p.strip() and len(p.strip()) > 8]


def pick_relevant_snippets(
    content: str, query: str, max_snippets: int = 3, max_chars: int = 400
) -> str:
    if not content:
        return ""
    query_terms = {t.lower() for t in re.findall(r"\w{3,}", query)}
    sentences = [s for s in split_sentences(content) if not is_boilerplate(s)]
    scored = sorted(
        ((score_sentence(s, query_terms), -i, s) for i, s in enumerate(sentences)),
        reverse=True,
    )
    picked: list[str] = []
    used_chars = 0
    for score, _neg_i, sentence in scored:
        if score == 0 and picked:
            break
        if used_chars + len(sentence) > max_chars:
            continue
        picked.append(sentence)
        used_chars += len(sentence)
        if len(picked) >= max_snippets:
            break
    if not picked and sentences:
        picked = [sentences[0][:max_chars]]
    return " ".join(picked)


def clean_for_extract(text: str) -> str:
    text = MD_IMAGE_RE.sub("", text)
    text = EMPTY_LINK_RE.sub("", text)
    text = MD_LINK_RE.sub(r"\1", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _visible_lines(text: str) -> list[str]:
    cleaned = clean_for_extract(text)
    lines = []
    for raw in cleaned.splitlines():
        line = re.sub(r"\s+", " ", raw).strip(" -\t\r")
        if len(line) < 2 or is_boilerplate(line):
            continue
        lines.append(line)
    return lines


def _candidate_kind(line: str) -> str | None:
    if EMAIL_RE.search(line) or PHONE_RE.search(line):
        return "contact_line"
    if COMPANY_SUFFIX_RE.search(line):
        return "companyish"
    if NAMEISH_LINE_RE.match(line):
        words = [w for w in re.split(r"\s+", line) if w]
        if 1 <= len(words) <= 7:
            return "heading_or_card"
    return None


def extract_candidates(content: str, limit: int = 25) -> dict:
    lines = _visible_lines(content)
    candidates = []
    seen = set()
    for i, line in enumerate(lines):
        kind = _candidate_kind(line)
        if not kind:
            continue
        key = line.lower()
        if key in seen:
            continue
        seen.add(key)
        before = lines[i - 1] if i > 0 else ""
        after = lines[i + 1] if i + 1 < len(lines) else ""
        candidates.append({
            "text": line,
            "kind": kind,
            "context": " | ".join(p for p in [before, line, after] if p)[:160],
        })
        if len(candidates) >= limit:
            break

    urls = list(dict.fromkeys(URL_RE.findall(content)))[:12]
    emails = list(dict.fromkeys(EMAIL_RE.findall(content)))[:20]
    phones = list(dict.fromkeys(PHONE_RE.findall(content)))[:10]
    return {
        "emails": emails,
        "phones": phones,
        "urls": urls,
        "structured_lines": candidates,
        "note": (
            "Procedural hints only. LLM must classify into clients, factlets, "
            "and sources against VALUE_PROP before saving."
        ),
    }


def lean_from_page_text(url: str, content: str, query_hint: str = "", mode: str = "full") -> dict:
    if mode == "snippet":
        body = pick_relevant_snippets(content, query_hint or url, max_snippets=5, max_chars=800)
    else:
        body = clean_for_extract(content)[:MAX_EXTRACT_CHARS]

    emails = list(dict.fromkeys(EMAIL_RE.findall(content)))[:20]
    phones = list(dict.fromkeys(PHONE_RE.findall(content)))[:10]
    candidates = extract_candidates(content)

    lean = {
        "url": url,
        "ok": True,
        "mode": mode,
        "via": "chrome_browse",
        "content": body,
        "emails": emails,
        "phones": phones,
        "candidates": candidates,
    }
    raw_chars = len(content)
    lean_chars = len(json.dumps(lean))
    lean["stats"] = {
        "raw_chars": raw_chars,
        "lean_chars": lean_chars,
        "ratio": round(lean_chars / raw_chars, 4) if raw_chars else None,
        "credits": 0,
    }
    return lean
