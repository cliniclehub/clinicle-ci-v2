"""The speech service: `GET /health` and `POST /v1/transcribe` (SPEC.md C-3.3). The only caller is the Node server,
which authenticates with a shared bearer secret and sends the options as JSON in one header.

The body is a raw WAV read into memory under a cap (no multipart, so Starlette never spools it to disk). The log gets
one line per request: the status, the clip's seconds, the chunk count and the milliseconds, and never text, audio,
options or a key."""

from __future__ import annotations

import asyncio
import hmac
import logging
import sys
import time
from collections.abc import AsyncGenerator, Mapping
from contextlib import asynccontextmanager
from typing import Final

import httpx
import uvicorn
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from clinicle_app import __version__
from clinicle_app.core.errors import error_body

from .audio import RATE, BadAudio, TooLong, UnsupportedAudio, max_body_bytes, read_wav
from .models import Lid, Vad
from .options import SUPPORTED_LANGUAGES, OptionsError, ServiceSettings, SettingsError, parse_options
from .pipeline import LidModel, VadModel, plan_chunks
from .stt import SttClient, SttFailed, SttUnavailable
from .text import PhraseList, clean

SERVICE_NAME: Final = "clinicle-speech"
OPTIONS_HEADER: Final = "x-clinicle-speech-options"
KEY_HEADER: Final = "x-clinicle-stt-key"

_logger = logging.getLogger("clinicle_app.speech")


def _refusal(status: int, code: str, message: str, params: Mapping[str, str | int] | None = None) -> JSONResponse:
    return JSONResponse(error_body(message, params=params, code=code), status_code=status)


def create_app(
    settings: ServiceSettings, vad: VadModel, lid: LidModel, http_transport: httpx.AsyncBaseTransport | None = None
) -> Starlette:
    phrases = PhraseList(settings.lists_dir)
    token = settings.token.encode()
    clients: list[SttClient] = []

    @asynccontextmanager
    async def lifespan(_: Starlette) -> AsyncGenerator[None]:
        # timeout=None: the one asyncio.timeout around a request is the bound (stt.py). trust_env=False: audio goes to
        # options.stt.url only, never through a proxy or netrc login from the environment, a hop Node never judged.
        async with httpx.AsyncClient(transport=http_transport, timeout=None, trust_env=False) as http:  # noqa: S113
            clients.append(SttClient(http))
            yield
        clients.clear()

    async def health(_: Request) -> Response:
        return JSONResponse(
            {
                "ok": True,
                "service": SERVICE_NAME,
                "version": __version__,
                "supportedLanguages": list(SUPPORTED_LANGUAGES),
            }
        )

    async def transcribe(request: Request) -> Response:
        started = time.monotonic()
        chunks, seconds = 0, 0.0

        def done(response: Response) -> Response:
            _logger.info(
                "transcribe %d seconds=%.2f chunks=%d ms=%d",
                response.status_code,
                seconds,
                chunks,
                (time.monotonic() - started) * 1000,
            )
            return response

        sent = request.headers.get("authorization", "")
        if not (sent.startswith("Bearer ") and hmac.compare_digest(sent[7:].encode(), token)):
            return done(_refusal(401, "speech.unauthorized", "Not authorized"))
        try:
            options = parse_options(request.headers.get(OPTIONS_HEADER, ""))
        except OptionsError as e:
            return done(_refusal(400, "speech.bad-options", "Bad speech options", {"field": e.field}))
        if request.headers.get("content-type", "").split(";")[0].strip().lower() != "audio/wav":
            return done(_refusal(415, "speech.unsupported-audio", "Send 16 kHz mono 16-bit WAV audio"))
        cap = max_body_bytes(options.max_seconds)
        too_long = _refusal(413, "speech.too-long", "The clip is too long", {"maxSeconds": options.max_seconds})
        if int(request.headers.get("content-length") or 0) > cap:
            return done(too_long)
        body = bytearray()
        async for part in request.stream():
            body += part
            if len(body) > cap:
                return done(too_long)
        try:
            async with asyncio.timeout(options.timeout_ms / 1000):
                samples = read_wav(bytes(body), options.max_seconds)
                seconds = len(samples) / RATE
                plan = await run_in_threadpool(plan_chunks, samples, vad, lid, options)
                chunks = len(plan)
                texts = await clients[0].transcribe(plan, options.stt, request.headers.get(KEY_HEADER), options)
                text = clean(texts, options, phrases)
        except UnsupportedAudio:
            return done(_refusal(415, "speech.unsupported-audio", "Send 16 kHz mono 16-bit WAV audio"))
        except TooLong:
            return done(too_long)
        except BadAudio:
            return done(_refusal(400, "speech.bad-audio", "The audio could not be read"))
        except SttUnavailable:
            return done(_refusal(503, "speech.stt-unavailable", "The speech engine is not reachable"))
        except SttFailed as e:
            return done(_refusal(502, "speech.stt-failed", "The speech engine failed", {"status": e.status}))
        except TimeoutError:
            return done(_refusal(504, "speech.timeout", "Transcription took too long"))
        answer = {"text": text, "languages": [lang for _, lang in plan], "seconds": round(seconds, 2), "chunks": chunks}
        return done(JSONResponse(answer))

    return Starlette(
        routes=[Route("/health", health), Route("/v1/transcribe", transcribe, methods=["POST"])], lifespan=lifespan
    )


def main(env: Mapping[str, str]) -> int:
    """Start the service. Exits 2, with a message on stderr, when the environment is wrong or a model does not load."""
    try:
        settings = ServiceSettings.from_environ(env)
        models = Vad(settings.vad_model, settings.vad_threads), Lid(settings.lid_model, settings.lid_threads)
    except SettingsError as e:
        print(f"clinicle-speech: {e}", file=sys.stderr)
        return 2
    except Exception as e:  # onnxruntime raises its own types for a file it can't load
        print(f"clinicle-speech: a model could not be loaded: {type(e).__name__}", file=sys.stderr)
        return 2
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    # ws: no websocket is served, whatever packages are installed.
    uvicorn.run(
        create_app(settings, *models), host=settings.host, port=settings.port, workers=1, access_log=False, ws="none"
    )
    return 0
