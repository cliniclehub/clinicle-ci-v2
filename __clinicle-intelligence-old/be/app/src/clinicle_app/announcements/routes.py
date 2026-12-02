"""`/api/announcements`: a port of be/ai/server/routes/announcements.ts.

GET answers the cards whose time has not passed, the same for every signed-in page (the Node server's gate lets a
Team Cloud's members read it, request-auth.ts). Any other method answers 405 "Use GET.", which only an admin reaches:
the gate requires admin scope for every other method. HEAD stays with the Node handler (groups.ts says why).
"""

from __future__ import annotations

from collections.abc import Sequence

from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from ..core.js_response import JsJSONResponse
from .schema import Card
from .store import AnnouncementStore

ANNOUNCEMENTS_PATH = "/api/announcements"


class AnnouncementsEndpoint:
    """An ASGI app rather than a function, so Starlette routes every method here (a function endpoint gets GET only)."""

    def __init__(self, store: AnnouncementStore) -> None:
        self.store = store
        self._last: tuple[Sequence[Card], bool, bytes] | None = None

    async def respond(self, request: Request) -> Response:
        if request.method != "GET":
            return JsJSONResponse({"error": "Use GET."}, status_code=405)
        cards = await self.store.cards_for_page()
        disabled = self.store.disabled
        last = self._last
        if last is not None and last[1] == disabled and _same_cards(last[0], cards):
            return Response(last[2], media_type=JsJSONResponse.media_type)
        body: dict[str, object] = {"cards": cards}
        if disabled:
            body["disabled"] = True
        response = JsJSONResponse(body)
        self._last = (cards, disabled, bytes(response.body))
        return response

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = await self.respond(Request(scope, receive))
        await response(scope, receive, send)


def _same_cards(sent: Sequence[Card], cards: Sequence[Card]) -> bool:
    """The same card objects, in the same order: a feed's cards are never changed once read."""
    return len(sent) == len(cards) and all(old is new for old, new in zip(sent, cards, strict=True))
