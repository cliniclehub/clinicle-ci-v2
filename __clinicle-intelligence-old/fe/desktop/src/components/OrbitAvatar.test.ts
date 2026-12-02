// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { MausAvatar, type MausAvatarHandle, type MausAvatarProps } from "./Avatar";
import { mascotClock } from "./mascot-clock";
import { MOODS } from "./orbit-pose";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);

let reducedMotion = false;
vi.stubGlobal("matchMedia", (query: string) => ({
  get matches() { return query.includes("reduce") && reducedMotion; },
  addEventListener: () => {},
  removeEventListener: () => {},
}));

let frameRequests = 0;
let host: HTMLDivElement;
let root: Root;

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  const raf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => {
    frameRequests++;
    return raf(callback);
  };
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  frameRequests = 0;
  reducedMotion = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (props: Partial<MausAvatarProps> & { ref?: React.Ref<MausAvatarHandle> }) =>
  act(() => root.render(createElement(MausAvatar, { color: "chrome", ...props })));
const run = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const dots = () => [...host.querySelectorAll("circle")].map((dot) => dot.getAttribute("transform"));
const arc = () => host.querySelector("circle")!.parentElement!.getAttribute("transform");
const opacity = () => (host.querySelector("circle") as SVGCircleElement).style.opacity;

describe("OrbitAvatar on the shared clock", () => {
  it("draws the default bot as the orbit", () => {
    render({ size: 96 });
    expect(host.querySelector('svg[data-avatar="clinicle-orbit"]')).not.toBeNull();
    expect(host.querySelectorAll("circle")).toHaveLength(3);
  });

  it("keeps the dots gently moving while idle", () => {
    render({ size: 96 });
    run(100);
    const before = dots();
    run(700);
    expect(dots()).not.toEqual(before);
    expect(mascotClock().pending()).toBe(1);
  });

  it("draws a small idle orbit at a low frame rate", () => {
    render({ size: 24 });
    run(100);
    frameRequests = 0;
    run(1000);
    expect(frameRequests).toBeLessThanOrEqual(21);
  });

  it("paints a still orbit once and then asks for nothing", () => {
    render({ state: "sleeping", animated: false, size: 24 });
    run(100);
    expect(opacity()).toBe(String(MOODS.sleep.opacity));
    frameRequests = 0;
    run(2000);
    expect(frameRequests).toBe(0);
    expect(mascotClock().pending()).toBe(0);
  });

  it("redraws a still orbit when its state changes", () => {
    render({ state: "idle", animated: false, size: 44 });
    run(100);
    expect(opacity()).toBe("1");
    render({ state: "sleeping", animated: false, size: 44 });
    run(100);
    expect(opacity()).toBe(String(MOODS.sleep.opacity));
  });

  it("spins the arc and settles it back", () => {
    const ref = createRef<MausAvatarHandle>();
    render({ size: 96, ref, trackPointer: false });
    run(100);
    act(() => ref.current!.spin(600));
    run(300);
    expect(arc()).toContain("rotate(");
    run(500);
    expect(arc()).toBeNull();
  });

  it("holds still under reduced motion and ignores blinks and spins", () => {
    reducedMotion = true;
    const ref = createRef<MausAvatarHandle>();
    render({ size: 96, ref, state: "celebrate" });
    run(100);
    const before = dots();
    act(() => {
      ref.current!.spin(600);
      ref.current!.blink();
    });
    run(1500);
    expect(dots()).toEqual(before);
    expect(arc()).toBeNull();
    expect(mascotClock().pending()).toBe(0);
  });
});
