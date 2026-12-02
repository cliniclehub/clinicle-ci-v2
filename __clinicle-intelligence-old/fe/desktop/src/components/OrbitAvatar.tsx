import { forwardRef, useEffect, useId, useImperativeHandle, useMemo, useRef } from "react";

import { MAUS_COLORS, type MausColor, type MausState } from "@/lib/mascot";
import { mascotFaceInk, mascotFaceIsLight, type MascotFaceColor } from "../../../../be/ai/shared/bot-avatar";
import type { CursorAvatarHandle } from "./CursorAvatar";
import { FACE_BOX } from "./cursor-face-data";
import { mascotClock, usePrefersReducedMotion, type MascotTicket } from "./mascot-clock";
import {
  FULL_FRAME_MS, MOTION, VIEW_SPAN, bodyPxPerMs, bodyTransform, frameFloorMs, frameIntervalFor, nextFrameAt, type BodyMotion,
} from "./mascot-motion";
import {
  BLINK_MS, BRAND_PAINT, ORBIT_DOTS, ORBIT_FIT, ORBIT_MOOD, arcTransform, blinkSquash, gradientPaint, monoPaint, orbitPaintFor,
  orbitPose, orbitUnitsPerMs, reversePaint, spinDegrees, type DotPose, type OrbitPaint,
} from "./orbit-pose";

/** The tile moves at half the strength of the other bodies, so the dots carry the feeling and the tile stays calm. */
const TILE_STRENGTH = 0.5;
const TILE_SCALE = FACE_BOX / 100;
const VIEW_BOX = `-15 -15 ${VIEW_SPAN} ${VIEW_SPAN}`;

export type OrbitAvatarProps = {
  color: MausColor;
  state?: MausState;
  size?: number;
  label?: string | null;
  gaze?: { x?: number; y?: number };
  turn?: number;
  animated?: boolean;
  gradient?: [string, string, string];
  faceColor?: MascotFaceColor | null;
};

export function orbitPaint(color: MausColor, gradient?: readonly [string, string, string], faceColor?: MascotFaceColor | null): OrbitPaint {
  const base = gradient ? gradientPaint(gradient) : color === "chrome" ? BRAND_PAINT : orbitPaintFor(MAUS_COLORS[color] ?? null);
  const ink = mascotFaceInk(faceColor);
  if (!ink) return base;
  return mascotFaceIsLight(faceColor) ? reversePaint(base, ink) : monoPaint(base, ink);
}

const dotTransform = (index: number, pose: DotPose) => {
  const { cx, cy } = ORBIT_DOTS[index]!;
  return `translate(${cx + pose.dx} ${cy + pose.dy}) scale(${pose.scale}) translate(${-cx} ${-cy})`;
};

const phaseSeed = (id: string) => {
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return hash % 10_000;
};

/** The Clinicle Intelligence avatar: the orbit mark's three dots on a soft glass tile, moving with the bot's state. */
export const OrbitAvatar = forwardRef<CursorAvatarHandle, OrbitAvatarProps>(function OrbitAvatar(
  { color, state = "idle", size = 44, label, gaze, turn = 0, animated = true, gradient, faceColor },
  ref,
) {
  const reactId = useId();
  const uid = useMemo(() => "orbit" + reactId.replace(/[^a-zA-Z0-9]/g, ""), [reactId]);
  const reduced = usePrefersReducedMotion();
  const live = animated && !reduced;
  const paint = orbitPaint(color, gradient, faceColor);

  const svg = useRef<SVGSVGElement>(null);
  const tile = useRef<SVGGElement>(null);
  const arc = useRef<SVGGElement>(null);
  const dots = [useRef<SVGCircleElement>(null), useRef<SVGCircleElement>(null), useRef<SVGCircleElement>(null)] as const;
  const ticket = useRef<MascotTicket | null>(null);
  const props = useRef({ state, gaze, turn, live, size });
  props.current = { state, gaze, turn, live, size };
  const engine = useRef({ stateStart: 0, lastState: state, blinkStart: null as number | null, spinStart: null as number | null, spinMs: 900 });
  const seed = useMemo(() => phaseSeed(uid), [uid]);
  const still = orbitPose(ORBIT_MOOD[state], 0, 0);

  useImperativeHandle(ref, () => ({
    blink: () => {
      if (!props.current.live) return;
      engine.current.blinkStart = performance.now();
      ticket.current?.wake();
    },
    spin: (durationMs = 900) => {
      if (!props.current.live) return;
      engine.current.spinMs = durationMs;
      engine.current.spinStart = performance.now();
      ticket.current?.wake();
    },
    setExpression: () => {},
  }), []);

  useEffect(() => {
    ticket.current?.wake();
  }, [state, gaze?.x, gaze?.y, turn, live, size]);

  useEffect(() => {
    const frame = (now: number): number => {
      const p = props.current;
      const e = engine.current;
      if (p.state !== e.lastState) {
        e.lastState = p.state;
        e.stateStart = now;
      }
      const elapsed = now - e.stateStart;
      const strength = p.live ? 1 : 0;
      const mood = ORBIT_MOOD[p.state];
      orbitPose(mood, elapsed + seed, strength).forEach((pose, i) => {
        const el = dots[i].current;
        if (!el) return;
        el.setAttribute("transform", dotTransform(i, pose));
        el.style.opacity = String(pose.opacity);
      });

      const motion: BodyMotion = MOTION[p.state] ?? {};
      const body = bodyTransform(motion, elapsed, strength * TILE_STRENGTH);
      if (body) tile.current?.setAttribute("transform", body);
      else tile.current?.removeAttribute("transform");

      const spinT = e.spinStart === null ? 1 : (now - e.spinStart) / e.spinMs;
      const blinkT = e.blinkStart === null ? 1 : (now - e.blinkStart) / BLINK_MS;
      if (spinT >= 1) e.spinStart = null;
      if (blinkT >= 1) e.blinkStart = null;
      const look = { x: p.gaze?.x ?? 0, y: p.gaze?.y ?? 0 };
      const lean = arcTransform(look, p.turn, spinDegrees(spinT), blinkSquash(blinkT));
      if (lean) arc.current?.setAttribute("transform", lean);
      else arc.current?.removeAttribute("transform");

      if (!p.live) return Infinity;
      const floor = nextFrameAt(now, frameFloorMs(p.size));
      if (e.spinStart !== null || e.blinkStart !== null || (motion.enter && elapsed < motion.enter[1])) {
        return Math.max(floor, nextFrameAt(now, FULL_FRAME_MS));
      }
      const pxPerUnit = p.size / VIEW_SPAN;
      const speed = orbitUnitsPerMs(mood, strength) * TILE_SCALE * pxPerUnit + bodyPxPerMs(motion, strength * TILE_STRENGTH, pxPerUnit);
      return Math.max(floor, nextFrameAt(now, frameIntervalFor(speed)));
    };
    engine.current.stateStart = performance.now();
    const added = mascotClock().add(frame, svg.current);
    ticket.current = added;
    return () => {
      added.remove();
      ticket.current = null;
    };
  }, [seed]);

  const reverse = mascotFaceIsLight(faceColor);
  return (
    <svg
      ref={svg}
      viewBox={VIEW_BOX}
      width={size}
      height={size}
      role={label ? "img" : undefined}
      aria-label={label ?? undefined}
      aria-hidden={label ? undefined : true}
      data-avatar="clinicle-orbit"
    >
      <defs>
        <linearGradient id={`${uid}-tile`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor={paint.tile[0]} />
          <stop offset="100%" stopColor={paint.tile[1]} />
        </linearGradient>
        <radialGradient id={`${uid}-glow`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0%" stopColor={paint.glow} stopOpacity={reverse ? 0.28 : 0.55} />
          <stop offset="100%" stopColor={paint.glow} stopOpacity={0} />
        </radialGradient>
      </defs>
      <g ref={tile}>
        <g transform={`scale(${TILE_SCALE})`}>
          <rect x="3" y="3" width="94" height="94" rx="30" fill={`url(#${uid}-tile)`} stroke={paint.edge} strokeWidth="1.4" />
          <ellipse cx="70" cy="78" rx="36" ry="24" fill={`url(#${uid}-glow)`} />
          <ellipse cx="50" cy="19" rx="33" ry="10" fill="#ffffff" opacity={reverse ? 0.2 : 0.65} />
          <g transform={ORBIT_FIT}>
            <g ref={arc}>
              {ORBIT_DOTS.map((dot, i) => (
                <circle
                  key={i}
                  ref={dots[i]}
                  cx={dot.cx}
                  cy={dot.cy}
                  r={dot.r}
                  fill={paint.dots[i]}
                  transform={dotTransform(i, still[i]!)}
                  style={{ opacity: still[i]!.opacity }}
                />
              ))}
            </g>
          </g>
        </g>
      </g>
    </svg>
  );
});
