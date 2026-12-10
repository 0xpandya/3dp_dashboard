"""
Admin notifications.

Default: ntfy.sh (https://ntfy.sh). Admins install the ntfy app and subscribe to
the topic set in the admin Settings page (stored in settings_private.ntfy_topic;
NTFY_TOPIC in .env is a fallback). Pick a long, unguessable topic name: anyone
who knows it can read the messages.

Alternative: Telegram bot. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in the
bridge .env (see docs/notifications.md). Both can be on at once.

The admin dashboard also shows a realtime badge + sound for new requests,
independent of this module.

Notification failures are logged and never break the bridge loop.
"""
from __future__ import annotations

import logging
from typing import Optional

import httpx

log = logging.getLogger(__name__)


class Notifier:
    def __init__(self, ntfy_server: str = "https://ntfy.sh", ntfy_topic: Optional[str] = None,
                 telegram_bot_token: Optional[str] = None, telegram_chat_id: Optional[str] = None,
                 app_url: Optional[str] = None):
        self.ntfy_server = ntfy_server.rstrip("/")
        self.ntfy_topic = ntfy_topic
        self.telegram_bot_token = telegram_bot_token
        self.telegram_chat_id = telegram_chat_id
        self.app_url = app_url
        self.http = httpx.AsyncClient(timeout=10)
        self.sent: list[tuple[str, str]] = []   # kept for tests / debugging

    def configure(self, ntfy_topic: Optional[str], ntfy_server: Optional[str] = None) -> None:
        """Called by the bridge when admins change the topic in Settings."""
        if ntfy_topic:
            self.ntfy_topic = ntfy_topic
        if ntfy_server:
            self.ntfy_server = ntfy_server.rstrip("/")

    async def send(self, title: str, message: str, priority: str = "default", tags: str = "") -> None:
        self.sent.append((title, message))
        log.info("notify: %s - %s", title, message)
        if self.ntfy_topic:
            try:
                headers = {"Title": title.encode("utf-8"), "Priority": priority}
                if tags:
                    headers["Tags"] = tags
                if self.app_url:
                    headers["Click"] = self.app_url + "#/admin"
                r = await self.http.post(f"{self.ntfy_server}/{self.ntfy_topic}",
                                         content=message.encode("utf-8"), headers=headers)
                r.raise_for_status()
            except Exception as e:  # noqa: BLE001
                log.warning("ntfy failed: %s", e)
        if self.telegram_bot_token and self.telegram_chat_id:
            try:
                r = await self.http.post(
                    f"https://api.telegram.org/bot{self.telegram_bot_token}/sendMessage",
                    json={"chat_id": self.telegram_chat_id, "text": f"{title}\n{message}",
                          "disable_web_page_preview": True})
                r.raise_for_status()
            except Exception as e:  # noqa: BLE001
                log.warning("telegram failed: %s", str(e).replace(self.telegram_bot_token, "***"))

    async def close(self) -> None:
        await self.http.aclose()
