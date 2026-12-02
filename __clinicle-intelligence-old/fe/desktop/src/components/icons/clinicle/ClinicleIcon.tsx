import { createElement, type ComponentType, type CSSProperties, type SVGProps } from "react";

import { CLINICLE_ICON_SHAPES } from "./icon-shapes";
import type { ClinicleIconName, ClinicleIconPaint } from "./icon-types";

const ACCENT = "var(--cl-accent, #5EDEC8)";

const PAINT_STYLE: Readonly<Record<ClinicleIconPaint, CSSProperties | undefined>> = {
  line: undefined,
  solid: { fill: "currentColor", stroke: "none" },
  accentLine: { stroke: ACCENT },
  accentSolid: { fill: ACCENT, stroke: "none" },
};

export type ClinicleIconProps = Omit<SVGProps<SVGSVGElement>, "name" | "ref" | "children"> & {
  name: ClinicleIconName;
  size?: number;
  strokeWidth?: number;
  /** a spoken name; without it the icon is decorative and hidden from assistive technology */
  label?: string;
};

export function ClinicleIcon({ name, size = 24, strokeWidth = 1.75, label, ...rest }: ClinicleIconProps) {
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": true as const };
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      data-clinicle-icon={name}
      {...rest}
      {...a11y}
    >
      {label && <title>{label}</title>}
      {CLINICLE_ICON_SHAPES[name].map((shape, index) => createElement(shape.tag, {
        key: index,
        ...shape.props,
        style: PAINT_STYLE[shape.paint],
        "data-accent": shape.paint.startsWith("accent") ? "" : undefined,
      }))}
    </svg>
  );
}

/** The props navigation lists pass to an icon component; lucide icons accept the same ones. */
export type NavIconProps = Pick<SVGProps<SVGSVGElement>, "className" | "aria-hidden"> & {
  size?: number;
  strokeWidth?: number;
};

export type NavIcon = ComponentType<NavIconProps>;

/** A fixed Clinicle icon as a component, for lists that take an icon component rather than an element. */
export function clinicleNavIcon(name: ClinicleIconName): NavIcon {
  const Icon = (props: NavIconProps) => <ClinicleIcon name={name} {...props} />;
  Icon.displayName = `ClinicleIcon(${name})`;
  return Icon;
}
