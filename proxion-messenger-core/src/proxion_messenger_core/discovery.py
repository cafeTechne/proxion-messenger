"""Federation and store discovery client."""
from __future__ import annotations

import json

from .errors import ProxionError
from .network import safe_get, NetworkError


def fetch_peer_discovery(store_url: str) -> dict:
    """Fetch machine-readable discovery document from a coordination store.

    Tries /.well-known/proxion-identity then /info.
    Returns a dict containing at least:
        - identity_pubkey (hex)
        - pod_url

    Raises ProxionError on failure or invalid JSON.
    """
    # 1. Try .well-known
    url = store_url.rstrip("/") + "/.well-known/proxion-identity"
    try:
        data = safe_get(url, max_bytes=65_536)
        doc = json.loads(data)
        if "identity_pubkey" in doc and "pod_url" in doc:
            return doc
    except (NetworkError, Exception):
        pass

    # 2. Try /info
    url = store_url.rstrip("/") + "/info"
    try:
        data = safe_get(url, max_bytes=65_536)
        doc = json.loads(data)
        if "identity_pubkey" in doc and "pod_url" in doc:
            return doc
        raise ValueError("Discovery JSON missing required fields")
    except NetworkError as exc:
        raise ProxionError(f"Failed to fetch discovery from {store_url}: {exc}")
    except Exception as exc:
        raise ProxionError(f"Failed to fetch discovery from {store_url}: {exc}")
