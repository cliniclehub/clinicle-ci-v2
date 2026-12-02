"""The Python application server for Clinicle Intelligence (be/app/README.md)."""

import os

__version__ = "0.1.0"

# The app sends nothing to LangSmith (DECISIONS 84). LangGraph, which Slice 5f's graphs use, brings LangChain's tracing
# client, turned on by environment variables alone: every one of them is dropped, and tracing is set off, here, before
# any module of the app (so before any of those libraries) is imported. agentplatform/semantic/tracing.py also turns it
# off in the library itself.
for _name in [name for name in os.environ if name.upper().startswith(("LANGSMITH_", "LANGCHAIN_"))]:
    del os.environ[_name]
os.environ["LANGSMITH_TRACING_V2"] = os.environ["LANGCHAIN_TRACING_V2"] = "false"

# onnxruntime (the speech service and the documents engine) writes a device id and a telemetry database under the home
# folder and reaches for the network, unless ORT_DISABLE_TELEMETRY is exactly 1 when it starts (its packaged
# Privacy.md; DECISIONS 104). Set here, before any module of the app can import it, over whatever the caller set; every
# process the app starts inherits it, or imports this package first. An installed project also sets it for every
# interpreter of its environment (../clinicle_app_ort_off.pth).
os.environ["ORT_DISABLE_TELEMETRY"] = "1"
