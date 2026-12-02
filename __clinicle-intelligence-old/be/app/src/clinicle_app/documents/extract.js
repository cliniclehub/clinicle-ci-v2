// Runs inside a rendered 1280x720 HTML slide (page scripts are off; this runs in Playwright's
// evaluate). Returns what html_deck.py needs to redraw the slide as native PowerPoint shapes:
// {items: [...], problems: [{code, params}, ...]} in paint order. Coordinates are CSS px of the slide.
// `limits` is {boxOverlapPx}: how far a box may overlap another box or cross the slide edge.
// oxlint-disable-next-line no-unused-expressions -- Playwright evaluates this arrow function: it is the file's value
(limits) => {
  const W = 1280, H = 720;
  const items = [];
  const problems = [];
  const problem = (code, params) => problems.push({ code, params });
  let order = 0;

  const INLINE = new Set(["inline", "contents"]);
  const SKIP = new Set(["SCRIPT", "STYLE", "HEAD", "META", "TITLE", "LINK", "NOSCRIPT", "TEMPLATE"]);

  function color(c) {
    // "rgb(1, 2, 3)" / "rgba(1, 2, 3, 0.5)" / "transparent" -> [r, g, b, a] or null
    const m = c && c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    const a = p.length > 3 ? p[3] : 1;
    return a > 0 ? [p[0], p[1], p[2], a] : null;
  }

  function splitTop(s) {
    // split on commas that are not inside parentheses
    const out = [];
    let depth = 0, cur = "";
    for (const ch of s) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  function gradient(bg) {
    // the first linear/radial gradient of a computed background-image
    const m = bg.match(/(repeating-)?(linear|radial)-gradient\((.*)\)/);
    if (!m || m[1]) return null;
    const parts = splitTop(m[3]);
    let angle = 180, shape = null;
    if (m[2] === "linear") {
      const first = parts[0];
      if (first.endsWith("deg")) { angle = parseFloat(first); parts.shift(); }
      else if (first.endsWith("turn")) { angle = parseFloat(first) * 360; parts.shift(); }
      else if (first.startsWith("to ")) {
        const d = first.slice(3);
        const map = { "top": 0, "right": 90, "bottom": 180, "left": 270, "top right": 45,
          "right top": 45, "bottom right": 135, "right bottom": 135, "bottom left": 225,
          "left bottom": 225, "top left": 315, "left top": 315 };
        angle = map[d] ?? 180; parts.shift();
      }
    } else if (!/^rgba?\(/.test(parts[0])) { shape = parts.shift(); }
    const stops = [];
    parts.forEach((p) => {
      const c = color(p) || (/transparent/.test(p) ? [0, 0, 0, 0] : null);
      if (!c) return;
      const pos = p.match(/\)\s+(-?[\d.]+)%/) || p.match(/transparent\s+(-?[\d.]+)%/);
      stops.push([pos ? parseFloat(pos[1]) / 100 : null, c]);
    });
    if (stops.length < 2) return null;
    stops.forEach((s, i) => { if (s[0] === null) s[0] = i / (stops.length - 1); });
    // a radial gradient's centre ("circle at 80% 20%"), as fractions of the box
    const keys = { left: 0, top: 0, center: 50, right: 100, bottom: 100 };
    const at = (shape || "").match(/at\s+(\S+)\s+(\S+)/);
    const centre = at ? at.slice(1, 3).map((v) => (v in keys ? keys[v] : parseFloat(v)) / 100) : [0.5, 0.5];
    return { kind: m[2], angle, shape, stops, centre: centre.map((v) => (isNaN(v) ? 0.5 : Math.max(0, Math.min(1, v)))) };
  }

  function layers(cs) {
    // the background as fills, bottom first: the colour, then the gradient layers (CSS lists top first)
    const out = [];
    const c = color(cs.backgroundColor);
    if (c) out.push({ kind: "solid", color: c });
    if (cs.backgroundImage !== "none") {
      for (const layer of splitTop(cs.backgroundImage).reverse()) {
        const g = gradient(layer);
        if (g) out.push(g);
      }
    }
    return out;
  }

  function px(v, size) {
    if (!v) return 0;
    if (v.endsWith("%")) return (parseFloat(v) / 100) * size;
    return parseFloat(v) || 0;
  }

  function shadow(s) {
    if (!s || s === "none") return null;
    const first = splitTop(s)[0];
    if (/inset/.test(first)) return null;
    const c = color(first);
    const nums = first.replace(/rgba?\([^)]*\)/, "").trim().split(/\s+/).map(parseFloat);
    if (!c) return null;
    return { x: nums[0] || 0, y: nums[1] || 0, blur: nums[2] || 0, color: c };
  }

  function opacityOf(el) {
    let o = 1;
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) o *= parseFloat(getComputedStyle(e).opacity);
    return o;
  }

  function zOf(el) {
    // the z-index of the nearest positioned ancestor (or self) that sets one
    for (let e = el; e && e.nodeType === 1 && e !== document.body; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.position !== "static" && cs.zIndex !== "auto") return parseInt(cs.zIndex, 10);
    }
    return 0;
  }

  function rotation(el, cs) {
    if (cs.transform === "none") return 0;
    const m = cs.transform.match(/matrix\(([^)]+)\)/);
    if (!m) { problem("deck.transform3d", { what: describe(el) }); return 0; }
    const [a, b] = m[1].split(",").map(Number);
    return Math.round((Math.atan2(b, a) * 180) / Math.PI * 100) / 100;
  }

  function box(el, cs, rot) {
    const r = el.getBoundingClientRect();
    if (!rot) return { x: r.left, y: r.top, w: r.width, h: r.height };
    // rotated: the untransformed size around the same centre
    const w = el.offsetWidth, h = el.offsetHeight;
    return { x: r.left + r.width / 2 - w / 2, y: r.top + r.height / 2 - h / 2, w, h };
  }

  function where(b) {
    // a box in numbers the model can act on
    const r = Math.round;
    return `x ${r(b.x)}-${r(b.x + b.w)}, y ${r(b.y)}-${r(b.y + b.h)}`;
  }

  function describe(el) {
    const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/)[0] : "";
    const text = (el.textContent || "").trim().slice(0, 30);
    return `<${el.tagName.toLowerCase()}${cls}>${text ? ` '${text}'` : ""}`;
  }

  const owners = new Map(); // item -> the element it came from (not returned)
  const boxes = []; // the drawn boxes that hold text (cards, pills), for the box checks (not returned)

  function push(item, el) {
    item.z = zOf(el);
    item.order = order++;
    owners.set(item, el);
    items.push(item);
  }

  function radii(cs, w, h) {
    return [
      px(cs.borderTopLeftRadius, Math.min(w, h)), px(cs.borderTopRightRadius, Math.min(w, h)),
      px(cs.borderBottomRightRadius, Math.min(w, h)), px(cs.borderBottomLeftRadius, Math.min(w, h)),
    ];
  }

  function shapeOf(el, cs) {
    const rot = rotation(el, cs);
    const b = box(el, cs, rot);
    if (b.w < 0.5 || b.h < 0.5) return;
    const opacity = opacityOf(el);
    const textClip = cs.backgroundClip === "text" || cs.webkitBackgroundClip === "text";
    const fills = textClip ? [] : layers(cs);
    const fill = fills[0] || null;
    const bw = Math.max(...["Top", "Right", "Bottom", "Left"].map((s) => parseFloat(cs[`border${s}Width`]) || 0));
    const sameBorder = ["Right", "Bottom", "Left"].every(
      (s) => cs[`border${s}Width`] === cs.borderTopWidth && cs[`border${s}Color`] === cs.borderTopColor);
    let border = null;
    if (bw > 0) {
      const c = color(cs.borderTopColor);
      if (c && sameBorder && cs.borderTopStyle !== "none") border = { w: bw, color: c, dash: cs.borderTopStyle === "dashed" };
      else if (!sameBorder) {
        // one-sided borders (accent bars, dividers) become thin rectangles
        for (const [side, edge] of [["Top", "t"], ["Right", "r"], ["Bottom", "b"], ["Left", "l"]]) {
          const w = parseFloat(cs[`border${side}Width`]) || 0;
          const sc = color(cs[`border${side}Color`]);
          if (!w || !sc || cs[`border${side}Style`] === "none") continue;
          const r = { x: b.x, y: b.y, w: b.w, h: b.h };
          if (edge === "t") r.h = w; if (edge === "b") { r.y = b.y + b.h - w; r.h = w; }
          if (edge === "l") r.w = w; if (edge === "r") { r.x = b.x + b.w - w; r.w = w; }
          push({ type: "shape", ...r, rot: 0, radius: [0, 0, 0, 0], fill: { kind: "solid", color: sc }, opacity }, el);
        }
      }
    }
    const sh = shadow(cs.boxShadow);
    const blurM = cs.filter.match(/blur\(([\d.]+)px\)/);
    const bgUrl = cs.backgroundImage.match(/url\("?([^")]+)"?\)/);
    const ellipse = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"].every(
      (k) => cs[`border${k}Radius`].endsWith("%") && parseFloat(cs[`border${k}Radius`]) >= 50);
    const blur = blurM ? parseFloat(blurM[1]) : 0;
    if (fill || border || sh) {
      // a CSS border lies inside the box; a PowerPoint outline is centred on the shape's edge
      const inset = border ? border.w / 2 : 0;
      const ib = { x: b.x + inset, y: b.y + inset, w: b.w - 2 * inset, h: b.h - 2 * inset };
      push({ type: "shape", ...ib, rot, radius: radii(cs, b.w, b.h).map((r) => Math.max(0, r - inset)), ellipse, fill,
        border, shadow: fill ? sh : null, blur, opacity }, el);
      // a filter (a blurred glow) or a box without text is decoration
      // a negative margin pulls it over its neighbour on purpose (a stack of initials)
      const pulled = ["Top", "Right", "Bottom", "Left"].some((s) => parseFloat(cs[`margin${s}`]) < 0);
      if (!rot && cs.filter === "none" && opacity > 0.01 && el.textContent.trim()) {
        boxes.push({ ...b, el, radius: radii(cs, b.w, b.h), ellipse, pulled });
      }
    }
    for (const extra of fills.slice(1)) {
      push({ type: "shape", ...b, rot, radius: radii(cs, b.w, b.h), ellipse, fill: extra, blur, opacity }, el);
    }
    if (bgUrl) {
      push({ type: "image", ...b, rot, src: bgUrl[1], fit: cs.backgroundSize === "contain" ? "contain" : "cover",
        position: cs.backgroundPosition, radius: radii(cs, b.w, b.h), opacity, natural: null }, el);
    }
  }

  function imageOf(el, cs) {
    const rot = rotation(el, cs);
    const outer = box(el, cs, rot);
    // the picture fills the content box; its background and border were drawn by shapeOf
    const side = (s) => (parseFloat(cs[`border${s}Width`]) || 0) + (parseFloat(cs[`padding${s}`]) || 0);
    const [t, r, bt, l] = ["Top", "Right", "Bottom", "Left"].map(side);
    const b = { x: outer.x + l, y: outer.y + t, w: outer.w - l - r, h: outer.h - t - bt };
    if (b.w < 0.5 || b.h < 0.5) return;
    const src = el.getAttribute("src") || "";
    if (src.startsWith("missing-")) return; // a missing upload: html_deck.py reported it
    if (!el.complete || !el.naturalWidth) { problem("image.missing", { path: el.currentSrc || src }); return; }
    const inset = Math.max(t, r, bt, l);
    push({ type: "image", ...b, rot, src: el.currentSrc || el.src, fit: cs.objectFit,
      position: cs.objectPosition, radius: radii(cs, outer.w, outer.h).map((v) => Math.max(0, v - inset)),
      opacity: opacityOf(el), shadow: layers(cs).length ? null : shadow(cs.boxShadow),
      natural: [el.naturalWidth, el.naturalHeight] }, el);
  }

  function svgOf(el, _cs) {
    const r = el.getBoundingClientRect();
    if (r.width < 0.5 || r.height < 0.5) return;
    const clone = el.cloneNode(true);
    clone.setAttribute("width", r.width);
    clone.setAttribute("height", r.height);
    if (!clone.getAttribute("xmlns")) clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    // currentColor and inherited stroke/fill are resolved to the computed values
    const walk = (src, dst) => {
      const s = getComputedStyle(src);
      for (const prop of ["fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "opacity", "stop-color"]) {
        const v = s.getPropertyValue(prop);
        if (v) dst.setAttribute(prop, v);
      }
      [...src.children].forEach((c, i) => walk(c, dst.children[i]));
    };
    walk(el, clone);
    push({ type: "svg", x: r.left, y: r.top, w: r.width, h: r.height, rot: 0,
      markup: new XMLSerializer().serializeToString(clone), opacity: opacityOf(el) }, el);
  }

  // --- text: one text box per block that holds text directly or through inline children ---

  function runStyle(el) {
    const cs = getComputedStyle(el);
    const clip = cs.backgroundClip === "text" || cs.webkitBackgroundClip === "text";
    let fill = color(cs.webkitTextFillColor) || color(cs.color);
    let grad = null;
    if (clip) {
      // gradient text: the nearest ancestor-or-self with background-clip: text
      grad = gradient(cs.backgroundImage);
    }
    if (!grad && clip) grad = null;
    return {
      font: cs.fontFamily.split(",")[0].replace(/["']/g, "").trim(),
      fonts: cs.fontFamily,
      weight: parseInt(cs.fontWeight, 10),
      italic: cs.fontStyle === "italic",
      size: parseFloat(cs.fontSize),
      color: grad ? null : fill,
      gradient: grad,
      spacing: cs.letterSpacing === "normal" ? 0 : parseFloat(cs.letterSpacing) || 0,
      underline: cs.textDecorationLine.includes("underline"),
      transform: cs.textTransform,
      opacity: opacityOf(el),
      shadow: cs.textShadow !== "none" ? shadow(cs.textShadow) : null,
    };
  }

  function words(node) {
    // [text, rect] per word of a text node (spaces stay on the preceding word)
    const out = [];
    const text = node.textContent;
    const re = /\S+\s*/g;
    let m;
    const range = document.createRange();
    while ((m = re.exec(text))) {
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].trimEnd().length);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      if (!rects.length) continue;
      // a word that wraps inside itself (long words) keeps its first fragment's line; the
      // fragments on that line (a bidi word such as "+25%" in rtl) count together
      const first = rects[0], mid = first.top + first.height / 2;
      const same = rects.filter((r) => Math.abs(r.top + r.height / 2 - mid) < first.height / 2);
      const left = Math.min(...same.map((r) => r.left)), right = Math.max(...same.map((r) => r.right));
      out.push([m[0], { left, right, top: first.top, bottom: first.bottom, width: right - left, height: first.height }, rects]);
    }
    return out;
  }

  function inlineBox(el, cs) {
    // an inline element with its own background or border (a highlighted word, a pill): a shape
    // behind each of its line fragments
    const fill = layers(cs)[0] || null;
    const bw = parseFloat(cs.borderTopWidth) || 0;
    const bc = color(cs.borderTopColor);
    const border = bw && bc && cs.borderTopStyle !== "none" ? { w: bw, color: bc, dash: cs.borderTopStyle === "dashed" } : null;
    if (!fill && !border) return;
    for (const r of el.getClientRects()) {
      if (r.width < 0.5 || r.height < 0.5) continue;
      push({ type: "shape", x: r.left, y: r.top, w: r.width, h: r.height, rot: 0, radius: radii(cs, r.width, r.height),
        ellipse: false, fill, border, shadow: null, blur: 0, opacity: opacityOf(el) }, el);
    }
  }

  function marker(block, bcs, style) {
    // a list item's marker (::marker is not measured): its text and width
    if (block.tagName !== "LI" || bcs.display !== "list-item" || bcs.listStyleType === "none") return null;
    const bullets = { disc: "•", circle: "◦", square: "▪" };
    let text = bullets[bcs.listStyleType];
    if (!text) {
      const list = block.parentElement;
      const start = list && list.tagName === "OL" ? list.start : 1;
      const index = [...(list ? list.children : [])].filter((c) => c.tagName === "LI").indexOf(block);
      text = `${start + Math.max(0, index)}.`;
    }
    text += " ";
    const ctx = document.createElement("canvas").getContext("2d");
    ctx.font = `${style.italic ? "italic " : ""}${style.weight} ${style.size}px ${style.fonts}`;
    return { text, width: ctx.measureText(text).width };
  }

  function textOf(block) {
    const bcs = getComputedStyle(block);
    const tokens = []; // {text, style, rect} or {br}
    const visit = (node, styleEl) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          if (!child.textContent.trim()) {
            if (tokens.length && child.textContent.length) tokens.push({ space: true });
            continue;
          }
          if (tokens.length && /^\s/.test(child.textContent)) tokens.push({ space: true });
          const st = runStyle(styleEl);
          if (st.opacity <= 0.01) continue;
          for (const [t, rect] of words(child)) {
            let text = t.replace(/\s+/g, " ");
            if (st.transform === "uppercase") text = text.toUpperCase();
            else if (st.transform === "lowercase") text = text.toLowerCase();
            tokens.push({ text, style: st, rect });
          }
        } else if (child.nodeType === 1) {
          if (child.tagName === "BR") { tokens.push({ br: true }); continue; }
          const ccs = getComputedStyle(child);
          if (ccs.display === "none" || ccs.visibility === "hidden") continue;
          if (INLINE.has(ccs.display) && !["IMG", "SVG", "svg"].includes(child.tagName)) {
            inlineBox(child, ccs);
            // an inline element's own padding, border and margin (a pill around a word) are gaps
            const [start, end] = ccs.direction === "rtl" ? ["Right", "Left"] : ["Left", "Right"];
            const gap = (s) => ["padding", "margin"].reduce((n, k) => n + (parseFloat(ccs[`${k}${s}`]) || 0),
              parseFloat(ccs[`border${s}Width`]) || 0);
            if (gap(start) > 0.5) tokens.push({ gap: gap(start), el: child });
            visit(child, child);
            if (gap(end) > 0.5) tokens.push({ gap: gap(end), el: child });
          }
        }
      }
    };
    visit(block, block);
    const real = tokens.filter((t) => t.text);
    if (!real.length) return;

    // lines: a new line starts where a word sits clearly below the previous one, or at <br>
    const lines = [[]];
    let lastTop = null;
    for (const t of tokens) {
      if (t.br) { lines.push([]); lastTop = null; continue; }
      if (t.space) {
        const l = lines[lines.length - 1], last = l[l.length - 1];
        if (last && last.gap !== undefined) l.push({ text: " ", style: last.style });
        else if (last && !last.text.endsWith(" ")) last.text += " ";
        continue;
      }
      if (t.gap) {
        const style = runStyle(t.el);
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.font = `${style.italic ? "italic " : ""}${style.weight} ${style.size}px ${style.fonts}`;
        lines[lines.length - 1].push({ text: "\u00a0", style, gap: t.gap - ctx.measureText("\u00a0").width });
        continue;
      }
      const top = t.rect.top + t.rect.height / 2;
      if (lastTop !== null && top - lastTop > t.rect.height * 0.5) lines.push([]);
      lastTop = top;
      const line = lines[lines.length - 1];
      const last = line[line.length - 1];
      if (last && last.style === t.style && last.gap === undefined) last.text += t.text;
      else line.push({ text: t.text, style: t.style });
    }
    lines.forEach((l) => { const end = l[l.length - 1]; if (end && end.gap === undefined) end.text = end.text.trimEnd(); });
    // an empty line between two (from <br><br>) stays; empty lines at either end take no room
    while (!lines[0].length) lines.shift();
    while (!lines[lines.length - 1].length) lines.pop();

    let left = Math.min(...real.map((t) => t.rect.left));
    let right = Math.max(...real.map((t) => t.rect.right));
    const top = Math.min(...real.map((t) => t.rect.top));
    const bottom = Math.max(...real.map((t) => t.rect.bottom));
    const lh = bcs.lineHeight === "normal" ? parseFloat(bcs.fontSize) * 1.2 : parseFloat(bcs.lineHeight);
    let align = bcs.textAlign;
    const dir = bcs.direction;
    if (align === "start") align = dir === "rtl" ? "right" : "left";
    if (align === "end") align = dir === "rtl" ? "left" : "right";
    if (align === "justify") align = dir === "rtl" ? "right" : "left";
    // a flex/grid-centred single line has text-align start but sits centred: keep the measured box
    const rot = rotation(block, bcs);
    const mark = marker(block, bcs, real[0].style);
    if (mark) {
      lines[0].unshift({ text: mark.text, style: real[0].style });
      if (dir === "rtl") right += mark.width; else left -= mark.width;
    }
    push({ type: "text", x: left, y: top, w: right - left, h: bottom - top, rot,
      lines, align, dir, lineHeight: lh, indent: mark ? mark.width : 0,
      firstSize: real[0].style.size, what: describe(block) }, block);

    if (bcs.overflow !== "visible" && (block.scrollHeight > block.clientHeight + 2 || block.scrollWidth > block.clientWidth + 2)) {
      const tall = block.scrollHeight - block.clientHeight, wide = block.scrollWidth - block.clientWidth;
      const needs = [tall > 2 && `${tall} px more height`, wide > 2 && `${wide} px more width`].filter(Boolean).join(" and ");
      const r = block.getBoundingClientRect();
      problem("deck.text_cut", { what: describe(block), needs, box: where({ x: r.left, y: r.top, w: r.width, h: r.height }) });
    }
    if (left < -2 || top < -2 || right > W + 2 || bottom > H + 2) {
      const b = { x: left, y: top, w: right - left, h: bottom - top };
      problem("deck.text_off_slide", { what: describe(block), box: where(b), moves: moves(b) });
    }
  }

  function moves(b) {
    // what brings a box back onto the slide
    const out = [];
    if (b.h > H) out.push(`make it shorter: it is ${Math.ceil(b.h)} px tall`);
    else if (b.y + b.h > H) out.push(`move it up by ${Math.ceil(b.y + b.h - H)} px`);
    else if (b.y < 0) out.push(`move it down by ${Math.ceil(-b.y)} px`);
    if (b.w > W) out.push(`make it narrower: it is ${Math.ceil(b.w)} px wide`);
    else if (b.x + b.w > W) out.push(`move it left by ${Math.ceil(b.x + b.w - W)} px`);
    else if (b.x < 0) out.push(`move it right by ${Math.ceil(-b.x)} px`);
    return out.join(" and ");
  }

  // --- the walk ---

  function walk(el) {
    if (SKIP.has(el.tagName)) return;
    const cs = getComputedStyle(el);
    if (cs.display === "none") return;
    const hidden = cs.visibility === "hidden";
    for (const pseudo of ["::before", "::after"]) {
      const p = getComputedStyle(el, pseudo);
      if (p.content && p.content !== "none" && p.content !== "normal" && p.display !== "none") {
        problem("deck.pseudo_element", { what: describe(el) });
      }
    }
    if (el.tagName.toLowerCase() === "svg") { if (!hidden) svgOf(el, cs); return; }
    if (el.tagName === "IMG") { if (!hidden) { shapeOf(el, cs); imageOf(el, cs); } return; }
    if (cs.clipPath !== "none" || (cs.maskImage && cs.maskImage !== "none")) {
      problem("deck.clip_mask", { what: describe(el) });
    }
    if (!hidden && el !== document.body && el !== document.documentElement) shapeOf(el, cs);
    if (!hidden && !INLINE.has(cs.display)) textOf(el);
    for (const child of el.children) {
      const ccs = getComputedStyle(child);
      // inline children were drawn as runs of this block's text, unless they are images/svg
      if (INLINE.has(ccs.display) && !["IMG"].includes(child.tagName) && child.tagName.toLowerCase() !== "svg") {
        // an inline element may still hold blocks or images (rare): walk its non-inline descendants
        for (const g of child.querySelectorAll("img, svg")) walk(g);
        continue;
      }
      walk(child);
    }
  }

  // the slide background: body's, else html's
  const bodyCs = getComputedStyle(document.body);
  const htmlCs = getComputedStyle(document.documentElement);
  const background = layers(bodyCs).length ? layers(bodyCs) : layers(htmlCs);
  if (!background.length || background[0].kind !== "solid" || background[0].color[3] < 1) {
    background.unshift({ kind: "solid", color: [255, 255, 255, 1] });
  }

  walk(document.body);

  // overlapping text boxes
  const texts = items.filter((i) => i.type === "text" && !i.rot);
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i], b = texts[j];
      const ix = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const iy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ix > 2 && iy > 2 && ix * iy > 0.15 * Math.min(a.w * a.h, b.w * b.h)) {
        problem("deck.text_overlap", { first: a.what, second: b.what, firstBox: where(a), secondBox: where(b), shareX: Math.round(ix), shareY: Math.round(iy), vertical: Math.ceil(iy) + 8, sideways: Math.ceil(ix) + 8 });
      }
    }
  }

  // boxes that overlap each other or run off the slide. A box as wide or as tall as the slide is a background or a
  // band, and a box inside another (in the page or on the slide) is nested: neither is a problem
  const tol = limits.boxOverlapPx;
  const inside = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
  const cards = boxes.filter((b) => !((b.x <= 0 && b.x + b.w >= W) || (b.y <= 0 && b.y + b.h >= H)));
  // is (x, y) inside the box's drawn shape (its rounded corners or its ellipse), at least d px from its edge?
  const within = (b, x, y, d) => {
    const l = b.x + d, t = b.y + d, r = b.x + b.w - d, btm = b.y + b.h - d;
    if (x < l || x > r || y < t || y > btm) return false;
    const corner = (cx, cy, rx, ry) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
    if (b.ellipse) return corner((l + r) / 2, (t + btm) / 2, Math.max(0.5, (r - l) / 2), Math.max(0.5, (btm - t) / 2));
    const [tl, tr, br, bl] = b.radius.map((v) => Math.min(Math.max(0, v - d), (r - l) / 2, (btm - t) / 2));
    if (x < l + tl && y < t + tl) return corner(l + tl, t + tl, tl, tl);
    if (x > r - tr && y < t + tr) return corner(r - tr, t + tr, tr, tr);
    if (x > r - br && y > btm - br) return corner(r - br, btm - br, br, br);
    if (x < l + bl && y > btm - bl) return corner(l + bl, btm - bl, bl, bl);
    return true;
  };
  // the shapes, each shrunk by half the allowance, share a point (the rectangles' corners alone are not enough)
  const meet = (a, b) => {
    const d = tol / 2;
    const x0 = Math.max(a.x, b.x) + d, x1 = Math.min(a.x + a.w, b.x + b.w) - d;
    const y0 = Math.max(a.y, b.y) + d, y1 = Math.min(a.y + a.h, b.y + b.h) - d;
    for (let i = 0; i <= 16; i++) {
      for (let k = 0; k <= 16; k++) {
        const x = x0 + ((x1 - x0) * i) / 16, y = y0 + ((y1 - y0) * k) / 16;
        if (within(a, x, y, d) && within(b, x, y, d)) return true;
      }
    }
    return false;
  };
  const named = new Set(); // a box already in an overlap problem: a cluster is not reported pair by pair
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const a = cards[i], b = cards[j];
      if (a.el.contains(b.el) || b.el.contains(a.el) || inside(a, b) || inside(b, a)) continue;
      if (a.pulled || b.pulled || (named.has(a) && named.has(b))) continue;
      const ix = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const iy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ix > tol && iy > tol && meet(a, b)) {
        named.add(a).add(b);
        problem("deck.box_overlap", { first: describe(a.el), second: describe(b.el), firstBox: where(a), secondBox: where(b), shareX: Math.round(ix), shareY: Math.round(iy), vertical: Math.ceil(iy) + 8, sideways: Math.ceil(ix) + 8 });
      }
    }
  }
  for (const b of cards) {
    if (b.x < -tol || b.y < -tol || b.x + b.w > W + tol || b.y + b.h > H + tol) {
      problem("deck.box_off_slide", { what: describe(b.el), box: where(b), moves: moves(b) });
    }
  }

  items.sort((a, b) => a.z - b.z || a.order - b.order);

  // a solid shape or picture painted over text hides it (the model often misses this in the images)
  const solid = (it) => {
    if (it.type === "text" || it.blur) return false;
    if (it.type !== "shape") return it.opacity >= 0.6;
    if (!it.fill) return false;
    const alpha = it.fill.kind === "solid" ? it.fill.color[3] : Math.min(...it.fill.stops.map((s) => s[1][3]));
    return alpha * it.opacity >= 0.6;
  };
  items.forEach((t, i) => {
    if (t.type !== "text" || t.rot) return;
    const tel = owners.get(t);
    for (const above of items.slice(i + 1)) {
      if (!solid(above)) continue;
      const el = owners.get(above);
      if (el === tel || el.contains(tel) || tel.contains(el)) continue;
      const ix = Math.min(t.x + t.w, above.x + above.w) - Math.max(t.x, above.x);
      const iy = Math.min(t.y + t.h, above.y + above.h) - Math.max(t.y, above.y);
      if (ix > 2 && iy > 2 && ix * iy > 0.12 * t.w * t.h) {
        problem("deck.covers_text", { what: describe(el), text: t.what, coverBox: where(above), textBox: where(t) });
        break;
      }
    }
  });

  // content bunched into the top of the slide, leaving a large empty bottom
  const content = items.filter((it) => !it.blur && !(it.w * it.h > 0.7 * W * H) && it.y < H && it.y + it.h > 0);
  const headline = items.some((it) => it.type === "text" && it.firstSize >= 36);
  if (content.length >= 4 && headline) {
    const bottom = Math.max(...content.map((it) => Math.min(H, it.y + it.h)));
    if (bottom < 0.6 * H) {
      problem("deck.top_heavy", { bottom: Math.round(bottom) });
    }
  }

  const bw = document.documentElement.scrollWidth, bh = document.documentElement.scrollHeight;
  if (bw > W + 2 || bh > H + 2) problem("deck.too_large", { width: bw, height: bh });
  return { background, items, problems: [...new Map(problems.map((p) => [JSON.stringify(p), p])).values()] };
}
