# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""The document `chart` block as a PNG: matplotlib in the theme's colours and fonts, mirrored in
Arabic (first category on the right, values on the right). Matplotlib 3.11 shapes Arabic itself."""

import textwrap
from io import BytesIO
from typing import Any

import matplotlib

matplotlib.use("agg")
import matplotlib.pyplot as plt  # after choosing the backend
from matplotlib.ticker import FuncFormatter

from .design import CM, TEXT_WIDTH_CM, roles
from .themes import Theme, palette

HEIGHT_CM, DPI = 7.0, 220
FEW_BARS = 12  # value labels on the bars up to this many


def png(block: Any, theme: Theme, rtl: bool) -> bytes:
    """The chart, TEXT_WIDTH_CM x HEIGHT_CM, as PNG bytes."""
    c = roles(theme)
    with plt.rc_context(
        {
            "font.family": [theme.font_latin, theme.font_arabic],
            "font.size": 8.5,
            "text.color": c["ink"],
            "axes.labelcolor": c["muted"],
            "xtick.color": c["muted"],
            "ytick.color": c["muted"],
            "axes.edgecolor": c["rule"],
        }
    ):
        fig, ax = plt.subplots(figsize=(TEXT_WIDTH_CM * CM / 72, HEIGHT_CM * CM / 72))
        if block.chart_type == "pie":
            pie(ax, block, theme, rtl)
        else:
            axes(ax, block, theme, rtl)
        for _ in range(2):  # again once the shrunk axes have picked their ticks
            fig.tight_layout(pad=0.6)
        out = BytesIO()
        fig.savefig(out, format="png", dpi=DPI, facecolor="white")
        plt.close(fig)
    return out.getvalue()


def axis_number(value: float, _position: int) -> str:
    return number(value)


def percent(value: float) -> str:
    return f"{value:.0f}%" if value >= 4 else ""


def number(value: float) -> str:
    return f"{value:,.0f}" if float(value).is_integer() else f"{value:,.1f}"


def axes(ax: Any, block: Any, theme: Theme, rtl: bool) -> None:
    c, n = roles(theme), len(block.series)
    colours = palette(theme, n)
    x = range(len(block.categories))
    if block.chart_type == "bar":
        width = 0.8 / n if n > 1 else 0.5
        for i, s in enumerate(block.series):
            offset = (i - (n - 1) / 2) * width  # the inverted axis mirrors it in Arabic
            bars = ax.bar([p + offset for p in x], s.values, width * 0.92, color=colours[i], label=s.name)
            if len(block.categories) * n <= FEW_BARS:
                ax.bar_label(bars, labels=[number(v) for v in s.values], padding=2, fontsize=7.5)
    else:
        for i, s in enumerate(block.series):
            ax.plot(x, s.values, color=colours[i], label=s.name, linewidth=2.2, marker="o", ms=4)
    wrap = max(8, 90 // len(block.categories))
    ax.set_xticks(list(x), [textwrap.fill(name, wrap) for name in block.categories])
    ax.yaxis.set_major_formatter(FuncFormatter(axis_number))
    ax.grid(axis="y", color=c["rule"], linewidth=0.6, alpha=0.7)
    ax.set_axisbelow(True)
    ax.tick_params(length=0, pad=5)
    for side in ("top", "left", "right"):
        ax.spines[side].set_visible(False)
    ax.margins(x=0.04, y=0.12)
    if rtl:  # categories run right to left; values on the right
        ax.invert_xaxis()
        ax.yaxis.tick_right()
    if n > 1:
        legend(ax, rtl, n)


def pie(ax: Any, block: Any, theme: Theme, rtl: bool) -> None:
    values = block.series[0].values
    wedges, _, labels = ax.pie(
        values,
        colors=palette(theme, len(values)),
        startangle=90,
        counterclock=rtl,  # clockwise from the top; anticlockwise in Arabic
        wedgeprops={"width": 0.42, "edgecolor": "white", "linewidth": 2},
        autopct=percent,
        pctdistance=0.79,
    )
    for i, label in enumerate(labels):  # dark on the light tints (the 5th colour on)
        label.set(color="white" if i < 4 else roles(theme)["ink"], fontsize=8, fontweight="bold")
    ax.set_aspect("equal")
    ax.legend(
        wedges,
        block.categories,
        loc="center left" if not rtl else "center right",
        bbox_to_anchor=(1.0, 0.5) if not rtl else (0.0, 0.5),
        frameon=False,
        markerfirst=not rtl,
        handlelength=1.0,
    )


def legend(ax: Any, rtl: bool, n: int) -> None:
    handles, labels = ax.get_legend_handles_labels()
    if rtl:  # the first series on the right
        handles, labels = handles[::-1], labels[::-1]
    ax.legend(
        handles,
        labels,
        loc="lower right" if rtl else "lower left",
        bbox_to_anchor=(1.0, 1.0) if rtl else (0.0, 1.0),
        ncol=n,
        frameon=False,
        markerfirst=not rtl,
        handlelength=1.0,
        borderaxespad=0.2,
    )
