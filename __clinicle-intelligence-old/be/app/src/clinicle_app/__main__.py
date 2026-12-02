"""`python -m clinicle_app`: run as the Node server's child (sidecar.py)."""

import sys

from .sidecar import main

sys.exit(main())
