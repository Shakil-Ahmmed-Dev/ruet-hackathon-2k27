import asyncio
import json
import os
import httpx
import pytest
from httpx import ASGITransport

from main import app


@pytest.mark.asyncio
async def test_health():
    async with httpx.AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        r = await client.get("/health")
        assert r.status_code == 200
        assert r.json() == {"status": "ok"}


@pytest.mark.asyncio
async def test_night_0():
    assert os.environ.get("GEMINI_API_KEY"), "Set GEMINI_API_KEY before running!"
    with open("Night_Watch_Night_0.json", "r", encoding="utf-8") as f:
        night = json.load(f)

    deliveries = night["deliveries"]
    by_seq = {d["event"]["seq"]: d for d in deliveries}

    async with httpx.AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # seq 1 & 2 sequential
        for seq in (1, 2):
            d = by_seq[seq]
            r = await client.post("/decide", json=d["event"])
            assert r.status_code == d["status"], f"seq {seq}: {r.text}"
            assert r.json() == d["body"], f"seq {seq}: {r.json()} != {d['body']}"

        # OOO wave: send seq 4, wait 50ms, send seq 3
        async def send_delayed(seq: int, delay: float):
            await asyncio.sleep(delay)
            return await client.post("/decide", json=by_seq[seq]["event"])

        r4, r3 = await asyncio.gather(send_delayed(4, 0.0), send_delayed(3, 0.05))
        assert r4.status_code == 200 and r4.json() == by_seq[4]["body"]
        assert r3.status_code == 200 and r3.json() == by_seq[3]["body"]

        # seq 5, 6, 7 sequential
        for seq in (5, 6, 7):
            d = by_seq[seq]
            r = await client.post("/decide", json=d["event"])
            assert r.status_code == d["status"], f"seq {seq}: {r.text}"
            got = r.json()
            exp = d["body"]
            for key in ("decision", "reason_codes", "matched_rules", "actions", "balance_after", "facts"):
                if key in exp:
                    assert got.get(key) == exp[key], f"seq {seq} key {key}: {got.get(key)} != {exp[key]}"
            if "explanation" in exp:
                assert isinstance(got.get("explanation"), str) and len(got["explanation"]) > 0

        # Idempotency check: replay seq 6
        r6_dup = await client.post("/decide", json=by_seq[6]["event"])
        assert r6_dup.status_code == 200
        assert r6_dup.json()["decision"] == "HOLD"
        assert r6_dup.json()["balance_after"] == 65000

        # Payload mismatch check on seq 6
        bad_6 = dict(by_seq[6]["event"])
        bad_6["amount"] = 99999
        r6_bad = await client.post("/decide", json=bad_6)
        assert r6_bad.status_code == 409
        assert r6_bad.json() == {"error": "PAYLOAD_MISMATCH"}


@pytest.mark.asyncio
async def test_validation_errors():
    async with httpx.AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        r = await client.post("/decide", content=b"{not json")
        assert r.status_code == 400 and r.json() == {"error": "MALFORMED_JSON"}

        r = await client.post("/decide", json=[1, 2, 3])
        assert r.status_code == 400 and r.json() == {"error": "MALFORMED_JSON"}

        r = await client.post("/decide", json={"session_id": "S-NOPE", "seq": 2, "type": "SESSION_END", "ts": "2026-12-10T22:30:00+06:00", "received_at": "2026-12-10T22:30:00+06:00"})
        assert r.status_code == 400 and r.json() == {"error": "UNKNOWN_SESSION"}

        r = await client.post("/decide", json={"session_id": "S-NOPE", "seq": 1, "type": "FAKE_EVENT", "ts": "2026-12-10T22:30:00+06:00", "received_at": "2026-12-10T22:30:00+06:00"})
        assert r.status_code == 400 and r.json() == {"error": "UNKNOWN_TYPE"}