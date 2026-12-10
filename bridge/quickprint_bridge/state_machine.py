"""
Print request state machine.

This MUST match `public.request_transition_allowed` in supabase/schema.sql and
`TRANSITIONS` in web/src/logic/status.ts. The database enforces it with a
trigger; the bridge checks it too so it never even attempts an illegal change.

    pending  -> approved | rejected | stopped
    approved -> printing | queued | failed | stopped
    queued   -> approved | rejected | stopped
    printing -> done | failed | stopped
    done, rejected, stopped, failed: terminal
"""
from __future__ import annotations

from enum import Enum


class Status(str, Enum):
    PENDING = "pending"
    APPROVED = "approved"
    QUEUED = "queued"
    PRINTING = "printing"
    DONE = "done"
    REJECTED = "rejected"
    STOPPED = "stopped"
    FAILED = "failed"


TRANSITIONS: dict[Status, frozenset[Status]] = {
    Status.PENDING: frozenset({Status.APPROVED, Status.REJECTED, Status.STOPPED}),
    Status.APPROVED: frozenset({Status.PRINTING, Status.QUEUED, Status.FAILED, Status.STOPPED}),
    Status.QUEUED: frozenset({Status.APPROVED, Status.REJECTED, Status.STOPPED}),
    Status.PRINTING: frozenset({Status.DONE, Status.FAILED, Status.STOPPED}),
    Status.DONE: frozenset(),
    Status.REJECTED: frozenset(),
    Status.STOPPED: frozenset(),
    Status.FAILED: frozenset(),
}

TERMINAL = frozenset(s for s, nxt in TRANSITIONS.items() if not nxt)
ACTIVE = frozenset({Status.PENDING, Status.APPROVED, Status.QUEUED, Status.PRINTING})


class InvalidTransition(ValueError):
    pass


def can_transition(current: str | Status, new: str | Status) -> bool:
    cur, nxt = Status(current), Status(new)
    return cur == nxt or nxt in TRANSITIONS[cur]


def check_transition(current: str | Status, new: str | Status) -> Status:
    if not can_transition(current, new):
        raise InvalidTransition(f"{Status(current).value} -> {Status(new).value} is not allowed")
    return Status(new)
