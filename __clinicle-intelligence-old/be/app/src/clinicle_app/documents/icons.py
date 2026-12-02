# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""The curated Lucide icons (ISC licence, see icons/LICENSE), rasterised in a theme colour."""

from functools import cache
from pathlib import Path
from typing import cast

FOLDER = Path(__file__).resolve().parent / "icons"
ICONS = tuple(sorted(p.stem for p in FOLDER.glob("*.svg")))


@cache
def png(name: str, colour: str, pixels: int = 256) -> bytes:
    """Icon `name` as a transparent PNG with its strokes in `colour` (#RRGGBB)."""
    import cairosvg  # pyright: ignore[reportMissingTypeStubs]  # only renderers need it, not the spec schema

    svg = (FOLDER / f"{name}.svg").read_text(encoding="utf-8").replace("currentColor", colour)
    return cast(bytes, cairosvg.svg2png(bytestring=svg.encode(), output_width=pixels, output_height=pixels))
