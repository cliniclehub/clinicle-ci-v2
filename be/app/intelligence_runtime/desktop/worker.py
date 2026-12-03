"""Hosted desktop computer-use worker — session control + evidence without OS automation.

The old product drove a local Electron + cua-driver daemon. Hosted clinicle-ci-v2 cannot
ship that binary path. This worker provides the parity *subset* that still works
server-side:

- start / stop / status for ``session_type=computer``
- hold / release (human takeover gate)
- budgeted actions that record evidence artifacts (screenshots are placeholder PNGs;
  click/type/hotkey are audited step JSON — no real OS input)

Real OS control remains impossible without an external desktop agent; when
``INTELLIGENCE_DESKTOP_ENABLED`` is off, start refuses with a clear message.
"""

from __future__ import annotations

import os
import struct
import threading
import zlib
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, Optional
from uuid import UUID

from app.common.app_logger import get_logger
from app.common.business_exceptions import BadRequestError

class_logger = get_logger(__name__)

DEFAULT_MAX_ACTIONS = 50
SCREEN_WIDTH = 1280
SCREEN_HEIGHT = 800


def desktop_feature_enabled() -> bool:
    return os.getenv("INTELLIGENCE_DESKTOP_ENABLED", "").strip().lower() in ("1", "true", "yes", "on")


class DesktopEngineUnavailable(RuntimeError):
    pass


def placeholder_png(width: int = 64, height: int = 36, rgb: tuple[int, int, int] = (40, 44, 52)) -> bytes:
    """Minimal valid PNG used as screenshot evidence when no OS capture exists."""

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


@dataclass
class DesktopLiveSession:
    session_id: UUID
    organization_id: UUID
    max_actions: int = DEFAULT_MAX_ACTIONS
    actions: int = 0
    held: bool = False
    held_since: Optional[datetime] = None
    screen_width: int = SCREEN_WIDTH
    screen_height: int = SCREEN_HEIGHT
    cursor_x: int = 0
    cursor_y: int = 0
    last_action: Optional[str] = None
    last_action_at: Optional[datetime] = None
    lock: threading.RLock = field(default_factory=threading.RLock)
    started_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))

    def status_dict(self) -> Dict[str, Any]:
        return {
            "engine": "hosted_desktop",
            "held": self.held,
            "heldSince": self.held_since.isoformat() if self.held_since else None,
            "actions": self.actions,
            "actionsRemaining": max(self.max_actions - self.actions, 0),
            "screen": {"width": self.screen_width, "height": self.screen_height},
            "cursor": {"x": self.cursor_x, "y": self.cursor_y},
            "lastAction": self.last_action,
            "lastActionAt": self.last_action_at.isoformat() if self.last_action_at else None,
            "featureEnabled": desktop_feature_enabled(),
        }


class DesktopWorkerRegistry:
    def __init__(self) -> None:
        self._sessions: Dict[UUID, DesktopLiveSession] = {}
        self._lock = threading.RLock()

    def start(
        self, session_id: UUID, organization_id: UUID, *, max_actions: int = DEFAULT_MAX_ACTIONS
    ) -> DesktopLiveSession:
        if not desktop_feature_enabled():
            raise DesktopEngineUnavailable(
                "Desktop computer-use is disabled (set INTELLIGENCE_DESKTOP_ENABLED=true). "
                "Hosted mode records session control and evidence only — no OS input."
            )
        with self._lock:
            existing = self._sessions.get(session_id)
            if existing:
                return existing
            live = DesktopLiveSession(
                session_id=session_id,
                organization_id=organization_id,
                max_actions=max(1, min(max_actions, 500)),
            )
            self._sessions[session_id] = live
            return live

    def get(self, session_id: UUID) -> Optional[DesktopLiveSession]:
        return self._sessions.get(session_id)

    def stop(self, session_id: UUID) -> None:
        with self._lock:
            self._sessions.pop(session_id, None)

    def stop_all(self) -> None:
        with self._lock:
            self._sessions.clear()

    def _require(self, session_id: UUID) -> DesktopLiveSession:
        live = self._sessions.get(session_id)
        if live is None:
            raise BadRequestError("Desktop session is not running")
        return live

    def hold(self, session_id: UUID) -> DesktopLiveSession:
        live = self._require(session_id)
        with live.lock:
            if not live.held:
                live.held = True
                live.held_since = datetime.now(timezone.utc)
            return live

    def release(self, session_id: UUID) -> DesktopLiveSession:
        live = self._require(session_id)
        with live.lock:
            live.held = False
            live.held_since = None
            return live

    def execute(self, session_id: UUID, action: str, args: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """Run a hosted desktop action. Returns a result dict; caller persists artifacts."""
        live = self._require(session_id)
        args = args or {}
        with live.lock:
            if live.held:
                raise BadRequestError("Desktop is held by a person; release control before bot actions")
            if live.actions >= live.max_actions:
                raise BadRequestError("Desktop action budget for this session is exhausted")
            live.actions += 1
            now = datetime.now(timezone.utc)
            live.last_action = action
            live.last_action_at = now
            result: Dict[str, Any] = {"ok": True, "action": action, "engine": "hosted_desktop"}

            if action == "screenshot":
                png = placeholder_png()
                result["png"] = png
                result["mime"] = "image/png"
                result["note"] = "Hosted placeholder screenshot (no OS capture)"
            elif action == "get_screen_size":
                result["width"] = live.screen_width
                result["height"] = live.screen_height
            elif action == "get_cursor_position":
                result["x"] = live.cursor_x
                result["y"] = live.cursor_y
            elif action in ("click", "double_click", "right_click"):
                x = int(args.get("x") if args.get("x") is not None else live.cursor_x)
                y = int(args.get("y") if args.get("y") is not None else live.cursor_y)
                live.cursor_x = max(0, min(x, live.screen_width - 1))
                live.cursor_y = max(0, min(y, live.screen_height - 1))
                result["x"] = live.cursor_x
                result["y"] = live.cursor_y
                result["note"] = "Audited only — no OS pointer event in hosted mode"
            elif action == "type_text":
                text = str(args.get("text") or "")
                result["textLength"] = len(text)
                result["note"] = "Audited only — no OS keystrokes in hosted mode"
            elif action in ("press_key", "hotkey", "scroll", "drag"):
                result["args"] = {k: args.get(k) for k in ("key", "keys", "dx", "dy", "x", "y") if k in args}
                result["note"] = "Audited only — no OS input in hosted mode"
            elif action == "wait":
                ms = max(0, min(int(args.get("ms") or 0), 5_000))
                if ms:
                    threading.Event().wait(ms / 1000.0)
                result["waitedMs"] = ms
            else:
                live.actions -= 1
                raise BadRequestError(f"Unsupported desktop action '{action}'")

            result["step"] = live.actions
            result["status"] = live.status_dict()
            return result


desktop_registry = DesktopWorkerRegistry()
