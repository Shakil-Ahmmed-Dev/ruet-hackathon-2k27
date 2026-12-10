import asyncio
import json
from dataclasses import dataclass
from typing import Any, Dict, Optional, Tuple

from compiler import CompilationError, RuleCompiler
from engine import ACK_RESPONSE, BankSession
from validator import validate_event


def canonical_json(obj: Dict[str, Any]) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


@dataclass
class PendingEntry:
    seq: int
    event: Dict[str, Any]
    canonical: str
    future: asyncio.Future


class SessionCoordinator:
    def __init__(self, session_id: str, config: Dict[str, Any], compiler: RuleCompiler) -> None:
        self.session_id = session_id
        self.bank = BankSession(session_id, config)
        self.compiler = compiler
        self.gap_timeout_sec = max(0.0, config["gap_timeout_ms"] / 1000.0)

        self.lock = asyncio.Lock()
        self.next_seq: int = 1
        # seq -> (canonical_payload, status_code, response_body)
        self.completed: Dict[int, Tuple[str, int, Dict[str, Any]]] = {}
        self.pending: Dict[int, PendingEntry] = {}
        self.in_flight: Optional[PendingEntry] = None

        self._draining: bool = False
        self._gap_timer: Optional[asyncio.TimerHandle] = None
        self._gap_target_seq: Optional[int] = None

    def _cancel_gap_timer(self) -> None:
        if self._gap_timer is not None:
            self._gap_timer.cancel()
            self._gap_timer = None
            self._gap_target_seq = None

    def _schedule_gap_timer_locked(self) -> None:
        if not self.pending or self._draining:
            self._cancel_gap_timer()
            return
        if self.next_seq in self.pending:
            self._cancel_gap_timer()
            return
        if self._gap_timer is not None and self._gap_target_seq == self.next_seq:
            return
        self._cancel_gap_timer()
        self._gap_target_seq = self.next_seq
        loop = asyncio.get_running_loop()
        self._gap_timer = loop.call_later(
            self.gap_timeout_sec,
            lambda target=self._gap_target_seq: asyncio.create_task(self._on_gap_timeout(target)),
        )

    async def _on_gap_timeout(self, expected_seq: Optional[int]) -> None:
        async with self.lock:
            if self._gap_target_seq != expected_seq or self.next_seq != expected_seq:
                return
            self._gap_timer = None
            self._gap_target_seq = None
            if not self.pending or self._draining:
                return
            self.next_seq = min(self.pending.keys())
            self._start_drain_locked()

    def _start_drain_locked(self) -> None:
        if not self._draining and self.next_seq in self.pending:
            self._draining = True
            self._cancel_gap_timer()
            asyncio.create_task(self._drain_loop())

    async def _execute_single(self, event: Dict[str, Any]) -> Tuple[int, Dict[str, Any]]:
        etype = event["type"]
        if etype == "SESSION_START":
            try:
                compiled = await self.compiler.compile_ruleset(event["config"]["rules"])
                self.bank.set_ruleset(compiled)
                self.bank.process_event(event)
                return (200, ACK_RESPONSE)
            except CompilationError:
                self.bank.process_event(event)
                return (422, {"error": "COMPILATION_FAILED"})

        if etype == "RULES_UPDATE":
            try:
                compiled = await self.compiler.compile_ruleset(event["rules"])
                self.bank.set_ruleset(compiled)
                self.bank.process_event(event)
                return (200, ACK_RESPONSE)
            except CompilationError:
                self.bank.process_event(event)
                return (422, {"error": "COMPILATION_FAILED"})

        body = self.bank.process_event(event)
        return (200, body)

    async def _drain_loop(self) -> None:
        while True:
            async with self.lock:
                entry = self.pending.pop(self.next_seq, None)
                if entry is None:
                    self.in_flight = None
                    self._draining = False
                    self._schedule_gap_timer_locked()
                    return
                self.in_flight = entry

            try:
                result = await self._execute_single(entry.event)
            except Exception:
                result = (500, {"error": "INTERNAL_ERROR"})

            async with self.lock:
                self.in_flight = None
                self.completed[entry.seq] = (entry.canonical, result[0], result[1])
                self.next_seq = entry.seq + 1
                if not entry.future.done():
                    entry.future.set_result(result)

    async def submit(self, event: Dict[str, Any]) -> Tuple[int, Dict[str, Any]]:
        seq = event["seq"]
        canon = canonical_json(event)

        async with self.lock:
            if seq in self.completed:
                prev_canon, status, body = self.completed[seq]
                if prev_canon == canon:
                    return (status, body)
                return (409, {"error": "PAYLOAD_MISMATCH"})

            if self.in_flight is not None and self.in_flight.seq == seq:
                if self.in_flight.canonical == canon:
                    fut = self.in_flight.future
                else:
                    return (409, {"error": "PAYLOAD_MISMATCH"})
            elif seq in self.pending:
                entry = self.pending[seq]
                if entry.canonical == canon:
                    fut = entry.future
                else:
                    return (409, {"error": "PAYLOAD_MISMATCH"})
            elif seq < self.next_seq:
                return (409, {"error": "STALE_SEQ"})
            else:
                loop = asyncio.get_running_loop()
                fut = loop.create_future()
                self.pending[seq] = PendingEntry(seq=seq, event=event, canonical=canon, future=fut)
                if seq == self.next_seq:
                    self._start_drain_locked()
                else:
                    self._schedule_gap_timer_locked()

        return await fut


class NightWatchManager:
    def __init__(self) -> None:
        self.compiler = RuleCompiler()
        self.sessions: Dict[str, SessionCoordinator] = {}
        self._sessions_lock = asyncio.Lock()

    async def close(self) -> None:
        await self.compiler.close()

    async def handle_event(self, data: Any) -> Tuple[int, Dict[str, Any]]:
        if not isinstance(data, dict):
            return (400, {"error": "MALFORMED_JSON"})

        sid = data.get("session_id")
        etype = data.get("type")

        async with self._sessions_lock:
            known = set(self.sessions.keys())
            coord = self.sessions.get(sid) if isinstance(sid, str) else None
            accounts = coord.bank.accounts if coord is not None else None

        err = validate_event(data, known, accounts)
        if err is not None:
            return (err[0], {"error": err[1]})

        if etype == "SESSION_START":
            async with self._sessions_lock:
                if sid in self.sessions:
                    coord = self.sessions[sid]
                else:
                    coord = SessionCoordinator(sid, data["config"], self.compiler)
                    self.sessions[sid] = coord
            return await coord.submit(data)

        assert coord is not None
        return await coord.submit(data)