# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""A deck's visual style (`look`), independent of its colour theme.

A look sets the title, section and closing compositions and the small accents of content slides
(drawn in layouts.py), and the shape language of the layouts below: card corners, filled panels
or outlines, icon containers, number badges, timeline markers, process steps and stat cards.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class Look:
    panel: str  # stat cards, column bodies, the takeaway panel: "rect", "rounded", "pill", "snip"
    card: str  # the cards of a cards slide, the same choices
    outline: str  # drawn as outlines on the page: "cards", "all" or "none" (tinted panels)
    icon_box: str  # behind an icon: "circle", "square" (rounded) or "none"
    badge: str  # number badges: "circle", "square", "diamond" or "none" (the number alone)
    marker: str  # timeline milestones: "ring", "dot", "diamond", "square" or "target"
    step: str  # process steps: "chevron", "circle", "pill", "slant", "block" or "line"
    edge: str  # the accent of a stat card: "top", "start", "bottom", "dot" or "none"
    band: bool = False  # content slide titles on a dark colour band


STYLES = {
    # circles and rings; the design pass's approved look
    "geometric": Look("rect", "rounded", "cards", "circle", "circle", "ring", "chevron", "top"),
    # clusters of overlapping translucent circles, very round shapes
    "bubbles": Look("pill", "pill", "none", "circle", "circle", "target", "circle", "none"),
    # flowing curved bands
    "waves": Look("rounded", "rounded", "none", "circle", "square", "dot", "pill", "bottom"),
    # angled bands and stripes
    "diagonal": Look("snip", "snip", "none", "square", "diamond", "diamond", "slant", "start"),
    # dot grids and pattern fields, outlined like a technical drawing
    "dots": Look("rect", "rect", "all", "square", "square", "target", "circle", "dot"),
    # bold colour blocks, square corners, titles on a dark band
    "blocks": Look("rect", "rect", "none", "square", "square", "square", "block", "top", True),
    # hairlines and whitespace
    "minimal": Look("rect", "rect", "all", "none", "none", "dot", "line", "none"),
}
LOOKS = tuple(STYLES)

# The infographics' bars, rings and funnels: square bars and trapezoids ("rect"), thick bars and
# stepped blocks ("block"), round-ended bars and pill steps ("round"), slanted bars ("slant"), bars
# of dots and dotted rings ("dots") or hairline bars and thin rings ("thin").
METERS = {
    "geometric": "rect",
    "bubbles": "round",
    "waves": "round",
    "diagonal": "slant",
    "dots": "dots",
    "blocks": "block",
    "minimal": "thin",
}
