"""The image redistributes its fonts, so each one ships with its licence (OFL condition 2)."""

from pathlib import Path

FONTS = Path("/usr/local/share/fonts")


def test_every_font_the_image_installs_has_its_licence():
    licences = [path.name.removesuffix("-OFL.txt").replace("-", "") for path in (FONTS / "LICENSES").iterdir()]
    fonts = [path.name for path in FONTS.rglob("*.ttf")]

    assert fonts
    assert sorted({name for name in fonts if not any(name.startswith(licence) for licence in licences)}) == []
