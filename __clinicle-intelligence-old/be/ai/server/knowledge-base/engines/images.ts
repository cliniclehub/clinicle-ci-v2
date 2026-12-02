// Pictures to read with OCR. Every size is read from the file's header before a pixel is decoded, so an image built to
// inflate into gigabytes is refused while it is still a few bytes; a large one is scaled down to what OCR needs.
import type * as Canvas from "@napi-rs/canvas";
import UTIF, { type IFD } from "utif2";

import { Refused } from "./text.ts";

export type CanvasModule = typeof Canvas;

/** About 300 dpi on an A3 page: more only slows OCR down. Larger images are scaled to it. */
export const OCR_PIXELS = 25_000_000;
/** No camera or scanner makes more; past it a file is taken for a decompression bomb. */
export const IMAGE_PIXELS_MAX = 150_000_000;

export type ImageFormat = "png" | "jpeg" | "tiff";

export function imageFormat(bytes: Uint8Array): ImageFormat | null {
  const starts = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (starts(0xff, 0xd8, 0xff)) return "jpeg";
  if (starts(0x49, 0x49, 0x2a, 0x00) || starts(0x4d, 0x4d, 0x00, 0x2a)) return "tiff";
  return null;
}

export interface Size {
  width: number;
  height: number;
}

function pngSize(view: DataView): Size {
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** The first start-of-frame marker's size; DHT, JPG and DAC share its range and are skipped. */
function jpegSize(view: DataView): Size {
  for (let at = 2; at + 9 < view.byteLength;) {
    if (view.getUint8(at) !== 0xff) break;
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
    }
    at += 2 + view.getUint16(at + 2);
  }
  throw new Refused("unreadable");
}

function tagNumber(ifd: IFD, tag: string): number {
  const value = ifd[tag];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "number" ? first : 0;
}

export function tiffFrames(bytes: Uint8Array): IFD[] {
  try {
    return UTIF.decode(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  } catch {
    throw new Refused("unreadable");
  }
}

export const tiffSize = (ifd: IFD): Size => ({ width: tagNumber(ifd, "t256"), height: tagNumber(ifd, "t257") });

export function imageSize(format: "png" | "jpeg", bytes: Uint8Array): Size {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    return format === "png" ? pngSize(view) : jpegSize(view);
  } catch (error) {
    throw error instanceof Refused ? error : new Refused("unreadable");
  }
}

/** Throws before decoding when the image has no pixels or is too large to be real. */
export function checkSize({ width, height }: Size): void {
  if (!(width > 0 && height > 0)) throw new Refused("unreadable");
  if (width * height > IMAGE_PIXELS_MAX) throw new Refused("stopped");
}

/** The scale (at most 1) that brings an image of `size` within OCR_PIXELS. */
export function ocrScale({ width, height }: Size): number {
  return Math.min(1, Math.sqrt(OCR_PIXELS / (width * height)));
}

type Drawable = Parameters<Canvas.SKRSContext2D["drawImage"]>[0];

function scaledPng(canvas: CanvasModule, source: Drawable, size: Size): Promise<Buffer> {
  const scale = ocrScale(size);
  const target = canvas.createCanvas(Math.max(1, Math.round(size.width * scale)), Math.max(1, Math.round(size.height * scale)));
  const context = target.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, target.width, target.height);
  context.drawImage(source, 0, 0, target.width, target.height);
  return target.encode("png");
}

/** A PNG or JPEG as OCR takes it: the file itself when small enough, else decoded and scaled down. */
export async function ocrImage(canvas: () => CanvasModule, format: "png" | "jpeg", bytes: Uint8Array): Promise<Uint8Array> {
  const size = imageSize(format, bytes);
  checkSize(size);
  if (ocrScale(size) === 1) return bytes;
  const image = await canvas().loadImage(Buffer.from(bytes));
  return scaledPng(canvas(), image, size);
}

/** One TIFF frame (page) as a PNG for OCR. */
export function tiffFramePng(canvas: () => CanvasModule, bytes: Uint8Array, frame: IFD): Promise<Buffer> {
  const size = tiffSize(frame);
  checkSize(size);
  try {
    UTIF.decodeImage(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), frame);
  } catch {
    throw new Refused("unreadable");
  }
  const rgba = UTIF.toRGBA8(frame);
  if (rgba.length !== size.width * size.height * 4) throw new Refused("unreadable");
  const module = canvas();
  const full = module.createCanvas(size.width, size.height);
  full.getContext("2d").putImageData(new module.ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), size.width, size.height), 0, 0);
  return scaledPng(module, full, size);
}
