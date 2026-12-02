import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { looksLikeOrdinaryWord } from "../../../../be/ai/shared/vault";

const NOTE = "text-[12px] leading-snug text-warning";

/** Shown while a password being saved looks like an ordinary word. It never blocks saving, and never repeats it. */
export function OrdinaryWordNote({ value, className }: { value: string; className?: string }) {
  return looksLikeOrdinaryWord(value) ? <p role="status" data-ordinary-word className={cn(NOTE, className)}>{t("vault.ordinaryWord")}</p> : null;
}

/** The same for a pasted .env file: the lines whose value looks like one, by name. */
export function OrdinaryWordNames({ lines }: { lines: ReadonlyArray<{ name: string; value: string }> }) {
  const names = lines.filter((line) => looksLikeOrdinaryWord(line.value)).map((line) => line.name);
  return names.length ? <p role="status" data-ordinary-word className={NOTE}>{t("vault.ordinaryWords", { names: names.join(", ") })}</p> : null;
}
