# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""Designed decks: each slide is written as HTML + CSS (1280x720), laid out by headless Chromium
(no network, no page scripts), measured (extract.js) and redrawn as native, editable PowerPoint
shapes: text boxes with the browser's own line breaks, rounded rectangles and ovals with solid or
gradient fills, borders, shadows and soft edges, pictures (cropped like object-fit) and SVG drawn
as pictures. What cannot be converted is reported as a problem, so the model can change it."""

import base64
import math
import re
import subprocess
import tempfile
import time
import urllib.parse
from collections.abc import Callable
from functools import cache
from pathlib import Path
from typing import Any

from lxml import etree
from lxml.etree import _Element as Element  # pyright: ignore[reportPrivateUsage]
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR
from pptx.oxml.ns import qn
from pptx.slide import Slide
from pptx.util import Emu

from . import brand, fontembed
from .api import DesignLimits
from .messages import Problem
from .specs import DesignedDeckSpec

W, H = 1280, 720
EMU = 9525  # per CSS px: 1280 px = 13.333 in
ICONS = Path(__file__).resolve().parent / "icons"
EXTRACT = (Path(__file__).with_name("extract.js")).read_text(encoding="utf-8")
WEIGHT_NAMES = {100: "Thin", 200: "ExtraLight", 300: "Light", 500: "Medium", 600: "SemiBold",
                800: "ExtraBold", 900: "Black"}  # fmt: skip
ARABIC = re.compile(r"[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]")
ARABIC_FONT = "IBM Plex Sans Arabic"
ARABIC_FAMILIES = ("IBM Plex Sans Arabic", "Cairo", "Tajawal")  # faces that also draw Arabic
FONTS = ["Inter", "Inter Tight", "Nunito", "Montserrat", "Noto Serif Display", "IBM Plex Sans",
         "IBM Plex Sans Arabic", "Cairo", "Tajawal"]  # fmt: skip
GENERIC = {"sans-serif": "Inter", "serif": "Noto Serif", "monospace": "Noto Sans Mono",
           "system-ui": "Inter", "ui-sans-serif": "Inter"}  # fmt: skip

RESET = """
html, body { margin: 0; padding: 0; width: 1280px; height: 720px; overflow: hidden; }
*, *::before, *::after { box-sizing: border-box; }
body { font-family: Inter, "IBM Plex Sans Arabic", sans-serif; color: #1f2937; position: relative; }
"""


@cache
def installed_fonts() -> frozenset[str]:
    out = subprocess.run(["/usr/bin/fc-list", ":", "family"], check=False, capture_output=True, text=True).stdout
    return frozenset(f.strip() for line in out.splitlines() for f in line.split(","))


def fonts(known: list[str] | None = None) -> list[str]:
    """The font families a slide's CSS can use: the installation's list (default: `FONTS`) that is installed."""
    return [f for f in known or FONTS if f in installed_fonts()]


def page(body: str, css: str, rtl: bool) -> str:
    """One slide as a full HTML document."""
    direction = "rtl" if rtl else "ltr"
    lang = "ar" if rtl else "en"
    return (
        f'<!doctype html><html lang="{lang}" dir="{direction}"><head><meta charset="utf-8">'
        f"<style>{RESET}</style><style>{css}</style></head><body>{body}</body></html>"
    )


FORBIDDEN = re.compile(r"<(script|iframe|object|embed|frame)\b[^>]*>(?:.*?</\1\s*>)?", re.IGNORECASE | re.DOTALL)


def strip_forbidden(html: str, problems: list[Problem], slide: int | None = None) -> str:
    """Remove the elements that could run or load something (repeated, so nesting cannot rebuild
    one)."""
    found: list[str] = []
    while m := FORBIDDEN.search(html):
        if (tag := m.group(1).lower()) not in found:
            found.append(tag)
        html = html[: m.start()] + html[m.end() :]
    problems += [Problem("deck.forbidden", {"tag": f"<{tag}>"}, slide) for tag in found]
    return html


IMG = re.compile(r"<img\b[^>]*>", re.IGNORECASE)
UPLOAD_URL = re.compile(r"(url\([\"']?)upload:([0-9A-Za-z-]{1,64})")


def attr(tag: str, name: str) -> str | None:
    """The value of attribute `name` in an HTML start tag ("" when it has no value)."""
    m = re.search(rf"""\s{name}(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?(?=[\s/>])""", tag, re.IGNORECASE)
    return None if m is None else next((g for g in m.groups() if g is not None), "")


class Assets:
    """Resolves `icon:`, `logo:` and `upload:` sources of one deck: an icon becomes inline SVG (its stroke
    follows CSS `color`); a logo, the Clinicle brand's picture (brand.py) as a data: URL, so the allowed URLs stay
    as they are; an upload (one of the request's assets, `<assets>/<id>.<ext>`) becomes its file URL, cropped
    (`data-crop`) and cut out (`data-cutout`) first when asked, as a PNG in the job's folder."""

    def __init__(self, uploads: Path, workdir: Path) -> None:
        self.uploads, self.workdir = uploads, workdir
        self.made: dict[tuple[str, str | None, bool], str] = {}

    def __call__(self, html: str, problems: list[Problem], slide: int | None = None) -> str:
        html = IMG.sub(lambda m: self.img(m.group(0), problems, slide), html)
        return UPLOAD_URL.sub(lambda m: m.group(1) + self.upload(m.group(2), problems, slide), html)

    def img(self, tag: str, problems: list[Problem], slide: int | None) -> str:
        src = attr(tag, "src") or ""
        if src.startswith("icon:"):
            name = src[5:]
            file = ICONS / f"{name}.svg"
            if not re.fullmatch(r"[a-z0-9-]+", name) or not file.is_file():
                problems.append(Problem("deck.icon", {"name": name}, slide))
                return ""
            rest = re.sub(r"""\ssrc\s*=\s*(["'])[^"']*\1""", "", tag[4:].rstrip(">").rstrip("/"))
            return re.sub(r"<svg\b", f"<svg {rest.strip()}", file.read_text("utf-8"), count=1)
        if src.startswith("logo:"):
            name = src[5:]
            if name not in brand.LOGOS:
                problems.append(Problem("deck.logo", {"name": name}, slide))
                return ""
            return re.sub(r"""(\ssrc\s*=\s*)(["'])[^"']*\2""", lambda s: f'{s.group(1)}"{brand.data_url(name)}"', tag)
        m = re.fullmatch(r"upload:([0-9A-Za-z-]{1,64})", src)
        if not m:
            return tag
        crop, cutout = attr(tag, "data-crop"), attr(tag, "data-cutout") is not None
        url = self.upload(m.group(1), problems, slide, crop, cutout)
        return re.sub(r"""(\ssrc\s*=\s*)(["'])[^"']*\2""", lambda s: f'{s.group(1)}"{url}"', tag)

    def upload(
        self, file_id: str, problems: list[Problem], slide: int | None, crop: str | None = None, cutout: bool = False
    ) -> str:
        key = (file_id, crop, cutout)
        if key not in self.made:
            found = sorted(self.uploads.glob(f"{file_id}.*"))
            if not found:
                problems.append(Problem("deck.upload_missing", {"id": file_id}, slide))
                self.made[key] = "missing-upload:" + file_id
            elif crop is None and not cutout:
                self.made[key] = found[0].as_uri()
            else:
                try:
                    self.made[key] = self.process(found[0], crop, cutout, problems, slide).as_uri()
                except Exception as e:
                    problems.append(Problem("deck.upload_bad", {"id": file_id, "error": str(e)}, slide))
                    self.made[key] = "missing-upload:" + file_id
        return self.made[key]

    def process(self, file: Path, crop: str | None, cutout: bool, problems: list[Problem], slide: int | None) -> Path:
        from PIL import Image, ImageOps

        with Image.open(file) as opened:
            image = ImageOps.exif_transpose(opened)
        if crop is not None:
            box = [float(v) for v in re.findall(r"-?[\d.]+", crop)]
            left, top, width, height = box if len(box) == 4 else (0, 0, 0, 0)
            if not (0 <= left < 100 and 0 <= top < 100 and width > 0 and height > 0):
                problems.append(Problem("deck.crop", {"crop": crop}, slide))
            else:
                w, h = image.size
                image = image.crop((round(left * w / 100), round(top * h / 100),
                                    round(min(100, left + width) * w / 100),
                                    round(min(100, top + height) * h / 100)))  # fmt: skip
        if cutout:
            try:
                image = remove_background(image)
            except Exception as e:
                problems.append(Problem("deck.cutout", {"id": file.stem, "error": str(e)}, slide))
        out = self.workdir / f"upload-{len(self.made)}.png"
        image.save(out)
        return out


MODEL = Path("/opt/models/isnet-general-use.onnx")  # baked into the image; nothing is downloaded


@cache
def cutout_session():
    import onnxruntime  # pyright: ignore[reportMissingTypeStubs]

    return onnxruntime.InferenceSession(str(MODEL), providers=["CPUExecutionProvider"])


def subject_mask(rgb: Any) -> Any:
    """The IS-Net (DIS) foreground mask of a picture, prepared as rembg's isnet-general-use does it
    (1024x1024 input scaled to 0-1 less 0.5, output min-max scaled), opened by a radius-1 disk,
    smoothed (sigma 2; rembg uses a 5x5 kernel, a few edge pixels differ) and cut at half: True where the subject is."""
    import numpy as np
    from PIL import Image
    from scipy import ndimage  # pyright: ignore[reportMissingTypeStubs]

    session = cutout_session()
    small = np.asarray(rgb.resize((1024, 1024), Image.Resampling.LANCZOS), dtype=np.float64)
    small = small / max(small.max(), 1e-6) - 0.5
    batch = small.transpose(2, 0, 1)[None].astype(np.float32)
    pred = session.run(None, {session.get_inputs()[0].name: batch})[0][0, 0]  # pyright: ignore[reportArgumentType, reportCallIssue, reportIndexIssue]
    pred = (pred - pred.min()) / max(pred.max() - pred.min(), 1e-6)
    mask = Image.fromarray((pred * 255).astype("uint8"), mode="L")
    mask = np.asarray(mask.resize(rgb.size, Image.Resampling.LANCZOS))
    disk = np.array([[0, 1, 0], [1, 1, 1], [0, 1, 0]], dtype=bool)
    mask = ndimage.grey_opening(mask, footprint=disk)
    return ndimage.gaussian_filter(mask.astype(np.float64), sigma=2) >= 127


def remove_background(image: Any) -> Any:
    """The subject on a transparent background. The model leaves light subjects partly
    transparent or full of holes (a white character on a pale picture comes out grey and torn),
    so its mask is made solid: kept where alpha > 15%, closed, holes filled, specks dropped, and
    the edge softened by a pixel."""
    import numpy as np
    from PIL import Image, ImageFilter
    from scipy import ndimage  # pyright: ignore[reportMissingTypeStubs]

    rgb = image.convert("RGB")
    mask = subject_mask(rgb)
    r = max(1, round(min(mask.shape) * 0.08))  # bridges gaps in a ring-shaped outline
    mask = ndimage.binary_closing(mask, structure=np.ones((2 * r + 1, 2 * r + 1)))
    mask = ndimage.binary_fill_holes(mask)
    labels, count = ndimage.label(mask)  # pyright: ignore[reportGeneralTypeIssues]
    if count > 1:
        sizes = ndimage.sum(mask, labels, range(1, count + 1))
        mask = np.isin(labels, np.nonzero(sizes >= 0.05 * sizes.max())[0] + 1)
    alpha = Image.fromarray((mask * 255).astype("uint8")).filter(ImageFilter.GaussianBlur(1))  # pyright: ignore[reportOptionalOperand]
    cut = rgb.convert("RGBA")
    cut.putalpha(alpha)
    return cut


def allowed(url: str, roots: list[Path]) -> bool:
    """data: URLs, and file: URLs under one of `roots` (after resolving `..` and links)."""
    if url.startswith("data:"):
        return True
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "file" or parsed.netloc not in ("", "localhost"):
        return False
    path = Path(urllib.parse.unquote(parsed.path)).resolve()
    return any(path.is_relative_to(root) for root in roots)


EMPTY: dict[str, Any] = {"background": [{"kind": "solid", "color": [255, 255, 255, 1]}], "items": [], "problems": []}


def measure(pages: list[str], workdir: Path, uploads: Path, limits: DesignLimits) -> list[dict[str, Any]]:
    """Lay out each page in Chromium and return extract.js's result per slide. Only data: URLs
    and files of this job, its assets and the icons load; every other request is aborted and
    reported once."""
    from playwright.sync_api import Error, sync_playwright

    roots = [workdir.resolve(), uploads.resolve(), ICONS.resolve()]
    blocked: list[str] = []
    reported: set[str] = set()

    def route(r: Any) -> None:
        if allowed(r.request.url, roots):
            r.continue_()
        else:
            if not r.request.url.startswith("missing-"):  # a missing upload is reported already
                blocked.append(r.request.url)
            r.abort()

    results: list[dict[str, Any]] = []
    start = time.monotonic()
    slide_seconds, deck_seconds = limits.slide_timeout_ms / 1000, limits.deck_layout_timeout_ms / 1000
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--disable-gpu", "--disable-dev-shm-usage", "--font-render-hinting=none"])
        context = browser.new_context(viewport={"width": W, "height": H}, java_script_enabled=False, offline=True)
        context.route("**/*", route)
        for i, html in enumerate(pages, 1):
            left = deck_seconds - (time.monotonic() - start)
            if left <= 0:
                late = {"code": "deck.deck_late", "params": {"seconds": deck_seconds}}
                results.append({**EMPTY, "problems": [late]})
                continue
            file = workdir / f"slide-{i}.html"
            file.write_text(html, encoding="utf-8")
            pg = context.new_page()
            pg.set_default_timeout(min(slide_seconds, left) * 1000)
            blocked.clear()
            try:
                pg.goto(file.as_uri(), wait_until="load")
                pg.wait_for_function("document.fonts.status === 'loaded'")
                result = pg.evaluate(EXTRACT, {"boxOverlapPx": limits.box_overlap_px})
            except Error as e:
                if "Timeout" not in str(e):
                    raise
                result = {**EMPTY, "problems": [{"code": "deck.slide_late", "params": {"seconds": slide_seconds}}]}
            gone = list(dict.fromkeys(blocked))
            new = [url for url in gone if url not in reported]
            reported.update(gone)
            result["problems"] = [
                *({"code": "deck.external", "params": {"url": url}} for url in new),
                *(p for p in result["problems"] if p["code"] != "image.missing" or p["params"]["path"] not in gone),  # pyright: ignore[reportArgumentType]
            ]
            results.append(result)
            pg.close()
        browser.close()
    return results


# --- DrawingML helpers ---


def emu(v: float) -> Emu:
    return Emu(round(v * EMU))


def hexa(c: list[float]) -> tuple[str, int]:
    r, g, b, a = c
    return f"{int(r):02X}{int(g):02X}{int(b):02X}", round(a * 100000)


def a(tag: str, **attrs: Any) -> Element:
    el = etree.Element(qn(f"a:{tag}"))
    for k, v in attrs.items():
        el.set(k, str(v))
    return el


def clr(c: list[float], opacity: float = 1.0) -> Element:
    val, alpha = hexa(c)
    el = a("srgbClr", val=val)
    alpha = int(alpha * opacity)
    if alpha < 100000:
        el.append(a("alpha", val=alpha))
    return el


def fill_xml(fill: dict[str, Any], opacity: float) -> Element:
    if fill["kind"] == "solid":
        el = a("solidFill")
        el.append(clr(fill["color"], opacity))
        return el
    el = a("gradFill", rotWithShape="1")
    gs = a("gsLst")
    for pos, c in fill["stops"]:
        stop = a("gs", pos=int(max(0, min(1, pos)) * 100000))
        stop.append(clr(c, opacity))
        gs.append(stop)
    el.append(gs)
    if fill["kind"] == "linear":
        # CSS: 0deg points up, clockwise; DrawingML: 0 points right, clockwise
        el.append(a("lin", ang=int(((fill["angle"] - 90) % 360) * 60000), scaled="0"))
    else:
        cx, cy = fill.get("centre") or (0.5, 0.5)
        path = a("path", path="circle")
        path.append(a("fillToRect", l=int(cx * 100000), t=int(cy * 100000),
                      r=int((1 - cx) * 100000), b=int((1 - cy) * 100000)))  # fmt: skip
        el.append(path)
    return el


def shadow_xml(sh: dict[str, Any], opacity: float) -> Element:
    dist = math.hypot(sh["x"], sh["y"])
    direction = (math.degrees(math.atan2(sh["y"], sh["x"])) % 360) if dist else 0
    el = a(
        "outerShdw",
        blurRad=int(sh["blur"] * EMU),
        dist=int(dist * EMU),
        dir=int(direction * 60000),
        algn="ctr",
        rotWithShape="0",
    )
    el.append(clr(sh["color"], opacity))
    return el


def set_sppr(shape: Any, fill: str | None = None, line: str | None = None, effects: tuple[Element, ...] = ()) -> None:
    """Replace the shape's fill, line and effects (in schema order after the geometry)."""
    sppr = shape._element.spPr
    for tag in ("a:noFill", "a:solidFill", "a:gradFill", "a:blipFill", "a:ln", "a:effectLst"):
        for old in sppr.findall(qn(tag)):
            sppr.remove(old)
    sppr.append(fill if fill is not None else a("noFill"))
    ln = line if line is not None else a("ln")
    if line is None:
        ln.append(a("noFill"))  # pyright: ignore[reportAttributeAccessIssue]
    sppr.append(ln)
    if effects:
        lst = a("effectLst")
        for e in effects:
            lst.append(e)
        sppr.append(lst)


def no_style(shape: Any) -> None:
    """Drop the theme style reference, so no outline or shadow comes from the theme."""
    style = shape._element.find(qn("p:style"))
    if style is not None:
        shape._element.remove(style)


# --- items ---


def geometry(radius: list[float], w: float, h: float, ellipse: bool = False) -> tuple[MSO_SHAPE, list[float]]:
    """The preset shape for CSS border radii (top-left, top-right, bottom-right, bottom-left) and
    its adjustments: two equal top corners alone round only the top; other mixed corners use the
    largest radius."""
    r, short = max(radius), min(w, h)
    if ellipse or (r >= short / 2 - 0.5 and abs(w - h) < 1 and min(radius) == r):
        return MSO_SHAPE.OVAL, []
    if r <= 0.5:
        return MSO_SHAPE.RECTANGLE, []
    adj = min(0.5, r / short) if short else 0
    tl, tr, br, bl = radius
    if abs(tl - tr) < 0.5 and br <= 0.5 and bl <= 0.5:
        return MSO_SHAPE.ROUND_2_SAME_RECTANGLE, [adj, 0]
    return MSO_SHAPE.ROUNDED_RECTANGLE, [adj]


def glow(colour: list[float], r: float, blur: float) -> dict[str, Any]:
    """A blurred blob (CSS filter: blur) as a radial gradient on an oval 2 x blur larger all
    round: the blurred disc's alpha at each distance from the centre. A DrawingML circle
    gradient reaches 100% at the bounding box's corners, so the oval's edge is at 1/sqrt(2)."""
    big = r + 2 * blur

    def covered(d: float) -> float:  # the share of the blurred disc at distance d (normal CDF)
        return 0.5 * (1 + math.erf((r - d) / blur / math.sqrt(2)))

    stops = []
    for k in range(17):
        d = big * k / 16
        alpha = colour[3] * covered(d) / covered(0)
        stops.append([d / big / math.sqrt(2), [*colour[:3], alpha]])
    stops.append([1, [*colour[:3], 0]])
    return {"kind": "radial", "stops": stops}


def add_shape(slide: Slide, item: dict[str, Any]) -> None:
    x, y, w, h = item["x"], item["y"], item["w"], item["h"]
    blur = item.get("blur") or 0
    if blur and item.get("fill"):
        colour = item["fill"]["color"] if item["fill"]["kind"] == "solid" else item["fill"]["stops"][0][1]
        item = {**item, "radius": [0] * 4, "ellipse": True, "border": None, "shadow": None,
                "fill": glow(colour, min(w, h) / 2, blur)}  # fmt: skip
        x, y, w, h = x - 2 * blur, y - 2 * blur, w + 4 * blur, h + 4 * blur
    kind, adjustments = geometry(item.get("radius") or [0] * 4, w, h, item.get("ellipse", False))
    shape = slide.shapes.add_shape(kind, emu(x), emu(y), emu(w), emu(h))
    no_style(shape)
    for i, value in enumerate(adjustments):
        shape.adjustments[i] = value
    if item.get("rot"):
        shape.rotation = item["rot"]
    opacity = item.get("opacity", 1)
    fill = fill_xml(item["fill"], opacity) if item.get("fill") else None
    line = None
    if item.get("border"):
        b = item["border"]
        line = a("ln", w=int(b["w"] * EMU))
        solid = a("solidFill")
        solid.append(clr(b["color"], opacity))
        line.append(solid)
        if b.get("dash"):
            line.append(a("prstDash", val="dash"))
    effects = []
    if item.get("shadow"):
        effects.append(shadow_xml(item["shadow"], opacity))
    set_sppr(shape, fill, line, effects)  # pyright: ignore[reportArgumentType]
    shape.text_frame.text = ""


def image_bytes(src: str, workdir: Path, w: float, h: float) -> Path | None:
    """The picture file for an image source (file: or data: URL); SVG becomes a PNG."""
    if src.startswith("data:"):
        head, _, data = src.partition(",")
        raw = base64.b64decode(data) if ";base64" in head else urllib.parse.unquote(data).encode()
        ext = "svg" if "svg" in head else "png" if "png" in head else "jpg"
        file = workdir / f"data-{abs(hash(src))}.{ext}"
        file.write_bytes(raw)
    elif src.startswith("file:"):
        file = Path(urllib.parse.unquote(urllib.parse.urlparse(src).path))
    else:
        return None
    if not file.is_file():
        return None
    if file.suffix.lower() == ".svg":
        return svg_png(file.read_text(encoding="utf-8"), w, h, workdir)
    return file


def svg_png(markup: str, w: float, h: float, workdir: Path) -> Path:
    import cairosvg  # pyright: ignore[reportMissingTypeStubs]

    out = workdir / f"svg-{abs(hash((markup, w, h)))}.png"
    cairosvg.svg2png(
        bytestring=markup.encode("utf-8"),
        write_to=str(out),
        output_width=max(1, int(w * 3)),
        output_height=max(1, int(h * 3)),
    )
    return out


POSITION = {"left": 0, "top": 0, "center": 50, "right": 100, "bottom": 100}


def offsets(position: str | None) -> tuple[Callable[[float], float], Callable[[float], float]]:
    """CSS object-/background-position as two functions: free space (px) -> offset (px)."""
    parts = (position or "").split()
    if len(parts) != 2:
        parts = ["50%", "50%"]

    def one(part: str) -> Callable[[float], float]:
        if part in POSITION:
            return lambda free: free * POSITION[part] / 100
        m = re.fullmatch(r"(-?\d*\.?\d+)(%|px)", part)
        if m is None:  # calc() and the like: centred
            return lambda free: free / 2
        value = float(m.group(1))
        return (lambda free: free * value / 100) if m.group(2) == "%" else (lambda free: value)

    return one(parts[0]), one(parts[1])


def placement(
    item: dict[str, Any], natural: tuple[int, int]
) -> tuple[tuple[float, float, float, float], tuple[float, float, float, float] | None]:
    """The picture's box and crop (left, top, right, bottom fractions) for object-fit cover or
    contain at its object-position."""
    x, y, w, h = item["x"], item["y"], item["w"], item["h"]
    nw, nh = natural
    if item.get("fit") not in ("cover", "contain") or not nw or not nh:
        return (x, y, w, h), None
    scale = (max if item["fit"] == "cover" else min)(w / nw, h / nh)
    rw, rh = nw * scale, nh * scale
    ox, oy = offsets(item.get("position"))
    left, top = ox(w - rw), oy(h - rh)
    if item["fit"] == "contain":  # the picture's own aspect, placed in the box
        return (x + left, y + top, rw, rh), None
    return (x, y, w, h), (-left / rw, -top / rh, (rw - w + left) / rw, (rh - h + top) / rh)


def add_picture(slide: Slide, item: dict[str, Any], file: Path) -> None:
    natural = item.get("natural")
    if not natural:
        from PIL import Image

        with Image.open(file) as image:
            natural = image.size
    (x, y, w, h), crop = placement(item, natural)
    pic = slide.shapes.add_picture(str(file), emu(x), emu(y), emu(w), emu(h))
    if crop:
        pic.crop_left, pic.crop_top, pic.crop_right, pic.crop_bottom = crop
    kind, adjustments = geometry(item.get("radius") or [0] * 4, w, h)
    if kind != MSO_SHAPE.RECTANGLE:
        pic.auto_shape_type = kind
        geom = pic._element.spPr.find(qn("a:prstGeom"))  # pyright: ignore[reportPrivateUsage]
        av = geom.find(qn("a:avLst"))  # pyright: ignore[reportOptionalMemberAccess]
        if av is None:
            av = etree.SubElement(geom, qn("a:avLst"))  # pyright: ignore[reportArgumentType]
        names = ["adj"] if len(adjustments) == 1 else ["adj1", "adj2"]
        for name, value in zip(names, adjustments, strict=False):
            av.append(a("gd", name=name, fmla=f"val {int(value * 100000)}"))
    if item.get("rot"):
        pic.rotation = item["rot"]
    opacity = item.get("opacity", 1)
    if opacity < 0.99:
        blip = pic._element.find(".//" + qn("a:blip"))  # pyright: ignore[reportPrivateUsage]
        blip.append(a("alphaModFix", amt=int(opacity * 100000)))  # pyright: ignore[reportOptionalMemberAccess]
    if item.get("shadow"):
        lst = a("effectLst")
        lst.append(shadow_xml(item["shadow"], opacity))
        pic._element.spPr.append(lst)  # pyright: ignore[reportPrivateUsage]


def font_face(family: str, weight: int) -> tuple[str, bool]:
    """The installed face for a CSS family and weight, and whether to set bold."""
    family = GENERIC.get(family, family)
    if weight in WEIGHT_NAMES:
        named = f"{family} {WEIGHT_NAMES[weight]}"
        if named in installed_fonts():
            return named, False
    near = min(WEIGHT_NAMES, key=lambda k: abs(k - weight)) if weight not in (400, 700) else None
    if near and abs(near - weight) <= 50 and f"{family} {WEIGHT_NAMES[near]}" in installed_fonts():
        return f"{family} {WEIGHT_NAMES[near]}", False
    return family, weight >= 600


def add_text(slide: Slide, item: dict[str, Any]) -> None:
    lines = item["lines"]
    size = item["firstSize"]
    lh = item["lineHeight"] or size * 1.2
    # the browser's line breaks are kept (no re-wrapping); spare width keeps alignment stable
    pad = item["w"] * 0.06 + 4
    x, w = item["x"], item["w"] + pad
    if item["align"] == "right":
        x -= pad
    elif item["align"] == "center":
        x -= pad / 2
    n = len(lines)
    glyph = item["h"] / n if n else size * 1.2
    y = item["y"] - max(0.0, (lh - glyph) / 2)
    h = max(lh * n, item["h"])
    box = slide.shapes.add_textbox(emu(x), emu(y), emu(w), emu(h))
    if item.get("rot"):
        box.rotation = item["rot"]
    tf = box.text_frame
    tf.word_wrap = False
    tf.auto_size = None
    tf.vertical_anchor = MSO_ANCHOR.TOP
    tf.margin_left = tf.margin_right = tf.margin_top = tf.margin_bottom = 0  # pyright: ignore[reportAttributeAccessIssue]
    body = tf._txBody  # pyright: ignore[reportPrivateUsage]
    for p in body.findall(qn("a:p")):
        body.remove(p)
    p = etree.SubElement(body, qn("a:p"))
    ppr = etree.SubElement(p, qn("a:pPr"))
    ppr.set("algn", {"left": "l", "right": "r", "center": "ctr"}.get(item["align"], "l"))
    if item["dir"] == "rtl":
        ppr.set("rtl", "1")
    if item.get("indent"):  # a list item: the marker hangs before the lines
        ppr.set("marL", str(int(item["indent"] * EMU)))
        ppr.set("indent", str(-int(item["indent"] * EMU)))
    spacing = etree.SubElement(ppr, qn("a:lnSpc"))
    etree.SubElement(spacing, qn("a:spcPts")).set("val", str(int(lh * 0.75 * 100)))
    last = next(line[0] for line in lines if line)
    for i, line in enumerate(lines):
        if i:
            last = line[0] if line else last  # an empty line (two <br>) keeps the style before
            br = etree.SubElement(p, qn("a:br"))
            br.append(run_props(last["style"], last["text"]))
        for run in line:
            r = etree.SubElement(p, qn("a:r"))
            r.append(run_props(run["style"], run["text"]))
            if "gap" in run:  # an inline element's padding: one no-break space this wide
                r[0].set("spc", str(int(run["gap"] * 75)))
            etree.SubElement(r, qn("a:t")).text = run["text"]


def run_props(st: dict[str, Any], text: str) -> Element:
    face, bold = font_face(st["font"], st["weight"])
    rpr = a("rPr", lang="ar-SA" if ARABIC.search(text) else "en-US", sz=round(st["size"] * 75))
    if bold:
        rpr.set("b", "1")
    if st["italic"]:
        rpr.set("i", "1")
    if st["underline"]:
        rpr.set("u", "sng")
    if st["spacing"]:
        rpr.set("spc", str(int(st["spacing"] * 75)))
    opacity = st.get("opacity", 1)
    if st.get("gradient"):
        rpr.append(fill_xml(st["gradient"], opacity))
    elif st.get("color"):
        solid = a("solidFill")
        solid.append(clr(st["color"], opacity))
        rpr.append(solid)
    if st.get("shadow"):
        lst = a("effectLst")
        lst.append(shadow_xml(st["shadow"], opacity))
        rpr.append(lst)
    rpr.append(a("latin", typeface=face))
    rpr.append(a("cs", typeface=face if face.startswith(ARABIC_FAMILIES) else ARABIC_FONT))
    return rpr


def draw(
    slide: Slide, measured: dict[str, Any], workdir: Path, uploads: Path, problems: list[Problem], number: int
) -> None:
    roots = [workdir.resolve(), uploads.resolve(), ICONS.resolve()]
    base, *layers = measured["background"]  # an opaque colour, then gradient layers
    slide.background.fill.solid()
    slide.background.fill.fore_color.rgb = RGBColor.from_string(hexa(base["color"])[0])
    for layer in layers:
        add_shape(slide, {"x": 0, "y": 0, "w": W, "h": H, "fill": layer, "opacity": 1})
    for item in measured["items"]:
        kind = item["type"]
        if kind == "shape":
            add_shape(slide, item)
        elif kind == "text":
            add_text(slide, item)
        elif kind == "image":
            src = item["src"]
            if src.startswith("missing-"):
                continue
            if src.startswith("file:") and not allowed(src, roots):
                continue  # Chromium blocked it and measure reported it
            file = image_bytes(src, workdir, item["w"], item["h"])
            if file is None:
                problems.append(Problem("image.missing", {"path": src}, number))
                continue
            try:
                add_picture(slide, item, file)
            except Exception as e:
                if file.resolve().is_relative_to(uploads.resolve()):
                    problems.append(Problem("deck.upload_bad", {"id": file.stem, "error": str(e)}, number))
                else:
                    problems.append(Problem("deck.image_bad", {"src": src, "error": str(e)}, number))
        elif kind == "svg":
            add_picture(slide, item, svg_png(item["markup"], item["w"], item["h"], workdir))
    for problem in measured["problems"]:
        problems.append(Problem(problem["code"], problem["params"], number))


def used_fonts(measured: list[dict[str, Any]]) -> set[str]:
    return {  # pyright: ignore[reportReturnType]
        GENERIC.get(run["style"]["font"], run["style"]["font"])
        for m in measured
        for item in m["items"]
        if item["type"] == "text"
        for line in item["lines"]
        for run in line
    }


def render(
    spec: DesignedDeckSpec, out: Path, uploads: Path, limits: DesignLimits, known: list[str] | None
) -> list[Problem]:
    """Write the deck to `out` (.pptx); return the problems found. `upload:<id>` sources come
    from `uploads`; `known` is the installation's list of fonts a slide may use (None: any installed font)."""
    problems: list[Problem] = []
    rtl = spec.direction == "rtl"
    with tempfile.TemporaryDirectory(dir=uploads.parent) as tmp:
        workdir = Path(tmp)
        resolve = Assets(uploads, workdir)
        css = resolve(strip_forbidden(spec.css, problems), problems)
        pages: list[str] = []
        for number, s in enumerate(spec.slides, 1):
            pages.append(page(resolve(strip_forbidden(s.html, problems, number), problems, number), css, rtl))
        measured = measure(pages, workdir, uploads, limits)
        usable = installed_fonts() if known is None else installed_fonts() & (set(known) | set(GENERIC.values()))
        missing = sorted(f for f in used_fonts(measured) if f not in usable)
        if missing:
            problems.append(Problem("deck.fonts", {"fonts": ", ".join(missing)}))
        prs = Presentation()
        prs.slide_width, prs.slide_height = emu(W), emu(H)
        blank = prs.slide_layouts[6]
        for number, (slide_spec, m) in enumerate(zip(spec.slides, measured, strict=True), 1):
            slide = prs.slides.add_slide(blank)
            draw(slide, m, workdir, uploads, problems, number)
            if slide_spec.notes:
                slide.notes_slide.notes_text_frame.text = slide_spec.notes  # pyright: ignore[reportOptionalMemberAccess]
        prs.core_properties.title = spec.title
        fontembed.embed(prs)  # PowerPoint then shows the fonts on a PC without them
        prs.save(out)  # pyright: ignore[reportArgumentType]
    return problems


def sheets(pages: int, images: int) -> list[range]:
    """The pages on each review image: `t = ceil(pages / images)` pages per sheet, so every page is on exactly one of at
    most `images` sheets."""
    per_sheet = math.ceil(pages / images) if pages else 1
    return [range(first, min(first + per_sheet, pages)) for first in range(0, pages, per_sheet)]


def review_images(preview: Path, out: Path, limits: DesignLimits) -> list[Path]:
    """What the model looks at, from the preview PDF: `limits.review_images` images at most. A page per image
    (1024x576) when they are enough; otherwise sheets (1280x720) with several pages in a grid, each with its number.
    PNGs of `limits.review_image_max_bytes` or more are quantised to 256 colours."""
    from PIL import Image, ImageDraw, ImageFont

    if limits.review_images == 0:
        return []
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(
            ["/usr/bin/pdftoppm", "-png", "-scale-to-x", "1024", "-scale-to-y", "576", "-l", str(limits.max_slides),
             str(preview), f"{tmp}/page"],
            check=True, capture_output=True, timeout=limits.convert_timeout_ms / 1000,
        )  # fmt: skip
        pages = [Image.open(f).convert("RGB") for f in sorted(Path(tmp).glob("page-*.png"))]
    groups = sheets(len(pages), limits.review_images)
    if all(len(group) == 1 for group in groups):
        images = pages
    else:
        gap = 8
        cols = math.ceil(math.sqrt(len(groups[0])))
        rows = math.ceil(len(groups[0]) / cols)
        tw, th = (W - (cols + 1) * gap) // cols, (H - (rows + 1) * gap) // rows
        font = ImageFont.load_default(size=18)
        images = []
        for group in groups:
            sheet = Image.new("RGB", (W, H), "#3f3f46")
            draw = ImageDraw.Draw(sheet)
            for i, page in enumerate(group):
                tile = pages[page].copy()
                tile.thumbnail((tw, th))
                x = gap + (i % cols) * (tw + gap) + (tw - tile.width) // 2
                y = gap + (i // cols) * (th + gap) + (th - tile.height) // 2
                sheet.paste(tile, (x, y))
                label = str(page + 1)
                draw.rounded_rectangle((x + 6, y + 6, x + 18 + 11 * len(label), y + 32), radius=6, fill="#18181b")
                draw.text((x + 12, y + 8), label, fill="white", font=font)
            images.append(sheet)
    files: list[Path] = []
    for i, image in enumerate(images, 1):
        file = out / f"review-{i}.png"
        image.save(file, optimize=True)
        if file.stat().st_size >= limits.review_image_max_bytes:  # photos: fewer colours, same pixels
            image.quantize(256).save(file, optimize=True)
        files.append(file)
    return files
