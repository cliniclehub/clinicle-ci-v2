// Tesseract 5 reads nothing at all from many scanned tables: their borders make it take each cell for a picture. With
// the long straight lines whitened, the same page reads row by row.
import type { CanvasModule } from "./images.ts";

/** Darker than this (0-255 luma) is ink. */
const INK = 200;
/** A run of ink at least this share of the width (or height) is a ruling, not a stroke of a letter... */
const HORIZONTAL_SHARE = 1 / 5;
const VERTICAL_SHARE = 1 / 25;
/** ...and never shorter than this many pixels. */
const HORIZONTAL_MIN = 200;
const VERTICAL_MIN = 100;
/** Past this share of the picture whitened, it is a photo or a dark background, not a ruled page: left as it is. */
const WHITENED_MAX = 0.15;

function whiteRuns(ink: Uint8Array, kill: Uint8Array, length: number, lines: number, step: number, stride: number, min: number): void {
  for (let line = 0; line < lines; line++) {
    let start = 0;
    for (let at = 0; at <= length; at++) {
      if (at < length && ink[line * stride + at * step]) continue;
      if (at - start >= min) for (let index = start; index < at; index++) kill[line * stride + index * step] = 1;
      start = at + 1;
    }
  }
}

/** The picture with its ruling lines whitened, or null when it has none (or looks like no ruled page). */
export async function withoutRulings(canvas: CanvasModule, image: Uint8Array): Promise<Buffer | null> {
  const picture = await canvas.loadImage(Buffer.from(image.buffer, image.byteOffset, image.byteLength));
  const { width, height } = picture;
  const surface = canvas.createCanvas(width, height);
  const context = surface.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.drawImage(picture, 0, 0);
  const pixels = context.getImageData(0, 0, width, height);
  const rgba = pixels.data;
  const ink = new Uint8Array(width * height);
  for (let index = 0; index < ink.length; index++) {
    ink[index] = rgba[index * 4]! * 0.299 + rgba[index * 4 + 1]! * 0.587 + rgba[index * 4 + 2]! * 0.114 < INK ? 1 : 0;
  }
  const kill = new Uint8Array(width * height);
  whiteRuns(ink, kill, width, height, 1, width, Math.max(HORIZONTAL_MIN, width * HORIZONTAL_SHARE));
  whiteRuns(ink, kill, height, width, width, 1, Math.max(VERTICAL_MIN, height * VERTICAL_SHARE));
  let whitened = 0;
  for (let index = 0; index < kill.length; index++) {
    if (!kill[index]) continue;
    whitened++;
    rgba[index * 4] = rgba[index * 4 + 1] = rgba[index * 4 + 2] = 255;
  }
  if (!whitened || whitened > kill.length * WHITENED_MAX) return null;
  context.putImageData(pixels, 0, 0);
  return surface.encode("png");
}
