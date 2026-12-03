"""Browser drivers. Playwright runs on one dedicated thread (its sync API is thread-affine
and refuses to run inside an asyncio loop), all calls are marshalled onto it."""

from __future__ import annotations

import threading
from abc import ABC, abstractmethod
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Optional
from uuid import UUID

from app.common.app_logger import get_logger
from app.common.business_exceptions import BadRequestError
from app.intelligence_runtime.browser.policy import (
    MAX_TEXT_CHARS,
    MAX_TYPE_CHARS,
    BrowserPolicy,
    validate_url,
)

class_logger = get_logger(__name__)


class BrowserEngineUnavailable(BadRequestError):
    """Raised when the Playwright engine (or its browser binary) is not installed."""


@dataclass
class DriverStatus:
    url: Optional[str] = None
    title: Optional[str] = None
    engine: str = "none"


class BrowserDriver(ABC):
    engine = "none"

    @abstractmethod
    def navigate(self, url: str) -> DriverStatus: ...

    @abstractmethod
    def click(self, selector: str) -> DriverStatus: ...

    @abstractmethod
    def type_text(self, selector: str, text: str, *, submit: bool = False) -> DriverStatus: ...

    @abstractmethod
    def screenshot(self) -> bytes: ...

    @abstractmethod
    def extract_text(self, selector: Optional[str] = None) -> str: ...

    @abstractmethod
    def status(self) -> DriverStatus: ...

    @abstractmethod
    def close(self) -> None: ...


_pw_executor: Optional[ThreadPoolExecutor] = None
_pw_lock = threading.Lock()
_pw_state: Dict[str, Any] = {}


def _executor() -> ThreadPoolExecutor:
    global _pw_executor
    with _pw_lock:
        if _pw_executor is None:
            _pw_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="playwright")
        return _pw_executor


def _on_pw_thread(fn: Callable[[], Any], timeout: float = 60.0) -> Any:
    return _executor().submit(fn).result(timeout=timeout)


def _pw_browser(headless: bool) -> Any:
    """Called on the Playwright thread only."""
    browser = _pw_state.get("browser")
    if browser is not None and browser.is_connected():
        return browser
    try:
        from playwright.sync_api import sync_playwright  # type: ignore
    except ImportError as exc:
        raise BrowserEngineUnavailable(
            "Playwright is not installed (pip install -r requirements-browser.txt && playwright install chromium)"
        ) from exc
    if "pw" not in _pw_state:
        _pw_state["pw"] = sync_playwright().start()
    try:
        browser = _pw_state["pw"].chromium.launch(headless=headless)
    except Exception as exc:  # noqa: BLE001
        raise BrowserEngineUnavailable("Chromium is not installed (run: playwright install chromium)") from exc
    _pw_state["browser"] = browser
    return browser


class PlaywrightDriver(BrowserDriver):
    engine = "playwright"

    def __init__(self, policy: BrowserPolicy):
        self.policy = policy
        self._context: Any = None
        self._page: Any = None
        self._checked_hosts: Dict[str, bool] = {}
        _on_pw_thread(self._open)

    def _guard_request(self, route: Any) -> None:
        url = route.request.url
        if url.startswith(("data:", "blob:", "about:")):
            route.continue_()
            return
        host = url.split("/")[2] if "//" in url else url
        allowed = self._checked_hosts.get(host)
        if allowed is None:
            try:
                validate_url(url, self.policy)
                allowed = True
            except BadRequestError:
                allowed = False
            self._checked_hosts[host] = allowed
        if allowed:
            route.continue_()
        else:
            route.abort("blockedbyclient")

    def _open(self) -> None:
        browser = _pw_browser(self.policy.headless)
        self._context = browser.new_context(
            viewport={"width": self.policy.viewport_width, "height": self.policy.viewport_height},
            accept_downloads=False,
            java_script_enabled=True,
            service_workers="block",
        )
        self._context.set_default_timeout(self.policy.action_timeout_ms)
        self._context.route("**/*", self._guard_request)
        self._page = self._context.new_page()

    def _status(self) -> DriverStatus:
        return DriverStatus(url=self._page.url, title=(self._page.title() or "")[:500], engine=self.engine)

    def navigate(self, url: str) -> DriverStatus:
        checked = validate_url(url, self.policy)

        def run() -> DriverStatus:
            self._page.goto(checked, wait_until="domcontentloaded")
            return self._status()

        return _on_pw_thread(run)

    def click(self, selector: str) -> DriverStatus:
        def run() -> DriverStatus:
            self._page.click(selector)
            return self._status()

        return _on_pw_thread(run)

    def type_text(self, selector: str, text: str, *, submit: bool = False) -> DriverStatus:
        text = text[:MAX_TYPE_CHARS]

        def run() -> DriverStatus:
            self._page.fill(selector, text)
            if submit:
                self._page.press(selector, "Enter")
            return self._status()

        return _on_pw_thread(run)

    def screenshot(self) -> bytes:
        return _on_pw_thread(lambda: self._page.screenshot(type="png"))

    def extract_text(self, selector: Optional[str] = None) -> str:
        def run() -> str:
            target = self._page.locator(selector or "body")
            return (target.first.inner_text() or "")[:MAX_TEXT_CHARS]

        return _on_pw_thread(run)

    def status(self) -> DriverStatus:
        return _on_pw_thread(self._status)

    def close(self) -> None:
        def run() -> None:
            if self._context is not None:
                self._context.close()

        try:
            _on_pw_thread(run, timeout=15.0)
        except Exception:  # noqa: BLE001
            class_logger.get_method_logger("close").warning("Browser close failed", exc_info=True)


DriverFactory = Callable[[BrowserPolicy], BrowserDriver]
_driver_factory: DriverFactory = lambda policy: PlaywrightDriver(policy)  # noqa: E731


def set_driver_factory(factory: Optional[DriverFactory]) -> None:
    """Test hook: inject a fake driver; None restores Playwright."""
    global _driver_factory
    _driver_factory = factory or (lambda policy: PlaywrightDriver(policy))


@dataclass
class LiveSession:
    session_id: UUID
    driver: BrowserDriver
    policy: BrowserPolicy
    actions: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock)


class SessionRegistry:
    """In-process registry of live browser sessions (one worker; see SDD for scaling notes)."""

    def __init__(self) -> None:
        self._live: Dict[UUID, LiveSession] = {}
        self._lock = threading.Lock()

    def start(self, session_id: UUID, policy: BrowserPolicy) -> LiveSession:
        with self._lock:
            existing = self._live.get(session_id)
            if existing:
                return existing
        driver = _driver_factory(policy)
        live = LiveSession(session_id=session_id, driver=driver, policy=policy)
        with self._lock:
            self._live[session_id] = live
        return live

    def get(self, session_id: UUID) -> Optional[LiveSession]:
        with self._lock:
            return self._live.get(session_id)

    def stop(self, session_id: UUID) -> bool:
        with self._lock:
            live = self._live.pop(session_id, None)
        if live is None:
            return False
        live.driver.close()
        return True

    def stop_all(self) -> None:
        with self._lock:
            ids = list(self._live.keys())
        for session_id in ids:
            self.stop(session_id)

    def active_ids(self) -> list[UUID]:
        with self._lock:
            return list(self._live.keys())


registry = SessionRegistry()
