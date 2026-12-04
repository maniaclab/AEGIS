"""Keep the AF robot's grid proxy delegated to the central fts-mcp service.

The service queries FTS with a proxy each registered DN delegated to it, for at most
24 hours, and never past the end of the proxy it was made from. This loop checks the
robot's delegation every CHECK_SECONDS and delegates again (``fts-mcp --delegate``, the
same code) when there is none, or when doing so would move its end later by at least
MIN_GAIN_MINUTES: in practice, after the x509 cronjob has renewed the proxy file.
Nothing here writes that file.
"""

from __future__ import annotations

import logging
import os
import signal
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fts_mcp.delegate import client_context, delegate, load_credential, service_client

URL = os.environ.get("FTS_MCP_URL", "https://fts4-mcp.cern.ch").rstrip("/")
PROXY = Path(os.environ.get("X509_USER_PROXY", "/etc/grid-security-ro/x509up"))
HOURS = float(os.environ.get("DELEGATION_HOURS", "24"))
MIN_GAIN = timedelta(minutes=float(os.environ.get("MIN_GAIN_MINUTES", "60")))
CHECK_SECONDS = int(os.environ.get("CHECK_SECONDS", "1800"))
RETRY_SECONDS = int(os.environ.get("RETRY_SECONDS", "300"))

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)-5s %(message)s",
    stream=sys.stdout,
)
log = logging.getLogger("fts-delegate")
# One line per HTTP request is noise every check; failures still surface as exceptions.
logging.getLogger("httpx").setLevel(logging.WARNING)


def delegation_end() -> datetime | None:
    """When the robot's current delegation ends, or None when it has none."""
    with service_client(URL, client_context(PROXY, None, None)) as c:
        whoami = c.get("/whoami")
        whoami.raise_for_status()
        dlg_id = whoami.json()["delegation_id"]
        info = c.get(f"/delegation/{dlg_id}")
        info.raise_for_status()
        data = info.json()
    if not data:
        return None
    end = datetime.strptime(data["termination_time"], "%Y-%m-%dT%H:%M:%S")
    return end.replace(tzinfo=timezone.utc)


def proxy_end() -> datetime:
    chain, _ = load_credential(PROXY, None)
    return min(c.not_valid_after_utc for c in chain)


def check_once() -> int:
    """Delegate if needed; returns how many seconds to wait before the next check."""
    if not PROXY.is_file():
        log.warning("no grid proxy at %s yet", PROXY)
        return RETRY_SECONDS
    now = datetime.now(timezone.utc)
    end = delegation_end()
    # A new delegation cannot outlive the proxy, so only a renewed proxy can extend it.
    reachable = min(now + timedelta(hours=HOURS), proxy_end())
    if end is not None and reachable - end < MIN_GAIN:
        log.info("delegation valid until %s UTC", f"{end:%Y-%m-%d %H:%M}")
        return CHECK_SECONDS
    reason = "none" if end is None else f"ends {end:%Y-%m-%d %H:%M} UTC"
    log.info("delegating (current delegation: %s, can reach %s UTC)", reason, f"{reachable:%Y-%m-%d %H:%M}")
    info = delegate(URL, PROXY, None, timedelta(hours=HOURS))
    log.info("delegated to %s until %s UTC", URL, info.get("termination_time"))
    return CHECK_SECONDS


def main() -> None:
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    log.info("keeping %s delegated to %s (up to %sh, renew to gain %s)", PROXY, URL, HOURS, MIN_GAIN)
    while True:
        try:
            wait = check_once()
        except Exception as exc:  # network, TLS, refusal: try again soon
            # Messages carry URLs and service text only: the proxy's key is never in them.
            log.error("delegation check failed: %s: %s", type(exc).__name__, exc)
            wait = RETRY_SECONDS
        time.sleep(wait)


if __name__ == "__main__":
    main()
