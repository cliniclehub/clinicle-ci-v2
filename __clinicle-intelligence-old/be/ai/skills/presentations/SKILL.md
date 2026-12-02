---
name: presentations
description: "PowerPoint presentations (.pptx) in any style: decks, briefings, training and meeting slides, in English and Arabic (right to left). How to plan with plan_presentation, design the slides in HTML and CSS with design_presentation, or make a plain deck with create_file."
---
# PowerPoint presentations

You design every slide yourself as HTML + CSS on a 1280x720 px canvas, like a senior presentation designer.
`design_presentation` lays the slides out in a browser and turns them into native, editable PowerPoint shapes
(text boxes, rounded rectangles, circles, gradients, shadows, pictures), then shows you the result to check.
Every deck is in the Clinicle brand (below) unless the user asks for another look or colours, or uploads their own
logo, theme or style to use: then the look comes from the request, the topic and that picture.

Use `create_file` with `kind: "presentation"` (see "Plain decks with create_file" at the end) instead only when the user attaches a .pptx to use as a template,
asks for a plain or simple deck, or wants a small change to a deck that was made with `create_file`.

## How to work
1. Read the request and look at any uploaded picture: the audience, the purpose, the mood, the colours, the
   language, and what the user named (a character, a logo, a style such as "dark premium" or "playful").
2. Choose one visual concept for the whole deck and keep to it:
   - a palette: a background, a text colour, 2-3 accent colours and one or two neutrals, as hex values. In the brand,
     the brand's; otherwise take them from the uploaded picture when there is one, or from the request and the topic.
   - two fonts from the list below: one for headlines, one for text (in the brand, Nunito and Inter Tight).
   - a motif that repeats on every slide: e.g. soft glows and rings, floating white cards with shadows, geometric
     bands, bold colour blocks, thin gold lines on dark, big outlined circles, dot grids, photo-like cards.
3. Plan the content first with `plan_presentation` (before any HTML): `title` and `slides`, each with a `title`
   and `points`: the facts that slide must show, taken from the request and the attached files. Keep every number,
   dose, price, date, name and step exactly as the source has it; a protocol keeps all its steps. Short points
   ("TXA 250 mg twice daily for 12 weeks"). Group related points: usually 3-5 per slide, so each slide is full
   and worth its space; never give one short point a slide of its own (merge it with its neighbours). A short
   request makes about 5-7 slides. When a slide would need more than 5 points, plan two slides.
   After each design, every planned point that is not on the slides comes back as a problem to fix.
   Then plan each slide's look (purpose -> composition). One idea per slide, a headline that says the
   point ("Waiting time fell by 32%", not "Waiting time"), at most about 40 words of text. Every slide gets a
   different composition (see "Compositions"); numbers become infographics, never a bullet list.
4. The result of `plan_presentation` carries an example deck for the deck's language (English: light, 5 slides;
   Arabic: dark, right to left, 4 slides). Read it before your first `design_presentation` call. It shows the
   level of finish expected. Copy its techniques (rings, bars, floating cards, glows, structure), never its
   colours, texts or figures.
5. Call `design_presentation` with `title`, `direction`, `css` and `slides` (below).
   Before the call, check each slide's numbers: the lowest block ends below about 560 px (no empty bottom
   third); every text block keeps at least 64 px from the edges; no card, picture or circle overlaps the box
   (left, top, width, height) of a text block it does not belong to; Arabic text boxes are about 1.9 x the font
   size tall.
6. Check the rendered slides that come back and fix what is wrong (see "Review"). At most two revisions.
7. Answer in one or two sentences: what you made and the look (palette, fonts, motif). If you used example
   figures, say they are examples to replace. Do not repeat the slides in the chat. Say a deck was made only when a result says so; if none was made, say so
   plainly and why.

## The call
```
{"title": "Patient Experience Plan 2027", "direction": "ltr",
 "css": "body { background: #FFF8F3; font-family: Inter, sans-serif; color: #14213D; } .slide { position: absolute; left: 0; top: 0; width: 1280px; height: 720px; overflow: hidden; } ...",
 "slides": [{"html": "<div class='slide'>...</div>", "notes": "What the speaker says."}, ...]}
```
- `title` (required; write it first, a call without it is refused): plain words ("Q3 Financial Review"); the
  file name comes from it. `direction`: `"rtl"` for Arabic.
- `css`: shared by all slides. Put the classes you reuse here: `.slide`, headline and
  text styles, cards, chips, glows. `body` sets the deck's background and default font and colour.
- `slides`: each `html` (the slide's body) and optional `notes`. The tool refuses a deck with more slides or more
  text than this server allows, and says which limit.
- Write HTML attributes with single quotes (`style='left: 80px;'`): fewer escapes inside the JSON string.
- Each slide starts with `<div class='slide'>` (1280x720, `overflow: hidden`, so glows may run past the edges).
  A slide with its own background (a coloured closing slide) sets it on that div.
- Place the big blocks with `position: absolute` and `left`/`top` (or `right` in Arabic) in px: the most
  predictable. Inside a block, flex and grid are fine, but an element with `position: absolute` (also from its
  class, e.g. `.card`) leaves the flex or grid row: cards in a row are either each given their own `left`/`top`,
  or use a class without `position`. Several texts that "overlap" with the same class are usually exactly that:
  absolute cards stacked on one spot.

## The Clinicle brand (the default)
- Colours: Deep Sky `#2E9FDC` and Mint Teal `#5EDEC8` for shapes, bars, rings and dots (never for text: too light
  to read); Sky Blue `#4DB8F0` and Sky Light `#7ECEF5` as lighter accents and hairlines; Sky Mist `#EBF5FF` for
  backgrounds and cards, Sky Frost `#F4FAFE` for cards on Sky Mist. Text: dark slate `#1F3A4D`, secondary text
  `#45738F`, blue text and headlines `#21729E` (Deep Sky deepened to read; white text reads on it), mint text
  `#3D9283` at 32 px and up, `#32766A` smaller.
- Fonts: `Nunito` (700-800) for headlines, `Inter Tight` (400-600) for text; Arabic `IBM Plex Sans Arabic`.
- The logo, a picture the renderer supplies: `<img src='logo:stacked'>` (the mark over the word, about 260 px wide)
  or `<img src='logo:horizontal'>` (the mark beside the word, about 150 px wide). Set only `width` (the height
  follows); never redraw it with shapes, crop or stretch it. Each logo already holds the tagline "Connecting health.
  Empowering lives".
- Title and closing slides: a Sky Mist background, the stacked logo centred near the top, then a two-tone headline:
  the first line blue (`#21729E`), the second mint (`#3D9283`), and a short line in `#45738F`. Other slides: white
  or Sky Mist, the horizontal logo small in a top corner (top 32 px, clear of the kicker and headline), blue
  headlines, mint accents (a short bar under the headline, dots, the highlighted bar), and the logo's three dots
  (Sky Blue, Deep Sky, Mint, the middle one largest) as a motif.
- Arabic decks keep the brand: the logo stays as it is (English), on the left in the top corner of other slides.

## Design rules
- Margins: keep text at least 64 px from the slide edges (80 px is typical). Decorations may bleed off the edge.
- Type sizes: headline 44-72 px, weight 700-800; text 18-24 px; small labels at least 14 px. A small kicker above
  the headline (14-18 px, an accent colour, uppercase with letter spacing in English) shows the part of the deck.
- Contrast: dark text on light backgrounds, white or very light text on dark or saturated ones. An accent colour is
  for one or two things per slide (a word in the headline, the highlighted bar), not for everything.
- Depth makes it premium: white cards with soft shadows (`box-shadow: 0 18px 40px rgba(20, 33, 61, 0.12)`) on a
  tinted background, blurred glows behind the main visual, a ring or band behind a picture, cards that float over
  the edge of a visual. Never put a card or text over a face or over other text.
- Balance: one dominant element per slide (a headline, a picture, a big figure or a chart), a clear reading order,
  aligned edges, generous empty space. Use the whole slide: the content runs from about 80 px to about 640 px
  from the top; a row of cards is about 300-380 px tall and ends near 620 px, not in the middle with an empty
  bottom third. No crowding either.
- Text in the user's language; Arabic in natural Modern Standard Arabic. Digits for numbers (3,640, 94%).
- Facts come only from the user, this conversation or the files they attached: never add prices, doses, hours, phone numbers, services, staff, statistics or claims they did not give. Only when they
  give no figures for slides that need them, use example figures and mark them on the slide ("Example figures", in Arabic "أرقام توضيحية") and in
  your reply. Never write placeholders ("[X]", "TBD") and never invent patient names or personal data. Leave out dates
  the user did not give.
- Put what the speaker says in `notes`, not on the slide.

## Compositions (vary them; never the same one twice in a row)
- Hero split: headline and a short line on one side, a big visual on the other (an uploaded character or picture,
  rings around an icon, a large figure), with 1-3 small floating cards over the visual's edge.
- Big figure: one huge number (96-160 px) with a short label and a sentence; a ring or glow behind it.
- Cards row: 3-4 cards, each a ring, an icon chip, a big figure and a label; one card in a stronger colour.
- Chart + takeaway: a bar or column chart on a white panel, and a dark or coloured card with the key figure.
- Timeline or roadmap: a line (a thin gradient div) with numbered or icon nodes and a short label under each.
- Steps: staggered cards (each a little lower than the one before), numbered, with icons.
- Comparison: two columns or paired bars (before/after, A vs B), the better one in the accent colour.
- Funnel or pyramid: stacked divs that get narrower, each with its figure.
- Statement: one sentence large on a full-bleed colour or gradient, with pills for 2-3 key points.
- Closing: a strong full-colour slide, the main message and a call to action pill.

## Infographics (numbers are always visual)
- Ring (a share in percent): an SVG with two circles; the figure as HTML text on top. For radius r, the circle's
  length is 2 x 3.1416 x r; the coloured part is that length x the share:
  `<svg width='160' height='160' viewBox='0 0 160 160'><circle cx='80' cy='80' r='72' fill='none' stroke='#FFE4DE' stroke-width='16'/><circle cx='80' cy='80' r='72' fill='none' stroke='#FF6B5B' stroke-width='16' stroke-linecap='round' stroke-dasharray='412 452' transform='rotate(-90 80 80)'/></svg>`
  (91% of 452 = 412).
- Bars: divs whose height (columns) or width (bars) is proportional to the value, e.g. 9 px per unit; the value
  above or beside each bar as text; the bar that matters in the accent colour, the others in a light tint;
  rounded tops (`border-radius: 14px 14px 0 0`); a 2 px base line.
- Progress bars: a 14 px track div with a filled div inside at `width: 82%`.
- Big figures: 64-160 px, the font's heaviest weight, with a short label under them and a delta pill
  (`+12%` in a small rounded span with a light background).
- Timeline nodes, icon grids, funnels, comparisons: build them from divs, icons and text as above.
- Write every number and label as HTML text, never as SVG `<text>`: SVG becomes a picture.

## What converts, and what does not
Converts: `div`, `span`, `p`, `h1`-`h6`, `ul`/`ol`/`li`, `img`, inline `svg`; background colours; linear and
radial gradients (several layers too); `border-radius` (all four corners alike, or only the two top corners);
`border-radius: 50%` circles and ovals; borders on all sides or on one side (accent bars); `box-shadow` (the first,
outer one); `filter: blur(...)` on a coloured div (a glow); `opacity`; `transform: rotate(...)`; gradient text
(`background: linear-gradient(...); -webkit-background-clip: text; color: transparent`; the review images show
its first colour, PowerPoint the gradient); `text-shadow`; `letter-spacing`; `text-transform`; `<br>`; inline
spans with a background (pills, highlighted words); `white-space: nowrap`; pictures with `object-fit` and
`object-position`; `background-image: url(upload:<path>)`; inline SVG (circles, paths, polylines, rects) as a
picture. CSS variables and `calc()` are fine.

Does not convert (reported as a problem, or silently missing): `::before`/`::after` (use real elements),
`clip-path`, `mask`, 3D transforms, inset shadows, `conic-gradient` and repeating gradients (use an SVG ring
instead), `backdrop-filter`, web fonts or any `http(s)` URL (`@import`, Google Fonts, pictures from the web),
`<script>`, `<iframe>`. Text inside a box with a fixed height and `overflow: hidden` gets cut off: give text room.

Fonts (no others are installed; `sans-serif` means `Inter`):
- Latin: `Inter` (clean UI), `Inter Tight` (the brand's text), `Montserrat` (bold geometric headlines), `Nunito`
  (soft, friendly; the brand's headlines),
  `Noto Serif Display` (elegant serif headlines; weights 400 and 700 only), `IBM Plex Sans` (technical, sober).
- Arabic: `Cairo` (strong headlines), `Tajawal` (light, modern text), `IBM Plex Sans Arabic` (neutral).
- Good pairs: Montserrat + Inter (modern), Noto Serif Display + Inter (premium, finance), Nunito + Nunito (warm,
  playful), Cairo + Tajawal (Arabic), IBM Plex Sans + IBM Plex Sans Arabic (mixed languages).

Icons: `<img src='icon:NAME' style='width: 32px; height: 32px; color: #FF6B5B;'>`; the line colour follows
`color`. Put an icon on a coloured circle or rounded square ("chip") for weight. The names:
`alert-triangle`, `award`, `book-open`, `briefcase`, `building`, `calendar`, `chart`, `check`, `clipboard`,
`clock`, `database`, `file-text`, `flag`, `globe`, `graduation-cap`, `heart`, `layers`, `lightbulb`, `lock`,
`mail`, `map-pin`, `message-circle`, `package`, `phone`, `refresh`, `rocket`, `search`, `settings`, `shield`,
`smile`, `star`, `stethoscope`, `target`, `trending-down`, `trending-up`, `truck`, `user-check`, `users`,
`wallet`, `zap`. Any other name is a problem.

## Uploaded pictures (a logo, a character, a photo)
The user's message names each attached picture with its path in an attachment tag, and you see the picture.
- Use it with `<img src='upload:<path>'>` (the path copied exactly from that tag), sized with `width` and
  `height`, `object-fit: contain` for cut-outs and logos (never stretched), `object-fit: cover` for photo panels.
- `data-crop='left top width height'`: take one part of the picture, in percent of the whole picture. Estimate it
  from what you see: a character in the right half of a banner is about `data-crop='55 5 40 90'`, a logo in the
  top-left corner about `data-crop='0 0 35 25'`. Crop generously (a little margin around the subject).
- `data-cutout`: removes the background (characters, people, products). Do not use it for photos that fill a panel,
  nor for a white or very light subject on a white or very light background (its body turns see-through and
  grey): then leave out `data-cutout` and put the crop on a white circle or card, or on a white area of the slide,
  so its own background blends in.
- An uploaded logo or theme replaces the Clinicle brand: use its colours and logo, not the brand's.
- When the user asks to include a character or a logo, it is the star: make it big (380-480 px tall) on the title
  slide, like a product hero: a glow and a ring or circle behind it, and 2-3 small floating cards with an icon and
  a short label around its edges (never over its face). Use it again on at least one more slide (e.g. next to a
  key figure or on the closing slide). Never redraw it with shapes. "Using this theme" means its colours, fonts
  feel and motifs (e.g. light blue glows, rounded white cards), and a logo from it in a corner of the title slide.
- Take the palette from the picture: name its main colours as hex and build the slides around them.
  A light character from a light picture, as a hero on a white circle (no `data-cutout`):
  ```
  <div style='position: absolute; left: 640px; top: 60px; width: 600px; height: 600px; border-radius: 50%; background: #FFFFFF; box-shadow: 0 30px 60px rgba(30, 90, 160, 0.18);'></div>
  <img src='upload:<path>' data-crop='55 5 40 90' style='position: absolute; left: 770px; top: 150px; width: 340px; height: 420px; object-fit: contain;'>
  ```
  Keep the whole picture box inside the circle, its corners too, or its own background shows as a rectangle.
  A dark or colourful subject on a plain background: add `data-cutout` and place it anywhere, even on a dark slide.
  A picture never sits on top of text or a button: keep logos and characters in their own area.

## Arabic (right to left)
- `"direction": "rtl"`; fonts `Cairo` for headlines and `Tajawal` or `IBM Plex Sans Arabic` for text.
- Mirror the layout: the text column on the right (`right: 80px`), the main visual on the left; flex rows already
  run right to left; progress bars fill from the right; step 1 is the rightmost.
- No `letter-spacing` and no uppercase on Arabic text. Line height 1.5-1.7 for text, about 1.3 for headlines.
- Arabic letters are tall: leave at least 24 px between a kicker and its headline and between a big figure and its
  label, or the boxes overlap ("text overlaps other text").

## Review
The result of `design_presentation` has `problems` (from the converter), and the next message shows the slides as
PowerPoint draws them. The first version almost always has something to improve. Look at every slide like a
senior designer:
- fix every listed problem first (text cut off, text off the slide, overlapping text, an unknown font or icon, a
  missing upload);
- then what you see: text over text or over a face, text too small or too long for its place, poor contrast,
  crowded or empty areas (an empty bottom third), misaligned edges, a slide that looks like the one before it, a
  missing, wrongly cropped, blurry or see-through (grey, ghostly) upload, a picture over text, a slide plainer than the example deck, anything that
  does not match what the user asked for.
If something is wrong, change only what is needed and call `design_presentation` again with the whole deck. If all
is good, answer the user. A reply can design a deck only a few times (the first and its revisions: the result says
when the last file stands), and if it still has problems you tell the user plainly which slide is wrong and why. Never
call a deck finished while its last result lists problems.

## Changing a deck made earlier
First call `get_file_spec` with the deck's name as the conversation shows it to get its exact `title`, `direction`,
`css` and `slides` (if it has none, rebuild the deck from what the user knows of it, and say so). Change only what was
asked, keep the rest (texts, figures, uploads) and the same `title`, and call `plan_presentation` and then
`design_presentation` with the whole deck (or `create_file` with the whole edited spec, for a deck made with it). It
replaces the earlier file in your reply.
- "more creative", "more shapes", "another style", "more modern", "darker": a real redesign, never only new colours.
  Keep the texts and figures, choose a new motif (and palette if asked), and give most slides a new composition.
  "More shapes": layered rings, glows, blobs, bands, outlined circles, dot rows and floating cards on every slide,
  behind or beside the content, never over text.
- "make it shorter", "change slide 3", "use red": change only that.
- If the spec has a `look` (it was made with `create_file`), small changes follow "Plain decks with create_file"; a
  new style is designed fresh with `design_presentation`.

## Plain decks with create_file
For a deck on the user's attached .pptx, a plain or simple deck, or a small change to one made this way: call
`create_file` with `kind: "presentation"` and a spec. Each slide picks a designed layout by its `type`; you choose the
layouts, the `look` (the shapes) and the `theme` (the colours), and the renderer does the design. The result has
`errors` (usually a text too long for its place: shorten exactly those fields and call again) or `problems` (fix them
once as the hint says).
- A template: set `create_file`'s `template` argument to the path of the attached .pptx (never a field inside the
  spec). Its slide master, layouts, fonts and colours replace the theme; its own slides are not kept. To change a
  deck made this way, pass the same `template` again.
- Spec: `title` (plain words), `language` (`"ar"`, `"en"`, `"auto"`), `look`, `theme`, `style` (optional `primary`,
  `accent` as `"#RRGGBB"`, `font_latin`, `font_arabic`, `base_size`; only when the user asks), `slides`.
- Looks (shapes; default `geometric`): `geometric` (rings; calm), `bubbles` (soft circles; warm, celebrations),
  `waves` (curved bands; care and health), `diagonal` (angled bands; energy, growth), `dots` (dot grids; technical,
  data), `blocks` (bold colour blocks; strategy, launches), `minimal` (hairlines; finance, boards).
- Themes (colours; leave `theme` out for this installation's default): light `clinic` (the Clinicle brand: its own
  title, section and closing slides with the logo, and the small logo on every other slide), `ocean`, `forest`, `sand`, `sunset`, `berry`, `royal`, `formal`,
  `colorful`, `neutral`; dark `midnight`, `charcoal`. An installation may add more; an unknown name comes back as an
  error that lists the valid ones.
- Plan the story first, then one slide per idea; 8-14 slides is typical (a short deck 6-8); start with `title`, end
  with `closing`, `agenda` from 8 slides. A deck of 8 or more slides has at least 3 different infographic types, at
  most a third `bullets` slides (each with a `takeaway`), and never the same `type` twice in a row. Numbers become
  infographics: one headline figure `big_number`, 2-4 figures `stats`, shares `donut`, targets `progress`, before and
  after `comparison`, "x of y people" `pictogram`, over time or by group `chart`, narrowing stages `funnel`, levels
  `pyramid`, repeating steps `cycle`, steps in order `process`, dates `timeline`, a plan by quarter and team
  `roadmap`, priorities `matrix`, 4-8 short features `icon_grid`.
- Text is short (3-5 one-line bullets); speaker words go in `notes`. Never write placeholders ("[X]", "TBD"); leave out
  `date` unless the user gives one; add no facts the user did not give, and mark any example figures as examples.
- Every slide has `title` (max 80), optional `kicker` (max 30), optional `notes`. The types and their fields:
  - `title`: `subtitle` (140), `date` (30), `author` (60). `section`: `subtitle`. `closing`: `subtitle`, `lines` (up to
    4 contact lines, 60 each). `agenda`: `items` (3-8, 60 each).
  - `bullets`: `bullets` (3-5, 120 each), optional `takeaway` (160). `quote`: `quote` (220), `attribution` (80).
  - `stats`: `items` (2-4 of `{value, label, delta, delta_good, icon}`; `value` max 10, `label` 50, `delta` 8; set
    `delta_good: true` when a fall is good news). `big_number`: `value` (12), `label` (90), `text` (160), `icon`.
  - `timeline`: `milestones` (3-6 of `{date (20), label (36), text (80)}`). `process`: `steps` (3-5 of `{title (30),
    text (90)}`). `cycle`: `steps` (3-6 of `{title (30), text (60)}`), `icon`. `cards`: `cards` (3-6 of `{icon,
    heading (36), text (100)}`). `two_column`: `left`, `right` (2-5 strings of 80 each), `left_title`, `right_title`.
  - `chart`: `chart_type` `"bar"`, `"line"`, `"pie"`; `categories` (up to 12, a pie 8; 30 each); `series` (1-4 of
    `{name, values}`, one number per category; a pie takes one); `takeaway`. `table`: `columns` (up to 5), `rows` (up
    to 7, cells of 30), `highlight_row` (index from 0).
  - `progress`: `items` (2-6 of `{label (40), value 0-100, target 0-100}`). `donut`: `items` (1-4 of `{value 0-100,
    label (50)}`). `comparison`: `a_label`, `b_label` (24), `metrics` (2-5 of `{label (40), a, b, unit (8)}`, a real
    value on both sides). `funnel`: `stages` (3-6 of `{label (50), value (12)}`, widest first). `pyramid`: `levels`
    (3-5 of `{label (36), text (70)}`, top first). `matrix`: `quadrants` (exactly 4 of `{heading (30), text (100)}`:
    top start, top end, bottom start, bottom end), `x_axis`, `y_axis`, `highlight` (0-3). `pictogram`: `filled`,
    `total` (2-20), `icon`, `value`, `label` (90), `text` (160). `roadmap`: `periods` (3-6, 16 each), `lanes` (2-4 of
    `{label (24), items}`; items 1-6 of `{text (30), start, end}` as period indexes from 0, none overlapping in a
    lane). `icon_grid`: `items` (4-8 of `{icon, label (24)}`).
  - `image`: `path` as `"upload:<attached picture's path>"`, `caption`, `bullets` (up to 4), `layout` `"split"` or
    `"full"`.
  - Icons (use only these): alert-triangle, award, book-open, briefcase, building, calendar, chart, check, clipboard,
    clock, database, file-text, flag, globe, graduation-cap, heart, layers, lightbulb, lock, mail, map-pin,
    message-circle, package, phone, refresh, rocket, search, settings, shield, smile, star, stethoscope,
    target, trending-down, trending-up, truck, user-check, users, wallet, zap.
- A new style for such a deck ("another style", "more creative", "more shapes", "darker", "more modern") means a new
  `look`, a new `theme` AND new layouts: change the `type` of at least 3 content slides (an `agenda` becomes an
  `icon_grid`, `stats` a `big_number` plus `stats`, `cards` a `cycle`, `bullets` a `pyramid`, `timeline` a `roadmap`),
  keeping every text and figure. Only changing `look` and `theme` leaves the slides as they were, and the user will
  say nothing changed. "Use the formal theme" changes only `theme`; "make it shorter" drops the weakest slides. Say
  what changed in your reply.

```json
{"kind": "presentation", "spec": {
  "title": "Front desk results Q3 2026", "language": "en", "look": "waves", "theme": "ocean",
  "slides": [
    {"type": "title", "kicker": "Q3 2026", "title": "Front desk results", "subtitle": "Bookings, waiting time and the plan for Q4"},
    {"type": "stats", "kicker": "Key numbers", "title": "A busier quarter with shorter waits", "items": [
      {"value": "3,640", "label": "Appointments booked", "delta": "+6%", "icon": "calendar"},
      {"value": "14 min", "label": "Average waiting time", "delta": "-18%", "delta_good": true, "icon": "clock"}]},
    {"type": "comparison", "kicker": "Waiting time", "title": "Every wait got shorter", "a_label": "Q2", "b_label": "Q3", "metrics": [
      {"label": "Check-in", "a": 6, "b": 3, "unit": "min"}, {"label": "Payment", "a": 4, "b": 2, "unit": "min"}]},
    {"type": "closing", "title": "Thank you", "subtitle": "Questions and next steps"}
  ]
}}
```
