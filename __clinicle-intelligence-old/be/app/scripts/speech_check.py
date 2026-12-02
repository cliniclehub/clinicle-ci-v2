"""Measure dictation accuracy on the clinic's own clips (see docs/features/documents-and-speech/CLINIC-SPEECH-CHECK.md).

Takes a folder of 16 kHz mono WAV files and a `references.tsv` in it (file, reference text, optional language: ar or
en, taken from the script of the reference when left out). Sends each clip, one at a time, to the speech service
(`--url`, with `--token-file` and the engine's `--engine-url`) or to the app's route (`--app`, with `--cookie-file`, a
file holding the Cookie header), and prints the word and character error rates per clip, per language and in total.
Rows go to the `--out` file only when one is named. Audio and transcripts are never logged. Run from be/app:

    uv run python scripts/speech_check.py CLIPS_DIR --app http://127.0.0.1:3000 --cookie-file COOKIE [--out FILE]
    uv run python scripts/speech_check.py CLIPS_DIR --url http://127.0.0.1:8899 --token-file TOKEN --engine-url URL
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import unicodedata
from collections import defaultdict
from pathlib import Path

import httpx

from clinicle_app.speech.options import DEFAULT_MODEL

TIMEOUT = 120.0
# The rules of model-eval's stt_eval_norm.py, so that the numbers compare with the model's published ones.
ARABIC_MARKS = re.compile("[ً-ْٰـ]")  # diacritics, tatweel
ARABIC_LETTER = re.compile("[؀-ۿ]")
INDIC_DIGITS = str.maketrans("\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669", "0123456789")


def norm(text: str, lang: str) -> str:
    text = unicodedata.normalize("NFKC", text).lower().translate(INDIC_DIGITS)
    if lang == "ar":
        text = ARABIC_MARKS.sub("", text)
        text = (
            re.sub("[\u0625\u0623\u0622\u0671]", "\u0627", text).replace("\u0649", "\u064a").replace("\u0629", "\u0647")
        )
    text = re.sub(r"[^\w\s]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def edit_distance[T](a: list[T], b: list[T]) -> int:
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        prev, row[0] = row[0], i
        for j, y in enumerate(b, 1):
            prev, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, prev + (x != y))
    return row[-1]


def errors(reference: str, heard: str, lang: str) -> tuple[int, int, int, int]:
    """(word edits, reference words, character edits, reference characters) after normalising both."""
    ref, hyp = norm(reference, lang), norm(heard, lang)
    return edit_distance(ref.split(), hyp.split()), len(ref.split()), edit_distance(list(ref), list(hyp)), len(ref)


def rate(edits: int, size: int) -> float:
    return edits / size if size else 0.0


def read_references(path: Path) -> list[tuple[str, str, str]]:
    rows: list[tuple[str, str, str]] = []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip() or line.startswith("#"):
            continue
        cells = line.split("\t")
        if len(cells) < 2 or not cells[0].strip() or not cells[1].strip():
            raise ValueError(f"{path.name} line {number}: need a file name and a reference, separated by a tab")
        lang = cells[2].strip().lower() if len(cells) > 2 and cells[2].strip() else ""
        lang = lang or ("ar" if ARABIC_LETTER.search(cells[1]) else "en")
        if lang not in ("ar", "en"):
            raise ValueError(f"{path.name} line {number}: language must be ar or en")
        rows.append((cells[0].strip(), cells[1].strip(), lang))
    return rows


def transcribe(client: httpx.Client, args: argparse.Namespace, audio: bytes, lang: str) -> str:
    if args.url:
        # The service's own defaults for the rest, not the clinic's Settings: --app measures what staff get.
        options = {"language": lang, "languages": ["ar", "en"], "stt": {"url": args.engine_url, "model": args.model}}
        headers = {
            "content-type": "audio/wav",
            "authorization": f"Bearer {Path(args.token_file).read_text(encoding='utf-8').strip()}",
            "x-clinicle-speech-options": json.dumps(options),
        }
        if key := os.environ.get("OMB_STT_KEY"):
            headers["x-clinicle-stt-key"] = key
        response = client.post(f"{args.url.rstrip('/')}/v1/transcribe", content=audio, headers=headers)
    else:
        app = httpx.URL(args.app)
        headers = {
            "content-type": "audio/wav",
            "cookie": Path(args.cookie_file).read_text(encoding="utf-8").strip(),
            # A browser session's change must come from its own page (request-auth.ts, provesSameOrigin).
            "origin": f"{app.scheme}://{app.netloc.decode('ascii')}",
        }
        response = client.post(
            f"{args.app.rstrip('/')}/api/speech/transcribe", params={"language": lang}, content=audio, headers=headers
        )
    response.raise_for_status()
    text = response.json().get("text")
    if not isinstance(text, str):
        raise ValueError("the answer has no text")
    return text


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("folder", type=Path)
    where = parser.add_mutually_exclusive_group(required=True)
    where.add_argument("--url", help="speech service, e.g. http://127.0.0.1:8899 (needs --token-file and --engine-url)")
    where.add_argument("--app", help="the app, e.g. http://127.0.0.1:3000 (needs --cookie-file)")
    parser.add_argument("--token-file")
    parser.add_argument("--engine-url", help="with --url: the STT engine the service forwards to (the stt engineUrl)")
    parser.add_argument(
        "--model", default=DEFAULT_MODEL, help=f"with --url: the engine's model (default {DEFAULT_MODEL})"
    )
    parser.add_argument("--cookie-file")
    parser.add_argument("--out", type=Path, help="write the rows as TSV here (default: print only)")
    args = parser.parse_args(argv)
    if (args.url and not (args.token_file and args.engine_url)) or (args.app and not args.cookie_file):
        parser.error("--url needs --token-file and --engine-url, and --app needs --cookie-file")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)

    rows = read_references(args.folder / "references.tsv")
    totals: dict[str, list[int]] = defaultdict(lambda: [0, 0, 0, 0, 0])  # wer edits, words, cer edits, chars, failed
    lines = ["file\tlanguage\twer\tcer"]
    with httpx.Client(timeout=TIMEOUT) as client:
        for name, reference, lang in rows:
            try:
                heard = transcribe(client, args, (args.folder / name).read_bytes(), lang)
            except (httpx.HTTPError, OSError, ValueError) as e:
                print(f"{name}\t{lang}\tFAILED ({type(e).__name__})", file=sys.stderr)
                totals[lang][4] += 1
                lines.append(f"{name}\t{lang}\tFAILED\tFAILED")
                continue
            counts = errors(reference, heard, lang)
            for key in (lang, "total"):
                for i, n in enumerate(counts):
                    totals[key][i] += n
            lines.append(f"{name}\t{lang}\t{rate(counts[0], counts[1]):.3f}\t{rate(counts[2], counts[3]):.3f}")
            print(lines[-1])
    for key in sorted(totals, key=lambda k: (k == "total", k)):
        t = totals[key]
        failed = sum(v[4] for k, v in totals.items() if k != "total") if key == "total" else t[4]
        lines.append(f"{key}\t\t{rate(t[0], t[1]):.3f}\t{rate(t[2], t[3]):.3f}\t{t[1]} words, {failed} failed")
        print(lines[-1])
    if args.out:
        args.out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return 1 if any(v[4] for v in totals.values()) else 0


if __name__ == "__main__":
    sys.exit(main())
