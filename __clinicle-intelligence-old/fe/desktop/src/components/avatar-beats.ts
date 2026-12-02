import { useEffect, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import type { MausMotion, MausState } from "@/lib/mascot";
import type { CursorAvatarHandle } from "./CursorAvatar";

interface MotionBeats
  extends Partial<Record<Exclude<MausMotion, "none">, { state?: MausState; blink?: boolean; spin?: number }>> {}

const MOTION_BEAT: MotionBeats = {
  arrive: { state: "spawning", spin: 900 },
  switch: { state: "waking", spin: 620 },
  customize: { state: "proud", blink: true },
  alert: { state: "alerting" },
  thinking: { state: "thinking" },
  working: { state: "working" },
  launch: { state: "loading" },
  success: { state: "happy", blink: true },
  celebrate: { state: "celebrate", spin: 700 },
  blink: { blink: true },
  surprise: { state: "surprised", blink: true },
  failure: { state: "sad" },
};

const MOTION_BEAT_MS = 1400;

/** The state a one-off motion borrows for a moment, with its blink and spin played on the avatar. */
export function useMotionBeat(
  motion: MausMotion,
  motionKey: number,
  animated: boolean,
  avatar: RefObject<CursorAvatarHandle | null>,
): MausState | null {
  const [beatState, setBeatState] = useState<MausState | null>(null);
  useEffect(() => {
    if (motion === "none" || !animated) return;
    const beat = MOTION_BEAT[motion];
    if (!beat) return;
    if (beat.blink) avatar.current?.blink();
    if (beat.spin) avatar.current?.spin(beat.spin);
    if (!beat.state) return;
    setBeatState(beat.state);
    const timer = setTimeout(() => setBeatState(null), MOTION_BEAT_MS);
    return () => clearTimeout(timer);
  }, [motion, motionKey, animated]);
  return beatState;
}

const POINTER_GAZE = { forward: 1, authored: 0.25 };

/** Where the pointer is over the avatar, -1..1 each way, scaled down when the face looks where it was drawn to look. */
export function usePointerGaze(enabled: boolean, forward: boolean) {
  const [pointer, setPointer] = useState({ x: 0, y: 0 });
  const range = forward ? POINTER_GAZE.forward : POINTER_GAZE.authored;
  const onPointerMove = (event: ReactPointerEvent<HTMLSpanElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setPointer({
      x: Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1)) * range,
      y: Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1)) * range,
    });
  };
  const onPointerLeave = () => setPointer({ x: 0, y: 0 });
  return {
    pointer,
    handlers: enabled ? { onPointerMove, onPointerLeave } : {},
  };
}
