# pyright: reportAttributeAccessIssue=false
# fontTools tables are looked up by name, so their fields are dynamic.
"""Cut a variable font into static weights with their own family names, so Office and LibreOffice
can pick "Nunito ExtraBold" etc. by name; a static face is renamed the same way.
Usage: variable_statics.py <variable.ttf> <Family> <dir>"""

import sys
from pathlib import Path

from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

WEIGHTS = {100: "Thin", 200: "ExtraLight", 300: "Light", 400: "Regular", 500: "Medium",
           600: "SemiBold", 700: "Bold", 800: "ExtraBold", 900: "Black"}  # fmt: skip


def faces(source: Path):
    """(weight, style, font) for each weight the font has; other axes stay at their default."""
    font = TTFont(source)
    if "fvar" not in font:  # a static face: its own style name says the weight
        name = font["name"]
        style = name.getDebugName(17) or name.getDebugName(2)
        yield next(w for w, s in WEIGHTS.items() if s == style), style, font
        return
    axes = {a.axisTag: a for a in font["fvar"].axes}
    for weight, style in WEIGHTS.items():
        if axes["wght"].minValue <= weight <= axes["wght"].maxValue:
            location = {tag: a.defaultValue for tag, a in axes.items()} | {"wght": weight}
            yield weight, style, instantiateVariableFont(TTFont(source), location)


source, base, out = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
ps = base.replace(" ", "")
for weight, style, font in faces(source):
    # Regular and Bold share the family (bold is the style link); the rest get their own.
    family = base if style in ("Regular", "Bold") else f"{base} {style}"
    sub = style if style in ("Regular", "Bold") else "Regular"
    name = font["name"]
    for record in list(name.names):
        if record.nameID in (1, 2, 3, 4, 6, 16, 17):
            name.removeNames(nameID=record.nameID)
    full = f"{base} {style}" if style != "Regular" else base
    for nid, value in {1: family, 2: sub, 3: f"{ps}-{style}", 4: full,
                       6: f"{ps}-{style}", 16: base, 17: style}.items():  # fmt: skip
        name.setName(value, nid, 3, 1, 0x409)
    font["OS/2"].usWeightClass = weight
    font["OS/2"].fsSelection = (font["OS/2"].fsSelection & ~0b1100001) | (0b100000 if style == "Bold" else 0b1000000)
    font["head"].macStyle = 1 if style == "Bold" else 0
    font.save(out / f"{ps}-{style}.ttf")
