import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";

/** The brand surfaces' strings: the sign-in screen's hero and the brand pictures' words, read from the locale packs. */
export const BRAND_COPY_KEYS = [
  "pair.secureSignIn",
  "pair.hero.tagline",
  "pair.hero.headline",
  "pair.hero.headlineAccent",
  "pair.hero.step.approval",
  "pair.hero.step.approvalHint",
  "pair.hero.step.scoped",
  "pair.hero.step.scopedHint",
  "pair.hero.step.audit",
  "pair.hero.step.auditHint",
  "brand.hero.title",
  "brand.hero.desc",
  "brand.infographic.pillars.title",
  "brand.infographic.pillars.desc",
  "brand.infographic.howWorkMoves.title",
  "brand.infographic.howWorkMoves.desc",
  "brand.infographic.governed.title",
  "brand.infographic.governed.desc",
] as const satisfies readonly LocaleKey[];

export type BrandCopyKey = (typeof BRAND_COPY_KEYS)[number];

export function brandCopy(key: BrandCopyKey): string {
  return t(key);
}
