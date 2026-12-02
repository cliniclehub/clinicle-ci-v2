import type { CursorState } from "./CursorAvatar";

/** The Clinicle Intelligence palette the orbit avatar is drawn from. */
export const CLINICLE = {
  deepSky: "#2E9FDC",
  sky: "#4DB8F0",
  skyLight: "#7ECEF5",
  mint: "#5EDEC8",
  mintSoft: "#A6ECDD",
  mist: "#EBF5FF",
  frost: "#F4FAFE",
  hairline: "#DCEBF7",
  muted: "#6FA8C9",
} as const;

export interface OrbitDot {
  cx: number;
  cy: number;
  r: number;
}

/** The mark's three dots in an upward arc (patients, providers, payers), in its own 100-unit box. Never joined. */
export const ORBIT_DOTS: readonly [OrbitDot, OrbitDot, OrbitDot] = [
  { cx: 20, cy: 62, r: 9 },
  { cx: 50, cy: 44, r: 13 },
  { cx: 80, cy: 56, r: 8 },
];

/** Where the arc's centre sits in the mark's own box: spins and blinks turn and squash about it. */
export const ARC_CENTRE: readonly [number, number] = [49.5, 51];

/** Where the dots sit inside the 100-unit tile: the arc centred, with room for the dots to move. */
export const ORBIT_FIT = `translate(50 50) scale(0.86) translate(${-ARC_CENTRE[0]} ${-ARC_CENTRE[1]})`;

export type OrbitMood = "rest" | "think" | "listen" | "work" | "alert" | "joy" | "sleep" | "low" | "wonder";

interface MoodSpec {
  /** One loop of the dots, in ms. */
  period: number;
  /** Radius of each dot's small orbit around its home, in tile units. */
  drift: number;
  /** Fractional scale swing of each dot. */
  breathe: number;
  /** Height of each dot's hop, in tile units. */
  lift: number;
  /** Phase between one dot and the next, in radians: 0 moves them together, larger values ripple along the arc. */
  lag: number;
  /** Resting opacity of the dots. */
  opacity: number;
  /** Resting downward offset of the dots, in tile units. */
  sink: number;
}

const TAU = Math.PI * 2;

export const MOODS: Record<OrbitMood, MoodSpec> = {
  rest: { period: 4200, drift: 1.1, breathe: 0.035, lift: 0, lag: 2.1, opacity: 1, sink: 0 },
  think: { period: 1500, drift: 0, breathe: 0.05, lift: 3.2, lag: TAU / 3, opacity: 1, sink: 0 },
  listen: { period: 1200, drift: 0, breathe: 0.11, lift: 0, lag: 0.5, opacity: 1, sink: 0 },
  work: { period: 1100, drift: 2.2, breathe: 0.03, lift: 0, lag: TAU / 3, opacity: 1, sink: 0 },
  alert: { period: 760, drift: 0, breathe: 0.16, lift: 0, lag: 0, opacity: 1, sink: 0 },
  joy: { period: 560, drift: 0, breathe: 0.05, lift: 5, lag: 1.1, opacity: 1, sink: 0 },
  sleep: { period: 5200, drift: 0.5, breathe: 0.05, lift: 0, lag: 1.2, opacity: 0.55, sink: 2 },
  low: { period: 4600, drift: 0.4, breathe: 0.03, lift: 0, lag: 1.6, opacity: 0.8, sink: 3 },
  wonder: { period: 2000, drift: 2.6, breathe: 0.04, lift: 0, lag: 2.1, opacity: 1, sink: 0 },
};

/** Every mascot state, read as one of the orbit's moods. */
export const ORBIT_MOOD = {
  sleeping: "sleep",
  waking: "listen",
  idle: "rest",
  listening: "listen",
  thinking: "think",
  searching: "work",
  working: "work",
  excited: "joy",
  surprised: "alert",
  suspicious: "wonder",
  angry: "alert",
  drowsy: "sleep",
  happy: "joy",
  curious: "wonder",
  confused: "wonder",
  bored: "low",
  proud: "rest",
  shy: "low",
  sad: "low",
  laughing: "joy",
  scared: "alert",
  playful: "joy",
  celebrate: "joy",
  orbit: "work",
  radar: "wonder",
  progress: "think",
  spawning: "listen",
  humming: "rest",
  loading: "think",
  dictating: "listen",
  sending: "work",
  receiving: "listen",
  uploading: "work",
  writing: "think",
  notifying: "alert",
  alerting: "alert",
  bouncing: "joy",
  dragging: "wonder",
  "powering-down": "sleep",
} as const satisfies Record<CursorState, OrbitMood>;

export interface DotPose {
  dx: number;
  dy: number;
  scale: number;
  opacity: number;
}

const round = (n: number) => Math.round(n * 1000) / 1000 || 0;

/** Each dot's offset, scale and opacity at a moment of a mood. Strength 0 is the still pose reduced motion shows. */
export function orbitPose(mood: OrbitMood, elapsedMs: number, strength: number): [DotPose, DotPose, DotPose] {
  const spec = MOODS[mood];
  const k = Math.max(0, strength);
  const pose = (index: number): DotPose => {
    const phase = (elapsedMs / spec.period) * TAU - spec.lag * index;
    return {
      dx: round(spec.drift * k * Math.cos(phase)),
      dy: round(spec.sink + spec.drift * k * 0.6 * Math.sin(phase) - spec.lift * k * Math.max(0, Math.sin(phase))),
      scale: round(1 + spec.breathe * k * Math.sin(phase)),
      opacity: spec.opacity,
    };
  };
  return [pose(0), pose(1), pose(2)];
}

/** How far the arc leans towards where the avatar looks, in mark units. */
export const GAZE_REACH = 5;
export const BLINK_MS = 320;

/** A blink's vertical squash of the arc, 1 open, at a fraction 0..1 of the blink. */
export function blinkSquash(t: number): number {
  if (t <= 0 || t >= 1) return 1;
  return Math.max(t < 0.42 ? 1 - t / 0.42 : (t - 0.42) / 0.58, 0.18);
}

/** A spin's rotation, eased in and out, at a fraction 0..1 of the spin. */
export function spinDegrees(t: number): number {
  if (t <= 0 || t >= 1) return 0;
  return 360 * (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
}

/** The arc's lean, turn and squash for a look (-1..1 each way), a head turn in degrees, a spin and a blink. */
export function arcTransform(look: { x: number; y: number }, turn: number, spin: number, squash: number): string {
  const clamp = (v: number) => Math.max(-1, Math.min(1, v));
  const dx = round(clamp(look.x) * GAZE_REACH + Math.sin((turn * Math.PI) / 180) * GAZE_REACH);
  const dy = round(clamp(look.y) * GAZE_REACH * 0.6);
  const [cx, cy] = ARC_CENTRE;
  if (!dx && !dy && !spin && squash === 1) return "";
  return `translate(${dx} ${dy}) translate(${cx} ${cy}) rotate(${round(spin)}) scale(1 ${round(squash)}) translate(${-cx} ${-cy})`;
}

/** How far the fastest dot travels per ms, in tile units: the clock uses it to pick a frame rate that still looks smooth. */
export function orbitUnitsPerMs(mood: OrbitMood, strength: number): number {
  if (strength <= 0) return 0;
  const spec = MOODS[mood];
  const largest = Math.max(...ORBIT_DOTS.map((dot) => dot.r));
  return (TAU * strength * (spec.drift + spec.lift + spec.breathe * largest)) / spec.period;
}

export interface OrbitPaint {
  dots: [string, string, string];
  tile: [string, string];
  edge: string;
  glow: string;
}

function mix(hex: string, toward: string, t: number): string {
  const a = Number.parseInt(hex.slice(1), 16);
  const b = Number.parseInt(toward.slice(1), 16);
  const channel = (shift: number) => Math.round(((a >> shift) & 0xff) + ((((b >> shift) & 0xff) - ((a >> shift) & 0xff)) * t));
  return `#${[channel(16), channel(8), channel(0)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

const GLASS = { tile: [CLINICLE.frost, CLINICLE.mist] as [string, string], edge: CLINICLE.hairline, glow: CLINICLE.mintSoft };

export const BRAND_PAINT: OrbitPaint = { dots: [CLINICLE.sky, CLINICLE.deepSky, CLINICLE.mint], ...GLASS };

/** A bot colour on the glass tile, in three tones: the providers dot in the colour itself, the other two lighter. */
export function orbitPaintFor(hex: string | null): OrbitPaint {
  if (!hex) return BRAND_PAINT;
  return { dots: [mix(hex, "#ffffff", 0.28), hex, mix(hex, "#ffffff", 0.55)], ...GLASS };
}

/** Dots taken as they are from an explicit gradient, which may be any CSS colour, on the glass tile. */
export function gradientPaint(gradient: readonly [string, string, string]): OrbitPaint {
  return { dots: [gradient[0], gradient[1], gradient[2]], ...GLASS };
}

/** One ink for all three dots: the mark's mono version. */
export function monoPaint(base: OrbitPaint, ink: string): OrbitPaint {
  return { ...base, dots: [ink, ink, ink] };
}

/** The mark reversed out of a filled tile: light dots, the payers dot kept mint. */
export function reversePaint(base: OrbitPaint, ink: string): OrbitPaint {
  return { dots: [ink, ink, CLINICLE.mint], tile: [base.dots[0], base.dots[1]], edge: base.dots[1], glow: ink };
}
