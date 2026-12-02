"""Speech to text: a WAV clip in, the text out. Silero finds the speech, VoxLingua107 tells Arabic from English per
stretch when asked to, and a vLLM server (OpenAI-style /audio/transcriptions) writes each <= 32 s chunk.

Every threshold and endpoint arrives with the request (`options.py`); the package holds no per-installation setting.
Needs the `speech` extra (numpy, onnxruntime), except `options` and `text`.
"""
