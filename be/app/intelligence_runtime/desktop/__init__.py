"""Hosted desktop computer-use worker (parity subset without Electron/cua-driver)."""

from app.intelligence_runtime.desktop.worker import (
    DesktopEngineUnavailable,
    DesktopLiveSession,
    DesktopWorkerRegistry,
    desktop_feature_enabled,
    desktop_registry,
)

__all__ = [
    "DesktopEngineUnavailable",
    "DesktopLiveSession",
    "DesktopWorkerRegistry",
    "desktop_feature_enabled",
    "desktop_registry",
]
