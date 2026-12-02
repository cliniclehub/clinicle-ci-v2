import labels from "./icons.json";

export type ClinicleIconName = keyof typeof labels;

/** How a shape is painted: the main line work follows currentColor, the one accent per icon follows --cl-accent. */
export type ClinicleIconPaint = "line" | "solid" | "accentLine" | "accentSolid";

export interface ClinicleIconShape {
  tag: "path" | "circle" | "rect" | "ellipse";
  paint: ClinicleIconPaint;
  props: Readonly<Record<string, string | number>>;
}

export const CLINICLE_ICON_LABELS: Readonly<Record<ClinicleIconName, string>> = labels;

export const CLINICLE_ICON_NAMES = Object.keys(labels) as readonly ClinicleIconName[];
