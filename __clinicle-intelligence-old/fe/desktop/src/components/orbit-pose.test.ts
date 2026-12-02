import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { CURSOR_STATES } from "./CursorAvatar";
import {
  BRAND_PAINT, CLINICLE, MOODS, ORBIT_DOTS, ORBIT_FIT, ORBIT_MOOD, arcTransform, blinkSquash, monoPaint, orbitPaintFor,
  orbitPose, orbitUnitsPerMs, reversePaint, spinDegrees, type OrbitMood,
} from "./orbit-pose";

const asset = readFileSync(new URL("../assets/clinicle-orbit/orbit-avatar.svg", import.meta.url), "utf8");

describe("orbit moods", () => {
  it("reads every mascot state as a mood", () => {
    for (const state of CURSOR_STATES) expect(MOODS[ORBIT_MOOD[state]], state).toBeDefined();
  });

  it("holds still at strength 0, keeping only the mood's resting dim and sink", () => {
    for (const mood of Object.keys(MOODS) as OrbitMood[]) {
      for (const pose of orbitPose(mood, 1234, 0)) {
        expect(pose).toEqual({ dx: 0, dy: MOODS[mood].sink, scale: 1, opacity: MOODS[mood].opacity });
      }
    }
    expect(orbitPose("sleep", 0, 0)[0]!.opacity).toBeLessThan(1);
  });

  it("moves the dots at full strength, and never far enough to touch one another", () => {
    for (const mood of Object.keys(MOODS) as OrbitMood[]) {
      let moved = 0;
      for (let t = 0; t < MOODS[mood].period; t += 25) {
        const poses = orbitPose(mood, t, 1);
        for (const pose of poses) {
          moved = Math.max(moved, Math.abs(pose.dx), Math.abs(pose.dy - MOODS[mood].sink), Math.abs(pose.scale - 1));
        }
        for (const i of [0, 1]) {
          const [a, b] = [ORBIT_DOTS[i]!, ORBIT_DOTS[i + 1]!];
          const [pa, pb] = [poses[i]!, poses[i + 1]!];
          const apart = Math.hypot(b.cx + pb.dx - a.cx - pa.dx, b.cy + pb.dy - a.cy - pa.dy);
          expect(apart - a.r * pa.scale - b.r * pb.scale, `${mood} dots ${i}-${i + 1}`).toBeGreaterThan(4);
        }
      }
      expect(moved, mood).toBeGreaterThan(0);
    }
  });

  it("ripples the dots along the arc when thinking, and moves them together when listening", () => {
    const thinking = orbitPose("think", 600, 1).map((pose) => pose.dy);
    expect(new Set(thinking).size).toBe(3);
    const alert = orbitPose("alert", 190, 1).map((pose) => pose.scale);
    expect(new Set(alert).size).toBe(1);
  });

  it("asks for frames only while something moves", () => {
    expect(orbitUnitsPerMs("rest", 0)).toBe(0);
    expect(orbitUnitsPerMs("joy", 1)).toBeGreaterThan(orbitUnitsPerMs("rest", 1));
  });
});

describe("orbit gestures", () => {
  it("blinks closed and open again", () => {
    expect(blinkSquash(0)).toBe(1);
    expect(blinkSquash(0.42)).toBeLessThan(0.3);
    expect(blinkSquash(1)).toBe(1);
  });

  it("spins one full turn, eased", () => {
    expect(spinDegrees(0)).toBe(0);
    expect(spinDegrees(0.5)).toBe(180);
    expect(spinDegrees(0.25)).toBeLessThan(90);
    expect(spinDegrees(1)).toBe(0);
  });

  it("leans towards the gaze and leaves a resting arc untransformed", () => {
    expect(arcTransform({ x: 0, y: 0 }, 0, 0, 1)).toBe("");
    expect(arcTransform({ x: 1, y: 0 }, 0, 0, 1)).toMatch(/^translate\(5 0\)/);
    expect(arcTransform({ x: 9, y: 0 }, 0, 0, 1)).toMatch(/^translate\(5 0\)/);
  });
});

describe("orbit paint", () => {
  it("is the brand mark on glass by default", () => {
    expect(BRAND_PAINT.dots).toEqual([CLINICLE.sky, CLINICLE.deepSky, CLINICLE.mint]);
    expect(BRAND_PAINT.tile).toEqual([CLINICLE.frost, CLINICLE.mist]);
    expect(orbitPaintFor(null)).toBe(BRAND_PAINT);
  });

  it("puts a bot colour on the providers dot and keeps the glass tile", () => {
    const paint = orbitPaintFor("#D94B52");
    expect(paint.dots[1]).toBe("#D94B52");
    expect(paint.tile).toEqual(BRAND_PAINT.tile);
  });

  it("follows the mark's mono and reverse versions", () => {
    expect(monoPaint(BRAND_PAINT, CLINICLE.mint).dots).toEqual([CLINICLE.mint, CLINICLE.mint, CLINICLE.mint]);
    const reverse = reversePaint(BRAND_PAINT, CLINICLE.mist);
    expect(reverse.dots).toEqual([CLINICLE.mist, CLINICLE.mist, CLINICLE.mint]);
    expect(reverse.tile).toEqual([CLINICLE.sky, CLINICLE.deepSky]);
  });
});

describe("the orbit avatar asset", () => {
  it("draws the same dots, framing and colours as the live avatar", () => {
    expect(asset).toContain(`transform="${ORBIT_FIT}"`);
    ORBIT_DOTS.forEach((dot, i) => {
      expect(asset).toContain(`<circle cx="${dot.cx}" cy="${dot.cy}" r="${dot.r}" fill="${BRAND_PAINT.dots[i]}"/>`);
    });
  });
});
