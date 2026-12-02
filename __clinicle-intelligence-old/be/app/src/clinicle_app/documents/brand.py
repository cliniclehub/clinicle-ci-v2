"""The Clinicle brand: its logos (logos/, from the brand package), tagline and the colours its layouts draw with.

Only a theme whose `brand` is set (the default `clinic`) draws them; another theme or a user's template never does."""

import base64
import io
from functools import cache
from pathlib import Path

FOLDER = Path(__file__).resolve().parent / "logos"
LOGOS = ("horizontal", "stacked")  # the mark and word side by side; the mark over the word
TAGLINE = "connecting health. empowering lives"
SKY_MIST, SKY_BLUE, DEEP_SKY, MINT = "#EBF5FF", "#4DB8F0", "#2E9FDC", "#5EDEC8"  # surfaces and the logo's dots


@cache
def logo(name: str) -> bytes:
    """Logo `name` as a PNG cut to its drawing: the files keep a wide transparent margin."""
    from PIL import Image  # only renderers need it, not the spec schema

    with Image.open(FOLDER / f"logo-{name}.png") as image:
        drawn = image.crop(image.getchannel("A").getbbox())
    out = io.BytesIO()
    drawn.save(out, format="PNG")
    return out.getvalue()


@cache
def ratio(name: str) -> float:
    """Width over height of the drawn logo."""
    from PIL import Image

    with Image.open(io.BytesIO(logo(name))) as image:
        return image.width / image.height


def data_url(name: str) -> str:
    return "data:image/png;base64," + base64.b64encode(logo(name)).decode()
