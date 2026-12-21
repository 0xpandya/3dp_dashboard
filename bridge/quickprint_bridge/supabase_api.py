"""
Small Supabase client for the bridge: PostgREST (tables), Storage, and a
Realtime listener.

Design choice: Realtime is used only as a *wake-up signal*. When any watched
table changes, the bridge loop wakes and re-reads the rows it cares about over
REST. If the websocket drops, the loop still polls every POLL_INTERVAL seconds,
so a broken realtime connection can delay things by a few seconds but never
loses a job or a stop request.

The bridge authenticates with the service-role key (bypasses RLS). Keep that
key on the bridge machine only.
"""
from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Iterable, Optional
from urllib.parse import quote

import httpx

log = logging.getLogger(__name__)


class SupabaseError(RuntimeError):
    pass


class SupabaseClient:
    def __init__(self, url: str, key: str, timeout: float = 15.0):
        self.url = url.rstrip("/")
        self.key = key
        self.http = httpx.AsyncClient(
            timeout=timeout,
            headers={"apikey": key, "Authorization": f"Bearer {key}"},
        )

    async def close(self) -> None:
        await self.http.aclose()

    # --- PostgREST ------------------------------------------------------------
    async def select(self, table: str, query: str = "select=*") -> list[dict[str, Any]]:
        r = await self.http.get(f"{self.url}/rest/v1/{table}?{query}")
        self._raise(r)
        return r.json()

    async def select_one(self, table: str, query: str) -> Optional[dict[str, Any]]:
        rows = await self.select(table, query + "&limit=1")
        return rows[0] if rows else None

    async def update(self, table: str, filters: str, values: dict[str, Any]) -> list[dict[str, Any]]:
        """PATCH rows matching `filters` (PostgREST syntax, e.g. 'id=eq.5&status=eq.approved').
        Returns the updated rows; an empty list means nothing matched (useful for
        compare-and-set style idempotent updates)."""
        r = await self.http.patch(f"{self.url}/rest/v1/{table}?{filters}", json=values,
                                  headers={"Prefer": "return=representation"})
        self._raise(r)
        return r.json()

    async def rpc(self, fn: str, args: dict[str, Any]) -> Any:
        """Call a Postgres function (POST /rest/v1/rpc/<fn>)."""
        r = await self.http.post(f"{self.url}/rest/v1/rpc/{fn}", json=args)
        self._raise(r)
        return r.json() if r.content else None

    async def insert(self, table: str, row: dict[str, Any] | list[dict[str, Any]]) -> None:
        r = await self.http.post(f"{self.url}/rest/v1/{table}", json=row, headers={"Prefer": "return=minimal"})
        self._raise(r)

    async def upsert(self, table: str, row: dict[str, Any], on_conflict: str = "id") -> None:
        r = await self.http.post(f"{self.url}/rest/v1/{table}?on_conflict={on_conflict}", json=row,
                                 headers={"Prefer": "resolution=merge-duplicates,return=minimal"})
        self._raise(r)

    # --- Storage ----------------------------------------------------------------
    async def upload(self, bucket: str, path: str, data: bytes, content_type: str = "image/jpeg") -> str:
        r = await self.http.post(f"{self.url}/storage/v1/object/{bucket}/{quote(path)}", content=data,
                                 headers={"Content-Type": content_type, "x-upsert": "true"})
        self._raise(r)
        return path

    async def download(self, bucket: str, path: str) -> bytes:
        r = await self.http.get(f"{self.url}/storage/v1/object/{bucket}/{quote(path)}", timeout=120)
        self._raise(r)
        return r.content

    async def list_files(self, bucket: str, prefix: str = "") -> list[dict[str, Any]]:
        """Objects directly under `prefix` (no recursion). Folders come back with id None."""
        out: list[dict[str, Any]] = []
        offset = 0
        while True:
            r = await self.http.post(f"{self.url}/storage/v1/object/list/{bucket}",
                                     json={"prefix": prefix, "limit": 1000, "offset": offset,
                                           "sortBy": {"column": "name", "order": "asc"}})
            self._raise(r)
            page = r.json()
            out.extend(page)
            if len(page) < 1000:
                return out
            offset += 1000

    async def remove_files(self, bucket: str, paths: list[str]) -> None:
        """Delete objects (Storage API: DELETE /object/{bucket} with a list of paths)."""
        for i in range(0, len(paths), 100):
            r = await self.http.request("DELETE", f"{self.url}/storage/v1/object/{bucket}",
                                        json={"prefixes": paths[i:i + 100]})
            self._raise(r)

    def public_url(self, bucket: str, path: str) -> str:
        return f"{self.url}/storage/v1/object/public/{bucket}/{quote(path)}"

    @staticmethod
    def _raise(r: httpx.Response) -> None:
        if r.status_code >= 400:
            raise SupabaseError(f"{r.request.method} {r.request.url.path}: {r.status_code} {r.text[:300]}")


class RealtimeListener:
    """Minimal Supabase Realtime (Phoenix channels) client that sets `wake` on any change."""

    def __init__(self, url: str, key: str, tables: Iterable[str], wake: asyncio.Event):
        ws_base = url.replace("https://", "wss://").replace("http://", "ws://")
        self.ws_url = f"{ws_base}/realtime/v1/websocket?apikey={key}&vsn=1.0.0"
        self.key = key
        self.tables = list(tables)
        self.wake = wake
        self.connected = False
        self._ref = 0

    def _next_ref(self) -> str:
        self._ref += 1
        return str(self._ref)

    async def run_forever(self) -> None:
        import websockets

        backoff = 1.0
        while True:
            try:
                async with websockets.connect(self.ws_url, ping_interval=None, open_timeout=15) as ws:
                    join = {
                        "topic": "realtime:quickprint-bridge",
                        "event": "phx_join",
                        "payload": {
                            "config": {
                                "broadcast": {"self": False}, "presence": {"key": ""},
                                "postgres_changes": [{"event": "*", "schema": "public", "table": t}
                                                     for t in self.tables],
                            },
                            "access_token": self.key,
                        },
                        "ref": self._next_ref(),
                    }
                    await ws.send(json.dumps(join))
                    self.connected = True
                    backoff = 1.0
                    log.info("realtime connected (%s)", ", ".join(self.tables))
                    hb = asyncio.create_task(self._heartbeat(ws))
                    try:
                        async for raw in ws:
                            msg = json.loads(raw)
                            ev = msg.get("event")
                            if ev == "postgres_changes":
                                self.wake.set()
                            elif ev == "phx_reply" and msg.get("payload", {}).get("status") == "error":
                                log.error("realtime join error: %s", msg.get("payload"))
                            elif ev in ("phx_error", "phx_close"):
                                log.warning("realtime channel %s", ev)
                                break
                    finally:
                        hb.cancel()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001 - reconnect on anything
                log.warning("realtime disconnected: %s (retry in %.0fs; polling continues)", e, backoff)
            self.connected = False
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 60)

    async def _heartbeat(self, ws) -> None:
        while True:
            await asyncio.sleep(25)
            await ws.send(json.dumps({"topic": "phoenix", "event": "heartbeat", "payload": {},
                                      "ref": self._next_ref()}))
