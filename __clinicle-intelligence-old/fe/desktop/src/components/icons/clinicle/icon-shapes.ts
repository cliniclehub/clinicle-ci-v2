import type { ClinicleIconName, ClinicleIconShape } from "./icon-types";

export const CLINICLE_ICON_SHAPES: Readonly<Record<ClinicleIconName, readonly ClinicleIconShape[]>> = {
  "agents": [
    { tag: "rect", paint: "line", props: { x: 5, y: 8, width: 14, height: 10, rx: 4 } },
    { tag: "circle", paint: "solid", props: { cx: 9.5, cy: 13, r: 1 } },
    { tag: "circle", paint: "solid", props: { cx: 14.5, cy: 13, r: 1 } },
    { tag: "path", paint: "line", props: { d: "M12 8V5.500" } },
    { tag: "circle", paint: "accentSolid", props: { cx: 12, cy: 4, r: 1.7 } },
    { tag: "path", paint: "line", props: { d: "M3 12v2M21 12v2" } },
  ],
  "work": [
    { tag: "rect", paint: "line", props: { x: 3.5, y: 5, width: 5, height: 14, rx: 1.6 } },
    { tag: "rect", paint: "line", props: { x: 9.5, y: 5, width: 5, height: 9, rx: 1.6 } },
    { tag: "rect", paint: "line", props: { x: 15.5, y: 5, width: 5, height: 11.5, rx: 1.6 } },
    { tag: "circle", paint: "accentSolid", props: { cx: 12, cy: 8.5, r: 1.3 } },
  ],
  "knowledge": [
    { tag: "path", paint: "line", props: { d: "M12 7c-1.800-1.300-4.200-1.800-7-1.500v12c2.800-.3 5.200.2 7 1.500 1.800-1.300 4.200-1.800 7-1.500v-12c-2.800-.3-5.200.2-7 1.500z" } },
    { tag: "path", paint: "line", props: { d: "M12 7v12" } },
    { tag: "path", paint: "accentLine", props: { d: "M19.500 1.800v3M18 3.300h3", strokeWidth: 1.5 } },
  ],
  "insights": [
    { tag: "path", paint: "line", props: { d: "M4 4v16h16" } },
    { tag: "path", paint: "line", props: { d: "M7.500 15l3.500-4 3 2.500 4-5.500" } },
    { tag: "circle", paint: "accentSolid", props: { cx: 18.5, cy: 7.5, r: 1.8 } },
  ],
  "people": [
    { tag: "circle", paint: "line", props: { cx: 9, cy: 8.5, r: 3 } },
    { tag: "path", paint: "line", props: { d: "M3.500 19c0-3 2.400-5 5.500-5s5.500 2 5.500 5" } },
    { tag: "circle", paint: "line", props: { cx: 16.8, cy: 9.5, r: 2.3 } },
    { tag: "path", paint: "accentLine", props: { d: "M16.400 14.200c2.600-.2 4.600 1.400 4.600 4" } },
  ],
  "settings": [
    { tag: "path", paint: "line", props: { d: "M4 7h8M17 7h3M4 12h3M12 12h8M4 17h9M18 17h2" } },
    { tag: "circle", paint: "line", props: { cx: 14.5, cy: 7, r: 2 } },
    { tag: "circle", paint: "line", props: { cx: 9.5, cy: 12, r: 2 } },
    { tag: "circle", paint: "accentLine", props: { cx: 15.5, cy: 17, r: 2 } },
  ],
  "patients": [
    { tag: "path", paint: "line", props: { d: "M12 20.500s-7.500-4.500-7.500-10.200A4.200 4.200 0 0 1 12 7.800a4.200 4.200 0 0 1 7.500 2.500c0 5.700-7.500 10.200-7.500 10.200z" } },
    { tag: "path", paint: "accentLine", props: { d: "M12 10.500v3.500M10.250 12.250h3.500" } },
  ],
  "providers": [
    { tag: "path", paint: "line", props: { d: "M6 4H4.500M6 4v5a4 4 0 0 0 8 0V4M14 4h1.500M10 13v2a4 4 0 0 0 8 0v-1" } },
    { tag: "circle", paint: "accentSolid", props: { cx: 18, cy: 11.5, r: 2.2 } },
  ],
  "payers": [
    { tag: "path", paint: "line", props: { d: "M12 3l7 3v5.5c0 4.2-3 7.5-7 9.5-4-2-7-5.3-7-9.5V6z" } },
    { tag: "circle", paint: "accentLine", props: { cx: 12, cy: 11.5, r: 2.6 } },
  ],
  "review-queue": [
    { tag: "path", paint: "line", props: { d: "M4 13l2.200-6.600A2 2 0 0 1 8.100 5h7.800a2 2 0 0 1 1.900 1.400L20 13" } },
    { tag: "path", paint: "line", props: { d: "M4 13v4.500A1.500 1.500 0 0 0 5.500 19h13a1.500 1.500 0 0 0 1.500-1.500V13h-4.500l-1 2h-5l-1-2z" } },
    { tag: "path", paint: "accentLine", props: { d: "M9.500 9.500l2 2 3.500-3.800" } },
  ],
  "governance": [
    { tag: "path", paint: "line", props: { d: "M12 3l7 3v5.5c0 4.2-3 7.5-7 9.5-4-2-7-5.3-7-9.5V6z" } },
    { tag: "path", paint: "accentLine", props: { d: "M9 11.500l2.200 2.200L15.200 9.600" } },
  ],
  "audit-chain": [
    { tag: "rect", paint: "line", props: { x: 2.5, y: 7, width: 8.5, height: 10, rx: 3 } },
    { tag: "rect", paint: "line", props: { x: 13, y: 7, width: 8.5, height: 10, rx: 3 } },
    { tag: "path", paint: "accentLine", props: { d: "M11 12h2", strokeWidth: 2.4 } },
    { tag: "path", paint: "line", props: { d: "M5.2 12.2l1.5 1.5 2.3-3M15.7 12.2l1.5 1.5 2.3-3" } },
  ],
  "connectors": [
    { tag: "path", paint: "line", props: { d: "M9 3v4M15 3v4M6.500 7h11v3.500a5.500 5.500 0 0 1-11 0z" } },
    { tag: "path", paint: "accentLine", props: { d: "M12 16v5" } },
  ],
  "meetings": [
    { tag: "rect", paint: "line", props: { x: 3, y: 6.5, width: 12, height: 11, rx: 3 } },
    { tag: "path", paint: "line", props: { d: "M15 10.500l5.500-3v9l-5.500-3" } },
    { tag: "circle", paint: "accentSolid", props: { cx: 9, cy: 12, r: 1.7 } },
  ],
  "voice": [
    { tag: "rect", paint: "line", props: { x: 9, y: 3, width: 6, height: 11, rx: 3 } },
    { tag: "path", paint: "line", props: { d: "M5.500 11.500a6.500 6.500 0 0 0 13 0M12 18v3" } },
    { tag: "path", paint: "accentLine", props: { d: "M2.500 10v3M21.500 10v3" } },
  ],
  "email": [
    { tag: "rect", paint: "line", props: { x: 3, y: 5.5, width: 18, height: 13, rx: 3.2 } },
    { tag: "path", paint: "line", props: { d: "M4 8l8 5.500L20 8" } },
    { tag: "circle", paint: "accentSolid", props: { cx: 19, cy: 6, r: 2.3 } },
  ],
  "bots": [
    { tag: "path", paint: "line", props: { d: "M5 4.500h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-6l-4 3.500V16.500H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z" } },
    { tag: "circle", paint: "solid", props: { cx: 8.2, cy: 10.5, r: 1 } },
    { tag: "circle", paint: "accentSolid", props: { cx: 12, cy: 10.5, r: 1.1 } },
    { tag: "circle", paint: "solid", props: { cx: 15.8, cy: 10.5, r: 1 } },
  ],
  "workflows": [
    { tag: "circle", paint: "line", props: { cx: 6, cy: 6, r: 2.2 } },
    { tag: "circle", paint: "line", props: { cx: 6, cy: 18, r: 2.2 } },
    { tag: "path", paint: "line", props: { d: "M8.200 6.500c4 0 4 5.500 7.600 5.500M8.200 17.500c4 0 4-5.500 7.600-5.500" } },
    { tag: "circle", paint: "accentLine", props: { cx: 18, cy: 12, r: 2.2 } },
  ],
  "analytics": [
    { tag: "rect", paint: "line", props: { x: 4, y: 12, width: 3.6, height: 8, rx: 1.2 } },
    { tag: "rect", paint: "accentLine", props: { x: 10.2, y: 4, width: 3.6, height: 16, rx: 1.2 } },
    { tag: "rect", paint: "line", props: { x: 16.4, y: 9, width: 3.6, height: 11, rx: 1.2 } },
  ],
  "notifications": [
    { tag: "path", paint: "line", props: { d: "M6 10a6 6 0 0 1 12 0c0 5 2 6.500 2 6.500H4S6 15 6 10z" } },
    { tag: "path", paint: "line", props: { d: "M10 19.500a2 2 0 0 0 4 0" } },
    { tag: "circle", paint: "accentSolid", props: { cx: 18, cy: 5, r: 2.3 } },
  ],
  "search": [
    { tag: "circle", paint: "line", props: { cx: 11, cy: 11, r: 6.5 } },
    { tag: "path", paint: "line", props: { d: "M16 16l4.500 4.500" } },
    { tag: "circle", paint: "accentSolid", props: { cx: 11, cy: 11, r: 1.8 } },
  ],
  "sla-timer": [
    { tag: "circle", paint: "line", props: { cx: 12, cy: 13.5, r: 7 } },
    { tag: "path", paint: "line", props: { d: "M12 9.800v3.700l2.500 1.500M12 3v3" } },
    { tag: "path", paint: "accentLine", props: { d: "M9.500 3h5" } },
  ],
  "open-points": [
    { tag: "path", paint: "line", props: { d: "M6 21V4M6 5h11l-2.200 3.500L17 12H6" } },
    { tag: "circle", paint: "accentSolid", props: { cx: 10, cy: 8.5, r: 1.4 } },
  ],
  "action-register": [
    { tag: "rect", paint: "line", props: { x: 5, y: 4.5, width: 14, height: 16.5, rx: 3 } },
    { tag: "rect", paint: "line", props: { x: 9, y: 2.5, width: 6, height: 4, rx: 1.5 } },
    { tag: "path", paint: "accentLine", props: { d: "M9 13.500l2.200 2.200L15.500 11" } },
  ],
  "patient-360": [
    { tag: "circle", paint: "line", props: { cx: 12, cy: 10, r: 2.8 } },
    { tag: "path", paint: "line", props: { d: "M7.500 18a4.500 4.500 0 0 1 9 0" } },
    { tag: "ellipse", paint: "line", props: { cx: 12, cy: 12, rx: 9.5, ry: 4.2, transform: "rotate(-28 12 12)", opacity: 0.7 } },
    { tag: "circle", paint: "accentSolid", props: { cx: 19.8, cy: 7.2, r: 1.7 } },
  ],
  "drafting": [
    { tag: "path", paint: "line", props: { d: "M4 20l1.200-4.200L16.500 4.500a2.100 2.100 0 0 1 3 3L8.200 18.800z" } },
    { tag: "path", paint: "line", props: { d: "M14.500 6.500l3 3" } },
    { tag: "path", paint: "accentLine", props: { d: "M19.500 14v4M17.500 16h4", strokeWidth: 1.5 } },
  ],
  "organization": [
    { tag: "rect", paint: "line", props: { x: 5, y: 4, width: 10, height: 16, rx: 2 } },
    { tag: "path", paint: "line", props: { d: "M15 9h3a1 1 0 0 1 1 1v10h-4M8.500 8h3M8.500 12h3" } },
    { tag: "path", paint: "accentLine", props: { d: "M8.500 20v-3h3v3" } },
  ],
  "platform": [
    { tag: "rect", paint: "line", props: { x: 4, y: 4, width: 7, height: 7, rx: 2 } },
    { tag: "rect", paint: "line", props: { x: 13, y: 4, width: 7, height: 7, rx: 2 } },
    { tag: "rect", paint: "line", props: { x: 4, y: 13, width: 7, height: 7, rx: 2 } },
    { tag: "rect", paint: "accentLine", props: { x: 13, y: 13, width: 7, height: 7, rx: 2 } },
  ],
};
