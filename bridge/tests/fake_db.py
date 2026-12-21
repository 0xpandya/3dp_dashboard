"""In-memory stand-in for SupabaseClient that understands the small subset of
PostgREST query syntax the bridge uses. Enforces the request state machine and
the one-active-job-per-printer rule like the real database does."""
from __future__ import annotations

import copy
import itertools
from datetime import datetime, timezone
from typing import Any

from quickprint_bridge.state_machine import can_transition
from quickprint_bridge.supabase_api import SupabaseError


def _s(v: Any) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    return str(v)


class FakeDB:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {k: [] for k in (
            "settings", "settings_private", "printers", "designs", "print_requests", "audit_log",
            "bridge_status", "profiles", "bridge_secrets", "bambuddy_status")}
        self.storage: dict[str, bytes] = {}
        self.storage_created: dict[str, str] = {}   # "bucket/path" -> ISO time (default: long ago)
        self._ids = itertools.count(1)
        self.lease = {"holder": None, "expires": 0.0}   # bridge_lease, times from time.time()
        self.lease_missing = False                      # True: database without claim_bridge_lease()

    # --- seeding -------------------------------------------------------------
    def add(self, table: str, **row) -> dict:
        if "id" not in row:
            row["id"] = next(self._ids)
        self.tables[table].append(row)
        return row

    def request(self, design_id: int, maker="Mo", status="pending", **kw) -> dict:
        row = dict(maker_name=maker, design_id=design_id, status=status,
                   created_at=datetime.now(timezone.utc).isoformat(), printer_id=None,
                   control_requested=None, reason=None, progress=0, attempts=0, approved_at=None,
                   started_at=None, approved_via=None)
        row.update(kw)
        return self.add("print_requests", **row)

    def get(self, table: str, id_: Any) -> dict:
        return next(r for r in self.tables[table] if r["id"] == id_)

    # --- query parsing ---------------------------------------------------------
    def _filter(self, table: str, query: str) -> tuple[list[dict], dict[str, str]]:
        opts: dict[str, str] = {}
        rows = self.tables[table]
        for part in filter(None, query.split("&")):
            k, v = part.split("=", 1)
            if k in ("select", "order", "limit", "on_conflict"):
                opts[k] = v
                continue
            op, _, val = v.partition(".")
            if op == "eq":
                rows = [r for r in rows if _s(r.get(k)) == val]
            elif op == "gt":
                rows = [r for r in rows if r.get(k) is not None and float(r[k]) > float(val)]
            elif op == "in":
                vals = val.strip("()").split(",")
                rows = [r for r in rows if _s(r.get(k)) in vals]
            else:
                raise NotImplementedError(op)
        return rows, opts

    async def select(self, table: str, query: str = "select=*") -> list[dict]:
        rows, opts = self._filter(table, query)
        rows = [copy.deepcopy(r) for r in rows]
        if "order" in opts:
            col, _, direction = opts["order"].partition(".")
            rows.sort(key=lambda r: (r.get(col) is None, _s(r.get(col)) if not isinstance(r.get(col), int)
                                     else r.get(col)), reverse=direction == "desc")
        if "design:designs" in opts.get("select", ""):
            for r in rows:
                r["design"] = copy.deepcopy(next((d for d in self.tables["designs"] if d["id"] == r["design_id"]), None))
        if "limit" in opts:
            rows = rows[: int(opts["limit"])]
        return rows

    async def select_one(self, table: str, query: str):
        rows = await self.select(table, query + "&limit=1")
        return rows[0] if rows else None

    async def update(self, table: str, filters: str, values: dict) -> list[dict]:
        rows, _ = self._filter(table, filters)
        out = []
        for r in rows:
            if table == "print_requests" and "status" in values:
                if not can_transition(r["status"], values["status"]):
                    raise SupabaseError(f"Invalid request status change {r['status']} -> {values['status']}")
                if values["status"] in ("approved", "printing"):
                    pid = values.get("printer_id", r.get("printer_id"))
                    clash = [o for o in self.tables[table] if o is not r and o.get("printer_id") == pid
                             and o["status"] in ("approved", "printing")]
                    if clash:
                        raise SupabaseError("duplicate key value violates one_active_job_per_printer")
            r.update(copy.deepcopy(values))
            out.append(copy.deepcopy(r))
        return out

    async def insert(self, table: str, row) -> None:
        for r in row if isinstance(row, list) else [row]:
            self.add(table, **copy.deepcopy(r))

    async def upsert(self, table: str, row: dict, on_conflict: str = "id") -> None:
        existing = [r for r in self.tables[table] if r.get(on_conflict) == row.get(on_conflict)]
        if existing:
            existing[0].update(copy.deepcopy(row))
        else:
            self.add(table, **copy.deepcopy(row))

    async def upload(self, bucket: str, path: str, data: bytes, content_type: str = "") -> str:
        self.storage[f"{bucket}/{path}"] = data
        return path

    async def download(self, bucket: str, path: str) -> bytes:
        return self.storage[f"{bucket}/{path}"]

    async def list_files(self, bucket: str, prefix: str = "") -> list[dict]:
        out = []
        for k, v in self.storage.items():
            b, _, path = k.partition("/")
            if b != bucket or not path.startswith(prefix):
                continue
            rest = path[len(prefix):]
            if "/" in rest:
                folder = rest.split("/", 1)[0]
                if not any(o["name"] == folder for o in out):
                    out.append({"name": folder, "id": None, "metadata": None})
            else:
                out.append({"name": rest, "id": rest, "metadata": {"eTag": str(hash(v)), "size": len(v)},
                            "created_at": self.storage_created.get(k, "2020-01-01T00:00:00+00:00")})
        return out

    async def remove_files(self, bucket: str, paths: list[str]) -> None:
        for p in paths:
            self.storage.pop(f"{bucket}/{p}", None)

    def public_url(self, bucket: str, path: str) -> str:
        return f"http://x/storage/v1/object/public/{bucket}/{path}"

    async def rpc(self, fn: str, args: dict) -> Any:
        import time
        if self.lease_missing:
            raise SupabaseError(f"POST /rest/v1/rpc/{fn}: 404 {{\"code\":\"PGRST202\"}}")
        now = time.time()
        if fn == "claim_bridge_lease":
            l = self.lease
            if l["holder"] in (None, args["p_holder"]) or l["expires"] < now:
                l.update(holder=args["p_holder"], expires=now + args["p_ttl_s"])
                return {"held": True, "holder": l["holder"]}
            return {"held": False, "holder": l["holder"]}
        if fn == "release_bridge_lease":
            if self.lease["holder"] == args["p_holder"]:
                self.lease["expires"] = now - 1
            return None
        raise NotImplementedError(fn)

    async def close(self) -> None:
        pass
