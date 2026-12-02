"""Which of the Unicode table sets this process follows: the one a Node of the server's own Unicode version wrote.

The Node server names it in CLINICLE_NODE_UNICODE on the child's environment (be/ai/server/python-app/sidecar.ts),
since the tables are compiled as modules are imported, before the handshake is read; without it (tests and tools) it is
18.0. Import jsunicode, jscasetable and jsnormaltable from here, never from their own modules.
"""

from __future__ import annotations

import os
from typing import Final

# Each Unicode version the app holds tables of, with the ICU a Node of that version carries (sidecar.ts NODE_TABLES).
SUPPORTED: Final = {"17.0": "78.3", "18.0": "79.1"}
UNICODE: Final = os.environ.get("CLINICLE_NODE_UNICODE", "18.0")

if UNICODE == "18.0":
    from . import jscasetable, jsnormaltable, jsunicode
elif UNICODE == "17.0":
    from . import jscasetable17 as jscasetable
    from . import jsnormaltable17 as jsnormaltable
    from . import jsunicode17 as jsunicode
else:
    raise ImportError(
        f"CLINICLE_NODE_UNICODE is {UNICODE!r}: this app holds the tables of Unicode {', '.join(SUPPORTED)} only"
    )

ICU: Final = SUPPORTED[UNICODE]

__all__ = ["ICU", "SUPPORTED", "UNICODE", "jscasetable", "jsnormaltable", "jsunicode"]
