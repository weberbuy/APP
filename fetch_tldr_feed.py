#!/usr/bin/env python3
"""
Fetch recent TLDR newsletter editions and export clean structured JSON
for EnglishReader (/EnglishReader/data/tldr_feed.json).

Uses Python 3 standard library only so it runs cleanly in GitHub Actions
and local environments without extra dependencies.
"""

from __future__ import annotations

import argparse
import datetime as dt
import html
import json
import re
import time
import urllib.error
import urllib.request
from html.parser import HTMLParser
from pathlib import Path

EDITIONS = [
    ("tech", "TLDR Tech"),
    ("ai", "TLDR AI"),
    ("dev", "TLDR Dev"),
    ("product", "TLDR Product"),
    ("infosec", "TLDR InfoSec"),
    ("founders", "TLDR Founders"),
]

ISSUES_PER_EDITION = 3
REQUEST_DELAY_SEC = 0.3
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

REPO_ROOT = Path(__file__).resolve().parent
OUTPUT_PATH = REPO_ROOT / "EnglishReader" / "data" / "tldr_feed.json"


def fetch_url(url: str, timeout: int = 20) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        charset = resp.headers.get_content_charset() or "utf-8"
        return resp.read().decode(charset, errors="replace")


def normalize_whitespace(text: str) -> str:
    # Collapse internal spaces/tabs while keeping explicit paragraph breaks intact
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def clean_url(raw_url: str) -> str:
    if not raw_url:
        return ""
    u = html.unescape(html.unescape(raw_url.strip()))
    return u


def parse_read_time(title: str) -> str:
    m = re.search(r"\((\d+)\s+minute[s]?\s+read\)", title, flags=re.IGNORECASE)
    if m:
        return f"{m.group(1)} min"
    return ""


class SectionArticleParser(HTMLParser):
    """Lightweight stdlib parser extracting sections -> articles -> title/url/paragraphs."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.sections: list[dict] = []
        self._section_depth = 0
        self._current_section_title = ""
        self._in_section_heading = False
        self._heading_buf: list[str] = []

        self._in_article = False
        self._article_depth = 0
        self._in_article_link = False
        self._article_url = ""
        self._in_article_h3 = False
        self._article_title_buf: list[str] = []

        self._in_body = False
        self._body_div_depth = 0
        self._body_chunks: list[str] = []

        self._items_buffer: list[dict] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        t = tag.lower()

        if t == "section":
            if self._section_depth == 0:
                self._current_section_title = ""
                self._items_buffer = []
            self._section_depth += 1
            return

        if t == "article":
            if not self._in_article:
                self._in_article = True
                self._article_depth = 1
                self._article_url = ""
                self._article_title_buf = []
                self._body_chunks = []
                self._in_body = False
                self._body_div_depth = 0
                self._in_article_link = False
                self._in_article_h3 = False
            else:
                self._article_depth += 1
            return

        if not self._in_article:
            if self._section_depth > 0 and t in ("h1", "h2", "h3", "h4"):
                self._in_section_heading = True
                self._heading_buf = []
            return

        # Inside <article>
        if not self._in_body:
            if t == "a" and not self._article_url and attr_map.get("href"):
                self._article_url = clean_url(attr_map["href"])
                self._in_article_link = True
            elif t == "h3":
                self._in_article_h3 = True
            elif t == "div" and "newsletter-html" in attr_map.get("class", "").split():
                self._in_body = True
                self._body_div_depth = 1
            return

        # Inside <div class="newsletter-html">
        if t == "div":
            self._body_div_depth += 1
            self._body_chunks.append("\n\n")
        elif t in ("p", "li", "blockquote", "h1", "h2", "h3", "h4"):
            self._body_chunks.append("\n\n")
        elif t == "br":
            self._body_chunks.append("\n")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()

        if self._in_body:
            if t == "div":
                self._body_div_depth -= 1
                if self._body_div_depth <= 0:
                    self._in_body = False
                else:
                    self._body_chunks.append("\n\n")
            elif t in ("p", "li", "blockquote"):
                self._body_chunks.append("\n\n")
            return

        if self._in_article:
            if t == "h3":
                self._in_article_h3 = False
            elif t == "a" and self._in_article_link:
                self._in_article_link = False
            elif t == "article":
                self._article_depth -= 1
                if self._article_depth <= 0:
                    self._finalize_article()
                    self._in_article = False
            return

        if self._in_section_heading and t in ("h1", "h2", "h3", "h4"):
            self._in_section_heading = False
            heading = normalize_whitespace("".join(self._heading_buf))
            if heading and not self._current_section_title:
                self._current_section_title = heading
            return

        if t == "section" and self._section_depth > 0:
            self._section_depth -= 1
            if self._section_depth == 0 and self._items_buffer:
                self.sections.append(
                    {
                        "section": self._current_section_title or "Top Stories",
                        "items": self._items_buffer,
                    }
                )
                self._items_buffer = []

    def handle_data(self, data: str) -> None:
        if self._in_body:
            self._body_chunks.append(data)
        elif self._in_article and self._in_article_h3:
            self._article_title_buf.append(data)
        elif self._in_section_heading:
            self._heading_buf.append(data)

    def _finalize_article(self) -> None:
        raw_title = normalize_whitespace("".join(self._article_title_buf))
        raw_body = "".join(self._body_chunks)
        paragraphs = [
            normalize_whitespace(p)
            for p in re.split(r"\n{2,}", raw_body)
            if normalize_whitespace(p)
        ]
        summary = "\n\n".join(paragraphs)
        if not raw_title or not paragraphs:
            return
        url = self._article_url
        is_sponsor = (
            "(Sponsor)" in raw_title
            or "(sponsor)" in raw_title.lower()
            or "utm_medium=paid" in url.lower()
        )
        self._items_buffer.append(
            {
                "section": self._current_section_title or "Top Stories",
                "title": raw_title,
                "readTime": parse_read_time(raw_title),
                "url": url,
                "summary": summary,
                "paragraphs": paragraphs,
                "isSponsor": is_sponsor,
            }
        )


def parse_issue_html(edition_id: str, issue_date: str, issue_html: str) -> list[dict]:
    parser = SectionArticleParser()
    parser.feed(issue_html)
    parser.close()

    items: list[dict] = []
    idx = 0
    seen_titles: set[str] = set()
    for sec in parser.sections:
        sec_name = sec["section"]
        if sec_name.lower() in ("sign up", "subscribe"):
            continue
        for item in sec["items"]:
            title_key = item["title"].strip().lower()
            if title_key in seen_titles:
                continue
            seen_titles.add(title_key)
            items.append(
                {
                    "id": f"{edition_id}-{issue_date}-{idx}",
                    "section": sec_name,
                    "title": item["title"],
                    "readTime": item["readTime"],
                    "url": item["url"],
                    "summary": item["summary"],
                    "paragraphs": item["paragraphs"],
                    "isSponsor": item["isSponsor"],
                }
            )
            idx += 1
    return items


def extract_issue_dates(edition_id: str, archive_html: str, limit: int = ISSUES_PER_EDITION) -> list[str]:
    pattern = rf'href="/{re.escape(edition_id)}/(\d{{4}}-\d{{2}}-\d{{2}})"'
    matches = re.findall(pattern, archive_html)
    unique_dates: list[str] = []
    seen: set[str] = set()
    for d in matches:
        if d not in seen:
            seen.add(d)
            unique_dates.append(d)
    unique_dates.sort(reverse=True)
    return unique_dates[:limit]


def build_feed() -> dict:
    editions_out: list[dict] = []

    for edition_id, edition_name in EDITIONS:
        archive_url = f"https://tldr.tech/{edition_id}/archives"
        try:
            archive_html = fetch_url(archive_url)
            dates = extract_issue_dates(edition_id, archive_html, limit=ISSUES_PER_EDITION)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            print(f"[WARN] Failed archive for {edition_id}: {exc}")
            continue

        issues_out: list[dict] = []
        for d in dates:
            time.sleep(REQUEST_DELAY_SEC)
            issue_url = f"https://tldr.tech/{edition_id}/{d}"
            try:
                issue_html = fetch_url(issue_url)
                items = parse_issue_html(edition_id, d, issue_html)
                if items:
                    issues_out.append(
                        {
                            "date": d,
                            "issueUrl": issue_url,
                            "items": items,
                        }
                    )
                    print(f"[OK] {edition_id} {d}: {len(items)} items")
                else:
                    print(f"[WARN] {edition_id} {d}: parsed 0 items")
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                print(f"[WARN] Failed issue {issue_url}: {exc}")

        if issues_out:
            editions_out.append(
                {
                    "id": edition_id,
                    "name": edition_name,
                    "issues": issues_out,
                }
            )
        time.sleep(REQUEST_DELAY_SEC)

    if not editions_out:
        raise RuntimeError("No TLDR editions could be fetched.")

    now_iso = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    return {
        "updatedAt": now_iso,
        "editions": editions_out,
    }


def load_existing_feed(path: Path) -> dict | None:
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, json.JSONDecodeError):
        return None


def canonical_editions_signature(editions: list[dict]) -> str:
    return json.dumps(
        editions,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )


def write_feed_if_changed(
    feed: dict,
    output_path: Path = OUTPUT_PATH,
    force: bool = False,
) -> bool:
    existing = None if force else load_existing_feed(output_path)
    if existing is not None and isinstance(existing.get("editions"), list):
        if canonical_editions_signature(existing["editions"]) == canonical_editions_signature(
            feed.get("editions", [])
        ):
            prev_updated = existing.get("updatedAt", "unknown")
            print(
                f"[SKIP] No TLDR content changes detected; keeping existing {output_path} "
                f"(updatedAt={prev_updated})"
            )
            return False

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(feed, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sync TLDR daily editions for EnglishReader.")
    parser.add_argument(
        "--force",
        action="store_true",
        help="Write tldr_feed.json and refresh updatedAt even when editions content is unchanged.",
    )
    args = parser.parse_args(argv)

    feed = build_feed()
    written = write_feed_if_changed(feed, OUTPUT_PATH, force=args.force)
    if written:
        total_issues = sum(len(ed["issues"]) for ed in feed["editions"])
        total_items = sum(len(iss["items"]) for ed in feed["editions"] for iss in ed["issues"])
        print(
            f"[DONE] Wrote {OUTPUT_PATH} ({len(feed['editions'])} editions, "
            f"{total_issues} issues, {total_items} items)"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
