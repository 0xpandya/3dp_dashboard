"""Smart-plug power control (python -m quickprint_bridge.power)."""
import asyncio
from pathlib import Path

import httpx
import pytest

from quickprint_bridge import power
from quickprint_bridge.config import PowerConfig, load_power


def fake_plug():
    seen: list[str] = []
    state = {"on": False}

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(str(req.url))
        p, q = req.url.path, dict(req.url.params)
        if p == "/rpc/Switch.Set":
            state["on"] = q["on"] == "true"
            return httpx.Response(200, json={"was_on": not state["on"]})
        if p == "/rpc/Switch.GetStatus":
            return httpx.Response(200, json={"id": 0, "output": state["on"], "apower": 12.5 if state["on"] else 0})
        if p == "/relay/0":
            if "turn" in q:
                state["on"] = q["turn"] == "on"
            return httpx.Response(200, json={"ison": state["on"]})
        if p == "/meter/0":
            return httpx.Response(200, json={"power": 3.0})
        if p == "/cm":
            cmd = q["cmnd"]
            if cmd.endswith(" On"):
                state["on"] = True
            elif cmd.endswith(" Off"):
                state["on"] = False
            return httpx.Response(200, json={"POWER1": "ON" if state["on"] else "OFF"})
        return httpx.Response(404)
    return httpx.MockTransport(handler), seen, state


@pytest.mark.parametrize("kind", ["shelly", "shelly1", "tasmota"])
def test_switch_and_read_each_plug_type(kind):
    async def go():
        transport, seen, state = fake_plug()
        plug = power.Plug(PowerConfig(type=kind, host="10.0.0.9"), transport=transport)
        await plug.switch(True)
        assert state["on"]
        st = await plug.state()
        assert st.on is True
        await plug.switch(False)
        assert (await plug.state()).on is False
        await plug.close()
        return seen
    seen = asyncio.run(go())
    assert all(u.startswith("http://10.0.0.9/") for u in seen)


def test_unreachable_plug_is_a_clear_error():
    async def go():
        def boom(req):
            raise httpx.ConnectError("no route")
        plug = power.Plug(PowerConfig(type="shelly", host="10.0.0.9"), transport=httpx.MockTransport(boom))
        with pytest.raises(power.PowerError, match="not reachable"):
            await plug.switch(True)
        await plug.close()
    asyncio.run(go())


def test_load_power_reads_plugs_and_env_passwords(tmp_path: Path, monkeypatch):
    f = tmp_path / "printers.toml"
    f.write_text("""
[printers.a1]
model = "A1"
[printers.p1s]
model = "P1S"
[printers.p1s.power]
type = "shelly"
host = "192.168.1.61"
[printers.a1mini]
model = "A1 mini"
[printers.a1mini.power]
type = "tapo"
host = "192.168.1.62"
""")
    with pytest.raises(ValueError, match="Tapo"):
        load_power(f)
    monkeypatch.setenv("PLUG_TAPO_USERNAME", "me@example.org")
    monkeypatch.setenv("PLUG_TAPO_PASSWORD", "pw")
    monkeypatch.setenv("PLUG_P1S_PASSWORD", "shellypw")
    plugs = load_power(f)
    assert set(plugs) == {"p1s", "a1mini"}
    assert plugs["p1s"].password == "shellypw" and plugs["a1mini"].username == "me@example.org"


def test_bad_plug_type_is_refused(tmp_path: Path):
    f = tmp_path / "printers.toml"
    f.write_text('[printers.a1]\nmodel = "A1"\n[printers.a1.power]\ntype = "wemo"\nhost = "x"\n')
    with pytest.raises(ValueError, match="power.type"):
        load_power(f)


def test_off_needs_force(tmp_path: Path, capsys):
    f = tmp_path / "printers.toml"
    f.write_text('[printers.a1]\nmodel = "A1"\n[printers.a1.power]\ntype = "shelly"\nhost = "10.0.0.9"\n')
    rc = asyncio.run(power.run("off", ["a1"], f, force=False, wait_s=0))
    assert rc == 2 and "--force" in capsys.readouterr().out
