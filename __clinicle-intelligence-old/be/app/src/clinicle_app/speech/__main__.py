"""`python -m clinicle_app.speech`: run the speech service (service.py)."""

import os
import sys

from .service import main

sys.exit(main(os.environ))
