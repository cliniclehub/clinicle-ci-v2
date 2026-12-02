import { z } from "zod";

/** The Clinicle Intelligence inks a bot's features can take, in the order the picker offers them. */
export const PICKABLE_FACE_COLORS = ["mist", "sky", "deepSky", "mint"] as const;
/** Every value a saved profile may hold: the brand inks, plus white and black from profiles saved before them. */
export const MASCOT_FACE_COLORS = [...PICKABLE_FACE_COLORS, "white", "black"] as const;
export const mascotFaceColorSchema = z.enum(MASCOT_FACE_COLORS);
export type MascotFaceColor = z.infer<typeof mascotFaceColorSchema>;

const FACE_INKS: Record<MascotFaceColor, string> = {
  mist: "#EBF5FF",
  sky: "#4DB8F0",
  deepSky: "#2E9FDC",
  mint: "#5EDEC8",
  white: "#ffffff",
  black: "#000000",
};

/** A light ink reads as the mark reversed out of a filled tile; a coloured one as the mark's mono version. */
export function mascotFaceIsLight(value: unknown): boolean {
  const color = mascotFaceColorSchema.safeParse(value).data;
  return color === "mist" || color === "white";
}

export function mascotFaceInk(value: unknown): string | undefined {
  const color = mascotFaceColorSchema.safeParse(value).data;
  return color ? FACE_INKS[color] : undefined;
}

/**
 * `mascot` draws the animated avatar (the Clinicle orbit by default, or the
 * body the bot wears), filled with the bot's colour. `circle`, `rounded`, and
 * `square` crop the bot's own image instead, shown as it is, with no mascot at
 * all.
 */
export const BOT_AVATAR_CROPS = ["mascot", "circle", "rounded", "square"] as const;
export const botAvatarCropSchema = z.enum(BOT_AVATAR_CROPS);
export type BotAvatarCrop = z.infer<typeof botAvatarCropSchema>;

/** CSS radius for a profile crop. The mascot is drawn, not photo-cropped, so it is not clipped. */
export function avatarCropRadius(crop: BotAvatarCrop): string {
  if (crop === "circle") return "50%";
  if (crop === "rounded") return "22%";
  return "0";
}

/** 1 shows the picture with object-fit cover. Larger values zoom in. */
export const AVATAR_ZOOM_MIN = 1;
export const AVATAR_ZOOM_MAX = 3;
/** The point of the picture kept in the middle of the crop, from 0 to 1. */
export const AVATAR_FOCUS_CENTER = 0.5;

export function clampAvatarZoom(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(parsed)) return AVATAR_ZOOM_MIN;
  const clamped = Math.min(AVATAR_ZOOM_MAX, Math.max(AVATAR_ZOOM_MIN, parsed));
  return Math.round(clamped * 100) / 100;
}

export function clampAvatarFocus(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(parsed)) return AVATAR_FOCUS_CENTER;
  const clamped = Math.min(1, Math.max(0, parsed));
  return Math.round(clamped * 1000) / 1000;
}

/**
 * Custom avatars are deliberately limited to this app's attachment server.
 * Besides making persisted profiles portable across desktop/browser clients,
 * this prevents a bot profile from becoming an external tracking pixel or a
 * script-capable SVG.
 */
export const botAvatarUrlSchema = z
  .string()
  .regex(
    /^\/api\/attachments\/[A-Za-z0-9-]+\.(?:png|jpg|gif|webp)$/,
    "must be a stored PNG, JPEG, GIF, or WebP attachment",
  );

export function botAvatarUrlFromStoredPath(path: string): string | null {
  const name = path.replaceAll("\\", "/").split("/").pop();
  if (!name) return null;
  const url = `/api/attachments/${name}`;
  return botAvatarUrlSchema.safeParse(url).success ? url : null;
}

/** Runtime-safe defaults for untrusted persisted/SSE profile data. */
export interface BotAvatarProfileInput {
  avatarUrl?: unknown;
  avatarCrop?: unknown;
}

export interface BotAvatarProfile {
  avatarUrl?: string;
  avatarCrop: BotAvatarCrop;
}

export function botAvatarProfile(value: BotAvatarProfileInput): BotAvatarProfile {
  const profile: BotAvatarProfile = {
    avatarCrop: botAvatarCropSchema.safeParse(value.avatarCrop).data ?? "mascot",
  };
  const url = botAvatarUrlSchema.safeParse(value.avatarUrl);
  if (url.success) profile.avatarUrl = url.data;
  return profile;
}
