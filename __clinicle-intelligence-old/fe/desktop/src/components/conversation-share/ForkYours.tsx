import { t } from "@/lib/i18n";
import { conversationsPrivate, useViewer } from "@/lib/viewer";

/** On a clinic server a reader of a shared conversation may fork it; the fork is the reader's own, and its starter and the
 * people the original was shared with can't see it. Said once, over the fork. */
export function ForkYours() {
  if (!conversationsPrivate(useViewer())) return null;
  return <p data-fork-yours="" className="border-b border-hairline px-4 py-1.5 text-[12px] leading-4 text-ink-secondary">{t("conversationShare.forkYours")}</p>;
}
