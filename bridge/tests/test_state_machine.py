import pytest

from quickprint_bridge.state_machine import (ACTIVE, TERMINAL, InvalidTransition, Status, can_transition,
                                             check_transition)


def test_happy_path():
    path = ["pending", "approved", "printing", "done"]
    for a, b in zip(path, path[1:]):
        assert can_transition(a, b)


def test_requeue_and_reapprove():
    assert can_transition("approved", "queued")
    assert can_transition("queued", "approved")


@pytest.mark.parametrize("terminal", ["done", "rejected", "stopped", "failed"])
def test_terminal_states_are_final(terminal):
    for s in Status:
        if s.value != terminal:
            assert not can_transition(terminal, s)


@pytest.mark.parametrize("a,b", [("pending", "printing"), ("pending", "done"), ("printing", "pending"),
                                 ("printing", "approved"), ("queued", "printing"), ("approved", "rejected")])
def test_illegal(a, b):
    assert not can_transition(a, b)
    with pytest.raises(InvalidTransition):
        check_transition(a, b)


def test_same_state_is_noop():
    assert can_transition("printing", "printing")


def test_sets():
    assert TERMINAL == {Status.DONE, Status.REJECTED, Status.STOPPED, Status.FAILED}
    assert Status.PENDING in ACTIVE and Status.DONE not in ACTIVE


def test_matches_sql_definition():
    """The SQL function must list exactly the same transitions."""
    import re
    from pathlib import Path
    sql = (Path(__file__).resolve().parents[2] / "supabase" / "schema.sql").read_text()
    body = sql[sql.index("request_transition_allowed"):]
    body = body[:body.index("$$;")]
    pairs = set(re.findall(r"\('(\w+)','(\w+)'\)", body))
    from quickprint_bridge.state_machine import TRANSITIONS
    py = {(a.value, b.value) for a, nxt in TRANSITIONS.items() for b in nxt}
    assert pairs == py
