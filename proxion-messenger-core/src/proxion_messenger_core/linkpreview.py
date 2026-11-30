"""Link preview generation with SSRF protection."""
from __future__ import annotations

import logging
import re
from typing import Optional, Dict

from .network import _resolve_safe_ip, async_safe_get

logger = logging.getLogger(__name__)


def is_safe_url(url: str) -> bool:
    """Return True only if *url* is safe to fetch (SSRF protection)."""
    return _resolve_safe_ip(url) is not None


async def fetch_link_preview(url: str) -> Optional[Dict[str, str]]:
    """Fetch bounded OpenGraph metadata through the shared pinned HTTP path."""
    try:
        body = await async_safe_get(url, timeout=3.0, max_bytes=512 * 1024,
            max_redirects=3, headers={"User-Agent": "Proxion/1.0 (LinkPreview; +https://proxion.chat)"})
        html = body.decode("utf-8", errors="replace")
        preview: Dict[str, str] = {
            "url": url,
            "title": "",
            "description": "",
            "image": "",
        }

        # OpenGraph title
        title_match = re.search(r'<meta property="og:title" content="([^"]+)"', html)
        if title_match:
            preview["title"] = title_match.group(1)
        else:
            title_tag = re.search(r'<title>([^<]+)</title>', html, re.IGNORECASE)
            if title_tag:
                preview["title"] = title_tag.group(1).strip()

        # OpenGraph description
        desc_match = re.search(r'<meta property="og:description" content="([^"]+)"', html)
        if desc_match:
            preview["description"] = desc_match.group(1)
        else:
            desc_meta = re.search(r'<meta name="description" content="([^"]+)"', html, re.IGNORECASE)
            if desc_meta:
                preview["description"] = desc_meta.group(1)

        # OpenGraph image
        img_match = re.search(r'<meta property="og:image" content="([^"]+)"', html)
        if img_match:
            preview["image"] = img_match.group(1)

        return preview
    except Exception as e:
        logger.debug("Failed to fetch preview for %s: %s", url, e)
        return None


def extract_urls(text: str) -> list[str]:
    """Extract http/https URLs from text, excluding trailing punctuation."""
    urls = re.findall(r'(https?://[^\s<>"]+)', text)
    return [url.rstrip(".,!?:;") for url in urls]
