"""Features written in Python, each a route group `feature-<name>` of its own.

The Node server forwards a group (be/ai/server/python-app/groups.ts `featureGroup`) only while OMB_PYTHON_ROUTES names
it, and the app serves its routes only when the launch line names it too (sidecar.py `build_services`), so a feature
that is off has no route and no database.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Final

from starlette.routing import Route

from . import notes

# A new feature adds its line here: the group's name, and what builds its routes from the data folder.
FEATURES: Final[Mapping[str, Callable[[Path], list[Route]]]] = {"feature-notes": notes.routes}
