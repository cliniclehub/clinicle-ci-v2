import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { Bot } from "@/state/store";
import { PICKABLE_FACE_COLORS } from "../../../../be/ai/shared/bot-avatar";
import type { AvatarPatch } from "./avatar-editing";
import { Segmented } from "./bot-panel/rows";

type PickableFaceColor = (typeof PICKABLE_FACE_COLORS)[number];

export const FACE_COLOR_LABEL = {
  mist: "botIdentity.faceColor.white",
  sky: "mascotColor.cyan",
  deepSky: "mascotColor.blue",
  mint: "mascotColor.teal",
} as const satisfies Record<PickableFaceColor, LocaleKey>;

export function MascotFaceColorPicker({ bot, disabled, onPatch }: {
  bot: Bot;
  disabled: boolean;
  onPatch: (patch: AvatarPatch) => void;
}) {
  return (
    <div className="mt-3">
      <div className="mb-1.5 flex items-baseline justify-between gap-2 text-[12px] text-ink-secondary">
        <span>{t("botIdentity.faceColor")}</span>
        {!bot.mascotFaceColor && <span className="text-ink-tertiary">{t("botIdentity.faceColor.default")}</span>}
      </div>
      <Segmented
        attr="data-avatar-face-color"
        label={t("botIdentity.faceColor")}
        value={bot.mascotFaceColor === "white" ? "mist" : bot.mascotFaceColor}
        onChange={(mascotFaceColor) => onPatch({ mascotFaceColor })}
        options={PICKABLE_FACE_COLORS.map((value) => ({ value, label: t(FACE_COLOR_LABEL[value]), disabled }))}
      />
    </div>
  );
}
