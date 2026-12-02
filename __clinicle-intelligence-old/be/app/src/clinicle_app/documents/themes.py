# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""Document themes. `clinic`, the Clinicle brand, is the default; a request's `style` overrides any theme field.

A theme's colours are for light paper: documents always use them as they are. A `dark` theme's
decks are drawn on its `background`, with surfaces and text inverted (`deck_roles`)."""

from pydantic import BaseModel, ConfigDict


class Theme(BaseModel):
    model_config = ConfigDict(frozen=True)

    name: str
    primary: str  # headings, table header fill
    accent: str  # rules, info callouts
    text: str
    muted: str  # captions, header and footer
    warning: str  # warning callouts
    font_latin: str
    font_arabic: str
    heading_font_latin: str
    heading_font_arabic: str
    base_size: float  # pt
    heading_scale: tuple[float, float, float] = (1.7, 1.35, 1.15)  # heading 1-3 size / base_size
    table_stripes: bool = True  # tinted alternate rows
    table_border: str = "#D1D5DB"
    dark: bool = False  # decks on a dark background (documents stay light)
    background: str = "#FFFFFF"  # a deck's slide background
    brand: bool = False  # the Clinicle logo, letterhead and slide layouts (brand.py)


THEMES: dict[str, Theme] = {
    t.name: t
    for t in [
        # The Clinicle brand: Deep Sky, deepened so white text reads on it (the brand's #2E9FDC is about 3:1 on
        # white), Mint Teal, a dark slate for text; Nunito headings and Inter Tight text. The brand has no Arabic face.
        Theme(
            name="clinic",
            primary="#21729E",
            accent="#5EDEC8",
            text="#1F3A4D",
            muted="#45738F",
            warning="#B45309",
            font_latin="Inter Tight",
            font_arabic="IBM Plex Sans Arabic",
            heading_font_latin="Nunito",
            heading_font_arabic="IBM Plex Sans Arabic",
            base_size=11,
            table_border="#CFE6F5",
            brand=True,
        ),
        Theme(
            name="neutral",
            primary="#374151",
            accent="#6B7280",
            text="#111827",
            muted="#6B7280",
            warning="#92400E",
            font_latin="Noto Sans",
            font_arabic="Noto Sans Arabic",
            heading_font_latin="Noto Sans",
            heading_font_arabic="Noto Sans Arabic",
            base_size=11,
            table_stripes=False,
        ),
        Theme(
            name="formal",
            primary="#1F2A44",
            accent="#8A6D3B",
            text="#1F2937",
            muted="#4B5563",
            warning="#9A3412",
            font_latin="Noto Sans",
            font_arabic="Noto Naskh Arabic",
            heading_font_latin="Noto Serif",
            heading_font_arabic="Noto Naskh Arabic",
            base_size=11.5,
            heading_scale=(1.8, 1.4, 1.15),
            table_border="#9CA3AF",
        ),
        Theme(
            name="colorful",
            primary="#7C3AED",
            accent="#F59E0B",
            text="#1F2937",
            muted="#6B7280",
            warning="#DC2626",
            font_latin="IBM Plex Sans",
            font_arabic="IBM Plex Sans Arabic",
            heading_font_latin="IBM Plex Sans",
            heading_font_arabic="IBM Plex Sans Arabic",
            base_size=11,
            table_border="#E5E7EB",
        ),
        Theme(
            name="ocean",
            primary="#0B6A9E",
            accent="#06B6D4",
            text="#0F172A",
            muted="#526070",
            warning="#B45309",
            font_latin="IBM Plex Sans",
            font_arabic="IBM Plex Sans Arabic",
            heading_font_latin="IBM Plex Sans",
            heading_font_arabic="IBM Plex Sans Arabic",
            base_size=11,
            table_border="#CBD5E1",
        ),
        Theme(
            name="sunset",
            primary="#B93A32",
            accent="#F59E0B",
            text="#2A1B24",
            muted="#6B5A63",
            warning="#9A3412",
            font_latin="Noto Sans",
            font_arabic="Noto Kufi Arabic",
            heading_font_latin="Noto Sans",
            heading_font_arabic="Noto Kufi Arabic",
            base_size=11,
            table_border="#E7D8D4",
        ),
        Theme(
            name="forest",
            primary="#2E6B45",
            accent="#8A8F2E",
            text="#1C2A21",
            muted="#5E6B60",
            warning="#9A3412",
            font_latin="Noto Sans",
            font_arabic="Noto Sans Arabic",
            heading_font_latin="Noto Serif",
            heading_font_arabic="Noto Naskh Arabic",
            base_size=11,
            table_border="#D6D9C8",
        ),
        Theme(
            name="royal",
            primary="#3730A3",
            accent="#C9A227",
            text="#1E1B3A",
            muted="#5B5876",
            warning="#B45309",
            font_latin="Noto Sans",
            font_arabic="Noto Naskh Arabic",
            heading_font_latin="Noto Serif",
            heading_font_arabic="Noto Naskh Arabic",
            base_size=11.5,
            heading_scale=(1.8, 1.4, 1.15),
            table_border="#D4D2E8",
        ),
        Theme(
            name="berry",
            primary="#A21CAF",
            accent="#7C3AED",
            text="#2A1530",
            muted="#6B5870",
            warning="#B91C1C",
            font_latin="IBM Plex Sans",
            font_arabic="IBM Plex Sans Arabic",
            heading_font_latin="IBM Plex Sans",
            heading_font_arabic="IBM Plex Sans Arabic",
            base_size=11,
            table_border="#EAD9EE",
        ),
        Theme(
            name="sand",
            primary="#A4492C",
            accent="#C8A27C",
            text="#3B2F2A",
            muted="#6E5F55",
            warning="#9A3412",
            font_latin="Noto Sans",
            font_arabic="Noto Naskh Arabic",
            heading_font_latin="Noto Serif",
            heading_font_arabic="Noto Naskh Arabic",
            base_size=11,
            table_border="#E5D9CC",
        ),
        Theme(
            name="midnight",
            primary="#0E7490",
            accent="#F59E0B",
            text="#0F172A",
            muted="#526070",
            warning="#B45309",
            font_latin="IBM Plex Sans",
            font_arabic="IBM Plex Sans Arabic",
            heading_font_latin="IBM Plex Sans",
            heading_font_arabic="IBM Plex Sans Arabic",
            base_size=11,
            table_border="#CBD5E1",
            dark=True,
            background="#0B1220",
        ),
        Theme(
            name="charcoal",
            primary="#7C3AED",
            accent="#C084FC",
            text="#1F1D24",
            muted="#5F5B68",
            warning="#B45309",
            font_latin="IBM Plex Sans",
            font_arabic="IBM Plex Sans Arabic",
            heading_font_latin="IBM Plex Sans",
            heading_font_arabic="IBM Plex Sans Arabic",
            base_size=11,
            table_border="#DDD6E8",
            dark=True,
            background="#1C1C22",
        ),
    ]
}


def resolve(name: str, style: BaseModel, themes: dict[str, Theme]) -> Theme:
    """The named theme with the request's `style` overrides (a font override covers headings)."""
    overrides = style.model_dump(exclude_none=True)
    for kind in ("latin", "arabic"):
        if f"font_{kind}" in overrides:
            overrides[f"heading_font_{kind}"] = overrides[f"font_{kind}"]
    return themes[name].model_copy(update=overrides)


def tint(hex_colour: str, amount: float) -> str:
    """Mix a `#RRGGBB` colour with white; amount 0 = unchanged, 1 = white."""
    rgb = [int(hex_colour[i : i + 2], 16) for i in (1, 3, 5)]
    return "#" + "".join(f"{round(c + (255 - c) * amount):02X}" for c in rgb)


def shade(hex_colour: str, amount: float) -> str:
    """Mix a `#RRGGBB` colour with black; amount 0 = unchanged, 1 = black."""
    rgb = [int(hex_colour[i : i + 2], 16) for i in (1, 3, 5)]
    return "#" + "".join(f"{round(c * (1 - amount)):02X}" for c in rgb)


def roles(theme: Theme) -> dict[str, str]:
    """The colour roles every designed page uses, derived from the theme."""
    return {
        "primary": theme.primary,
        "primary_dark": shade(theme.primary, 0.35),
        "primary_soft": tint(theme.primary, 0.90),
        "surface": tint(theme.primary, 0.96),
        "accent": theme.accent,
        "ink": theme.text,
        "muted": theme.muted,
        "rule": theme.table_border,
        "white": "#FFFFFF",
    }


def mix(a: str, b: str, amount: float) -> str:
    """`a` mixed with `b`; amount 0 = `a`, 1 = `b`."""
    pairs = [(int(a[i : i + 2], 16), int(b[i : i + 2], 16)) for i in (1, 3, 5)]
    return "#" + "".join(f"{round(x + (y - x) * amount):02X}" for x, y in pairs)


def deck_roles(theme: Theme) -> dict[str, str]:
    """The colour roles of a deck: the document roles plus the slide's own: `page`, `pale` (text
    on primary), `hairline`, `axis`, `primary_ink` (icons, bullets and text in primary),
    `on_light` (dark text on light fills), `deep` (a dark primary for big fills), `good` and
    `bad`. A dark theme inverts the surfaces
    and the text; there `primary_dark` is the strong (light) tint of primary that big numbers
    and highlights use."""
    c = roles(theme)
    if not theme.dark:
        return c | {
            "page": "#FFFFFF",
            "pale": c["primary_soft"],
            "hairline": "#E5E7EB",
            "axis": "#D1D5DB",
            "primary_ink": c["primary"],
            "on_light": theme.text,
            "deep": c["primary_dark"],
            "good": "#15803D",
            "bad": "#B91C1C",
        }
    page, white = theme.background, "#FFFFFF"
    strong = tint(theme.primary, 0.55)
    return c | {
        "page": page,
        "surface": mix(mix(page, white, 0.05), theme.primary, 0.12),
        "primary_soft": mix(page, theme.primary, 0.38),
        "primary_dark": strong,
        "ink": mix(page, white, 0.92),
        "muted": mix(page, white, 0.66),
        "rule": mix(page, white, 0.22),
        "pale": tint(theme.primary, 0.9),
        "hairline": mix(page, white, 0.16),
        "axis": mix(page, white, 0.3),
        "primary_ink": strong,
        "on_light": theme.text,
        "deep": c["primary_dark"],
        "good": "#4ADE80",
        "bad": "#F87171",
    }


def palette(theme: Theme, n: int) -> list[str]:
    """`n` chart colours: primary and accent, then lighter tints of both."""
    return [tint((theme.primary, theme.accent)[i % 2], min(0.25 * (i // 2), 0.75)) for i in range(n)]


def luminance(colour: str) -> float:
    channels = [int(colour[i : i + 2], 16) / 255 for i in (1, 3, 5)]
    r, g, b = (c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast(a: str, b: str) -> float:
    high, low = sorted((luminance(a), luminance(b)), reverse=True)
    return (high + 0.05) / (low + 0.05)


def readable(colour: str, background: str, target: float = 4.5) -> str:
    """`colour`, darkened (lightened on a dark `background`) until small text in it is readable
    on `background` (4.5:1; 3:1 is enough for large text)."""
    dark = luminance(background) < 0.18
    while contrast(colour, background) < target:
        colour = tint(colour, 0.1) if dark else shade(colour, 0.1)
    return colour
