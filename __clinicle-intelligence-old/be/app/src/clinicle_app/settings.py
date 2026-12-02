"""What the app reads from its environment, which the Node server sets (be/ai/server/python-app/sidecar.ts).

The environment is deliberately small: the data folder, the few switches a ported route reads, and the proxy settings
Node's own fetch uses. No credential or token of the server reaches it.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

# be/app/src/clinicle_app/settings.py -> be/
_BE_DIR = Path(__file__).resolve().parents[3]
# The bundled feed the Node server compiles in (be/ai/server/announcements/feed.ts imports this file).
DEFAULT_ANNOUNCEMENTS_BUNDLE = _BE_DIR / "ai" / "announcements" / "announcements.json"


class SettingsError(ValueError):
    pass


@dataclass(frozen=True)
class AppSettings:
    data_dir: Path
    env: Mapping[str, str] = field(default_factory=dict[str, str])
    announcements_bundle: Path = DEFAULT_ANNOUNCEMENTS_BUNDLE

    @classmethod
    def from_environ(cls, environ: Mapping[str, str]) -> AppSettings:
        data_dir = environ.get("OMB_DATA_DIR", "").strip()
        if not data_dir or not Path(data_dir).is_absolute():
            raise SettingsError("OMB_DATA_DIR must be the server's data folder, an absolute path")
        return cls(data_dir=Path(data_dir), env=dict(environ))
